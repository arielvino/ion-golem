// Navigation system — layered planner + movement primitives
// Layer 1: guard checks (abort, hostiles, health) at every step
// Layer 2: planner decides HOW to reach target (walk, dig, staircase)
// Layer 3: primitives execute one small step
const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
const state = require('../core/state')
const { tickWait, AbortError, sleep, raceAbort } = require('../core/tick')
const { castVisionRays, TRANSPARENT, PASSABLE, HAZARDS } = require('../perception/vision')
const { isPlaceable, materialGroup, WATER_BLOCKS, STRUCTURAL_AIR } = require('../config/blocks')
const { faces } = require('../config/constants')
const { surveyForNav } = require('../perception/visibility')
const { removeBlock, trackPathBlock, isPathBlock, logGameEvent } = require('../world/memory')
const { liveStep, followPath, knownStraightRun, sprintRun, dbBlock, centerInBlock } = require('./atomicSteps')
const { preCheck } = require('../engine/guard')
const { runInterjections } = require('../engine/interjection')
const { HEALTH_CRITICAL } = require('../config/safety')
const { c, color } = require('../lib/colors')
const { sendChat, debugChat } = require('../core/utils')
// Extracted planner/query/goal/reachability modules (see REFACTORING.md §1)
const { _pHazard, _pSurface, _pKnownSolid, _pKnownClear } = require('./blockquery')
const { dbAstar, planFromHere, _pNeighbors } = require('./pathplanner')
const { reachGoal, levelGoal, headingGoal, until, arrived } = require('./goals')
const { navMode, clearNavState } = require('./navmode')
const { blockNeedsMissingTool, toolSpeedAdvice, equipForDig } = require('../world/tooling')

// Summarize tool/material state for failure reasons visible to the AI
function getToolSummary(bot) {
  const items = bot.inventory.items()
  const picks = items.filter(i => i.name.includes('pickaxe')).map(i => i.name)
  const parts = []
  if (picks.length > 0) {
    parts.push(`picks: ${picks.join(',')}`)
  } else {
    parts.push('NO pickaxe')
  }
  const mats = {}
  for (const i of items) {
    if (i.name === 'cobblestone' || i.name === 'cobbled_deepslate' || i.name.includes('_planks') ||
        i.name.includes('_log') || i.name === 'stick' || i.name === 'iron_ingot' ||
        i.name === 'crafting_table' || i.name === 'diamond') {
      mats[i.name] = (mats[i.name] || 0) + i.count
    }
  }
  const matStr = Object.entries(mats).map(([n, c]) => `${c} ${n}`).join(', ')
  if (matStr) parts.push(`have: ${matStr}`)
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

// ─── Movement Primitives ───────────────────────────────────────────
// All movement goes through liveStep (from atomicSteps.js).
// walkTo and walkForward have been removed — no mineflayer pathfinder.

// The single atomic dig primitive — EVERY block break funnels through here
// (except the deferred survive/swimUp path). Behaviour is gated by `intent`:
//
//   harvest       — the drop IS the point. Equip a drop-capable tool; REFUSE if
//                   none (mining stone/ore by hand destroys it for nothing).
//   clear         — I need this cell gone. Equip the fastest tool for speed; still
//                   REFUSE a tool-gated block (don't waste it) unless skipped.
//   clear-no-tool — like clear, but dig by hand regardless (the AI's :skiptool).
//   survive       — dig now, tool be damned (reserved; swimUp handles its own).
//
// A refusal sets state.navToolNeed and returns {ok:false, reason:'need_tool'} so
// the nav driver bails to the AI (craft the tool, or re-issue with :skiptool).
// Intent comes from opts.intent, else state.navIntent (set by the running nav
// op), else 'clear'. Returns { ok, reason?, need?, block? }.
// A digBlock refusal in words, for ctx.why.
function refusalText(r) {
  switch (r.reason) {
    case 'hazard': return `${r.hazard} next to it at ${r.at.x},${r.at.y},${r.at.z}, would flow in; safe mode won't open it`
    case 'path': return 'part of a staircase or tunnel I made'
    case 'placed': return 'a block I built'
    case 'need_tool': return `needs ${r.need}`
    case 'not_permitted': return 'breaking not permitted'
    case 'unbreakable': return `${r.block} is unbreakable`
    case 'not_visible': return 'no face of it in view from here'
    default: return r.reason + (r.error ? `: ${r.error}` : '')
  }
}

async function digBlock(pos, opts = {}) {
  const bot = state.bot
  const b = bot.blockAt(pos)
  if (!b || !b.diggable || STRUCTURAL_AIR.has(b.name)) return { ok: false, reason: 'not_diggable' }
  // No-unpermitted-breaking mode: the running action must carry a player's approval.
  if (!require('../engine/breakPermission').mayBreak(b.name, pos, opts.reason)) return { ok: false, reason: 'not_permitted' }

  const intent = opts.intent || state.navIntent || 'clear'

  // Protect blueprint-placed blocks from being destroyed by navigation
  if (!opts.ignorePlacedBlocks && state.stmts.isPlaced && state.stmts.isPlaced.get(pos.x, pos.y, pos.z)) {
    console.log(`  digBlock: placed block (blueprint) at ${pos.x},${pos.y},${pos.z}, skipping`)
    return { ok: false, reason: 'placed' }
  }

  // Protect path blocks (staircases, tunnels) from being destroyed
  if (!opts.ignorePathBlocks && isPathBlock(pos.x, pos.y, pos.z, b.name)) {
    console.log(`  digBlock: path block at ${pos.x},${pos.y},${pos.z}, skipping`)
    return { ok: false, reason: 'path' }
  }

  // Check adjacent blocks for hazards before digging.
  // TODO(xray): this reads live bot.blockAt (raw loaded-chunk ground truth), not
  // the LOS-honest DB (dbBlock) that STRICT liveStep uses — so it can "see"
  // lava/water it never actually perceived. Inconsistent with nav's honest-DB
  // discipline, and the `!nb` branch is backwards (an unloaded neighbor is
  // treated as safe). See TODO.md "digBlock hazard check reads the live world".
  const mode = navMode()
  if (!opts.allowHazards && mode !== 'hazard') {
    const neighbors = [
      pos.offset(1, 0, 0), pos.offset(-1, 0, 0),
      pos.offset(0, 0, 1), pos.offset(0, 0, -1),
      pos.offset(0, 1, 0),
    ]
    for (const np of neighbors) {
      const nb = bot.blockAt(np)
      if (!nb) continue
      if (nb.name === 'lava') {
        console.log(`  digBlock: lava adjacent at ${np}, skipping`)
        return { ok: false, reason: 'hazard', hazard: 'lava', at: np }
      }
      if (mode === 'safe' && WATER_BLOCKS.has(nb.name)) {
        console.log(`  digBlock: water adjacent at ${np}, skipping`)
        return { ok: false, reason: 'hazard', hazard: 'water', at: np }
      }
    }
  }

  // Tool decision. Equip for the intent, then (for harvest/clear) refuse a block
  // whose drops need a tool we don't have — destroying it would yield nothing.
  await equipForDig(bot, b, intent)
  let warn = null
  if (intent === 'harvest' || intent === 'clear') {
    const { needsTool, need } = blockNeedsMissingTool(bot, b)
    if (needsTool) {
      state.navToolNeed = { need, block: b.name, pos: { x: pos.x, y: pos.y, z: pos.z } }
      console.log(color(c.yellow, `  digBlock: ${b.name} needs a ${need} to drop (intent=${intent}) — refusing`))
      return { ok: false, reason: 'need_tool', need, block: b.name }
    }
    // Not gated: the block drops by hand. But harvest still accounts for SPEED —
    // if a proper tool would be much faster and we lack one, surface a non-blocking
    // warn (the caller decides whether to craft it). We proceed regardless.
    if (intent === 'harvest') warn = toolSpeedAdvice(bot, b)
  }

  try {
    // raceAbort: bot.dig waits for the server's block-break confirmation and can
    // hang forever if the bot is pushed out of reach mid-dig (common underwater),
    // never resolving and never observing abortSignal. A bare await here wedged
    // the whole nav coroutine — and since nav holds the single background-task
    // slot, every queued action (including 'stop') stalled behind it: the
    // "staircase deadlock". Bound it by timeout + abort, like mining.js does.
    // 'raycast' aims at a face the eye can reach and refuses a block with none in view,
    // like a player: aiming at the centre went through walls (a staircase dug the block
    // ahead at head+1 through the one above its head). From inside the block (stuck in
    // it) no face is in view, so that one is dug as before.
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0).floored()
    const inside = eye.x === pos.x && eye.y === pos.y && eye.z === pos.z
    try {
      // A running strategy's deadline caps the dig too: its timeout is only checked
      // between steps, and one step can hold several slow digs.
      const budget = state.navDeadline ? Math.max(1000, state.navDeadline - Date.now()) : 30000
      await raceAbort(bot.dig(b, true, inside ? 'auto' : 'raycast'), Math.min(30000, budget))
    } catch (e) {
      // raceAbort only stops waiting: mineflayer's dig runs on and breaks the block when
      // its timer ends, after the stop. Cancel it on the server too.
      try { bot.stopDigging() } catch (err) {}
      if (e.message !== 'Block not in view') throw e
      console.log(`  digBlock: ${b.name} at ${pos.x},${pos.y},${pos.z} not in view, skipping`)
      return { ok: false, reason: 'not_visible', block: b.name }
    }
    // Verify the block actually broke — bedrock / a block the held item can't
    // break at all leaves it standing. This is the atomic's single source of
    // truth for "did it break", so callers (doMine) don't re-check.
    const after = bot.blockAt(pos)
    if (after && after.name === b.name && !STRUCTURAL_AIR.has(after.name)) {
      return { ok: false, reason: 'unbreakable', block: b.name }
    }
    removeBlock(pos.x, pos.y, pos.z)
    require('../perception/caves').noteDug(pos)   // its own hole is no cave
    // Record the now-open cell in the honest DB as its true post-dig block
    // (air/cave_air, or water if it flowed in). removeBlock only DELETES the row,
    // which leaves the cell "unknown" — and the STRICT liveStep refuses to enter
    // unknown cells (dbCanUp/dbCanFlat reject on dbUnknown). That made staircase
    // and tunnel dig a step and then immediately bail with "liveStep blocked",
    // unable to see that the space they just dug is open. We're adjacent and
    // looking at it, so this write is LOS-honest.
    try {
      const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z)
      state.stmts.upsertBlock.run(bx, by, bz, after ? after.name : 'cave_air', state.bot.time?.age || 0, after ? after.stateId : null)
    } catch (e) { /* DB write is best-effort; next survey will correct it */ }
    logGameEvent('mine', b.name, 1, pos.x, pos.y, pos.z, { tool: bot.heldItem?.name || 'hand', reason: opts.reason || 'navigation' })
    return { ok: true, block: b.name, warn }
  } catch (e) {
    console.log(`  digBlock err at ${pos}: ${e.message}`)
    return { ok: false, reason: 'error', error: e.message }
  }
}

