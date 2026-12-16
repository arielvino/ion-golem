// Movement actions — follow, come, goto, flee, mount, dismount, sail
const { Vec3 } = require('vec3')
const state = require('../core/state')
const { tick, tickWait, raceAbort, AbortError, sleep, stopAll, isAborted } = require('../core/tick')
const { navigateTo, digHeading, until } = require('../navigation/navigation')
const { castVisionRays } = require('../perception/vision')
const { lightGate } = require('../perception/light')
const { sendChat, recordFailure, logEvent, fuzzyMatch, resolvePlayerName } = require('../core/utils')
const { logGameEvent, queryBlockMemory } = require('../world/memory')
const { dbBlock } = require('../navigation/atomicSteps')
const { tagOf, findTagged } = require('../perception/entityTag')
const { WATER_BLOCKS, STRUCTURAL_AIR, PASSABLE } = require('../config/blocks')

// Best-known position of a player. If their entity is in render range we have
// exact, tracked coords. Otherwise fall back to the Locator Bar waypoint the
// server pushes (bot._waypoints, populated in bot.js) — the same signal a human
// reads off the locator bar — so follow/come can still head the right way from
// hundreds of blocks out. Returns { x, y, z, precise, tracked } or null when
// there's nothing fresh to go on. `precise` = exact coords; `tracked` = we can
// actually see the entity (so distance/arrival checks are meaningful).
function resolvePlayerTarget(bot, username) {
  const p = bot.players[username]
  if (p?.entity) {
    const e = p.entity.position
    return { x: e.x, y: e.y, z: e.z, precise: true, tracked: true }
  }
  const wp = p?.uuid ? bot._waypoints?.get(p.uuid) : null
  if (!wp) return null
  const pos = bot.entity.position
  if (wp.type === 'vec3i') {
    return { x: wp.x, y: wp.y, z: wp.z, precise: true, tracked: false }
  }
  if (wp.type === 'chunk') {
    // Rough chunk centre; the locator gives no Y, so aim level with ourselves.
    return { x: wp.chunkX * 16 + 8, y: pos.y, z: wp.chunkZ * 16 + 8, precise: false, tracked: false }
  }
  if (wp.type === 'azimuth') {
    // Very distant: only a world-frame bearing (azimuth = atan2(dz,dx)). Project
    // a waypoint ahead along it and re-project each tick as we close in.
    const R = 48
    return { x: pos.x + Math.cos(wp.azimuth) * R, y: pos.y, z: pos.z + Math.sin(wp.azimuth) * R, precise: false, tracked: false }
  }
  return null
}

function doFollow(requested) {
  if (!requested) { recordFailure('follow: name the player — follow:PLAYER'); return false }
  stopAll()
  const bot = state.bot
  const username = resolvePlayerName(requested)
  if (!username || !resolvePlayerTarget(bot, username)) {
    sendChat("Can't see you and no locator fix on you!")
    recordFailure(`follow:${requested} failed (no such player online, or no position/locator fix)`)
    return false
  }
  state.currentTask = `following ${username}`
  state.followTarget = username
  let busy = false
  let misses = 0
  state.followInterval = setInterval(async () => {
    if (busy) return
    const tgt = resolvePlayerTarget(bot, state.followTarget)
    if (!tgt) {
      // Lost both the entity and a fresh locator fix — the player may be
      // reconnecting or briefly off the locator. Wait ~30s before giving up.
      if (++misses >= 30) { clearInterval(state.followInterval); state.followInterval = null; state.currentTask = null }
      return
    }
    misses = 0
    const pos = bot.entity.position
    const dist = Math.hypot(tgt.x - pos.x, tgt.y - pos.y, tgt.z - pos.z)
    // "Close enough" only counts when we can see them. A rough locator fix means
    // keep closing until they render in and precise tracking takes over.
    if (tgt.tracked && dist <= 4) return
    if (!tgt.tracked && dist <= 6) return
    busy = true
    try {
      await navigateTo(Math.floor(tgt.x), Math.floor(tgt.y), Math.floor(tgt.z),
        tgt.tracked ? 2 : 6, 5000, tgt.precise ? {} : { noReachCheck: true })
    } catch (e) { console.warn('  [FOLLOW] nav err:', e.message) }
    busy = false
  }, 1000)
}

