import fs from "node:fs";
import { evaluateAutoCompactFeedback, extractSessionCompactionFeedback } from "./auto-compact-feedback.mjs";
import { loadNooaConfig } from "./config.mjs";
import { parseTranscriptEvents } from "./transcript-events.mjs";
import { listLocalConversations } from "./transcript.mjs";
import { buildModelTtlIndex, getTtlCachePath } from "./ttl-estimator.mjs";

function round1(v) {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

function round2(v) {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function estimateTokens(text) {
  if (!text || typeof text !== "string") return 0;
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 3.6));
}

function normalizeNooaToolName(name) {
  if (typeof name !== "string") return null;
  if (name === "nooa_status" || name.endsWith("_nooa_status")) return "nooa_status";
  if (name === "nooa_archive" || name.endsWith("_nooa_archive")) return "nooa_archive";
  if (name === "nooa_retrieve" || name.endsWith("_nooa_retrieve")) return "nooa_retrieve";
  if (name === "nooa_checkpoint" || name.endsWith("_nooa_checkpoint")) return "nooa_checkpoint";
  return null;
}

function extractNooaToolName(tc) {
  const direct = normalizeNooaToolName(tc?.name);
  if (direct) return direct;
  if (tc?.name === "call_mcp_tool" || String(tc?.name || "").endsWith("call_mcp_tool")) {
    const raw = tc?.args?.ToolName || tc?.args?.tool_name || tc?.args?.name;
    const unquoted = typeof raw === "string" ? raw.replace(/^"+|"+$/g, "").trim() : "";
    return normalizeNooaToolName(unquoted);
  }
  return null;
}

/**
 * Fast single-pass scan of a session's transcript.jsonl for global execution & ROI metrics.
 */
