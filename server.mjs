#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { buildSessionTelemetry } from "./lib/breakdown.mjs";
import { loadNooaConfig } from "./lib/config.mjs";
import { HANDOFF_GUIDANCE, quoteHistory } from "./lib/context-prompts.mjs";
import { archiveConversation, extractConversationIdFromPath, formatRelayTitle, resolveRelayScope } from "./lib/relay.mjs";
import { NooaContextStore } from "./lib/store.mjs";
import { analyzeTranscript, resolveTranscriptPath } from "./lib/transcript.mjs";
import { formatTtlShort } from "./lib/ttl-estimator.mjs";

const store = new NooaContextStore();
let currentSessionId =
  process.env.ANTIGRAVITY_CONVERSATION_ID ||
  process.env.CONVERSATION_ID ||
  "default";

function resolveCid(args = {}) {
  if (typeof args.conversation_id === "string" && args.conversation_id.trim()) {
    return args.conversation_id.trim();
  }
  const fromPath =
    extractConversationIdFromPath(args.artifact_dir) ||
    extractConversationIdFromPath(args.transcript_path);
  if (fromPath) {
    return fromPath;
  }
  return (
    process.env.ANTIGRAVITY_CONVERSATION_ID ||
    process.env.CONVERSATION_ID ||
    currentSessionId ||
    "default"
  );
}

function formatPct(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatK(tokens) {
  return `${(tokens / 1000).toFixed(1)}K`;
}

const TOOL_DEFINITIONS = [
  {
    name: "nooa_status",
    description:
      "Inspect live active context tokens, prompt cache hit rate, cache invalidation breaks, watermark tier, archived milestone tags, and latest checkpoint.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "Optional conversation ID (defaults to active conversation)."
        },
        transcript_path: {
          type: "string",
          description: "Optional explicit path to transcript.jsonl."
        }
      }
    }
  },
  {
    name: "nooa_archive",
    description:
      "Persist a model-authored milestone summary and raw pointers (file:line ranges, child conversation IDs, transcript_full.jsonl paths) under a semantic tag for later retrieval.",
    inputSchema: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          description: "Unique semantic tag for this milestone within the conversation (e.g. 'auth-audit-v1')."
        },
        summary: {
          type: "string",
          description: "Dense structured summary preserving invariants, decisions, and ruled-out paths."
        },
        raw_pointers: {
          type: "array",
          items: { type: "string" },
          description: "Optional pointers to raw sources (file:L1-L50, child conversation IDs, log paths)."
        },
        scope: {
          type: "string",
          description: "Optional scope label (e.g. 'milestone', 'subagent', 'debug'). Defaults to 'milestone'."
        },
        conversation_id: {
          type: "string",
          description: "Optional conversation ID override."
        }
      },
      required: ["tag", "summary"]
    }
  },
  {
    name: "nooa_retrieve",
    description:
      "Retrieve archived milestone summaries and raw pointers by exact tag, FTS5/substring query, or list recent archives.",
    inputSchema: {
      type: "object",
      properties: {
        tag: {
          type: "string",
          description: "Exact semantic tag to retrieve."
        },
        query: {
          type: "string",
          description: "Keywords to search across archived tags, summaries, and raw pointers."
        },
        conversation_id: {
          type: "string",
          description: "Optional conversation ID filter."
        },
        all_sessions: {
          type: "boolean",
          description: "Search across all conversations instead of only the active one."
        },
        limit: {
          type: "integer",
          description: "Maximum number of results (default 5, max 25)."
        }
      }
    }
  },
  {
    name: "nooa_checkpoint",
    description:
      "Save a high-fidelity model-authored state checkpoint to SQLite (and optionally a scratch markdown file) and optionally relay execution to a fresh Antigravity conversation.",
    inputSchema: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "Current task goal and acceptance criteria."
        },
        verified_invariants: {
          type: "array",
          items: { type: "string" },
          description: "Facts, constraints, and invariants verified so far."
        },
        ruled_out: {
          type: "array",
          items: { type: "string" },
          description: "Hypotheses or approaches already ruled out (prevents repeating dead ends)."
        },
        changed_files: {
          type: "array",
          items: { type: "string" },
          description: "Files modified or created so far."
        },
        next_action: {
          type: "string",
          description: "Exact next step to execute after handoff or compaction."
        },
        archive_tags: {
          type: "array",
          items: { type: "string" },
          description: "Related nooa_archive tags for on-demand raw retrieval."
        },
        artifact_dir: {
          type: "string",
          description: "Optional artifact directory; writes <artifact_dir>/scratch/nooa-context-checkpoint.md."
        },
        relay: {
          type: "boolean",
          description: "If true, attempt to start a fresh Antigravity conversation via ConversationService/CreateConversation."
        },
        conversation_id: {
          type: "string",
          description: "Active conversation ID (recommended so checkpoints, merged archives, and relay projectId bind to the exact session)."
        }
      },
      required: ["goal", "verified_invariants", "next_action"]
    }
  }
];