// Gravel, sand and concrete powder fall into a cell as soon as it opens, and refill a
// corridor's head or body cell right after it was dug: the next block down then has no face
// in view, and the step walks into a solid block ("liveStep blocked"). Like a player, dig
// the cells again until nothing more comes down.
const FALLS = name => /^(gravel|sand|red_sand|suspicious_sand|suspicious_gravel)$|_concrete_powder$/.test(name)
const REFILL_ROUNDS = 8
async function digCells(cells) {
  const bot = state.bot
  const dug = []
  for (const c of cells) dug.push(await digBlock(c))
  const top = cells.reduce((a, c) => (c.y > a.y ? c : a))
  for (let round = 0; round < REFILL_ROUNDS && !state.abortSignal; round++) {
    const coming = FALLS(bot.blockAt(top.offset(0, 1, 0))?.name || '') ||
      Object.values(bot.entities).some(e => e.name === 'falling_block' && e.position.distanceTo(top) < 4)
    if (!coming && !cells.some(c => FALLS(bot.blockAt(c)?.name || ''))) break
    await sleep(250)
    for (const c of cells) if (bot.blockAt(c)?.boundingBox === 'block') await digBlock(c)
  }
  return dug
}

// Item name → the block name(s) that count as a successful placement of it.
// Default: the placed block shares the item's name (cobblestone item →
// cobblestone block), which holds for the overwhelming majority of placeable
// blocks. A few items map to a differently-named block or transform on
// placement — list those here. Extend as new cases surface.
const PLACE_RESULTS = {
  wet_sponge: ['wet_sponge', 'sponge'], // dries to `sponge` when placed in the Nether
  redstone: ['redstone_wire'],
  string: ['tripwire'],
}
function acceptedPlacements(itemName) {
  return PLACE_RESULTS[itemName] || [itemName]
}

// The six neighbour faces of a target cell as {off, face}: `off` locates the
// reference block relative to the target; `face` is the face of that reference
// to click so the new block lands in the target cell (face === -off). Reuses the
// five sides/floor from config/constants and adds the ceiling reference (place
// hanging below the block above), which the staircase placer relies on.
const PLACE_FACES = [...faces, { off: new Vec3(0, 1, 0), face: new Vec3(0, -1, 0) }]

// Place `item` at exactly `placePos`: equip it, then try each reference face
// until one takes, and VERIFY the resulting block is the one we meant to place
// (or a known transform of it — see PLACE_RESULTS) rather than merely "something
// solid". On success, record the cell in the honest DB — same reason as digBlock:
// otherwise the placed block stays "unknown" and the STRICT liveStep (dbSolid
// check) refuses to stand/climb on it.
//
// placeBlock is awaited in a single try/catch frame so its rejection (a refusal,
// or "blockUpdate ... did not fire" when nothing changed; it self-times-out at
// ~5s, so no hang) is always consumed, then we verify against the live world.
// (This is why we don't wrap placeBlock in raceAbort: layering a timer over its
// own blockUpdate wait leaked the rejection as UNHANDLED and misreported real
// placements as failures — the old staircase "couldn't place step" bug.)
//
// Returns the placed block's name on success, or null. Shared by staircaseStep
// and the place action in actions/building.js.
//
// TODO(directional): does not control the placed block's ORIENTATION. Blocks
// whose facing derives from player look/click — doors, stairs, slab top/bottom,
// redstone components (repeaters/comparators, observers, pistons, dispensers) —
// place in whatever facing the lookAt happens to yield. Future work: accept a
// desired facing/half and orient the bot + pick the click face/spot to match.
async function placeBlockAt(item, placePos) {
  const bot = state.bot
  const accept = acceptedPlacements(item.name)
  await raceAbort(bot.equip(item, 'hand'), 10000).catch(() => {})
  for (const { off, face } of PLACE_FACES) {
    if (state.abortSignal) return null
    const ref = bot.blockAt(placePos.plus(off))
    if (!ref || ref.boundingBox !== 'block') continue // need a full solid face to place against
    try {
      await raceAbort(bot.lookAt(placePos.offset(0.5, 0.5, 0.5)), 10000).catch(() => {})
      await bot.placeBlock(ref, face)
    } catch (e) { /* verify against the live world below — covers the blockUpdate timeout */ }
    await sleep(100)
    let after = null
    try { after = bot.blockAt(placePos) } catch (e) {}
    if (after && accept.includes(after.name)) {
      try {
        state.stmts.upsertBlock.run(Math.floor(placePos.x), Math.floor(placePos.y), Math.floor(placePos.z), after.name, state.bot.time?.age || 0, after.stateId)
      } catch (e) { /* best-effort DB write; next survey corrects it */ }
      return after.name
    }
  }
  return null
}

// ─── LOS & Waypoint Finding ────────────────────────────────────────

// Check if there's a walkable path between two points (no solid blocks in the way)
function hasWalkableLOS(from, to) {
  const bot = state.bot
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
  if (dist < 1) return true
  const steps = Math.ceil(dist * 2)
  const sx = dx / steps, sy = dy / steps, sz = dz / steps
  let lastBx = null, lastBy = null, lastBz = null

  for (let i = 1; i < steps; i++) {
    const bx = Math.floor(from.x + sx * i)
    const by = Math.floor(from.y + sy * i)
    const bz = Math.floor(from.z + sz * i)
    if (bx === lastBx && by === lastBy && bz === lastBz) continue
    lastBx = bx; lastBy = by; lastBz = bz

    try {
      // Check foot and head level
      const foot = bot.blockAt(new Vec3(bx, by, bz))
      const head = bot.blockAt(new Vec3(bx, by + 1, bz))
      if (!foot || !head) return false
      if (!PASSABLE.has(foot.name) && !TRANSPARENT.has(foot.name)) return false
      if (!PASSABLE.has(head.name) && !TRANSPARENT.has(head.name)) return false
      // Check for hazards at foot level
      const ground = bot.blockAt(new Vec3(bx, by - 1, bz))
      if (!ground) return false
      if (navMode() === 'safe' && (HAZARDS.has(foot.name) || HAZARDS.has(ground.name))) return false
      // Check ground exists (no bottomless pits)
      if (PASSABLE.has(ground.name) || TRANSPARENT.has(ground.name)) {
        const below2 = bot.blockAt(new Vec3(bx, by - 2, bz))
        if (below2 && (PASSABLE.has(below2.name) || TRANSPARENT.has(below2.name))) {
          // 2+ block drop, not walkable LOS
          return false
        }
      }
    } catch (e) { return false }
  }
  return true
}

// Internal sub-goal helper for cardinalWalk (NOT a cascade strategy). Picks the
// best intermediate sub-goal toward target from the honest `blocks` DB (LOS-seen,
// fed by the omni surveyForNav) — NOT the old angular castVisionRays. Returns a
// known-walkable Vec3 cell meaningfully closer to the target, or null.
// Precondition: caller has just run surveyForNav, so the DB reflects surroundings.
function findWaypoint(target) {
  const bot = state.bot
  const pos = bot.entity.position
  const px = Math.floor(pos.x), py = Math.round(pos.y), pz = Math.floor(pos.z)
  const targetDist = pos.distanceTo(target)

  const R = 16        // horizontal search radius (blocks)
  const YBAND = 3     // vertical band around current Y
  let bestPos = null
  let bestScore = -Infinity

  for (let dx = -R; dx <= R; dx++) {
    for (let dz = -R; dz <= R; dz++) {
      const horiz = Math.sqrt(dx * dx + dz * dz)
      if (horiz < 3 || horiz > R) continue   // must be a real, in-range move
      for (let dy = -YBAND; dy <= YBAND; dy++) {
        const x = px + dx, y = py + dy, z = pz + dz
        // Known-walkable: foot+head known-clear, known floor below, no hazards.
        if (!_pKnownClear(x, y, z) || !_pKnownClear(x, y + 1, z)) continue
        if (!(_pKnownSolid(x, y - 1, z) || _pSurface(x, y, z))) continue
        if (_pHazard(x, y, z) || _pHazard(x, y - 1, z)) continue

        const cell = new Vec3(x + 0.5, y, z + 0.5)
        const cellToTarget = cell.distanceTo(target)
        if (cellToTarget >= targetDist - 1) continue   // must make progress

        // Prefer cells closer to target, with a mild pull toward longer reaches.
        const score = (targetDist - cellToTarget) * 2 + horiz
        if (score > bestScore) { bestScore = score; bestPos = cell }
      }
    }
  }

  return bestPos
}

