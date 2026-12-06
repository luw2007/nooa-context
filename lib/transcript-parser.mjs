/*
 * Adapted & trimmed from AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor
 * (MIT License, Copyright (c) 2026 agi-is-coming):
 * - Additive Antigravity token accounting (total = inputTokens + cacheReadTokens)
 * - Per-turn Cold / Partial / Warm prompt-cache classification
 * - Compaction checkpoint drop detection & normalized category breakdown
 */
import fs from "node:fs";
import { parseTranscriptEvents, applyTranscriptTtl } from "./transcript-events.mjs";
import { resolveFullTranscriptPath } from "./transcript.mjs";

export const CONTEXT_CATEGORIES = [
  {
    key: "system_prefix",
    labelZh: "静态前缀 (System + Tools + Rules)",
    labelEn: "Static Prefix",
    color: "#64748b"
  },
  {
    key: "tool_outputs",
    labelZh: "工具返回 (Tool Outputs)",
    labelEn: "Tool Outputs",
    color: "#38bdf8"
  },
  {
    key: "thinking_model",
    labelZh: "思考与回复 (Thinking & Calls)",
    labelEn: "Thinking & Calls",
    color: "#a78bfa"
  },
  {
    key: "user_inputs",
    labelZh: "用户输入 (User Inputs)",
    labelEn: "User Inputs",
    color: "#34d399"
  },
  {
    key: "hook_injections",
    labelZh: "系统/钩子注入 (Hook Injections)",
    labelEn: "Hook Injections",
    color: "#fbbf24"
  }
];

export function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : 0;
}

function estimateTokens(text) {
  if (!text) return 1;
  const bytes = Buffer.byteLength(String(text), "utf8");
  return Math.max(1, Math.ceil(bytes / 3.6));
}

function cleanUserPreview(content) {
  if (typeof content !== "string") return "";
  const match = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (match ? match[1] : content).replace(/\s+/g, " ").trim();
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== "object") return "";
  const priorityKeys = ["Path", "CommandLine", "query", "queries", "tag", "pattern", "focus"];
  for (const key of priorityKeys) {
    if (args[key] !== undefined) {
      let val = String(args[key]).replace(/^"|"$/g, "");
      if (val.length > 42) val = `${val.slice(0, 42)}...`;
      return val;
    }
  }
  return "";
}

function cleanPathString(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^"+|"+$/g, "").trim();
  return cleaned || null;
}

function extractEditedPaths(toolName, args) {
  if (typeof toolName !== "string" || !args || typeof args !== "object") return [];
  const lower = toolName.toLowerCase();
  if (!/(edit_file|write_file|replace_file|apply_edits|create_file|patch)/.test(lower)) return [];

  const paths = [];
  const direct = cleanPathString(args.Path ?? args.path ?? args.TargetFile ?? args.target_file);
  if (direct) paths.push(direct);

  const cwd = cleanPathString(args.cwd);
  let editsArr = args.edits;
  if (typeof editsArr === "string") {
    try {
      editsArr = JSON.parse(editsArr);
    } catch {
      editsArr = null;
    }
  }
  if (Array.isArray(editsArr)) {
    for (const item of editsArr) {
      const p = cleanPathString(item?.path ?? item?.Path);
      if (!p) continue;
      if (p.startsWith("/") || !cwd) {
        paths.push(p);
      } else {
        paths.push(`${cwd.replace(/\/+$/, "")}/${p.replace(/^\.\//, "")}`);
      }
    }
  }
  return Array.from(new Set(paths));
}

function extractReadTarget(toolName, args) {
  if (typeof toolName !== "string") return null;
  if (toolName !== "read_file" && !toolName.endsWith("_read_file")) return null;
  if (!args || typeof args !== "object") return null;
  const raw = args.Path ?? args.path;
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^"+|"+$/g, "").trim();
  if (!cleaned) return null;
  const rawStart = Number.parseInt(String(args.StartLine ?? args.startLine ?? ""), 10);
  const rawEnd = Number.parseInt(String(args.EndLine ?? args.endLine ?? ""), 10);
  const rawOffset = Number.parseInt(String(args.ByteOffset ?? args.byteOffset ?? ""), 10);
  return {
    path: cleaned,
    startLine: Number.isFinite(rawStart) && rawStart > 0 ? rawStart : 1,
    endLine: Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : Infinity,
    byteOffset: Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  };
}