export function scanSessionForGlobal(transcriptPath, { ttlMs = 300000, resolveTtlMs = null, minActiveTokens = 250000 } = {}) {
  const empty = {
    found: false,
    manualSwitchCount: 0,
    plannerTurns: 0,
    peakActiveTokens: 0,
    latestActiveTokens: 0,
    totalUncachedInput: 0,
    totalCacheRead: 0,
    warmUncached: 0,
    warmCacheRead: 0,
    warmHitPct: 0,
    cacheBreaks: 0,
    compactionDrops: 0,
    compactionTokensFreed: 0,
    compactionUsage: { count: 0, reportedCount: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, hitPct: 0 },
    compactionFeedback: { compactions: [], missedColdBreaks: 0 },
    watermarkInjections: { tier1: 0, tier2: 0, total: 0, estTokens: 0 },
    hookTriggeredCacheBreaks: 0,
    nooaToolCalls: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0, total: 0 },
    nooaToolTokens: {
      callTokens: 0,
      resultTokens: 0,
      total: 0,
      byTool: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0 }
    },
    postWatermarkOffloads: 0,
    sessionMode: "single", modelsUsed: [], perModelStats: [],
    primaryModel: null
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return empty;
  }

  let raw;
  try {
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return empty;
  }

  const lines = raw.split("\n");
  const reduced = parseTranscriptEvents(raw, { ttlMs, resolveTtlMs });
  const turnsByRow = new Map(reduced.turns.map((t) => [t.rowSeq, t]));
  let plannerTurns = 0;
  let peakActiveTokens = 0;
  let latestActiveTokens = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let warmUncached = 0;
  let warmCacheRead = 0;

  const modelCounts = new Map();
  let cacheBreaks = 0;
  let compactionDrops = 0;
  let compactionTokensFreed = 0;

  const watermarkInjections = { tier1: 0, tier2: 0, total: 0, estTokens: 0 };
  let sawWatermark = false;
  let pendingHookCheck = false;
  let hookTriggeredCacheBreaks = 0;
  const nooaToolCalls = { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0, total: 0 };
  const nooaToolTokens = {
    callTokens: 0,
    resultTokens: 0,
    total: 0,
    byTool: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0 }
  };
  let pendingToolCalls = [];
  let postWatermarkOffloads = 0;

  for (const [rowSeq, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (row.type === "SYSTEM_MESSAGE" && typeof row.content === "string") {
      if (row.content.includes("<nooa_context_signal") || row.content.includes("<nooa_context_watermark")) {
        sawWatermark = true;
        pendingHookCheck = true;
        watermarkInjections.total += 1;
        if (row.content.includes('tier="2"') || row.content.includes('kind="envelope_notice"')) {
          watermarkInjections.tier2 += 1;
        } else {
          watermarkInjections.tier1 += 1;
        }
        watermarkInjections.estTokens += estimateTokens(row.content);
      }
      continue;
    }

    if (row.type === "GENERIC") {
      const mapped = pendingToolCalls.length > 0 ? pendingToolCalls.shift() : null;
      if (mapped) {
        const resTok = estimateTokens(typeof row.content === "string" ? row.content : "");
        nooaToolTokens.resultTokens += resTok;
        nooaToolTokens.byTool[mapped] += resTok;
        nooaToolTokens.total += resTok;
      }
      continue;
    }

    if (row.type === "PLANNER_RESPONSE") {
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      pendingToolCalls = toolCalls.map((tc) => extractNooaToolName(tc));
      for (const tc of toolCalls) {
        const mapped = extractNooaToolName(tc);
        if (mapped) {
          nooaToolCalls[mapped] += 1;
          nooaToolCalls.total += 1;
          const callTok = estimateTokens(JSON.stringify(tc));
          nooaToolTokens.callTokens += callTok;
          nooaToolTokens.byTool[mapped] += callTok;
          nooaToolTokens.total += callTok;
        }
        if (sawWatermark && (tc?.name === "invoke_subagent" || tc?.name === "run_workflow")) {
          postWatermarkOffloads += 1;
        }
      }

      const t = turnsByRow.get(rowSeq);
      if (t) {
        plannerTurns++;
        totalUncachedInput += t.uncachedTokens;
        totalCacheRead += t.cacheReadTokens;
        if (!t.isTrackFirstTurn && !t.isCompactionDrop) {
          warmUncached += t.uncachedTokens; warmCacheRead += t.cacheReadTokens;
        }
        peakActiveTokens = Math.max(peakActiveTokens, t.activeTokens);
        latestActiveTokens = t.activeTokens;
        if (t.isCacheBreak) {
          cacheBreaks++;
          if (pendingHookCheck && t.breakReason === 'prefix_or_ttl_invalidation') hookTriggeredCacheBreaks++;
        }
        pendingHookCheck = false;
        if (t.isCompactionDrop) { compactionDrops++; compactionTokensFreed += t.compactionSavedTokens ?? 0; }
        if (t.model) modelCounts.set(t.model, (modelCounts.get(t.model) || 0) + 1);
      }
    }
  }

  let primaryModel = null;
  let primaryModelCount = 0;
  for (const [m, count] of modelCounts.entries()) {
    if (count > primaryModelCount) {
      primaryModel = m;
      primaryModelCount = count;
    }
  }

  const perModelStats = [...new Set(reduced.turns.map((t) => t.model))].map((model) => {
    const turns = reduced.turns.filter((t) => t.model === model);
    const warm = turns.filter((t) => !t.isTrackFirstTurn && !t.isCompactionDrop);
    const sum = (items, key) => items.reduce((n, t) => n + t[key], 0);
    const warmCacheRead = sum(warm, 'cacheReadTokens'), warmUncached = sum(warm, 'uncachedTokens');
    return { model, plannerTurns: turns.length, peakActiveTokens: Math.max(...turns.map((t) => t.activeTokens)),
      totalUncachedInput: sum(turns, 'uncachedTokens'), totalCacheRead: sum(turns, 'cacheReadTokens'),
      warmCacheRead, warmUncached, warmHitPct: warmCacheRead + warmUncached > 0 ? round1(warmCacheRead / (warmCacheRead + warmUncached) * 100) : 0,
      cacheBreaks: turns.filter((t) => t.isCacheBreak).length };
  });
  const compactionFeedback = extractSessionCompactionFeedback({ lines, reduced, minActiveTokens });
  const warmTotal = warmUncached + warmCacheRead;
  return {
    found: true,
    manualSwitchCount: reduced.manualSwitchCount,
    plannerTurns,
    peakActiveTokens,
    latestActiveTokens,
    totalUncachedInput,
    totalCacheRead,
    warmUncached,
    warmCacheRead,
    warmHitPct: warmTotal > 0 ? round1((warmCacheRead / warmTotal) * 100) : 0,
    cacheBreaks,
    compactionDrops,
    compactionTokensFreed,
    compactionUsage: reduced.compactionUsage,
    compactionFeedback,
    watermarkInjections,
    hookTriggeredCacheBreaks,
    nooaToolCalls,
    nooaToolTokens,
    postWatermarkOffloads,
    primaryModel, sessionMode: reduced.sessionMode, modelsUsed: reduced.modelsUsed, perModelStats
  };
}

