import { isCompactCommandText } from "./auto-compact.mjs";

const round1 = (n) => Math.round(n * 10) / 10;
const PREMATURE_GAP_SEC = 180;

/**
 * Extract post-compaction feedback signals from a single session's transcript lines & reduced events.
 */
export function extractSessionCompactionFeedback({ lines = [], reduced, minActiveTokens = 250000 } = {}) {
  const turns = Array.isArray(reduced?.turns) ? reduced.turns : [];
  const compactionEvents = Array.isArray(reduced?.compactionEvents) ? reduced.compactionEvents : [];

  // Map checkpoint rowSeq -> next non-compact human USER_INPUT timestamp
  const humanInputs = [];
  for (let rowSeq = 0; rowSeq < lines.length; rowSeq++) {
    const trimmed = lines[rowSeq]?.trim?.();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (row.type === "USER_INPUT" && !isCompactCommandText(row.content || "")) {
      const ms = Date.parse(row.created_at || row.createdAt || row.timestamp || "");
      if (Number.isFinite(ms)) {
        humanInputs.push({ rowSeq, ms });
      }
    }
  }

  // Pair each CHECKPOINT event with post-compact human gap & token reduction
  const compactions = [];
  let humanCursor = 0;
  for (const ev of compactionEvents) {
    const evMs = Date.parse(ev.createdAt || "");
    while (humanCursor < humanInputs.length && humanInputs[humanCursor].rowSeq <= ev.rowSeq) {
      humanCursor++;
    }
    const nextHuman = humanCursor < humanInputs.length ? humanInputs[humanCursor] : null;
    const postCompactGapSec =
      Number.isFinite(evMs) && nextHuman ? Math.max(0, Math.round((nextHuman.ms - evMs) / 1000)) : null;

    const dropTurn = turns.find(
      (t) => t.isCompactionDrop && t.compactionSource === "checkpoint" && t.windowStartRowSeq === ev.rowSeq
    );
    const saved = dropTurn?.compactionSavedTokens ?? null;
    const beforeTokens =
      saved !== null && dropTurn ? dropTurn.activeTokens + saved : null;
    const reductionPct =
      beforeTokens && beforeTokens > 0 ? round1((saved / beforeTokens) * 100) : null;

    compactions.push({
      rowSeq: ev.rowSeq,
      hasUsage: Boolean(ev.hasUsage),
      uncachedTokens: ev.uncachedTokens || 0,
      cacheReadTokens: ev.cacheReadTokens || 0,
      outputTokens: ev.outputTokens || 0,
      postCompactGapSec,
      isPremature: postCompactGapSec !== null && postCompactGapSec < PREMATURE_GAP_SEC,
      reductionPct
    });
  }

  // Count high-context TTL-expired cache breaks (missed opportunities for warm compaction)
  const floor = Math.max(0, Number(minActiveTokens) || 0);
  let missedColdBreaks = 0;
  const turnsByRow = new Map(turns.map((t) => [t.rowSeq, t]));
  for (const t of turns) {
    if (!t.isCacheBreak || t.breakReason !== "ttl_expired") continue;
    const prev = turnsByRow.get(t.prevSameTrackRowSeq >= 0 ? t.prevSameTrackRowSeq : t.prevTurnRowSeq);
    const refActive = Math.max(t.activeTokens || 0, prev?.activeTokens || 0);
    if (refActive >= floor) {
      missedColdBreaks++;
    }
  }

  return { compactions, missedColdBreaks };
}

/**
 * Aggregate per-session compaction feedback into an actionable closed-loop tuning scorecard.
 */
