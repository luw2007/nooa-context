#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAutoCompactStatePath,
  getSessionAutoCompactState,
  loadAutoCompactState
} from "../lib/auto-compact.mjs";
import {
  buildRecoveryPackMarkdown,
  buildRequestBreakdown,
  buildSessionTelemetry
} from "../lib/breakdown.mjs";
import { loadNooaConfig } from "../lib/config.mjs";
import { archiveConversation, formatRelayTitle, requestRelayViaBridge, resolveRelayScope } from "../lib/relay.mjs";
import { getDefaultDbPath, NooaContextStore } from "../lib/store.mjs";
import { resolveTranscriptPath } from "../lib/transcript.mjs";
import { formatTtlShort } from "../lib/ttl-estimator.mjs";

function buildZeroTokenUserMarkdown(markdown) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: markdown
        }
      }
    ],
    terminationBehavior: "terminate"
  };
}

function pasteKeyHint() {
  return process.platform === "darwin" ? "Cmd+V" : "Ctrl+V";
}

function copyTextToClipboard(text) {
  if (typeof text !== "string" || !text) return false;
  const opts = {
    input: Buffer.from(text, "utf8"),
    env: { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
    timeout: 300,
    stdio: ["pipe", "ignore", "ignore"]
  };
  const candidates =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : process.platform === "win32"
        ? [["clip", []]]
        : [
            ["wl-copy", []],
            ["xclip", ["-selection", "clipboard"]],
            ["xsel", ["--clipboard", "--input"]]
          ];
  for (const [cmd, args] of candidates) {
    try {
      execFileSync(cmd, args, opts);
      return true;
    } catch {}
  }
  return false;
}

export function parseNooaSlashCommand(lastUserInput) {
  if (typeof lastUserInput !== "string" || !lastUserInput.trim()) return null;
  let text = lastUserInput.trim();
  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1].trim();
  }
  // Normalize markdown slash-command wrapper e.g. [nooa-context](slashCommand;nooa-context) or [/nooa-context](...)
  text = text.replace(/[\u200b-\u200d\ufeff]/g, "").trim();
  text = text.replace(/^\[[/@]?(nooa-context|nc)\]\([^)]*\)/i, "/$1").trim();
  const cmdMatch = text.match(/^\/(?:nooa-context|nc)(?:\s+(new|relay|compact|export))(?:\s+([\s\S]*))?$/i);
  if (!cmdMatch) return null;
  const rawSub = cmdMatch[1].toLowerCase();
  return {
    command: rawSub === "relay" ? "new" : rawSub,
    args: (cmdMatch[2] || "").trim()
  };
}