async function doCome(requested, opts = {}) {
  if (!requested) { recordFailure('come: name the player — come:PLAYER'); return false }
  stopAll()
  const bot = state.bot
  const username = resolvePlayerName(requested)
  let tgt = username ? resolvePlayerTarget(bot, username) : null
  if (!tgt) {
    sendChat("Can't see you and no locator fix on you!")
    recordFailure(`come:${requested} failed (no such player online, or no position/locator fix)`)
    return false
  }

  if (bot.vehicle) {
    console.log(`  come: in vehicle, using sail to ${Math.floor(tgt.x)},${Math.floor(tgt.y)},${Math.floor(tgt.z)}`)
    await doSail(`${Math.floor(tgt.x)},${Math.floor(tgt.y)},${Math.floor(tgt.z)}`)
    return
  }

  state.currentTask = `going to ${username}`
  // Walk toward the best-known position in legs, re-resolving each loop: while
  // they're out of render range we chase the locator fix; once they render in,
  // precise entity tracking takes over and we do the final approach.
  const overallStart = Date.now()
  const MAX_TRIP = 180000  // hard ceiling for a long cross-terrain trek
  const startPos = bot.entity.position.clone()
  let ok = true
  while (!isAborted()) {
    tgt = resolvePlayerTarget(bot, username)
    if (!tgt) { recordFailure(`come:${username} failed (lost track)`); ok = false; break }
    const pos = bot.entity.position
    const dist = Math.hypot(tgt.x - pos.x, tgt.y - pos.y, tgt.z - pos.z)
    if (tgt.tracked && dist <= 3) {  // arrived — we can see them
      // Say so: a silent "done" left the model unsure it had arrived at all.
      const walked = Math.round(pos.distanceTo(startPos))
      logEvent(walked < 1 ? `come: already next to ${username} (${dist.toFixed(1)}m)` : `come: reached ${username} (${dist.toFixed(1)}m away, walked ${walked}m)`)
      break
    }
    if (Date.now() - overallStart > MAX_TRIP) {
      recordFailure(`come:${username} failed (timeout, still ${Math.round(dist)}m out)`)
      ok = false
      break
    }

    const yD = Math.abs(pos.y - tgt.y)
    // Tracked: one sized leg straight to them. Locator: short legs, re-resolve
    // often as the fix updates and the player keeps moving.
    const legTimeout = tgt.tracked ? Math.max(30000, Math.round(dist * 2000 + yD * 3000)) : 20000
    const legOk = await navigateTo(Math.floor(tgt.x), Math.floor(tgt.y), Math.floor(tgt.z),
      tgt.tracked ? 2 : 6, legTimeout,
      { ...(tgt.tracked ? { reachTarget: () => bot.players[username]?.entity?.position } : { noReachCheck: true }),
        intent: opts.skipTool ? 'clear-no-tool' : 'clear' })

    if (tgt.tracked) {
      // We could see them and the nav still failed — that's a real, reportable failure.
      if (!legOk && !isAborted()) {
        const d = bot.entity.position.distanceTo(new Vec3(tgt.x, tgt.y, tgt.z))
        const reason = state.navFailReason || 'unknown'
        console.log(`  come: couldn't reach ${username} (${d.toFixed(1)}m away) — ${reason}`)
        recordFailure(`come:${username} failed (${reason})`)
        state.navFailReason = null
        state.currentTask = null
        return false
      }
      if (isAborted()) break
      // Tracked leg is terminal: report where it left us (they may have moved).
      const now = bot.players[username]?.entity?.position || new Vec3(tgt.x, tgt.y, tgt.z)
      const d = bot.entity.position.distanceTo(now)
      logEvent(`come: reached ${username} (${d.toFixed(1)}m away, walked ${Math.round(bot.entity.position.distanceTo(startPos))}m)`)
      break
    }
    // Locator leg finished (reached the rough fix, or timed out making progress).
    // Pause a beat so entity tracking can catch up, then loop and re-resolve.
    if (!isAborted()) await sleep(800)
  }
  state.navFailReason = null
  state.currentTask = null
  return ok
}

// The model's [ACTION:flee] is the retreat reflex's run, requested (see retreat.js):
// one escape behaviour, which steers away from the hostiles as they move and turns
// on whatever catches up. Joins the reflex's run if one is already going.
async function doFlee() {
  stopAll()
  state.currentTask = 'fleeing'
  const retreat = require('../engine/retreat')
  try {
    const why = await raceAbort(retreat.flee(), 20000)
    console.log(`  flee: over (${why})`)
  } catch (e) {
    retreat.stopFlee()
    throw e
  } finally {
    state.currentTask = null
  }
}

async function doMount(targetName) {
  stopAll()
  const bot = state.bot
  state.currentTask = 'mounting'
  const normalized = (targetName || '').toLowerCase()
  const entity = tagOf(targetName) ? findTagged(targetName) : bot.nearestEntity(e => {
    const n = (e.name || '').toLowerCase()
    if (normalized && normalized !== 'any') return fuzzyMatch(n, normalized)
    return n.includes('boat') || n.includes('minecart') || n.includes('horse') ||
           n.includes('donkey') || n.includes('mule') || n.includes('pig') ||
           n.includes('strider') || n.includes('camel') || n.includes('llama')
  })
  if (!entity) {
    sendChat(`No ${targetName || 'vehicle'} nearby to mount!`)
    state.currentTask = null
    return
  }
  const dist = bot.entity.position.distanceTo(entity.position)
  console.log(`  found ${entity.name} at dist=${Math.round(dist)}`)
  if (dist > 4) {
    await navigateTo(entity.position.x, entity.position.y, entity.position.z, 2, 10000, {
      reachTarget: () => entity?.position
    })
  }
  try {
    bot.mount(entity)
    console.log(`  mounted ${entity.name}`)
    sendChat(`Hopped in the ${entity.name}!`)
  } catch (err) {
    console.log(`  mount failed: ${err.message}`)
    sendChat(`Can't get in: ${err.message}`)
    recordFailure(`mount:${entity.name} - ${err.message}`)
    state.currentTask = null
    return false
  }
  state.currentTask = null
}

