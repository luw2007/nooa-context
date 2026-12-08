/*
 * Session telemetry, physical regime classification, per-request breakdown,
 * recovery pack generation, and paginated step inspection.
 */
import { DEFAULT_CONFIG } from "./config.mjs";
import { estimateLocalPrefixBreakdown } from "./prefix-audit.mjs";
import { applyTranscriptTtl } from "./transcript-events.mjs";
import {
  CONTEXT_CATEGORIES,
  parseTranscriptSteps,
  readRangesOverlap,
  round1
} from "./transcript-parser.mjs";
import {
  buildModelTtlIndex,
  formatTtlShort,
  getTtlCachePath
} from "./ttl-estimator.mjs";

export { buildRecoveryPackMarkdown } from "./recovery-pack.mjs";
export { buildCategoryItemsPage, getStepFullContent } from "./step-inspector.mjs";
export { CONTEXT_CATEGORIES };

/**
 * Compute exact Break-Even K* and adaptive-dual exit recommendation.
 * Adaptive dual rule:
 * - Warm cache (<TTL & >=60% hit): protect 0.1x prefix; if compacting within same task, compute K* turns to recoup transition cost.
 * - Cold window (>=TTL or <60% hit): next turn pays 1.0x anyway -> relay to fresh window yields K* = 1 immediate net savings.
 */
export function computeBreakEvenMetrics({
  activeTokens = 0,
  lastTurnHitPct = 0,
  lastTurnPrefixRetentionPct = null,
  idleSecondsNow = 0,
  ttlSeconds = DEFAULT_CONFIG.ttlSeconds,
  burnRatePerTurn = 0,
  reclaimableTokens = 0
} = {}) {
  const active = Math.max(0, Number(activeTokens) || 0);
  const hitRatio = Math.max(0, Math.min(1, (Number(lastTurnHitPct) || 0) / 100));
  const idle = Math.max(0, Number(idleSecondsNow) || 0);
  const ttl = Math.max(30, Number(ttlSeconds) || 300);
  const deltaTurn = Math.max(2000, Math.min(12000, Number(burnRatePerTurn) || 4500));
  const isColdNow = active > 0 && (idle >= ttl || (hitRatio < 0.6 && (lastTurnPrefixRetentionPct === null || lastTurnPrefixRetentionPct < 60)));

  const stayCostTokens = Math.round(
    isColdNow ? active + deltaTurn : 0.1 * active * hitRatio + 1.0 * active * (1 - hitRatio) + deltaTurn
  );

  const compactTarget = Math.max(4000, Math.min(24000, Math.round(active * 0.16)));
  const compactPerTurn = 0.1 * compactTarget + deltaTurn;
  const transitionCostTokens = Math.round(
    isColdNow ? compactTarget : 0.1 * active + compactTarget * 1.1 + 4000
  );
  const steadyWarmStayPerTurn = 0.1 * active + deltaTurn;
  const steadySavePerTurn = Math.max(500, Math.round(steadyWarmStayPerTurn - compactPerTurn));
  const kStar = active === 0 ? 0 : isColdNow ? 1 : Math.max(1, Math.ceil(transitionCostTokens / steadySavePerTurn));
  const coldSaveFirstTurnTokens = isColdNow ? Math.max(0, Math.round(stayCostTokens - compactTarget)) : 0;

  let exitRecommendation = "hold";
  if (isColdNow && (reclaimableTokens >= 15000 || active >= 40000)) {
    exitRecommendation = "relay";
  } else if (!isColdNow && reclaimableTokens >= 12000) {
    exitRecommendation = "compact_anchor";
  }

  return {
    isColdNow,
    idleSecondsNow: Math.round(idle),
    ttlSeconds: ttl,
    stayCostTokens,
    transitionCostTokens,
    compactTargetTokens: compactTarget,
    steadySavePerTurn,
    kStar,
    coldSaveFirstTurnTokens,
    exitRecommendation
  };
}

/**
 * Classify live physical regime from orthogonal observables (no hardcoded 90K/145K cliffs).
 */
