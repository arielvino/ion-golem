// retreatNet.js — a hand-written neural network for one decision: when melee mobs
// close in, stand and fight, or fall back?
//
// No training. Every weight below is written by hand, and each hidden unit is a named
// concept, so any decision can be read back ("retreat: near2 6.1, isolated 0, ...").
//
// Inputs (32, raw game units):
//   slots 1–5: the 5 nearest melee mobs (zombie-like, spiders…; not archers, not creepers), sorted by distance, each (d, dx, dz): distance and
//              offset from the bot. An empty slot reads as far away: d = 32, dx = dz = 0.
//              No range cutoff: every mob counts, nearer ones more.
//   hp  health, 0–20
//   w   weapon: damage per second of the held item, in sword-damage units
//       (damage × attack speed / 1.6), so bare hand 2.5, wooden sword 4, iron 6, diamond 7
//   a   armor points, 0–20 (full iron 15, full diamond 20)
//   ran seconds spent retreating so far in this fight (never reset during it)
//   archers 1–3: the 3 nearest archers (skeletons…), each (d, los): distance, and 1 if
//                in line of sight. Empty: d = 32, los = 0.
//   creepers 1–3: the 3 nearest creepers, each (d, fusing): distance, 1 if the fuse is
//                lit. Empty: d = 32, fusing = 0.
//   shield 1 with a shield in the off-hand
//
// Reasoning the weights follow: a zombie hits for about 3 per second while next to
// the bot, armor takes 4% per point off that, and the bot kills one mob at a time
// while all the others keep hitting. So every mob beside the one being fought costs a
// lot, low health cuts the margin, and a good weapon and armor buy back a lot. And
// running only pays when it strings them out: a leader well ahead of the rest can be
// fought alone. The goal is to kill them all eventually, and health doesn't come back
// while running, so running is a budget: past a few seconds, every second more of it
// pushes toward the fight.
//
// Layer 1 (ReLU), one concept per unit:
//   near1…near5 = relu(10 − dᵢ)           how close each mob is (0 beyond 10 blocks)
//   isolated    = relu(d₂ − d₁ − 2)       the nearest is this far ahead of the next
//   hurt        = relu(14 − hp)           how far below a comfortable health
//   armed       = relu(0.5·w + 0.2·a − 2) how fast it kills and how little it takes
//   unarmed     = relu(3 − w)             worse than a wooden sword
//   tired       = relu(ran − 3)           running past the first 3 seconds
//   canHit      = relu(3.5 − d₁)          the nearest is within sword reach: a hit now
//   hitBack     = Σ relu(3.5 − dᵢ), i ≥ 2 the others within reach too: they trade blows
//   fireₖ       = relu(16 − dₖ − 100·(1 − losₖ) − 100·shield)
//                 an archer within 16 that can see the bot, with no shield to take it
//                 (the −100 terms switch the unit off: a gate, still one weighted sum)
//   fuseₖ       = relu(7 − dₖ − 100·(1 − fusingₖ))   a lit creeper within 7
// Layer 2: retreat score =
//   0.25·(near2 + near3 + near4 + near5)   the others crowding in
//   − 0.5·isolated + 0.4·hurt − 0.8·armed + 0.5·unarmed − 0.5·tired
//   − 1·canHit + 1.5·hitBack + 0.15·Σ fireₖ + 5·Σ fuseₖ − 0.5
// Archer fire with no shield to take it: one archer is charged (it keeps shooting at
// a running bot), two or more in sight push the bot out of their sight. A lit creeper
// always wins: get away (the creeper reflex steers that run). A shield takes the
// arrows (the shield guard raises it), so then they don't push the bot away.
// So: fight while only one can trade blows, step back when a second one is in reach.
// A second sum, threat = near1 + Σ fireₖ + Σ fuseₖ: something that can hurt the bot
// now (a melee mob within 10, archer fire it can't block, a lit fuse). A retreat needs
// both above 0 (an AND: one more unit, relu(score) gated by threat). Low health alone
// is no reason to run: with a shield against an archer, running turns the shield away.
// Above 0 → retreat. A run already going stops only when the score drops below −1,
// so the decision doesn't flicker at the edge. And once it has turned to fight
// (committed), a new retreat needs the score above +1: a melee attack needs time to
// land its first hit, and a retreat started at contact cancels it.
// The dx, dz inputs have zero weights for now: room for a later "surrounded" concept.