async function doDismount() {
  stopAll()
  const bot = state.bot
  state.currentTask = 'dismounting'
  if (!bot.vehicle) {
    console.log('  not in a vehicle, nothing to dismount')
    state.currentTask = null
    return
  }
  try {
    bot.setControlState('sneak', true)
    await sleep(200)
    bot.setControlState('sneak', false)
    if (bot.vehicle) {
      bot.dismount()
    }
    console.log('  dismounted')
  } catch (err) {
    console.log(`  dismount failed: ${err.message}`)
    bot.setControlState('sneak', true)
    await sleep(500)
    bot.setControlState('sneak', false)
  }
  state.currentTask = null
}

async function doSail(target) {
  const bot = state.bot
  if (!bot.vehicle) {
    sendChat("I'm not in a boat! Mount one first.")
    return
  }
  state.currentTask = 'sailing'

  let goalX, goalZ
  const coordMatch = target.match(/(-?\d+)\s*,\s*(-?\d+)\s*,?\s*(-?\d+)?/)
  if (coordMatch) {
    goalX = parseInt(coordMatch[1])
    goalZ = parseInt(coordMatch[3] || coordMatch[2])
    if (coordMatch[3]) goalZ = parseInt(coordMatch[3])
  } else {
    const dirMatch = target.match(/(north|south|east|west|forward|straight)/i)
    const distMatch = target.match(/(\d+)/)
    const dist = distMatch ? parseInt(distMatch[1]) : 200
    const pos = bot.entity.position
    if (dirMatch) {
      const dir = dirMatch[1].toLowerCase()
      if (dir === 'north') { goalX = pos.x; goalZ = pos.z - dist }
      else if (dir === 'south') { goalX = pos.x; goalZ = pos.z + dist }
      else if (dir === 'east') { goalX = pos.x + dist; goalZ = pos.z }
      else if (dir === 'west') { goalX = pos.x - dist; goalZ = pos.z }
      else {
        const yaw = bot.entity.yaw
        goalX = pos.x - Math.sin(yaw) * dist
        goalZ = pos.z - Math.cos(yaw) * dist
      }
    } else {
      const yaw = bot.entity.yaw
      goalX = pos.x - Math.sin(yaw) * dist
      goalZ = pos.z - Math.cos(yaw) * dist
    }
  }

  const startPos = bot.entity.position.clone()
  const totalDist = Math.sqrt((goalX - startPos.x) ** 2 + (goalZ - startPos.z) ** 2)
  console.log(`  sailing ${Math.round(totalDist)}m toward ${Math.round(goalX)},${Math.round(goalZ)}`)
  sendChat(`Sailing ${Math.round(totalDist)}m!`)

  const timeout = Math.max(totalDist * 300, 30000)
  const start = Date.now()
  let lastDist = Infinity
  let stuckCount = 0

  // Steer like a player: mineflayer simulates the boat we drive and sends its
  // vehicle_move, so we only hold the paddle inputs. Each tick, turn toward the
  // goal and paddle forward once roughly facing it. Shores and walls are the
  // boat physics' business; a boat that stops moving is caught by the stuck check.
  const toDeg = r => r * 180 / Math.PI
  const wrap = a => Math.atan2(Math.sin(a), Math.cos(a))
  const TURN_DEADBAND = 8 * Math.PI / 180   // close enough: paddle straight
  const PADDLE_WITHIN = Math.PI / 3          // only paddle forward when within 60° of the goal

  if (state.activeSailTick) { clearInterval(state.activeSailTick); state.activeSailTick = null }
  let lastInput = '-'
  const sailInterval = setInterval(() => {
    const boat = bot.vehicle
    if (!boat) return
    const dx = goalX - boat.position.x, dz = goalZ - boat.position.z
    if (dx * dx + dz * dz < 0.25) { bot.moveVehicle(0, 0); lastInput = 'arrived'; return }
    // mineflayer yaw faces (-sin, -cos); left input turns the boat toward larger yaw.
    const err = wrap(Math.atan2(-dx, -dz) - boat.yaw)
    const left = Math.abs(err) < TURN_DEADBAND ? 0 : (err > 0 ? 1 : -1)
    const forward = Math.abs(err) < PADDLE_WITHIN ? 1 : 0
    bot.moveVehicle(left, forward)
    lastInput = `L${left} F${forward} err${Math.round(toDeg(err))}`
  }, 50)
  state.activeSailTick = sailInterval
  console.log(`  sail loop starting (steering with moveVehicle)`)

  let loopIter = 0
  let movedTotal = 0
  let prevPos = bot.entity.position.clone()
  let notResponding = false
  // try/finally so the driving interval is ALWAYS torn down — a throw inside the
  // loop used to leak the interval, which kept the boat paddling forever.
  try {
    while (true) {
      try { await tickWait(250) } catch(e) { break }
      loopIter++
      const pos = bot.entity.position
      const dx = goalX - pos.x
      const dz = goalZ - pos.z
      const dist = Math.sqrt(dx * dx + dz * dz)
      const stepMoved = pos.distanceTo(prevPos)
      movedTotal += stepMoved
      prevPos = pos.clone()

      if (loopIter <= 6 || loopIter % 8 === 0) {
        const v = bot.vehicle
        const speed = v ? Math.sqrt(v.velocity.x ** 2 + v.velocity.z ** 2) : 0
        const boatYaw = v ? Math.round(toDeg(wrap(v.yaw))) : 0
        const bearing = Math.round(toDeg(Math.atan2(-dx, -dz)))
        console.log(`  sail[${loopIter}]: pos=${pos.x.toFixed(1)},${pos.z.toFixed(1)} dist=${Math.round(dist)} step=${stepMoved.toFixed(2)} spd=${speed.toFixed(2)} boatYaw=${boatYaw} bearing=${bearing} in=${lastInput} veh=${!!v}`)
      }

      if (dist < 10) { console.log(`  arrived at destination`); break }
      if (Date.now() - start > timeout) { console.log(`  sail timeout`); break }
      if (!bot.vehicle) { console.log(`  sail: no longer in vehicle`); break }

      // After ~3s of driving, flag if the boat barely moved (on land, or blocked).
      if (loopIter === 12 && movedTotal < 0.5) {
        notResponding = true
        console.log(`  sail: boat not moving (moved ${movedTotal.toFixed(2)}m in ~3s) — on land or blocked`)
      }

      if (Math.abs(dist - lastDist) < 0.3) stuckCount++
      else stuckCount = 0
      lastDist = dist

      if (stuckCount > 80) {
        console.log(`  sail stuck at ${pos.x.toFixed(1)},${pos.z.toFixed(1)}`)
        break
      }
    }
  } finally {
    clearInterval(sailInterval)
    state.activeSailTick = null
    if (bot.vehicle) bot.moveVehicle(0, 0)
  }

  const traveled = bot.entity.position.distanceTo(startPos)
  console.log(`  sailed ${Math.round(traveled)}m total`)
  if (traveled < 2 && notResponding) {
    sendChat("The boat won't move — it may be on land/ice, not water.")
    recordFailure('sail - boat did not move (likely not in water)')
  } else {
    sendChat(`Sailed ${Math.round(traveled)}m.`)
  }
  state.currentTask = null
}