export function computeSessionRegime({
  activeTokens = 0,
  staticPrefixTokens = 0,
  lastTurnHitPct = 0,
  lastTurnPrefixRetentionPct = null,
  idleSecondsNow = 0,
  recent5ToolVelocity = 0,
  reclaimableTokens = 0,
  duplicateReadReclaim = 0,
  duplicateReadCount = 0,
  signalState = null,
  config = DEFAULT_CONFIG
} = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) };
  const active = Math.max(0, Number(activeTokens) || 0);
  const variableTokens = Math.max(0, active - Math.max(0, Number(staticPrefixTokens) || 0));
  const anchorVar = Math.max(0, Number(signalState?.lastAnchorVarTokens) || 0);
  const deltaVarTokens = Math.max(0, variableTokens - anchorVar);
  const isColdNow = active > 0 && (idleSecondsNow >= cfg.ttlSeconds || (lastTurnHitPct < 60 && (lastTurnPrefixRetentionPct === null || lastTurnPrefixRetentionPct < 60)));
  const envelopeEnabled = cfg.envelopeTokens > 0;
  const envelopeExceeded = envelopeEnabled && active >= cfg.envelopeTokens;
  const consecutiveUnacked = Number(signalState?.consecutiveUnacked) || 0;
  const unackedOverEnvelope = envelopeExceeded && consecutiveUnacked >= cfg.unackedEscalationTurns;

  const activeFloorMet = cfg.minActiveTokens <= 0 || active >= cfg.minActiveTokens;
  const isStorm =
    activeFloorMet &&
    (deltaVarTokens >= cfg.deltaVarTokens ||
      (cfg.dupReclaimTokens > 0 && duplicateReadCount > 0 && duplicateReadReclaim >= cfg.dupReclaimTokens) ||
      (cfg.toolVelocityTokens > 0 && recent5ToolVelocity >= cfg.toolVelocityTokens));

  const isColdOpportunity =
    activeFloorMet && idleSecondsNow >= cfg.ttlSeconds && reclaimableTokens >= cfg.minColdReclaimTokens;

  let key = "cruise";
  let labelZh = "热缓存巡航";
  let labelEn = "Warm Cruise";
  let severity = "healthy";
  let reason = "热缓存 0.1x 保护生效，增量平稳，保持只追加静默";
  let reasonEn = "Warm 0.1x prefix cache intact with steady growth; staying append-only and silent";

  if (unackedOverEnvelope) {
    key = "envelope_notice";
    labelZh = "超提醒线未履约";
    labelEn = "Over Notice (Unacknowledged)";
    severity = "critical";
    reason = `已超配置提醒线 ${Math.round(cfg.envelopeTokens / 1000)}K 且连续 ${consecutiveUnacked} 轮未响应，已备好零推理交接包（不做硬阻塞）`;
    reasonEn = `Exceeded ${Math.round(cfg.envelopeTokens / 1000)}K soft notice with ${consecutiveUnacked} unacknowledged turns; offline recovery pack ready (non-blocking)`;
  } else if (isColdOpportunity) {
    key = "cold";
    labelZh = "零成本冷窗";
    labelEn = "Zero-Cost Cold Window";
    severity = "opportunity";
    reason = `空闲 ${Math.round(idleSecondsNow / 60)} 分钟已超过 ${formatTtlShort(cfg.ttlSeconds)} 缓存有效期，发新消息前可零缓存损耗一键接力`;
    reasonEn = `Idled ${Math.round(idleSecondsNow / 60)}m past ${formatTtlShort(cfg.ttlSeconds)} cache TTL; relay now with zero prefix-cache loss`;
  } else if (envelopeExceeded) {
    key = "envelope_notice";
    labelZh = "已达配置提醒线";
    labelEn = "Soft Notice Reached";
    severity = "attention";
    reason = `已达软提醒线 ${Math.round(cfg.envelopeTokens / 1000)}K（非阻塞），建议当前阶段闭合后保存检查点`;
    reasonEn = `Reached ${Math.round(cfg.envelopeTokens / 1000)}K soft notice line (non-blocking); checkpoint recommended once current step closes`;
  } else if (isStorm) {
    key = "storm";
    labelZh = "探索期快速增长";
    labelEn = "Fast Exploration Growth";
    severity = "attention";
    const causesZh = [];
    const causesEn = [];
    if (deltaVarTokens >= cfg.deltaVarTokens) {
      causesZh.push(`可变增量 +${(deltaVarTokens / 1000).toFixed(1)}K`);
      causesEn.push(`ΔN_var +${(deltaVarTokens / 1000).toFixed(1)}K`);
    }
    if (cfg.dupReclaimTokens > 0 && duplicateReadCount > 0 && duplicateReadReclaim >= cfg.dupReclaimTokens) {
      causesZh.push(`${duplicateReadCount} 项重复文件读取`);
      causesEn.push(`${duplicateReadCount} duplicate reads`);
    }
    if (cfg.toolVelocityTokens > 0 && recent5ToolVelocity >= cfg.toolVelocityTokens) {
      causesZh.push(`近 5 轮工具增速 +${(recent5ToolVelocity / 1000).toFixed(1)}K/轮`);
      causesEn.push(`5-turn tool velocity +${(recent5ToolVelocity / 1000).toFixed(1)}K/turn`);
    }
    reason = `${causesZh.join(" · ")}；保护主前缀，优先增量归档与子代理分流`;
    reasonEn = `${causesEn.join(" · ")}; preserve warm prefix via nooa_archive and subagent offloading`;
  }

  return {
    key,
    labelZh,
    labelEn,
    severity,
    reason,
    reasonEn,
    variableTokens,
    deltaVarTokens,
    envelopeEnabled,
    envelopeTokens: cfg.envelopeTokens,
    envelopeExceeded,
    unackedOverEnvelope,
    consecutiveUnacked,
    isColdNow,
    isColdOpportunity,
    isStorm
  };
}

