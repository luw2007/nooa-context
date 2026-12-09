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
import { listLocalConversations, resolveTranscriptPath } from "../../lib/transcript.mjs";
import { buildModelTtlIndex, getTtlCachePath } from "../../lib/ttl-estimator.mjs";

export const AUTO_COMPACT_SWEEP_MS = 60_000;

export function createAutoCompactRunner({ store, fetchLsInteractiveConversations, onStateChanged }) {
  const inFlight = new Set();
  let sidecarApp = null;
  let timer = null;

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
      canSendNative: Boolean(sidecarApp && typeof sidecarApp.sendMessage === "function")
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

  async function dispatchNativeCompact({ app, conversationId, projectId = "", cfg, transcriptInfo, maxCount, isManual = false }) {
    const statePath = getAutoCompactStatePath(store.dbPath);
    if (!app || typeof app.sendMessage !== "function") {
      return { ok: false, error: "Native Sidecar sendMessage unavailable" };
    }
    if (inFlight.has(conversationId)) {
      return { ok: false, error: "Compact already in flight" };
    }
    inFlight.add(conversationId);
    try {
      let archives = [];
      let latestCheckpoint = null;
      try {
        archives = store.listArchives({ conversationId, limit: 4 });
        latestCheckpoint = store.getLatestCheckpoint(conversationId);
      } catch {}
      const message = buildCompactCommand({ archives, checkpointId: latestCheckpoint?.id, lang: cfg?.lang || "zh" });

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

      app.sendMessage(conversationId, message, resolvedProjectId ? { projectId: resolvedProjectId } : {});
      if (!isManual) {
        markAutoCompactOutcome(statePath, conversationId, {
          ok: true,
          maxCount
        });
      }
      onStateChanged?.();
      return { ok: true, conversationId, message };
    } catch (err) {
      const errMsg = err?.message || "sendMessage failed";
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
      transcriptInfo,
      isManual: true
    });
  }

  async function runSweep(app = sidecarApp) {
    if (!app || typeof app.sendMessage !== "function") return;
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
  }

  return {
    evaluateSession,
    handleReset,
    handleTrigger,
    runSweep,
    setSidecarApp,
    start,
    stop
  };
}
