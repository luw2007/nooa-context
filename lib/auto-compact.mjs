import fs from "node:fs";
import path from "node:path";
import { getDefaultDbPath } from "./store.mjs";
import { parseTranscriptEvents } from "./transcript-events.mjs";

const STATE_VERSION = 1;
const MAX_STATE_SESSIONS = 200;
const MAX_CONSECUTIVE_FAILURES = 2;
const MIN_EFFECTIVE_REDUCTION_RATIO = 0.2;

export function getAutoCompactStatePath(dbPath = getDefaultDbPath()) {
  if (!dbPath || dbPath === ":memory:") return null;
  return path.join(path.dirname(dbPath), "auto-compact-state.json");
}

export function createEmptySessionAutoState() {
  return {
    totalAutoCount: 0,
    consecutiveFailures: 0,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastHumanStepIndex: -1,
    lastCompactStepIndex: -1,
    lastActiveTokensBefore: 0,
    lastActiveTokensAfter: null,
    circuitOpen: false,
    circuitReason: null,
    circuitOpenedAt: null,
    lastError: null
  };
}

export function loadAutoCompactState(statePath = getAutoCompactStatePath()) {
  if (!statePath || !fs.existsSync(statePath)) {
    return { version: STATE_VERSION, sessions: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
      return { version: STATE_VERSION, sessions: parsed.sessions };
    }
  } catch {}
  return { version: STATE_VERSION, sessions: {} };
}

export function saveAutoCompactState(statePath, state) {
  if (!statePath || !state || typeof state !== "object") return;
  const sessions = state.sessions && typeof state.sessions === "object" ? { ...state.sessions } : {};
  const entries = Object.entries(sessions);
  if (entries.length > MAX_STATE_SESSIONS) {
    entries.sort((a, b) => {
      const ta = Date.parse(a[1]?.lastAttemptAt || a[1]?.circuitOpenedAt || 0) || 0;
      const tb = Date.parse(b[1]?.lastAttemptAt || b[1]?.circuitOpenedAt || 0) || 0;
      return tb - ta;
    });
    const pruned = Object.fromEntries(entries.slice(0, MAX_STATE_SESSIONS));
    state = { version: STATE_VERSION, sessions: pruned };
  } else {
    state = { version: STATE_VERSION, sessions };
  }
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, statePath);
  } catch {}
}

export function getSessionAutoCompactState(state, conversationId) {
  const raw = conversationId && state?.sessions?.[conversationId];
  if (!raw || typeof raw !== "object") return createEmptySessionAutoState();
  return { ...createEmptySessionAutoState(), ...raw };
}

export function resetAutoCompactSessionState(statePath, conversationId) {
  if (!conversationId) return createEmptySessionAutoState();
  const state = loadAutoCompactState(statePath);
  delete state.sessions[conversationId];
  saveAutoCompactState(statePath, state);
  return createEmptySessionAutoState();
}

export function hasAnyAutoCompactEnabled(configPath, globalCfg) {
  if (globalCfg?.autoCompactEnabled) return true;
  if (!configPath || !fs.existsSync(configPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed?.autoCompactEnabled === true) return true;
    const sessions = parsed?.sessions;
    if (sessions && typeof sessions === "object") {
      return Object.values(sessions).some((s) => s && s.autoCompactEnabled === true);
    }
  } catch {}
  return false;
}

export function extractUserRequestText(rawContent) {
  if (typeof rawContent !== "string") return "";
  const match = rawContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (match ? match[1] : rawContent).trim();
}

export function isCompactCommandText(rawContent) {
  const text = extractUserRequestText(rawContent).toLowerCase();
  if (!text) return false;
  if (text === "/compact" || text.startsWith("/compact ")) return true;
  if (text.startsWith("[/compact](slashcommand;compact)")) return true;
  if (/^\/(?:nooa-context|nc)\s+compact(?:\s|$)/i.test(text)) return true;
  if (/^\[\/?(?:nooa-context|nc)\]\([^)]*\)\s+compact(?:\s|$)/i.test(text)) return true;
  return false;
}