/**
 * Build session-level turn diagnostics and time-series data for chart rendering.
 */
export function buildSessionTelemetry(transcriptPath, options = {}) {
  const cfg = {
    ...DEFAULT_CONFIG,
    ...(options.config || {}),
    ...(options.envelopeTokens !== undefined ? { envelopeTokens: Number(options.envelopeTokens) } : {}),
    ...(options.deltaVarTokens !== undefined ? { deltaVarTokens: Number(options.deltaVarTokens) } : {}),
    ...(options.ttlMode !== undefined ? { ttlMode: options.ttlMode } : {}),
    ...(options.ttlSeconds !== undefined ? { ttlSeconds: Number(options.ttlSeconds) } : {}),
    ...(options.modelWindowTokens !== undefined ? { modelWindowTokens: Number(options.modelWindowTokens) } : {})
  };
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const signalState = options.signalState || null;

  const explicitTtl =
    options.ttlSeconds !== undefined
      ? Number(options.ttlSeconds)
      : options.config?.ttlMode === "manual"
        ? Number(options.config.ttlSeconds ?? cfg.ttlSeconds)
        : options.config?.ttlMode === undefined && options.config?.ttlSeconds !== undefined
          ? Number(options.config.ttlSeconds)
          : null;
  const isManualTtl = Number.isFinite(explicitTtl) && explicitTtl > 0;

  const parsed = parseTranscriptSteps(transcriptPath);
  if (!parsed.found) {
    const fallbackTtlSec = isManualTtl ? explicitTtl : cfg.ttlSeconds;
    const emptyTtlInfo = {
      mode: isManualTtl ? "manual" : "auto",
      source: isManualTtl ? "manual" : "fallback",
      ttlSeconds: fallbackTtlSec,
      model: null,
      matchedKey: null,
      estimated: false,
      confidence: isManualTtl ? "manual" : "none",
      sampleCount: 0,
      warmCount: 0,
      coldCount: 0,
      lowBoundSec: null,
      highBoundSec: null,
      censored: null
    };
    const emptyBreakEven = computeBreakEvenMetrics({ ttlSeconds: fallbackTtlSec });
    const emptyRegime = computeSessionRegime({ signalState, config: { ...cfg, ttlSeconds: fallbackTtlSec } });
    return {
      found: false,
      transcriptPath: transcriptPath || null,
      turns: [],
      summary: {
        hasTrailingCheckpoint: false,
        activeContextTokens: 0,
        variableTokens: 0,
        idleSecondsNow: 0,
        isColdNow: false,
        recent5ToolVelocity: 0,
        lastTurnCacheHitPct: 0,
        lastTurnStartKind: "cold",
        sessionCacheHitPct: 0,
        warmCacheHitPct: 0,
        totalTurns: 0,
        coldCount: 0,
        partialCount: 0,
        warmCount: 0,
        cacheBreakCount: 0,
        staticPrefixTokens: 0,
        compactionCheckpoints: [],
        breakBreakdown: { modelSwitch: 0, ttlExpired: 0, prefixInvalidated: 0 },
        ttl: emptyTtlInfo,
        runway: {
          burnRatePerTurn: 0,
          turnsToEnvelope: 0,
          lastTurnSavedTokens: 0,
          equivalentSavedSessionTokens: 0
        },
        breakEven: emptyBreakEven,
        regime: emptyRegime
      },
      thresholds: {
        modelWindowTokens: cfg.modelWindowTokens,
        minActiveTokens: cfg.minActiveTokens,
        envelopeTokens: cfg.envelopeTokens,
        deltaVarTokens: cfg.deltaVarTokens,
        toolVelocityTokens: cfg.toolVelocityTokens,
        dupReclaimTokens: cfg.dupReclaimTokens,
        minColdReclaimTokens: cfg.minColdReclaimTokens,
        cacheHitWatermarkPct: cfg.cacheHitWatermarkPct,
        ttlSeconds: fallbackTtlSec,
        configuredTtlSeconds: cfg.ttlSeconds,
        ttlMode: emptyTtlInfo.mode,
        ttlSource: emptyTtlInfo.source,
        ttlMeta: emptyTtlInfo,
        cooldownTurns: cfg.cooldownTurns,
        preset: cfg.preset || "balanced",
        ttftCliff: 150000
      }
    };
  }

  let ttlIndex = options.ttlIndex || null;
  if (!isManualTtl && !ttlIndex) {
    ttlIndex = buildModelTtlIndex({
      conversations: options.ttlHistoryConversations ?? null,
      geminiDir: options.geminiDir ?? null,
      extraTranscriptPath: parsed.fullPath,
      extraTurns: parsed.turns,
      cachePath: options.ttlCachePath !== undefined ? options.ttlCachePath : getTtlCachePath(options.dbPath),
      fallbackTtlSeconds: cfg.ttlSeconds,
      nowMs,
      scanLocal: options.scanLocalHistory !== false
    });
  }

  const ttlInfoCache = new Map();
  const resolveTtlInfo = (model) => {
    const key = typeof model === "string" && model.trim() ? model.trim() : "";
    if (ttlInfoCache.has(key)) return ttlInfoCache.get(key);
    const info = isManualTtl
      ? {
          mode: "manual",
          source: "manual",
          ttlSeconds: explicitTtl,
          model: key || null,
          matchedKey: null,
          estimated: false,
          confidence: "manual",
          sampleCount: 0,
          warmCount: 0,
          coldCount: 0,
          lowBoundSec: null,
          highBoundSec: null,
          censored: null
        }
      : {
          mode: "auto",
          ...ttlIndex.resolveForModel(key || null)
        };
    ttlInfoCache.set(key, info);
    return info;
  };

  const turns = applyTranscriptTtl(parsed.turns, {
    resolveTtlMs: (model) => resolveTtlInfo(model).ttlSeconds * 1000
  });

  let totalUncached = 0;
  let totalCacheRead = 0;
  let warmUncached = 0;
  let warmCacheRead = 0;
  let coldCount = 0;
  let partialCount = 0;
  let warmCount = 0;
  let cacheBreakCount = 0;
  const breakBreakdown = { modelSwitch: 0, ttlExpired: 0, prefixInvalidated: 0 };
  const compactionCheckpoints = [];
  let lastWindowTurnIdx = 0;

  for (const t of turns) {
    totalUncached += t.uncachedTokens;
    totalCacheRead += t.cacheReadTokens;
    if (!t.isTrackFirstTurn && !t.isCompactionDrop) {
      warmUncached += t.uncachedTokens;
      warmCacheRead += t.cacheReadTokens;
    }
    if (t.startKind === "cold") coldCount += 1;
    else if (t.startKind === "partial") partialCount += 1;
    else warmCount += 1;

    if (t.isCacheBreak) {
      cacheBreakCount += 1;
      if (t.breakReason === "model_switch") breakBreakdown.modelSwitch += 1;
      else if (t.breakReason === "ttl_expired") breakBreakdown.ttlExpired += 1;
      else breakBreakdown.prefixInvalidated += 1;
    }
    if (t.isCompactionDrop) {
      lastWindowTurnIdx = t.turnIndex;
      compactionCheckpoints.push({
        turnIndex: t.turnIndex,
        stepIndex: t.stepIndex,
        afterTokens: t.activeTokens,
        savedTokens: t.compactionSavedTokens ?? 0,
        createdAt: t.createdAt
      });
    }
  }

  const lastTurn = turns[turns.length - 1] || null;
  const sessionTotal = totalUncached + totalCacheRead;
  const warmTotal = warmUncached + warmCacheRead;
  const recentDeltas = turns
    .filter((t) => t.turnIndex > Math.max(1, lastWindowTurnIdx) && !t.isCompactionDrop && !t.isTrackFirstTurn && t.trackDeltaTokens > 0)
    .slice(-5)
    .map((t) => t.trackDeltaTokens);
  const burnRatePerTurn = recentDeltas.length > 0
    ? Math.round(recentDeltas.reduce((a, b) => a + b, 0) / recentDeltas.length)
    : 0;

  // Compute recent 5-turn pure tool_outputs velocity within the active window
  const recentWindowTurns = turns
    .filter((t) => t.turnIndex > lastWindowTurnIdx)
    .slice(-5);
  let recent5ToolVelocity = 0;
  if (recentWindowTurns.length > 0) {
    const firstRecentPrevRowSeq = recentWindowTurns[0].prevTurnRowSeq;
    const lastRecentRowSeq = recentWindowTurns[recentWindowTurns.length - 1].rowSeq;
    const toolTokSum = parsed.steps
      .filter(
        (s) =>
          s.category === "tool_outputs" &&
          s.rowSeq > firstRecentPrevRowSeq &&
          s.rowSeq < lastRecentRowSeq
      )
      .reduce((acc, s) => acc + s.estTokens, 0);
    recent5ToolVelocity = Math.round(toolTokSum / recentWindowTurns.length);
  }

  const active = lastTurn ? lastTurn.activeTokens : 0;
  const variableTokens = Math.max(0, active - parsed.staticPrefixTokens);
  const trackGroups = new Map();
  for (const t of turns) {
    const key = parsed.sessionMode === 'orchestrator' ? t.role : (t.model || 'unknown');
    if (!trackGroups.has(key)) trackGroups.set(key, []);
    trackGroups.get(key).push(t);
  }
  const tracks = [...trackGroups.entries()].map(([key, trackTurns]) => {
    const last = trackTurns.at(-1);
    const warm = trackTurns.filter((t) => !t.isTrackFirstTurn && !t.isCompactionDrop);
    const sum = (items, field) => items.reduce((n, t) => n + t[field], 0);
    const warmRead = sum(warm, 'cacheReadTokens'), warmMiss = sum(warm, 'uncachedTokens');
    const ts = Date.parse(last.createdAt);
    const idleSecondsNow = Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 1000) : 0;
    const trackTtl = resolveTtlInfo(last.model);
    return { role: parsed.sessionMode === 'orchestrator' ? key : 'single', model: last.model,
      modelsUsed: [...new Set(trackTurns.map((t) => t.model).filter(Boolean))], turnsCount: trackTurns.length,
      activeTokens: last.activeTokens, lastTurnIndex: last.turnIndex, lastHitPct: last.hitPct,
      lastPrefixRetentionPct: last.prefixRetentionPct, lastCreatedAt: last.createdAt, idleSecondsNow: Math.round(idleSecondsNow),
      ttlSeconds: trackTtl.ttlSeconds, ttl: trackTtl,
      isColdNow: computeBreakEvenMetrics({ activeTokens: last.activeTokens, lastTurnHitPct: last.hitPct,
        lastTurnPrefixRetentionPct: last.prefixRetentionPct, idleSecondsNow, ttlSeconds: trackTtl.ttlSeconds }).isColdNow,
      totalMissTokens: sum(trackTurns, 'uncachedTokens'), totalCacheReadTokens: sum(trackTurns, 'cacheReadTokens'),
      warmHitPct: warmRead + warmMiss > 0 ? round1(warmRead / (warmRead + warmMiss) * 100) : 0,
      cacheBreakCount: trackTurns.filter((t) => t.isCacheBreak).length,
      staticPrefixTokens: trackTurns[0].turnIndex === 1 ? Math.min(parsed.staticPrefixTokens, trackTurns[0].activeTokens) : null };
  });
  const plannerTrack = parsed.sessionMode === 'orchestrator' ? tracks.find((t) => t.role === 'planner') : null;
  const incomingTrack = plannerTrack && plannerTrack.lastTurnIndex >= lastWindowTurnIdx
    ? plannerTrack
    : parsed.sessionMode === 'orchestrator'
      ? tracks.find((t) => t.role === lastTurn?.role && t.model === lastTurn?.model) || tracks.find((t) => t.role === lastTurn?.role) || tracks.at(-1) || null
      : tracks.find((t) => t.model === (lastTurn?.model || null)) || tracks.at(-1) || null;
  const incomingTurn = incomingTrack ? turns[incomingTrack.lastTurnIndex - 1] : lastTurn;
  const incomingActive = incomingTrack?.activeTokens ?? active;
  const idleSecondsNow = incomingTrack?.idleSecondsNow ?? 0;
  const incomingTtl = resolveTtlInfo(incomingTrack?.model ?? incomingTurn?.model ?? lastTurn?.model);
  const effectiveTtlSeconds = incomingTtl.ttlSeconds;
  const effectiveCfg = { ...cfg, ttlSeconds: effectiveTtlSeconds };
  const latestBreakdown = incomingTurn ? buildRequestBreakdown(transcriptPath, incomingTurn.turnIndex, { config: effectiveCfg }) : null;
  const reclaimableTokens = latestBreakdown?.diagnostics?.reclaimableTokens || 0;
  const duplicateReads = latestBreakdown?.diagnostics?.duplicateReads || [];
  const dupReclaim = duplicateReads.reduce((acc, d) => acc + d.reclaimableTokens, 0);

  const turnsToEnvelope =
    cfg.envelopeTokens > 0 && active < cfg.envelopeTokens && burnRatePerTurn > 0
      ? Math.max(1, Math.ceil((cfg.envelopeTokens - active) / burnRatePerTurn))
      : 0;

  const breakEven = computeBreakEvenMetrics({
    activeTokens: incomingActive,
    lastTurnHitPct: incomingTurn?.hitPct ?? 0,
    lastTurnPrefixRetentionPct: incomingTurn?.prefixRetentionPct ?? null,
    idleSecondsNow,
    ttlSeconds: effectiveTtlSeconds,
    burnRatePerTurn,
    reclaimableTokens
  });

  const regime = computeSessionRegime({
    activeTokens: incomingActive,
    staticPrefixTokens: incomingTrack?.staticPrefixTokens ?? parsed.staticPrefixTokens,
    lastTurnHitPct: incomingTurn?.hitPct ?? 0,
    lastTurnPrefixRetentionPct: incomingTurn?.prefixRetentionPct ?? null,
    idleSecondsNow,
    recent5ToolVelocity,
    reclaimableTokens,
    duplicateReadReclaim: dupReclaim,
    duplicateReadCount: duplicateReads.length,
    signalState,
    config: effectiveCfg
  });

  return {
    found: true,
    transcriptPath: parsed.fullPath,
    turns,
    summary: {
      sessionMode: parsed.sessionMode,
      hasTrailingCheckpoint: Boolean(parsed.hasTrailingCheckpoint),
      manualSwitchCount: parsed.manualSwitchCount,
      orchestratorHandoffCount: parsed.orchestratorHandoffCount,
      normalHandoffCount: turns.filter((t) => t.transition === 'orchestrator_handoff' && !t.isCacheBreak).length,
      brokenHandoffCount: turns.filter((t) => t.transition === 'orchestrator_handoff' && t.isCacheBreak).length,
      tracks, incomingRole: incomingTrack?.role ?? null, incomingTrack,
      activeContextTokens: active,
      variableTokens,
      idleSecondsNow: Math.round(idleSecondsNow),
      isColdNow: breakEven.isColdNow,
      recent5ToolVelocity,
      lastTurnCacheHitPct: lastTurn ? lastTurn.hitPct : 0,
      lastTurnStartKind: lastTurn ? lastTurn.startKind : "cold",
      sessionCacheHitPct: sessionTotal > 0 ? round1((totalCacheRead / sessionTotal) * 100) : 0,
      warmCacheHitPct: warmTotal > 0 ? round1((warmCacheRead / warmTotal) * 100) : 0,
      totalMissTokens: totalUncached,
      totalCacheReadTokens: totalCacheRead,
      totalTurns: turns.length,
      coldCount,
      partialCount,
      warmCount,
      cacheBreakCount,
      staticPrefixTokens: parsed.staticPrefixTokens,
      prefixBreakdown:
        parsed.staticPrefixTokens > 0
          ? estimateLocalPrefixBreakdown({ totalPrefixTokens: parsed.staticPrefixTokens })
          : null,
      compactionCheckpoints,
      compactionUsage: parsed.compactionUsage || {
        count: 0,
        reportedCount: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        hitPct: 0
      },
      breakBreakdown,
      ttl: incomingTtl,
      runway: {
        burnRatePerTurn,
        turnsToEnvelope,
        lastTurnSavedTokens: lastTurn ? Math.round(lastTurn.cacheReadTokens * 0.9) : 0,
        equivalentSavedSessionTokens: Math.round(totalCacheRead * 0.9)
      },
      breakEven,
      regime
    },
    thresholds: {
      modelWindowTokens: cfg.modelWindowTokens,
      minActiveTokens: cfg.minActiveTokens,
      envelopeTokens: cfg.envelopeTokens,
      deltaVarTokens: cfg.deltaVarTokens,
      toolVelocityTokens: cfg.toolVelocityTokens,
      dupReclaimTokens: cfg.dupReclaimTokens,
      minColdReclaimTokens: cfg.minColdReclaimTokens,
      cacheHitWatermarkPct: cfg.cacheHitWatermarkPct,
      ttlSeconds: effectiveTtlSeconds,
      configuredTtlSeconds: cfg.ttlSeconds,
      ttlMode: incomingTtl.mode,
      ttlSource: incomingTtl.source,
      ttlMeta: incomingTtl,
      cooldownTurns: cfg.cooldownTurns,
      preset: cfg.preset || "balanced",
      ttftCliff: 150000
    }
  };
}

