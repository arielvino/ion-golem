// lookFor.js — "do I see any X from here?": blocks and entities whose name matches, that the
// bot has a clear line of sight to. Shared by [ACTION:look] and the standing lookout
// (engine/lookout.js), which runs it every turn.
//
// Candidates come from x-ray-cheap sources (loaded chunks, the entity list), and only the
// ones that pass the line-of-sight test are returned — nothing hidden is reported.
const ranges = require('../config/ranges')
const { normalizeItemName } = require('../core/utils')
const { entityTag } = require('./entityTag')

function lookFor(bot, target) {
  const { hasLineOfSight } = require('./vision')
  const { scanCandidates, resolveTargets } = require('./chunkScan')
  const { blockVisible } = require('./visibility')
  const { blockLabel } = require('../world/blockLabel')
  const normalized = normalizeItemName(target)
  const eyePos = bot.entity.position.offset(0, 1.62, 0)
  const found = []

  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position) continue
    const eName = (e.name || '').toLowerCase()
    const eUser = (e.username || '').toLowerCase()
    if (!eName.includes(normalized) && !eUser.includes(normalized)) continue
    const dist = bot.entity.position.distanceTo(e.position)
    if (dist > ranges.sight.lookEntities) continue
    if (!hasLineOfSight(eyePos, e.position, e.height || 1.8)) continue
    found.push({ name: entityTag(e), type: 'entity', x: Math.floor(e.position.x), y: Math.floor(e.position.y), z: Math.floor(e.position.z), dist: Math.round(dist) })
  }

  // Palette-skip scan of loaded chunks (cheap to full range), then the multi-face occlusion
  // test nearest-first (a single centre ray self-occludes solid blocks), stopping once there
  // are enough visible hits. omni (cosHalf -1): anywhere around, not just ahead.
  const hits = scanCandidates({ origin: eyePos, cosHalf: -1, maxDistance: ranges.sight.lookBlocks, count: 256, idToName: resolveTargets(normalized) })
  let blocks = 0
  for (const h of hits) {
    if (!blockVisible(eyePos, h.x, h.y, h.z)) continue
    found.push({ name: blockLabel(h.name, h.state), type: 'block', x: h.x, y: h.y, z: h.z, dist: Math.round(h.dist) })
    if (++blocks >= ranges.sight.lookReportCap) break
  }
  return { found, candidates: hits.length, normalized }
}

const formatHit = (f) => `${f.name}@${f.x},${f.y},${f.z}(${f.dist}m)`

module.exports = { lookFor, formatHit }