const SLOTS = 5
const ARCH = 3, CREEP = 3
const EMPTY = 32
const N_IN = SLOTS * 3 + 4 + ARCH * 2 + CREEP * 2 + 1

// Input vector indices.
const D = (i) => i * 3, DX = (i) => i * 3 + 1, DZ = (i) => i * 3 + 2
const HP = SLOTS * 3, W = HP + 1, A = HP + 2, RAN = HP + 3
const AD = (k) => RAN + 1 + k * 2, ALOS = (k) => AD(k) + 1
const CD = (k) => AD(ARCH) + k * 2, CFUSE = (k) => CD(k) + 1
const SHIELD = CD(CREEP)

// Each unit: [name, { inputIndex: weight } (the rest are 0), bias].
const LAYER1 = [
  ...Array.from({ length: SLOTS }, (_, i) => [`near${i + 1}`, { [D(i)]: -1 }, 10]),
  ['isolated', { [D(1)]: 1, [D(0)]: -1 }, -2],
  ['hurt', { [HP]: -1 }, 14],
  ['armed', { [W]: 0.5, [A]: 0.2 }, -2],
  ['unarmed', { [W]: -1 }, 3],
  ['tired', { [RAN]: 1 }, -3],
  ['canHit', { [D(0)]: -1 }, 3.5],
  ...Array.from({ length: SLOTS - 1 }, (_, i) => [`hitBack${i + 2}`, { [D(i + 1)]: -1 }, 3.5]),
  ...Array.from({ length: ARCH }, (_, k) => [`fire${k + 1}`, { [AD(k)]: -1, [ALOS(k)]: 100, [SHIELD]: -100 }, 16 - 100]),
  ...Array.from({ length: CREEP }, (_, k) => [`fuse${k + 1}`, { [CD(k)]: -1, [CFUSE(k)]: 100 }, 7 - 100])
]
const OUT = {
  weights: { near1: 0, near2: 0.25, near3: 0.25, near4: 0.25, near5: 0.25, isolated: -0.5, hurt: 0.4, armed: -0.8, unarmed: 0.5, tired: -0.5,
    canHit: -1, hitBack2: 1.5, hitBack3: 1.5, hitBack4: 1.5, hitBack5: 1.5,
    fire1: 0.15, fire2: 0.15, fire3: 0.15, fuse1: 5, fuse2: 5, fuse3: 5 },
  bias: -0.5
}
const START = 0      // score above this → start a retreat
const STOP = -1      // a retreat running ends once the score is below this
const RESTART = 1    // after turning to fight, a new retreat needs a score above this

const relu = (v) => v > 0 ? v : 0

// x: { mobs: [{ d, dx, dz }], archers: [{ d, los }], creepers: [{ d, fusing }] (any order,
// any number), hp, w, a, ran, shield } → the 32 inputs.
function vector(x) {
  const v = new Array(N_IN).fill(0)
  const mobs = [...x.mobs].sort((p, q) => p.d - q.d)
  for (let i = 0; i < SLOTS; i++) {
    const m = mobs[i]
    v[D(i)] = m ? m.d : EMPTY
    v[DX(i)] = m ? m.dx : 0
    v[DZ(i)] = m ? m.dz : 0
  }
  v[HP] = x.hp; v[W] = x.w; v[A] = x.a; v[RAN] = x.ran || 0
  const near = (list) => [...(list || [])].sort((p, q) => p.d - q.d)
  const arch = near(x.archers), creep = near(x.creepers)
  for (let k = 0; k < ARCH; k++) { v[AD(k)] = arch[k] ? arch[k].d : EMPTY; v[ALOS(k)] = arch[k]?.los ? 1 : 0 }
  for (let k = 0; k < CREEP; k++) { v[CD(k)] = creep[k] ? creep[k].d : EMPTY; v[CFUSE(k)] = creep[k]?.fusing ? 1 : 0 }
  v[SHIELD] = x.shield ? 1 : 0
  return v
}

