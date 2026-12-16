// Shared mutable state singleton — all modules import this
module.exports = {
  bot: null,
  // Action state
  currentTask: null,
  navigationStatus: null,
  doorToRestore: null,   // {x,y,z,name,open} of a door liveStep toggled; put back once we're past it (doors.js)
  actionQueue: [],
  backgroundTask: null,
  // Abort/interrupt
  abortSignal: false,
  interrupted: false,
  // Intervals
  followTarget: null,
  followInterval: null,
  activeSailTick: null,
  // AI state
  apiFailCount: 0,
  lastModelCheck: Date.now(),
  msgPending: false,
  noActionRounds: 0,
  aiPaused: false,       // debug `!ai off`: engine makes no model calls
  chatMuted: false,      // --no-chat: lines the bot would say go to the console only
  hold: null,            // { by, at } while a player has the bot hold (engine/holdMode.js)

  messageQueue: [],
  // Tasks — agenda is the source of truth; taskStack is its derived view (engine/tasks.js)
  agenda: null,
  taskStack: [],
  planErrors: [],     // [PLAN:...] failures, shown to the model next turn
  turnIndex: -1,      // AI turns sent this run: the [BOOT] turn is 0
  prevTurn: '',       // one-line summary of the last turn, shown on the next as PREV=
  planOpCount: 0,     // successful [PLAN:...] ops ever; a planning-only turn is progress
  actionOpCount: 0,   // [ACTION:...] tags ever dispatched; mainLoop's progress signal
  journal: null,      // episodic memory: records + model notes (world/journal.js)
  journalShownUpTo: 0,
  noteErrors: [],     // [NOTE:...] failures, shown to the model next turn
  talk: null,         // the recent conversation with players, shown as TALK= (ai/talk.js)
  lastFailures: [],
  pickupPausedUntil: 0,  // auto-pickup holds off until then (after a give)
  joinedAt: 0,           // when this session spawned in the world, for online=
  prevSnapshot: null,    // the previous turn's context values, for DELTA=
  skipBlocks: new Set(),
  pendingBlueprint: null,
  consecutivePlaceFails: 0,
  // Crafting
  portableCraftingTable: null,  // {x,y,z} of table WE placed, null if we didn't
  // Chat
  // Claude client (claude -p child process)
  claudeChild: null,
  // Config (set by bot.js)
  BOT_NAME: null,
  BOT_DATA_DIR: null,    // per-bot state (logs, pid, modes) — known at startup
  WORLD_DATA_DIR: null,  // per-world memory (blocks.db, journal, agenda) — set on login (bot.js)
  worldKey: null,        // which world WORLD_DATA_DIR belongs to (core/dataDir.js)
  // Personality (set by ai.js, switchable at runtime)
  personality: null,
  // Navigation flags
  navSafetyMode: null,  // null/'safe'/'water'/'hazard' — set by navigateTo, cleared on exit
  navFailReason: null,  // detailed failure reason from last navigateTo failure
  navIntent: null,       // dig intent for the running nav op ('harvest'|'clear'|'clear-no-tool'|'survive') — read by digBlock; set by navigateTo/digHeading
  navToolNeed: null,     // set by digBlock when it REFUSES a tool-gated block ({need, block, pos}); nav bails so the AI crafts the tool or re-issues with :skiptool
  // (staircase direction + DB pathfind cache now live on per-run strategy ctx — see navigation.js)
  // Database (set by memory.js init)
  dim: null,             // dimension at the last spawn; a change clears position state (bot.js)
  db: null,
  stmts: {},
  // Engine
  engineRunning: false,
  // Debug mode (set by bot.js from --debug launch param)
  debugMode: false,
  // Subtitles (recent sound events as accessibility-style subtitles)
  recentSubtitles: [],  // [{ text, x, y, z, dist, age, category }]
  // Result of the last look/view/scan query, surfaced to the model as LOOKED= for one cycle
  lastObservation: null,  // { ts, text }
  // High-resolution context views the model asked for with [CTX:...]. Rendered into the
  // NEXT context build and cleared — one-shot, see ai/ctxProviders.js.
  ctxRequests: [],  // [{ name, args }]
  // Standing lookout: names checked by line of sight every turn, set by [LOOKOUT:...]
  // (engine/lookout.js). undefined = not yet loaded from the world dir.
  lookout: undefined,
}
