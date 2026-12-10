import fs from "node:fs";
import { parseTranscriptEvents } from "./transcript-events.mjs";
import os from "node:os";
import path from "node:path";

const ANTIGRAVITY_PRODUCTS = ["antigravity", "antigravity-ide", "antigravity-cli"];
const TRANSCRIPT_FILENAME_RE = /^transcript(?:_full)?\.jsonl$/i;

function resolveCanonicalPath(rawPath) {
  const abs = path.resolve(rawPath);
  const tail = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isPathInsideRoot(candidatePath, rootDir) {
  const realRoot = resolveCanonicalPath(rootDir);
  const realTarget = resolveCanonicalPath(candidatePath);
  const rel = path.relative(realRoot, realTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveGeminiBaseDir(geminiDir) {
  if (typeof geminiDir === "string" && geminiDir.trim()) return geminiDir.trim();
  if (process.env.AGY_HOME && process.env.AGY_HOME.trim()) return process.env.AGY_HOME.trim();
  return path.join(os.homedir(), ".gemini");
}

export function isSafeConversationId(conversationId) {
  if (typeof conversationId !== "string") return false;
  const cid = conversationId.trim();
  return cid.length > 0 && cid !== "." && cid !== ".." && !/[/\\\0]/.test(cid);
}

export function getAllowedBrainRoots({ appDataDir, geminiDir } = {}) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (dir) => {
    if (typeof dir !== "string" || !dir.trim()) return;
    const canonical = resolveCanonicalPath(dir.trim());
    if (seen.has(canonical)) return;
    seen.add(canonical);
    roots.push(canonical);
  };

  if (typeof appDataDir === "string" && appDataDir.trim()) {
    pushRoot(path.join(appDataDir.trim(), "brain"));
  }
  if (process.env.ANTIGRAVITY_APP_DATA_DIR && process.env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    pushRoot(path.join(process.env.ANTIGRAVITY_APP_DATA_DIR.trim(), "brain"));
  }
  const baseGeminiDir = resolveGeminiBaseDir(geminiDir);
  for (const product of ANTIGRAVITY_PRODUCTS) {
    pushRoot(path.join(baseGeminiDir, product, "brain"));
  }
  return roots;
}

export function isAllowedTranscriptPath(transcriptPath, { appDataDir, geminiDir } = {}) {
  if (typeof transcriptPath !== "string") return false;
  const trimmed = transcriptPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (!TRANSCRIPT_FILENAME_RE.test(path.basename(trimmed))) return false;
  const roots = getAllowedBrainRoots({ appDataDir, geminiDir });
  return roots.some((root) => isPathInsideRoot(trimmed, root));
}

export function resolveSafeArtifactFile(artifactDir, filename, { appDataDir, geminiDir } = {}) {
  if (typeof artifactDir !== "string" || typeof filename !== "string") return null;
  const trimmedDir = artifactDir.trim();
  const cleanName = filename.trim();
  if (!trimmedDir || trimmedDir.includes("\0") || !cleanName || /[/\\\0]/.test(cleanName)) {
    return null;
  }
  const roots = getAllowedBrainRoots({ appDataDir, geminiDir });
  const matchedRoot = roots.find((root) => isPathInsideRoot(trimmedDir, root));
  if (!matchedRoot) return null;

  const scratchDir = path.join(trimmedDir, "scratch");
  if (!isPathInsideRoot(scratchDir, matchedRoot)) return null;

  const filePath = path.join(scratchDir, cleanName);
  if (!isPathInsideRoot(filePath, matchedRoot)) return null;
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) return null;
  } catch {}
  return { scratchDir, filePath };
}

/**
 * Resolve the Antigravity transcript.jsonl path from explicit hook fields or
 * standard ~/.gemini/{antigravity,antigravity-ide,antigravity-cli} locations.
 * Explicit transcriptPath values and conversationId values are strictly confined
 * to allowed Antigravity brain directories.
 */