/**
 * Inspect transcript.jsonl to extract thermal, turn-count, and human-input fingerprint facts.
 */
export function inspectTranscriptForAutoCompact(transcriptPath, { ttlMs = 300_000, resolveTtlMs = null } = {}) {
  const empty = {
    found: false,
    lastTurn: null,
    totalTurns: 0,
    turnsSinceLastCompact: 0,
    lastHumanStepIndex: -1,
    lastUserInputIsCompact: false,
    trailingType: null,
    lastCheckpointStepIndex: -1
  };
  if (typeof transcriptPath !== "string" || !transcriptPath.trim() || !fs.existsSync(transcriptPath)) {
    return empty;
  }

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return empty;
  }

  const { turns } = parseTranscriptEvents(raw, { ttlMs, resolveTtlMs });
  const lines = raw.split("\n");
  let lastHumanStepIndex = -1;
  let lastUserInputStepIndex = -1;
  let lastUserInputIsCompact = false;
  let trailingType = null;
  let lastCheckpointStepIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const rtype = row?.type;
    const stepIdx = typeof row?.step_index === "number" ? row.step_index : i;
    if (rtype && rtype !== "SYSTEM_MESSAGE") {
      trailingType = rtype;
    }
    if (rtype === "CHECKPOINT") {
      if (stepIdx > lastCheckpointStepIndex) lastCheckpointStepIndex = stepIdx;
    }
    if (rtype === "USER_INPUT") {
      const content = typeof row?.content === "string" ? row.content : "";
      const isCmp = isCompactCommandText(content);
      if (stepIdx >= lastUserInputStepIndex) {
        lastUserInputStepIndex = stepIdx;
        lastUserInputIsCompact = isCmp;
      }
      if (!isCmp && stepIdx > lastHumanStepIndex) {
        lastHumanStepIndex = stepIdx;
      }
    }
  }

  let compactBoundaryTurnIdx = -1;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.isCompactionDrop || (lastCheckpointStepIndex >= 0 && t.stepIndex <= lastCheckpointStepIndex)) {
      compactBoundaryTurnIdx = i;
    }
  }

  const turnsSinceLastCompact =
    compactBoundaryTurnIdx >= 0 ? turns.length - 1 - compactBoundaryTurnIdx : turns.length;
  const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;

  return {
    found: true,
    lastTurn,
    totalTurns: turns.length,
    turnsSinceLastCompact,
    lastHumanStepIndex,
    lastUserInputIsCompact,
    trailingType,
    lastCheckpointStepIndex
  };
}

/**
 * Resolve warm-window parameters without mutating config.
 * Raw legacy configs without a mode retain their manual thresholds.
 */
