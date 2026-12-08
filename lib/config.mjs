import fs from "node:fs";
import path from "node:path";
import { getDefaultDbPath } from "./store.mjs";

export const CONFIG_PRESETS = Object.freeze({
  tight: Object.freeze({
    id: "tight",
    labelZh: "省流精控",
    labelEn: "Tight",
    descZh: "适配 200K 窗口或严控成本：120K 起效 · 180K 提醒 · 30K 归档 · 8K/轮增速 · 5 轮冷却",
    descEn: "For 200K windows or strict cost control: 120K floor · 180K notice · 30K archive · 8K/turn velocity · 5-turn cooldown",
    minActiveTokens: 120000,
    envelopeTokens: 180000,
    deltaVarTokens: 30000,
    toolVelocityTokens: 8000,
    dupReclaimTokens: 4000,
    cooldownTurns: 5,
    minColdReclaimTokens: 18000,
    ttlMode: "auto",
    ttlSeconds: 300
  }),
  balanced: Object.freeze({
    id: "balanced",
    labelZh: "平衡推荐",
    labelEn: "Balanced",
    descZh: "适配 500K 日常研发：250K 起效 · 350K 提醒 · 50K 归档 · 12K/轮增速 · 8 轮冷却",
    descEn: "Recommended for 500K daily engineering: 250K floor · 350K notice · 50K archive · 12K/turn velocity · 8-turn cooldown",
    minActiveTokens: 250000,
    envelopeTokens: 350000,
    deltaVarTokens: 50000,
    toolVelocityTokens: 12000,
    dupReclaimTokens: 8000,
    cooldownTurns: 8,
    minColdReclaimTokens: 30000,
    ttlMode: "auto",
    ttlSeconds: 300
  }),
  relaxed: Object.freeze({
    id: "relaxed",
    labelZh: "长程免扰",
    labelEn: "Relaxed",
    descZh: "适配 500K–1M 低打扰长跑：300K 起效 · 460K 提醒 · 80K 归档 · 20K/轮增速 · 12 轮冷却",
    descEn: "Low-interruption profile for 500K–1M long runs: 300K floor · 460K notice · 80K archive · 20K/turn velocity · 12-turn cooldown",
    minActiveTokens: 300000,
    envelopeTokens: 460000,
    deltaVarTokens: 80000,
    toolVelocityTokens: 20000,
    dupReclaimTokens: 15000,
    cooldownTurns: 12,
    minColdReclaimTokens: 50000,
    ttlMode: "auto",
    ttlSeconds: 300
  })
});

export const DEFAULT_CONFIG = Object.freeze({
  modelWindowTokens: 500000,
  minActiveTokens: CONFIG_PRESETS.balanced.minActiveTokens,
  envelopeTokens: CONFIG_PRESETS.balanced.envelopeTokens,
  deltaVarTokens: CONFIG_PRESETS.balanced.deltaVarTokens,
  ttlMode: CONFIG_PRESETS.balanced.ttlMode,
  ttlSeconds: CONFIG_PRESETS.balanced.ttlSeconds,
  cooldownTurns: CONFIG_PRESETS.balanced.cooldownTurns,
  maxRetries: 1,
  minColdReclaimTokens: CONFIG_PRESETS.balanced.minColdReclaimTokens,
  dupReclaimTokens: CONFIG_PRESETS.balanced.dupReclaimTokens,
  toolVelocityTokens: CONFIG_PRESETS.balanced.toolVelocityTokens,
  cacheHitWatermarkPct: 90,
  unackedEscalationTurns: 3,
  paused: false,
  autoArchiveOnRelay: false,
  autoCompactEnabled: false,
  autoCompactMode: "auto",
  autoCompactProfile: "balanced",
  autoCompactMinTurns: 6,
  autoCompactMaxIdleSec: 1800,
  autoCompactMaxCount: 3
});

const PRESET_KEYS = [
  "minActiveTokens",
  "envelopeTokens",
  "deltaVarTokens",
  "toolVelocityTokens",
  "dupReclaimTokens",
  "cooldownTurns",
  "minColdReclaimTokens",
  "ttlMode",
  "ttlSeconds"
];