// running: a retreat is going; committed: it turned to fight earlier in this fight.
// → { score, threat, retreat, concepts }
function decide(x, running = false, committed = false) {
  const v = vector(x)
  const concepts = {}
  let score = OUT.bias
  for (const [name, ws, b] of LAYER1) {
    let s = b
    for (const [j, wj] of Object.entries(ws)) s += wj * v[j]
    const h = relu(s)
    concepts[name] = +h.toFixed(1)
    score += OUT.weights[name] * h
  }
  const threat = concepts.near1 + Object.entries(concepts).filter(([k]) => /^(fire|fuse)\d/.test(k)).reduce((a, [, v]) => a + v, 0)
  const wants = running ? score >= STOP : score > (committed ? RESTART : START)
  return {
    score: +score.toFixed(2), threat: +threat.toFixed(1), retreat: wants && threat > 0, concepts
  }
}

// Second piece, per mob within reach: which one to hit. Scored one mob at a time:
//   close   = relu(3.5 − d)    within the bot's reach, nearer is sooner
//   exposed = relu(2.5 − iso)  iso: that mob's distance to its nearest other mob;
//                              hitting a mob with another beside it puts the bot in
//                              that one's reach too
//   creeper = relu(4 − d − 100·(1 − explodes))   a creeper within 4
// target score = close − 2·exposed + 3·creeper. The best-scoring mob in reach is the
// one to hit: a creeper in reach first, before it lights its fuse.
function targetScore({ d, iso, explodes = false }) {
  const close = relu(3.5 - d), exposed = relu(2.5 - iso), creeper = relu(4 - d - 100 * (explodes ? 0 : 1))
  return { score: +(close - 2 * exposed + 3 * creeper).toFixed(2), close: +close.toFixed(1), exposed: +exposed.toFixed(1), creeper: +creeper.toFixed(1) }
}

// Sword damage per hit, and the other weapons' base damage (attack speed comes from
// attackSpeeds.json; bare hand is 1 damage at speed 4).
const DAMAGE = {
  wooden_sword: 4, golden_sword: 4, stone_sword: 5, iron_sword: 6, diamond_sword: 7, netherite_sword: 8,
  wooden_axe: 7, golden_axe: 7, stone_axe: 9, iron_axe: 9, diamond_axe: 9, netherite_axe: 10,
  trident: 9, mace: 6
}
const ARMOR = {
  leather: [1, 3, 2, 1], chainmail: [2, 5, 4, 1], golden: [2, 5, 3, 1],
  iron: [2, 6, 5, 2], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3]
}
const PIECES = ['helmet', 'chestplate', 'leggings', 'boots']

function weaponUnits(item) {
  if (!item || !DAMAGE[item.name]) return 2.5   // bare hand, or a tool used as a club
  const speed = require('./attackSpeeds.json')[item.name] || 1.6
  return +(DAMAGE[item.name] * speed / 1.6).toFixed(2)
}

function armorPoints(bot) {
  let pts = 0
  for (const slot of [5, 6, 7, 8]) {   // helmet, chestplate, leggings, boots
    const it = bot.inventory.slots[slot]
    if (!it) continue
    if (it.name === 'turtle_helmet') { pts += 2; continue }
    const [mat, piece] = it.name.split('_')
    const i = PIECES.indexOf(piece)
    if (ARMOR[mat] && i >= 0) pts += ARMOR[mat][i]
  }
  return pts
}

// The inputs for this bot facing these mobs (every one, no range cutoff). archers:
// [{ entity, los }], creepers: [{ entity, fusing }] (optional).
function inputs(bot, mobs, ran = 0, archers = [], creepers = []) {
  const p = bot.entity.position
  const dist = (e) => +e.position.distanceTo(p).toFixed(1)
  const inv = bot.inventory
  return {
    mobs: mobs.map(e => ({ d: dist(e), dx: +(e.position.x - p.x).toFixed(1), dz: +(e.position.z - p.z).toFixed(1) })),
    archers: archers.map(a => ({ d: dist(a.entity), los: a.los })),
    creepers: creepers.map(c => ({ d: dist(c.entity), fusing: c.fusing })),
    hp: bot.health, w: weaponUnits(bot.heldItem), a: armorPoints(bot), ran: +ran.toFixed(1),
    shield: inv.slots[45]?.name === 'shield'
  }
}

module.exports = { decide, targetScore, inputs, vector, weaponUnits, armorPoints, LAYER1, OUT, START, STOP, RESTART, SLOTS }