export function readRangesOverlap(a, b) {
  const sa = a?.startLine ?? 1;
  const ea = a?.endLine ?? Infinity;
  const sb = b?.startLine ?? 1;
  const eb = b?.endLine ?? Infinity;
  if (sa === sb && ea === eb) {
    const ba = a?.byteOffset ?? 0;
    const bb = b?.byteOffset ?? 0;
    if (ba !== bb) return false;
  }
  return sa <= eb && sb <= ea;
}

function isOffloadToolName(toolName) {
  return toolName === "invoke_subagent" || toolName === "run_workflow";
}

function classifyStartKind(cacheRead, hitPct) {
  if (cacheRead === 0 || hitPct < 10) return "cold";
  if (hitPct < 80) return "partial";
  return "warm";
}

const PARSE_CACHE = new Map();
const MAX_CACHE_ENTRIES = 4;

export function parseTranscriptSteps(transcriptPath, { ttlMs = 300000, resolveTtlMs = null } = {}) {
  const withTtl = (value) => (ttlMs === 300000 && typeof resolveTtlMs !== "function")
    ? value
    : { ...value, turns: applyTranscriptTtl(value.turns, { ttlMs, resolveTtlMs }) };
  const fullPath = resolveFullTranscriptPath(transcriptPath);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return { found: false, fullPath: null, steps: [], turns: [], staticPrefixTokens: 0, hasTrailingCheckpoint: false };
  }

  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return { found: false, fullPath, steps: [], turns: [], staticPrefixTokens: 0, hasTrailingCheckpoint: false };
  }

  const cacheKey = fullPath;
  const cached = PARSE_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    PARSE_CACHE.delete(cacheKey);
    PARSE_CACHE.set(cacheKey, cached);
    return withTtl(cached.value);
  }

  let raw;
  try {
    raw = fs.readFileSync(fullPath, "utf8");
  } catch {
    return { found: false, fullPath, steps: [], turns: [], staticPrefixTokens: 0, hasTrailingCheckpoint: false };
  }

  const lines = raw.split("\n");
  const steps = [];
  const reduced = parseTranscriptEvents(raw);
  const turns = reduced.turns;
  let pendingToolCalls = [];
  let preTurn1EstTokens = 0;
  let turn1Found = false;
  let staticPrefixTokens = 0;

  for (const [rowSeq, line] of lines.entries()) {
    const stepStart = steps.length;
    const trimmed = line.trim();
    if (!trimmed) continue;

    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const stepIndex = Number.isFinite(Number(row.step_index)) ? Number(row.step_index) : steps.length;
    const type = row.type || "UNKNOWN";
    const createdAt = row.created_at || null;

    if (type === "USER_INPUT") {
      const content = typeof row.content === "string" ? row.content : "";
      const preview = cleanUserPreview(content);
      const est = estimateTokens(content);
      if (!turn1Found) preTurn1EstTokens += est;
      steps.push({
        stepIndex,
        type,
        category: "user_inputs",
        toolName: null,
        label: preview ? `User: ${preview.slice(0, 48)}` : `User input #${stepIndex}`,
        estTokens: est,
        rawBytes: Buffer.byteLength(content, "utf8"),
        preview: preview.slice(0, 500),
        fullText: content,
        createdAt
      });
    } else if (type === "SYSTEM_MESSAGE") {
      const content = typeof row.content === "string" ? row.content : "";
      const est = estimateTokens(content);
      if (!turn1Found) preTurn1EstTokens += est;
      const firstLine = content.replace(/\s+/g, " ").trim().slice(0, 56);
      steps.push({
        stepIndex,
        type,
        category: "hook_injections",
        toolName: null,
        label: firstLine ? `System: ${firstLine}` : `System message #${stepIndex}`,
        estTokens: est,
        rawBytes: Buffer.byteLength(content, "utf8"),
        preview: content.trim().slice(0, 500),
        fullText: content,
        createdAt
      });
    } else if (type === "GENERIC") {
      const content = typeof row.content === "string" ? row.content : "";
      const paired = pendingToolCalls.length > 0 ? pendingToolCalls.shift() : null;
      const toolName = paired?.name || "tool_output";
      const argHint = paired?.argHint ? `(${paired.argHint})` : "";
      const est = estimateTokens(content);
      steps.push({
        stepIndex,
        type,
        category: "tool_outputs",
        toolName,
        targetPath: paired?.targetPath || null,
        editedPaths: paired?.editedPaths || [],
        readRange: paired?.readRange || null,
        label: `${toolName}${argHint}`,
        estTokens: est,
        rawBytes: Buffer.byteLength(content, "utf8"),
        preview: content.trim().slice(0, 500),
        fullText: content,
        createdAt
      });
    } else if (type === "PLANNER_RESPONSE") {
      const hasTelemetry = row.input_tokens !== undefined && row.input_tokens !== null && Number.isFinite(Number(row.input_tokens));
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const subagentCalls = toolCalls.filter((tc) => isOffloadToolName(tc?.name)).length;
      pendingToolCalls = toolCalls.map((tc) => {
        const name = tc?.name || "unknown_tool";
        const readTarget = extractReadTarget(name, tc?.args);
        const editedPaths = extractEditedPaths(name, tc?.args);
        return {
          name,
          argHint: summarizeToolArgs(tc?.args),
          targetPath: readTarget?.path || null,
          editedPaths,
          readRange: readTarget
            ? {
                startLine: readTarget.startLine,
                endLine: readTarget.endLine,
                byteOffset: readTarget.byteOffset
              }
            : null
        };
      });

      const thinkingText = typeof row.thinking === "string" ? row.thinking : "";
      const argsText = toolCalls.length > 0 ? JSON.stringify(toolCalls) : "";
      const contentText = typeof row.content === "string" ? row.content : "";
      const combinedForEst = `${thinkingText}\n${argsText}\n${contentText}`;
      const readableParts = [];
      if (thinkingText) readableParts.push(`[Thinking]\n${thinkingText}`);
      if (toolCalls.length > 0) readableParts.push(`[Tool Calls]\n${JSON.stringify(toolCalls, null, 2)}`);
      if (contentText) readableParts.push(`[Response]\n${contentText}`);
      const readableFullText = readableParts.join("\n\n");
      const outTokens = Number.isFinite(Number(row.output_tokens)) ? Number(row.output_tokens) : 0;
      const est = Math.max(outTokens, estimateTokens(combinedForEst));

      if (hasTelemetry) {
        const active = turns.find((t) => t.rowSeq === rowSeq).activeTokens;

        if (!turn1Found) {
          turn1Found = true;
          staticPrefixTokens = Math.max(0, active - preTurn1EstTokens);
        }


      }

      steps.push({
        stepIndex,
        type,
        category: "thinking_model",
        toolName: null,
        targetPath: null,
        subagentCalls,
        label: toolCalls.length > 0
          ? `Model: ${toolCalls.map((c) => c?.name).filter(Boolean).slice(0, 3).join(", ")}`
          : `Model response #${stepIndex}`,
        estTokens: est,
        rawBytes: Buffer.byteLength(readableFullText, "utf8"),
        preview: (thinkingText || contentText || argsText).trim().slice(0, 500),
        responseText: contentText.trim().slice(0, 800),
        fullText: readableFullText,
        createdAt
      });
    }
    for (let i = stepStart; i < steps.length; i++) steps[i].rowSeq = rowSeq;
  }

  const result = { found: true, fullPath, steps, ...reduced, staticPrefixTokens, turn1Model: turns[0]?.model ?? null };
  if (PARSE_CACHE.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = PARSE_CACHE.keys().next().value;
    PARSE_CACHE.delete(oldestKey);
  }
  PARSE_CACHE.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value: result });
  return withTtl(result);
}
