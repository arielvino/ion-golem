const test = require('node:test')
const assert = require('node:assert')
const path = require('path')

// Stub the line-of-sight search so the lookout's own logic is tested without a world.
const lookForPath = path.join(__dirname, '../src/perception/lookFor.js')
const seen = { chest: [{ name: 'chest', x: 6, y: 73, z: 10, dist: 9 }, { name: 'chest', x: 1, y: 65, z: 2, dist: 4 }] }
require.cache[lookForPath] = { id: lookForPath, filename: lookForPath, loaded: true, exports: {
  lookFor: (bot, t) => ({ found: (seen[t] || []).map(f => ({ ...f })), candidates: 0, normalized: t }),
  formatHit: (f) => `${f.name}@${f.x},${f.y},${f.z}(${f.dist}m)`
} }
const lookout = require('../src/engine/lookout')
const bot = { entity: {} }

test('no lookout → no context line', () => {
  lookout.set('')
  assert.strictEqual(lookout.contextLine(bot), '')
})

test('armed lookout reports each target, nearest first, every call', () => {
  lookout.set(' Chest , iron_ore,chest')
  assert.deepStrictEqual(lookout.targets(), ['chest', 'iron_ore'])
  const line = lookout.contextLine(bot)
  assert.strictEqual(line, ' LOOKOUT=[chest: chest@1,65,2(4m), chest@6,73,10(9m); iron_ore: none in sight]')
  assert.strictEqual(lookout.contextLine(bot), line)
})

test('a new tag replaces the list, off clears it, at most 4 targets', () => {
  lookout.set('a,b,c,d,e')
  assert.deepStrictEqual(lookout.targets(), ['a', 'b', 'c', 'd'])
  lookout.set('off')
  assert.deepStrictEqual(lookout.targets(), [])
})