function resolveCurrentVariableTokens(cid, explicitPath) {
  const resolvedPath = resolveTranscriptPath({ transcriptPath: explicitPath, conversationId: cid });
  if (!resolvedPath) return 0;
  const telemetry = buildSessionTelemetry(resolvedPath);
  return telemetry.found ? telemetry.summary.variableTokens : 0;
}

function handleStatus(args) {
  const cid = resolveCid(args);
  const resolvedPath = resolveTranscriptPath({
    transcriptPath: args.transcript_path,
    conversationId: cid
  });
  const cfg = loadNooaConfig({ conversationId: cid });
  const signalState = store.getSignalState(cid);
  const telemetry = buildSessionTelemetry(resolvedPath, { config: cfg, signalState, dbPath: store.dbPath });
  const effectiveTtlSec = telemetry.thresholds?.ttlSeconds || cfg.ttlSeconds;
  const stats = analyzeTranscript(resolvedPath, { ttlMs: effectiveTtlSec * 1000 });
  const archives = store.listArchives({ conversationId: cid, limit: 10 });
  const latestCheckpoint = store.getLatestCheckpoint(cid);

  const s = telemetry.summary;
  const reg = s.regime;
  const be = s.breakEven;
  const envLabel = cfg.envelopeTokens > 0 ? `${formatK(cfg.envelopeTokens)} (soft, non-blocking)` : "disabled";
  const compRate =
    signalState.totalSignalsSent > 0
      ? `${signalState.totalSignalsAcked}/${signalState.totalSignalsSent} (${((signalState.totalSignalsAcked / signalState.totalSignalsSent) * 100).toFixed(0)}%)`
      : "no signals yet";

  const ttlLabel = `${formatTtlShort(effectiveTtlSec)} (${s.ttl?.source || "fallback"})`;
  const lines = [
    `## NOOA Context Status`,
    `- **Conversation**: \`${cid}\``,
    `- **Transcript**: ${stats.found ? `\`${stats.transcriptPath}\`` : "not found"}`,
    `- **Active Context**: **${stats.activeContextTokens.toLocaleString()}** tokens (${formatK(stats.activeContextTokens)}, variable=${formatK(s.variableTokens)}, ΔN_var=+${formatK(reg.deltaVarTokens)}, source: \`${stats.tokenSource}\`)`,
    `- **Live Regime**: **${reg.labelEn}** (\`${reg.key}\`) — ${reg.reasonEn}`,
    `- **Latest Turn**: model=\`${stats.latestModel || "unknown"}\`, step=${stats.latestStepIndex ?? "-"}, uncached=${stats.latestInputTokens.toLocaleString()}, cache_read=${stats.latestCacheReadTokens.toLocaleString()}, hit_rate=**${formatPct(stats.latestCacheHitRate)}**, idle=${s.idleSecondsNow}s, ttl=${ttlLabel}`,
    `- **Break-Even ROI**: stay_cost=**${formatK(be.stayCostTokens)}/turn**, K*=**${be.kStar} turns**${be.isColdNow ? ` (TTL cold: relay saves ~${formatK(be.coldSaveFirstTurnTokens)} on turn 1)` : ""}`,
    `- **Session Cache**: overall=**${formatPct(stats.sessionOverallHitRate)}**, warm_steady_state=**${formatPct(stats.sessionWarmHitRate)}** (${stats.plannerTurns} planner turns)`,
    `- **Compliance & Envelope**: acked=${compRate}, soft_envelope=${envLabel}, model_window=${formatK(cfg.modelWindowTokens)}`
  ];

  if (stats.cacheBreaks.length > 0) {
    lines.push(`- **Cache Breaks (${stats.cacheBreaks.length})**:`);
    for (const b of stats.cacheBreaks.slice(-5)) {
      lines.push(
        `  - step ${b.stepIndex}: ${b.prevActive.toLocaleString()} -> cache_read ${b.cacheRead.toLocaleString()} (${b.reason}: \`${b.prevModel}\` -> \`${b.model}\`)`
      );
    }
  } else {
    lines.push(`- **Cache Breaks**: 0`);
  }

  if (archives.length > 0) {
    lines.push(`- **Archived Tags (${archives.length})**: ${archives.map((a) => `\`${a.tag}\``).join(", ")}`);
  } else {
    lines.push(`- **Archived Tags**: none`);
  }

  if (latestCheckpoint) {
    lines.push(
      `- **Latest Checkpoint**: #${latestCheckpoint.id} (${latestCheckpoint.createdAt}) — ${latestCheckpoint.goal}`
    );
  }

  return lines.join("\n");
}

