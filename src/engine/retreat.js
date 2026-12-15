// retreat.js — reflex against being swarmed.
//
// When to run and when to stop is decided by a small hand-written network
// (combat/retreatNet.js): it reads every melee hostile in sight (the 5 nearest, by
// distance), archers and creepers, health, weapon, armor and how long the bot has run
// this fight, and gives a retreat score. Running is a budget: the goal is to kill them
// eventually.
//
// Three zombies and two spiders kill a bot with a stone sword that stands its ground:
// it can hit one at a time while every other one hits it. So when several melee
// hostiles close in, run for open floor, away from all of them at once. Whatever
// catches up (spiders outrun a sprinting player) gets turned on and struck, then the
// run continues. Once the network says the fight is winnable, turn: the fight reflexes
// take them one at a time. While this runs, the fight and eat reflexes stand down.
//
// The [ACTION:flee] the model asks for is this same run, requested: flee() starts
// one (or takes over the one already going) that runs from every hostile within
// FLEE_RANGE, not only the melee crowd, and keeps going until none is left that
// close (at most FLEE_MAX_MS). Boxed in, it runs straight ahead rather than stop.
//
// Floor and walls come from the block DB (dbBlock), never bot.blockAt (x-ray).
const state = require('../core/state')
const { PASSABLE, HAZARDS } = require('../config/blocks')

const MIN_RETREAT_MS = 1500
const MAX_RETREAT_MS = 20000 // then fight anyway
const CORNERED_PAUSE_MS = 3000
const LOOKAHEAD = 6          // blocks scanned along each candidate direction
const SWING_RANGE = 3
const SWING_MS = 650         // sword attack cooldown
const DIRS = 16
const FLEE_RANGE = 16        // a requested flee runs from every hostile this close
const FLEE_MAX_MS = 15000
const NET_RANGE = 24         // hostiles this close are the network's inputs
const FIGHT_OVER_MS = 2000   // no hostile in NET_RANGE this long: the fight is over, `ran` resets

function meleeHostiles(bot, range) {
  const { ARCHERS } = require('./rangedDefense')
  const { hasLineOfSight } = require('../perception/vision')
  const { isNeutral } = require('../perception/entityClass')
  const pos = bot.entity.position
  const eye = pos.offset(0, 1.62, 0)
  return Object.values(bot.entities).filter(e =>
    e.type === 'hostile' && !ARCHERS.has(e.name) && !isNeutral(e) && e !== bot.entity &&
    e.position.distanceTo(pos) < range &&
    hasLineOfSight(eye, e.position, e.height || 1.8)
  )
}

// How many blocks the bot can run straight along (dx,dz) on known, safe floor:
// level, or one block down.
function clearance(pos, dx, dz) {
  const { dbBlock } = require('../navigation/atomicSteps')
  const pass = (x, y, z) => { const n = dbBlock(x, y, z); return n !== null && PASSABLE.has(n) }
  const floor = (x, y, z) => { const n = dbBlock(x, y, z); return n !== null && !PASSABLE.has(n) && !HAZARDS.has(n) }
  let y = Math.floor(pos.y)
  for (let k = 1; k <= LOOKAHEAD; k++) {
    const x = Math.floor(pos.x + dx * k), z = Math.floor(pos.z + dz * k)
    if (!pass(x, y, z) || !pass(x, y + 1, z)) return k - 1
    if (floor(x, y - 1, z)) continue
    if (pass(x, y - 1, z) && floor(x, y - 2, z)) { y--; continue }
    return k - 1
  }
  return LOOKAHEAD
}

// Best direction to run from these hostiles: away from all of them (nearer ones
// weigh more), toward open floor. null when every way is blocked within 2 blocks.
function escapeDir(bot, hostiles) {
  const pos = bot.entity.position
  let ax = 0, az = 0
  for (const h of hostiles) {
    const dx = pos.x - h.position.x, dz = pos.z - h.position.z
    const d2 = Math.max(dx * dx + dz * dz, 1)
    ax += dx / d2; az += dz / d2
  }
  const al = Math.hypot(ax, az) || 1
  ax /= al; az /= al
  let best = null, bestScore = -Infinity
  for (let i = 0; i < DIRS; i++) {
    const a = (i / DIRS) * Math.PI * 2
    const dx = Math.cos(a), dz = Math.sin(a)
    const clear = clearance(pos, dx, dz)
    if (clear < 2) continue
    const score = (dx * ax + dz * az) + 1.5 * clear / LOOKAHEAD
    if (score > bestScore) { bestScore = score; best = { dx, dz, clear } }
  }
  return best
}