// ─── Digging Strategies ────────────────────────────────────────────

// Dig ONE step of a tunnel toward target. Returns to planner after each step.
// Never digs straight down (block bot is standing on).
async function tunnelStep(tx, ty, tz, ctx = {}) {
  const bot = state.bot
  // Water: don't skip — navMode() allows water steps when bot is in water

  const cur = bot.entity.position
  const dx = tx - cur.x, dy = ty - cur.y, dz = tz - cur.z
  const horizDist = Math.sqrt(dx * dx + dz * dz)

  // Block coordinates — Math.floor, not Math.round
  const cx = Math.floor(cur.x), cy = Math.round(cur.y), cz = Math.floor(cur.z)

  // Decide direction + vertical intent.
  let stepY = 0, sx = 0, sz = 0
  const goal = ctx.goal
  const heading = goal && goal.kind === 'heading'
  if (heading) {
    // ── Heading mode (directional, predicate-terminated goal) ───────
    // Direction was COMMITTED once by the goal and is simply FOLLOWED here — no
    // per-step re-derivation from a target XZ, so the heading can't flip sign or
    // reverse. A directional tunnel stays at one Y level (flat); the DRIVER
    // decides when to stop (goal.until, e.g. a wall ahead or open sky).
    sx = goal.dir[0]; sz = goal.dir[1]
  } else {
    // ── Coordinate mode: derive heading + vertical intent from the target ──
    if (dy > 2) stepY = 1
    else if (dy < -2) stepY = -1

    // Primary horizontal direction — only if there's meaningful horizontal distance
    if (horizDist > 1.5) {
      if (Math.abs(dx) >= Math.abs(dz)) sx = dx > 0 ? 1 : -1
      else sz = dz > 0 ? 1 : -1
    } else if (stepY === 0) {
      // Very close horizontally, no vertical diff — just pick the bigger axis
      if (Math.abs(dx) >= Math.abs(dz)) sx = dx > 0 ? 1 : -1
      else sz = dz > 0 ? 1 : -1
    }
    // else: primarily vertical movement, sx=sz=0
  }

  // Purely vertical (target directly above/below) — use staircase pattern
  if (sx === 0 && sz === 0 && stepY !== 0) {
    // Pick a horizontal direction to dig into (can't dig straight down safely)
    const dirs = [[1,0],[-1,0],[0,1],[0,-1]]
    for (const [ddx, ddz] of dirs) {
      const fb = bot.blockAt(new Vec3(cx + ddx, cy + (stepY < 0 ? -1 : 0), cz + ddz))
      if (fb && !TRANSPARENT.has(fb.name)) { sx = ddx; sz = ddz; break }
    }
    if (sx === 0 && sz === 0) { sx = 1 }  // fallback
  }

  const tgtDesc = heading ? `heading (${sx},${sz})` : `target=${tx},${ty},${tz}`
  console.log(`  tunnelStep: pos=${Math.round(cur.x)},${cy},${Math.round(cur.z)} → dir=(${sx},${stepY},${sz}) ${tgtDesc}`)

  // Check for floating (no ground anywhere ahead)
  const belowBlock = bot.blockAt(new Vec3(cx, cy - 1, cz))
  const fwdFoot = bot.blockAt(new Vec3(cx + sx, cy, cz + sz))
  const fwdHead = bot.blockAt(new Vec3(cx + sx, cy + 1, cz + sz))
  const fwdBelow = bot.blockAt(new Vec3(cx + sx, cy - 1, cz + sz))
  const isFloating = belowBlock && TRANSPARENT.has(belowBlock.name)
    && fwdFoot && TRANSPARENT.has(fwdFoot.name)
    && fwdHead && TRANSPARENT.has(fwdHead.name)
    && fwdBelow && TRANSPARENT.has(fwdBelow.name)
  if (isFloating) {
    console.log('  tunnelStep: floating, waiting to land')
    bot.clearControlStates()
    await sleep(500)
    return false
  }

  const ny = cy + stepY

  // Dig the 2-3 blocks ahead
  if (stepY > 0) {
    // Going up: dig ceiling, then ahead at new height
    await digBlock(new Vec3(cx, cy + 2, cz))
    await digBlock(new Vec3(cx + sx, ny, cz + sz))
    await digBlock(new Vec3(cx + sx, ny + 1, cz + sz))
  } else if (stepY < 0) {
    // Going down: dig forward-and-down staircase, top first: each block is in
    // view only once the one above it is open.
    // Head space at current level
    await digBlock(new Vec3(cx + sx, ny + 2, cz + sz))
    await digBlock(new Vec3(cx + sx, ny + 1, cz + sz))
    await digBlock(new Vec3(cx + sx, ny, cz + sz))
  } else {
    // Level: dig foot and head ahead
    const cells = [new Vec3(cx + sx, cy, cz + sz), new Vec3(cx + sx, cy + 1, cz + sz)]
    const seen = aheadMaterials(ctx, cells, cy)
    if (!seen) return false
    const dug = await digCells(cells)
    noteMaterials(ctx, seen, dug, cy)
  }

  // Center on the perpendicular axis before stepping into the freshly-dug tunnel.
  // The tunnel is 1-wide, so its side blocks are solid walls — an off-center hitbox
  // would clip them. Replaces the old corner-dig hack, which widened the tunnel
  // (destroying extra blocks) instead of just centering the bot.
  if (state.abortSignal) return false
  await centerInBlock(bot, { axis: sx !== 0 ? 'z' : 'x' })

  // Walk forward into the cleared space
  if (state.abortSignal) return false

  if (stepY > 0) {
    // Check floor ahead exists for jumping up
    const floorAhead = bot.blockAt(new Vec3(cx + sx, cy, cz + sz))
    if (!floorAhead || TRANSPARENT.has(floorAhead.name)) {
      console.log('  tunnelStep: no floor ahead for up-step, going level instead')
      stepY = 0
    }
  }

  const mode = navMode()
  const stepResult = await liveStep(bot, sx, sz, { mode })
  if (!stepResult.ok) { console.log(`  tunnelStep: liveStep blocked (${stepResult.type})`); ctx.why = `next step blocked (${stepResult.type})`; return false }

  // Record floor block as path
  const afterPos = bot.entity.position
  const fx = Math.floor(afterPos.x), fy = Math.round(afterPos.y) - 1, fz = Math.floor(afterPos.z)
  trackPathBlock(fx, fy, fz, 'tunnel')
  if (heading) ctx.advanced = (ctx.advanced || 0) + 1  // heading-goal progress
  return true
}

// The material stop of a directional staircase or tunnel (stopOnChange in movement.js).
// A step's materials are the cells it is about to break and the walls, floor and
// ceiling around the cells the step before broke (now open and in view), as vision
// saw them (the DB: an unseen cell doesn't count, so the dark hides it), plus what it
// really broke (a cell out of view until the ones above it were dug, or in the dark).
// The first step that meets a material the step before didn't (dirt → stone, coal in
// the wall, air = an opening, water, bedrock) flags ctx.materialChange. A step checks
// before it digs (aheadMaterials) and stops in front of the new material; what it
// then breaks unseen is checked after (noteMaterials).
const key = (p) => `${p.x},${p.y},${p.z}`
const NEIGHBOURS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]

function seenMaterials(cells) {
  return new Set(cells.map(p => dbBlock(p.x, p.y, p.z)).filter(n => n !== null).map(materialGroup))
}

function flagChange(ctx, now, y, where) {
  const prev = ctx.materials
  if (!prev || ctx.materialChange) return false
  const fresh = [...now].filter(g => !prev.has(g))
  if (fresh.length) ctx.materialChange = { from: [...prev], to: fresh, y, where }
  return fresh.length > 0
}

// → the step's seen materials, or null when they hold a new one (stop before digging).
function aheadMaterials(ctx, cells, y) {
  if (ctx.goal?.kind !== 'heading') return new Set()   // a goto has a target: no stop
  const p = state.bot.entity.position
  const body = [0, 1].map(dy => new Vec3(Math.floor(p.x), Math.round(p.y) + dy, Math.floor(p.z)))
  const corridor = ctx.corridor || (ctx.corridor = new Set())
  for (const c of [...body, ...cells]) corridor.add(key(c))
  const walls = []
  for (const c of ctx.lastCells || body) {
    for (const [dx, dy, dz] of NEIGHBOURS) {
      const n = c.offset(dx, dy, dz)
      if (!corridor.has(key(n))) walls.push(n)
    }
  }
  if ([...cells, ...walls].some(c => dbBlock(c.x, c.y, c.z) === null)) surveyForNav({ maxDistance: 6 })
  const ahead = seenMaterials(cells), around = seenMaterials(walls)
  if (flagChange(ctx, ahead, y, 'ahead') || flagChange(ctx, around, y, 'around')) return null
  ctx.lastCells = cells
  return new Set([...ahead, ...around])
}

