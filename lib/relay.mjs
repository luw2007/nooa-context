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