export function resolveAutoCompactParams({ config = {}, effectiveTtlSec = 300 } = {}) {
  const mode = config.autoCompactMode === "auto" ? "auto" : "manual";
  const profile = ["aggressive", "balanced", "conservative"].includes(config.autoCompactProfile)
    ? config.autoCompactProfile
    : "balanced";
  const ttlSec = Math.max(60, Number(effectiveTtlSec) || 300);
  // Reserve 10% before TTL expiry so we never fire into an already-cold cache.
  const ttlSafeCutoffSec = Math.max(60, Math.floor(ttlSec * 0.9));
  const cooldown = Math.max(2, Number(config.cooldownTurns) || 8);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let minTurns, maxIdleSec, triggerRatio, maxCount, minTtlSec;

  if (mode === "auto") {
    if (profile === "aggressive") {
      minTurns = clamp(Math.round(cooldown * 1.0), 8, 14);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2100, Math.max(300, Math.round(ttlSec * 0.45)));
      triggerRatio = 0.55;
      maxCount = 4;
      minTtlSec = 300;
    } else if (profile === "conservative") {
      minTurns = clamp(Math.round(cooldown * 2.25), 14, 24);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 3000, Math.max(900, Math.round(ttlSec * 0.7)));
      triggerRatio = 0.65;
      maxCount = 2;
      minTtlSec = 900;
    } else {
      minTurns = clamp(Math.round(cooldown * 1.5), 10, 18);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2700, Math.max(600, Math.round(ttlSec * 0.6)));
      triggerRatio = 0.55;
      maxCount = 3;
      minTtlSec = 600;
    }
  } else {
    minTurns = Math.max(1, Number(config.autoCompactMinTurns) || 6);
    maxIdleSec = Math.max(60, Number(config.autoCompactMaxIdleSec) || 1800);
    triggerRatio = 0.65;
    maxCount = Math.max(1, Number(config.autoCompactMaxCount) || 3);
    minTtlSec = 0;
  }

  const coldCutoffSec = Math.min(maxIdleSec, ttlSafeCutoffSec);
  const triggerIdleSec = coldCutoffSec <= 150
    ? Math.max(30, Math.floor(coldCutoffSec * 0.5))
    : Math.max(120, Math.min(coldCutoffSec - 30, Math.floor(coldCutoffSec * triggerRatio)));
  const shortTtlSkipped = mode === "auto" && ttlSec < minTtlSec;
  return { mode, profile, minTurns, maxIdleSec, maxCount, triggerRatio, minTtlSec, shortTtlSkipped, ttlSafeCutoffSec, coldCutoffSec, triggerIdleSec };
}

/**
 * Pure thermal & anti-loop evaluation for a single conversation.
 * Prevents both cold-task activation and infinite auto-compact loops.
 */
