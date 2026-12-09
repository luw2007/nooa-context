import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const OUTSIDE_PROJECT_SENTINEL = "outside-of-project";

export function normalizeProjectId(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed === OUTSIDE_PROJECT_SENTINEL) return "";
  return trimmed;
}

export function extractConversationIdFromPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath.trim()) return "";
  const match = targetPath.trim().match(/(?:^|[\\/])brain[\\/]([^\\/]+)(?:[\\/]|$)/);
  const cid = match ? match[1].trim() : "";
  return cid && cid !== "default" ? cid : "";
}

export const DEFAULT_RELAY_TITLE = "NOOA Context Relay";

function cleanTitleText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim();
}

export function extractConversationTitle(conv, fallbackData = null) {
  return cleanTitleText(
    conv?.annotations?.title ||
      fallbackData?.annotations?.title ||
      conv?.title ||
      fallbackData?.title ||
      conv?.state?.summary ||
      fallbackData?.state?.summary ||
      ""
  );
}

export function formatRelayTitle(sourceTitle, fallbackTitle = "") {
  const raw = cleanTitleText(sourceTitle) || cleanTitleText(fallbackTitle);
  if (!raw || raw === DEFAULT_RELAY_TITLE) return DEFAULT_RELAY_TITLE;
  const forkNumMatch = raw.match(/^(.*?)\s*\((\d+)\)$/);
  if (forkNumMatch) {
    const base = forkNumMatch[1].trim() || raw;
    const nextNum = Number.parseInt(forkNumMatch[2], 10) + 1;
    return `${base} (${nextNum})`;
  }
  const legacyNumMatch = raw.match(/^(.*?)\s*\(Relay\s*#(\d+)\)$/i);
  if (legacyNumMatch) {
    const base = legacyNumMatch[1].trim() || raw;
    const nextNum = Number.parseInt(legacyNumMatch[2], 10) + 1;
    return `${base} (${nextNum})`;
  }
  const legacyPlainMatch = raw.match(/^(.*?)\s*\(Relay\)$/i);
  if (legacyPlainMatch) {
    const base = legacyPlainMatch[1].trim() || raw;
    return `${base} (2)`;
  }
  const base = raw.length > 60 ? `${raw.slice(0, 60).trimEnd()}...` : raw;
  return `${base} (1)`;
}

export async function archiveConversation(lsAddress, csrfToken, conversationId) {
  const cid = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!lsAddress || !csrfToken || !cid || cid === "default") return false;
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify({
        conversationId: cid,
        annotations: { archived: true }
      }),
      signal: AbortSignal.timeout(2000)
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchConversationScope(lsAddress, csrfToken, conversationId) {
  const cid = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!lsAddress || !csrfToken || !cid || cid === "default") {
    return { known: false, projectId: "", environmentId: "", title: "" };
  }
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify({ conversationId: cid }),
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) return { known: false, projectId: "", environmentId: "", title: "" };
    const data = await res.json();
    const conv = data?.conversation || data || {};
    const meta = data?.metadata || data?.conversation?.metadata || {};
    const projectId = normalizeProjectId(meta.projectId);
    const environmentId =
      projectId && typeof meta.environmentId === "string" ? meta.environmentId.trim() : "";
    const title = extractConversationTitle(conv, data);
    return { known: true, projectId, environmentId, title };
  } catch {
    return { known: false, projectId: "", environmentId: "", title: "" };
  }
}

async function findSoleRunningConversation(lsAddress, csrfToken) {
  if (!lsAddress || !csrfToken) return null;
  try {
    const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/ListConversations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": csrfToken
      },
      body: JSON.stringify({ pageSize: 20, parentConversationId: "", includeArchived: false }),
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const convs = Array.isArray(data?.conversations) ? data.conversations : [];
    const running = convs.filter((c) => c?.state?.runState === "RUN_STATE_RUNNING");
    if (running.length !== 1) return null;
    return {
      conversationId: typeof running[0].id === "string" ? running[0].id.trim() : "",
      meta: running[0].metadata || {},
      title: extractConversationTitle(running[0])
    };
  } catch {
    return null;
  }
}

export async function resolveRelayScope(lsAddress, csrfToken, sourceConversationId = null) {
  const cid = typeof sourceConversationId === "string" ? sourceConversationId.trim() : "";
  let scope = { known: false, projectId: "", environmentId: "", title: "" };
  let resolvedConversationId = null;

  if (cid && cid !== "default") {
    scope = await fetchConversationScope(lsAddress, csrfToken, cid);
  } else {
    const sole = await findSoleRunningConversation(lsAddress, csrfToken);
    if (sole) {
      const projectId = normalizeProjectId(sole.meta.projectId);
      const environmentId =
        projectId && typeof sole.meta.environmentId === "string" ? sole.meta.environmentId.trim() : "";
      scope = { known: true, projectId, environmentId, title: sole.title || "" };
      resolvedConversationId = sole.conversationId || null;
    }
  }

  const projectId = scope.known
    ? scope.projectId
    : normalizeProjectId(process.env.ANTIGRAVITY_PROJECT_ID);
  const environmentId = scope.known && scope.projectId ? scope.environmentId : "";

  return {
    known: scope.known,
    projectId,
    environmentId,
    title: scope.title || "",
    resolvedConversationId
  };
}