export function resolveTranscriptPath({ transcriptPath, conversationId, appDataDir, geminiDir } = {}) {
  if (typeof transcriptPath === "string" && transcriptPath.trim()) {
    const direct = transcriptPath.trim();
    if (isAllowedTranscriptPath(direct, { appDataDir, geminiDir }) && fs.existsSync(direct)) {
      try {
        if (fs.statSync(direct).isFile()) return direct;
      } catch {}
    }
  }

  const cid =
    (typeof conversationId === "string" && conversationId.trim()) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.CONVERSATION_ID ||
    "";

  if (!isSafeConversationId(cid)) {
    return null;
  }

  for (const brainRoot of getAllowedBrainRoots({ appDataDir, geminiDir })) {
    const candidate = path.join(brainRoot, cid, ".system_generated", "logs", "transcript.jsonl");
    if (isPathInsideRoot(candidate, brainRoot) && fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }

  return null;
}

/**
 * Prefer sibling transcript_full.jsonl for un-truncated step attribution,
 * falling back to transcript.jsonl when unavailable.
 */
export function resolveFullTranscriptPath(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  const dir = path.dirname(transcriptPath);
  const fullCandidate = path.join(dir, "transcript_full.jsonl");
  if (fs.existsSync(fullCandidate) && isPathInsideRoot(fullCandidate, dir)) {
    try {
      if (fs.statSync(fullCandidate).isFile()) return fullCandidate;
    } catch {}
  }
  return fs.existsSync(transcriptPath) ? transcriptPath : null;
}

function inspectTranscriptHead(transcriptPath) {
  let hasUserInput = false;
  let userTitle = "";
  let subagentTitle = "";
  try {
    const fd = fs.openSync(transcriptPath, "r");
    const buf = Buffer.alloc(16384);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const chunk = buf.toString("utf8", 0, bytesRead);
    for (const line of chunk.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row;
      try {
        row = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (row.type === "USER_INPUT" && typeof row.content === "string") {
        hasUserInput = true;
        const match = row.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
        const rawText = (match ? match[1] : row.content).replace(/\s+/g, " ").trim();
        if (rawText) {
          userTitle = rawText.length > 64 ? `${rawText.slice(0, 64)}...` : rawText;
          break;
        }
      } else if (!subagentTitle && row.type === "SYSTEM_MESSAGE" && row.source === "SYSTEM" && typeof row.content === "string") {
        const clean = row.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
        if (clean) {
          subagentTitle = `Subagent: ${clean.length > 48 ? `${clean.slice(0, 48)}...` : clean}`;
        }
      }
    }
  } catch {}
  return {
    isSubagent: !hasUserInput,
    title: userTitle || subagentTitle
  };
}

/**
 * Scan local ~/.gemini/{antigravity,antigravity-ide,antigravity-cli}/brain
 * directories and return recent conversations sorted newest-mtime first.
 */
export function listLocalConversations({ limit = 60, geminiDir, sinceMs = null } = {}) {
  const baseGeminiDir =
    (typeof geminiDir === "string" && geminiDir.trim())
      ? geminiDir.trim()
      : (process.env.AGY_HOME && process.env.AGY_HOME.trim()) || path.join(os.homedir(), ".gemini");
  const cutoffMs = Number.isFinite(Number(sinceMs)) && Number(sinceMs) > 0 ? Number(sinceMs) : null;
  const found = [];

  for (const product of ["antigravity", "antigravity-ide", "antigravity-cli"]) {
    const brainDir = path.join(baseGeminiDir, product, "brain");
    if (!fs.existsSync(brainDir)) continue;

    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const cid = entry.name;
      const tPath = path.join(brainDir, cid, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(tPath)) continue;
      try {
        const stat = fs.statSync(tPath);
        if (cutoffMs !== null && stat.mtimeMs < cutoffMs) continue;
        found.push({
          conversationId: cid,
          product,
          transcriptPath: tPath,
          updatedAt: stat.mtime.toISOString(),
          mtimeMs: stat.mtimeMs,
          fileBytes: stat.size
        });
      } catch {}
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sliced = found.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  return sliced.map((item) => {
    const head = inspectTranscriptHead(item.transcriptPath);
    return {
      conversationId: item.conversationId,
      product: item.product,
      transcriptPath: item.transcriptPath,
      updatedAt: item.updatedAt,
      mtimeMs: item.mtimeMs,
      fileBytes: item.fileBytes,
      isSubagent: head.isSubagent,
      title: head.title || item.conversationId.slice(0, 12)
    };
  });
}

/**
 * Analyze a transcript.jsonl file for exact active context tokens,
 * prompt cache hit rates, and cache invalidation breaks.
 */
export function analyzeTranscript(transcriptPath, { ttlMs = 300000, resolveTtlMs = null } = {}) {
  const empty = {
    found: false,
    transcriptPath: transcriptPath || null,
    fileBytes: 0,
    totalSteps: 0,
    plannerTurns: 0,
    tokenSource: "none",
    latestModel: null,
    latestStepIndex: null,
    latestInputTokens: 0,
    latestCacheReadTokens: 0,
    activeContextTokens: 0,
    latestCacheHitRate: 0,
    sessionUncachedInput: 0,
    sessionCacheRead: 0,
    sessionOverallHitRate: 0,
    sessionWarmUncached: 0,
    sessionWarmCacheRead: 0,
    sessionWarmHitRate: 0,
    cacheBreaks: []
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return empty;
  }

  let stat;
  let raw;
  try {
    stat = fs.statSync(transcriptPath);
    raw = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return empty;
  }

  const { turns } = parseTranscriptEvents(raw, { ttlMs, resolveTtlMs });
  const totalSteps = raw.split("\n").filter((line) => { try { JSON.parse(line); return true; } catch { return false; } }).length;
  const plannerTurns = turns.length;
  const last = turns.at(-1);
  const latestModel = last?.model ?? null;
  const latestStepIndex = last?.stepIndex ?? null;
  const latestInputTokens = last?.uncachedTokens ?? 0;
  const latestCacheReadTokens = last?.cacheReadTokens ?? 0;
  let activeContextTokens = last?.activeTokens ?? 0;
  const sum = (items, key) => items.reduce((n, t) => n + t[key], 0);
  const warm = turns.filter((t) => !t.isTrackFirstTurn && !t.isCompactionDrop);
  const sessionUncachedInput = sum(turns, 'uncachedTokens');
  const sessionCacheRead = sum(turns, 'cacheReadTokens');
  const sessionWarmUncached = sum(warm, 'uncachedTokens');
  const sessionWarmCacheRead = sum(warm, 'cacheReadTokens');
  const cacheBreaks = turns.filter((t) => t.isCacheBreak).map((t) => {
    const prev = turns.find((p) => p.rowSeq === (t.prevSameTrackRowSeq >= 0 ? t.prevSameTrackRowSeq : t.prevTurnRowSeq));
    return { stepIndex: t.stepIndex, prevActive: prev?.activeTokens ?? 0, cacheRead: t.cacheReadTokens, prevModel: prev?.model ?? null, model: t.model, reason: t.breakReason };
  });

  const tokenSource = plannerTurns > 0 ? "telemetry" : "bytes_estimate";
  if (plannerTurns === 0) {
    activeContextTokens = Math.ceil((stat?.size || 0) / 4);
  }

  const latestCacheHitRate = activeContextTokens > 0 ? latestCacheReadTokens / activeContextTokens : 0;
  const overallTotal = sessionUncachedInput + sessionCacheRead;
  const sessionOverallHitRate = overallTotal > 0 ? sessionCacheRead / overallTotal : 0;
  const warmTotal = sessionWarmUncached + sessionWarmCacheRead;
  const sessionWarmHitRate = warmTotal > 0 ? sessionWarmCacheRead / warmTotal : 0;

  return {
    found: true,
    transcriptPath,
    fileBytes: stat?.size || 0,
    totalSteps,
    plannerTurns,
    tokenSource,
    latestModel,
    latestStepIndex,
    latestInputTokens,
    latestCacheReadTokens,
    activeContextTokens,
    latestCacheHitRate,
    sessionUncachedInput,
    sessionCacheRead,
    sessionOverallHitRate,
    sessionWarmUncached,
    sessionWarmCacheRead,
    sessionWarmHitRate,
    cacheBreaks
  };
}