const VALID_STRATEGIES = new Set(['walk', 'pathfind', 'pillar', 'staircase', 'tunnel'])

async function doGoto(target, opts = {}) {
  stopAll()
  const bot = state.bot

  // Parse optional strategy: "X,Y,Z:tunnel" → coords="X,Y,Z", strategy="tunnel"
  let coordStr = target
  let strategy = null
  const colonIdx = target.lastIndexOf(':')
  if (colonIdx > 0) {
    const maybeSt = target.slice(colonIdx + 1)
    if (VALID_STRATEGIES.has(maybeSt)) {
      coordStr = target.slice(0, colonIdx)
      strategy = maybeSt
    }
  }

  const coords = coordStr.split(',').map(Number)
  if (coords.length !== 3 || coords.some(isNaN)) { console.log('  bad coords:', target); recordFailure(`goto:${target} - expected X,Y,Z`); return false }
  const [tx, ty, tz] = coords

  if (bot.vehicle) {
    console.log(`  goto: in vehicle, using sail to ${target}`)
    return await doSail(target)
  }

  state.currentTask = `going to ${coordStr}${strategy ? ` (${strategy})` : ''}`
  const dist = bot.entity.position.distanceTo(new Vec3(tx, ty, tz))
  const yDiff = Math.abs(ty - bot.entity.position.y)
  // Allow ~2s per block horizontal + ~3s per Y level vertical (digging is slow)
  const timeout = Math.max(30000, Math.round(dist * 2000 + yDiff * 3000))
  const navOpts = {}
  if (opts.allowHazards) navOpts.allowHazards = true
  if (opts.mode) navOpts.mode = opts.mode
  if (strategy) navOpts.strategy = strategy
  // :skiptool → hand-mine tool-gated blocks along the way; default 'clear' refuses
  // them and reports which tool to craft.
  navOpts.intent = opts.skipTool ? 'clear-no-tool' : 'clear'
  const ok = await navigateTo(tx, ty, tz, 2, timeout, navOpts)
  if (!ok && !isAborted()) {
    const reason = state.navFailReason || 'unknown'
    recordFailure(`goto:${coordStr} failed (${reason})`)
    state.navFailReason = null
  }
  state.navigationStatus = null
  state.currentTask = null
  return ok
}

// ─── Directional digging / movement (predicate-terminated) ────────
// These express INTENT + a runtime STOP CONDITION instead of a coordinate, so
// the target need not be known in advance ("dig west until a wall"). The heading
// (direction + up/down) is committed once and followed; the driver stops on the
// `until` condition. See navigation.js digHeading / headingGoal.
//   [ACTION:staircase:DIR:UNTIL]  e.g. staircase:west:y30   staircase:north:20
//   [ACTION:move:DIR:UNTIL]       e.g. move:west:wall        move:east:15
const CARDINALS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }

