import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateAutoCompactCandidate,
  getAutoCompactStatePath,
  getSessionAutoCompactState,
  hasAnyAutoCompactEnabled,
  inspectTranscriptForAutoCompact,
  loadAutoCompactState,
  markAutoCompactAttempt,
  markAutoCompactOutcome,
  persistCircuitEvaluation,
  resetAutoCompactSessionState
} from "../../lib/auto-compact.mjs";
import { loadNooaConfig } from "../../lib/config.mjs";
import { buildCompactCommand } from "../../lib/context-prompts.mjs";
import { resolveRelayScope } from "../../lib/relay.mjs";
import { listLocalConversations, resolveFullTranscriptPath, resolveTranscriptPath } from "../../lib/transcript.mjs";
import { buildModelTtlIndex, getTtlCachePath } from "../../lib/ttl-estimator.mjs";

export const AUTO_COMPACT_SWEEP_MS = 60_000;

export function resolveAgentApiCommand(env = process.env) {
  const exe = typeof env.ANTIGRAVITY_AGENTAPI_EXE === "string" ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : "";
  if (exe) {
    return { file: exe, prefixArgs: ["agentapi"] };
  }
  const binName = process.platform === "win32" ? "agentapi.exe" : "agentapi";
  const localCandidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && path.join(env.ANTIGRAVITY_APP_DATA_DIR, "bin", binName),
    path.join(os.homedir(), ".gemini", "antigravity", "bin", binName)
  ].filter(Boolean);
  for (const candidate of localCandidates) {
    if (fs.existsSync(candidate)) {
      return { file: candidate, prefixArgs: [] };
    }
  }
  return { file: "agentapi", prefixArgs: [] };
}

export function sendMessageAsUser(
  conversationId,
  message,
  { projectId = "", title = "", execFile = execFileSync, env = process.env } = {}
) {
  const { file, prefixArgs } = resolveAgentApiCommand(env);
  const args = [...prefixArgs, "send-message", "--as-user"];
  if (title) args.push("--title", title);
  args.push(conversationId, message);
  const childEnv = projectId ? { ...env, ANTIGRAVITY_PROJECT_ID: projectId } : env;
  const out = execFile(file, args, {
    encoding: "utf8",
    env: childEnv,
    timeout: 15_000
  });
  const trimmed = typeof out === "string" ? out.trim() : "";
  return trimmed ? JSON.parse(trimmed) : {};
}

