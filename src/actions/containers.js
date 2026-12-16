// Container helpers — shared furnace/storage state utilities
const { saveContainerState } = require('../world/memory')
const { logEvent } = require('../core/utils')

const LIST_MAX = 12   // item kinds named in a contents record; the rest are counted

/** Snapshot a furnace's slots into a plain {input, fuel, output} contents object
 *  (each slot is {name, count} or null). */
function getFurnaceState(furnace) {
  const slot = (it) => it ? { name: it.name, count: it.count } : null
  return {
    input: slot(furnace.inputItem()),
    fuel: slot(furnace.fuelItem()),
    output: slot(furnace.outputItem()),
  }
}

// What a container holds, as one line: "honeycomb×14, emerald×3" (same items summed), or "nothing".
function describeItems(items) {
  const sum = new Map()
  for (const i of items) sum.set(i.name, (sum.get(i.name) || 0) + i.count)
  if (!sum.size) return 'nothing'
  const parts = [...sum].map(([n, c]) => `${n}×${c}`)
  return parts.length > LIST_MAX ? `${parts.slice(0, LIST_MAX).join(', ')} and ${parts.length - LIST_MAX} more kinds` : parts.join(', ')
}

function describeFurnace(contents) {
  const slots = Object.entries(contents).filter(([, v]) => v).map(([k, v]) => `${k} ${v.name}×${v.count}`)
  return slots.length ? slots.join(', ') : 'nothing'
}

// A container the bot opened itself: what it saw inside goes into the journal, so the next turn
// shows it in NEW= without a separate lookup.
function reportContents(pos, type, desc) {
  logEvent(`container: ${type} at ${pos.x},${pos.y},${pos.z} holds ${desc}`)
}

/** Persist a storage container's current items to the containers DB, and report them */
function saveContainerItems(pos, type, container) {
  const items = container.containerItems().map(i => ({ name: i.name, count: i.count }))
  saveContainerState(pos.x, pos.y, pos.z, type, { items })
  reportContents(pos, type, describeItems(items))
}

module.exports = { getFurnaceState, saveContainerItems, reportContents, describeItems, describeFurnace }