function parseHeadingArgs(arg) {
  const parts = String(arg).split(':').map(s => s.trim()).filter(Boolean)
  const dirName = (parts[0] || '').toLowerCase()
  return { dirName, dir: CARDINALS[dirName], untilStr: (parts[1] || '').toLowerCase() }
}

// Turn an "until" token into a predicate + a vertical pattern hint.
// yN → descend/ascend to that level; Nsteps → fixed count; wall → blocked ahead.
function buildUntil(untilStr, curY) {
  if (!untilStr) return null
  const ym = untilStr.match(/^y(-?\d+)$/)
  if (ym) {
    const y = Number(ym[1])
    return y <= curY
      ? { fn: until.depthAtMost(y), desc: `y<=${y}`, pattern: 'down' }
      : { fn: until.heightAtLeast(y), desc: `y>=${y}`, pattern: 'up' }
  }
  if (untilStr === 'wall' || untilStr === 'blocked') return { fn: until.blockedAhead(), desc: 'wall', pattern: 'flat' }
  const sm = untilStr.match(/^(\d+)(?:steps?)?$/)
  if (sm) return { fn: until.steps(Number(sm[1])), desc: `${sm[1]} steps`, pattern: null }
  return null
}

// Wrap an until condition so a dig also stops where the material it cuts changes
// (dirt → stone, stone → an ore; see noteMaterials) or where it walks from light into
// darkness or back out of it: the goal was a guess, and a new layer, the dark (no ore,
// drop or mob seen, mobs spawn) or daylight is the moment to look around and rethink.
// Both stop on the change only, so a dig re-issued in the dark goes on. report()
// tells the AI why.
function stopOnChange(u) {
  const bot = state.bot
  const gate = lightGate(bot)   // null outside the overworld: never too dark there
  const eyeLit = () => {
    const p = bot.entity.position
    return gate.lit(Math.floor(p.x), Math.floor(p.y) + 1, Math.floor(p.z))
  }
  let wasLit = gate ? eyeLit() : false
  let why = null
  return {
    fn: (ctx) => {
      const m = ctx.materialChange
      if (m) {
        const to = m.to.map(g => g === 'air' ? 'an opening (air)' : g).join(', ')
        const after = m.from.filter(g => g !== 'air').join('/') || 'open air'
        why = `at y${m.y}: ` + (m.where === 'ahead' ? `${to} ahead, after ${after}`
          : m.where === 'around' ? `${to} in the walls around, after ${after}`
          : `the dig went from ${after} into ${to}`)
        return true
      }
      if (gate) {
        const lit = eyeLit()
        if (lit !== wasLit) {
          why = `at y${Math.round(bot.entity.position.y)}: ` + (lit ? 'came out of the dark into light' : 'it got too dark to see')
          return true
        }
      }
      return u.fn(ctx)
    },
    desc: `${u.desc}, the material or the light changes`,
    report: (action) => {
      if (!why) return
      const msg = `${action} stopped ${why}`
      console.log(`  ${msg}`)
      logEvent(msg)
    },
  }
}

// In the dark a dig sees nothing it cuts into (no ore, no cave, no lava ahead). With no torch
// to light it, a dig down or sideways refuses to go on; up, toward the light, is the way out.
const TORCHES = new Set(['torch', 'soul_torch', 'copper_torch'])
function darkNoTorch(action) {
  const bot = state.bot
  const gate = lightGate(bot)
  const p = bot.entity.position
  if (!gate || gate.lit(Math.floor(p.x), Math.floor(p.y) + 1, Math.floor(p.z))) return false
  if (bot.inventory.items().some(i => TORCHES.has(i.name))) return false
  pushFail(`${action}: too dark here to dig on and no torch to light it — you would dig blind (no ore, cave or lava seen). Get light first: torches = coal or charcoal + stick (charcoal: smelt a log in a furnace); or staircase up toward the light`)
  return true
}

function pushFail(msg) {
  recordFailure(msg)
  state.navFailReason = null
}

async function doStaircase(arg, opts = {}) {
  stopAll()
  const bot = state.bot
  const { dirName, dir, untilStr } = parseHeadingArgs(arg)
  if (!dir) { pushFail(`staircase: bad direction "${dirName}" (use north/south/east/west)`); return false }
  const curY = Math.round(bot.entity.position.y)
  const u = buildUntil(untilStr, curY)
  if (!u) { pushFail(`staircase: bad/missing condition "${untilStr}" (use yN or Nsteps)`); return false }
  // A staircase must go up or down; a bare step-count defaults to descending.
  const pattern = u.pattern || 'down'
  if (pattern === 'flat') { pushFail(`staircase: "${untilStr}" needs a vertical goal — use yN`); return false }
  if (pattern === 'down' && darkNoTorch(`staircase:${dirName}:${untilStr}`)) return false
  // The staircase also stops where the material or the light changes.
  const m = stopOnChange(u)
  state.currentTask = `staircase ${dirName} until ${m.desc}`
  const intent = opts.skipTool ? 'clear-no-tool' : 'clear'
  const ok = await digHeading('staircase', dir, { pattern, until: m.fn, untilDesc: m.desc }, { intent })
  state.currentTask = null
  if (!ok && !isAborted()) { pushFail(`staircase:${dirName}:${untilStr} failed (${state.navFailReason || 'unknown'})`); return false }
  if (ok) m.report(`staircase:${dirName}:${untilStr}`)
}

