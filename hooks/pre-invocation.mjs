#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRecoveryPackMarkdown,
  buildRequestBreakdown,
  buildSessionTelemetry
} from "../lib/breakdown.mjs";
import { loadNooaConfig } from "../lib/config.mjs";
import { getDefaultDbPath, NooaContextStore } from "../lib/store.mjs";
import { resolveTranscriptPath } from "../lib/transcript.mjs";

function formatK(tokens) {
  return `${(tokens / 1000).toFixed(1)}K`;
}

function writeOfflineRecoveryPack({ dbPath, conversationId, transcriptPath, store, activeTokens, reason }) {
  const effectiveDb = dbPath || getDefaultDbPath();
  if (!effectiveDb || effectiveDb === ":memory:") return null;
  const recoveryDir = path.join(path.dirname(effectiveDb), "recovery");
  const safeCid = String(conversationId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
  const packPath = path.join(recoveryDir, `${safeCid}.md`);
  const archives = store.listArchivesAsc(conversationId);
  const latestCheckpoint = store.getLatestCheckpoint(conversationId);
  const markdown = buildRecoveryPackMarkdown({
    conversationId,
    transcriptPath,
    archives,
    latestCheckpoint,
    activeTokens,
    reason
  });
  try {
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(packPath, markdown + "\n", "utf8");
    return packPath;
  } catch {
    return null;
  }
}

function buildColdWindowPiggybackMessage({ telemetry, breakdown, cfg }) {
  const summary = telemetry.summary;
  const incoming = summary.sessionMode === "orchestrator" ? summary.incomingTrack : null;
  const s = incoming ? { ...summary, activeContextTokens: incoming.activeTokens, idleSecondsNow: incoming.idleSecondsNow } : summary;
  const diag = breakdown.diagnostics;
  const idleMins = Math.max(1, Math.round(s.idleSecondsNow / 60));

  return [
    `<nooa_context_signal kind="cold_window_piggyback" active_tokens="${s.activeContextTokens}" idle_seconds="${s.idleSecondsNow}" reclaimable="${diag.reclaimableTokens}" break_even_turns="1">`,
    `Telemetry Fact: Session idled ${idleMins}m (>= ${Math.max(1, Math.round(cfg.ttlSeconds / 60))}m TTL); cloud prefix cache already expired (reclaimable ~${formatK(diag.reclaimableTokens)}).`,
    `Policy (Non-Interrupting Piggyback):`,
    `1. Answer the user's current request directly first — DO NOT block or divert this turn into a forced session switch.`,
    `2. If this turn completes a milestone and you expect > 2 future turns, append a concise nooa_archive call afterwards so the next pause can relay with zero loss.`,
    `</nooa_context_signal>`
  ].join("\n");
}

function buildEnvelopeSoftNoticeMessage({ evalActiveTokens, breakdown, cfg }) {
  const diag = breakdown.diagnostics;
  const envK = formatK(cfg.envelopeTokens);

  return [
    `<nooa_context_signal kind="envelope_notice" active_tokens="${evalActiveTokens}" configured_envelope="${cfg.envelopeTokens}" reclaimable="${diag.reclaimableTokens}" non_blocking="true">`,
    `Telemetry Fact: Active context reached ${formatK(evalActiveTokens)} (configured soft reminder: ${envK}; model window: ${formatK(cfg.modelWindowTokens)}; reclaimable ~${formatK(diag.reclaimableTokens)}).`,
    `Policy (Non-Blocking Soft Reminder — NEVER cut corners or skip verification):`,
    `1. Finish your current atomic step and verification cleanly — this is NOT a hard stop.`,
    `2. When the current step closes, call nooa_checkpoint (historical nooa_archive records will be auto-merged on the server) and offer /compact (same task) or relay: true (new phase).`,
    `</nooa_context_signal>`
  ].join("\n");
}

/**
 * Pure evaluator for NOOA v2 PreInvocation hook logic.
 * - No rigid 90K/145K static cliffs.
 * - Multi-modal physical jump detection (incremental deltaVar, duplicate reads, tool velocity, 5m TTL cold piggyback, configurable non-blocking envelope).
 * - Cooldown backoff (default 6 turns) + max 1 retry per episode to eliminate veto deadlocks without prompt spam.
 */
export function evaluatePreInvocation(payload = {}, options = {}) {
  const dbPath = options.dbPath ?? getDefaultDbPath();
  const conversationId =
    (typeof payload.conversationId === "string" && payload.conversationId.trim()) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.CONVERSATION_ID ||
    "default";

  const cfg = loadNooaConfig({
    dbPath,
    configPath: options.configPath,
    conversationId,
    minActiveTokens: options.minActiveTokens,
    envelopeTokens: options.envelopeTokens,
    deltaVarTokens: options.deltaVarTokens,
    toolVelocityTokens: options.toolVelocityTokens,
    dupReclaimTokens: options.dupReclaimTokens,
    minColdReclaimTokens: options.minColdReclaimTokens,
    ttlSeconds: options.ttlSeconds,
    cooldownTurns: options.cooldownTurns,
    maxRetries: options.maxRetries,
    modelWindowTokens: options.modelWindowTokens,
    paused: options.paused
  });

  if (cfg.paused) {
    return {};
  }

  const resolvedPath = resolveTranscriptPath({
    transcriptPath: payload.transcriptPath,
    conversationId
  });
  if (!resolvedPath) {
    return {};
  }

  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const store = options.store || new NooaContextStore(dbPath);
  const ownsStore = !options.store;

  try {
    let signalState = store.getSignalState(conversationId);
    const telemetry = buildSessionTelemetry(resolvedPath, {
      config: cfg,
      nowMs,
      signalState
    });
    if (!telemetry.found || telemetry.summary.activeContextTokens <= 0) {
      return {};
    }
    if (telemetry.summary.hasTrailingCheckpoint) return {};

    const lastTurn = telemetry.turns[telemetry.turns.length - 1];
    const currentTurnCount = telemetry.summary.totalTurns;
    const incomingTrack = telemetry.summary.sessionMode === "orchestrator" ? telemetry.summary.incomingTrack : null;
    const evalActiveTokens = incomingTrack?.activeTokens ?? telemetry.summary.activeContextTokens;
    const evalVariableTokens = incomingTrack ? Math.max(0, evalActiveTokens - (incomingTrack.staticPrefixTokens ?? telemetry.summary.staticPrefixTokens)) : telemetry.summary.variableTokens;

    // Auto-reset anchor after /compact drop or drastic context shrinkage
    if (
      lastTurn?.isCompactionDrop ||
      (signalState.lastAnchorVarTokens >= 15000 && evalVariableTokens < Math.floor(signalState.lastAnchorVarTokens * 0.5))
    ) {
      signalState = store.resetSignalAnchor(conversationId, evalVariableTokens);
    }

    const breakdown = buildRequestBreakdown(resolvedPath, incomingTrack?.lastTurnIndex ?? lastTurn?.turnIndex, { config: cfg });
    const regime = telemetry.summary.regime;

    // Determine candidate physical signal (highest priority first)
    let candidateKind = null;
    let candidateSig = null;

    if (regime.envelopeExceeded) {
      // Configurable soft envelope (non-blocking).
      // If model ignored >= unackedEscalationTurns signals, stop nagging model and refresh zero-inference recovery pack for Sidecar UI.
      if (signalState.consecutiveUnacked >= cfg.unackedEscalationTurns) {
        const packPath = writeOfflineRecoveryPack({
          dbPath,
          conversationId,
          transcriptPath: resolvedPath,
          store,
          activeTokens: evalActiveTokens,
          reason: `Active context (${formatK(evalActiveTokens)}) exceeded configured soft reminder (${formatK(cfg.envelopeTokens)}) with ${signalState.consecutiveUnacked} unacknowledged signals.`
        });
        store.updateRecoveryPack(conversationId, packPath, { bumpUnacked: false });
        return {};
      }
      candidateKind = "envelope_notice";
      candidateSig = `envelope:${cfg.envelopeTokens}:${Math.floor(evalActiveTokens / 50000)}`;
    } else if (regime.isColdOpportunity) {
      candidateKind = "cold_window_piggyback";
      candidateSig = `cold:${incomingTrack?.lastTurnIndex ?? lastTurn?.turnIndex ?? 0}`;
    }

    if (!candidateKind) {
      return {};
    }

    // Cooldown backoff & retry ceiling (prevents both veto deadlock and prompt spam)
    let isRetry = false;
    if (!signalState.acknowledged) {
      const turnsSinceInject = currentTurnCount - signalState.injectedAtTurn;
      if (turnsSinceInject < cfg.cooldownTurns) {
        return {};
      }
      const sameEpisode =
        signalState.lastSignalKind === candidateKind &&
        signalState.lastSignalSignature === candidateSig;
      if (sameEpisode && signalState.retryCount >= cfg.maxRetries) {
        if (regime.envelopeExceeded) {
          const packPath = writeOfflineRecoveryPack({
            dbPath,
            conversationId,
            transcriptPath: resolvedPath,
            store,
            activeTokens: evalActiveTokens,
            reason: `Retry ceiling reached above configured soft reminder (${formatK(cfg.envelopeTokens)}).`
          });
          store.updateRecoveryPack(conversationId, packPath, { bumpUnacked: true });
        }
        return {};
      }
      isRetry = sameEpisode;
    }

    let recoveryPackPath = null;
    if (candidateKind === "envelope_notice") {
      recoveryPackPath = writeOfflineRecoveryPack({
        dbPath,
        conversationId,
        transcriptPath: resolvedPath,
        store,
        activeTokens: evalActiveTokens,
        reason: `Pre-generated offline backup when crossing configurable soft reminder (${formatK(cfg.envelopeTokens)}).`
      });
    }

    store.recordSignalSent({
      conversationId,
      kind: candidateKind,
      signature: candidateSig,
      turnIndex: currentTurnCount,
      isRetry,
      recoveryPackPath
    });

    const message =
      candidateKind === "envelope_notice"
        ? buildEnvelopeSoftNoticeMessage({ evalActiveTokens, breakdown, cfg })
        : buildColdWindowPiggybackMessage({ telemetry, breakdown, cfg });

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message
          }
        }
      ]
    };
  } finally {
    if (ownsStore) {
      store.close();
    }
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data);
    });
    process.stdin.on("error", () => {
      resolve(data);
    });
  });
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  if (raw && raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write("{}\n");
      return;
    }
  }
  const output = evaluatePreInvocation(payload);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[nooa-context] pre-invocation error: ${err?.message || err}\n`);
    process.stdout.write("{}\n");
    process.exitCode = 0;
  });
}