function noteMaterials(ctx, seen, results, y) {
  if (ctx.goal?.kind !== 'heading') return
  const now = new Set(seen)
  for (const r of results) if (r?.ok) now.add(materialGroup(r.block))
  if (!now.size) return
  flagChange(ctx, now, y, 'dug')
  ctx.materials = now
}

// Dig staircase: one step up or down toward target Y.
// Never digs the block the bot is standing on.
async function staircaseStep(tx, ty, tz, ctx = {}) {
  const bot = state.bot
  // Water: don't skip — navMode() allows water steps when bot is in water

  const cur = bot.entity.position
  const curY = Math.round(cur.y)
  let needUp, needDown, stepX = 0, stepZ = 0

  const goal = ctx.goal
  if (goal && goal.kind === 'heading') {
    // ── Heading mode (directional, predicate-terminated goal) ───────
    // Direction + up/down pattern were COMMITTED once by the goal and are simply
    // FOLLOWED here — no per-step re-derivation from a target XZ, so there is no
    // overshoot and no 180° reversal. The DRIVER decides when to stop (goal.until,
    // e.g. y<=30 or a wall ahead); this step just keeps cutting the staircase.
    stepX = goal.dir[0]; stepZ = goal.dir[1]
    needUp = goal.pattern === 'up'
    needDown = goal.pattern === 'down'
    if (!needUp && !needDown) return false  // a heading staircase must ascend or descend
    ctx.lastStairDir = [stepX, stepZ]
  } else {
    // ── Coordinate mode (reach a target Y) ──────────────────────────
    needUp = ty > curY
    needDown = ty < curY
    if (!needUp && !needDown) return false // already at target Y

    // Pick direction toward target, but NEVER reverse 180° — that would dig
    // through the staircase we just built. If the target flips to the opposite
    // direction, offset sideways (turn 90°) first to avoid destroying our steps.
    const dx0 = tx - cur.x, dz0 = tz - cur.z
    const dist0 = Math.sqrt(dx0 * dx0 + dz0 * dz0)

    // Compute the "ideal" direction toward target
    let idealX = 0, idealZ = 0
    if (Math.abs(dx0) >= Math.abs(dz0)) idealX = dx0 > 0 ? 1 : -1
    else idealZ = dz0 > 0 ? 1 : -1

    if (ctx.lastStairDir) {
      const lastX = ctx.lastStairDir[0], lastZ = ctx.lastStairDir[1]
      // Check if ideal direction is a 180° reversal of last direction
      const isReverse = (idealX === -lastX && idealX !== 0) || (idealZ === -lastZ && idealZ !== 0)
      if (isReverse) {
        // Turn 90° instead of reversing — pick a perpendicular direction
        // If we were going along X, turn to Z axis (and vice versa)
        if (lastX !== 0) {
          // Was moving along X axis — turn to Z axis, pick side toward target
          stepX = 0
          stepZ = dz0 >= 0 ? 1 : -1
          if (stepZ === 0) stepZ = 1
        } else {
          // Was moving along Z axis — turn to X axis, pick side toward target
          stepZ = 0
          stepX = dx0 >= 0 ? 1 : -1
          if (stepX === 0) stepX = 1
        }
        console.log(`  stairDir: would reverse 180° — turning 90° instead (${lastX},${lastZ} → ${stepX},${stepZ})`)
      } else if (dist0 <= 3) {
        // Close to target X/Z — keep same direction to avoid zigzag
        stepX = lastX
        stepZ = lastZ
      } else {
        // Far enough and not reversing — go toward target
        stepX = idealX
        stepZ = idealZ
      }
    } else {
      // No last direction — pick ideal or fallback
      if (dist0 >= 1) {
        stepX = idealX
        stepZ = idealZ
      } else {
        stepX = 1
      }
    }
    ctx.lastStairDir = [stepX, stepZ]
  }

  const cx = Math.floor(cur.x), cz = Math.floor(cur.z)

  // Climbing: check for a drop beyond the step (bot momentum can overshoot the step
  // and land past it). The block at curY two ahead is the floor past the step.
  // Not when descending: there those two cells are the body and head room of the step
  // after next, so a block placed there gets dug out again two steps later, and it
  // stops the staircase as a "material change". (Going down an existing staircase, it
  // filled one per step.)
  const beyond = needUp && bot.blockAt(new Vec3(cx + stepX * 2, curY, cz + stepZ * 2))
  const beyondBelow = needUp && bot.blockAt(new Vec3(cx + stepX * 2, curY - 1, cz + stepZ * 2))
  if (beyond && TRANSPARENT.has(beyond.name) && beyondBelow && TRANSPARENT.has(beyondBelow.name)) {
    // Drop beyond step — try to place a safety block
    const placePos = new Vec3(cx + stepX * 2, curY, cz + stepZ * 2)
    const placeableSlot = bot.inventory.items().find(i => isPlaceable(i.name))
    if (placeableSlot) {
      const placedName = await placeBlockAt(placeableSlot, placePos)
      if (placedName) {
        logGameEvent('place', placedName, 1, placePos.x, placePos.y, placePos.z, { reason: 'staircase' })
        console.log(`  stairUp: placed safety block at ${placePos}`)
      }
    }
  }

  if (needUp) {
    // Traditional staircase up: the block ahead at feet level is the step.
    // Dig above head for jump room, dig ahead at +1 and +2 for body space,
    // keep ahead at +0 solid as the step, then jump-walk onto it.
    const beforeY = bot.entity.position.y
    // Digs the climb needed but digBlock refused, so a failed step can say why.
    const refused = [], dug = []
    const dig = async (p) => {
      const r = await digBlock(p)
      dug.push(r)
      if (r && !r.ok && r.reason !== 'not_diggable') refused.push({ p, r })
    }

    // What this step breaks: the head room above, and body space ahead one up.
    const cells = [new Vec3(cx, curY + 2, cz), new Vec3(cx + stepX, curY + 1, cz + stepZ), new Vec3(cx + stepX, curY + 2, cz + stepZ)]
    const seen = aheadMaterials(ctx, cells, curY)
    if (!seen) return false

    // Ensure current body space is clear (might be stuck in stone)
    await dig(new Vec3(cx, curY, cz))
    await dig(new Vec3(cx, curY + 1, cz))
    if (state.abortSignal) return false

    // Check if step block ahead is solid; if not, place one
    const stepPos = new Vec3(cx + stepX, curY, cz + stepZ)
    const stepBlock = bot.blockAt(stepPos)
    if (!stepBlock || TRANSPARENT.has(stepBlock.name)) {
      const placeableSlot = bot.inventory.items().find(i => isPlaceable(i.name))
      if (!placeableSlot) {
        console.log('  stairUp: no blocks for step')
        ctx.why = 'no placeable blocks to build a step up'
        return false
      }
      // The server refuses a block where the bot's hitbox is. Standing off-center
      // toward the step (e.g. after a short climb) pokes the hitbox into the step
      // cell, so center on the step axis first.
      await centerInBlock(bot, { axis: stepX !== 0 ? 'x' : 'z' })
      const placedName = await placeBlockAt(placeableSlot, stepPos)
      if (!placedName) {
        console.log(`  stairUp: couldn't place step (no valid placement)`)
        return false
      }
      logGameEvent('place', placedName, 1, cx + stepX, curY, cz + stepZ, { reason: 'staircase' })
      console.log(`  stairUp: placed step at ${cx + stepX},${curY},${cz + stepZ}`)
    }

    // Dig above head at current pos for jump clearance. First: the block ahead at +2
    // is only in view through it.
    await dig(new Vec3(cx, curY + 2, cz))
    // Dig space for body at +1 level ahead (feet after stepping up)
    await dig(new Vec3(cx + stepX, curY + 1, cz + stepZ))
    // Dig space for head at +2 level ahead
    await dig(new Vec3(cx + stepX, curY + 2, cz + stepZ))
    noteMaterials(ctx, seen, dug, curY + 1)
    if (state.abortSignal) return false

    // Reveal the step cells before the STRICT liveStep — an unsurveyed (unknown)
    // step block makes dbCanUp reject the climb even when the step is really there.
    if (dbBlock(cx + stepX, curY, cz + stepZ) === null ||
        dbBlock(cx + stepX, curY + 1, cz + stepZ) === null) {
      surveyForNav({ maxDistance: 16 })
    }

    // Step up using liveStep (handles walk-into-wall + jump + landing verification)
    const upMode = navMode()
    const upResult = await liveStep(bot, stepX, stepZ, { mode: upMode })
    if (!upResult.ok) {
      console.log(`  stairUp: liveStep failed (${upResult.type})`)
      ctx.why = refused.length
        ? `step up blocked: ${refused.map(({ p, r }) => `won't dig ${p.x},${p.y},${p.z} (${refusalText(r)})`).join('; ')}`
        : `step up blocked (${upResult.type})`
      return false
    }
    bot.clearControlStates()
    await sleep(150) // let physics settle

    const afterY = Math.round(bot.entity.position.y)
    const landPos = bot.entity.position
    console.log(`  stairUp: Y ${Math.round(beforeY)}→${afterY} ground=${bot.entity.onGround} pos=${landPos.x.toFixed(1)},${landPos.y.toFixed(1)},${landPos.z.toFixed(1)}`)

    if (afterY <= Math.round(beforeY)) return false
    ctx.advanced = (ctx.advanced || 0) + 1  // real ascent — heading-goal progress
  } else {
    // Going down — proper descending staircase: dig the block one ahead and one below,
    // plus head clearance. Bot walks forward and drops 1 block onto the new floor.
    // This creates a step pattern that can be climbed back up by jumping.
    //
    //  Before:     After (side view, going right):
    //  [B]##       [B]__
    //  ####         #[B]__    <- bot drops 1 block
    //  ####          ####
    //
    // Top first: each block is in view only once the one above it is open: head clearance,
    // the body space to walk into, then the new floor level.
    const cells = [1, 0, -1].map(dy => new Vec3(cx + stepX, curY + dy, cz + stepZ))
    const seen = aheadMaterials(ctx, cells, curY)
    if (!seen) return false
    const dug = await digCells(cells)
    noteMaterials(ctx, seen, dug, curY - 1)

    if (state.abortSignal) return false

    // Check for hazards below the new floor
    if (navMode() === 'safe') {
      const below2 = bot.blockAt(new Vec3(cx + stepX, curY - 2, cz + stepZ))
      if (below2 && HAZARDS.has(below2.name)) {
        console.log('  staircaseDown: hazard below, aborting')
        ctx.why = `${below2.name} under the next step`
        return false
      }
    }
    // Check the new floor exists (don't drop into a void)
    const newFloor = bot.blockAt(new Vec3(cx + stepX, curY - 2, cz + stepZ))
    if (newFloor && TRANSPARENT.has(newFloor.name)) {
      // No solid floor 2 below — check 3 below
      const below3 = bot.blockAt(new Vec3(cx + stepX, curY - 3, cz + stepZ))
      if (!below3 || TRANSPARENT.has(below3.name)) {
        console.log('  staircaseDown: no floor below, too deep to drop')
        ctx.why = 'no floor ahead — open drop of 3+ blocks, nothing to cut a step into'
        return false
      }
    }

    // Reveal the landing cells before the STRICT liveStep. We just dug the body
    // space, but the floor the bot DROPS ONTO (curY-2 and below) was never
    // surveyed, so the DB has it as "unknown" — and dbCanDown rejects unknown,
    // making a perfectly good drop "block" on a phantom (the old staircase-stuck
    // bug). We're adjacent and looking into the freshly-dug opening, so an omni
    // survey here is LOS-honest. (cardinalWalk does the same — see ~line 1211.)
    if (dbBlock(cx + stepX, curY - 1, cz + stepZ) === null ||
        dbBlock(cx + stepX, curY - 2, cz + stepZ) === null ||
        dbBlock(cx + stepX, curY - 3, cz + stepZ) === null) {
      surveyForNav({ maxDistance: 16 })
    }

    // Step forward into the gap — bot drops 1 block
    const downMode = navMode()
    const downStep = await liveStep(bot, stepX, stepZ, { mode: downMode })
    if (!downStep.ok) { console.log('  staircaseDown: liveStep blocked'); ctx.why = `next step down blocked (${downStep.type})`; return false }
    await sleep(200) // let physics settle after drop

    const afterY = Math.round(bot.entity.position.y)
    console.log(`  staircaseDown: Y ${curY}→${afterY} pos=${bot.entity.position.x.toFixed(1)},${bot.entity.position.y.toFixed(1)},${bot.entity.position.z.toFixed(1)}`)
    if (afterY < curY) ctx.advanced = (ctx.advanced || 0) + 1  // real descent — heading-goal progress
  }

  // Record step block and floor support as path blocks
  const ap = bot.entity.position
  const sx2 = Math.floor(ap.x), sy2 = Math.round(ap.y), sz2 = Math.floor(ap.z)
  trackPathBlock(sx2, sy2 - 1, sz2, 'staircase')  // floor under feet
  trackPathBlock(sx2, sy2, sz2, 'staircase')        // feet level (the step itself)

  return true
}

