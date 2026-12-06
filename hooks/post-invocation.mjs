#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRequestBreakdown, buildSessionTelemetry } from "../lib/breakdown.mjs";
import { loadNooaConfig } from "../lib/config.mjs";
import { getDefaultDbPath, NooaContextStore } from "../lib/store.mjs";
import { resolveTranscriptPath } from "../lib/transcript.mjs";

function formatK(tokens) {
  return `${(tokens / 1000).toFixed(1)}K`;
}

function getStateFilePath(dbPath) {
  const effectiveDb = dbPath || getDefaultDbPath();
  if (!effectiveDb || effectiveDb === ":memory:") return null;
  return path.join(path.dirname(effectiveDb), "post-bar-state.json");
}

function readBarState(statePath) {
  if (!statePath) return {};
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeBarState(statePath, state) {
  if (!statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    // Keep file bounded to most recent 50 conversations
    const entries = Object.entries(state);
    const trimmed =
      entries.length > 50
        ? Object.fromEntries(entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0)).slice(0, 50))
        : state;
    fs.writeFileSync(statePath, JSON.stringify(trimmed), "utf8");
  } catch {}
}

/**
 * Pure evaluator for NOOA PostInvocation zero-token inline status bar.
 * Emits a 1-line user_markdown bar (systemMessage: "", 0 tokens to model) only when
 * active context is actionable (over envelope, cold window, or high-context bloat/storm),
 * strictly rate-limited by cooldownTurns so it never spams mid-turn tool loops.
 */
export function evaluatePostInvocation(payload = {}, options = {}) {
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
    dupReclaimTokens: options.dupReclaimTokens,
    minColdReclaimTokens: options.minColdReclaimTokens,
    ttlSeconds: options.ttlSeconds,
    cooldownTurns: options.cooldownTurns,
    paused: options.paused
  });

  if (cfg.paused) return {};

  const resolvedPath = resolveTranscriptPath({
    transcriptPath: payload.transcriptPath,
    conversationId
  });
  if (!resolvedPath) return {};

  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const store = options.store || new NooaContextStore(dbPath);
  const ownsStore = !options.store;

  try {
    const signalState = store.getSignalState(conversationId);
    const telemetry = buildSessionTelemetry(resolvedPath, { config: cfg, nowMs, signalState });
    if (!telemetry.found || telemetry.summary.activeContextTokens <= 0) return {};
    if (telemetry.summary.hasTrailingCheckpoint) return {};

    const summary = telemetry.summary;
    const incomingTrack = summary.sessionMode === "orchestrator" ? summary.incomingTrack : null;
    const activeTokens = incomingTrack?.activeTokens ?? summary.activeContextTokens;
    const hitPct = Math.round(incomingTrack?.lastTurnHitPct ?? summary.lastTurnCacheHitPct ?? 0);
    const currentTurnCount = summary.totalTurns;
    const regime = summary.regime;

    const lastTurn = telemetry.turns[telemetry.turns.length - 1];
    const breakdown = buildRequestBreakdown(resolvedPath, incomingTrack?.lastTurnIndex ?? lastTurn?.turnIndex, {
      config: cfg
    });
    const dupReads = breakdown?.diagnostics?.duplicateReads || [];
    const dupReclaim = dupReads.reduce((acc, d) => acc + (d.reclaimableTokens || 0), 0);

    let statusTag = null;
    if (regime.envelopeExceeded) {
      statusTag = `已超提醒线 ${formatK(cfg.envelopeTokens)}`;
    } else if (regime.isColdOpportunity) {
      statusTag = "冷窗可接力";
    } else if (activeTokens >= cfg.minActiveTokens && dupReads.length > 0 && dupReclaim >= cfg.dupReclaimTokens) {
      statusTag = `重复读取 ~${formatK(dupReclaim)}`;
    } else if (activeTokens >= cfg.minActiveTokens && regime.key === "storm") {
      statusTag = "增长较快";
    }

    if (!statusTag) return {};

    const statePath = options.statePath ?? getStateFilePath(dbPath);
    const allState = readBarState(statePath);
    const prev = allState[conversationId];
    const cooldown = Math.max(1, cfg.cooldownTurns || 8);
    if (prev && currentTurnCount - (prev.lastShownTurn || 0) < cooldown) {
      return {};
    }

    allState[conversationId] = { lastShownTurn: currentTurnCount, updatedAt: nowMs };
    writeBarState(statePath, allState);

    const bar = `> **NOOA** \`${formatK(activeTokens)}\` · \`${hitPct}%\` Hit · ${statusTag} | [打开面板](sidecar://nooa-context/telemetry/) · [/compact](slashCommand;compact) · 零 Token 指令：\`/nc new\` · \`/nc compact\` · \`/nc export\``;

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "",
            metadata: {
              user_markdown: bar
            }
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
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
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
  const output = evaluatePostInvocation(payload);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[nooa-context] post-invocation error: ${err?.message || err}\n`);
    process.stdout.write("{}\n");
    process.exitCode = 0;
  });
}
