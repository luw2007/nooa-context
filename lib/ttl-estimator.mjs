import fs from "node:fs";
import path from "node:path";
import { getDefaultDbPath } from "./store.mjs";
import { parseTranscriptEvents } from "./transcript-events.mjs";
import { listLocalConversations } from "./transcript.mjs";

export const DEFAULT_FALLBACK_TTL_SECONDS = 300;

const CACHE_VERSION = 1;
const MAX_DISK_CACHE_FILES = 150;
const MEM_CACHE_TTL_MS = 10_000;
const MAX_MEM_CACHE_ENTRIES = 8;
const MEM_SCAN_CACHE = new Map();

/**
 * Strip trailing reasoning-effort suffixes (-low, -medium, -high, -xhigh, -minimal, -max)
 * to group model variants into a shared cache-TTL family.
 */
export function getModelFamily(model) {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const stripped = trimmed.replace(/-(?:low|medium|high|xhigh|minimal|max)$/i, "");
  return stripped || trimmed;
}

/**
 * Resolve the incremental TTL observation cache path adjacent to the SQLite DB.
 */
export function getTtlCachePath(dbPath) {
  const effective = dbPath ?? getDefaultDbPath();
  if (!effective || effective === ":memory:") return null;
  return path.join(path.dirname(effective), "ttl-history-cache.json");
}

/**
 * Format a TTL duration in seconds concisely (e.g. 300 -> "5m", 3150 -> "52.5m", 45 -> "45s").
 */
