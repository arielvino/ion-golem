// The retreat network (src/combat/retreatNet.js). Run: node --test
const test = require('node:test')
const assert = require('node:assert')
const net = require('../src/combat/retreatNet')

// Melee mobs at these distances (dx = d, dz = 0).
const mobs = (...ds) => ds.map(d => ({ d, dx: d, dz: 0 }))
const IRON = 6, WOOD = 4, HAND = 2.5

test('one mob, a good sword: fight', () => {
  assert.strictEqual(net.decide({ mobs: mobs(5), hp: 20, w: IRON, a: 0 }).retreat, false)
})

test('three closing in, two within reach, wooden sword at 10 HP: retreat', () => {
  assert.strictEqual(net.decide({ mobs: mobs(2, 2.5, 4), hp: 10, w: WOOD, a: 0 }).retreat, true)
})

test('a second mob within reach: step back; after running a while, fight', () => {
  assert.strictEqual(net.decide({ mobs: mobs(2.5, 3), hp: 20, w: IRON, a: 0 }).retreat, true)
  assert.strictEqual(net.decide({ mobs: mobs(2.5, 3), hp: 20, w: IRON, a: 0, ran: 8 }).retreat, false)
})

test('low health alone is no threat: no retreat from mobs far off', () => {
  const d = net.decide({ mobs: mobs(14, 15, 16), hp: 5, w: HAND, a: 0 })
  assert.ok(d.score > 0, 'the score alone would run')
  assert.strictEqual(d.threat, 0)
  assert.strictEqual(d.retreat, false)
})

test('a lit creeper: retreat; an unlit one: no', () => {
  const x = { mobs: [], hp: 20, w: 7, a: 20 }
  assert.strictEqual(net.decide({ ...x, creepers: [{ d: 3, fusing: true }] }).retreat, true)
  assert.strictEqual(net.decide({ ...x, creepers: [{ d: 3, fusing: false }] }).retreat, false)
})

test('archers: one is charged, two in sight push away, a shield takes their arrows', () => {
  const x = { mobs: [], hp: 20, w: IRON, a: 0 }
  const one = [{ d: 10, los: true }], two = [{ d: 10, los: true }, { d: 12, los: true }]
  assert.strictEqual(net.decide({ ...x, archers: one }).retreat, false)
  assert.strictEqual(net.decide({ ...x, archers: two }).retreat, true)
  assert.strictEqual(net.decide({ ...x, archers: two, shield: true }).retreat, false)
  assert.strictEqual(net.decide({ ...x, archers: [{ d: 10, los: false }, { d: 12, los: false }] }).retreat, false)
})

test('hysteresis: a run goes on down to −1; after turning to fight, a new run needs +1', () => {
  // Score 0.2: starts a run, but not once committed to the fight.
  const x = { mobs: mobs(2.5, 3), hp: 20, w: IRON, a: 0 }
  assert.strictEqual(net.decide(x).score, 0.2)
  assert.strictEqual(net.decide(x, false, true).retreat, false)
  // Score −0.4 (tired a little): a run going keeps going, none starts.
  const y = { ...x, ran: 4.2 }
  const s = net.decide(y).score
  assert.ok(s < 0 && s > -1, `score ${s}`)
  assert.strictEqual(net.decide(y, false).retreat, false)
  assert.strictEqual(net.decide(y, true).retreat, true)
})

test('empty slots read as far away; more mobs never lower the score', () => {
  const v = net.vector({ mobs: mobs(4), hp: 20, w: IRON, a: 0 })
  assert.strictEqual(v[3], 32)
  let last = -Infinity
  for (let k = 1; k <= 5; k++) {
    const s = net.decide({ mobs: mobs(...[4, 5, 6, 7, 8].slice(0, k)), hp: 14, w: WOOD, a: 0 }).score
    assert.ok(s >= last, `${k} mobs: ${s} < ${last}`)
    last = s
  }
})

test('weapon units: bare hand 2.5, wooden sword 4, iron sword 6', () => {
  assert.strictEqual(net.weaponUnits(null), 2.5)
  assert.strictEqual(net.weaponUnits({ name: 'wooden_sword' }), 4)
  assert.strictEqual(net.weaponUnits({ name: 'iron_sword' }), 6)
})

test('target: the mob alone before one with another beside it; a creeper before another mob alike', () => {
  const alone = net.targetScore({ d: 3, iso: 5 }).score
  const crowded = net.targetScore({ d: 2.5, iso: 1 }).score
  assert.ok(alone > crowded, `${alone} vs ${crowded}`)
  const creeper = net.targetScore({ d: 3, iso: 5, explodes: true }).score
  assert.ok(creeper > alone, `${creeper} vs ${alone}`)
  assert.strictEqual(net.targetScore({ d: 6, iso: 9 }).score, 0)
})
