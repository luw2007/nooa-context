import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { evaluatePreInvocation } from "../hooks/pre-invocation.mjs";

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
  it("enforces minActiveTokens floor, triggers incremental_archive on ΔN_var >= 50K, respects 8-turn cooldown + max 1 retry, and supports configurable non-blocking envelope", () => {
    const cid = "hook-v2-conv-1";
    const baseMs = Date.parse("2026-12-03T04:00:00.000Z");

    // Turn 1: 20K static prefix -> ΔN_var = 0 -> silent
    const turns = [{ uncached: 20000, cacheRead: 0, createdAt: new Date(baseMs).toISOString() }];
    writeTrajectory(turns);
    let res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 10000 }
    );
    assert.deepEqual(res, {});

    // Turn 2: grows by +160K variable (active 180K < 250K minActiveTokens floor) -> still silent
    turns.push({ uncached: 160000, cacheRead: 20000, createdAt: new Date(baseMs + 20000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 30000 }
    );
    assert.deepEqual(res, {});

    // Turn 3: active crosses 255K (>= 250K floor) with ΔN_var = 235K (bucket=4) -> fires incremental_archive
    turns.push({ uncached: 75000, cacheRead: 180000, createdAt: new Date(baseMs + 35000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 40000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    const msg1 = res.injectSteps[0].systemMessage.systemMessage;
    assert.match(msg1, /<nooa_context_signal kind="incremental_archive"/);
    assert.match(msg1, /VETO & IGNORE/);

    // Turns 4..10 (within 8-turn cooldown) -> completely silent (zero prompt spam)
    for (let i = 0; i < 7; i++) {
      turns.push({
        uncached: 500,
        cacheRead: 255000 + i * 500,
        createdAt: new Date(baseMs + (50 + i * 10) * 1000).toISOString()
      });
    }
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 125000 }
    );
    assert.deepEqual(res, {});

    // Turn 11 (8 turns after Turn 3, still bucket=4) -> retries once (maxRetries = 1)
    turns.push({ uncached: 500, cacheRead: 258500, createdAt: new Date(baseMs + 130000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 140000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    assert.match(res.injectSteps[0].systemMessage.systemMessage, /kind="incremental_archive"/);

    // Turns 12..20 (still bucket=4) -> retry cap reached for same episode -> silent
    for (let i = 0; i < 9; i++) {
      turns.push({
        uncached: 500,
        cacheRead: 259000 + i * 200,
        createdAt: new Date(baseMs + (150 + i * 10) * 1000).toISOString()
      });
    }
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, nowMs: baseMs + 250000 }
    );
    assert.deepEqual(res, {});

    // Configurable soft envelope (e.g. 380K with envelopeTokens=350K) -> non-blocking envelope_notice + offline recovery pack
    turns.push({ uncached: 5000, cacheRead: 375000, createdAt: new Date(baseMs + 260000).toISOString() });
    writeTrajectory(turns);
    res = evaluatePreInvocation(
      { conversationId: cid, transcriptPath: tmpTranscript },
      { dbPath: tmpDb, envelopeTokens: 350000, nowMs: baseMs + 270000 }
    );
    assert.equal(res.injectSteps?.length, 1);
    const envMsg = res.injectSteps[0].systemMessage.systemMessage;
    assert.match(envMsg, /kind="envelope_notice"/);
    assert.match(envMsg, /non_blocking="true"/);
    assert.match(envMsg, /NOT a hard stop/);
    assert.ok(fs.existsSync(path.join(tmpDir, "recovery", `${cid}.md`)));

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
});