// ─── Pillar Up ───────────────────────────────────────────────────

// Tower up: jump + place block under self, repeat. For gaining height on the surface.
async function pillarUp(targetY, maxBlocks = 5) {
  const bot = state.bot
  let blocksPlaced = 0

  for (let i = 0; i < maxBlocks; i++) {
    if (Math.round(bot.entity.position.y) >= targetY) break

    // Find placeable block in inventory
    const slot = bot.inventory.items().find(it => isPlaceable(it.name))
    if (!slot) {
      console.log('  pillarUp: no placeable blocks left')
      break
    }

    // Check for ceiling before jumping — dig if blocked
    const headY = Math.floor(bot.entity.position.y) + 2
    const ceilPos = new Vec3(Math.floor(bot.entity.position.x), headY, Math.floor(bot.entity.position.z))
    const ceiling = bot.blockAt(ceilPos)
    if (ceiling && !PASSABLE.has(ceiling.name) && !TRANSPARENT.has(ceiling.name)) {
      console.log(`  pillarUp: ceiling ${ceiling.name} at Y=${headY}, digging`)
      const dug = await digBlock(ceilPos, { reason: 'pillar_clearance' })
      if (!dug.ok) { console.log('  pillarUp: can\'t clear ceiling'); break }
    }

    await raceAbort(bot.equip(slot, 'hand'), 10000)

    // Record the Y we're standing on — we need to place at this Y
    const startY = Math.floor(bot.entity.position.y)
    const bx = Math.floor(bot.entity.position.x)
    const bz = Math.floor(bot.entity.position.z)
    const groundPos = new Vec3(bx, startY - 1, bz)
    const groundBlock = bot.blockAt(groundPos)
    if (!groundBlock || PASSABLE.has(groundBlock.name)) {
      console.log('  pillarUp: no solid ground to pillar from')
      break
    }

    // Look straight down before jumping
    await bot.look(bot.entity.yaw, -Math.PI / 2, true) // mineflayer pitch: -π/2 = straight down

    // Jump and wait until we're above our starting Y
    bot.setControlState('jump', true)
    let atPeak = false
    for (let w = 0; w < 10; w++) {
      await sleep(50)
      if (bot.entity.position.y >= startY + 0.8) { atPeak = true; break }
    }

    if (!atPeak) {
      bot.setControlState('jump', false)
      await sleep(300)
      continue
    }

    // Place block at startY (on top of ground block) using the ground as reference
    try {
      const ref = bot.blockAt(groundPos)
      if (ref && !PASSABLE.has(ref.name)) {
        await raceAbort(bot.placeBlock(ref, new Vec3(0, 1, 0)), 10000)
        blocksPlaced++
        trackPathBlock(bx, startY, bz, 'pillar')
        logGameEvent('place', slot.name, 1, bx, startY, bz, { reason: 'pillar' })
      }
    } catch (e) {
      // If blockUpdate timeout, check if block was actually placed
      const placed = bot.blockAt(new Vec3(bx, startY, bz))
      if (placed && !PASSABLE.has(placed.name) && placed.name !== groundBlock.name) {
        blocksPlaced++ // block placed despite timeout
        trackPathBlock(bx, startY, bz, 'pillar')
      } else {
        console.log(`  pillarUp: place failed: ${e.message}`)
      }
    }

    bot.setControlState('jump', false)
    await sleep(400) // wait to land on placed block

    if (state.abortSignal) break
  }

  console.log(`  pillarUp: placed ${blocksPlaced} blocks, Y now ${Math.round(bot.entity.position.y)}`)
  return blocksPlaced > 0
}

// ─── Environment Detection ────────────────────────────────────────

// Detect if bot is underground using vision rays (ceiling + no sky)
function isUnderground() {
  const v = castVisionRays(8, 16, 'reach')
  return v && !v.skyVisible && v.ceilingAbove > 0 && v.ceilingAbove < 30
}

// Execute dbPathfind strategy: compute path, walk to next waypoint
async function execDbPathfind(tx, ty, tz, range, ctx = {}) {
  const bot = state.bot
  const pos = bot.entity.position
  const sx = Math.floor(pos.x), sy = Math.round(pos.y), sz = Math.floor(pos.z)

  // Check cache (cross-step state lives on the driver-owned ctx)
  if (ctx.dbPath && ctx.dbPath.target === `${tx},${ty},${tz}`) {
    const age = Date.now() - ctx.dbPath.time
    const pathDist = pos.distanceTo(new Vec3(ctx.dbPath.path[ctx.dbPath.idx].x, ctx.dbPath.path[ctx.dbPath.idx].y, ctx.dbPath.path[ctx.dbPath.idx].z))
    if (age > 10000 || pathDist > 5) ctx.dbPath = null // stale or diverged
  }

  let path, idx
  if (ctx.dbPath && ctx.dbPath.target === `${tx},${ty},${tz}`) {
    path = ctx.dbPath.path
    idx = ctx.dbPath.idx
  } else {
    path = dbAstar(sx, sy, sz, tx, ty, tz)
    if (!path || path.length < 2) return false
    idx = 0
    ctx.dbPath = { path, idx, target: `${tx},${ty},${tz}`, time: Date.now() }
  }

  // Advance idx to closest point on path to current position
  let bestDist = Infinity
  for (let i = idx; i < path.length; i++) {
    const d = pos.distanceTo(new Vec3(path[i].x + 0.5, path[i].y, path[i].z + 0.5))
    if (d < bestDist) { bestDist = d; idx = i }
    else break // path is sequential, stop once we start getting farther
  }

  // Follow path from current index using liveStep
  const subPath = path.slice(idx)
  const mode = navMode()
  console.log(`  nav: strategy=dbPathfind (step ${idx}/${path.length - 1}, following ${subPath.length} nodes)`)
  state.navigationStatus = `dbPathfind ${subPath.length} steps`
  const ok = await followPath(bot, subPath, { modeFunc: navMode })
  // Update path index to where we got
  const fp = bot.entity.position
  for (let i = idx; i < path.length; i++) {
    if (path[i].x === Math.floor(fp.x) && path[i].z === Math.floor(fp.z)) ctx.dbPath.idx = i
  }
  return ok
}