export function getRelayBridgeDir(dbPath) {
  if (!dbPath || dbPath === ":memory:") return null;
  return path.join(path.dirname(dbPath), "relay-bridge");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function writeJsonAtomic(filePath, payload) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Watch relay-bridge directory inside Sidecar (which owns host LS credentials in memory).
 * Credentials never touch disk; only conversationId/title/packMarkdown pass through files.
 */
export function startRelayBridgeWatcher({ dbPath, onRequest } = {}) {
  const bridgeDir = getRelayBridgeDir(dbPath);
  if (!bridgeDir || typeof onRequest !== "function") return { close() {} };
  fs.mkdirSync(bridgeDir, { recursive: true });
  const readyPath = path.join(bridgeDir, "bridge.ready");
  writeJsonAtomic(readyPath, { pid: process.pid, startedAt: new Date().toISOString() });

  const inFlight = new Set();
  let closed = false;

  const processPending = () => {
    if (closed) return;
    let names;
    try {
      names = fs.readdirSync(bridgeDir);
    } catch {
      return;
    }
    const now = Date.now();
    for (const name of names) {
      if (!name.endsWith(".req.json")) continue;
      const reqId = name.slice(0, -".req.json".length);
      if (!reqId || inFlight.has(reqId)) continue;
      const reqPath = path.join(bridgeDir, name);
      let req;
      try {
        const stat = fs.statSync(reqPath);
        if (now - stat.mtimeMs > 60_000) {
          fs.rmSync(reqPath, { force: true });
          continue;
        }
        req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
      } catch {
        continue;
      }
      inFlight.add(reqId);
      try { fs.rmSync(reqPath, { force: true }); } catch {}
      Promise.resolve()
        .then(() => onRequest(req))
        .then((result) => {
          if (closed) return;
          writeJsonAtomic(path.join(bridgeDir, `${reqId}.res.json`), result || { ok: false, reason: "empty_result" });
        })
        .catch((err) => {
          if (closed) return;
          try {
            writeJsonAtomic(path.join(bridgeDir, `${reqId}.res.json`), {
              ok: false,
              reason: err?.message || String(err)
            });
          } catch {}
        })
        .finally(() => {
          inFlight.delete(reqId);
        });
    }
  };

  let watcher = null;
  try {
    watcher = fs.watch(bridgeDir, () => processPending());
  } catch {}
  const timer = setInterval(processPending, 500);
  timer.unref?.();
  processPending();

  return {
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      try { watcher?.close(); } catch {}
      try {
        const cur = JSON.parse(fs.readFileSync(readyPath, "utf8"));
        if (cur?.pid === process.pid) fs.rmSync(readyPath, { force: true });
      } catch {}
    }
  };
}

async function sendBridgeRequest({ dbPath, payload, timeoutMs = 4500 } = {}) {
  const bridgeDir = getRelayBridgeDir(dbPath);
  if (!bridgeDir) return { ok: false, reason: "bridge_unavailable" };
  const readyPath = path.join(bridgeDir, "bridge.ready");
  let ready;
  try {
    ready = JSON.parse(fs.readFileSync(readyPath, "utf8"));
  } catch {
    return { ok: false, reason: "sidecar_not_running" };
  }
  if (!isPidAlive(ready?.pid)) {
    return { ok: false, reason: "sidecar_not_running" };
  }

  const reqId = `${Date.now()}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const reqPath = path.join(bridgeDir, `${reqId}.req.json`);
  const resPath = path.join(bridgeDir, `${reqId}.res.json`);
  try {
    writeJsonAtomic(reqPath, { ...payload, reqId, createdAt: new Date().toISOString() });
  } catch (err) {
    return { ok: false, reason: err?.message || "bridge_write_failed" };
  }

  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 4500);
  while (Date.now() < deadline) {
    if (fs.existsSync(resPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(resPath, "utf8"));
        fs.rmSync(resPath, { force: true });
        fs.rmSync(reqPath, { force: true });
        return parsed;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  try { fs.rmSync(reqPath, { force: true }); } catch {}
  return { ok: false, reason: "sidecar_bridge_timeout" };
}

/**
 * Send a relay request from PreInvocation hook to the running Sidecar via local bridge.
 * Fails fast (0ms) if no live Sidecar bridge is registered.
 */
export async function requestRelayViaBridge({
  dbPath,
  conversationId,
  title = "",
  packMarkdown = "",
  timeoutMs = 4500
} = {}) {
  return sendBridgeRequest({
    dbPath,
    payload: { action: "relay", conversationId, title, packMarkdown },
    timeoutMs
  });
}

/**
 * Request the running Sidecar to dispatch a native /compact command (--as-user)
 * to the target conversation shortly after PreInvocation terminates.
 */
export async function requestCompactViaBridge({
  dbPath,
  conversationId,
  message = "",
  lang = "zh",
  timeoutMs = 2500
} = {}) {
  return sendBridgeRequest({
    dbPath,
    payload: { action: "compact", conversationId, message, lang },
    timeoutMs
  });
}
