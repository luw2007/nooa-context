import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAutoCompactRunner } from "./auto-compact-runner.mjs";
import {
  buildCategoryItemsPage,
  buildRecoveryPackMarkdown,
  buildRequestBreakdown,
  buildSessionTelemetry,
  getStepFullContent
} from "../../lib/breakdown.mjs";
import { CONFIG_PRESETS, loadNooaConfig, saveNooaConfig } from "../../lib/config.mjs";
import { buildCompactCommand } from "../../lib/context-prompts.mjs";
import { buildGlobalOverview, normalizeGlobalRange } from "../../lib/global-stats.mjs";
import { archiveConversation, extractConversationTitle, formatRelayTitle, resolveRelayScope, startRelayBridgeWatcher } from "../../lib/relay.mjs";
import { NooaContextStore } from "../../lib/store.mjs";
import { listLocalConversations, resolveFullTranscriptPath, resolveTranscriptPath } from "../../lib/transcript.mjs";
import { buildModelTtlIndex, getTtlCachePath } from "../../lib/ttl-estimator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(__dirname, "index.html");
const LOGO_FILE = path.resolve(__dirname, "../../assets/logo.svg");
const UI_ASSETS = Object.freeze({
  "/ui/base.css": { file: "ui/base.css", contentType: "text/css; charset=utf-8" },
  "/ui/components.css": { file: "ui/components.css", contentType: "text/css; charset=utf-8" },
  "/ui/core.js": { file: "ui/core.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/conv-picker.js": { file: "ui/conv-picker.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/settings-modal.js": { file: "ui/settings-modal.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/hero.js": { file: "ui/hero.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/chart.js": { file: "ui/chart.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/modal-and-list.js": { file: "ui/modal-and-list.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/request-panel.js": { file: "ui/request-panel.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/global-view.js": { file: "ui/global-view.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/global-and-app.js": { file: "ui/global-and-app.js", contentType: "application/javascript; charset=utf-8" }
});
const store = new NooaContextStore();
const autoCompactRunner = createAutoCompactRunner({
  store,
  fetchLsInteractiveConversations: () => fetchLsInteractiveConversations(),
  onStateChanged: () => {
    conversationsCache.expiresAt = 0;
  }
});

const UI_EVENT_LONG_POLL_MS = 15_000;
const UI_EVENT_FRESH_MS = 30_000;
let uiEventSeq = 0;
let latestUiEvent = null;
const uiEventWaiters = new Set();

function emitUiEvent(event) {
  uiEventSeq += 1;
  latestUiEvent = { ...event, seq: uiEventSeq, createdAt: Date.now() };
  const hadWaiters = uiEventWaiters.size > 0;
  for (const waiter of [...uiEventWaiters]) {
    waiter.resolve({ seq: uiEventSeq, event: latestUiEvent });
  }
  uiEventWaiters.clear();
  return hadWaiters;
}

function clearUiEventWaiters() {
  for (const waiter of [...uiEventWaiters]) {
    waiter.resolve({ seq: uiEventSeq, event: null });
  }
  uiEventWaiters.clear();
}

function handleUiEvents(query = {}) {
  if (query?.init === "1" || query?.since === undefined) {
    return Promise.resolve({ seq: uiEventSeq, event: null });
  }
  const since = Number.parseInt(String(query.since ?? "0"), 10) || 0;
  if (
    latestUiEvent &&
    latestUiEvent.seq > since &&
    Date.now() - latestUiEvent.createdAt <= UI_EVENT_FRESH_MS
  ) {
    return Promise.resolve({ seq: uiEventSeq, event: latestUiEvent });
  }
  const timeoutMs = Math.min(
    30_000,
    Math.max(50, Number.parseInt(String(query?.timeoutMs ?? UI_EVENT_LONG_POLL_MS), 10) || UI_EVENT_LONG_POLL_MS)
  );
  return new Promise((resolve) => {
    const waiter = {
      resolve(payload) {
        clearTimeout(timer);
        uiEventWaiters.delete(waiter);
        resolve(payload);
      }
    };
    const timer = setTimeout(() => {
      waiter.resolve({ seq: uiEventSeq, event: null });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    uiEventWaiters.add(waiter);
  });
}

function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(String(val ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const NO_STORE_HEADERS = Object.freeze({ "Cache-Control": "no-store" });

function getHtml() {
  let html = fs.readFileSync(HTML_FILE, "utf8");
  for (const [route, meta] of Object.entries(UI_ASSETS)) {
    try {
      const mtime = Math.floor(fs.statSync(path.join(__dirname, meta.file)).mtimeMs);
      html = html.replaceAll(`"${route}"`, `"${route}?v=${mtime}"`);
    } catch {}
  }
  return html;
}

function getLogoSvg() {
  return fs.existsSync(LOGO_FILE) ? fs.readFileSync(LOGO_FILE, "utf8") : "";
}

function resolveTargetConversation(query = {}, hostConversationId = null) {
  const explicit = typeof query.conversationId === "string" ? query.conversationId.trim() : "";
  if (explicit) {
    return { conversationId: explicit, transcriptPath: resolveTranscriptPath({ conversationId: explicit }) };
  }

  if (hostConversationId) {
    return {
      conversationId: hostConversationId,
      transcriptPath: resolveTranscriptPath({ conversationId: hostConversationId })
    };
  }

  const recent = listLocalConversations({ limit: 20 });
  const primary = recent.find((c) => !c.isSubagent) || recent[0];
  if (primary) {
    return { conversationId: primary.conversationId, transcriptPath: primary.transcriptPath };
  }
  return { conversationId: "default", transcriptPath: null };
}

const LS_CONVERSATIONS_CACHE_TTL_MS = 60_000;
const LS_CONVERSATIONS_COOLDOWN_MS = 60_000;
const LS_CONVERSATIONS_TIMEOUT_MS = 5_000;
const lsConversationsCache = {
  data: null,
  expiresAt: 0,
  cooldownUntil: 0,
  inFlight: null
};

async function fetchLsInteractiveConversations() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return [];

  const now = Date.now();
  if (lsConversationsCache.data !== null && now < lsConversationsCache.expiresAt) {
    return lsConversationsCache.data;
  }
  if (now < lsConversationsCache.cooldownUntil) {
    return lsConversationsCache.data || [];
  }
  if (lsConversationsCache.inFlight) {
    return lsConversationsCache.inFlight;
  }

  lsConversationsCache.inFlight = (async () => {
    try {
      const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf
        },
        body: JSON.stringify({ pageSize: 40, parentConversationId: "", includeArchived: false }),
        signal: AbortSignal.timeout(LS_CONVERSATIONS_TIMEOUT_MS)
      });
      if (!res.ok) {
        lsConversationsCache.cooldownUntil = Date.now() + LS_CONVERSATIONS_COOLDOWN_MS;
        return lsConversationsCache.data || [];
      }
      const data = await res.json();
      const list = Array.isArray(data?.conversations) ? data.conversations : [];
      lsConversationsCache.data = list;
      lsConversationsCache.expiresAt = Date.now() + LS_CONVERSATIONS_CACHE_TTL_MS;
      lsConversationsCache.cooldownUntil = 0;
      return list;
    } catch {
      lsConversationsCache.cooldownUntil = Date.now() + LS_CONVERSATIONS_COOLDOWN_MS;
      return lsConversationsCache.data || [];
    } finally {
      lsConversationsCache.inFlight = null;
    }
  })();

  return lsConversationsCache.inFlight;
}

function computeSessionAlert({ telemetry, signalState, autoCompact = null }) {
  if (!telemetry || !telemetry.found) return null;
  const s = telemetry.summary || {};
  const turns = telemetry.turns || [];
  const lastTurn = turns[turns.length - 1];
  const reasons = [];
  const reasonsEn = [];

  if (lastTurn?.isCacheBreak) {
    const rawReason = lastTurn.breakReason || "prefix_reset";
    const zhReason =
      rawReason === "ttl_expired"
        ? "缓存已过期"
        : rawReason === "model_switch"
          ? "模型切换"
          : "前缀失效";
    const enReason =
      rawReason === "ttl_expired"
        ? "TTL expired"
        : rawReason === "model_switch"
          ? "model switch"
          : "prefix reset";
    reasons.push(`缓存断档（${zhReason}）`);
    reasonsEn.push(`Cache break (${enReason})`);
  }
  const lastTrack = (s.tracks || []).find((tr) => tr.lastTurnIndex === lastTurn?.turnIndex) ||
    (s.tracks || []).find((tr) => (s.sessionMode === "orchestrator" ? tr.role === lastTurn?.role : tr.model === lastTurn?.model));
  const ttlSec = lastTrack?.ttlSeconds || telemetry.thresholds?.ttlSeconds || 300;
  const idleExpiredNow = (lastTrack?.idleSecondsNow ?? s.idleSecondsNow ?? 0) >= ttlSec;
  if (
    s.totalTurns >= 2 &&
    !idleExpiredNow &&
    lastTurn &&
    !lastTurn.isCacheBreak &&
    !lastTurn.isTrackFirstTurn &&
    lastTurn.hitPct < 60 &&
    (lastTurn.prefixRetentionPct === null || lastTurn.prefixRetentionPct < 60)
  ) {
    reasons.push(`缓存命中率低（${lastTurn.hitPct}%）`);
    reasonsEn.push(`Low cache hit (${lastTurn.hitPct}%)`);
  }
  if (s.regime?.envelopeExceeded) {
    reasons.push("已超软提醒线");
    reasonsEn.push("Over soft notice");
  }
  if ((signalState?.consecutiveUnacked || 0) >= 1) {
    reasons.push(`提醒未响应（${signalState.consecutiveUnacked} 次）`);
    reasonsEn.push(`Unacknowledged signal (${signalState.consecutiveUnacked}x)`);
  }
  if (autoCompact?.circuitOpen) {
    const cReasonZh =
      autoCompact.circuitReason === "max_count"
        ? "已达自动压缩上限，需人工介入"
        : autoCompact.circuitReason === "low_reduction"
          ? "自动压缩收益不足，建议新开对话"
          : "自动压缩连续失败，已熔断";
    const cReasonEn =
      autoCompact.circuitReason === "max_count"
        ? "Auto-compact limit reached (manual check)"
        : autoCompact.circuitReason === "low_reduction"
          ? "Low auto-compact reduction (relay advised)"
          : "Auto-compact failures (circuit open)";
    reasons.push(cReasonZh);
    reasonsEn.push(cReasonEn);
  }

  return reasons.length > 0 ? { level: "warn", reasons, reasonsEn } : null;
}

function attachConversationMeta(list) {
  const maxInspect = 30;
  let ttlIndex = null;
  try {
    ttlIndex = buildModelTtlIndex({ conversations: list, cachePath: getTtlCachePath(store.dbPath) });
  } catch {}
  return list.map((item, idx) => {
    const cid = item.conversationId;
    let hasSessionOverride = false;
    let alert = null;
    let totalMissTokens = 0;
    try {
      const cfg = loadNooaConfig({ conversationId: cid });
      hasSessionOverride = Boolean(cfg.hasSessionOverride);
      if (idx < maxInspect && item.transcriptPath) {
        const signalState = store.getSignalState(cid);
        const telemetry = buildSessionTelemetry(item.transcriptPath, {
          config: cfg,
          signalState,
          ttlIndex,
          dbPath: store.dbPath
        });
        const autoCompact = autoCompactRunner.evaluateSession({
          conversationId: cid,
          transcriptPath: item.transcriptPath,
          cfg,
          telemetry,
          lsItem: item
        });
        alert = computeSessionAlert({ telemetry, signalState, autoCompact });
        totalMissTokens = telemetry.summary?.totalMissTokens || 0;
      }
    } catch {}
    return {
      ...item,
      hasSessionOverride,
      totalMissTokens,
      alert
    };
  });
}

const CONVERSATIONS_RESPONSE_CACHE_TTL_MS = 4_000;
const conversationsCache = {
  conversations: null,
  expiresAt: 0,
  inFlight: null
};

async function computeConversationsList() {
  const localList = listLocalConversations({ limit: 60 });
  const localById = new Map(localList.map((c) => [c.conversationId, c]));
  const lsList = await fetchLsInteractiveConversations();

  if (lsList.length === 0) {
    return attachConversationMeta(localList);
  }

  const merged = [];
  const seen = new Set();
  for (const item of lsList) {
    const cid = item?.id;
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    const local = localById.get(cid);
    const rawTitle = String(extractConversationTitle(item) || local?.title || cid.slice(0, 12)).replace(/\s+/g, " ").trim();
    const title = rawTitle.length > 64 ? `${rawTitle.slice(0, 64)}...` : rawTitle;
    merged.push({
      conversationId: cid,
      product: local?.product || "antigravity",
      transcriptPath: local?.transcriptPath || null,
      updatedAt: local?.updatedAt || item?.metadata?.createTime || new Date().toISOString(),
      fileBytes: local?.fileBytes || 0,
      isSubagent: false,
      title
    });
  }

  for (const local of localList) {
    if (!seen.has(local.conversationId)) {
      merged.push(local);
    }
  }

  merged.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
  return attachConversationMeta(merged.slice(0, 60));
}

async function handleConversations(hostConversationId = null) {
  const now = Date.now();
  if (conversationsCache.conversations !== null && now < conversationsCache.expiresAt) {
    return {
      hostConversationId: hostConversationId || null,
      conversations: conversationsCache.conversations
    };
  }
  if (!conversationsCache.inFlight) {
    conversationsCache.inFlight = (async () => {
      try {
        const conversations = await computeConversationsList();
        conversationsCache.conversations = conversations;
        conversationsCache.expiresAt = Date.now() + CONVERSATIONS_RESPONSE_CACHE_TTL_MS;
        return conversations;
      } finally {
        conversationsCache.inFlight = null;
      }
    })();
  }
  const conversations = await conversationsCache.inFlight;
  return {
    hostConversationId: hostConversationId || null,
    conversations
  };
}

function serializePublicConfig(cfg) {
  return {
    preset: cfg.preset || "balanced",
    scope: cfg.scope || "global",
    hasSessionOverride: Boolean(cfg.hasSessionOverride),
    conversationId: cfg.conversationId || null,
    modelWindowTokens: cfg.modelWindowTokens,
    minActiveTokens: cfg.minActiveTokens,
    envelopeTokens: cfg.envelopeTokens,
    deltaVarTokens: cfg.deltaVarTokens,
    toolVelocityTokens: cfg.toolVelocityTokens,
    dupReclaimTokens: cfg.dupReclaimTokens,
    minColdReclaimTokens: cfg.minColdReclaimTokens,
    cacheHitWatermarkPct: cfg.cacheHitWatermarkPct,
    ttlMode: cfg.ttlMode || "auto",
    ttlSeconds: cfg.ttlSeconds,
    cooldownTurns: cfg.cooldownTurns,
    maxRetries: cfg.maxRetries,
    paused: Boolean(cfg.paused),
    autoArchiveOnRelay: Boolean(cfg.autoArchiveOnRelay),
    autoCompactEnabled: Boolean(cfg.autoCompactEnabled),
    autoCompactMode: cfg.autoCompactMode,
    autoCompactProfile: cfg.autoCompactProfile,
    autoCompactMinTurns: cfg.autoCompactMinTurns,
    autoCompactMaxIdleSec: cfg.autoCompactMaxIdleSec,
    autoCompactMaxCount: cfg.autoCompactMaxCount,
    lang: cfg.lang || null
  };
}

function handleSession(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const cfg = loadNooaConfig({ conversationId });

  let watermark = { conversationId, lastTier: 0, lastActiveTokens: 0, updatedAt: null };
  let signalState = null;
  let archives = [];
  let latestCheckpoint = null;
  let authoredCheckpoint = null;
  try {
    watermark = store.getWatermark(conversationId);
    signalState = store.getSignalState(conversationId);
    archives = store.listArchives({ conversationId, limit: 20 });
    latestCheckpoint = store.getLatestCheckpoint(conversationId);
    authoredCheckpoint = store.getLatestCheckpoint(conversationId, { authoredOnly: true });
  } catch {}

  const telemetry = buildSessionTelemetry(transcriptPath, { config: cfg, signalState, dbPath: store.dbPath });
  const fullTranscriptPath = telemetry.transcriptPath || resolveFullTranscriptPath(transcriptPath) || transcriptPath || null;
  const autoCompact = autoCompactRunner.evaluateSession({
    conversationId,
    transcriptPath,
    cfg,
    telemetry
  });
  const alert = computeSessionAlert({ telemetry, signalState, autoCompact });

  return {
    conversationId,
    hostConversationId: hostConversationId || null,
    alert,
    ...telemetry,
    nooa: {
      watermark,
      signalState,
      config: serializePublicConfig(cfg),
      presets: Object.values(CONFIG_PRESETS),
      autoCompact,
      archives,
      latestCheckpoint,
      compactCommand: {
        en: buildCompactCommand({
          archives,
          checkpointId: authoredCheckpoint?.id,
          transcriptPath: fullTranscriptPath,
          lang: "en"
        }),
        zh: buildCompactCommand({
          archives,
          checkpointId: authoredCheckpoint?.id,
          transcriptPath: fullTranscriptPath,
          lang: "zh"
        })
      }
    }
  };
}

function handleRequest(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const cfg = loadNooaConfig({ conversationId });
  const turn = query.turn ? Number.parseInt(String(query.turn), 10) : undefined;
  return {
    conversationId,
    ...buildRequestBreakdown(transcriptPath, turn, { config: cfg })
  };
}

function handleGetConfig(query = {}, hostConversationId = null) {
  const isGlobalScope = query?.scope === "global";
  const cid = isGlobalScope
    ? undefined
    : (typeof query?.conversationId === "string" && query.conversationId.trim()) ||
      hostConversationId ||
      undefined;
  const cfg = loadNooaConfig({ conversationId: cid });
  return {
    ...serializePublicConfig(cfg),
    presets: Object.values(CONFIG_PRESETS)
  };
}

function handlePostConfig(body = {}, hostConversationId = null) {
  const cid =
    (typeof body?.conversationId === "string" && body.conversationId.trim()) ||
    hostConversationId ||
    undefined;
  const saved = saveNooaConfig(body || {}, { conversationId: cid });
  conversationsCache.expiresAt = 0;
  return {
    ok: true,
    config: serializePublicConfig(saved),
    presets: Object.values(CONFIG_PRESETS)
  };
}

function handleRecoveryPack(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const cfg = loadNooaConfig({ conversationId });
  const signalState = store.getSignalState(conversationId);
  const telemetry = buildSessionTelemetry(transcriptPath, { config: cfg, signalState, dbPath: store.dbPath });
  const archives = store.listArchivesAsc(conversationId);
  const latestCheckpoint = store.getLatestCheckpoint(conversationId, { authoredOnly: true });
  const markdown = buildRecoveryPackMarkdown({
    conversationId,
    transcriptPath,
    archives,
    latestCheckpoint,
    activeTokens: telemetry.summary.activeContextTokens,
    reason: "Sidecar zero-inference LSM recovery pack"
  });
  return {
    conversationId,
    archiveCount: archives.length,
    markdown
  };
}

async function handleRelay(body = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(body || {}, hostConversationId);
  const pack =
    typeof body?.packMarkdown === "string" && body.packMarkdown.trim()
      ? {
          conversationId,
          archiveCount: store.listArchivesAsc(conversationId).length,
          markdown: body.packMarkdown
        }
      : handleRecoveryPack({ conversationId }, hostConversationId);
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      reason: "standalone_mode",
      markdown: pack.markdown
    };
  }
  const scope = await resolveRelayScope(lsAddress, csrfToken, conversationId);
  const cachedConv = Array.isArray(conversationsCache.conversations)
    ? conversationsCache.conversations.find((c) => c.conversationId === conversationId)
    : null;
  const fallbackTitle =
    (typeof body?.title === "string" && body.title.trim()) ||
    cachedConv?.title ||
    listLocalConversations({ limit: 30 }).find((c) => c.conversationId === conversationId)?.title ||
    "";
  const reqBody = {
    title: formatRelayTitle(scope.title, fallbackTitle),
    tags: ["nooa-context-relay"],
    prompt: [{ text: pack.markdown }]
  };
  if (scope.projectId) {
    reqBody.projectId = scope.projectId;
    if (scope.environmentId) {
      reqBody.environmentId = scope.environmentId;
    }
  }
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(4000)
    });
    if (!res.ok) {
      const txt = await res.text();
      return { ok: false, reason: `HTTP ${res.status}: ${txt.slice(0, 160)}`, markdown: pack.markdown };
    }
    const data = await res.json();
    const newId = data?.conversation?.id || null;
    let archivedSource = false;
    if (newId) {
      const cfg = loadNooaConfig({ conversationId });
      if (cfg.autoArchiveOnRelay) {
        archivedSource = await archiveConversation(lsAddress, csrfToken, scope.resolvedConversationId || conversationId);
        if (archivedSource) {
          conversationsCache.expiresAt = 0;
        }
      }
      try {
        store.saveCheckpoint({
          conversationId,
          goal: `Sidecar Zero-Inference Relay (${pack.archiveCount} LSM archives merged)`,
          payload: {
            goal: `Sidecar Zero-Inference Relay from ${conversationId}`,
            archive_tags: store.listArchivesAsc(conversationId).map((a) => a.tag),
            next_action: "Continue seamlessly from the LSM recovery pack in the new relay conversation."
          },
          relayConversationId: newId
        });
        const telemetry = buildSessionTelemetry(transcriptPath);
        store.recordSignalAck(conversationId, telemetry.summary.variableTokens);
      } catch {}
    }
    return { ok: Boolean(newId), conversationId: newId, archivedSource, markdown: pack.markdown };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err), markdown: pack.markdown };
  }
}

function handleGlobal(query = {}) {
  const range = normalizeGlobalRange(query?.range, "7d");
  return buildGlobalOverview({ store, limit: 100, range });
}

function handleItems(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  return {
    conversationId,
    ...buildCategoryItemsPage(transcriptPath, {
      turnNumber: query.turn ? Number.parseInt(String(query.turn), 10) : undefined,
      category: typeof query.category === "string" && query.category ? query.category : "all",
      toolName: typeof query.toolName === "string" && query.toolName ? query.toolName : null,
      q: typeof query.q === "string" ? query.q : "",
      sort: query.sort === "step" ? "step" : "tokens",
      page: query.page ? Number.parseInt(String(query.page), 10) : 1,
      pageSize: query.pageSize ? Number.parseInt(String(query.pageSize), 10) : 12,
      lang: query.lang === "zh" ? "zh" : "en"
    })
  };
}

function handleStep(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const stepIndex = query.stepIndex !== undefined ? Number.parseInt(String(query.stepIndex), 10) : -1;
  const rowSeq = query.rowSeq !== undefined ? Number.parseInt(String(query.rowSeq), 10) : undefined;
  return {
    conversationId,
    ...getStepFullContent(transcriptPath, stepIndex, {
      rowSeq,
      offset: query.offset ? Number.parseInt(String(query.offset), 10) : 0,
      limit: query.limit ? Number.parseInt(String(query.limit), 10) : 8192
    })
  };
}

async function loadSidecarSdk() {
  const candidates = [
    process.env.ANTIGRAVITY_APP_DATA_DIR &&
      path.join(process.env.ANTIGRAVITY_APP_DATA_DIR, "lib", "node_modules", "sidecar_sdk", "index.mjs"),
    path.join(os.homedir(), ".gemini", "antigravity", "lib", "node_modules", "sidecar_sdk", "index.mjs"),
    path.join(os.homedir(), ".gemini", "config", "node_modules", "sidecar_sdk", "index.mjs")
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      try {
        const mod = await import(pathToFileURL(candidate).href);
        if (mod?.SidecarApp) return { SidecarApp: mod.SidecarApp, Response: mod.Response || null };
      } catch {}
    }
  }

  try {
    const mod = await import("sidecar_sdk");
    if (mod?.SidecarApp) return { SidecarApp: mod.SidecarApp, Response: mod.Response || null };
  } catch {}

  return { SidecarApp: null, Response: null };
}