// ─── Cardinal Walk (optimistic-frontier A*) ───────────────────────
// Walk toward target along an optimistic plan. Bounded to `maxSteps` successful
// steps so control returns to the navigateTo cascade. Returns true if forward
// progress was made (cascade resets fail counts and calls us again).
async function cardinalWalk(tx, ty, tz, maxSteps = 15, range = 2) {
  const bot = state.bot
  const mode = navMode()
  const target = new Vec3(tx, ty, tz)
  const startDist = bot.entity.position.distanceTo(target)

  surveyForNav({ maxDistance: 32 })
  const avoid = new Set()
  // Effective goal the path + replans aim at: normally the real target, but when
  // there is no optimistic path to it, an intermediate sub-goal (the former
  // 'waypoint' cascade strategy, now an INTERNAL fallback — sub-goal selection
  // belongs inside the executor; only executor-cascading lives in navigateTo).
  // findWaypoint returns the best closer, known-reachable cell from the honest DB;
  // reaching it repositions the bot and reveals map, and the cascade re-attempts
  // the real target next round. Arrival/return still measure the real target,
  // which findWaypoint guarantees is farther than the sub-goal, so reaching the
  // sub-goal still scores as progress.
  let gx = tx, gy = ty, gz = tz
  // The walk is done within `range` of the real target, so plan to that; a sub-goal
  // is a cell to stand on, planned exactly.
  const goalRange = () => (gx === tx && gy === ty && gz === tz ? range : 0)
  let path = planFromHere(gx, gy, gz, mode, avoid, goalRange())
  if (!path) {
    const sub = findWaypoint(target)
    if (!sub) { console.log(`  cardinalWalk: no optimistic path to ${tx},${ty},${tz} and no sub-goal`); return false }
    gx = Math.floor(sub.x); gy = Math.round(sub.y); gz = Math.floor(sub.z)
    console.log(`  cardinalWalk: no path to target → sub-goal ${gx},${gy},${gz}`)
    path = planFromHere(gx, gy, gz, mode, avoid, goalRange())
    if (!path) { console.log(`  cardinalWalk: no path to sub-goal ${gx},${gy},${gz} either`); return false }
  }
  console.log(`  cardinalWalk: optimistic path ${path.length} nodes toward ${gx},${gy},${gz}`)

  let idx = 0, stepsDone = 0, replans = 0, sinceSurvey = 0
  // ── Backtracking + oscillation handling ─────────────────────────────────────
  // Every successful liveStep is an `ok`, so the failure-driven `avoid` below never
  // fires when the bot is merely circling: it steps into fog, the resurvey turns the
  // route ahead into a wall, and the replan routes it BACK through the just-vacated
  // cells (optimistically open again). Two complementary cures:
  //
  // (1) DEAD-END FILLING — proper backtracking. A cell is a confirmed dead end when
  //     every cardinal exit EXCEPT the one we arrived through is closed: a known
  //     wall/hazard or an already-blacklisted cell. (Fog counts as OPEN — the
  //     optimistic neighbour fn returns it — so we go look rather than blacklist
  //     prematurely.) Blacklist it ("never enter again"); the only move left is back
  //     the way we came, so a dead-end corridor peels inside-out, innermost cell
  //     first, until the bot pops out at a real junction. A junction is NEVER wrongly
  //     jailed: it keeps >1 non-arrival exit, so it can't meet the rule until all its
  //     branches are themselves dead — which is exactly when it should.
  //
  // (2) HEADWAY bail. Dead-end filling only peels ≤1-wide protrusions; a FAT pocket
  //     (a 2-D room whose every cell keeps ≥2 open neighbours) it can never seal.
  //     Catch that separately: reaching new ground or getting closer is progress;
  //     re-treading known cells without gaining for STALL_LIMIT arrivals ⇒ bail and
  //     let the nav cascade escalate (dig / staircase / give up).
  const seen = new Set()             // every distinct cell stood on this run (frontier)
  let bestDist = bot.entity.position.distanceTo(target)
  let stall = 0, lastCell = null, cameFrom = null
  const STALL_LIMIT = 6
  while (stepsDone < maxSteps) {
    if (state.abortSignal) break
    const pos = bot.entity.position
    const dist = pos.distanceTo(target)
    if (arrived(pos, tx, ty, tz, range)) return true

    const cx = Math.floor(pos.x), cy = Math.round(pos.y), cz = Math.floor(pos.z)
    const vk = `${cx},${cy},${cz}`
    if (vk !== lastCell) {             // a genuine arrival (loop also spins w/o moving)
      // (1) Dead-end filling — blacklist + retreat when the only opening is the way back.
      const back = cameFrom ? `${Math.sign(cameFrom.x - cx)},${Math.sign(cameFrom.z - cz)}` : null
      if (back && back !== '0,0') {
        const dirs = new Set()
        for (const n of _pNeighbors(cx, cy, cz, mode, avoid)) dirs.add(`${Math.sign(n.x - cx)},${Math.sign(n.z - cz)}`)
        dirs.delete(back)              // ignore the exit we came in through
        if (dirs.size === 0) {         // nothing else open ⇒ dead end
          avoid.add(vk)
          const np = planFromHere(gx, gy, gz, mode, avoid, goalRange())
          if (!np) { console.log(`  cardinalWalk: dead end at ${vk}, region sealed → bailing`); break }
          console.log(`  cardinalWalk: dead end at ${vk} → blacklisted, backtracking`)
          path = np; idx = 0; lastCell = vk; cameFrom = null
          continue
        }
      }
      // (2) Headway — open-room oscillation safety (what dead-end filling can't seal).
      lastCell = vk
      const newCell = !seen.has(vk); seen.add(vk)
      const closer = dist < bestDist - 0.5; if (closer) bestDist = dist
      if (closer || newCell) stall = 0
      else if (++stall >= STALL_LIMIT) {
        console.log(`  cardinalWalk: no headway for ${STALL_LIMIT} moves (open-room oscillation), bailing at ${vk}`)
        break
      }
    }

    // advance past nodes already reached
    while (idx < path.length - 1) {
      const n = path[idx]
      if (n.x === cx && n.z === cz && Math.abs(n.y - cy) <= 1) { idx++; continue }
      break
    }
    if (idx >= path.length) break

    const next = path[idx]
    let dx = Math.sign(next.x - cx), dz = Math.sign(next.z - cz)
    if (dx !== 0 && dz !== 0) { if (Math.abs(next.x - cx) >= Math.abs(next.z - cz)) dz = 0; else dx = 0 }
    if (dx === 0 && dz === 0) { idx++; continue }
    const nx = cx + dx, nz = cz + dz

    // look-to-reveal: if the destination cell is unknown, omni-survey to make it
    // honest before the STRICT liveStep (which blocks on unknown). Omni needs no turn.
    if (dbBlock(nx, cy, nz) === null || dbBlock(nx, cy + 1, nz) === null || dbBlock(nx, cy - 1, nz) === null) {
      surveyForNav({ maxDistance: 18 })
    }

    // A straight stretch the DB already confirms walkable is sprinted in one go,
    // braking once at its end, instead of stopping at every cell.
    const run = knownStraightRun(path, idx, cx, cy, cz, dx, dz, mode)
    let res
    if (run >= 2) {
      // cells at the bot's own height: the plan's y can sit one off (e.g. on snow layers)
      const cells = Array.from({ length: run + 1 }, (_, i) => ({ x: cx + dx * i, y: cy, z: cz + dz * i }))
      const ok = await sprintRun(bot, cells, 0, run)
      if (!ok) {                         // landed >1 block off — re-derive from where it stands
        if (++replans > 6) { console.log(`  cardinalWalk: replan budget exhausted`); break }
        continue
      }
      for (let i = 1; i < run; i++) seen.add(`${cx + dx * i},${cy},${cz + dz * i}`)
      idx += run - 1                     // the run's last node, which the advance loop skips
      res = { ok: true, steps: run }
    } else {
      res = await liveStep(bot, dx, dz, { mode })
      res.steps = 1
    }
    if (res.ok) {
      stepsDone += res.steps
      // the cell left to arrive at the run's end → arrival dir at the next
      cameFrom = { x: cx + dx * (res.steps - 1), y: cy, z: cz + dz * (res.steps - 1) }
      sinceSurvey += res.steps
      if (sinceSurvey >= 4) {
        sinceSurvey = 0
        surveyForNav({ maxDistance: 28 })
        // a node still ahead turned out to be a real wall → replan
        let blockedAhead = false
        for (let i = idx; i < path.length; i++) {
          if (_pKnownSolid(path[i].x, path[i].y, path[i].z) || _pKnownSolid(path[i].x, path[i].y + 1, path[i].z)) { blockedAhead = true; break }
        }
        if (blockedAhead) {
          if (++replans > 6) break
          const np = planFromHere(gx, gy, gz, mode, avoid, goalRange())
          if (!np) break
          path = np; idx = 0
        }
      }
      continue
    }

    // Step blocked. Resurvey; if the destination is now a real obstacle replan,
    // else it's unrevealable — avoid it so the next plan routes around.
    surveyForNav({ maxDistance: 20 })
    avoid.add(`${next.x},${next.y},${next.z}`)
    if (!_pKnownClear(nx, cy, nz) || !_pKnownClear(nx, cy + 1, nz)) avoid.add(`${nx},${cy},${nz}`)
    if (++replans > 6) { console.log(`  cardinalWalk: replan budget exhausted`); break }
    const np = planFromHere(gx, gy, gz, mode, avoid, goalRange())
    if (!np) { console.log(`  cardinalWalk: boxed in after ${replans} replans`); break }
    path = np; idx = 0
  }

  const endDist = bot.entity.position.distanceTo(target)
  return endDist < startDist - 0.5
}