function writeExportMarkdown({ artifactDirectoryPath, dbPath, conversationId, markdown }) {
  if (typeof artifactDirectoryPath === "string" && artifactDirectoryPath.trim()) {
    try {
      const scratchDir = path.join(artifactDirectoryPath.trim(), "scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const outPath = path.join(scratchDir, "nooa-context-export.md");
      fs.writeFileSync(outPath, markdown + "\n", "utf8");
      return outPath;
    } catch {}
  }
  const effectiveDb = dbPath || getDefaultDbPath();
  if (!effectiveDb || effectiveDb === ":memory:") return null;
  try {
    const recoveryDir = path.join(path.dirname(effectiveDb), "recovery");
    const safeCid = String(conversationId || "default").replace(/[^a-zA-Z0-9._-]/g, "_");
    const outPath = path.join(recoveryDir, `${safeCid}.md`);
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(outPath, markdown + "\n", "utf8");
    return outPath;
  } catch {
    return null;
  }
}

function buildCompactInstruction(archives, duplicateReads, lang = "en") {
  const isZh = lang === "zh";
  const archTagsStr = archives.map((a) => a.tag).slice(0, 4).join(", ") || (isZh ? "无" : "none");
  const dupNames = (duplicateReads || []).map((d) => `${d.basename}×${d.count}`).slice(0, 4).join(", ");
  const cmdPrefix = "[/compact](slashCommand;compact)";
  if (isZh) {
    return dupNames
      ? `${cmdPrefix} 保留目标与已验证不变量，并依据归档 [${archTagsStr}] 折叠冗余读取 (${dupNames})`
      : `${cmdPrefix} 保留目标与已验证不变量，并依据归档 [${archTagsStr}]`;
  }
  return dupNames
    ? `${cmdPrefix} Preserve goal and verified invariants, fold redundant reads (${dupNames}) based on NOOA archives [${archTagsStr}]`
    : `${cmdPrefix} Preserve goal and verified invariants based on NOOA archives [${archTagsStr}]`;
}

function detectSlashLang({ optionsLang, cfgLang, rawInput, lastUserInputStep }) {
  if (optionsLang === "zh" || optionsLang === "en") return optionsLang;
  if (cfgLang === "zh" || cfgLang === "en") return cfgLang;
  const sample = `${rawInput || ""}\n${lastUserInputStep?.content || ""}`;
  if (/[\u4e00-\u9fff]/.test(sample)) return "zh";
  const sysLocale = String(process.env.NOOA_CTX_LANG || process.env.LC_ALL || process.env.LANG || "").toLowerCase();
  if (sysLocale.startsWith("zh")) return "zh";
  return "en";
}

function inspectTrailingTranscript(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim()) {
    return { trailingStep: null, lastUserInputStep: null };
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size === 0) {
      return { trailingStep: null, lastUserInputStep: null };
    }
    const readSize = Math.min(stat.size, 65536);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
      const lines = buf.toString("utf8").trim().split("\n");
      let trailingStep = null;
      let lastUserInputStep = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!trailingStep && parsed?.type && parsed.type !== "SYSTEM_MESSAGE") {
          trailingStep = parsed;
        }
        if (!lastUserInputStep && parsed?.type === "USER_INPUT") {
          lastUserInputStep = parsed;
        }
        if (trailingStep && lastUserInputStep) break;
      }
      return { trailingStep, lastUserInputStep };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { trailingStep: null, lastUserInputStep: null };
  }
}

