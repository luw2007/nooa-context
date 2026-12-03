import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Resolve the Antigravity transcript.jsonl path from explicit hook fields or
 * standard ~/.gemini/{antigravity,antigravity-ide,antigravity-cli} locations.
 */
export function resolveTranscriptPath({ transcriptPath, conversationId, appDataDir } = {}) {
  if (typeof transcriptPath === "string" && transcriptPath.trim()) {
    const direct = transcriptPath.trim();
    if (fs.existsSync(direct)) {
      return direct;
    }
  }

  const cid =
    (typeof conversationId === "string" && conversationId.trim()) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.CONVERSATION_ID ||
    "";

  if (!cid) {
    return null;
  }

  const candidates = [];
  if (typeof appDataDir === "string" && appDataDir.trim()) {
    candidates.push(
      path.join(appDataDir.trim(), "brain", cid, ".system_generated", "logs", "transcript.jsonl")
    );
  }

  const geminiDir = path.join(os.homedir(), ".gemini");
  for (const product of ["antigravity", "antigravity-ide", "antigravity-cli"]) {
    candidates.push(
      path.join(geminiDir, product, "brain", cid, ".system_generated", "logs", "transcript.jsonl")
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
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
  if (fs.existsSync(fullCandidate)) {
    return fullCandidate;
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
export function listLocalConversations({ limit = 60 } = {}) {
  const geminiDir = path.join(os.homedir(), ".gemini");
  const found = [];

  for (const product of ["antigravity", "antigravity-ide", "antigravity-cli"]) {
    const brainDir = path.join(geminiDir, product, "brain");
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
export function analyzeTranscript(transcriptPath) {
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

  const lines = raw.split("\n");
  let totalSteps = 0;
  let plannerTurns = 0;
  let latestModel = null;
  let latestStepIndex = null;
  let latestInputTokens = 0;
  let latestCacheReadTokens = 0;
  let activeContextTokens = 0;
  let sessionUncachedInput = 0;
  let sessionCacheRead = 0;
  let sessionWarmUncached = 0;
  let sessionWarmCacheRead = 0;
  let prevActive = 0;
  let prevModel = null;
  const cacheBreaks = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }

    totalSteps += 1;

    if (row.type === "PLANNER_RESPONSE" && row.input_tokens !== undefined && row.input_tokens !== null) {
      const uncached = Number(row.input_tokens);
      const cacheRead = Number(row.cache_read_tokens ?? 0);
      if (!Number.isFinite(uncached) || !Number.isFinite(cacheRead)) {
        continue;
      }

      const active = uncached + cacheRead;
      const model = typeof row.model === "string" && row.model ? row.model : null;
      const stepIndex = row.step_index ?? null;

      plannerTurns += 1;
      sessionUncachedInput += uncached;
      sessionCacheRead += cacheRead;
      if (plannerTurns > 1) {
        sessionWarmUncached += uncached;
        sessionWarmCacheRead += cacheRead;
      }

      if (prevActive >= 8000 && cacheRead < prevActive * 0.5) {
        cacheBreaks.push({
          stepIndex,
          prevActive,
          cacheRead,
          prevModel,
          model,
          reason: prevModel && model && prevModel !== model ? "model_switch" : "prefix_or_ttl_invalidation"
        });
      }

      prevActive = active;
      prevModel = model;
      latestModel = model;
      latestStepIndex = stepIndex;
      latestInputTokens = uncached;
      latestCacheReadTokens = cacheRead;
      activeContextTokens = active;
    }
  }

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