async function doMove(arg) {
  stopAll()
  const bot = state.bot
  const { dirName, dir, untilStr } = parseHeadingArgs(arg)
  if (!dir) { pushFail(`move: bad direction "${dirName}" (use north/south/east/west)`); return false }
  const u = buildUntil(untilStr, Math.round(bot.entity.position.y))
  if (!u) { pushFail(`move: bad/missing condition "${untilStr}" (use wall or Nsteps)`); return false }
  state.currentTask = `move ${dirName} until ${u.desc}`
  const ok = await digHeading('move', dir, { pattern: 'flat', until: u.fn, untilDesc: u.desc })
  state.currentTask = null
  if (!ok && !isAborted()) { pushFail(`move:${dirName}:${untilStr} failed (${state.navFailReason || 'unknown'})`); return false }
}

// Directional tunnel: dig a flat (same-Y) corridor heading DIR until a runtime
// condition. The compass heading is committed once, so "tunnel north" can never
// drift south the way a hand-picked goto coordinate can. UNTIL = wall | Nsteps.
// (A changing-Y goal belongs to staircase, not tunnel — rejected below.)
async function doTunnel(arg, opts = {}) {
  stopAll()
  const bot = state.bot
  const { dirName, dir, untilStr } = parseHeadingArgs(arg)
  if (!dir) { pushFail(`tunnel: bad direction "${dirName}" (use north/south/east/west)`); return false }
  const u = buildUntil(untilStr, Math.round(bot.entity.position.y))
  if (!u) { pushFail(`tunnel: bad/missing condition "${untilStr}" (use wall or Nsteps)`); return false }
  if (u.pattern === 'up' || u.pattern === 'down') {
    pushFail(`tunnel: "${untilStr}" is a vertical goal — use staircase:${dirName}:${untilStr} to change Y`)
    return false
  }
  if (darkNoTorch(`tunnel:${dirName}:${untilStr}`)) return false
  const m = stopOnChange(u)
  state.currentTask = `tunnel ${dirName} until ${m.desc}`
  const intent = opts.skipTool ? 'clear-no-tool' : 'clear'
  const ok = await digHeading('tunnel', dir, { pattern: 'flat', until: m.fn, untilDesc: m.desc }, { intent })
  state.currentTask = null
  if (!ok && !isAborted()) { pushFail(`tunnel:${dirName}:${untilStr} failed (${state.navFailReason || 'unknown'})`); return false }
  if (ok) m.report(`tunnel:${dirName}:${untilStr}`)
}

const COMPASS_OFFSETS = {
  n: [0, -1], north: [0, -1],
  s: [0, 1],  south: [0, 1],
  e: [1, 0],  east: [1, 0],
  w: [-1, 0], west: [-1, 0],
  ne: [1, -1], northeast: [1, -1],
  nw: [-1, -1], northwest: [-1, -1],
  se: [1, 1],  southeast: [1, 1],
  sw: [-1, 1], southwest: [-1, 1],
}

// Pitch words for turn, in degrees (mineflayer: positive pitch looks up).
const PITCH_WORDS = { up: 90, down: -90, level: 0, ahead: 0 }

// A pitch argument: up/down/level or degrees -90..90. Returns radians, or null.
function parsePitch(s) {
  if (s in PITCH_WORDS) return PITCH_WORDS[s] * Math.PI / 180
  if (!/^[-+]?\d+(\.\d+)?$/.test(s)) return null
  return Math.max(-90, Math.min(90, parseFloat(s))) * Math.PI / 180
}