export function evaluateAutoCompactFeedback({
  sessionFeedbacks = [],
  currentProfile = "balanced"
} = {}) {
  const profile = ["aggressive", "balanced", "conservative"].includes(currentProfile)
    ? currentProfile
    : "balanced";

  let totalCompactions = 0;
  let usageReported = 0;
  let compUncached = 0;
  let compCacheRead = 0;
  let compOutput = 0;
  let postGapMeasured = 0;
  let prematureCount = 0;
  let reductionSum = 0;
  let reductionCount = 0;
  let missedColdBreaks = 0;

  for (const sf of sessionFeedbacks) {
    if (!sf) continue;
    missedColdBreaks += Number(sf.missedColdBreaks) || 0;
    for (const c of sf.compactions || []) {
      totalCompactions++;
      if (c.hasUsage) {
        usageReported++;
        compUncached += c.uncachedTokens || 0;
        compCacheRead += c.cacheReadTokens || 0;
        compOutput += c.outputTokens || 0;
      }
      if (c.postCompactGapSec !== null && c.postCompactGapSec !== undefined) {
        postGapMeasured++;
        if (c.isPremature) prematureCount++;
      }
      if (c.reductionPct !== null && Number.isFinite(c.reductionPct)) {
        reductionSum += c.reductionPct;
        reductionCount++;
      }
    }
  }

  const totalCompIn = compUncached + compCacheRead;
  const warmHitPct = totalCompIn > 0 ? round1((compCacheRead / totalCompIn) * 100) : null;
  const prematureRatePct = postGapMeasured > 0 ? round1((prematureCount / postGapMeasured) * 100) : null;
  const avgReductionPct = reductionCount > 0 ? round1(reductionSum / reductionCount) : null;

  let status = "healthy";
  let suggestedProfile = profile;
  let reasonZh = "压缩热命中、减负率与打断率均在健康区间，保持当前档位。";
  let reasonEn = "Compaction warm hit, reduction, and interrupt rate are healthy; keep current profile.";

  if (totalCompactions < 3 && missedColdBreaks < 3) {
    status = "insufficient_data";
    suggestedProfile = null;
    reasonZh = `当前窗口样本不足（压缩 ${totalCompactions} 次 / 高上下文冷断 ${missedColdBreaks} 次），待积累 >=3 条记录后评估。`;
    reasonEn = `Insufficient samples (${totalCompactions} compactions, ${missedColdBreaks} cold breaks); collect >=3 events to calibrate.`;
  } else if (prematureRatePct !== null && prematureRatePct > 25) {
    status = "too_aggressive";
    suggestedProfile = profile === "aggressive" ? "balanced" : "conservative";
    reasonZh = `压缩后 3 分钟内即恢复对话占 ${prematureRatePct}%（${prematureCount}/${postGapMeasured}），存在打断思考风险，建议切至「${suggestedProfile}」。`;
    reasonEn = `${prematureRatePct}% (${prematureCount}/${postGapMeasured}) resumed within 3m of compaction; shift to "${suggestedProfile}" to avoid interruptions.`;
  } else if (warmHitPct !== null && warmHitPct < 60) {
    status = "too_late";
    suggestedProfile = profile === "conservative" ? "balanced" : profile;
    reasonZh = `压缩请求热命中率仅 ${warmHitPct}%（多为冷压缩，重写 ${Math.round(compUncached / 1000)}K），建议核对模型 TTL 或切至「${suggestedProfile}」。`;
    reasonEn = `Compaction warm hit is only ${warmHitPct}% (${Math.round(compUncached / 1000)}K cold rewrite); verify model TTL or use "${suggestedProfile}".`;
  } else if (avgReductionPct !== null && avgReductionPct < 25) {
    status = "low_roi";
    suggestedProfile = "conservative";
    reasonZh = `压缩平均仅缩减 ${avgReductionPct}% 上下文，收益偏低，建议切至「conservative」并优先用 Relay 接力。`;
    reasonEn = `Average compaction reduction is only ${avgReductionPct}%; switch to "conservative" and prefer Relay.`;
  } else if (missedColdBreaks >= 5 && (prematureRatePct === null || prematureRatePct <= 10)) {
    status = "too_conservative";
    suggestedProfile = profile === "conservative" ? "balanced" : "aggressive";
    reasonZh = `高上下文冷断漏网 ${missedColdBreaks} 次且误伤率低（${prematureRatePct ?? 0}%），可切至「${suggestedProfile}」提前热压。`;
    reasonEn = `${missedColdBreaks} high-context cold breaks missed with low interruption (${prematureRatePct ?? 0}%); consider "${suggestedProfile}".`;
  }

  return {
    currentProfile: profile,
    totalCompactions,
    usageReported,
    warmHitPct,
    prematureCount,
    postGapMeasured,
    prematureRatePct,
    avgReductionPct,
    missedColdBreaks,
    status,
    suggestedProfile,
    reasonZh,
    reasonEn
  };
}
