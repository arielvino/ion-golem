// What the bot saw in a container it opened, as the journal records it (actions/containers.js).
const test = require('node:test')
const assert = require('node:assert')
const state = require('../src/core/state')
const { saveContainerItems, describeItems, describeFurnace } = require('../src/actions/containers')

test('items are summed by name, and an empty container holds nothing', () => {
  assert.strictEqual(describeItems([{ name: 'honeycomb', count: 14 }]), 'honeycomb×14')
  assert.strictEqual(describeItems([{ name: 'emerald', count: 64 }, { name: 'stick', count: 3 }, { name: 'emerald', count: 2 }]), 'emerald×66, stick×3')
  assert.strictEqual(describeItems([]), 'nothing')
})

test('a long list names the first kinds and counts the rest', () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ name: `item${i}`, count: 1 }))
  assert.match(describeItems(items), /item11×1 and 3 more kinds$/)
})

test('furnace slots are named', () => {
  assert.strictEqual(describeFurnace({ input: { name: 'raw_iron', count: 3 }, fuel: null, output: { name: 'iron_ingot', count: 5 } }), 'input raw_iron×3, output iron_ingot×5')
  assert.strictEqual(describeFurnace({ input: null, fuel: null, output: null }), 'nothing')
})

test('opening a container records its contents for the next turn', () => {
  const recorded = []
  state.journal = { record: (m) => recorded.push(m) }
  state.stmts = { upsertContainer: { run: () => {} } }
  saveContainerItems({ x: 26, y: 65, z: -10 }, 'chest', { containerItems: () => [{ name: 'honeycomb', count: 14 }] })
  assert.deepStrictEqual(recorded, ['container: chest at 26,65,-10 holds honeycomb×14'])
})