async function doTurn(target) {
  const bot = state.bot
  const pos = bot.entity.position
  const [dir, pitchArg] = target.toLowerCase().trim().split(':').map(s => s.trim())

  // Pitch only, yaw unchanged: up / down / level / degrees
  const pitchOnly = pitchArg === undefined ? parsePitch(dir) : null
  if (pitchOnly !== null) {
    await bot.look(bot.entity.yaw, pitchOnly, true)
    console.log(`  turned head to pitch ${Math.round(pitchOnly * 180 / Math.PI)}°`)
    return
  }

  // Compass direction, optionally with a pitch: N, NE:-30, S:down
  const offset = COMPASS_OFFSETS[dir]
  if (offset) {
    const pitch = pitchArg === undefined ? 0 : parsePitch(pitchArg)
    if (pitch === null) return turnFail(target, `bad pitch "${pitchArg}" (use up/down/level or degrees -90..90)`)
    await bot.look(Math.atan2(-offset[0], -offset[1]), pitch, true)
    console.log(`  turned to face ${dir.toUpperCase()}${pitchArg !== undefined ? ` at pitch ${Math.round(pitch * 180 / Math.PI)}°` : ''}`)
    return
  }

  // Coordinates: x,y,z — look at the centre of that block
  const coordMatch = dir.match(/(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)/)
  if (coordMatch) {
    const tx = parseInt(coordMatch[1]), ty = parseInt(coordMatch[2]), tz = parseInt(coordMatch[3])
    await bot.lookAt(new Vec3(tx + 0.5, ty + 0.5, tz + 0.5), true)
    console.log(`  turned to face ${tx},${ty},${tz}`)
    return
  }

  // Player name
  const player = bot.players[target]
  if (player?.entity) {
    await bot.lookAt(player.entity.position.offset(0, player.entity.height, 0))
    console.log(`  turned to face ${target}`)
    return
  }

  return turnFail(target, 'unknown direction (use N/S/E/W/NE/NW/SE/SW with optional :PITCH, up/down/level, degrees, coords X,Y,Z, or a player name)')
}

function turnFail(target, why) {
  console.log(`  turn:${target} FAILED — ${why}`)
  recordFailure(`turn:${target} - ${why}`)
  return false
}

// Surfaced is judged by the body, not by breath: in an air gap under a ceiling the
// eyes can be just over the water and oxygen full while the bot is trapped (#136).
// The eyes must be out of the water with nothing solid in the block over them; a 1-high
// air gap under a ceiling is a pocket, not the surface.
function swimSurfaced(bot) {
  const eyePos = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0)
  const eye = bot.blockAt(eyePos)
  const over = bot.blockAt(eyePos.offset(0, 1, 0))
  if (over && over.boundingBox === 'block') return { ok: false, why: `${over.name} overhead at ${over.position.x},${over.position.y},${over.position.z}` }
  if (eye && WATER_BLOCKS.has(eye.name)) return { ok: false, why: 'my head is still under water' }
  return { ok: true }
}

async function doSwimUp() {
  const bot = state.bot
  state.currentTask = 'swimming up'
  bot.clearControlStates()
  let up = swimSurfaced(bot)
  // Bounded as a whole: under a ceiling every pass may try a slow dig overhead.
  const deadline = Date.now() + 30000
  for (let i = 0; i < 30 && Date.now() < deadline; i++) {
    up = swimSurfaced(bot)
    if (up.ok) { console.log('  [swimup] surfaced'); break }
    bot.setControlState('jump', true)
    const headBlock = bot.blockAt(bot.entity.position.offset(0, 2, 0))
    if (headBlock && !STRUCTURAL_AIR.has(headBlock.name) && !WATER_BLOCKS.has(headBlock.name) && headBlock.diggable) {
      const hp = headBlock.position
      if (state.stmts.isPlaced && state.stmts.isPlaced.get(hp.x, hp.y, hp.z)) {
        console.log(`  [swimup] skipping placed block at ${hp}`)
      } else if (!require('../engine/breakPermission').mayBreak(headBlock.name, hp, 'swimup')) {
        // no-unpermitted-breaking mode: not even to reach air
      } else {
        try { await raceAbort(bot.dig(headBlock), Math.max(1000, deadline - Date.now())); logGameEvent('mine', headBlock.name, 1, hp.x, hp.y, hp.z, { reason: 'swimup' }) } catch(e) { try { bot.stopDigging() } catch(err) {} console.warn('  [SWIM] dig err:', e.message) }
      }
    }
    await sleep(400)
  }
  // Stay surfaced a bit longer. Bobbing with jump held dips the eyes under now and then,
  // so any surfaced sample here counts.
  for (let j = 0; j < 5; j++) {
    bot.setControlState('jump', true)
    await sleep(400)
    if (!up.ok) up = swimSurfaced(bot)
  }
  bot.setControlState('jump', false)
  state.currentTask = null
  if (!up.ok) {
    console.log(`  [swimup] not surfaced: ${up.why}`)
    recordFailure(`swimup - couldn't surface: ${up.why}`)
    return false
  }
  console.log('  [swimup] done')
}

const PORTAL_SEARCH = 48

// Walk straight at a block column's center until the body is within `tol` of it
// horizontally. Plain forward-walking, so physics handles the small step-ups (a
// chest top) that block-grid movement refuses; bumping into a full block (a
// portal's obsidian sill seen from the ground) makes it jump.
async function walkToColumn(bot, x, z, tol, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      const p = bot.entity.position
      if (Math.hypot(p.x - (x + 0.5), p.z - (z + 0.5)) <= tol) return true
      await bot.lookAt(new Vec3(x + 0.5, p.y + 1.62, z + 0.5), true)
      bot.setControlState('forward', true)
      bot.setControlState('jump', bot.entity.isCollidedHorizontally)
      await tick()
    }
    return false
  } finally {
    bot.clearControlStates()
  }
}