export function detectConfigPreset(cfg = {}) {
  const effectiveTtlMode = cfg.ttlMode || "auto";
  for (const preset of Object.values(CONFIG_PRESETS)) {
    const matches = PRESET_KEYS.every((k) => {
      if (k === "ttlMode") return effectiveTtlMode === preset.ttlMode;
      if (k === "ttlSeconds") return effectiveTtlMode === "auto" || Number(cfg[k]) === Number(preset[k]);
      return Number(cfg[k]) === Number(preset[k]);
    });
    if (matches) return preset.id;
  }
  return "custom";
}

function parseNonNegativeInt(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number.parseInt(String(val), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBoolean(val, fallback) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "boolean") return val;
  const s = String(val).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
  if (s === "false" || s === "0" || s === "no" || s === "off") return false;
  return fallback;
}

export function getConfigFilePath(dbPath = getDefaultDbPath()) {
  if (!dbPath || dbPath === ":memory:") return null;
  return path.join(path.dirname(dbPath), "settings.json");
}

export function loadNooaConfig(options = {}) {
  const dbPath = options.dbPath ?? getDefaultDbPath();
  const cfgPath = options.configPath ?? getConfigFilePath(dbPath);
  const conversationId =
    typeof options.conversationId === "string" && options.conversationId.trim()
      ? options.conversationId.trim()
      : null;
  let fileCfg = {};
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed === "object") fileCfg = parsed;
    } catch {}
  }

  const sessionMap = fileCfg.sessions && typeof fileCfg.sessions === "object" ? fileCfg.sessions : {};
  const sessionCfg =
    conversationId && sessionMap[conversationId] && typeof sessionMap[conversationId] === "object"
      ? sessionMap[conversationId]
      : null;

  const pick = (optVal, envVal, key) =>
    optVal ?? envVal ?? (sessionCfg ? sessionCfg[key] : undefined) ?? fileCfg[key];

  // Precedence: explicit options > env vars > session override > global settings.json > DEFAULT_CONFIG
  const modelWindowTokens = parsePositiveInt(
    pick(options.modelWindowTokens, process.env.NOOA_CTX_MODEL_WINDOW, "modelWindowTokens"),
    DEFAULT_CONFIG.modelWindowTokens
  );
  const minActiveTokens = parseNonNegativeInt(
    pick(options.minActiveTokens, process.env.NOOA_CTX_MIN_ACTIVE_TOKENS, "minActiveTokens"),
    DEFAULT_CONFIG.minActiveTokens
  );
  const envelopeTokens = parseNonNegativeInt(
    pick(options.envelopeTokens, process.env.NOOA_CTX_ENVELOPE_TOKENS, "envelopeTokens"),
    DEFAULT_CONFIG.envelopeTokens
  );
  const deltaVarTokens = parsePositiveInt(
    pick(options.deltaVarTokens, process.env.NOOA_CTX_DELTA_VAR_TOKENS, "deltaVarTokens"),
    DEFAULT_CONFIG.deltaVarTokens
  );
  const ttlSeconds = parsePositiveInt(
    pick(options.ttlSeconds, process.env.NOOA_CTX_TTL_SECONDS, "ttlSeconds"),
    DEFAULT_CONFIG.ttlSeconds
  );
  const envTtlRaw = typeof process.env.NOOA_CTX_TTL_SECONDS === "string"
    ? process.env.NOOA_CTX_TTL_SECONDS.trim()
    : "";
  let ttlMode = DEFAULT_CONFIG.ttlMode;
  if (options.ttlMode === "auto" || options.ttlMode === "manual") {
    ttlMode = options.ttlMode;
  } else if (options.ttlSeconds !== undefined) {
    ttlMode = "manual";
  } else if (envTtlRaw) {
    if (envTtlRaw.toLowerCase() === "auto") {
      ttlMode = "auto";
    } else if (parsePositiveInt(envTtlRaw, null) !== null) {
      ttlMode = "manual";
    }
  } else if (sessionCfg?.ttlMode === "auto" || sessionCfg?.ttlMode === "manual") {
    ttlMode = sessionCfg.ttlMode;
  } else if (fileCfg.ttlMode === "auto" || fileCfg.ttlMode === "manual") {
    ttlMode = fileCfg.ttlMode;
  }
  const cooldownTurns = Math.max(
    1,
    parsePositiveInt(
      pick(options.cooldownTurns, process.env.NOOA_CTX_COOLDOWN_TURNS, "cooldownTurns"),
      DEFAULT_CONFIG.cooldownTurns
    )
  );
  const maxRetries = parseNonNegativeInt(
    pick(options.maxRetries, process.env.NOOA_CTX_MAX_RETRIES, "maxRetries"),
    DEFAULT_CONFIG.maxRetries
  );
  const toolVelocityTokens = parseNonNegativeInt(
    pick(options.toolVelocityTokens, process.env.NOOA_CTX_TOOL_VELOCITY_TOKENS, "toolVelocityTokens"),
    DEFAULT_CONFIG.toolVelocityTokens
  );
  const dupReclaimTokens = parseNonNegativeInt(
    pick(options.dupReclaimTokens, process.env.NOOA_CTX_DUP_RECLAIM_TOKENS, "dupReclaimTokens"),
    DEFAULT_CONFIG.dupReclaimTokens
  );
  const minColdReclaimTokens = parseNonNegativeInt(
    pick(options.minColdReclaimTokens, process.env.NOOA_CTX_MIN_COLD_RECLAIM_TOKENS, "minColdReclaimTokens"),
    DEFAULT_CONFIG.minColdReclaimTokens
  );
  const rawWatermark = parsePositiveInt(
    pick(options.cacheHitWatermarkPct, process.env.NOOA_CTX_CACHE_HIT_WATERMARK_PCT, "cacheHitWatermarkPct"),
    DEFAULT_CONFIG.cacheHitWatermarkPct
  );
  const cacheHitWatermarkPct = Math.max(1, Math.min(100, rawWatermark));
  const paused = parseBoolean(
    pick(options.paused, process.env.NOOA_CTX_PAUSED, "paused"),
    DEFAULT_CONFIG.paused
  );
  const autoArchiveOnRelay = parseBoolean(
    options.autoArchiveOnRelay ?? process.env.NOOA_CTX_AUTO_ARCHIVE_ON_RELAY ?? fileCfg.autoArchiveOnRelay,
    DEFAULT_CONFIG.autoArchiveOnRelay
  );
  const autoCompactEnabled = parseBoolean(
    pick(options.autoCompactEnabled, process.env.NOOA_CTX_AUTO_COMPACT, "autoCompactEnabled"),
    DEFAULT_CONFIG.autoCompactEnabled
  );
  const rawAutoCompactMode = pick(options.autoCompactMode, process.env.NOOA_CTX_AUTO_COMPACT_MODE, "autoCompactMode");
  const autoCompactMode = rawAutoCompactMode === "auto" || rawAutoCompactMode === "manual"
    ? rawAutoCompactMode
    : DEFAULT_CONFIG.autoCompactMode;
  const rawAutoCompactProfile = pick(options.autoCompactProfile, process.env.NOOA_CTX_AUTO_COMPACT_PROFILE, "autoCompactProfile");
  const autoCompactProfile = ["aggressive", "balanced", "conservative"].includes(rawAutoCompactProfile)
    ? rawAutoCompactProfile
    : DEFAULT_CONFIG.autoCompactProfile;
  const autoCompactMinTurns = Math.max(
    1,
    Math.min(
      100,
      parsePositiveInt(
        pick(options.autoCompactMinTurns, process.env.NOOA_CTX_AUTO_COMPACT_MIN_TURNS, "autoCompactMinTurns"),
        DEFAULT_CONFIG.autoCompactMinTurns
      )
    )
  );
  const autoCompactMaxIdleSec = Math.max(
    60,
    Math.min(
      86400,
      parsePositiveInt(
        pick(options.autoCompactMaxIdleSec, process.env.NOOA_CTX_AUTO_COMPACT_MAX_IDLE_SEC, "autoCompactMaxIdleSec"),
        DEFAULT_CONFIG.autoCompactMaxIdleSec
      )
    )
  );
  const autoCompactMaxCount = Math.max(
    1,
    Math.min(
      20,
      parsePositiveInt(
        pick(options.autoCompactMaxCount, process.env.NOOA_CTX_AUTO_COMPACT_MAX_COUNT, "autoCompactMaxCount"),
        DEFAULT_CONFIG.autoCompactMaxCount
      )
    )
  );
  const rawLang = pick(options.lang, process.env.NOOA_CTX_LANG, "lang");
  const lang = rawLang === "zh" || rawLang === "en" ? rawLang : null;

  const resolved = {
    ...DEFAULT_CONFIG,
    modelWindowTokens,
    minActiveTokens,
    envelopeTokens,
    deltaVarTokens,
    ttlMode,
    ttlSeconds,
    cooldownTurns,
    maxRetries,
    toolVelocityTokens,
    dupReclaimTokens,
    minColdReclaimTokens,
    cacheHitWatermarkPct,
    paused,
    autoArchiveOnRelay,
    autoCompactEnabled,
    autoCompactMode,
    autoCompactProfile,
    autoCompactMinTurns,
    autoCompactMaxIdleSec,
    autoCompactMaxCount,
    lang,
    configPath: cfgPath,
    conversationId,
    scope: sessionCfg ? "session" : "global",
    hasSessionOverride: Boolean(sessionCfg)
  };
  resolved.preset = detectConfigPreset(resolved);
  return resolved;
}