function handleArchive(args) {
  const cid = resolveCid(args);
  const saved = store.upsertArchive({
    conversationId: cid,
    tag: args.tag,
    scope: args.scope || "milestone",
    summary: args.summary,
    rawPointers: args.raw_pointers || []
  });

  const currentVarTokens = resolveCurrentVariableTokens(cid);
  store.recordSignalAck(cid, currentVarTokens);

  const lines = [
    `## Archived Milestone: \`${saved.tag}\``,
    `- **Conversation**: \`${saved.conversationId}\``,
    `- **Scope**: \`${saved.scope}\``,
    `- **Saved At**: ${saved.createdAt}`,
    `- **Anchor Refreshed**: variable_anchor=${formatK(currentVarTokens)} (compliance acknowledged)`
  ];
  if (saved.rawPointers.length > 0) {
    lines.push(`- **Raw Pointers**: ${saved.rawPointers.map((p) => `\`${p}\``).join(", ")}`);
  }
  lines.push(`\nRetrieve later with \`nooa_retrieve(tag="${saved.tag}")\`.`);
  return lines.join("\n");
}

function handleRetrieve(args) {
  const cid = resolveCid(args);
  const allSessions = Boolean(args.all_sessions);
  const limit = args.limit ?? 5;

  let rows = [];
  if (typeof args.tag === "string" && args.tag.trim()) {
    rows = store.getArchiveByTag(args.tag, { conversationId: cid, allSessions });
  } else if (typeof args.query === "string" && args.query.trim()) {
    rows = store.searchArchives(args.query, { conversationId: cid, allSessions, limit });
  } else {
    rows = store.listArchives({ conversationId: cid, allSessions, limit });
  }

  if (rows.length === 0) {
    return `## NOOA Context Retrieve\nNo matching archives found (conversation=\`${cid}\`, all_sessions=${allSessions}).`;
  }

  const lines = [`## NOOA Context Retrieve (${rows.length} match${rows.length === 1 ? "" : "es"})`];
  for (const r of rows) {
    lines.push(`\n### \`${r.tag}\` (${r.scope}, ${r.createdAt})`);
    lines.push(r.summary);
    if (r.rawPointers.length > 0) {
      lines.push(`- **Raw Pointers**: ${r.rawPointers.map((p) => `\`${p}\``).join(", ")}`);
    }
  }
  return lines.join("\n");
}

function renderCheckpointMarkdown(cid, payload, mergedArchives = []) {
  const lines = [
    `# NOOA Context Checkpoint`,
    ``,
    HANDOFF_GUIDANCE,
    ``,
    `- **Source Conversation**: \`${cid}\``,
    `- **Created At**: ${new Date().toISOString()}`,
    `- **LSM Merged Archives**: ${mergedArchives.length}`,
    ``,
    `## Goal`,
    quoteHistory(payload.goal),
    ``,
    `## Verified Invariants`,
    quoteHistory(payload.verified_invariants.map((item) => `- ${item}`).join("\n"))
  ];

  if (payload.ruled_out.length > 0) {
    lines.push(``, `## Ruled Out`, quoteHistory(payload.ruled_out.map((item) => `- ${item}`).join("\n")));
  }
  if (payload.changed_files.length > 0) {
    lines.push(``, `## Changed Files`, quoteHistory(payload.changed_files.map((item) => `- ${item}`).join("\n")));
  }
  if (mergedArchives.length > 0) {
    lines.push(``, `## Persisted Phase Archives (LSM High-Recall Ledger)`);
    for (const a of mergedArchives) {
      const pointers = a.rawPointers.length > 0 ? `\n- Raw Pointers: ${a.rawPointers.map((p) => JSON.stringify(p)).join(", ")}` : "";
      lines.push(``, quoteHistory(`### ${a.tag} (${a.scope}, ${a.createdAt})\n${a.summary}${pointers}`));
    }
  }

  const allTags = Array.from(
    new Set([...(payload.archive_tags || []), ...mergedArchives.map((a) => a.tag)])
  );
  if (allTags.length > 0) {
    lines.push(
      ``,
      `## Retrievable Archive Tags`,
      ...allTags.map((tag) => `- ${JSON.stringify(tag)}`)
    );
  }
  lines.push(``, `## Next Action`, quoteHistory(payload.next_action));
  return lines.join("\n");
}

