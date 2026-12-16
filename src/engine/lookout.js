// lookout.js — a standing look: things the model wants checked for on every turn without
// spending an action on [ACTION:look] each time ("keep an eye out for a chest").
//
// The model arms it with [LOOKOUT:chest,iron_ore] (replaces the list) and drops it with
// [LOOKOUT:off]. Each context build runs the same line-of-sight search as look (perception/
// lookFor.js) for every target and shows the result as LOOKOUT=[armed: ... — per target hits].
// Persisted per world (lookout.json in the world dir), so it survives a restart.
const fs = require('fs')
const path = require('path')
const state = require('../core/state')
const { lookFor, formatHit } = require('../perception/lookFor')

const MAX_TARGETS = 4
const MAX_HITS = 3   // per target in the context line; nearest first

function file() { return state.WORLD_DATA_DIR ? path.join(state.WORLD_DATA_DIR, 'lookout.json') : null }

// Loaded lazily from the world dir; bot.js resets state.lookout to undefined on a world switch.
function targets() {
  if (state.lookout === undefined) {
    state.lookout = []
    try {
      const f = file()
      if (f && fs.existsSync(f)) state.lookout = (JSON.parse(fs.readFileSync(f, 'utf8')).targets || []).slice(0, MAX_TARGETS)
      if (state.lookout.length) console.log(`  [LOOKOUT] restored: ${state.lookout.join(', ')}`)
    } catch (e) { console.warn('  [LOOKOUT] load err:', e.message) }
  }
  return state.lookout
}

// "chest, iron_ore" → ['chest','iron_ore']; "off"/"none"/"" → cleared. Returns the new list.
function set(spec) {
  const list = [...new Set(String(spec || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean))]
  state.lookout = (list.length === 0 || ['off', 'none', 'clear'].includes(list[0])) ? [] : list.slice(0, MAX_TARGETS)
  try { const f = file(); if (f) fs.writeFileSync(f, JSON.stringify({ targets: state.lookout, at: new Date().toISOString() })) } catch (e) { console.warn('  [LOOKOUT] save err:', e.message) }
  console.log(`  [LOOKOUT] ${state.lookout.length ? state.lookout.join(', ') : 'off'}`)
  return state.lookout
}

// Context line — data only; how to use it lives in the system prompt.
function contextLine(bot) {
  const ts = targets()
  if (!ts.length) return ''
  const armed = `armed: ${ts.join(', ')}`
  if (!bot?.entity) return ` LOOKOUT=[${armed}]`
  const parts = ts.map(t => {
    try {
      const { found } = lookFor(bot, t)
      found.sort((a, b) => a.dist - b.dist)
      if (!found.length) return `${t}: none in sight`
      return `${t}: ${found.slice(0, MAX_HITS).map(formatHit).join(', ')}${found.length > MAX_HITS ? ` +${found.length - MAX_HITS}` : ''}`
    } catch (e) {
      console.warn(`  [LOOKOUT] ${t} err:`, e.message)
      return `${t}: ?`
    }
  })
  return ` LOOKOUT=[${armed} — ${parts.join('; ')}]`
}

module.exports = { set, targets, contextLine, MAX_TARGETS }