export function evaluateAutoCompactCandidate({
  conversationId = "",
  isSubagent = false,
  archived = false,
  runState = null,
  transcriptInfo = null,
  config = {},
  effectiveTtlSec = 300,
  sessionState = null,
  nowMs = Date.now()
} = {}) {
  const sState = { ...createEmptySessionAutoState(), ...(sessionState || {}) };
  const { mode, profile, minTurns, maxIdleSec, maxCount, minTtlSec, shortTtlSkipped, coldCutoffSec, triggerIdleSec } =
    resolveAutoCompactParams({ config, effectiveTtlSec });
  const minActiveTokens = Math.max(0, Number(config.minActiveTokens) || 0);
  const ttlSec = Math.max(60, Number(effectiveTtlSec) || 300);

  const info = transcriptInfo || { found: false, lastTurn: null, turnsSinceLastCompact: 0, lastHumanStepIndex: -1 };
  const lastTurn = info.lastTurn || null;
  const parsedLastMs = lastTurn?.createdAt ? Date.parse(lastTurn.createdAt) : NaN;
  const idleSec = Number.isFinite(parsedLastMs) ? Math.max(0, Math.floor((nowMs - parsedLastMs) / 1000)) : null;
  const activeTokens = Number(lastTurn?.activeTokens) || 0;
  const turnsSinceLastCompact = Number(info.turnsSinceLastCompact) || 0;

  // Post-compact effectiveness observation (detects sessions that barely shrank after auto-compact)
  let observedAfterTokens = null;
  let lowReductionDetected = false;
  if (
    sState.lastSuccessAt &&
    sState.lastActiveTokensAfter === null &&
    sState.lastActiveTokensBefore > 0 &&
    lastTurn &&
    lastTurn.stepIndex > sState.lastCompactStepIndex &&
    activeTokens > 0
  ) {
    observedAfterTokens = activeTokens;
    const reductionRatio = (sState.lastActiveTokensBefore - activeTokens) / sState.lastActiveTokensBefore;
    if (reductionRatio < MIN_EFFECTIVE_REDUCTION_RATIO && activeTokens >= Math.round(minActiveTokens * 0.7)) {
      lowReductionDetected = true;
    }
  }

  const lastTurnWarm = Boolean(lastTurn && !lastTurn.isCacheBreak && (Number(lastTurn.cacheReadTokens) || 0) > 0);
  const warmthScore =
    !lastTurnWarm || idleSec === null || idleSec > coldCutoffSec
      ? 0
      : Math.max(0, Math.min(100, Math.round((1 - idleSec / Math.max(1, coldCutoffSec)) * 100)));

  const base = {
    conversationId,
    enabled: Boolean(config.autoCompactEnabled),
    mode,
    profile,
    maxIdleSec,
    state: "cold",
    eligible: false,
    reason: "unknown",
    shouldOpenCircuit: null,
    observedAfterTokens,
    warmthScore,
    idleSec,
    triggerIdleSec,
    coldCutoffSec,
    effectiveTtlSec: ttlSec,
    activeTokens,
    minActiveTokens,
    turnsSinceLastCompact,
    minTurns,
    lastHumanStepIndex: Number(info.lastHumanStepIndex ?? -1),
    totalAutoCount: sState.totalAutoCount,
    maxCount,
    consecutiveFailures: sState.consecutiveFailures,
    circuitOpen: Boolean(sState.circuitOpen),
    circuitReason: sState.circuitReason || null,
    lastSuccessAt: sState.lastSuccessAt || null,
    lastError: sState.lastError || null
  };

  // 1. Circuit breaker / anti-loop hard stops
  if (sState.circuitOpen) {
    return { ...base, state: "circuit_open", reason: sState.circuitReason || "circuit_open", circuitOpen: true };
  }
  if (sState.totalAutoCount >= maxCount) {
    return {
      ...base,
      state: "circuit_open",
      reason: "max_count",
      shouldOpenCircuit: "max_count",
      circuitOpen: true,
      circuitReason: "max_count"
    };
  }
  if (sState.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    return {
      ...base,
      state: "circuit_open",
      reason: "consecutive_failures",
      shouldOpenCircuit: "consecutive_failures",
      circuitOpen: true,
      circuitReason: "consecutive_failures"
    };
  }
  if (lowReductionDetected) {
    return {
      ...base,
      state: "circuit_open",
      reason: "low_reduction",
      shouldOpenCircuit: "low_reduction",
      circuitOpen: true,
      circuitReason: "low_reduction"
    };
  }

  // 2. Scope & run-state guards
  if (isSubagent) return { ...base, state: "ineligible", reason: "subagent" };
  if (archived) return { ...base, state: "ineligible", reason: "archived" };
  if (config.paused) return { ...base, state: "ineligible", reason: "paused" };
  if (shortTtlSkipped) return { ...base, state: "ineligible", reason: "short_ttl_skip", minTtlSec };
  if (runState && runState !== "RUN_STATE_IDLE") return { ...base, state: "active", reason: "running" };
  if (!info.found || !lastTurn || idleSec === null) return { ...base, state: "cold", reason: "no_turns" };

  // 3. Anti-loop: already compacted OR no new human message since previous auto-compact
  if (info.trailingType === "CHECKPOINT" || info.lastUserInputIsCompact) {
    return { ...base, state: "compacted", reason: "already_compacted" };
  }
  if (sState.lastHumanStepIndex >= 0 && info.lastHumanStepIndex <= sState.lastHumanStepIndex) {
    return { ...base, state: "waiting_human", reason: "no_new_human_input" };
  }

  // 4. Anti-cold-activation guards (never wake up cold sessions!)
  if (idleSec > coldCutoffSec) {
    return {
      ...base,
      state: "cold",
      reason: idleSec > maxIdleSec ? "exceeds_max_idle" : "ttl_cold_cutoff"
    };
  }
  if (lastTurn.isCacheBreak) {
    return { ...base, state: "cold", reason: "last_turn_cache_break" };
  }
  if ((Number(lastTurn.cacheReadTokens) || 0) <= 0) {
    return { ...base, state: "cold", reason: "cache_not_warm" };
  }

  // 5. Minimum thresholds & active grace period
  if (turnsSinceLastCompact < minTurns) {
    return { ...base, state: "active", reason: "below_min_turns" };
  }
  if (minActiveTokens > 0 && activeTokens < minActiveTokens) {
    return { ...base, state: "active", reason: "below_min_tokens" };
  }
  if (idleSec < triggerIdleSec) {
    return { ...base, state: "active", reason: "within_active_grace" };
  }

  // 6. Ready inside thermal warm window
  return {
    ...base,
    state: "warm_window",
    eligible: true,
    reason: "ready_warm_window"
  };
}

