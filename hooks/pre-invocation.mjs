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

function formatPct(pct) {
  return `${Number(pct || 0).toFixed(1)}%`;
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

function buildIncrementalArchiveMessage({ telemetry, breakdown, regime, cfg }) {
  const s = telemetry.summary;
  const diag = breakdown.diagnostics;
  const dupList = diag.duplicateReads
    .slice(0, 3)
    .map((d) => `${d.basename}(x${d.count})`)
    .join(", ");
  const ttlRemaining = Math.max(0, cfg.ttlSeconds - s.idleSecondsNow);
  const ttlTag = s.isColdNow
    ? `cold_${Math.round(s.idleSecondsNow)}s`
    : `warm_${Math.floor(ttlRemaining / 60)}m${String(Math.round(ttlRemaining % 60)).padStart(2, "0")}s`;

  const reasons = [];
  if (regime.deltaVarTokens >= cfg.deltaVarTokens) {
    reasons.push(`variable context grew +${formatK(regime.deltaVarTokens)} since last archive`);
  }
  if (dupList && cfg.dupReclaimTokens > 0 && diag.dupReclaimTokens >= cfg.dupReclaimTokens) {
    reasons.push(`duplicate reads: ${dupList} (~${formatK(diag.dupReclaimTokens)} reclaimable)`);
  }
  if (cfg.toolVelocityTokens > 0 && s.recent5ToolVelocity >= cfg.toolVelocityTokens) {
    reasons.push(`recent 5-turn tool_outputs velocity +${formatK(s.recent5ToolVelocity)}/turn`);
  }

  return [
    `<nooa_context_signal kind="incremental_archive" active_tokens="${s.activeContextTokens}" delta_var="${regime.deltaVarTokens}" ttl_state="${ttlTag}" break_even_turns="${s.breakEven.kStar}">`,
    `Telemetry Fact: ${reasons.join("; ")}. Prompt Cache is ${s.isColdNow ? "COLD" : `WARM (${formatPct(s.lastTurnCacheHitPct)}, 0.1x read cost)`} — keep main trajectory strictly append-only (do NOT break prefix or run /compact mid-stream).`,
    `Semantic Veto Rules (You have full authority):`,
    `- VETO & IGNORE THIS SIGNAL if you are mid-transaction (half-edited files or failing build) OR expect <= 2 turns to finish.`,
    `- OTHERWISE: call nooa_archive now to lock completed sub-decisions and file:line pointers while recall is sharp, and route upcoming multi-file searches to invoke_subagent / run_workflow.`,
    `</nooa_context_signal>`
  ].join("\n");
}

function buildColdWindowPiggybackMessage({ telemetry, breakdown }) {
  const s = telemetry.summary;
  const diag = breakdown.diagnostics;
  const idleMins = Math.max(1, Math.round(s.idleSecondsNow / 60));

  return [
    `<nooa_context_signal kind="cold_window_piggyback" active_tokens="${s.activeContextTokens}" idle_seconds="${s.idleSecondsNow}" reclaimable="${diag.reclaimableTokens}" break_even_turns="1">`,
    `Telemetry Fact: Session idled ${idleMins}m (>= 5m TTL); cloud prefix cache already expired (reclaimable ~${formatK(diag.reclaimableTokens)}).`,
    `Policy (Non-Interrupting Piggyback):`,
    `1. Answer the user's current request directly first — DO NOT block or divert this turn into a forced session switch.`,
    `2. If this turn completes a milestone and you expect > 2 future turns, append a concise nooa_archive call afterwards so the next pause can relay with zero loss.`,
    `</nooa_context_signal>`
  ].join("\n");
}

function buildEnvelopeSoftNoticeMessage({ telemetry, breakdown, cfg }) {
  const s = telemetry.summary;
  const diag = breakdown.diagnostics;
  const envK = formatK(cfg.envelopeTokens);

  return [
    `<nooa_context_signal kind="envelope_notice" active_tokens="${s.activeContextTokens}" configured_envelope="${cfg.envelopeTokens}" reclaimable="${diag.reclaimableTokens}" non_blocking="true">`,
    `Telemetry Fact: Active context reached ${formatK(s.activeContextTokens)} (configured soft reminder: ${envK}; model window: ${formatK(cfg.modelWindowTokens)}; reclaimable ~${formatK(diag.reclaimableTokens)}).`,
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
    modelWindowTokens: options.modelWindowTokens
  });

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

    const lastTurn = telemetry.turns[telemetry.turns.length - 1];
    const currentTurnCount = telemetry.summary.totalTurns;
    const variableTokens = telemetry.summary.variableTokens;

    // Auto-reset anchor after /compact drop or drastic context shrinkage
    if (
      lastTurn?.isCompactionDrop ||
      (signalState.lastAnchorVarTokens >= 15000 && variableTokens < Math.floor(signalState.lastAnchorVarTokens * 0.5))
    ) {
      signalState = store.resetSignalAnchor(conversationId, variableTokens);
    }

    const breakdown = buildRequestBreakdown(resolvedPath, lastTurn?.turnIndex, { config: cfg });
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
          activeTokens: telemetry.summary.activeContextTokens,
          reason: `Active context (${formatK(telemetry.summary.activeContextTokens)}) exceeded configured soft reminder (${formatK(cfg.envelopeTokens)}) with ${signalState.consecutiveUnacked} unacknowledged signals.`
        });
        store.updateRecoveryPack(conversationId, packPath, { bumpUnacked: false });
        return {};
      }
      candidateKind = "envelope_notice";
      candidateSig = `envelope:${cfg.envelopeTokens}:${Math.floor(telemetry.summary.activeContextTokens / 50000)}`;
    } else if (regime.isColdOpportunity) {
      candidateKind = "cold_window_piggyback";
      candidateSig = `cold:${lastTurn?.turnIndex ?? 0}`;
    } else if (regime.isStorm) {
      candidateKind = "incremental_archive";
      const bucket = Math.floor(regime.deltaVarTokens / cfg.deltaVarTokens);
      const dupBucket = breakdown.diagnostics.duplicateReads.length > 0 ? "dup" : "nodup";
      candidateSig = `inc:${signalState.lastAnchorVarTokens}:${bucket}:${dupBucket}`;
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
            activeTokens: telemetry.summary.activeContextTokens,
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
        activeTokens: telemetry.summary.activeContextTokens,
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
        ? buildEnvelopeSoftNoticeMessage({ telemetry, breakdown, cfg })
        : candidateKind === "cold_window_piggyback"
          ? buildColdWindowPiggybackMessage({ telemetry, breakdown })
          : buildIncrementalArchiveMessage({ telemetry, breakdown, regime, cfg });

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