/**
 * Reconstruct the internal composition of a specific PLANNER_RESPONSE request.
 */
export function buildRequestBreakdown(transcriptPath, turnNumber, options = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(options.config || {}) };
  const maxTokens = Math.max(1, Number(cfg.modelWindowTokens) || DEFAULT_CONFIG.modelWindowTokens);
  const parsed = parseTranscriptSteps(transcriptPath, { ttlMs: cfg.ttlSeconds * 1000 });
  if (!parsed.found || parsed.turns.length === 0) {
    return {
      found: false,
      turn: null,
      window: {
        maxTokens,
        usedTokens: 0,
        remainingTokens: maxTokens,
        usedPct: 0,
        remainingPct: 100,
        isOverflow: false
      },
      segments: [],
      toolBreakdown: [],
      deltaItems: [],
      largestItems: [],
      diagnostics: {
        healthStatus: "healthy",
        reclaimableTokens: 0,
        issueCount: 0,
        duplicateReads: [],
        oversizedSteps: [],
        subagentOffloads: 0
      }
    };
  }

  const targetIdx =
    turnNumber && Number.isFinite(Number(turnNumber))
      ? Math.max(0, Math.min(parsed.turns.length - 1, Number(turnNumber) - 1))
      : parsed.turns.length - 1;
  const target = parsed.turns[targetIdx];

  const activeSteps = parsed.steps.filter(
    (s) => s.rowSeq >= target.windowStartRowSeq && s.rowSeq < target.rowSeq
  );

  const prefixTokens = Math.min(target.activeTokens, parsed.staticPrefixTokens);
  const variableBudget = Math.max(0, target.activeTokens - prefixTokens);
  const rawVariableSum = activeSteps.reduce((acc, s) => acc + s.estTokens, 0);
  const scale = rawVariableSum > 0 ? variableBudget / rawVariableSum : 0;

  const bucketTokens = {
    system_prefix: prefixTokens,
    tool_outputs: 0,
    thinking_model: 0,
    user_inputs: 0,
    hook_injections: 0
  };
  const bucketCounts = {
    system_prefix: prefixTokens > 0 ? 1 : 0,
    tool_outputs: 0,
    thinking_model: 0,
    user_inputs: 0,
    hook_injections: 0
  };

  const toolAgg = new Map();
  const readGroups = new Map();
  const attributedSteps = [];
  let subagentOffloads = 0;

  for (const s of activeSteps) {
    const scaledTokens = variableBudget === 0 || scale === 0 ? 0 : Math.round(s.estTokens * scale);
    bucketTokens[s.category] = (bucketTokens[s.category] || 0) + scaledTokens;
    bucketCounts[s.category] = (bucketCounts[s.category] || 0) + 1;
    if (s.subagentCalls) subagentOffloads += s.subagentCalls;

    if (s.category === "tool_outputs" && s.toolName) {
      const cur = toolAgg.get(s.toolName) || { toolName: s.toolName, tokens: 0, callCount: 0 };
      cur.tokens += scaledTokens;
      cur.callCount += 1;
      toolAgg.set(s.toolName, cur);

      if (s.targetPath) {
        const list = readGroups.get(s.targetPath) || [];
        list.push({ stepIndex: s.stepIndex, tokens: scaledTokens, readRange: s.readRange || null });
        readGroups.set(s.targetPath, list);
      }
    }

    attributedSteps.push({
      stepIndex: s.stepIndex,
      rowSeq: s.rowSeq,
      category: s.category,
      label: s.label,
      toolName: s.toolName,
      targetPath: s.targetPath || null,
      tokens: scaledTokens,
      sharePct: target.activeTokens > 0 ? round1((scaledTokens / target.activeTokens) * 100) : 0,
      rawBytes: s.rawBytes,
      preview: s.preview,
      hasMoreContent: (s.fullText || "").length > (s.preview || "").length,
      isDelta: s.rowSeq > (target.prevSameTrackRowSeq >= 0 ? target.prevSameTrackRowSeq : target.prevTurnRowSeq),
      isImmediateDelta: s.rowSeq > target.prevTurnRowSeq
    });
  }

  // Adjust rounding drift on the largest variable category so segment sum equals target.activeTokens
  const currentSum = Object.values(bucketTokens).reduce((a, b) => a + b, 0);
  const diff = target.activeTokens - currentSum;
  if (diff !== 0) {
    const largestVarKey = ["tool_outputs", "thinking_model", "user_inputs", "hook_injections"]
      .sort((a, b) => bucketTokens[b] - bucketTokens[a])[0];
    if (bucketTokens[largestVarKey] + diff >= 0) {
      bucketTokens[largestVarKey] += diff;
    }
  }

  const segments = CONTEXT_CATEGORIES.map((meta) => {
    const tokens = bucketTokens[meta.key] || 0;
    return {
      key: meta.key,
      labelZh: meta.labelZh,
      labelEn: meta.labelEn,
      color: meta.color,
      tokens,
      sharePct: target.activeTokens > 0 ? round1((tokens / target.activeTokens) * 100) : 0,
      windowSharePct: round1((tokens / maxTokens) * 100),
      itemCount: bucketCounts[meta.key] || 0
    };
  });

  const usedTokens = target.activeTokens;
  const remainingTokens = Math.max(0, maxTokens - usedTokens);
  const usedPct = round1((usedTokens / maxTokens) * 100);
  const remainingPct = round1((remainingTokens / maxTokens) * 100);
  const isOverflow = usedTokens > maxTokens;

  const toolBreakdown = Array.from(toolAgg.values())
    .sort((a, b) => b.tokens - a.tokens)
    .map((item) => ({
      ...item,
      shareOfRequestPct: target.activeTokens > 0 ? round1((item.tokens / target.activeTokens) * 100) : 0
    }));

  const deltaItems = attributedSteps.filter((s) => s.isDelta);
  const largestItems = [...attributedSteps].sort((a, b) => b.tokens - a.tokens).slice(0, 12);

  const dupStepSet = new Set();
  const duplicateReads = [];
  for (const [targetPath, list] of readGroups.entries()) {
    if (list.length < 2) continue;
    const overlapping = list.filter((entry, idx) =>
      list.some((other, j) => j !== idx && readRangesOverlap(entry.readRange, other.readRange))
    );
    if (overlapping.length < 2) continue;
    let totalTokens = 0;
    let heaviest = overlapping[0];
    const stepIndices = [];
    for (const entry of overlapping) {
      totalTokens += entry.tokens;
      stepIndices.push(entry.stepIndex);
      dupStepSet.add(entry.stepIndex);
      if (entry.tokens > heaviest.tokens) heaviest = entry;
    }
    const latestTokens = overlapping[overlapping.length - 1].tokens;
    const reclaimable = Math.max(0, totalTokens - latestTokens);
    const basename = targetPath.split(/[\\/]/).pop() || targetPath;
    duplicateReads.push({
      targetPath,
      basename,
      count: overlapping.length,
      totalTokens,
      latestTokens,
      reclaimableTokens: reclaimable,
      heaviestStepIndex: heaviest.stepIndex,
      stepIndices
    });
  }
  duplicateReads.sort((a, b) => b.reclaimableTokens - a.reclaimableTokens || b.totalTokens - a.totalTokens);

  const oversizedSteps = attributedSteps.filter((s) => s.tokens >= 2500).sort((a, b) => b.tokens - a.tokens).slice(0, 6);
  const dupReclaim = duplicateReads.reduce((acc, d) => acc + d.reclaimableTokens, 0);
  const oversizedReclaim = attributedSteps
    .filter((s) => s.category === "tool_outputs" && s.tokens > 4000 && !dupStepSet.has(s.stepIndex))
    .reduce((acc, s) => acc + Math.round(s.tokens * 0.7), 0);
  const reclaimableTokens = dupReclaim + oversizedReclaim;
  const topDuplicates = duplicateReads.slice(0, 8);
  const issueCount = topDuplicates.length + oversizedSteps.length;
  const envelopeHit = cfg.envelopeTokens > 0 && target.activeTokens >= cfg.envelopeTokens;
  const healthStatus = envelopeHit
    ? "critical"
    : reclaimableTokens >= 8000 || dupReclaim >= cfg.dupReclaimTokens
      ? "attention"
      : "healthy";

  return {
    found: true,
    turn: target,
    window: {
      maxTokens,
      usedTokens,
      remainingTokens,
      usedPct,
      remainingPct,
      isOverflow
    },
    deltaBaselineTurnIndex: target.prevSameTrackTurnIndex ?? (target.turnIndex > 1 ? target.turnIndex - 1 : null),
    totalTurns: parsed.turns.length,
    segments,
    toolBreakdown,
    deltaItems,
    largestItems,
    diagnostics: {
      healthStatus,
      reclaimableTokens,
      dupReclaimTokens: dupReclaim,
      issueCount,
      duplicateReads: topDuplicates,
      oversizedSteps,
      subagentOffloads
    }
  };
}