const { SidecarApp, Response: SidecarResponse } = await loadSidecarSdk();
const isSidecarEnv = Boolean(
  process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT &&
    SidecarApp
);

if (isSidecarEnv) {
  const app = new SidecarApp();
  app.page("/", () =>
    SidecarResponse ? new SidecarResponse(getHtml(), { contentType: "text/html; charset=utf-8", headers: NO_STORE_HEADERS }) : getHtml()
  );
  app.page("/global", () =>
    SidecarResponse ? new SidecarResponse(getHtml(), { contentType: "text/html; charset=utf-8", headers: NO_STORE_HEADERS }) : getHtml()
  );
  app.page("/logo.svg", () =>
    SidecarResponse ? new SidecarResponse(getLogoSvg(), { contentType: "image/svg+xml; charset=utf-8" }) : getLogoSvg()
  );
  for (const [route, meta] of Object.entries(UI_ASSETS)) {
    app.page(route, () => {
      const body = fs.readFileSync(path.join(__dirname, meta.file), "utf8");
      return SidecarResponse
        ? new SidecarResponse(body, { contentType: meta.contentType, headers: NO_STORE_HEADERS })
        : body;
    });
  }
  app.api("/api/conversations", () => handleConversations(app.config?.conversationId), "GET");
  app.api("/api/session", (data) => handleSession(data, app.config?.conversationId), "GET");
  app.api("/api/request", (data) => handleRequest(data, app.config?.conversationId), "GET");
  app.api("/api/global", (data) => handleGlobal(data), "GET");
  app.api("/api/items", (data) => handleItems(data, app.config?.conversationId), "GET");
  app.api("/api/step", (data) => handleStep(data, app.config?.conversationId), "GET");
  app.api("/api/config", (data) => handleGetConfig(data, app.config?.conversationId), "GET");
  app.api("/api/config", (data) => handlePostConfig(data, app.config?.conversationId), "POST");
  app.api("/api/recovery-pack", (data) => handleRecoveryPack(data, app.config?.conversationId), "GET");
  app.api("/api/relay", (data) => handleRelay(data, app.config?.conversationId), "POST");
  app.api("/api/ui-events", (data) => handleUiEvents(data), "GET");
  app.api("/api/auto-compact/reset", (data) => autoCompactRunner.handleReset(data, app.config?.conversationId), "POST");
  app.api("/api/auto-compact/trigger", (data) => autoCompactRunner.handleTrigger(data, app.config?.conversationId), "POST");
  autoCompactRunner.start(app);
  const relayBridge = startRelayBridgeWatcher({
    dbPath: store.dbPath,
    onRequest: async (req) => {
      const res = await handleRelay(req, app.config?.conversationId);
      if (res?.ok && res.conversationId) {
        const autoSwitched = emitUiEvent({
          type: "switch_conversation",
          conversationId: res.conversationId,
          sourceConversationId: req?.conversationId || ""
        });
        return { ...res, autoSwitched };
      }
      return res;
    }
  });
  process.once("SIGTERM", () => {
    clearUiEventWaiters();
    relayBridge.close();
  });
  process.once("SIGINT", () => {
    clearUiEventWaiters();
    relayBridge.close();
  });
  await app.run();
} else {
  const MAX_JSON_BODY_BYTES = 1_048_576;
  const checkStandaloneWriteGuard = (req, res, activePort) => {
    const origin = req.headers.origin;
    if (origin) {
      const allowedOrigins = new Set([`http://127.0.0.1:${activePort}`, `http://localhost:${activePort}`]);
      if (!allowedOrigins.has(origin)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden cross-origin request" }));
        return false;
      }
    }
    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    if (!contentType.startsWith("application/json")) {
      res.writeHead(415, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: "Expected Content-Type: application/json" }));
      return false;
    }
    return true;
  };

  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      let raw = "";
      let totalBytes = 0;
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        totalBytes += Buffer.byteLength(chunk, "utf8");
        if (totalBytes > MAX_JSON_BODY_BYTES) {
          req.destroy();
          reject(new Error("Payload too large"));
          return;
        }
        raw += chunk;
      });
      req.on("end", () => {
        try {
          resolve(raw.trim() ? JSON.parse(raw) : {});
        } catch {
          resolve({});
        }
      });
      req.on("error", () => resolve({}));
    });

  const port = parsePositiveInt(process.env.PORT, 8766);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/global")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...NO_STORE_HEADERS });
      res.end(getHtml());
      return;
    }
    if (req.method === "GET" && url.pathname === "/logo.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
      res.end(getLogoSvg());
      return;
    }
    const uiAsset = UI_ASSETS[url.pathname];
    if (req.method === "GET" && uiAsset) {
      res.writeHead(200, { "Content-Type": uiAsset.contentType, ...NO_STORE_HEADERS });
      res.end(fs.readFileSync(path.join(__dirname, uiAsset.file), "utf8"));
      return;
    }
    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      res.end("/* standalone */\n");
      return;
    }

    const query = Object.fromEntries(url.searchParams.entries());
    if (req.method === "GET" && url.pathname === "/api/conversations") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(await handleConversations()));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/session") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleSession(query)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/request") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleRequest(query)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/global") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleGlobal(query)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/items") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleItems(query)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/step") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleStep(query)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleGetConfig(query)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/config") {
      if (!checkStandaloneWriteGuard(req, res, port)) return;
      try {
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(handlePostConfig(body)));
      } catch {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/recovery-pack") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleRecoveryPack(query)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/relay") {
      if (!checkStandaloneWriteGuard(req, res, port)) return;
      try {
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(await handleRelay(body)));
      } catch {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/auto-compact/reset") {
      if (!checkStandaloneWriteGuard(req, res, port)) return;
      try {
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(autoCompactRunner.handleReset(body)));
      } catch {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/auto-compact/trigger") {
      if (!checkStandaloneWriteGuard(req, res, port)) return;
      try {
        const body = await readJsonBody(req);
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(await autoCompactRunner.handleTrigger(body)));
      } catch {
        res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Payload too large" }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/ui-events") {
      const payload = await handleUiEvents(query);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[nooa-context telemetry] standalone server listening at http://127.0.0.1:${port}`);
  });
}

function cleanupSidecar() {
  clearUiEventWaiters();
  autoCompactRunner.stop();
  store.close();
}
process.on("exit", cleanupSidecar);
process.on("SIGINT", () => {
  cleanupSidecar();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupSidecar();
  process.exit(0);
});