function applyConfigPatchFields(target, patch, { isSession = false } = {}) {
  if (typeof patch.preset === "string" && CONFIG_PRESETS[patch.preset]) {
    const p = CONFIG_PRESETS[patch.preset];
    for (const k of PRESET_KEYS) {
      target[k] = p[k];
    }
  }

  if (patch.minActiveTokens !== undefined) {
    const n = Number.parseInt(String(patch.minActiveTokens), 10);
    if (Number.isFinite(n) && n >= 0) target.minActiveTokens = n;
  }
  if (patch.envelopeTokens !== undefined) {
    const n = Number.parseInt(String(patch.envelopeTokens), 10);
    if (Number.isFinite(n) && n >= 0) target.envelopeTokens = n;
  }
  if (patch.modelWindowTokens !== undefined) {
    const n = Number.parseInt(String(patch.modelWindowTokens), 10);
    if (Number.isFinite(n) && n >= 32000) target.modelWindowTokens = n;
  }
  if (patch.deltaVarTokens !== undefined) {
    const n = Number.parseInt(String(patch.deltaVarTokens), 10);
    if (Number.isFinite(n) && n >= 5000) target.deltaVarTokens = n;
  }
  if (patch.toolVelocityTokens !== undefined) {
    const n = Number.parseInt(String(patch.toolVelocityTokens), 10);
    if (Number.isFinite(n) && n >= 0) target.toolVelocityTokens = n;
  }
  if (patch.dupReclaimTokens !== undefined) {
    const n = Number.parseInt(String(patch.dupReclaimTokens), 10);
    if (Number.isFinite(n) && n >= 0) target.dupReclaimTokens = n;
  }
  if (patch.minColdReclaimTokens !== undefined) {
    const n = Number.parseInt(String(patch.minColdReclaimTokens), 10);
    if (Number.isFinite(n) && n >= 0) target.minColdReclaimTokens = n;
  }
  if (patch.cacheHitWatermarkPct !== undefined) {
    const n = Number.parseInt(String(patch.cacheHitWatermarkPct), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 100) target.cacheHitWatermarkPct = n;
  }
  if (patch.ttlMode === "auto" || patch.ttlMode === "manual") {
    target.ttlMode = patch.ttlMode;
  }
  if (patch.ttlSeconds !== undefined) {
    const n = Number.parseInt(String(patch.ttlSeconds), 10);
    if (Number.isFinite(n) && n >= 60) {
      target.ttlSeconds = n;
      if (patch.ttlMode === undefined && patch.preset === undefined) {
        target.ttlMode = "manual";
      }
    }
  }
  if (patch.cooldownTurns !== undefined) {
    const n = Number.parseInt(String(patch.cooldownTurns), 10);
    if (Number.isFinite(n) && n >= 2 && n <= 30) target.cooldownTurns = n;
  }
  if (patch.maxRetries !== undefined) {
    const n = Number.parseInt(String(patch.maxRetries), 10);
    if (Number.isFinite(n) && n >= 0 && n <= 5) target.maxRetries = n;
  }
  if (patch.paused !== undefined) {
    target.paused = parseBoolean(patch.paused, false);
  }
  if (!isSession && patch.autoArchiveOnRelay !== undefined) {
    target.autoArchiveOnRelay = parseBoolean(patch.autoArchiveOnRelay, false);
  }
  if (isSession) {
    delete target.autoArchiveOnRelay;
  }
  if (patch.autoCompactEnabled !== undefined) {
    target.autoCompactEnabled = parseBoolean(patch.autoCompactEnabled, false);
  }
  if (patch.autoCompactMode === "auto" || patch.autoCompactMode === "manual") {
    target.autoCompactMode = patch.autoCompactMode;
  }
  if (["aggressive", "balanced", "conservative"].includes(patch.autoCompactProfile)) {
    target.autoCompactProfile = patch.autoCompactProfile;
  }
  if (patch.autoCompactMinTurns !== undefined) {
    const n = Number.parseInt(String(patch.autoCompactMinTurns), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 100) target.autoCompactMinTurns = n;
  }
  if (patch.autoCompactMaxIdleSec !== undefined) {
    const n = Number.parseInt(String(patch.autoCompactMaxIdleSec), 10);
    if (Number.isFinite(n) && n >= 60 && n <= 86400) target.autoCompactMaxIdleSec = n;
  }
  if (patch.autoCompactMaxCount !== undefined) {
    const n = Number.parseInt(String(patch.autoCompactMaxCount), 10);
    if (Number.isFinite(n) && n >= 1 && n <= 20) target.autoCompactMaxCount = n;
  }
  if (patch.lang === "zh" || patch.lang === "en") {
    target.lang = patch.lang;
  }

  delete target.id;
  delete target.labelZh;
  delete target.labelEn;
  delete target.descZh;
  delete target.descEn;
  target.updatedAt = new Date().toISOString();
}

