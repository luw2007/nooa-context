import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildCategoryItemsPage,
  buildRecoveryPackMarkdown,
  buildRequestBreakdown,
  buildSessionTelemetry,
  getStepFullContent
} from "../../lib/breakdown.mjs";
import { CONFIG_PRESETS, loadNooaConfig, saveNooaConfig } from "../../lib/config.mjs";
import { buildGlobalOverview } from "../../lib/global-stats.mjs";
import { NooaContextStore } from "../../lib/store.mjs";
import { listLocalConversations, resolveTranscriptPath } from "../../lib/transcript.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(__dirname, "index.html");
const LOGO_FILE = path.resolve(__dirname, "../../assets/logo.svg");
const UI_ASSETS = Object.freeze({
  "/ui/base.css": { file: "ui/base.css", contentType: "text/css; charset=utf-8" },
  "/ui/components.css": { file: "ui/components.css", contentType: "text/css; charset=utf-8" },
  "/ui/core.js": { file: "ui/core.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/hero.js": { file: "ui/hero.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/chart.js": { file: "ui/chart.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/modal-and-list.js": { file: "ui/modal-and-list.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/request-panel.js": { file: "ui/request-panel.js", contentType: "application/javascript; charset=utf-8" },
  "/ui/global-and-app.js": { file: "ui/global-and-app.js", contentType: "application/javascript; charset=utf-8" }
});
const store = new NooaContextStore();

function parsePositiveInt(val, fallback) {
  const n = Number.parseInt(String(val ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getHtml() {
  return fs.readFileSync(HTML_FILE, "utf8");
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

async function fetchLsInteractiveConversations() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) return [];
  try {
    const res = await fetch(`http://${addr}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrf
      },
      body: JSON.stringify({ pageSize: 40, parentConversationId: "", includeArchived: false }),
      signal: AbortSignal.timeout(1200)
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.conversations) ? data.conversations : [];
  } catch {
    return [];
  }
}

function computeSessionAlert({ telemetry, signalState }) {
  if (!telemetry || !telemetry.found) return null;
  const s = telemetry.summary || {};
  const turns = telemetry.turns || [];
  const lastTurn = turns[turns.length - 1];
  const reasons = [];

  if (lastTurn?.isCacheBreak) {
    reasons.push(`缓存断档 (${lastTurn.cacheBreakReason || "prefix_reset"})`);
  }
  if (
    s.totalTurns >= 2 &&
    !s.isColdNow &&
    lastTurn &&
    typeof lastTurn.hitPct === "number" &&
    lastTurn.hitPct < 60
  ) {
    reasons.push(`缓存命中率低 (${lastTurn.hitPct}%)`);
  }
  if (s.regime?.envelopeExceeded) {
    reasons.push("已超软提醒线");
  }
  if ((signalState?.consecutiveUnacked || 0) >= 1) {
    reasons.push(`履约未确认 (${signalState.consecutiveUnacked}次)`);
  }

  return reasons.length > 0 ? { level: "warn", reasons } : null;
}

function attachConversationMeta(list) {
  const maxInspect = 30;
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
        const telemetry = buildSessionTelemetry(item.transcriptPath, { config: cfg, signalState });
        alert = computeSessionAlert({ telemetry, signalState });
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

async function handleConversations(hostConversationId = null) {
  const localList = listLocalConversations({ limit: 60 });
  const localById = new Map(localList.map((c) => [c.conversationId, c]));
  const lsList = await fetchLsInteractiveConversations();

  if (lsList.length === 0) {
    return {
      hostConversationId: hostConversationId || null,
      conversations: attachConversationMeta(localList)
    };
  }

  const merged = [];
  const seen = new Set();
  for (const item of lsList) {
    const cid = item?.id;
    if (!cid || seen.has(cid)) continue;
    seen.add(cid);
    const local = localById.get(cid);
    const rawTitle = String(item?.title || item?.state?.summary || local?.title || cid.slice(0, 12)).replace(/\s+/g, " ").trim();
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
  return {
    hostConversationId: hostConversationId || null,
    conversations: attachConversationMeta(merged.slice(0, 60))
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
    ttlSeconds: cfg.ttlSeconds,
    cooldownTurns: cfg.cooldownTurns,
    maxRetries: cfg.maxRetries
  };
}

function handleSession(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const cfg = loadNooaConfig({ conversationId });

  let watermark = { conversationId, lastTier: 0, lastActiveTokens: 0, updatedAt: null };
  let signalState = null;
  let archives = [];
  let latestCheckpoint = null;
  try {
    watermark = store.getWatermark(conversationId);
    signalState = store.getSignalState(conversationId);
    archives = store.listArchives({ conversationId, limit: 20 });
    latestCheckpoint = store.getLatestCheckpoint(conversationId);
  } catch {}

  const telemetry = buildSessionTelemetry(transcriptPath, { config: cfg, signalState });
  const alert = computeSessionAlert({ telemetry, signalState });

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
      archives,
      latestCheckpoint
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
  const cid =
    (typeof query?.conversationId === "string" && query.conversationId.trim()) ||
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
  const telemetry = buildSessionTelemetry(transcriptPath, { config: cfg, signalState });
  const archives = store.listArchivesAsc(conversationId);
  const latestCheckpoint = store.getLatestCheckpoint(conversationId);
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

async function fetchConversationScope(lsAddress, csrfToken, conversationId) {
  if (!lsAddress || !csrfToken || !conversationId) return {};
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) return {};
    const data = await res.json();
    const meta = data?.metadata || data?.conversation?.metadata || {};
    const scope = {};
    if (typeof meta.projectId === "string" && meta.projectId.trim()) {
      scope.projectId = meta.projectId.trim();
      if (typeof meta.environmentId === "string" && meta.environmentId.trim()) {
        scope.environmentId = meta.environmentId.trim();
      }
    }
    return scope;
  } catch {
    return {};
  }
}

async function handleRelay(body = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(body || {}, hostConversationId);
  const pack = handleRecoveryPack({ conversationId }, hostConversationId);
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      reason: "standalone_mode",
      markdown: pack.markdown
    };
  }
  const reqBody = {
    title: "NOOA Context Relay",
    tags: ["nooa-context-relay"],
    prompt: [{ text: pack.markdown }]
  };
  const scope = await fetchConversationScope(lsAddress, csrfToken, conversationId);
  const projectId = scope.projectId || process.env.ANTIGRAVITY_PROJECT_ID || "";
  if (projectId) {
    reqBody.projectId = projectId;
    if (scope.projectId && scope.environmentId) {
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
    if (newId) {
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
    return { ok: Boolean(newId), conversationId: newId, markdown: pack.markdown };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err), markdown: pack.markdown };
  }
}

function handleGlobal() {
  return buildGlobalOverview({ store, limit: 40 });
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
      pageSize: query.pageSize ? Number.parseInt(String(query.pageSize), 10) : 12
    })
  };
}

function handleStep(query = {}, hostConversationId = null) {
  const { conversationId, transcriptPath } = resolveTargetConversation(query, hostConversationId);
  const stepIndex = query.stepIndex !== undefined ? Number.parseInt(String(query.stepIndex), 10) : -1;
  return {
    conversationId,
    ...getStepFullContent(transcriptPath, stepIndex, {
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
  app.page("/", () => getHtml());
  app.page("/global", () => getHtml());
  app.page("/logo.svg", () =>
    SidecarResponse ? new SidecarResponse(getLogoSvg(), { contentType: "image/svg+xml; charset=utf-8" }) : getLogoSvg()
  );
  for (const [route, meta] of Object.entries(UI_ASSETS)) {
    app.page(route, () => {
      const body = fs.readFileSync(path.join(__dirname, meta.file), "utf8");
      return SidecarResponse ? new SidecarResponse(body, { contentType: meta.contentType }) : body;
    });
  }
  app.api("/api/conversations", () => handleConversations(app.config?.conversationId), "GET");
  app.api("/api/session", (data) => handleSession(data, app.config?.conversationId), "GET");
  app.api("/api/request", (data) => handleRequest(data, app.config?.conversationId), "GET");
  app.api("/api/global", () => handleGlobal(), "GET");
  app.api("/api/items", (data) => handleItems(data, app.config?.conversationId), "GET");
  app.api("/api/step", (data) => handleStep(data, app.config?.conversationId), "GET");
  app.api("/api/config", (data) => handleGetConfig(data, app.config?.conversationId), "GET");
  app.api("/api/config", (data) => handlePostConfig(data, app.config?.conversationId), "POST");
  app.api("/api/recovery-pack", (data) => handleRecoveryPack(data, app.config?.conversationId), "GET");
  app.api("/api/relay", (data) => handleRelay(data, app.config?.conversationId), "POST");
  await app.run();
} else {
  const readJsonBody = (req) =>
    new Promise((resolve) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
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
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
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
      res.writeHead(200, { "Content-Type": uiAsset.contentType });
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
      res.end(JSON.stringify(handleGlobal()));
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
      const body = await readJsonBody(req);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handlePostConfig(body)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/recovery-pack") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(handleRecoveryPack(query)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/relay") {
      const body = await readJsonBody(req);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(await handleRelay(body)));
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(`[nooa-context telemetry] standalone server listening at http://127.0.0.1:${port}`);
  });
}
