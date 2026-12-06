/*
 * Paginated server-side drill-down into request steps and chunked step content retrieval.
 */
import { estimateLocalPrefixBreakdown } from "./prefix-audit.mjs";
import { parseTranscriptSteps, round1 } from "./transcript-parser.mjs";

/**
 * Paginated server-side drill-down into a specific request's category or tool steps.
 */
export function buildCategoryItemsPage(
  transcriptPath,
  { turnNumber, category = "all", toolName = null, q = "", sort = "tokens", page = 1, pageSize = 12 } = {}
) {
  const needle = typeof q === "string" ? q.trim().toLowerCase() : "";
  const parsed = parseTranscriptSteps(transcriptPath);
  if (!parsed.found || parsed.turns.length === 0) {
    return {
      found: false,
      turnIndex: null,
      category,
      toolName,
      q: needle,
      sort,
      page: 1,
      pageSize: 12,
      totalItems: 0,
      totalPages: 1,
      hasMore: false,
      totalTokensInFilter: 0,
      items: []
    };
  }

  const targetIdx =
    turnNumber && Number.isFinite(Number(turnNumber))
      ? Math.max(0, Math.min(parsed.turns.length - 1, Number(turnNumber) - 1))
      : parsed.turns.length - 1;
  const target = parsed.turns[targetIdx];

  const prefixTokens = Math.min(target.activeTokens, parsed.staticPrefixTokens);

  if (category === "system_prefix") {
    const sharePct = target.activeTokens > 0 ? round1((prefixTokens / target.activeTokens) * 100) : 0;
    const pb = prefixTokens > 0 ? estimateLocalPrefixBreakdown({ totalPrefixTokens: prefixTokens }) : null;
    const fmtEst = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}K` : `${n}`);
    const topRulesStr = pb?.topRules?.length
      ? pb.topRules.slice(0, 3).map((r) => `${r.label} (~${fmtEst(r.tokens)})`).join(" · ")
      : "无";
    const topSkillsStr = pb?.topSkills?.length
      ? pb.topSkills.slice(0, 3).map((s) => `${s.name} (~${fmtEst(s.tokens)})`).join(" · ")
      : "无";
    const summaryText =
      `Static Prefix 基座占用约 ${prefixTokens.toLocaleString()} tokens（占比 ${sharePct}%）。\n` +
      (pb
        ? `估算拆解：用户规则 Rules ~${fmtEst(pb.rulesTokens)}（${pb.rulesCount} 个）+ Skills 目录 ~${fmtEst(pb.skillsTokens)}（${pb.uniqueSkills} 个${pb.duplicateSkillsCount > 0 ? `，含 ${pb.duplicateSkillsCount} 个重复` : ""}）+ 宿主系统提示/内置工具/MCP Schema 残差 ~${fmtEst(pb.platformResidualTokens)}。\n` +
          `最重规则：${topRulesStr}\n最重 Skill：${topSkillsStr}\n`
        : "") +
      `由首轮实测输入反推锚定（Turn 1 Active - 首轮前可见消息估算）；注：闭源宿主不会将系统提示词原文写入本地 transcript_full.jsonl。`;
    return {
      found: true,
      deltaBaselineTurnIndex: target.prevSameTrackTurnIndex ?? (target.turnIndex > 1 ? target.turnIndex - 1 : null),
      turnIndex: target.turnIndex,
      category,
      toolName: null,
      q: needle,
      sort,
      page: 1,
      pageSize: 12,
      totalItems: prefixTokens > 0 ? 1 : 0,
      totalPages: 1,
      hasMore: false,
      totalTokensInFilter: prefixTokens,
      prefixBreakdown: pb,
      items:
        prefixTokens > 0
          ? [
              {
                stepIndex: -1,
                category: "system_prefix",
                label: "Host System Prompt + Tool Schemas + Always-On Rules",
                toolName: null,
                tokens: prefixTokens,
                sharePct,
                rawBytes: 0,
                createdAt: target.createdAt,
                preview: summaryText,
                hasMoreContent: false
              }
            ]
          : []
    };
  }

  const activeSteps = parsed.steps.filter(
    (s) => s.rowSeq >= target.windowStartRowSeq && s.rowSeq < target.rowSeq
  );
  const variableBudget = Math.max(0, target.activeTokens - prefixTokens);
  const rawVariableSum = activeSteps.reduce((acc, s) => acc + s.estTokens, 0);
  const scale = rawVariableSum > 0 ? variableBudget / rawVariableSum : 0;

  let filtered = [];
  for (const s of activeSteps) {
    if (category && category !== "all" && s.category !== category) continue;
    if (toolName && s.toolName !== toolName) continue;
    if (needle) {
      const hitLabel = s.label && s.label.toLowerCase().includes(needle);
      const hitTool = s.toolName && s.toolName.toLowerCase().includes(needle);
      const hitPath = s.targetPath && s.targetPath.toLowerCase().includes(needle);
      const hitText = s.fullText && s.fullText.toLowerCase().includes(needle);
      if (!hitLabel && !hitTool && !hitPath && !hitText) continue;
    }
    const scaledTokens = variableBudget === 0 || scale === 0 ? 0 : Math.round(s.estTokens * scale);
    const full = s.fullText || "";
    const shortPreview = full.trim().slice(0, 220);
    filtered.push({
      stepIndex: s.stepIndex,
      rowSeq: s.rowSeq,
      category: s.category,
      label: s.label,
      toolName: s.toolName,
      tokens: scaledTokens,
      sharePct: target.activeTokens > 0 ? round1((scaledTokens / target.activeTokens) * 100) : 0,
      rawBytes: s.rawBytes,
      createdAt: s.createdAt,
      preview: shortPreview,
      isDelta: s.rowSeq > (target.prevSameTrackRowSeq >= 0 ? target.prevSameTrackRowSeq : target.prevTurnRowSeq),
      isImmediateDelta: s.rowSeq > target.prevTurnRowSeq,
      hasMoreContent: full.trim().length > 220
    });
  }

  const totalTokensInFilter = filtered.reduce((acc, item) => acc + item.tokens, 0);

  if (sort === "step") {
    filtered.sort((a, b) => (b.rowSeq ?? b.stepIndex) - (a.rowSeq ?? a.stepIndex));
  } else {
    filtered.sort((a, b) => b.tokens - a.tokens || (b.rowSeq ?? b.stepIndex) - (a.rowSeq ?? a.stepIndex));
  }

  const safePageSize = Math.max(1, Math.min(50, Number.parseInt(String(pageSize || 12), 10) || 12));
  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const safePage = Math.max(1, Math.min(totalPages, Number.parseInt(String(page || 1), 10) || 1));
  const start = (safePage - 1) * safePageSize;

  return {
    found: true,
    deltaBaselineTurnIndex: target.prevSameTrackTurnIndex ?? (target.turnIndex > 1 ? target.turnIndex - 1 : null),
    turnIndex: target.turnIndex,
    category,
    toolName,
    q: needle,
    sort,
    page: safePage,
    pageSize: safePageSize,
    totalItems,
    totalPages,
    hasMore: safePage < totalPages,
    totalTokensInFilter,
    items: filtered.slice(start, start + safePageSize)
  };
}

/**
 * Retrieve chunked full text for a single step on demand.
 */
export function getStepFullContent(transcriptPath, stepIndex, { offset = 0, limit = 8192, rowSeq } = {}) {
  const parsed = parseTranscriptSteps(transcriptPath);
  if (!parsed.found) {
    return { found: false, stepIndex: Number(stepIndex) };
  }

  const targetStepIdx = Number(stepIndex);
  const step = Number.isFinite(Number(rowSeq))
    ? parsed.steps.find((s) => s.rowSeq === Number(rowSeq))
    : parsed.steps.findLast((s) => s.stepIndex === targetStepIdx);
  if (!step) {
    return { found: false, stepIndex: targetStepIdx };
  }

  const fullText = step.fullText || "";
  const safeLimit = Math.max(256, Math.min(32768, Number.parseInt(String(limit || 8192), 10) || 8192));
  const safeOffset = Math.max(0, Math.min(fullText.length, Number.parseInt(String(offset || 0), 10) || 0));
  const content = fullText.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + content.length;

  return {
    found: true,
    stepIndex: step.stepIndex,
    rowSeq: step.rowSeq,
    type: step.type,
    category: step.category,
    toolName: step.toolName,
    label: step.label,
    rawBytes: step.rawBytes,
    totalChars: fullText.length,
    offset: safeOffset,
    limit: safeLimit,
    content,
    hasMore: nextOffset < fullText.length,
    nextOffset
  };
}