export async function handleSlashCommand(payload = {}, options = {}) {
  const { trailingStep, lastUserInputStep } = inspectTrailingTranscript(payload.transcriptPath);
  const rawInput =
    (typeof payload.lastUserInput === "string" && payload.lastUserInput.trim())
      ? payload.lastUserInput
      : (trailingStep?.type === "USER_INPUT" && typeof trailingStep.content === "string" ? trailingStep.content : "");
  const parsed = parseNooaSlashCommand(rawInput);
  if (!parsed) return null;

  // Prevent mid-turn or post-error infinite re-entry loops:
  // - If the transcript tail is a GENERIC tool result, we are mid-turn; do not re-fire.
  // - If the latest USER_INPUT matching this exact slash command already has subsequent steps
  //   (including ERROR_MESSAGE from a prior zero-token termination), do not re-fire.
  // - Do NOT block a distinct new slash command (e.g. /nooa-context new right after /nooa-context compact)
  //   if transcript.jsonl still ends with the previous turn's ERROR_MESSAGE.
  if (trailingStep && trailingStep.type !== "USER_INPUT") {
    if (trailingStep.type === "GENERIC") {
      return null;
    }
    const prevParsed =
      lastUserInputStep && typeof lastUserInputStep.content === "string"
        ? parseNooaSlashCommand(lastUserInputStep.content)
        : null;
    if (prevParsed && prevParsed.command === parsed.command && prevParsed.args === parsed.args) {
      return null;
    }
    if (trailingStep.type === "ERROR_MESSAGE" && !(typeof payload.lastUserInput === "string" && payload.lastUserInput.trim())) {
      return null;
    }
  }

  const dbPath = options.dbPath ?? getDefaultDbPath();
  const conversationId =
    (typeof payload.conversationId === "string" && payload.conversationId.trim()) ||
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.CONVERSATION_ID ||
    "default";

  // Deduplicate by exact USER_INPUT step index so the same command can never execute twice
  // even if PreInvocation re-fires before the transcript flushes ERROR_MESSAGE.
  const effectiveDb = dbPath || getDefaultDbPath();
  const dedupPath =
    options.dedupPath ??
    (effectiveDb && effectiveDb !== ":memory:" ? path.join(path.dirname(effectiveDb), "slash-dedup.json") : null);
  const stepKey =
    trailingStep?.type === "USER_INPUT" && trailingStep.step_index != null
      ? `${trailingStep.step_index}:${parsed.command}`
      : null;
  if (dedupPath && stepKey) {
    try {
      const seen = JSON.parse(fs.readFileSync(dedupPath, "utf8"));
      if (seen?.[conversationId] === stepKey) return null;
    } catch {}
    try {
      let seen = {};
      try {
        const prev = JSON.parse(fs.readFileSync(dedupPath, "utf8"));
        if (prev && typeof prev === "object") seen = prev;
      } catch {}
      seen[conversationId] = stepKey;
      fs.mkdirSync(path.dirname(dedupPath), { recursive: true });
      fs.writeFileSync(dedupPath, JSON.stringify(seen), "utf8");
    } catch {}
  }
  const resolvedPath = resolveTranscriptPath({
    transcriptPath: payload.transcriptPath,
    conversationId
  });
  const cfg = loadNooaConfig({ dbPath, configPath: options.configPath, conversationId });
  const store = options.store || new NooaContextStore(dbPath);
  const ownsStore = !options.store;

  try {
    const signalState = store.getSignalState(conversationId);
    const telemetry = resolvedPath
      ? buildSessionTelemetry(resolvedPath, { config: cfg, signalState })
      : { found: false, turns: [], summary: { activeContextTokens: 0, variableTokens: 0 } };
    const activeTokens = telemetry.found ? telemetry.summary.activeContextTokens : 0;
    const variableTokens = telemetry.found ? telemetry.summary.variableTokens : 0;
    const archives = store.listArchivesAsc(conversationId);
    const latestCheckpoint = store.getLatestCheckpoint(conversationId);

    const copyFn = typeof options.copyToClipboard === "function" ? options.copyToClipboard : copyTextToClipboard;
    const isZh =
      detectSlashLang({
        optionsLang: options.lang,
        cfgLang: cfg.lang,
        rawInput,
        lastUserInputStep
      }) === "zh";

    if (parsed.command === "compact") {
      let duplicateReads = [];
      if (resolvedPath && telemetry.found && telemetry.turns.length > 0) {
        const lastTurn = telemetry.turns[telemetry.turns.length - 1];
        const breakdown = buildRequestBreakdown(resolvedPath, lastTurn?.turnIndex, { config: cfg });
        duplicateReads = breakdown?.diagnostics?.duplicateReads || [];
      }
      const compactCmd = buildCompactInstruction(archives, duplicateReads, isZh ? "zh" : "en");
      const copied = copyFn(compactCmd);
      const text = isZh
        ? [
            `[NOOA 上下文压缩 · 零令牌拦截 · 活跃上下文 ${formatK(activeTokens)} · 已归档 ${archives.length} 条]`,
            copied ? `已自动复制到剪贴板，直接按 ${pasteKeyHint()} 并回车即可执行：` : `请复制下方指令并发送：`,
            ``,
            compactCmd
          ].join("\n")
        : [
            `[NOOA Context Compact · 0 Tokens · Active ${formatK(activeTokens)} · ${archives.length} Archives]`,
            copied ? `Copied to clipboard — press ${pasteKeyHint()} and Enter to run:` : `Copy and send the command below:`,
            ``,
            compactCmd
          ].join("\n");
      return buildZeroTokenUserMarkdown(text);
    }

    const packMarkdown = buildRecoveryPackMarkdown({
      conversationId,
      transcriptPath: resolvedPath,
      archives,
      latestCheckpoint,
      activeTokens,
      reason: `Zero-token /nooa-context ${parsed.command}`
    });

    if (parsed.command === "export") {
      const exportPath = writeExportMarkdown({
        artifactDirectoryPath: payload.artifactDirectoryPath,
        dbPath,
        conversationId,
        markdown: packMarkdown
      });
      const copied = copyFn(packMarkdown);
      const lines = isZh
        ? [
            `[NOOA 交接包导出完成 · 零令牌拦截 · 已合并 ${archives.length} 条归档${copied ? " · 已复制到剪贴板" : ""}]`,
            exportPath ? `文件：${exportPath}` : `状态：已在本地生成（未写入文件）`,
            copied ? `直接按 ${pasteKeyHint()} 即可粘贴完整交接包。` : `\n${packMarkdown}`
          ]
        : [
            `[NOOA Context Export Complete · 0 Tokens · ${archives.length} Archives Merged${copied ? " · Copied to Clipboard" : ""}]`,
            exportPath ? `File: ${exportPath}` : `Status: Generated in memory`,
            copied ? `Press ${pasteKeyHint()} to paste the full handoff pack.` : `\n${packMarkdown}`
          ];
      return buildZeroTokenUserMarkdown(lines.join("\n"));
    }

    // parsed.command === "new"
    const lsAddress = options.lsAddress ?? process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrfToken = options.csrfToken ?? process.env.ANTIGRAVITY_CSRF_TOKEN;
    let bridgeReason = null;
    if (lsAddress && csrfToken) {
      const scope = await resolveRelayScope(lsAddress, csrfToken, conversationId);
      const reqBody = {
        title: formatRelayTitle(scope.title, parsed.args || ""),
        tags: ["nooa-context-relay"],
        prompt: [{ text: packMarkdown }]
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
          signal: AbortSignal.timeout(3500)
        });
        if (res.ok) {
          const data = await res.json();
          const newId = data?.conversation?.id || null;
          if (newId) {
            let sourceArchived = false;
            if (cfg.autoArchiveOnRelay) {
              sourceArchived = await archiveConversation(lsAddress, csrfToken, scope.resolvedConversationId || conversationId);
            }
            try {
              store.saveCheckpoint({
                conversationId,
                goal: `Zero-Token Relay (${archives.length} LSM archives merged)`,
                payload: {
                  goal: `Zero-Token Relay from ${conversationId}`,
                  archive_tags: archives.map((a) => a.tag),
                  next_action: "Continue seamlessly from the LSM recovery pack in the new relay conversation."
                },
                relayConversationId: newId
              });
              store.recordSignalAck(conversationId, variableTokens);
            } catch {}
            const text = isZh
              ? [
                  `[NOOA 已新开接力对话 · 零令牌拦截 · 已合并 ${archives.length} 条归档${sourceArchived ? " · 已归档源会话" : ""}]`,
                  `新对话：conversation://${newId}`,
                  `源会话：${conversationId.slice(0, 8)}（活跃上下文 ${formatK(activeTokens)}）`
                ].join("\n")
              : [
                  `[NOOA Context Relay Started · 0 Tokens · ${archives.length} Archives Merged${sourceArchived ? " · Source Archived" : ""}]`,
                  `New Conversation: conversation://${newId}`,
                  `Source Session: ${conversationId.slice(0, 8)} (active context ${formatK(activeTokens)})`
                ].join("\n");
            return buildZeroTokenUserMarkdown(text);
          }
        }
      } catch {}
    } else {
      const bridged = await requestRelayViaBridge({
        dbPath,
        conversationId,
        title: parsed.args || "",
        packMarkdown
      });
      if (bridged?.ok && bridged.conversationId) {
        const text = isZh
          ? [
              `[NOOA 已新开接力对话 · 零令牌拦截 · 已合并 ${archives.length} 条归档${bridged.archivedSource ? " · 已归档源会话" : ""}]`,
              `新对话：conversation://${bridged.conversationId}`,
              `源会话：${conversationId.slice(0, 8)}（活跃上下文 ${formatK(activeTokens)}）`
            ].join("\n")
          : [
              `[NOOA Context Relay Started · 0 Tokens · ${archives.length} Archives Merged${bridged.archivedSource ? " · Source Archived" : ""}]`,
              `New Conversation: conversation://${bridged.conversationId}`,
              `Source Session: ${conversationId.slice(0, 8)} (active context ${formatK(activeTokens)})`
            ].join("\n");
        return buildZeroTokenUserMarkdown(text);
      }
      bridgeReason = bridged?.reason || null;
    }

    const fallbackPath = writeExportMarkdown({
      artifactDirectoryPath: payload.artifactDirectoryPath,
      dbPath,
      conversationId,
      markdown: packMarkdown
    });
    const copied = copyFn(packMarkdown);
    const reason = isZh
      ? (!lsAddress || !csrfToken
          ? (bridgeReason === "sidecar_bridge_timeout"
              ? "通过 Sidecar 桥接新开对话超时"
              : "当前钩子环境未注入宿主语言服务地址或凭证，且未检测到运行中的 NOOA Sidecar")
          : "调用宿主新开会话接口失败")
      : (!lsAddress || !csrfToken
          ? (bridgeReason === "sidecar_bridge_timeout"
              ? "Timed out waiting for NOOA Sidecar relay bridge"
              : "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN is unavailable in hook environment and NOOA Sidecar is not running")
          : "ConversationService/CreateConversation request failed");
    const lines = (isZh
      ? [
          `[NOOA 新开对话已回退为本地交接包 · 零令牌拦截${copied ? " · 已复制到剪贴板" : ""}]`,
          `原因：${reason}`,
          fallbackPath ? `文件：${fallbackPath}` : "",
          copied ? `直接在新对话中按 ${pasteKeyHint()} 粘贴交接包即可继续。` : `\n${packMarkdown}`
        ]
      : [
          `[NOOA Context Relay Fallback · 0 Tokens${copied ? " · Copied to Clipboard" : ""}]`,
          `Reason: ${reason}`,
          fallbackPath ? `File: ${fallbackPath}` : "",
          copied ? `Open a new conversation and press ${pasteKeyHint()} to paste the handoff pack.` : `\n${packMarkdown}`
        ]
    ).filter(Boolean);
    return buildZeroTokenUserMarkdown(lines.join("\n"));
  } finally {
    if (ownsStore) {
      store.close();
    }
  }
}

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
  const effectiveTtlSec = telemetry.thresholds?.ttlSeconds || cfg.ttlSeconds;

  return [
    `<nooa_context_signal kind="cold_window_piggyback" active_tokens="${s.activeContextTokens}" idle_seconds="${s.idleSecondsNow}" reclaimable="${diag.reclaimableTokens}" break_even_turns="1">`,
    `Telemetry Fact: Session idled ${idleMins}m (>= ${formatTtlShort(effectiveTtlSec)} TTL); cloud prefix cache already expired (reclaimable ~${formatK(diag.reclaimableTokens)}).`,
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
    ttlMode: options.ttlMode,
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
      signalState,
      dbPath,
      ttlIndex: options.ttlIndex,
      scanLocalHistory: options.scanLocalHistory,
      geminiDir: options.geminiDir,
      ttlHistoryConversations: options.ttlHistoryConversations,
      ttlCachePath: options.ttlCachePath
    });
    if (!telemetry.found || telemetry.summary.activeContextTokens <= 0) {
      return {};
    }
    if (telemetry.summary.hasTrailingCheckpoint) return {};

    const lastTurn = telemetry.turns[telemetry.turns.length - 1];
    const currentTurnCount = telemetry.summary.totalTurns;

    // Strong human-intervention alert when auto-compact circuit breaker is open (emitted once per open event)
    const acStatePath = getAutoCompactStatePath(dbPath);
    const acSessionState = getSessionAutoCompactState(loadAutoCompactState(acStatePath), conversationId);
    if (acSessionState.circuitOpen) {
      const circuitSig = `ac_circuit:${acSessionState.circuitReason || "open"}:${acSessionState.circuitOpenedAt || "1"}`;
      if (signalState.lastSignalSignature !== circuitSig) {
        const reasonDesc =
          acSessionState.circuitReason === "max_count"
            ? `auto-compact reached max limit (${acSessionState.totalAutoCount}/${cfg.autoCompactMaxCount})`
            : acSessionState.circuitReason === "low_reduction"
              ? "previous auto-compact achieved <20% token reduction (context saturated)"
              : `auto-compact failed ${acSessionState.consecutiveFailures} times consecutively`;
        store.recordSignalSent({
          conversationId,
          kind: "auto_compact_circuit",
          signature: circuitSig,
          turnIndex: currentTurnCount,
          isRetry: false,
          recoveryPackPath: null
        });
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: [
                  `<nooa_context_signal kind="auto_compact_circuit">`,
                  `Auto-compact circuit breaker is OPEN for this session: ${reasonDesc}.`,
                  `Please inform the user to review manually: either start a clean relay via /nooa-context new (or nooa_checkpoint with relay: true) or reset the circuit breaker in the NOOA Context sidecar.`,
                  `</nooa_context_signal>`
                ].join("\n")
              }
            }
          ]
        };
      }
    }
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
  const slashResult = await handleSlashCommand(payload);
  if (slashResult) {
    process.stdout.write(`${JSON.stringify(slashResult)}\n`);
    return;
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