export const GLOBAL_MAX_RANGE_DAYS = 7;
export const GLOBAL_RANGE_KEYS = Object.freeze(["24h", "today", "7d"]);

export function normalizeGlobalRange(range, fallback = "7d") {
  const val = typeof range === "string" ? range.trim().toLowerCase() : "";
  if (val === "24h" || val === "today" || val === "7d") return val;
  return fallback;
}

export function resolveGlobalRange(range, nowMs = Date.now()) {
  const key = normalizeGlobalRange(range, "7d");
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const maxWindowMs = GLOBAL_MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;
  let sinceMs;
  if (key === "24h") {
    sinceMs = safeNow - 24 * 60 * 60 * 1000;
  } else if (key === "today") {
    const d = new Date(safeNow);
    d.setHours(0, 0, 0, 0);
    sinceMs = d.getTime();
  } else {
    sinceMs = safeNow - maxWindowMs;
  }
  sinceMs = Math.max(sinceMs, safeNow - maxWindowMs);
  return {
    key,
    sinceMs,
    sinceIso: new Date(sinceMs).toISOString(),
    untilMs: safeNow,
    untilIso: new Date(safeNow).toISOString(),
    maxDays: GLOBAL_MAX_RANGE_DAYS
  };
}

/**
 * Aggregate cross-session NOOA Context execution telemetry and measured/estimated ROI.
 */