export function buildAutoCompactMessage(archives = [], lang = "en") {
  const isZh = lang === "zh";
  const tags = Array.isArray(archives)
    ? archives.map((a) => a?.tag).filter(Boolean).slice(0, 4).join(", ")
    : "";
  const prefix = "[/compact](slashCommand;compact)";
  if (isZh) {
    return tags
      ? `${prefix} 保留当前目标与已验证结论，并结合归档 [${tags}] 压缩冗余过程`
      : `${prefix} 保留当前目标、关键决策与已验证结论，压缩冗余工具输出`;
  }
  return tags
    ? `${prefix} Preserve current goal and verified invariants, folding redundant reads using NOOA archives [${tags}]`
    : `${prefix} Preserve current goal, key decisions, and verified invariants while folding verbose tool output`;
}

export function markAutoCompactAttempt(statePath, conversationId, { lastHumanStepIndex, lastCompactStepIndex, activeTokensBefore, nowIso = new Date().toISOString() }) {
  const state = loadAutoCompactState(statePath);
  const cur = getSessionAutoCompactState(state, conversationId);
  cur.lastAttemptAt = nowIso;
  if (Number.isFinite(lastHumanStepIndex) && lastHumanStepIndex >= 0) {
    cur.lastHumanStepIndex = lastHumanStepIndex;
  }
  if (Number.isFinite(lastCompactStepIndex) && lastCompactStepIndex >= 0) {
    cur.lastCompactStepIndex = lastCompactStepIndex;
  }
  cur.lastActiveTokensBefore = Number(activeTokensBefore) || 0;
  cur.lastActiveTokensAfter = null;
  state.sessions[conversationId] = cur;
  saveAutoCompactState(statePath, state);
  return cur;
}

export function markAutoCompactOutcome(statePath, conversationId, { ok, error = null, maxCount = 3, nowIso = new Date().toISOString() }) {
  const state = loadAutoCompactState(statePath);
  const cur = getSessionAutoCompactState(state, conversationId);
  if (ok) {
    cur.totalAutoCount += 1;
    cur.consecutiveFailures = 0;
    cur.lastSuccessAt = nowIso;
    cur.lastError = null;
    if (cur.totalAutoCount >= Math.max(1, Number(maxCount) || 3)) {
      cur.circuitOpen = true;
      cur.circuitReason = "max_count";
      cur.circuitOpenedAt = nowIso;
    }
  } else {
    cur.consecutiveFailures += 1;
    cur.lastError = error ? String(error).slice(0, 240) : "send_failed";
    if (cur.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      cur.circuitOpen = true;
      cur.circuitReason = "consecutive_failures";
      cur.circuitOpenedAt = nowIso;
    }
  }
  state.sessions[conversationId] = cur;
  saveAutoCompactState(statePath, state);
  return cur;
}

export function persistCircuitEvaluation(statePath, conversationId, evalResult, nowIso = new Date().toISOString()) {
  if (!statePath || !conversationId || !evalResult) return;
  if (evalResult.observedAfterTokens === null && !evalResult.shouldOpenCircuit) return;
  const state = loadAutoCompactState(statePath);
  const cur = getSessionAutoCompactState(state, conversationId);
  let dirty = false;
  if (evalResult.observedAfterTokens !== null && cur.lastActiveTokensAfter === null) {
    cur.lastActiveTokensAfter = evalResult.observedAfterTokens;
    dirty = true;
  }
  if (evalResult.shouldOpenCircuit && !cur.circuitOpen) {
    cur.circuitOpen = true;
    cur.circuitReason = evalResult.shouldOpenCircuit;
    cur.circuitOpenedAt = nowIso;
    dirty = true;
  }
  if (dirty) {
    state.sessions[conversationId] = cur;
    saveAutoCompactState(statePath, state);
  }
}
