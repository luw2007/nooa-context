import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { evaluatePostInvocation } from "../hooks/post-invocation.mjs";
import { evaluatePreInvocation, handleSlashCommand, parseNooaSlashCommand } from "../hooks/pre-invocation.mjs";
import { saveNooaConfig } from "../lib/config.mjs";
import { NooaContextStore } from "../lib/store.mjs";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const HOOK_PATH = path.join(PLUGIN_DIR, "hooks", "pre-invocation.mjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-hook-test-"));
const tmpDb = path.join(tmpDir, "hook.db");
const tmpTranscript = path.join(tmpDir, "transcript.jsonl");

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTrajectory(turns) {
  const rows = [];
  let step = 0;
  rows.push({ step_index: step++, type: "USER_INPUT", content: "<USER_REQUEST>Build NOOA v2</USER_REQUEST>" });
  for (const t of turns) {
    if (t.toolBytes) {
      rows.push({
        step_index: step++,
        type: "GENERIC",
        content: "x".repeat(t.toolBytes),
        created_at: t.createdAt
      });
    }
    rows.push({
      step_index: step++,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon",
      input_tokens: t.uncached,
      cache_read_tokens: t.cacheRead,
      output_tokens: 150,
      created_at: t.createdAt,
      tool_calls: t.toolCalls || []
    });
  }
  fs.writeFileSync(tmpTranscript, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

function invokeHook(stdinPayload, extraEnv = {}) {
  return spawnSync("node", [HOOK_PATH], {
    input: typeof stdinPayload === "string" ? stdinPayload : JSON.stringify(stdinPayload),
    env: { ...process.env, NOOA_CTX_DB_PATH: tmpDb, ...extraEnv },
    encoding: "utf8"
  });
}

describe("hooks/pre-invocation.mjs (NOOA v2 multi-modal signals & cooldown)", () => {
  it("does not inject incremental_archive on ΔN_var growth, supports configurable non-blocking envelope, and respects 8-turn cooldown + max 1 retry", () => {
    const cid = "hook-v2-conv-1";
    const baseMs = Date.parse("2026-12-03T04:00:00.000Z");

    // Turn 1: 20K static prefix -> silent
    const turns = [{ uncached: 20000, cacheRead: 0, createdAt: new Date(baseMs).toISOString() }];
    writeTrajectory(turns);
    let res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 10000 }
    );
    assert.deepEqual(res, {});

    // Turn 2: grows by +160K variable (active 180K < 250K floor) -> silent
    turns.push({ uncached: 160000, cacheRead: 20000, createdAt: new Date(baseMs + 20000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 30000 }
    );
    assert.deepEqual(res, {});

    // Turn 3: active crosses 255K with ΔN_var = 235K -> incremental_archive disabled -> silent
    turns.push({ uncached: 75000, cacheRead: 180000, createdAt: new Date(baseMs + 35000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 40000 }
    );
    assert.deepEqual(res, {});

    // Turn 4: crosses configurable soft envelope (380K with envelopeTokens=350K) -> non-blocking envelope_notice + offline recovery pack
    turns.push({ uncached: 5000, cacheRead: 375000, createdAt: new Date(baseMs + 50000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 60000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    const envMsg = res.injectSteps[0].systemMessage.systemMessage;
    assert.match(envMsg, /kind="envelope_notice"/);
    assert.match(envMsg, /non_blocking="true"/);
    assert.match(envMsg, /NOT a hard stop/);
    assert.ok(fs.existsSync(path.join(tmpDir, "recovery", `${cid}.md`)));

    // Turns 5..11 (within 8-turn cooldown) -> completely silent
    for (let i = 0; i < 7; i++) {
      turns.push({
        uncached: 500,
        cacheRead: 380000 + i * 500,
        createdAt: new Date(baseMs + (70 + i * 10) * 1000).toISOString()
      });
    }
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 145000 }
    );
    assert.deepEqual(res, {});

    // Turn 12 (8 turns after Turn 4, same 350K-400K bucket) -> retries once (maxRetries = 1)
    turns.push({ uncached: 500, cacheRead: 383500, createdAt: new Date(baseMs + 150000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 160000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    assert.match(res.injectSteps[0].systemMessage.systemMessage, /kind="envelope_notice"/);

    // Turns 13..21 (same bucket) -> retry cap reached -> silent
    for (let i = 0; i < 9; i++) {
      turns.push({
        uncached: 500,
        cacheRead: 384000 + i * 200,
        createdAt: new Date(baseMs + (170 + i * 10) * 1000).toISOString()
      });
    }
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 270000 }
    );
    assert.deepEqual(res, {});

    // Setting envelopeTokens=0 disables envelope notice completely
    const cidDisabled = "hook-v2-disabled-env";
    res = evaluatePreInvocation(
      { conversationId: cidDisabled, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 0, deltaVarTokens: 999999, nowMs: baseMs + 270000 }
    );
    assert.deepEqual(res, {});
  });

  it("emits non-interrupting cold_window_piggyback only above minActiveTokens when idle >= 300s with reclaimable bloat", () => {
    const cid = "hook-v2-cold-1";
    const baseMs = Date.parse("2026-12-03T05:00:00.000Z");
    const turns = [
      {
        uncached: 20000,
        cacheRead: 0,
        createdAt: new Date(baseMs).toISOString(),
        toolCalls: [{ name: "run_command", args: { CommandLine: "npm test" } }]
      },
      {
        toolBytes: 180000,
        uncached: 50000,
        cacheRead: 20000,
        createdAt: new Date(baseMs + 20000).toISOString()
      }
    ];
    writeTrajectory(turns);
    // Below 250K governance floor (active 70K) -> silent even after 300s idle
    const belowFloor = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000 }
    );
    assert.deepEqual(belowFloor, {});

    // Above 250K governance floor (active 260K) -> emits cold_window_piggyback
    turns[1].cacheRead = 210000;
    writeTrajectory(turns);
    const res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000 } // 380s idle >= 300s TTL
    );
    assert.equal(res.injectSteps?.length, 1);
    const msg = res.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg, /kind="cold_window_piggyback"/);
    assert.match(msg, /Answer the user's current request directly first/);

    // Session pause hot-control bypasses PreInvocation immediately without restart
    const cidPaused = "hook-v2-paused-1";
    saveNooaConfig({ scope: "session", conversationId: cidPaused, paused: true }, { dbPath: tmpDb });
    const pausedRes = evaluatePreInvocation(
      { conversationId: cidPaused, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000 }
    );
    assert.deepEqual(pausedRes, {});

    saveNooaConfig({ scope: "session", conversationId: cidPaused, paused: false }, { dbPath: tmpDb });
    const resumedRes = evaluatePreInvocation(
      { conversationId: cidPaused, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000 }
    );
    assert.equal(resumedRes.injectSteps?.length, 1);
  });

  it("fails open with {} on malformed stdin or missing transcript", () => {
    const badJson = invokeHook("{not-json");
    assert.equal(badJson.status, 0);
    assert.deepEqual(JSON.parse(badJson.stdout.trim()), {});

    const missingPath = invokeHook({
      conversationId: "missing-conv-xyz",
      transcriptPath: path.join(tmpDir, "missing.jsonl")
    });
    assert.equal(missingPath.status, 0);
    assert.deepEqual(JSON.parse(missingPath.stdout.trim()), {});
  });

  it("evaluates cold_window_piggyback against incoming Planner track idle & configured TTL in orchestrator mode", () => {
    const cid = "hook-orch-cold-1";
    const baseMs = Date.parse("2026-12-05T08:00:00.000Z");
    const orchTranscript = path.join(tmpDir, "orch-hook.jsonl");
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Plan big refactor</USER_REQUEST>", created_at: new Date(baseMs).toISOString() },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [
          { name: "read_file", args: { Path: "a.js" } },
          { name: "read_file", args: { Path: "a.js" } }
        ],
        created_at: new Date(baseMs + 2000).toISOString()
      },
      { step_index: 2, type: "GENERIC", content: "X".repeat(120000), created_at: new Date(baseMs + 3000).toISOString() },
      { step_index: 3, type: "GENERIC", content: "X".repeat(120000), created_at: new Date(baseMs + 4000).toISOString() },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 240000,
        cache_read_tokens: 20000,
        tool_calls: [{ name: "exit_plan_mode", args: {} }],
        created_at: new Date(baseMs + 5000).toISOString()
      },
      { step_index: 5, type: "GENERIC", content: "plan ok", created_at: new Date(baseMs + 8000).toISOString() },
      { step_index: 6, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: new Date(baseMs + 9000).toISOString() },
      // Executor finishes 400s later (Executor idle = 5s, Planner idle = 400s >= 300s)
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen-high",
        input_tokens: 255000,
        cache_read_tokens: 0,
        created_at: new Date(baseMs + 400000).toISOString()
      }
    ];
    fs.writeFileSync(orchTranscript, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: orchTranscript },
      { dbPath: tmpDb, ttlSeconds: 300, nowMs: baseMs + 405000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    assert.match(res.injectSteps[0].systemMessage.systemMessage, /kind="cold_window_piggyback"/);

    // With 3600s TTL, Planner is NOT cold yet and message reports 60m TTL when triggered after 3700s
    const warm3600 = evaluatePreInvocation(
      { conversationId: "hook-orch-3600", transcriptPath: orchTranscript },
      { dbPath: tmpDb, ttlSeconds: 3600, nowMs: baseMs + 405000 }
    );
    assert.deepEqual(warm3600, {});

    const cold3600 = evaluatePreInvocation(
      { conversationId: "hook-orch-3600", transcriptPath: orchTranscript },
      { dbPath: tmpDb, ttlSeconds: 3600, nowMs: baseMs + 3705000 }
    );
    assert.equal(cold3600.injectSteps?.length, 1);
    assert.match(cold3600.injectSteps[0].systemMessage.systemMessage, /60m TTL/);

    // R2-5: envelope_notice uses incoming Planner activeTokens consistently (not latest Executor activeTokens)
    const envOrchPath = path.join(tmpDir, "orch-env-hook.jsonl");
    fs.writeFileSync(
      envOrchPath,
      [
        { step_index: 0, type: "USER_INPUT", content: "Plan", created_at: new Date(baseMs).toISOString() },
        { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 380000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: new Date(baseMs + 2000).toISOString() },
        { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: new Date(baseMs + 3000).toISOString() },
        { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 40000, cache_read_tokens: 0, created_at: new Date(baseMs + 5000).toISOString() }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8"
    );
    const envRes = evaluatePreInvocation(
      { conversationId: "hook-orch-env-1", transcriptPath: envOrchPath },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 10000 }
    );
    assert.equal(envRes.injectSteps?.length, 1);
    assert.match(envRes.injectSteps[0].systemMessage.systemMessage, /active_tokens="380000"/);

    // R3-2: Trailing CHECKPOINT suppresses pre-invocation reminder until a post-checkpoint turn exists
    const trailingCpPath = path.join(tmpDir, "trailing-cp.jsonl");
    fs.writeFileSync(
      trailingCpPath,
      [
        { step_index: 0, type: "USER_INPUT", content: "Plan", created_at: new Date(baseMs).toISOString() },
        { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 380000, cache_read_tokens: 0, created_at: new Date(baseMs + 2000).toISOString() },
        { step_index: 2, type: "CHECKPOINT", content: "Compacted", created_at: new Date(baseMs + 3000).toISOString() }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8"
    );
    const trailingCpRes = evaluatePreInvocation(
      { conversationId: "hook-trailing-cp", transcriptPath: trailingCpPath },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 400000 }
    );
    assert.deepEqual(trailingCpRes, {});

    // R3-4: cold_window_piggyback shares signature across advancing Executor turns so retry ceiling enforces dedup
    const coldDedupPath = path.join(tmpDir, "orch-cold-dedup.jsonl");
    const coldRows = [
      { step_index: 0, type: "USER_INPUT", content: "Plan", created_at: new Date(baseMs).toISOString() },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [{ name: "read_file", args: { Path: "a.js" } }, { name: "read_file", args: { Path: "a.js" } }],
        created_at: new Date(baseMs + 2000).toISOString()
      },
      { step_index: 2, type: "GENERIC", content: "X".repeat(120000), created_at: new Date(baseMs + 3000).toISOString() },
      { step_index: 3, type: "GENERIC", content: "X".repeat(120000), created_at: new Date(baseMs + 4000).toISOString() },
      { step_index: 4, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 240000, cache_read_tokens: 20000, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: new Date(baseMs + 5000).toISOString() },
      { step_index: 5, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: new Date(baseMs + 6000).toISOString() },
      { step_index: 6, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 20000, cache_read_tokens: 0, created_at: new Date(baseMs + 400000).toISOString() }
    ];
    fs.writeFileSync(coldDedupPath, coldRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const cold1 = evaluatePreInvocation(
      { conversationId: "hook-cold-dedup", transcriptPath: coldDedupPath },
      { dbPath: tmpDb, ttlSeconds: 300, cooldownTurns: 1, maxRetries: 1, nowMs: baseMs + 405000 }
    );
    assert.equal(cold1.injectSteps?.length, 1);

    coldRows.push({ step_index: 7, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 22000, cache_read_tokens: 18000, created_at: new Date(baseMs + 406000).toISOString() });
    fs.writeFileSync(coldDedupPath, coldRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const cold2 = evaluatePreInvocation(
      { conversationId: "hook-cold-dedup", transcriptPath: coldDedupPath },
      { dbPath: tmpDb, ttlSeconds: 300, cooldownTurns: 1, maxRetries: 1, nowMs: baseMs + 407000 }
    );
    assert.equal(cold2.injectSteps?.length, 1);

    coldRows.push({ step_index: 8, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 24000, cache_read_tokens: 20000, created_at: new Date(baseMs + 408000).toISOString() });
    fs.writeFileSync(coldDedupPath, coldRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const cold3 = evaluatePreInvocation(
      { conversationId: "hook-cold-dedup", transcriptPath: coldDedupPath },
      { dbPath: tmpDb, ttlSeconds: 300, cooldownTurns: 1, maxRetries: 1, nowMs: baseMs + 409000 }
    );
    assert.deepEqual(cold3, {});
  });

  it("intercepts /nooa-context new|compact|export at zero tokens via PreInvocation", async () => {
    assert.deepEqual(parseNooaSlashCommand("<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"), {
      command: "compact",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[/nooa-context](slashCommand;nooa-context) relay next phase"), {
      command: "new",
      args: "next phase"
    });
    assert.deepEqual(parseNooaSlashCommand("/nooa-context export"), { command: "export", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc new"), { command: "new", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc compact"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc export"), { command: "export", args: "" });
    assert.equal(parseNooaSlashCommand("请帮我修改 /nooa-context new 的逻辑"), null);
    assert.equal(parseNooaSlashCommand("这里提到 /nc new 但不是指令"), null);

    const cid = "hook-slash-conv";
    const store = new NooaContextStore(tmpDb);
    store.upsertArchive({ conversationId: cid, tag: "phase-1", summary: "Completed auth refactor" });
    store.close();

    writeTrajectory([{ uncached: 42000, cacheRead: 18000, createdAt: "2026-12-06T02:00:00.000Z" }]);

    // 1) /nooa-context compact via subprocess
    const compactRun = invokeHook({
      conversationId: cid,
      transcriptPath: tmpTranscript,
      invocationNum: 1,
      lastUserInput: "<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>"
    });
    assert.equal(compactRun.status, 0);
    const compactOut = JSON.parse(compactRun.stdout.trim());
    assert.equal(compactOut.terminationBehavior, "terminate");
    assert.equal(compactOut.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(compactOut.injectSteps[0].systemMessage.metadata.user_markdown, /\/compact .*phase-1/);

    // 2) /nc export writes scratch file, auto-copies, and terminates
    const exportDir = path.join(tmpDir, "export-art");
    const copiedTexts = [];
    const exportOut = await handleSlashCommand(
      {
        conversationId: cid,
        transcriptPath: tmpTranscript,
        artifactDirectoryPath: exportDir,
        invocationNum: 1,
        lastUserInput: "/nc export"
      },
      {
        dbPath: tmpDb,
        copyToClipboard: (txt) => {
          copiedTexts.push(txt);
          return true;
        }
      }
    );
    assert.equal(exportOut.terminationBehavior, "terminate");
    const exportedFile = path.join(exportDir, "scratch", "nooa-context-export.md");
    assert.ok(fs.existsSync(exportedFile));
    assert.equal(copiedTexts.length, 1);
    assert.match(exportOut.injectSteps[0].systemMessage.metadata.user_markdown, /已复制到剪贴板/);
    assert.match(exportOut.injectSteps[0].systemMessage.metadata.user_markdown, /nooa-context-export\.md/);
    assert.match(exportOut.injectSteps[0].systemMessage.metadata.user_markdown, /Completed auth refactor/);

    // 3) /nooa-context new relays via mock ConversationService at 0 tokens
    const mockLs = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/product.v1.ConversationService/CreateConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ conversation: { id: "zero-tok-relay-42" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    try {
      const lsPort = mockLs.address().port;
      const newOut = await handleSlashCommand(
        {
          conversationId: cid,
          transcriptPath: tmpTranscript,
          invocationNum: 1,
          lastUserInput: "/nooa-context new"
        },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(newOut.terminationBehavior, "terminate");
      assert.match(newOut.injectSteps[0].systemMessage.metadata.user_markdown, /conversation:\/\/zero-tok-relay-42/);
    } finally {
      mockLs.close();
    }

    // 4) Does not re-trigger when invocationNum > 1
    const skipped = await handleSlashCommand(
      { conversationId: cid, transcriptPath: tmpTranscript, invocationNum: 2, lastUserInput: "/nooa-context compact" },
      { dbPath: tmpDb }
    );
    assert.equal(skipped, null);
  });

  it("emits zero-token PostInvocation inline status bar only above thresholds with cooldown dedup", () => {
    const cid = "hook-post-bar-conv";
    const statePath = path.join(tmpDir, "post-bar-state.json");
    const baseMs = Date.parse("2026-12-06T03:00:00.000Z");

    // Healthy low context -> silent
    writeTrajectory([{ uncached: 40000, cacheRead: 10000, createdAt: new Date(baseMs).toISOString() }]);
    const low = evaluatePostInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, statePath, nowMs: baseMs + 5000 }
    );
    assert.deepEqual(low, {});

    // Crosses envelope -> emits 1-line user_markdown with empty systemMessage (0 tokens to model)
    writeTrajectory([
      { uncached: 20000, cacheRead: 0, createdAt: new Date(baseMs).toISOString() },
      { uncached: 40000, cacheRead: 320000, createdAt: new Date(baseMs + 10000).toISOString() }
    ]);
    const high1 = evaluatePostInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, statePath, envelopeTokens: 350000, cooldownTurns: 4, nowMs: baseMs + 15000 }
    );
    assert.equal(high1.terminationBehavior, undefined);
    assert.equal(high1.injectSteps?.length, 1);
    assert.equal(high1.injectSteps[0].systemMessage.systemMessage, "");
    assert.match(high1.injectSteps[0].systemMessage.metadata.user_markdown, /sidecar:\/\/nooa-context\/telemetry\//);
    assert.match(high1.injectSteps[0].systemMessage.metadata.user_markdown, /\/nc new/);

    // Immediate repeat within cooldown -> silent (no mid-turn spam)
    const high2 = evaluatePostInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, statePath, envelopeTokens: 350000, cooldownTurns: 4, nowMs: baseMs + 20000 }
    );
    assert.deepEqual(high2, {});

    // Subprocess fails open on malformed stdin
    const postHookPath = path.join(PLUGIN_DIR, "hooks", "post-invocation.mjs");
    const bad = spawnSync("node", [postHookPath], {
      input: "{not-json",
      env: { ...process.env, NOOA_CTX_DB_PATH: tmpDb },
      encoding: "utf8"
    });
    assert.equal(bad.status, 0);
    assert.deepEqual(JSON.parse(bad.stdout.trim()), {});
  });
});