export function saveNooaConfig(patch = {}, options = {}) {
  const dbPath = options.dbPath ?? getDefaultDbPath();
  const cfgPath = options.configPath ?? getConfigFilePath(dbPath);
  const rawCid = patch.conversationId ?? options.conversationId ?? "";
  const conversationId = typeof rawCid === "string" && rawCid.trim() ? rawCid.trim() : null;
  const scope = patch.scope === "session" && conversationId ? "session" : "global";

  if (!cfgPath) {
    return loadNooaConfig({ ...options, ...patch, conversationId: conversationId || undefined });
  }

  let current = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (parsed && typeof parsed === "object") current = parsed;
    } catch {}
  }

  const existingSessions =
    current.sessions && typeof current.sessions === "object" ? { ...current.sessions } : {};

  let next;
  if (scope === "session") {
    next = { ...current, sessions: existingSessions };
    if (patch.clearSessionOverride || patch.reset) {
      delete next.sessions[conversationId];
    } else {
      const baseSession =
        existingSessions[conversationId] && typeof existingSessions[conversationId] === "object"
          ? { ...existingSessions[conversationId] }
          : {};
      applyConfigPatchFields(baseSession, patch, { isSession: true });
      next.sessions[conversationId] = baseSession;
    }
    if (Object.keys(next.sessions).length === 0) {
      delete next.sessions;
    }
    next.updatedAt = new Date().toISOString();
  } else {
    next = patch.reset ? { ...CONFIG_PRESETS.balanced } : { ...current };
    if (Object.keys(existingSessions).length > 0) {
      next.sessions = existingSessions;
    }
    applyConfigPatchFields(next, patch);
  }

  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  return loadNooaConfig({ dbPath, configPath: cfgPath, conversationId: conversationId || undefined });
}