// ─── Isolated single-strategy driver ──────────────────────────────
// Runs ONE strategy to completion in isolation: owns its own loop, timeout,
// abort handling, completion check, stuck-detection, error boundary, and a FRESH
// opaque per-run ctx. This is what makes a strategy "self-contained" — every
// navigation calls this directly with ONE strategy, NO cascade and NO fallback,
// so a strategy can never be silently overridden or undone by another (the old
// bug: cardinalWalk/dbPathfind climbing a staircase back up).
//
// The driver is PREDICATE-TERMINATED: it stops when goal.isDone(ctx). A coordinate
// goal's predicate is "within range of the point"; a heading goal's predicate is
// its `until` condition (y<=N, wall ahead, N steps). goal.progress(ctx) is a scalar
// where HIGHER = better; the driver flags "stuck" when it fails to increase. This
// is the one place that knows distance-to-point is just one kind of done — which
// is what makes directional digging ("staircase west until a wall") first-class.
//
// stepFn(ctx) executes ONE step (or a short burst); the DRIVER — not the step —
// decides done/failed. Cross-step memory (committed direction/pattern, cached
// path, advance counter) lives on ctx, born and discarded with this call. ctx.goal
// is set so the step can read its committed plan. Returns { ok, reason }.
// The deadline is published for digBlock: the loop checks it only between steps, and a
// step that starts just before it could otherwise run several 30 s digs past it (#35).
async function runStrategy(name, stepFn, goal, opts = {}) {
  const startTime = Date.now()
  state.navDeadline = startTime + (opts.timeout || 45000)
  try {
    return await strategyLoop(name, stepFn, goal, opts, startTime)
  } finally {
    state.navDeadline = null
  }
}

async function strategyLoop(name, stepFn, goal, opts, startTime) {
  const bot = state.bot
  const timeout = opts.timeout || 45000
  const stuckLimit = opts.stuckLimit || 4
  const ctx = { goal, advanced: 0 }   // fresh, opaque, per-run — owned by this driver
  let stuck = 0
  let best = goal.progress(ctx)
  const startedHurt = bot.health <= HEALTH_CRITICAL
  console.log(`\n  runStrategy[${name}]: ${goal.desc} (timeout=${Math.round(timeout / 1000)}s)`)
  while (true) {
    if (state.abortSignal) return { ok: false, reason: 'abort' }
    if (Date.now() - startTime > timeout) {
      console.log(color(c.yellow, `  runStrategy[${name}]: timeout (${goal.desc})`))
      return { ok: false, reason: 'timeout' }
    }

    if (goal.isDone(ctx)) {
      console.log(color(c.green, `  runStrategy[${name}]: done (${goal.desc})`))
      await require('./doors').restoreBehind(bot, null, null)   // a door we just walked through
      return { ok: true, reason: 'done' }
    }

    // Hostile / critical-status guard — same policy as the cascade.
    const check = preCheck({ ignoreMsgs: true, startedHurt })
    if (check && (check.interrupt === 'hostile' || check.interrupt === 'low_health' || check.interrupt === 'drowning')) {
      console.log(`  runStrategy[${name}]: ${check.interrupt}, aborting`)
      return { ok: false, reason: check.interrupt }
    }

    // One isolated step. A raceAbort timeout/abort from a wrapped mineflayer op
    // must not reject the driver — treat as a failed step and let the loop unwind.
    try {
      // Between two steps is a safe point: a torch asked for now goes up here, not at
      // the end. Its time doesn't count against this run's deadline.
      const interjected = await runInterjections()
      startTime += interjected
      if (state.navDeadline) state.navDeadline += interjected
      await stepFn(ctx)
    } catch (e) {
      if (e instanceof AbortError) { state.abortSignal = true; return { ok: false, reason: 'abort' } }
      console.log(color(c.yellow, `  runStrategy[${name}]: step threw (${e.message})`))
    }

    // A digging step hit a tool-gated block and digBlock REFUSED it (harvest/clear
    // intent, no drop-capable tool). Bail immediately so control returns to the AI
    // — which crafts the tool or re-issues with :skiptool (→ clear-no-tool, which
    // never sets this). This is the "think of using tools mid-digging" hook: it
    // fires on the FIRST such block, wasting none. Carry the tool name out so the
    // driver's failure message can name it after clearNavState wipes the flag.
    if (state.navToolNeed) {
      console.log(color(c.red, `  runStrategy[${name}]: needs a ${state.navToolNeed.need} — bailing so the AI can craft one or use :skiptool`))
      return { ok: false, reason: 'need_tool', need: state.navToolNeed.need, block: state.navToolNeed.block }
    }

    // Stuck-detection: any increase in the goal's progress scalar resets it.
    const p = goal.progress(ctx)
    if (p > best + 0.5) { stuck = 0; best = p }
    else if (++stuck >= stuckLimit) {
      console.log(color(c.red, `  runStrategy[${name}]: stuck — ${stuckLimit} steps with no progress (${goal.desc})`))
      return { ok: false, reason: 'stuck', why: ctx.why }
    }
  }
}

// One step of a non-digging directional walk (for "move west until a wall").
async function headingWalkStep(ctx) {
  const bot = state.bot, dir = ctx.goal.dir
  const p = bot.entity.position
  const cx = Math.floor(p.x), cy = Math.round(p.y), cz = Math.floor(p.z)
  // look-to-reveal so the STRICT liveStep doesn't block on unknown cells
  if (dbBlock(cx + dir[0], cy, cz + dir[1]) === null || dbBlock(cx + dir[0], cy + 1, cz + dir[1]) === null) {
    surveyForNav({ maxDistance: 18 })
  }
  const res = await liveStep(bot, dir[0], dir[1], { mode: navMode() })
  if (res.ok) ctx.advanced = (ctx.advanced || 0) + 1
  return res.ok
}

// Run a single directional (heading) strategy to a runtime stop-condition. No
// cascade — directional intent is always explicit. stratName picks the executor:
// 'staircase' digs a descending/ascending stair; 'move' walks without digging.
async function digHeading(stratName, dir, goalOpts = {}, opts = {}) {
  state.navSafetyMode = opts.allowHazards ? 'hazard' : (opts.mode || 'safe')
  state.navIntent = opts.intent || 'clear'
  state.navToolNeed = null
  const goal = headingGoal(dir, goalOpts)
  const stepFn = stratName === 'move' ? headingWalkStep
    : stratName === 'tunnel' ? (ctx) => tunnelStep(0, 0, 0, ctx)
    : (ctx) => staircaseStep(0, 0, 0, ctx)
  const res = await runStrategy(stratName, stepFn, goal, { timeout: opts.timeout || 60000, stuckLimit: opts.stuckLimit || 5 })
  clearNavState()
  if (!res.ok) {
    const p = state.bot.entity.position
    const toolInfo = getToolSummary(state.bot)
    const at = `at ${Math.floor(p.x)},${Math.round(p.y)},${Math.floor(p.z)}${toolInfo}`
    state.navFailReason = res.reason === 'need_tool'
      ? `${stratName} stopped: ${res.block || 'a block'} needs a ${res.need || 'better tool'} — hand-mining it drops nothing. Craft/equip one and re-issue, or append :skiptool to hand-mine through it anyway. ${at}`
      : `${stratName} ${res.reason}${res.why ? ` — ${res.why}` : ''} (${goal.desc}), ${at}`
    console.log(color(c.red, `  nav: ${state.navFailReason}`))
  }
  return res.ok
}

// ── mineflayer-pathfinder as the walker (default; --cardinal opts out) ──
// Replaces the 'walk' and 'pathfind' strategies with one bot.pathfinder.goto, using
// the Movements configured in bot.js. Explicit tunnel/staircase/pillar stay ours.
// The pathfinder plans from chunk data (bot.blockAt), not the vision-fed DB, so
// this mode knowingly breaks the no-x-ray rule.
const PATHFINDER_NAV = !process.argv.includes('--cardinal')
// A pathfinder walk with no movement this long ends, as a failure to debug: there is
// no fallback walker (the old one, cardinalWalk, took over mid-bridge and walked off a
// cliff). Long enough for planning, bridging and digging, which all stand still a while.
const NO_MOVE_MS = 15000
const NO_MOVE_DIST = 0.3

