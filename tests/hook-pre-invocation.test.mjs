import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { evaluatePreInvocation, handleSlashCommand } from "../hooks/pre-invocation.mjs";
import { parseNooaSlashCommand } from "../lib/context-prompts.mjs";
import { saveNooaConfig } from "../lib/config.mjs";
import { getRelayBridgeDir, startRelayBridgeWatcher } from "../lib/relay.mjs";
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
      { dbPath: tmpDb, nowMs: baseMs + 400000, scanLocalHistory: false }
    );
    assert.deepEqual(belowFloor, {});

    // Above 250K governance floor (active 260K) -> emits cold_window_piggyback
    turns[1].cacheRead = 210000;
    writeTrajectory(turns);
    const res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000, scanLocalHistory: false } // 380s idle >= 300s fallback TTL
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
      { dbPath: tmpDb, nowMs: baseMs + 400000, scanLocalHistory: false }
    );
    assert.deepEqual(pausedRes, {});

    saveNooaConfig({ scope: "session", conversationId: cidPaused, paused: false }, { dbPath: tmpDb });
    const resumedRes = evaluatePreInvocation(
      { conversationId: cidPaused, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 400000, scanLocalHistory: false }
    );
    assert.equal(resumedRes.injectSteps?.length, 1);
  });

  it("dynamically learns per-model TTL from historical transcripts in auto mode", () => {
    const fakeGemini = path.join(tmpDir, "fake-gemini-ttl");
    const histDir = path.join(fakeGemini, "antigravity", "brain", "hist-60m", ".system_generated", "logs");
    fs.mkdirSync(histDir, { recursive: true });
    const baseMs = Date.parse("2026-12-05T00:00:00.000Z");
    const histRows = [{ step_index: 0, type: "USER_INPUT", content: "hi", created_at: new Date(baseMs).toISOString() }];
    let curMs = baseMs + 1000;
    let step = 1;
    // Build a realistic 60m TTL history for model "gemini-4-custom-high": warm up to 45m, cold at 70m-90m
    const intervals = [
      { dt: 1200, warm: true },
      { dt: 1800, warm: true },
      { dt: 2400, warm: true },
      { dt: 2700, warm: true },
      { dt: 4200, warm: false },
      { dt: 4800, warm: false },
      { dt: 5400, warm: false }
    ];
    histRows.push({
      step_index: step++,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-custom-high",
      input_tokens: 30000,
      cache_read_tokens: 0,
      created_at: new Date(curMs).toISOString()
    });
    for (const iv of intervals) {
      curMs += iv.dt * 1000;
      histRows.push({
        step_index: step++,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-custom-high",
        input_tokens: iv.warm ? 2000 : 40000,
        cache_read_tokens: iv.warm ? 38000 : 0,
        created_at: new Date(curMs).toISOString()
      });
    }
    fs.writeFileSync(path.join(histDir, "transcript.jsonl"), histRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const curPath = path.join(tmpDir, "dynamic-ttl-cur.jsonl");
    const tNow = baseMs + 20000000;
    fs.writeFileSync(
      curPath,
      [
        { step_index: 0, type: "USER_INPUT", content: "work", created_at: new Date(tNow).toISOString() },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-custom-high",
          input_tokens: 20000,
          cache_read_tokens: 0,
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
          created_at: new Date(tNow + 1000).toISOString()
        },
        { step_index: 2, type: "GENERIC", content: "X".repeat(180000), created_at: new Date(tNow + 2000).toISOString() },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-custom-high",
          input_tokens: 50000,
          cache_read_tokens: 210000,
          created_at: new Date(tNow + 5000).toISOString()
        }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8"
    );

    // At 400s idle (which exceeds static 300s fallback), dynamic ~57.5m TTL keeps it silent
    const warmRes = evaluatePreInvocation(
      { conversationId: "dyn-ttl-conv", transcriptPath: curPath },
      { dbPath: tmpDb, geminiDir: fakeGemini, ttlCachePath: null, nowMs: tNow + 405000 }
    );
    assert.deepEqual(warmRes, {});

    // At 3605s idle (>= dynamic ~57.5m TTL), cold_window_piggyback triggers with dynamic TTL
    const coldRes = evaluatePreInvocation(
      { conversationId: "dyn-ttl-conv", transcriptPath: curPath },
      { dbPath: tmpDb, geminiDir: fakeGemini, ttlCachePath: null, nowMs: tNow + 3605000 }
    );
    assert.equal(coldRes.injectSteps?.length, 1);
    assert.match(coldRes.injectSteps[0].systemMessage.systemMessage, /kind="cold_window_piggyback"/);
    assert.match(coldRes.injectSteps[0].systemMessage.systemMessage, /57\.5m TTL/);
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
    assert.deepEqual(parseNooaSlashCommand("[nooa-context](slashCommand;nooa-context) compact"), {
      command: "compact",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[nooa-context](slashCommand;nooa-context) export"), {
      command: "export",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[@nooa-context](skill;nooa-context)\u200b new"), {
      command: "new",
      args: ""
    });
    assert.equal(parseNooaSlashCommand("[other-skill](slashCommand;other-skill) compact"), null);
    assert.deepEqual(parseNooaSlashCommand("/nooa-context export"), { command: "export", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc new"), { command: "new", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc compact"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc /compact"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc [/compact](slashCommand;compact)"), { command: "compact", args: "" });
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
    assert.match(compactOut.injectSteps[0].errorMessage.userMessage, /\[\/compact\]\(slashCommand;compact\) .*phase-1/);

    // 2a) /nc export in pure English (lang="en")
    const exportDir = path.join(tmpDir, "export-art");
    const copiedTexts = [];
    const exportOutEn = await handleSlashCommand(
      {
        conversationId: cid,
        transcriptPath: tmpTranscript,
        artifactDirectoryPath: exportDir,
        invocationNum: 1,
        lastUserInput: "/nc export"
      },
      {
        dbPath: tmpDb,
        lang: "en",
        copyToClipboard: (txt) => {
          copiedTexts.push(txt);
          return true;
        }
      }
    );
    assert.equal(exportOutEn.terminationBehavior, "terminate");
    const exportedFile = path.join(exportDir, "scratch", "nooa-context-export.md");
    assert.ok(fs.existsSync(exportedFile));
    assert.equal(copiedTexts.length, 1);
    assert.match(exportOutEn.injectSteps[0].errorMessage.userMessage, /Copied to Clipboard/);
    assert.equal(/[\u4e00-\u9fff]/.test(exportOutEn.injectSteps[0].errorMessage.userMessage), false);
    assert.match(exportOutEn.injectSteps[0].errorMessage.userMessage, /nooa-context-export\.md/);
    assert.match(fs.readFileSync(exportedFile, "utf8"), /Completed auth refactor/);

    // 2b) /nc export in pure Chinese (lang="zh")
    const exportOutZh = await handleSlashCommand(
      {
        conversationId: cid,
        transcriptPath: tmpTranscript,
        artifactDirectoryPath: exportDir,
        invocationNum: 2,
        lastUserInput: "/nc export"
      },
      {
        dbPath: tmpDb,
        lang: "zh",
        copyToClipboard: () => true
      }
    );
    assert.match(exportOutZh.injectSteps[0].errorMessage.userMessage, /已复制到剪贴板/);
    assert.doesNotMatch(exportOutZh.injectSteps[0].errorMessage.userMessage, /0 Token\b/);

    // 3) /nooa-context new relays via mock ConversationService at 0 tokens, uses annotations.title -> "Title (1)",
    // and respects autoArchiveOnRelay (default false, archives source only when enabled)
    let createdReqBody = null;
    const updateCalls = [];
    const mockLs = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/GetConversation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: cid,
              metadata: { projectId: "proj-1" },
              annotations: { title: "Inkling-2-mini-rtx vs J-Space V2.5" },
              state: { summary: "https://example.com/raw-first-prompt" }
            })
          );
          return;
        }
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/CreateConversation") {
          createdReqBody = raw ? JSON.parse(raw) : null;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: "zero-tok-relay-42" } }));
          return;
        }
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/UpdateConversation") {
          updateCalls.push(raw ? JSON.parse(raw) : null);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: cid, annotations: { archived: true } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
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
      assert.match(newOut.injectSteps[0].errorMessage.userMessage, /conversation:\/\/zero-tok-relay-42/);
      assert.equal(createdReqBody?.title, "Inkling-2-mini-rtx vs J-Space V2.5 (1)");
      assert.equal(updateCalls.length, 0);

      // Enable autoArchiveOnRelay -> source conversation is archived after relay succeeds
      saveNooaConfig({ scope: "global", autoArchiveOnRelay: true }, { dbPath: tmpDb });
      const archivedOut = await handleSlashCommand(
        {
          conversationId: cid,
          transcriptPath: tmpTranscript,
          invocationNum: 2,
          lastUserInput: "/nooa-context new"
        },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok", lang: "zh" }
      );
      assert.equal(archivedOut.terminationBehavior, "terminate");
      assert.match(archivedOut.injectSteps[0].errorMessage.userMessage, /已归档源会话/);
      assert.deepEqual(updateCalls, [{ conversationId: cid, annotations: { archived: true } }]);
      saveNooaConfig({ scope: "global", autoArchiveOnRelay: false }, { dbPath: tmpDb });

      // 3b) Distinct slash command (/nooa-context new) still intercepts when transcript tail is ERROR_MESSAGE from prior /nooa-context compact,
      // while re-entering the same /nooa-context compact after ERROR_MESSAGE is blocked.
      const postErrTranscript = path.join(tmpDir, "post-err-slash.jsonl");
      fs.writeFileSync(
        postErrTranscript,
        [
          { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>" },
          { step_index: 1, type: "ERROR_MESSAGE", content: "" }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );
      const sameCmdAfterErr = await handleSlashCommand(
        { conversationId: cid, transcriptPath: postErrTranscript, lastUserInput: "/nooa-context compact" },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(sameCmdAfterErr, null);

      const newCmdAfterErr = await handleSlashCommand(
        { conversationId: cid, transcriptPath: postErrTranscript, lastUserInput: "/nooa-context new" },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(newCmdAfterErr?.terminationBehavior, "terminate");
      assert.match(newCmdAfterErr.injectSteps[0].errorMessage.userMessage, /conversation:\/\/zero-tok-relay-42/);
    } finally {
      mockLs.close();
    }

    // 4) Still intercepts when cumulative invocationNum > 1 (multi-turn conversations)
    const compactCopied = [];
    const multiTurn = await handleSlashCommand(
      { conversationId: cid, transcriptPath: tmpTranscript, invocationNum: 15, lastUserInput: "/nc compact" },
      {
        dbPath: tmpDb,
        copyToClipboard: (txt) => {
          compactCopied.push(txt);
          return true;
        }
      }
    );
    assert.equal(multiTurn.terminationBehavior, "terminate");
    assert.equal(compactCopied.length, 1);
    assert.match(compactCopied[0], /^\[\/compact\]\(slashCommand;compact\) /);
    assert.match(multiTurn.injectSteps[0].errorMessage.userMessage, /\[\/compact\]\(slashCommand;compact\) /);
  });

  it("relays /nooa-context new through local Sidecar bridge when hook lacks LS credentials", async () => {
    const bridgeDirRoot = fs.mkdtempSync(path.join(tmpDir, "bridge-"));
    const bridgeDb = path.join(bridgeDirRoot, "nooa-context.db");
    const cid = "hook-bridge-conv";
    writeTrajectory([{ uncached: 30000, cacheRead: 120000, createdAt: "2026-12-08T10:00:00.000Z" }]);

    // 1) Without running Sidecar bridge, fails fast to clipboard fallback
    const fallbackOut = await handleSlashCommand(
      { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nooa-context new" },
      { dbPath: bridgeDb, lsAddress: "", csrfToken: "", lang: "zh", copyToClipboard: () => true }
    );
    assert.equal(fallbackOut?.terminationBehavior, "terminate");
    assert.match(fallbackOut.injectSteps[0].errorMessage.userMessage, /未检测到运行中的 NOOA Sidecar/);

    // 2) With active Sidecar bridge watcher, creates relay (with autoSwitched) without LS env vars in hook
    const receivedReqs = [];
    const watcher = startRelayBridgeWatcher({
      dbPath: bridgeDb,
      onRequest: async (req) => {
        receivedReqs.push(req);
        return { ok: true, conversationId: "relay-bridge-new-1", archivedSource: true, autoSwitched: true };
      }
    });
    try {
      const bridgedOut = await handleSlashCommand(
        { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nooa-context new Bridge Title" },
        { dbPath: bridgeDb, lsAddress: "", csrfToken: "", lang: "zh", copyToClipboard: () => false }
      );
      assert.equal(bridgedOut?.terminationBehavior, "terminate");
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /conversation:\/\/relay-bridge-new-1/);
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /已归档源会话/);
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /已自动切换/);
      assert.equal(receivedReqs[0]?.action, "relay");
      assert.equal(receivedReqs[0]?.conversationId, cid);
      assert.equal(receivedReqs[0]?.title, "Bridge Title");
      assert.match(receivedReqs[0]?.packMarkdown || "", /NOOA Context Zero-Inference Recovery Pack/);

      // /nc compact stays 0-token ultra-short clipboard copy (pill on App/IDE, plain /compact on CLI)
      const copiedCompact = [];
      const localCompact = await handleSlashCommand(
        { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nc compact" },
        {
          dbPath: bridgeDb,
          lang: "zh",
          copyToClipboard: (txt) => {
            copiedCompact.push(txt);
            return true;
          }
        }
      );
      assert.equal(localCompact?.terminationBehavior, "terminate");
      assert.equal(receivedReqs.length, 1);
      assert.equal(copiedCompact.length, 1);
      assert.match(copiedCompact[0], /^\[\/compact\]\(slashCommand;compact\) /);
      assert.equal(/[\r\n]/.test(copiedCompact[0]), false);
      assert.ok(copiedCompact[0].length <= 140);

      // /nc compact references authored checkpoint ID (skipping synthetic relay stubs) and uses plain /compact on CLI
      const fullRefDir = path.join(tmpDir, "antigravity-cli", "brain", cid, ".system_generated", "logs");
      fs.mkdirSync(fullRefDir, { recursive: true });
      const baseTr = path.join(fullRefDir, "transcript.jsonl");
      const fullTr = path.join(fullRefDir, "transcript_full.jsonl");
      fs.copyFileSync(tmpTranscript, baseTr);
      fs.copyFileSync(tmpTranscript, fullTr);
      const cpStore = new NooaContextStore(bridgeDb);
      const authoredCp = cpStore.saveCheckpoint({
        conversationId: cid,
        goal: "Authored before stub",
        payload: { verified_invariants: ["OK"] }
      });
      cpStore.saveCheckpoint({
        conversationId: cid,
        goal: "Zero-Token Relay (0 LSM archives merged)",
        payload: { goal: "stub" },
        relayConversationId: "relay-stub-id"
      });
      cpStore.close();

      let copiedFull = "";
      const fullCompact = await handleSlashCommand(
        { conversationId: cid, transcriptPath: baseTr, lastUserInput: "/nc compact keep auth notes" },
        {
          dbPath: bridgeDb,
          lang: "en",
          copyToClipboard: (txt) => {
            copiedFull = txt;
            return true;
          }
        }
      );
      assert.equal(fullCompact?.terminationBehavior, "terminate");
      assert.match(copiedFull, /^\/compact /);
      assert.doesNotMatch(copiedFull, /slashCommand;compact/);
      assert.match(copiedFull, new RegExp(`cp#${authoredCp.id}\\b`));
      assert.match(copiedFull, /keep auth notes/);
      assert.ok(copiedFull.length <= 140);

      const leftover = fs.readdirSync(getRelayBridgeDir(bridgeDb)).filter((f) => f.endsWith(".json"));
      assert.deepEqual(leftover, []);
    } finally {
      watcher.close();
    }
  });
});