async function tryRelayConversation(markdown, sourceConversationId = null, fallbackTitle = "", autoArchiveOnRelay = false) {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      reason: "ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN not set in MCP server environment"
    };
  }

  const scope = await resolveRelayScope(lsAddress, csrfToken, sourceConversationId);
  const body = {
    title: formatRelayTitle(scope.title, fallbackTitle),
    tags: ["nooa-context-relay"],
    prompt: [{ text: markdown }]
  };
  if (scope.projectId) {
    body.projectId = scope.projectId;
    if (scope.environmentId) {
      body.environmentId = scope.environmentId;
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
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await res.text();
      return { ok: false, reason: `HTTP ${res.status}: ${errText.slice(0, 200)}` };
    }
    const data = await res.json();
    const newId = data?.conversation?.id || null;
    let archivedSource = false;
    if (newId && autoArchiveOnRelay) {
      archivedSource = await archiveConversation(lsAddress, csrfToken, scope.resolvedConversationId || sourceConversationId);
    }
    return { ok: Boolean(newId), conversationId: newId, archivedSource };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  }
}

async function handleCheckpoint(args) {
  const cid = resolveCid(args);
  if (typeof args.goal !== "string" || !args.goal.trim()) {
    throw new Error("goal must be a non-empty string");
  }
  if (!Array.isArray(args.verified_invariants) || args.verified_invariants.length === 0) {
    throw new Error("verified_invariants must be a non-empty array");
  }
  if (typeof args.next_action !== "string" || !args.next_action.trim()) {
    throw new Error("next_action must be a non-empty string");
  }

  const payload = {
    goal: args.goal.trim(),
    verified_invariants: args.verified_invariants.map((v) => String(v).trim()).filter(Boolean),
    ruled_out: Array.isArray(args.ruled_out) ? args.ruled_out.map((v) => String(v).trim()).filter(Boolean) : [],
    changed_files: Array.isArray(args.changed_files) ? args.changed_files.map((v) => String(v).trim()).filter(Boolean) : [],
    archive_tags: Array.isArray(args.archive_tags) ? args.archive_tags.map((v) => String(v).trim()).filter(Boolean) : [],
    next_action: args.next_action.trim()
  };

  const mergedArchives = store.listArchivesAsc(cid);
  const allArchiveTags = Array.from(
    new Set([...payload.archive_tags, ...mergedArchives.map((a) => a.tag)])
  );
  payload.archive_tags = allArchiveTags;

  const markdown = renderCheckpointMarkdown(cid, payload, mergedArchives);

  let filePath = null;
  if (typeof args.artifact_dir === "string" && args.artifact_dir.trim()) {
    const scratchDir = path.join(args.artifact_dir.trim(), "scratch");
    fs.mkdirSync(scratchDir, { recursive: true });
    filePath = path.join(scratchDir, "nooa-context-checkpoint.md");
    fs.writeFileSync(filePath, markdown + "\n", "utf8");
  }

  let relayInfo = null;
  if (args.relay === true) {
    const cfg = loadNooaConfig({ conversationId: cid });
    relayInfo = await tryRelayConversation(markdown, cid, payload.goal, cfg.autoArchiveOnRelay);
  }

  const saved = store.saveCheckpoint({
    conversationId: cid,
    goal: payload.goal,
    payload,
    filePath,
    relayConversationId: relayInfo?.ok ? relayInfo.conversationId : null
  });

  const currentVarTokens = resolveCurrentVariableTokens(cid);
  store.recordSignalAck(cid, currentVarTokens);

  const out = [
    `## Checkpoint Saved (#${saved.id})`,
    `- **Conversation**: \`${cid}\``,
    `- **LSM Archives Auto-Merged**: ${mergedArchives.length}`,
    filePath ? `- **File**: \`${filePath}\`` : `- **File**: stored in SQLite only`
  ];

  if (args.relay === true) {
    if (relayInfo?.ok) {
      out.push(`- **Relay Conversation**: \`${relayInfo.conversationId}\` started`);
    } else {
      out.push(`- **Relay Skipped/Failed**: ${relayInfo?.reason || "unknown"} (fallback: run \`/compact\` or start a new conversation with the checkpoint block below)`);
    }
  } else {
    out.push(`- **Adaptive Dual Next**: Same-task warm continuation -> run \`/compact\`; cross-phase or TTL-cold -> re-call with \`relay: true\`.`);
  }

  out.push(``, `\`\`\`markdown`, markdown, `\`\`\``);
  return out.join("\n");
}

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResponse(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendJson({ jsonrpc: "2.0", id, error: err });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    sendError(null, -32700, "Parse error", String(err));
    return;
  }

  const { id, method, params } = req;

  // Notifications carry no id and must not receive a response
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        if (typeof params?.sessionId === "string" && params.sessionId.trim()) {
          currentSessionId = params.sessionId.trim();
        }
        sendResponse(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "nooa-context", version: "0.1.0" }
        });
        break;
      }

      case "ping": {
        sendResponse(id, {});
        break;
      }

      case "tools/list": {
        sendResponse(id, { tools: TOOL_DEFINITIONS });
        break;
      }

      case "tools/call": {
        const toolName = params?.name;
        const args = params?.arguments || {};
        if (typeof params?._meta?.conversationId === "string" && params._meta.conversationId.trim()) {
          currentSessionId = params._meta.conversationId.trim();
        }

        try {
          let text;
          if (toolName === "nooa_status") {
            text = handleStatus(args);
          } else if (toolName === "nooa_archive") {
            text = handleArchive(args);
          } else if (toolName === "nooa_retrieve") {
            text = handleRetrieve(args);
          } else if (toolName === "nooa_checkpoint") {
            text = await handleCheckpoint(args);
          } else {
            sendError(id, -32601, `Unknown tool: ${toolName}`);
            return;
          }

          sendResponse(id, {
            content: [{ type: "text", text }],
            isError: false
          });
        } catch (toolErr) {
          sendResponse(id, {
            content: [{ type: "text", text: `Tool error (${toolName}): ${toolErr?.message || String(toolErr)}` }],
            isError: true
          });
        }
        break;
      }

      default: {
        sendError(id, -32601, `Method not found: ${method}`);
        break;
      }
    }
  } catch (err) {
    sendError(id, -32603, "Internal error", String(err));
  }
});

function cleanup() {
  store.close();
}

rl.on("close", cleanup);
process.on("exit", cleanup);
process.on("SIGINT", () => {
  cleanup();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(0);
});
