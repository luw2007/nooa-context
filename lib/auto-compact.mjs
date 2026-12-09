import fs from "node:fs";
import { parseNooaSlashCommand } from "./context-prompts.mjs";
import { parseTranscriptEvents } from "./transcript-events.mjs";

export function extractUserRequestText(rawContent) {
  if (typeof rawContent !== "string") return "";
  const match = rawContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  return (match ? match[1] : rawContent).trim();
}

export function isCompactCommandText(rawContent) {
  if (parseNooaSlashCommand(rawContent)?.command === "compact") return true;
  const text = extractUserRequestText(rawContent)
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .trim();
  if (!text) return false;
  if (/^\/compact(?:\s|$)/i.test(text)) return true;
  if (/^\[[/@]?compact\]\([^)]*\)(?:\s|$)/i.test(text)) return true;
  return false;
}

/**
 * Inspect transcript.jsonl to extract thermal, turn-count, and human-input facts.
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
  // Reserve 10% before TTL expiry so hints stay strictly inside the warm cache window.
  const ttlSafeCutoffSec = Math.max(60, Math.floor(ttlSec * 0.9));
  const cooldown = Math.max(2, Number(config.cooldownTurns) || 8);
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  let minTurns, maxIdleSec, triggerRatio, minTtlSec;

  if (mode === "auto") {
    if (profile === "aggressive") {
      minTurns = clamp(Math.round(cooldown * 1.0), 8, 14);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2100, Math.max(300, Math.round(ttlSec * 0.45)));
      triggerRatio = 0.55;
      minTtlSec = 300;
    } else if (profile === "conservative") {
      minTurns = clamp(Math.round(cooldown * 2.25), 14, 24);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 3000, Math.max(900, Math.round(ttlSec * 0.7)));
      triggerRatio = 0.65;
      minTtlSec = 900;
    } else {
      minTurns = clamp(Math.round(cooldown * 1.5), 10, 18);
      maxIdleSec = Math.min(ttlSafeCutoffSec, 2700, Math.max(600, Math.round(ttlSec * 0.6)));
      triggerRatio = 0.55;
      minTtlSec = 600;
    }
  } else {
    minTurns = Math.max(1, Number(config.autoCompactMinTurns) || 6);
    maxIdleSec = Math.max(60, Number(config.autoCompactMaxIdleSec) || 1800);
    triggerRatio = 0.65;
    minTtlSec = 0;
  }

  const coldCutoffSec = Math.min(maxIdleSec, ttlSafeCutoffSec);
  const triggerIdleSec = coldCutoffSec <= 150
    ? Math.max(30, Math.floor(coldCutoffSec * 0.5))
    : Math.max(120, Math.min(coldCutoffSec - 30, Math.floor(coldCutoffSec * triggerRatio)));
  const shortTtlSkipped = mode === "auto" && ttlSec < minTtlSec;
  return { mode, profile, minTurns, maxIdleSec, triggerRatio, minTtlSec, shortTtlSkipped, ttlSafeCutoffSec, coldCutoffSec, triggerIdleSec };
}

/**
 * Pure read-only thermal warm-window evaluator for a single conversation.
 * Surfaces warm-window /compact hints without ever auto-sending messages.
 */
export function evaluateAutoCompactCandidate({
  conversationId = "",
  isSubagent = false,
  archived = false,
  runState = null,
  transcriptInfo = null,
  config = {},
  effectiveTtlSec = 300,
  nowMs = Date.now()
} = {}) {
  const { mode, profile, minTurns, maxIdleSec, minTtlSec, shortTtlSkipped, coldCutoffSec, triggerIdleSec } =
    resolveAutoCompactParams({ config, effectiveTtlSec });
  const minActiveTokens = Math.max(0, Number(config.minActiveTokens) || 0);
  const ttlSec = Math.max(60, Number(effectiveTtlSec) || 300);

  const info = transcriptInfo || { found: false, lastTurn: null, turnsSinceLastCompact: 0, lastHumanStepIndex: -1 };
  const lastTurn = info.lastTurn || null;
  const parsedLastMs = lastTurn?.createdAt ? Date.parse(lastTurn.createdAt) : NaN;
  const idleSec = Number.isFinite(parsedLastMs) ? Math.max(0, Math.floor((nowMs - parsedLastMs) / 1000)) : null;
  const activeTokens = Number(lastTurn?.activeTokens) || 0;
  const turnsSinceLastCompact = Number(info.turnsSinceLastCompact) || 0;

  const lastTurnWarm = Boolean(lastTurn && !lastTurn.isCacheBreak && (Number(lastTurn.cacheReadTokens) || 0) > 0);
  const warmthScore =
    !lastTurnWarm || idleSec === null || idleSec > coldCutoffSec
      ? 0
      : Math.max(0, Math.min(100, Math.round((1 - idleSec / Math.max(1, coldCutoffSec)) * 100)));
  const remainingWarmSec = idleSec === null ? 0 : Math.max(0, coldCutoffSec - idleSec);

  const base = {
    conversationId,
    enabled: Boolean(config.autoCompactEnabled),
    mode,
    profile,
    maxIdleSec,
    state: "cold",
    eligible: false,
    reason: "unknown",
    warmthScore,
    idleSec,
    triggerIdleSec,
    coldCutoffSec,
    remainingWarmSec,
    effectiveTtlSec: ttlSec,
    activeTokens,
    minActiveTokens,
    turnsSinceLastCompact,
    minTurns,
    lastHumanStepIndex: Number(info.lastHumanStepIndex ?? -1)
  };

  // 1. Scope & run-state guards
  if (isSubagent) return { ...base, state: "ineligible", reason: "subagent" };
  if (archived) return { ...base, state: "ineligible", reason: "archived" };
  if (config.paused) return { ...base, state: "ineligible", reason: "paused" };
  if (shortTtlSkipped) return { ...base, state: "ineligible", reason: "short_ttl_skip", minTtlSec };
  if (runState && runState !== "RUN_STATE_IDLE") return { ...base, state: "active", reason: "running" };
  if (!info.found || !lastTurn || idleSec === null) return { ...base, state: "cold", reason: "no_turns" };

  // 2. Already compacted
  if (info.trailingType === "CHECKPOINT" || info.lastUserInputIsCompact) {
    return { ...base, state: "compacted", reason: "already_compacted" };
  }

  // 3. Cold-window guards (never recommend warm /compact after cache expired)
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

  // 4. Minimum thresholds & active grace period
  if (turnsSinceLastCompact < minTurns) {
    return { ...base, state: "active", reason: "below_min_turns" };
  }
  if (minActiveTokens > 0 && activeTokens < minActiveTokens) {
    return { ...base, state: "active", reason: "below_min_tokens" };
  }
  if (idleSec < triggerIdleSec) {
    return { ...base, state: "active", reason: "within_active_grace" };
  }

  // 5. Ready inside thermal warm window
  return {
    ...base,
    state: "warm_window",
    eligible: true,
    reason: "ready_warm_window"
  };
}