export function formatTtlShort(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const mins = s / 60;
  if (s % 60 === 0) return `${mins}m`;
  if (s % 30 === 0) return `${mins.toFixed(1)}m`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m${rem}s`;
}

/**
 * Extract informative idle-gap survival observations from reduced transcript turns.
 * Each observation records whether prompt cache survived (warm=1) or broke (warm=0)
 * across a same-track idle interval >= 30s where prior active context was >= 8000 tokens.
 */
export function extractTtlObservationsFromTurns(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return [];
  const byTurnIndex = new Map();
  for (const t of turns) {
    if (t && t.turnIndex != null) byTurnIndex.set(t.turnIndex, t);
  }

  const out = [];
  for (const t of turns) {
    if (!t || t.isTrackFirstTurn || t.isCompactionDrop) continue;
    if (t.trackIdleMs === null || !Number.isFinite(t.trackIdleMs) || t.trackIdleMs < 30_000) continue;
    if (t.prefixRetentionPct === null || t.prefixRetentionPct === undefined) continue;

    const prev =
      t.prevSameTrackTurnIndex != null
        ? (byTurnIndex.get(t.prevSameTrackTurnIndex) ?? turns[t.prevSameTrackTurnIndex - 1] ?? null)
        : null;
    if (!prev || !(prev.activeTokens >= 8000)) continue;

    const parsedTs = t.createdAt ? Date.parse(t.createdAt) : NaN;
    out.push({
      model: typeof t.model === "string" && t.model.trim() ? t.model.trim() : null,
      idleSec: Math.round(t.trackIdleMs / 1000),
      warm: t.isCacheBreak ? 0 : 1,
      tsMs: Number.isFinite(parsedTs) ? parsedTs : 0
    });
  }
  return out;
}

/**
 * Estimate empirical cache TTL from (idleSec, warm) observations using recency-weighted
 * antitonic Pool Adjacent Violators (PAV) survival regression.
 */
export function estimateTtlFromObservations(observations, options = {}) {
  const {
    fallbackTtlSeconds = DEFAULT_FALLBACK_TTL_SECONDS,
    nowMs = Date.now(),
    minSamples = 6,
    minWarmSamples = 2,
    minColdSamples = 2,
    minCensoredWarmAboveFallback = 3,
    minTtlSeconds = 60,
    maxTtlSeconds = 7200,
    halfLifeDays = 14,
    targetSurvival = 0.5
  } = options;

  const valid = [];
  let warmCount = 0;
  let coldCount = 0;

  if (Array.isArray(observations)) {
    for (const o of observations) {
      if (!o) continue;
      const idleSec = Number(o.idleSec);
      const warm = o.warm === 1 ? 1 : o.warm === 0 ? 0 : null;
      if (!Number.isFinite(idleSec) || idleSec < 30 || warm === null) continue;

      let weight = 1;
      const tsMs = Number(o.tsMs);
      if (Number.isFinite(tsMs) && tsMs > 0 && Number.isFinite(nowMs) && nowMs > 0) {
        const ageDays = Math.max(0, (nowMs - tsMs) / 86_400_000);
        weight = Math.max(0.05, Math.min(1, Math.pow(0.5, ageDays / halfLifeDays)));
      }
      if (warm === 1) warmCount += 1;
      else coldCount += 1;
      valid.push({ idleSec, warm, weight });
    }
  }

  const sampleCount = valid.length;
  const roundTtl = (sec) =>
    Math.max(minTtlSeconds, Math.min(maxTtlSeconds, Math.round(sec / 30) * 30));

  if (sampleCount === 0) {
    return {
      ttlSeconds: fallbackTtlSeconds,
      estimated: false,
      confidence: "none",
      sampleCount: 0,
      warmCount: 0,
      coldCount: 0,
      lowBoundSec: null,
      highBoundSec: null,
      censored: null
    };
  }

  valid.sort((a, b) => a.idleSec - b.idleSec);

  // Weighted antitonic PAV: survival S(idleSec) is monotonically non-increasing
  const blocks = [];
  for (const o of valid) {
    blocks.push({
      sumY: o.warm * o.weight,
      sumW: o.weight,
      minT: o.idleSec,
      maxT: o.idleSec,
      count: 1
    });
    while (blocks.length >= 2) {
      const cur = blocks[blocks.length - 1];
      const prev = blocks[blocks.length - 2];
      if (prev.sumY / prev.sumW < cur.sumY / cur.sumW) {
        prev.sumY += cur.sumY;
        prev.sumW += cur.sumW;
        prev.maxT = cur.maxT;
        prev.count += cur.count;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  let lastAbove = null;
  let firstBelow = null;
  for (const b of blocks) {
    const mean = b.sumY / b.sumW;
    if (mean >= targetSurvival) {
      lastAbove = b;
    } else if (!firstBelow) {
      firstBelow = b;
    }
  }

  // 1. Two-sided crossing
  if (
    lastAbove &&
    firstBelow &&
    sampleCount >= minSamples &&
    warmCount >= minWarmSamples &&
    coldCount >= minColdSamples
  ) {
    const raw = (lastAbove.maxT + firstBelow.minT) / 2;
    return {
      ttlSeconds: roundTtl(raw),
      estimated: true,
      confidence: sampleCount >= 20 && coldCount >= 5 ? "high" : "medium",
      sampleCount,
      warmCount,
      coldCount,
      lowBoundSec: Math.round(lastAbove.maxT),
      highBoundSec: Math.round(firstBelow.minT),
      censored: null
    };
  }

  // 2. Left-censored (predominantly cold across observed intervals)
  if (!lastAbove && firstBelow && coldCount >= Math.max(minColdSamples, 3)) {
    return {
      ttlSeconds: roundTtl(firstBelow.minT),
      estimated: true,
      confidence: "low",
      sampleCount,
      warmCount,
      coldCount,
      lowBoundSec: null,
      highBoundSec: Math.round(firstBelow.minT),
      censored: "left"
    };
  }

  // 3. Right-censored (predominantly warm, with multiple survivors above fallback)
  if (lastAbove && !firstBelow) {
    const warmAbove = valid
      .filter((o) => o.warm === 1 && o.idleSec > fallbackTtlSeconds)
      .map((o) => o.idleSec)
      .sort((a, b) => a - b);
    if (warmAbove.length >= minCensoredWarmAboveFallback) {
      const robustWarm = warmAbove[Math.max(0, warmAbove.length - 2)];
      return {
        ttlSeconds: roundTtl(Math.max(fallbackTtlSeconds, robustWarm)),
        estimated: true,
        confidence: "low",
        sampleCount,
        warmCount,
        coldCount,
        lowBoundSec: Math.round(robustWarm),
        highBoundSec: null,
        censored: "right"
      };
    }
  }

  // 4. Fallback (insufficient evidence)
  return {
    ttlSeconds: fallbackTtlSeconds,
    estimated: false,
    confidence: "none",
    sampleCount,
    warmCount,
    coldCount,
    lowBoundSec: null,
    highBoundSec: null,
    censored: null
  };
}

function normalizeDedupKey(filePath) {
  const abs = path.resolve(filePath);
  const base = path.basename(abs);
  if (base === "transcript.jsonl" || base === "transcript_full.jsonl") {
    return path.dirname(abs);
  }
  return abs;
}

function encodeObsList(obs) {
  return obs.map((o) => [o.model || null, o.idleSec, o.warm, o.tsMs || 0]);
}

function decodeObsList(tuples) {
  if (!Array.isArray(tuples)) return [];
  const out = [];
  for (const row of tuples) {
    if (!Array.isArray(row) || row.length < 3) continue;
    out.push({
      model: typeof row[0] === "string" && row[0] ? row[0] : null,
      idleSec: Number(row[1]) || 0,
      warm: row[2] === 1 ? 1 : 0,
      tsMs: Number(row[3]) || 0
    });
  }
  return out;
}

function readDiskCache(cachePath) {
  if (!cachePath) return { version: CACHE_VERSION, files: {} };
  try {
    if (!fs.existsSync(cachePath)) return { version: CACHE_VERSION, files: {} };
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (
      parsed &&
      parsed.version === CACHE_VERSION &&
      parsed.files &&
      typeof parsed.files === "object"
    ) {
      return parsed;
    }
  } catch {}
  return { version: CACHE_VERSION, files: {} };
}

function writeDiskCache(cachePath, cacheObj, seenOrder) {
  if (!cachePath) return;
  try {
    const entries = Object.entries(cacheObj.files || {});
    if (entries.length > MAX_DISK_CACHE_FILES) {
      const rank = new Map(seenOrder.map((k, idx) => [k, idx]));
      entries.sort((a, b) => {
        const ra = rank.has(a[0]) ? rank.get(a[0]) : MAX_DISK_CACHE_FILES + 1;
        const rb = rank.has(b[0]) ? rank.get(b[0]) : MAX_DISK_CACHE_FILES + 1;
        if (ra !== rb) return ra - rb;
        return (b[1]?.mtimeMs || 0) - (a[1]?.mtimeMs || 0);
      });
      cacheObj.files = Object.fromEntries(entries.slice(0, MAX_DISK_CACHE_FILES));
    }
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cacheObj), "utf8");
    fs.renameSync(tmpPath, cachePath);
  } catch {}
}

/**
 * Clear in-memory TTL scan cache (primarily for deterministic tests).
 */
export function clearTtlEstimatorCache() {
  MEM_SCAN_CACHE.clear();
}

function loadHistoricalObservations({
  conversations = null,
  geminiDir = null,
  extraTranscriptPath = null,
  excludeExtraDir = false,
  cachePath = null,
  scanLocal = true,
  limit = 100,
  bypassCache = false
} = {}) {
  const resolvedCachePath = cachePath || null;
  const excludeKey = excludeExtraDir && extraTranscriptPath ? normalizeDedupKey(extraTranscriptPath) : null;
  const now = Date.now();

  if (!bypassCache && !Array.isArray(conversations) && scanLocal) {
    const fastKey = `local|${resolvedCachePath || ""}|${geminiDir || ""}|${limit}|${excludeKey || ""}`;
    const fastHit = MEM_SCAN_CACHE.get(fastKey);
    if (fastHit && now - fastHit.ts < MEM_CACHE_TTL_MS) {
      MEM_SCAN_CACHE.delete(fastKey);
      MEM_SCAN_CACHE.set(fastKey, fastHit);
      return fastHit.observations;
    }
  }

  const convPaths = [];
  const seenKeys = new Set();

  const pushPath = (rawPath) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const p = rawPath.trim();
    const key = normalizeDedupKey(p);
    if (excludeKey && key === excludeKey) return;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    convPaths.push(p);
  };

  if (Array.isArray(conversations)) {
    for (const c of conversations) {
      pushPath(c?.transcriptPath);
    }
  }
  if (scanLocal) {
    const localList = listLocalConversations({ limit, geminiDir });
    for (const c of localList) {
      pushPath(c.transcriptPath);
    }
  }
  if (extraTranscriptPath && !excludeExtraDir) {
    pushPath(extraTranscriptPath);
  }

  const memKey = !Array.isArray(conversations) && scanLocal
    ? `local|${resolvedCachePath || ""}|${geminiDir || ""}|${limit}|${excludeKey || ""}`
    : `${resolvedCachePath || ""}|${geminiDir || ""}|${scanLocal}|${limit}|${excludeKey || ""}|${convPaths.join(",")}`;
  if (!bypassCache) {
    const hit = MEM_SCAN_CACHE.get(memKey);
    if (hit && now - hit.ts < MEM_CACHE_TTL_MS) {
      MEM_SCAN_CACHE.delete(memKey);
      MEM_SCAN_CACHE.set(memKey, hit);
      return hit.observations;
    }
  }

  const diskCache = bypassCache ? { version: CACHE_VERSION, files: {} } : readDiskCache(resolvedCachePath);
  let dirty = false;
  const allObservations = [];

  for (const tPath of convPaths) {
    let stat;
    try {
      stat = fs.statSync(tPath);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }

    const cached = diskCache.files[tPath];
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && Array.isArray(cached.obs)) {
      const obs = decodeObsList(cached.obs);
      for (const o of obs) allObservations.push(o);
      continue;
    }

    let raw;
    try {
      raw = fs.readFileSync(tPath, "utf8");
    } catch {
      continue;
    }

    const { turns } = parseTranscriptEvents(raw);
    const obs = extractTtlObservationsFromTurns(turns);
    diskCache.files[tPath] = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      obs: encodeObsList(obs)
    };
    dirty = true;
    for (const o of obs) allObservations.push(o);
  }

  if (dirty && resolvedCachePath) {
    writeDiskCache(resolvedCachePath, diskCache, convPaths);
  }

  if (!bypassCache) {
    if (MEM_SCAN_CACHE.size >= MAX_MEM_CACHE_ENTRIES) {
      const oldest = MEM_SCAN_CACHE.keys().next().value;
      MEM_SCAN_CACHE.delete(oldest);
    }
    MEM_SCAN_CACHE.set(memKey, { ts: now, observations: allObservations });
  }

  return allObservations;
}

/**
 * Build a per-model & per-family empirical TTL index from local conversation transcripts,
 * backed by incremental mtime/size disk caching and 10s in-memory memoization.
 */
export function buildModelTtlIndex(options = {}) {
  const {
    conversations = null,
    geminiDir = null,
    extraTranscriptPath = null,
    extraTurns = null,
    cachePath = null,
    fallbackTtlSeconds = DEFAULT_FALLBACK_TTL_SECONDS,
    nowMs = Date.now(),
    scanLocal = true,
    limit = 100,
    bypassCache = false
  } = options;

  const hasExtraTurns = Array.isArray(extraTurns);
  const histObs = loadHistoricalObservations({
    conversations,
    geminiDir,
    extraTranscriptPath,
    excludeExtraDir: hasExtraTurns && Boolean(extraTranscriptPath),
    cachePath,
    scanLocal,
    limit,
    bypassCache
  });

  const extraObs = hasExtraTurns ? extractTtlObservationsFromTurns(extraTurns) : [];
  const allObs = extraObs.length > 0 ? [...histObs, ...extraObs] : histObs;

  const byModelObs = new Map();
  const byFamilyObs = new Map();

  for (const o of allObs) {
    if (o.model) {
      let mList = byModelObs.get(o.model);
      if (!mList) {
        mList = [];
        byModelObs.set(o.model, mList);
      }
      mList.push(o);

      const fam = getModelFamily(o.model);
      if (fam) {
        let fList = byFamilyObs.get(fam);
        if (!fList) {
          fList = [];
          byFamilyObs.set(fam, fList);
        }
        fList.push(o);
      }
    }
  }

  const byModel = new Map();
  for (const [model, obs] of byModelObs.entries()) {
    byModel.set(model, estimateTtlFromObservations(obs, { fallbackTtlSeconds, nowMs }));
  }

  const byFamily = new Map();
  for (const [family, obs] of byFamilyObs.entries()) {
    byFamily.set(family, estimateTtlFromObservations(obs, { fallbackTtlSeconds, nowMs }));
  }

  const overall = estimateTtlFromObservations(allObs, { fallbackTtlSeconds, nowMs });

  const resolveForModel = (model) => {
    const cleanModel = typeof model === "string" && model.trim() ? model.trim() : null;
    if (cleanModel) {
      const exact = byModel.get(cleanModel);
      if (exact?.estimated) {
        return { ...exact, source: "history_model", model: cleanModel, matchedKey: cleanModel };
      }
      const family = getModelFamily(cleanModel);
      const famEst = family ? byFamily.get(family) : null;
      if (famEst?.estimated) {
        return { ...famEst, source: "history_family", model: cleanModel, matchedKey: family };
      }
      const statsSource = exact || famEst || {
        sampleCount: 0,
        warmCount: 0,
        coldCount: 0,
        lowBoundSec: null,
        highBoundSec: null,
        censored: null
      };
      return {
        ...statsSource,
        ttlSeconds: fallbackTtlSeconds,
        estimated: false,
        confidence: "none",
        source: "fallback",
        model: cleanModel,
        matchedKey: null
      };
    }

    if (overall.estimated) {
      return { ...overall, source: "history_overall", model: null, matchedKey: "overall" };
    }
    return {
      ...overall,
      ttlSeconds: fallbackTtlSeconds,
      estimated: false,
      confidence: "none",
      source: "fallback",
      model: null,
      matchedKey: null
    };
  };

  return {
    byModel,
    byFamily,
    overall,
    fallbackTtlSeconds,
    resolveForModel
  };
}