// [ACTION:portal] / [ACTION:portal:X,Y,Z] — go through a nether portal. Survival
// players only teleport after standing inside the portal for ~4s, so walking
// through it (or stopping next to it, as goto's reach range does) never works.
// Finds the portal in block memory, walks to the spot in front of the pane, steps
// in, stands still and succeeds when the dimension changes.
async function doEnterPortal(target) {
  stopAll()
  const bot = state.bot
  const pos = bot.entity.position
  const isPortal = (x, y, z) => dbBlock(x, y, z) === 'nether_portal'

  let p
  if (target) {
    const c = target.split(',').map(Number)
    if (c.length !== 3 || c.some(isNaN)) { recordFailure(`portal: bad coords "${target}"`); return false }
    if (!isPortal(...c)) { recordFailure(`portal: no nether_portal known at ${target}`); return false }
    p = { x: c[0], y: c[1], z: c[2] }
  } else {
    // Nearby only: block memory has no dimension, so a far "portal" may be the
    // other dimension's portal at the same coordinates.
    const hits = queryBlockMemory(['nether_portal'], pos).filter(h => h.dist <= PORTAL_SEARCH).sort((a, b) => a.dist - b.dist)
    if (hits.length === 0) { recordFailure(`portal: no lit nether_portal within ${PORTAL_SEARCH}m — goto one first, or light one`); return false }
    p = { x: hits[0].x, y: hits[0].y, z: hits[0].z }
  }
  // Stand in the bottom portal block of the column.
  while (isPortal(p.x, p.y - 1, p.z)) p.y--

  // You enter the pane from one of its two faces. Memory of a portal is often
  // partial, so read the pane's axis off any portal block in the neighbouring
  // columns (3 high), and never pick a side known to be portal or solid.
  const portalCol = (x, z) => [0, 1, 2].some(k => isPortal(x, p.y + k, z))
  const alongX = portalCol(p.x + 1, p.z) || portalCol(p.x - 1, p.z)
  const alongZ = portalCol(p.x, p.z + 1) || portalCol(p.x, p.z - 1)
  const fronts = [[0, -1], [0, 1], [-1, 0], [1, 0]]
    .map(([dx, dz]) => ({ v: new Vec3(p.x + dx, p.y, p.z + dz), face: dx === 0 ? alongX : alongZ }))
    .filter(({ v }) => {
      if (portalCol(v.x, v.z)) return false
      const n = dbBlock(v.x, v.y, v.z)
      return n === null || PASSABLE.has(n)
    })
    .sort((a, b) => (b.face - a.face) || (a.v.distanceTo(pos) - b.v.distanceTo(pos)))
    .map(f => f.v)

  const startDim = bot.game.dimension
  // Just arrived through this portal? The game won't send you back until you have
  // stepped out of it, so leave to its face and pause before re-entering.
  const startedInside = isPortal(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
  state.currentTask = `entering portal at ${p.x},${p.y},${p.z}`
  try {
    let inFront = false
    for (const f of fronts) {
      const near = Math.hypot(pos.x - (f.x + 0.5), pos.z - (f.z + 0.5)) < 1.5 && Math.abs(pos.y - f.y) < 1.5
      if (!near) {
        const ok = await navigateTo(f.x, f.y, f.z, 1, 30000, { intent: 'clear' })
        if (!ok) { if (isAborted()) return; continue }
      }
      if (await walkToColumn(bot, f.x, f.z, 0.3, 3000)) { inFront = true; break }
    }
    if (!inFront) { recordFailure(`portal: could not reach either face of the portal at ${p.x},${p.y},${p.z}`); return false }
    if (startedInside) await tickWait(1500)

    if (!await walkToColumn(bot, p.x, p.z, 0.25, 3000)) {
      recordFailure(`portal: could not step into the portal at ${p.x},${p.y},${p.z}`)
      return false
    }
    console.log(`  [portal] inside ${p.x},${p.y},${p.z}, waiting for the teleport`)
    // ~4s in survival; allow for lag, and nudge back in if knocked out of the pane.
    const deadline = Date.now() + 10000
    while (Date.now() < deadline && bot.game.dimension === startDim) {
      const q = bot.entity.position
      if (Math.floor(q.x) !== p.x || Math.floor(q.z) !== p.z) await walkToColumn(bot, p.x, p.z, 0.25, 1500)
      await tick()
    }
    if (bot.game.dimension === startDim) {
      recordFailure(`portal: stood in ${p.x},${p.y},${p.z} for 10s but stayed in ${startDim} — is it still lit?`)
      return false
    }
    const q = bot.entity.position
    console.log(`  [portal] arrived in ${bot.game.dimension} at ${Math.floor(q.x)},${Math.floor(q.y)},${Math.floor(q.z)}`)
    logEvent(`portal: ${startDim} → ${bot.game.dimension}, arrived at ${Math.floor(q.x)},${Math.floor(q.y)},${Math.floor(q.z)}`)
    return true
  } finally {
    state.currentTask = null
  }
}

module.exports = { doFollow, doCome, doFlee, doMount, doDismount, doSail, doGoto, doStaircase, doMove, doTunnel, doTurn, doSwimUp, doEnterPortal }