export function buildGlobalOverview({ store, conversations, limit = 100, nowMs = Date.now(), range } = {}) {
  const hasExplicitConversations = Array.isArray(conversations);
  const rangeSpec =
    range !== undefined && range !== null
      ? resolveGlobalRange(range, nowMs)
      : !hasExplicitConversations
        ? resolveGlobalRange("7d", nowMs)
        : null;
  const rawConvList = hasExplicitConversations
    ? conversations
    : listLocalConversations({ limit, sinceMs: rangeSpec?.sinceMs ?? null });
  const convList = rangeSpec
    ? rawConvList.filter((conv) => {
        const ts = Number.isFinite(Number(conv?.mtimeMs))
          ? Number(conv.mtimeMs)
          : Date.parse(conv?.updatedAt || "");
        return Number.isFinite(ts) && ts >= rangeSpec.sinceMs;
      })
    : rawConvList;
  const ttlIndex = buildModelTtlIndex({
    conversations: convList,
    cachePath: store?.dbPath ? getTtlCachePath(store.dbPath) : null,
    scanLocal: !hasExplicitConversations,
    nowMs
  });
  const dbSummary = store
    ? store.getGlobalSummary({ sinceIso: rangeSpec?.sinceIso ?? null })
    : {
        watermarks: [],
        tier1Sessions: 0,
        tier2Sessions: 0,
        totalWatermarkSessions: 0,
        signalStates: [],
        totalSignalsSent: 0,
        totalSignalsAcked: 0,
        complianceRatePct: null,
        unackedSessions: 0,
        archives: [],
        totalArchives: 0,
        totalRawPointers: 0,
        checkpoints: [],
        totalCheckpoints: 0,
        totalRelays: 0
      };

  const wmMap = new Map(dbSummary.watermarks.map((w) => [w.conversationId, w]));
  const sigMap = new Map((dbSummary.signalStates || []).map((s) => [s.conversationId, s]));
  const archCountMap = new Map();
  for (const a of dbSummary.archives) {
    archCountMap.set(a.conversationId, (archCountMap.get(a.conversationId) || 0) + 1);
  }
  const cpCountMap = new Map();
  for (const c of dbSummary.checkpoints) {
    cpCountMap.set(c.conversationId, (cpCountMap.get(c.conversationId) || 0) + 1);
  }

  let governedSessionsCount = 0;
  let baselineSessionsCount = 0;

  let totalWatermarkInjections = 0;
  let tier1Injections = 0;
  let tier2Injections = 0;
  let hookOverheadTokens = 0;
  let hookTriggeredCacheBreaks = 0;
  let postWatermarkOffloads = 0;
  const toolCalls = { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0, total: 0 };
  const toolTokens = {
    callTokens: 0,
    resultTokens: 0,
    total: 0,
    byTool: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0 }
  };

  let govCacheRead = 0;
  let govUncached = 0;
  let govWarmCacheRead = 0;
  let govWarmUncached = 0;
  let govTurns = 0;
  let govBreaks = 0;
  let govCompactionDrops = 0;
  let govCompactionFreed = 0;
  const govCompactionUsage = { count: 0, reportedCount: 0, uncachedInputTokens: 0, cacheReadTokens: 0, outputTokens: 0, hitPct: 0 };

  let baseWarmCacheRead = 0;
  let baseWarmUncached = 0;
  let baseTurns = 0;
  let baseBreaks = 0;

  const globalCfg = loadNooaConfig({});
  const governedSessions = [];
  const sessionFeedbacks = [];
  const modelStatsMap = new Map();

  for (const conv of convList) {
    const convCfg = loadNooaConfig({ conversationId: conv.conversationId });
    const scan =
      convCfg.ttlMode === "manual"
        ? scanSessionForGlobal(conv.transcriptPath, {
            ttlMs: (Number(convCfg.ttlSeconds) || 300) * 1000,
            minActiveTokens: convCfg.minActiveTokens
          })
        : scanSessionForGlobal(conv.transcriptPath, {
            resolveTtlMs: (model) => ttlIndex.resolveForModel(model).ttlSeconds * 1000,
            minActiveTokens: convCfg.minActiveTokens
          });
    if (scan.found) sessionFeedbacks.push(scan.compactionFeedback);
    const wm = wmMap.get(conv.conversationId) || null;
    const sig = sigMap.get(conv.conversationId) || null;
    const archCount = archCountMap.get(conv.conversationId) || 0;
    const cpCount = cpCountMap.get(conv.conversationId) || 0;

    const isGoverned = Boolean(
      wm ||
        sig ||
        archCount > 0 ||
        cpCount > 0 ||
        scan.watermarkInjections.total > 0 ||
        scan.nooaToolCalls.total > 0
    );

    for (const modelScan of scan.perModelStats) {
      const mKey = modelScan.model || "unknown";
      const bucket = modelStatsMap.get(mKey) || {
        model: mKey,
        sessions: 0,
        governedSessions: 0,
        plannerTurns: 0,
        peakSum: 0,
        warmCacheRead: 0,
        warmUncached: 0,
        totalCacheRead: 0,
        totalUncached: 0,
        cacheBreaks: 0,
        signalsSent: 0,
        signalsAcked: 0
      };
      bucket.sessions += 1;
      if (isGoverned) bucket.governedSessions += 1;
      bucket.plannerTurns += modelScan.plannerTurns;
      bucket.peakSum += modelScan.peakActiveTokens;
      bucket.warmCacheRead += modelScan.warmCacheRead;
      bucket.warmUncached += modelScan.warmUncached;
      bucket.totalCacheRead += modelScan.totalCacheRead;
      bucket.totalUncached += modelScan.totalUncachedInput;
      bucket.cacheBreaks += modelScan.cacheBreaks;
      if (sig && modelScan.model === scan.primaryModel) {
        bucket.signalsSent += Number(sig.totalSignalsSent || 0);
        bucket.signalsAcked += Number(sig.totalSignalsAcked || 0);
      }
      modelStatsMap.set(mKey, bucket);
    }

    if (isGoverned) {
      governedSessionsCount += 1;
      totalWatermarkInjections += scan.watermarkInjections.total;
      tier1Injections += scan.watermarkInjections.tier1;
      tier2Injections += scan.watermarkInjections.tier2;
      hookOverheadTokens += scan.watermarkInjections.estTokens;
      hookTriggeredCacheBreaks += scan.hookTriggeredCacheBreaks;
      postWatermarkOffloads += scan.postWatermarkOffloads;

      toolCalls.nooa_status += scan.nooaToolCalls.nooa_status;
      toolCalls.nooa_archive += scan.nooaToolCalls.nooa_archive;
      toolCalls.nooa_retrieve += scan.nooaToolCalls.nooa_retrieve;
      toolCalls.nooa_checkpoint += scan.nooaToolCalls.nooa_checkpoint;
      toolCalls.total += scan.nooaToolCalls.total;

      toolTokens.callTokens += scan.nooaToolTokens.callTokens;
      toolTokens.resultTokens += scan.nooaToolTokens.resultTokens;
      toolTokens.total += scan.nooaToolTokens.total;
      toolTokens.byTool.nooa_status += scan.nooaToolTokens.byTool.nooa_status;
      toolTokens.byTool.nooa_archive += scan.nooaToolTokens.byTool.nooa_archive;
      toolTokens.byTool.nooa_retrieve += scan.nooaToolTokens.byTool.nooa_retrieve;
      toolTokens.byTool.nooa_checkpoint += scan.nooaToolTokens.byTool.nooa_checkpoint;

      govCacheRead += scan.totalCacheRead;
      govUncached += scan.totalUncachedInput;
      govWarmCacheRead += scan.warmCacheRead;
      govWarmUncached += scan.warmUncached;
      govTurns += scan.plannerTurns;
      govBreaks += scan.cacheBreaks;
      govCompactionDrops += scan.compactionDrops;
      govCompactionFreed += scan.compactionTokensFreed;
      govCompactionUsage.count += scan.compactionUsage.count;
      govCompactionUsage.reportedCount += scan.compactionUsage.reportedCount;
      govCompactionUsage.uncachedInputTokens += scan.compactionUsage.uncachedInputTokens;
      govCompactionUsage.cacheReadTokens += scan.compactionUsage.cacheReadTokens;
      govCompactionUsage.outputTokens += scan.compactionUsage.outputTokens;

      const derivedTier =
        wm?.lastTier ??
        (scan.watermarkInjections.tier2 > 0 ? 2 : scan.watermarkInjections.tier1 > 0 ? 1 : 0);

      governedSessions.push({
        conversationId: conv.conversationId,
        product: conv.product,
        title: conv.title || conv.conversationId.slice(0, 12),
        updatedAt: conv.updatedAt,
        primaryModel: scan.primaryModel,
        sessionMode: scan.sessionMode,
        manualSwitchCount: scan.manualSwitchCount,
        modelsUsed: scan.modelsUsed,
        tier: derivedTier,
        plannerTurns: scan.plannerTurns,
        peakActiveTokens: scan.peakActiveTokens,
        latestActiveTokens: scan.latestActiveTokens,
        totalMissTokens: scan.totalUncachedInput,
        warmHitPct: scan.warmHitPct,
        cacheBreaks: scan.cacheBreaks,
        postWatermarkOffloads: scan.postWatermarkOffloads,
        nooaToolTotal: scan.nooaToolCalls.total,
        nooaExecCount: scan.watermarkInjections.total + scan.nooaToolCalls.total,
        nooaSelfTokens: scan.watermarkInjections.estTokens + scan.nooaToolTokens.total,
        archiveCount: archCount,
        checkpointCount: cpCount,
        compactionUncachedTokens: scan.compactionUsage.uncachedInputTokens,
        compactionCacheReadTokens: scan.compactionUsage.cacheReadTokens,
        compactionOutputTokens: scan.compactionUsage.outputTokens
      });
    } else if (scan.plannerTurns > 0) {
      baselineSessionsCount += 1;
      baseWarmCacheRead += scan.warmCacheRead;
      baseWarmUncached += scan.warmUncached;
      baseTurns += scan.plannerTurns;
      baseBreaks += scan.cacheBreaks;
    }
  }

  const governedTotalPromptTokens = govCacheRead + govUncached;
  const govWarmTotal = govWarmCacheRead + govWarmUncached;
  const baseWarmTotal = baseWarmCacheRead + baseWarmUncached;

  const governedWarmHitPct = govWarmTotal > 0 ? round1((govWarmCacheRead / govWarmTotal) * 100) : 0;
  const baselineWarmHitPct = baseWarmTotal > 0 ? round1((baseWarmCacheRead / baseWarmTotal) * 100) : null;
  const warmHitDeltaPct =
    baselineWarmHitPct !== null ? round1(governedWarmHitPct - baselineWarmHitPct) : null;

  const governedBreaksPer100Turns = govTurns > 0 ? round2((govBreaks / govTurns) * 100) : 0;
  const baselineBreaksPer100Turns = baseTurns > 0 ? round2((baseBreaks / baseTurns) * 100) : null;

  const chartSessions = [...governedSessions].slice(0, 15).reverse();

  const totalSelfExecutions = totalWatermarkInjections + toolCalls.total;
  const totalSelfTokens = hookOverheadTokens + toolTokens.total;
  const totalSelfPct =
    governedTotalPromptTokens > 0 ? round2((totalSelfTokens / governedTotalPromptTokens) * 100) : 0;

  const modelBreakdown = Array.from(modelStatsMap.values())
    .map((b) => {
      const wTotal = b.warmCacheRead + b.warmUncached;
      const ttlEst = ttlIndex.resolveForModel(b.model);
      return {
        model: b.model,
        sessions: b.sessions,
        governedSessions: b.governedSessions,
        warmHitPct: wTotal > 0 ? round1((b.warmCacheRead / wTotal) * 100) : 0,
        avgPeakTokens: b.sessions > 0 ? Math.round(b.peakSum / b.sessions) : 0,
        signalsSent: b.signalsSent,
        signalsAcked: b.signalsAcked,
        complianceRatePct: b.signalsSent > 0 ? round1((b.signalsAcked / b.signalsSent) * 100) : null,
        totalMissTokens: b.totalUncached,
        equivalentUncachedTokensSaved: Math.round(b.totalCacheRead * 0.9),
        breaksPer100Turns: b.plannerTurns > 0 ? round2((b.cacheBreaks / b.plannerTurns) * 100) : 0,
        estimatedTtlSeconds: ttlEst.ttlSeconds,
        ttlMeta: ttlEst
      };
    })
    .sort((a, b) => b.sessions - a.sessions || b.equivalentUncachedTokensSaved - a.equivalentUncachedTokensSaved);

  const govCompTotalIn = govCompactionUsage.uncachedInputTokens + govCompactionUsage.cacheReadTokens;
  govCompactionUsage.hitPct = govCompTotalIn > 0 ? round1((govCompactionUsage.cacheReadTokens / govCompTotalIn) * 100) : 0;
  const autoCompactFeedback = evaluateAutoCompactFeedback({
    sessionFeedbacks,
    currentProfile: globalCfg.autoCompactProfile || "balanced"
  });

  return {
    range: rangeSpec
      ? {
          key: rangeSpec.key,
          sinceIso: rangeSpec.sinceIso,
          untilIso: rangeSpec.untilIso,
          maxDays: rangeSpec.maxDays
        }
      : null,
    execution: {
      scannedSessions: convList.length,
      governedSessions: governedSessionsCount,
      baselineSessions: baselineSessionsCount,
      tier1TriggeredSessions: dbSummary.tier1Sessions,
      tier2TriggeredSessions: dbSummary.tier2Sessions,
      totalWatermarkInjections,
      tier1Injections,
      tier2Injections,
      toolCalls,
      toolTokens,
      selfConsumption: {
        totalExecutions: totalSelfExecutions,
        totalTokens: totalSelfTokens,
        totalPct: totalSelfPct,
        hookInjections: totalWatermarkInjections,
        hookTokens: hookOverheadTokens,
        toolCallCount: toolCalls.total,
        toolTokens: toolTokens.total,
        toolCallTokens: toolTokens.callTokens,
        toolResultTokens: toolTokens.resultTokens,
        byTool: {
          nooa_status: { count: toolCalls.nooa_status, tokens: toolTokens.byTool.nooa_status },
          nooa_archive: { count: toolCalls.nooa_archive, tokens: toolTokens.byTool.nooa_archive },
          nooa_retrieve: { count: toolCalls.nooa_retrieve, tokens: toolTokens.byTool.nooa_retrieve },
          nooa_checkpoint: { count: toolCalls.nooa_checkpoint, tokens: toolTokens.byTool.nooa_checkpoint }
        }
      },
      dbCounts: {
        archives: dbSummary.totalArchives,
        rawPointers: dbSummary.totalRawPointers,
        checkpoints: dbSummary.totalCheckpoints,
        relays: dbSummary.totalRelays
      },
      postWatermarkOffloads,
      hookOverheadTokens,
      hookOverheadPct:
        governedTotalPromptTokens > 0 ? round2((hookOverheadTokens / governedTotalPromptTokens) * 100) : 0,
      hookTriggeredCacheBreaks,
      compliance: {
        totalSignalsSent: dbSummary.totalSignalsSent || 0,
        totalSignalsAcked: dbSummary.totalSignalsAcked || 0,
        complianceRatePct: dbSummary.complianceRatePct ?? null,
        unackedSessions: dbSummary.unackedSessions || 0
      }
    },
    roi: {
      governedCacheReadTokens: govCacheRead,
      governedTotalPromptTokens,
      governedWarmHitPct,
      baselineWarmHitPct,
      warmHitDeltaPct,
      governedBreaksPer100Turns,
      baselineBreaksPer100Turns,
      equivalentUncachedTokensSaved: Math.round(govCacheRead * 0.9),
      compactionDrops: govCompactionDrops,
      compactionTokensFreed: govCompactionFreed,
      compactionUsage: govCompactionUsage,
      autoCompactFeedback,
      postWatermarkOffloads,
      avoidedMidEditReprefillEst: totalWatermarkInjections * 40000
    },
    sessions: governedSessions,
    modelBreakdown,
    chartSessions,
    archives: dbSummary.archives.slice(0, 30),
    checkpoints: dbSummary.checkpoints.slice(0, 20)
  };
}
