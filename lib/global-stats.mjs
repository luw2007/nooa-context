import fs from "node:fs";
import { listLocalConversations } from "./transcript.mjs";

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
export function scanSessionForGlobal(transcriptPath) {
  const empty = {
    found: false,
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
    watermarkInjections: { tier1: 0, tier2: 0, total: 0, estTokens: 0 },
    hookTriggeredCacheBreaks: 0,
    nooaToolCalls: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0, total: 0 },
    nooaToolTokens: {
      callTokens: 0,
      resultTokens: 0,
      total: 0,
      byTool: { nooa_status: 0, nooa_archive: 0, nooa_retrieve: 0, nooa_checkpoint: 0 }
    },
    postWatermarkOffloads: 0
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
  let plannerTurns = 0;
  let peakActiveTokens = 0;
  let latestActiveTokens = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let warmUncached = 0;
  let warmCacheRead = 0;
  let prevActive = 0;
  let prevModel = null;
  let prevCreatedAt = null;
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

  for (const line of lines) {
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

      if (row.input_tokens !== undefined && row.input_tokens !== null && Number.isFinite(Number(row.input_tokens))) {
        const uncached = Number(row.input_tokens) || 0;
        const cacheRead = Number(row.cache_read_tokens ?? 0) || 0;
        const active = uncached + cacheRead;
        const model = typeof row.model === "string" && row.model ? row.model : null;
        const rowTs = row.created_at || row.createdAt || row.timestamp || null;

        plannerTurns += 1;
        totalUncachedInput += uncached;
        totalCacheRead += cacheRead;
        if (plannerTurns > 1) {
          warmUncached += uncached;
          warmCacheRead += cacheRead;
        }
        if (active > peakActiveTokens) peakActiveTokens = active;
        latestActiveTokens = active;

        const isBreak = prevActive >= 8000 && cacheRead < prevActive * 0.5;
        if (isBreak) {
          cacheBreaks += 1;
          if (pendingHookCheck) {
            const isModelSwitch = Boolean(prevModel && model && prevModel !== model);
            const idleMs = prevCreatedAt && rowTs ? Date.parse(rowTs) - Date.parse(prevCreatedAt) : 0;
            const isTtlExpired = Number.isFinite(idleMs) && idleMs >= 300000;
            if (!isModelSwitch && !isTtlExpired) {
              hookTriggeredCacheBreaks += 1;
            }
          }
        }
        pendingHookCheck = false;

        const delta = prevActive > 0 ? active - prevActive : active;
        if (prevActive >= 16000 && delta <= -8000 && active <= prevActive * 0.7) {
          compactionDrops += 1;
          compactionTokensFreed += Math.abs(delta);
        }

        prevActive = active;
        if (model) prevModel = model;
        if (rowTs) prevCreatedAt = rowTs;
      }
    }
  }

  const warmTotal = warmUncached + warmCacheRead;
  return {
    found: true,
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
    watermarkInjections,
    hookTriggeredCacheBreaks,
    nooaToolCalls,
    nooaToolTokens,
    postWatermarkOffloads
  };
}

/**
 * Aggregate cross-session NOOA Context execution telemetry and measured/estimated ROI.
 */
export function buildGlobalOverview({ store, conversations, limit = 40 } = {}) {
  const convList = Array.isArray(conversations) ? conversations : listLocalConversations({ limit });
  const dbSummary = store
    ? store.getGlobalSummary()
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

  let baseWarmCacheRead = 0;
  let baseWarmUncached = 0;
  let baseTurns = 0;
  let baseBreaks = 0;

  const governedSessions = [];

  for (const conv of convList) {
    const scan = scanSessionForGlobal(conv.transcriptPath);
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

      const derivedTier =
        wm?.lastTier ??
        (scan.watermarkInjections.tier2 > 0 ? 2 : scan.watermarkInjections.tier1 > 0 ? 1 : 0);

      governedSessions.push({
        conversationId: conv.conversationId,
        product: conv.product,
        title: conv.title || conv.conversationId.slice(0, 12),
        updatedAt: conv.updatedAt,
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
        checkpointCount: cpCount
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

  return {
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
      postWatermarkOffloads,
      avoidedMidEditReprefillEst: totalWatermarkInjections * 40000
    },
    sessions: governedSessions,
    chartSessions,
    archives: dbSummary.archives.slice(0, 30),
    checkpoints: dbSummary.checkpoints.slice(0, 20)
  };
}