// Every hostile mob within range, archers too: what a requested flee runs from.
function allHostiles(bot, range) {
  const pos = bot.entity.position
  return Object.values(bot.entities).filter(e =>
    e.type === 'hostile' && e !== bot.entity && e.position.distanceTo(pos) < range)
}

// Straight ahead, as an escape direction.
function ahead(bot) {
  const yaw = bot.entity.yaw
  return { dx: -Math.sin(yaw), dz: -Math.cos(yaw), clear: 0 }
}

let requestFlee = null, cancelFlee = null

// Run from danger now, as the model's [ACTION:flee]: resolves when the run is over.
function flee() {
  if (!requestFlee) return Promise.resolve('no retreat reflex')
  return requestFlee()
}

// Stop a requested run early (the flee action was aborted).
function stopFlee() { if (cancelFlee) cancelFlee() }

const tally = (hs) => {
  const c = {}
  for (const h of hs) c[h.name] = (c[h.name] || 0) + 1
  return Object.entries(c).map(([n, k]) => k > 1 ? `${n}×${k}` : n).join(', ')
}

function setupRetreat(interruptFn) {
  const bot = state.bot
  const { logEvent, sendChat } = require('../core/utils')
  let ticks = 0, run = null, corneredUntil = 0
  const net = require('../combat/retreatNet')
  // Per fight: time run (the network's `ran`), and whether it has turned to fight.
  let ranMs = 0, lastTick = 0, lastSeen = 0, committed = false
  const fightOver = () => { ranMs = 0; committed = false }
  // Every threat the network weighs: melee mobs (creepers apart), archers and creepers.
  const threats = () => {
    const pos = bot.entity.position
    const eye = pos.offset(0, 1.62, 0)
    const { hasLineOfSight } = require('../perception/vision')
    const { ARCHERS } = require('./rangedDefense')
    const { fusing } = require('./creeperDefense')
    const near = (e) => e !== bot.entity && e.position.distanceTo(pos) < NET_RANGE
    const melee = meleeHostiles(bot, NET_RANGE).filter(e => e.name !== 'creeper')
    const archers = Object.values(bot.entities).filter(e => ARCHERS.has(e.name) && near(e))
      .map(e => ({ entity: e, los: hasLineOfSight(eye, e.position, e.height || 1.8) }))
    const creepers = Object.values(bot.entities).filter(e => e.name === 'creeper' && near(e))
      .map(e => ({ entity: e, fusing: fusing(bot, e) }))
    return { melee, archers, creepers, all: [...melee, ...archers.map(a => a.entity), ...creepers.map(c => c.entity)] }
  }
  const decide = (t, running) => net.decide(net.inputs(bot, t.melee, ranMs / 1000, t.archers, t.creepers), running, committed)
  const why = (d) => `score ${d.score} (${Object.entries(d.concepts).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ')})`

  const release = () => {
    try { bot.setControlState('forward', false); bot.setControlState('sprint', false) } catch (e) {}
  }
  const end = (why) => {
    const moved = bot.entity.position.distanceTo(run.from)
    const secs = ((Date.now() - run.at) / 1000).toFixed(1)
    logEvent(`reflex: ${run.requested ? 'flee' : 'retreat'} over (${why}) after ${Math.round(moved)}m in ${secs}s, struck ${run.swings}x`)
    console.log(`  [RETREAT] over: ${why}, ${Math.round(moved)}m, ${secs}s, ${run.swings} swings`)
    release()
    state.retreating = false
    const done = run.done
    run = null
    for (const d of done) d(why)
  }

  const begin = (hs, dir, requested) => {
    // Drops a running attack, keeps the model's turn. Not for a requested run: the
    // flee action asking for it is the running action.
    if (!requested) interruptFn({ keepResponse: true, keepFlee: true })
    try { bot.melee.stop() } catch (e) {}
    state.retreating = true
    run = { at: Date.now(), from: bot.entity.position.clone(), dir, swings: 0, lastSwing: 0, requested, done: [] }
  }

  requestFlee = () => new Promise(resolve => {
    if (!bot.entity || bot.health <= 0) return resolve('dead')
    if (run) {
      if (!run.requested) console.log('  [RETREAT] flee requested: keeps running past the crowd')
      run.requested = true
      run.at = Date.now()   // the flee's own clock
    } else {
      const hs = allHostiles(bot, FLEE_RANGE)
      begin(hs, (hs.length && escapeDir(bot, hs)) || escapeDir(bot, []) || ahead(bot), true)
      logEvent(`reflex: flee from ${hs.length ? `${hs.length} (${tally(hs)})` : 'nothing in sight'}`)
      console.log(`  [RETREAT] flee requested: ${hs.length ? `${hs.length} hostiles (${tally(hs)})` : 'no hostile in sight'}, HP=${Math.round(bot.health)}`)
    }
    run.done.push(resolve)
  })
  cancelFlee = () => { if (run && run.requested) end('flee stopped') }

  bot.on('death', () => {
    fightOver()
    if (!run) return
    const done = run.done
    run = null; state.retreating = false
    for (const d of done) d('died')
  })

  bot.on('physicsTick', () => {
    if (!bot.entity || bot.health <= 0) return
    const now = Date.now()
    ticks++
    if (run && !run.requested && lastTick) ranMs += now - lastTick
    lastTick = now

    if (!run) {
      if (ticks % 5 || now < corneredUntil) return
      const t = threats()
      const hs = t.all
      if (hs.length) lastSeen = now
      else if (now - lastSeen > FIGHT_OVER_MS) fightOver()
      if (!hs.length) return
      const d = decide(t, false)
      if (!d.retreat) return
      const dir = escapeDir(bot, hs)
      if (!dir) { corneredUntil = now + CORNERED_PAUSE_MS; return }
      begin(hs, dir, false)
      logEvent(`reflex: ${hs.length} closing in (${tally(hs)}) at ${Math.round(bot.health)} HP → retreat`)
      console.log(`  [RETREAT] ${hs.length} hostiles (${tally(hs)}), HP=${Math.round(bot.health)}, ran ${(ranMs / 1000).toFixed(1)}s, ${why(d)}`)
      sendChat(`Too many of them (${tally(hs)}), falling back!`)
    }

    const t = threats()
    const hs = t.all
    const age = now - run.at
    if (run.requested) {
      // A requested flee: until nothing hostile is within FLEE_RANGE.
      const threats = allHostiles(bot, FLEE_RANGE)
      if (age > MIN_RETREAT_MS && threats.length === 0) return end('clear')
      if (age > FLEE_MAX_MS) return end('ran long enough')
      if (ticks % 4 === 0) run.dir = (threats.length && escapeDir(bot, threats)) || run.dir
    } else {
      if (!hs.length && age > MIN_RETREAT_MS) return end('clear')
      if (age > MIN_RETREAT_MS && ticks % 4 === 0) {
        const d = decide(t, true)
        if (!d.retreat) {
          committed = true
          return end(`turn and fight: ${why(d)}`)
        }
      }
      if (age > MAX_RETREAT_MS) return end('ran too long')
      if (ticks % 4 === 0) {
        const dir = escapeDir(bot, hs)
        if (!dir) { corneredUntil = now + CORNERED_PAUSE_MS; return end('cornered') }
        run.dir = dir
      }
    }

    if (state.creeperReflex || state.dragonBreathReflex) return   // creeper or dragon-breath reflex is steering
    // Something caught up: turn and strike it (knockback buys distance), then run on.
    const pos = bot.entity.position
    const close = hs.filter(e => e.position.distanceTo(pos) < SWING_RANGE)
      .sort((a, b) => a.position.distanceTo(pos) - b.position.distanceTo(pos))[0]
    if (close && now - run.lastSwing >= SWING_MS) {
      bot.lookAt(close.position.offset(0, (close.height || 1.8) * 0.8, 0), true).catch(() => {})
      bot.attack(close)
      run.lastSwing = now
      run.swings++
      return
    }
    if (now - run.lastSwing < 100) return   // let the swing land facing the target
    bot.look(Math.atan2(-run.dir.dx, -run.dir.dz), 0, true).catch(() => {})
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
  })
}

module.exports = { setupRetreat, escapeDir, meleeHostiles, flee, stopFlee }