async function pathfinderWalk(tx, ty, tz, range, timeout, goal, movements = null) {
  const bot = state.bot
  console.log(`\n  pathfinder: GoalNear ${tx},${ty},${tz} r=${range} (timeout=${Math.round(timeout / 1000)}s)`)
  // Same hostile / critical-status guard runStrategy checks between steps, polled
  // here since goto is one long call. Clearing the goal makes goto reject.
  let reason = null
  // low_health stops a walk the bot gets badly hurt during. A walk begun already at
  // critical HP is the reaction to it (to shore, away from a mob); stopping it at
  // step 0 pinned the bot in place — it drowned 3 blocks off a beach at HP 3.
  const startedHurt = bot.health <= HEALTH_CRITICAL
  // No movement at all for NO_MOVE_MS (pinned at a wall, or thinking without a step): give up.
  let anchor = bot.entity.position.clone(), anchorAt = Date.now()
  const guard = setInterval(() => {
    const p = bot.entity.position
    // Digging or placing a block on the way stands still, and isn't stuck.
    if (p.distanceTo(anchor) >= NO_MOVE_DIST || bot.pathfinder.isMining() || bot.pathfinder.isBuilding()) { anchor = p.clone(); anchorAt = Date.now() }
    else if (Date.now() - anchorAt > NO_MOVE_MS && !goal.isDone()) {
      reason = `pathfinder stuck: no movement for ${NO_MOVE_MS / 1000}s`
      bot.pathfinder.setGoal(null)
      return
    }
    let check = null
    try { check = preCheck({ ignoreMsgs: true, startedHurt }) } catch (e) { return }   // abort: raceAbort handles it
    if (check && (check.interrupt === 'hostile' || check.interrupt === 'low_health' || check.interrupt === 'drowning')) {
      reason = check.interrupt
      bot.pathfinder.setGoal(null)
    }
  }, 250)
  // The walk's own rules (it may bridge and dig where the terraform gate allows), and a
  // record of every block it changes: logged; a placed one is kept from being dug as a
  // path block, a dug one goes through the no-unpermitted-breaking check first.
  const walkMovements = movements || bot.movementsFor?.walk
  if (walkMovements) bot.pathfinder.setMovements(walkMovements)
  const heldBefore = bot.heldItem?.name
  let bridged = 0, dug = 0
  const dig = bot.dig
  bot.dig = async function (block, ...rest) {
    // XRAY(planning): the name comes from the planner's live-world block; by now the bot
    // stands at it, facing it, so it is in sight.
    const { name, position: p } = block
    if (!require('../engine/breakPermission').mayBreak(name, p, 'walk')) throw new Error('breaking not permitted')
    const r = await dig.call(this, block, ...rest)
    dug++
    removeBlock(p.x, p.y, p.z)
    require('../perception/caves').noteDug(p)
    logGameEvent('mine', name, 1, p.x, p.y, p.z, { tool: bot.heldItem?.name || 'hand', reason: 'walk' })
    console.log(`  pathfinder: dug ${name} at ${p.x},${p.y},${p.z}`)
    return r
  }
  const placeBlock = bot.placeBlock
  bot.placeBlock = async function (ref, face) {
    const r = await placeBlock.call(this, ref, face)
    const p = ref.position.plus(face)
    const name = bot.blockAt(p)?.name
    bridged++
    trackPathBlock(p.x, p.y, p.z, 'bridge')
    logGameEvent('place', name, 1, p.x, p.y, p.z, { reason: 'bridge' })
    console.log(`  pathfinder: bridged with ${name} at ${p.x},${p.y},${p.z}`)
    return r
  }
  // What the planner said: how long each plan took, and how it ended.
  let planFrom = Date.now(), lastStatus = null
  const onPlan = (r) => {
    if (r.status === 'partial' && lastStatus === 'partial') return
    console.log(`  pathfinder: plan ${r.status} after ${Date.now() - planFrom}ms, ${r.visitedNodes} nodes, ${r.path.length} steps`)
    // A plan out of time: keep what it was given, to replay with a bigger budget (#111).
    if (r.status === 'timeout') {
      try {
        const file = require('./planSnapshot').capture(bot, r, { goal: { x: tx, y: ty, z: tz, range }, movements: bot.pathfinder.movements, planMs: Date.now() - planFrom })
        if (file) console.log(`  pathfinder: plan inputs saved to ${file}`)
      } catch (e) { console.log(`  pathfinder: plan snapshot failed: ${e.message}`) }
    }
    if (r.status !== 'partial') planFrom = Date.now()
    lastStatus = r.status
  }
  const onReset = () => { planFrom = Date.now(); lastStatus = null }
  bot.on('path_update', onPlan)
  bot.on('path_reset', onReset)
  try {
    await raceAbort(bot.pathfinder.goto(new goals.GoalNear(tx, ty, tz, range)), timeout)
  } catch (e) {
    // An interrupt clears the goal itself (engine.interrupt), so goto rejects with
    // GoalChanged before raceAbort's poll sees the abort — check the signal first.
    if (e instanceof AbortError || state.abortSignal) { state.abortSignal = true; reason = 'abort' }
    else if (!reason) reason = e.message === 'timeout' ? 'timeout'
      : e.name === 'NoPath' ? 'no path'
      : e.name === 'Timeout' ? 'no path found in time'
      : e.message
  } finally {
    clearInterval(guard)
    bot.pathfinder.setGoal(null)
    bot.removeListener('path_update', onPlan)
    bot.removeListener('path_reset', onReset)
    bot.placeBlock = placeBlock
    bot.dig = dig
    if (bot.movementsFor) bot.pathfinder.setMovements(bot.movementsFor.chase)
  }
  // Bridging or digging put a block or tool in hand: give back what it held (a weapon…).
  if ((bridged || dug) && heldBefore && bot.heldItem?.name !== heldBefore) {
    const item = bot.inventory.items().find(i => i.name === heldBefore)
    if (item) await bot.equip(item, 'hand').catch(() => {})
  }
  // goto also resolves when it gives up with an empty path, so judge arrival ourselves.
  if (goal.isDone()) {
    console.log(color(c.green, `  pathfinder: done (${goal.desc})`))
    return { ok: true, reason: 'done' }
  }
  return { ok: false, reason: reason || 'stopped short' }
}

// Main navigation function — plans route step by step
async function navigateTo(tx, ty, tz, range = 2, timeout = 45000, opts = {}) {
  const bot = state.bot
  const target = new Vec3(tx, ty, tz)

  state.navigationStatus = `navigating to ${tx},${ty},${tz}`
  state.navSafetyMode = opts.allowHazards ? 'hazard' : (opts.mode || 'safe')
  state.navIntent = opts.intent || 'clear'   // dig intent for any digging strategy this run picks
  state.navToolNeed = null
  console.log(`\n  nav: starting toward ${tx},${ty},${tz} (range=${range})`)

  // One clearNavState() in the finally below replaces the 7 scattered partial
  // clears that used to live on every return path (and leaked state on aborts).
  try {
  // ── One strategy per navigation, never a cascade ─────────────────
  // Every navigation runs exactly one method in isolation via runStrategy and
  // succeeds or fails cleanly back to the caller (the AI then decides what to do
  // next). Unnamed navigation — every action that walks somewhere (mine, craft,
  // chests, come, follow) — only walks: cardinalWalk never breaks or places a
  // block. Anything that breaks or places blocks (tunnel, staircase, pillar), and
  // A* over remembered terrain (pathfind), runs only when the model names it.
  const strategy = opts.strategy || 'walk'
  // Coordinate target → a 'reach' goal; the driver is done when within range. Pillar
  // and staircase only change height, so they are done at the target Y.
  const goal = strategy === 'pillar' ? levelGoal(tx, ty, tz, { atLeast: true })
    : strategy === 'staircase' ? levelGoal(tx, ty, tz)
    : reachGoal(tx, ty, tz, range)
  const EXPLICIT = {
    walk:      ['cardinalWalk', (ctx) => cardinalWalk(tx, ty, tz, 15, range)],
    pathfind:  ['dbPathfind',   (ctx) => execDbPathfind(tx, ty, tz, range, ctx)],
    pillar:    ['pillarUp',     (ctx) => pillarUp(ty, 5)],
    staircase: ['staircase',    (ctx) => staircaseStep(tx, ty, tz, ctx)],
    tunnel:    ['tunnel',       (ctx) => tunnelStep(tx, ty, tz)],
  }
  const entry = EXPLICIT[strategy]
  if (!entry) {
    state.navFailReason = `unknown navigation strategy "${strategy}" — have: ${Object.keys(EXPLICIT).join(', ')}`
    console.log(color(c.red, `  nav: ${state.navFailReason}`))
    return false
  }
  const [name, stepFn] = entry
  const res = PATHFINDER_NAV && (strategy === 'walk' || strategy === 'pathfind')
    ? await pathfinderWalk(tx, ty, tz, range, timeout, goal)
    : await runStrategy(name, stepFn, goal, { timeout, stuckLimit: strategy === 'walk' ? 3 : 5 })
  if (!res.ok) {
    const p = bot.entity.position
    const toolInfo = getToolSummary(bot)
    const at = `${Math.round(p.distanceTo(target))}m remaining, at ${Math.floor(p.x)},${Math.round(p.y)},${Math.floor(p.z)}${toolInfo}`
    state.navFailReason = res.reason === 'need_tool'
      ? `${strategy} stopped: ${res.block || 'a block'} needs a ${res.need || 'better tool'} — hand-mining it drops nothing. Craft/equip one and re-issue, or append :skiptool to hand-mine through it anyway. ${at}`
      : `${strategy} ${res.reason}, ${at}`
    console.log(color(c.red, `  nav: ${state.navFailReason}`))
  }
  return res.ok
  } finally {
    clearNavState()
  }
}

// Vision-guided walk — small burst of steps using open directions
// Verify walkable path using line-of-sight rays (no x-ray).
// Uses PASSABLE set (not TRANSPARENT — glass/water/leaves block movement).
// Knee-height ray (y+0.5) so 1-block step-ups don't fail, head ray (y+1.7).
// Returns how many blocks are clear, up to `blocks`.
// verifyWalkable and visionWalk removed — replaced by cardinalWalk

module.exports = { navigateTo, pathfinderWalk, digHeading, until, digBlock, FALLS, placeBlockAt, hasWalkableLOS, cardinalWalk, tunnelStep, staircaseStep, pillarUp, isUnderground }