export function createAutoCompactRunner({ store, fetchLsInteractiveConversations, onStateChanged, sendAsUser = null }) {
  const inFlight = new Set();
  const pendingTimers = new Set();
  let sidecarApp = null;
  let timer = null;
  const dispatchUserMessage = typeof sendAsUser === "function" ? sendAsUser : sendMessageAsUser;

  function setSidecarApp(app) {
    sidecarApp = app || null;
  }

  function evaluateSession({ conversationId, transcriptPath, cfg, telemetry, lsItem = null }) {
    const statePath = getAutoCompactStatePath(store.dbPath);
    const fullState = loadAutoCompactState(statePath);
    const sessionState = getSessionAutoCompactState(fullState, conversationId);
    const effectiveTtlSec = Number(telemetry?.thresholds?.ttlSeconds) || Number(cfg?.ttlSeconds) || 300;
    const transcriptInfo = inspectTranscriptForAutoCompact(transcriptPath, { ttlMs: effectiveTtlSec * 1000 });
    const evalRes = evaluateAutoCompactCandidate({
      conversationId,
      isSubagent: Boolean(lsItem?.isSubagent),
      archived: Boolean(lsItem?.annotations?.archived),
      runState: lsItem?.state?.runState || null,
      transcriptInfo,
      config: cfg,
      effectiveTtlSec,
      sessionState
    });
    persistCircuitEvaluation(statePath, conversationId, evalRes);
    return {
      ...evalRes,
      canSendNative: Boolean(sidecarApp || typeof sendAsUser === "function")
    };
  }

  function handleReset(body = {}, hostConversationId = null) {
    const cid =
      (typeof body?.conversationId === "string" && body.conversationId.trim()) ||
      hostConversationId ||
      "";
    if (!cid || cid === "default") {
      return { ok: false, error: "Missing conversationId" };
    }
    const statePath = getAutoCompactStatePath(store.dbPath);
    const nextState = resetAutoCompactSessionState(statePath, cid);
    onStateChanged?.();
    return { ok: true, conversationId: cid, state: nextState };
  }

  async function dispatchNativeCompact({
    app,
    conversationId,
    projectId = "",
    cfg,
    transcriptPath = null,
    transcriptInfo,
    maxCount,
    isManual = false,
    customMessage = null,
    lang = null
  }) {
    const statePath = getAutoCompactStatePath(store.dbPath);
    if (!app && typeof sendAsUser !== "function") {
      return { ok: false, error: "Native Sidecar sendMessage unavailable" };
    }
    if (inFlight.has(conversationId)) {
      return { ok: false, error: "Compact already in flight" };
    }
    inFlight.add(conversationId);
    try {
      let message = typeof customMessage === "string" && customMessage.trim() ? customMessage.trim() : "";
      if (message) {
        message = message.replace(/^\[\/compact\]\(slashCommand;compact\)(?=\s|$)/i, "/compact");
      } else {
        let archives = [];
        let authoredCheckpoint = null;
        try {
          archives = store.listArchives({ conversationId, limit: 4 });
          authoredCheckpoint = store.getLatestCheckpoint(conversationId, { authoredOnly: true });
        } catch {}
        const effectiveLang = lang === "zh" || lang === "en" ? lang : (cfg?.lang || "zh");
        const fullTranscriptPath = resolveFullTranscriptPath(transcriptPath) || transcriptPath || null;
        message = buildCompactCommand({
          archives,
          checkpointId: authoredCheckpoint?.id,
          transcriptPath: fullTranscriptPath,
          lang: effectiveLang,
          format: "plain"
        });
      }

      if (!isManual) {
        markAutoCompactAttempt(statePath, conversationId, {
          lastHumanStepIndex: transcriptInfo?.lastHumanStepIndex ?? -1,
          lastCompactStepIndex: transcriptInfo?.lastTurn?.stepIndex ?? -1,
          activeTokensBefore: transcriptInfo?.lastTurn?.activeTokens ?? 0
        });
      }

      let resolvedProjectId = projectId;
      if (!resolvedProjectId && process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN) {
        const scope = await resolveRelayScope(
          process.env.ANTIGRAVITY_LS_ADDRESS,
          process.env.ANTIGRAVITY_CSRF_TOKEN,
          conversationId
        );
        resolvedProjectId = scope.projectId || "";
      }

      dispatchUserMessage(conversationId, message, { projectId: resolvedProjectId });
      if (!isManual) {
        markAutoCompactOutcome(statePath, conversationId, {
          ok: true,
          maxCount
        });
      }
      onStateChanged?.();
      return { ok: true, conversationId, message, asUser: true };
    } catch (err) {
      const errMsg = err?.message || "send-message --as-user failed";
      if (!isManual) {
        markAutoCompactOutcome(statePath, conversationId, {
          ok: false,
          error: errMsg,
          maxCount
        });
      }
      return { ok: false, error: errMsg };
    } finally {
      inFlight.delete(conversationId);
    }
  }

  async function handleTrigger(body = {}, hostConversationId = null) {
    const cid =
      (typeof body?.conversationId === "string" && body.conversationId.trim()) ||
      hostConversationId ||
      "";
    if (!cid || cid === "default") {
      return { ok: false, error: "Missing conversationId" };
    }
    const cfg = loadNooaConfig({ conversationId: cid });
    const transcriptPath = resolveTranscriptPath({ conversationId: cid });
    const transcriptInfo = inspectTranscriptForAutoCompact(transcriptPath);
    return dispatchNativeCompact({
      app: sidecarApp,
      conversationId: cid,
      cfg,
      transcriptPath,
      transcriptInfo,
      isManual: true,
      customMessage: typeof body?.message === "string" ? body.message : null,
      lang: body?.lang === "zh" || body?.lang === "en" ? body.lang : null
    });
  }

  function scheduleManualCompact(body = {}, hostConversationId = null, { delayMs = 350 } = {}) {
    const cid =
      (typeof body?.conversationId === "string" && body.conversationId.trim()) ||
      hostConversationId ||
      "";
    if (!cid || cid === "default") {
      return { ok: false, reason: "missing_conversation_id" };
    }
    if (!sidecarApp && typeof sendAsUser !== "function") {
      return { ok: false, reason: "sidecar_send_unavailable" };
    }
    if (inFlight.has(cid)) {
      return { ok: false, reason: "compact_in_flight" };
    }
    const waitMs = Math.max(0, Number(delayMs) || 0);
    if (waitMs === 0) {
      return handleTrigger(body, hostConversationId);
    }
    const t = setTimeout(() => {
      pendingTimers.delete(t);
      handleTrigger(body, hostConversationId).catch(() => {});
    }, waitMs);
    if (typeof t.unref === "function") t.unref();
    pendingTimers.add(t);
    return { ok: true, dispatched: true, conversationId: cid, asUser: true };
  }

  async function runSweep(app = sidecarApp) {
    if (!app && typeof sendAsUser !== "function") return;
    const globalCfg = loadNooaConfig();
    if (!hasAnyAutoCompactEnabled(globalCfg.configPath, globalCfg)) return;

    const lsList = await fetchLsInteractiveConversations();
    if (!Array.isArray(lsList) || lsList.length === 0) return;

    const localList = listLocalConversations({ limit: 40 });
    const localById = new Map(localList.map((c) => [c.conversationId, c]));
    let ttlIndex = null;
    try {
      ttlIndex = buildModelTtlIndex({ conversations: localList, cachePath: getTtlCachePath(store.dbPath) });
    } catch {}

    const statePath = getAutoCompactStatePath(store.dbPath);
    const fullState = loadAutoCompactState(statePath);
    const candidates = lsList.slice(0, 15);

    for (const item of candidates) {
      const cid = typeof item?.id === "string" ? item.id.trim() : "";
      if (!cid || inFlight.has(cid)) continue;
      if (item?.annotations?.archived) continue;
      if (item?.metadata?.parentConversationId) continue;

      const cfg = loadNooaConfig({ conversationId: cid });
      if (!cfg.autoCompactEnabled) continue;

      const local = localById.get(cid);
      const transcriptPath = local?.transcriptPath || resolveTranscriptPath({ conversationId: cid });
      if (!transcriptPath) continue;

      const rawInfo = inspectTranscriptForAutoCompact(transcriptPath);
      const lastModel = rawInfo.lastTurn?.model || null;
      const effectiveTtlSec =
        cfg.ttlMode === "manual"
          ? cfg.ttlSeconds
          : (ttlIndex?.resolveForModel(lastModel)?.ttlSeconds || cfg.ttlSeconds || 300);
      const transcriptInfo =
        effectiveTtlSec !== 300
          ? inspectTranscriptForAutoCompact(transcriptPath, { ttlMs: effectiveTtlSec * 1000 })
          : rawInfo;

      const sessionState = getSessionAutoCompactState(fullState, cid);
      const evalRes = evaluateAutoCompactCandidate({
        conversationId: cid,
        isSubagent: Boolean(local?.isSubagent),
        archived: Boolean(item?.annotations?.archived),
        runState: item?.state?.runState || null,
        transcriptInfo,
        config: cfg,
        effectiveTtlSec,
        sessionState
      });
      persistCircuitEvaluation(statePath, cid, evalRes);

      if (evalRes.eligible) {
        await dispatchNativeCompact({
          app,
          conversationId: cid,
          projectId: item?.metadata?.projectId || "",
          cfg,
          transcriptPath,
          transcriptInfo,
          maxCount: evalRes.maxCount,
          isManual: false
        });
      }
    }
  }

  function start(app) {
    setSidecarApp(app);
    stop();
    timer = setInterval(() => {
      runSweep(app).catch(() => {});
    }, AUTO_COMPACT_SWEEP_MS);
    if (typeof timer.unref === "function") timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const t of pendingTimers) {
      clearTimeout(t);
    }
    pendingTimers.clear();
  }

  return {
    evaluateSession,
    handleReset,
    handleTrigger,
    scheduleManualCompact,
    runSweep,
    setSidecarApp,
    start,
    stop
  };
}
