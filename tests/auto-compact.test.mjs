import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { evaluatePreInvocation } from "../hooks/pre-invocation.mjs";
import { buildCompactCommand } from "../lib/context-prompts.mjs";
import {
  evaluateAutoCompactCandidate,
  getAutoCompactStatePath,
  getSessionAutoCompactState,
  inspectTranscriptForAutoCompact,
  isCompactCommandText,
  loadAutoCompactState,
  markAutoCompactAttempt,
  markAutoCompactOutcome,
  persistCircuitEvaluation,
  resetAutoCompactSessionState,
  resolveAutoCompactParams
} from "../lib/auto-compact.mjs";
import { evaluateAutoCompactFeedback } from "../lib/auto-compact-feedback.mjs";
import { loadNooaConfig, saveNooaConfig } from "../lib/config.mjs";
import { NooaContextStore } from "../lib/store.mjs";
import { createAutoCompactRunner, sendMessageAsUser } from "../sidecars/telemetry/auto-compact-runner.mjs";

function makeTempDir(prefix = "nooa-ac-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTranscriptLines({
  turns = 8,
  activeTokens = 280000,
  cacheReadTokens = 260000,
  lastCreatedAtIso = new Date().toISOString(),
  trailingCheckpoint = false,
  trailingCompactUserInput = false
} = {}) {
  const lines = [];
  const baseMs = Date.parse(lastCreatedAtIso) - turns * 60_000;
  let stepIdx = 1;
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: stepIdx++,
        created_at: new Date(baseMs + i * 60_000).toISOString(),
        content: `<USER_REQUEST>step ${i + 1}</USER_REQUEST>`
      })
    );
    const isFirst = i === 0;
    const cacheRead = isFirst ? 0 : cacheReadTokens;
    const inp = isFirst ? activeTokens : Math.max(1000, activeTokens - cacheRead);
    lines.push(
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: stepIdx++,
        created_at: new Date(baseMs + i * 60_000 + 10_000).toISOString(),
        model: "gemini-4-neon-medium",
        input_tokens: inp,
        cache_read_tokens: cacheRead,
        output_tokens: 400
      })
    );
  }
  if (trailingCompactUserInput) {
    lines.push(
      JSON.stringify({
        type: "USER_INPUT",
        step_index: stepIdx++,
        created_at: lastCreatedAtIso,
        content: "<USER_REQUEST>[/compact](slashCommand;compact) preserve goal</USER_REQUEST>"
      })
    );
  }
  if (trailingCheckpoint) {
    lines.push(
      JSON.stringify({
        type: "CHECKPOINT",
        step_index: stepIdx++,
        created_at: lastCreatedAtIso
      })
    );
  }
  return lines.join("\n") + "\n";
}

describe("auto-compact thermal & loop-guard engine", () => {
  it("persists and loads auto-compact config fields with safe clamping", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "nooa-context.db");
    const cfg0 = loadNooaConfig({ dbPath });
    assert.equal(cfg0.autoCompactEnabled, false);
    assert.equal(cfg0.autoCompactMinTurns, 6);
    assert.equal(cfg0.autoCompactMaxIdleSec, 1800);
    assert.equal(cfg0.autoCompactMaxCount, 3);

    const saved = saveNooaConfig(
      {
        autoCompactEnabled: true,
        autoCompactMinTurns: 10,
        autoCompactMaxIdleSec: 1200,
        autoCompactMaxCount: 4
      },
      { dbPath }
    );
    assert.equal(saved.autoCompactEnabled, true);
    assert.equal(saved.autoCompactMinTurns, 10);
    assert.equal(saved.autoCompactMaxIdleSec, 1200);
    assert.equal(saved.autoCompactMaxCount, 4);

    // Session override
    const sessSaved = saveNooaConfig(
      { scope: "session", conversationId: "conv-1", autoCompactEnabled: false, autoCompactMinTurns: 12 },
      { dbPath }
    );
    assert.equal(sessSaved.autoCompactEnabled, false);
    assert.equal(sessSaved.autoCompactMinTurns, 12);
    assert.equal(loadNooaConfig({ dbPath }).autoCompactEnabled, true);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("blocks cold task activation and triggers only inside the warm thermal window", () => {
    const dir = makeTempDir();
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const cfg = {
      autoCompactEnabled: true,
      minActiveTokens: 250000,
      autoCompactMinTurns: 6,
      autoCompactMaxIdleSec: 1800,
      autoCompactMaxCount: 3,
      paused: false
    };

    // 1. Inside warm window: TTL=1800s -> coldCutoff=1620s, triggerIdle=1053s; idle=1200s (20m)
    const warmPath = path.join(dir, "warm.jsonl");
    fs.writeFileSync(
      warmPath,
      makeTranscriptLines({
        turns: 8,
        activeTokens: 280000,
        cacheReadTokens: 260000,
        lastCreatedAtIso: new Date(nowMs - 1200_000 - 10_000).toISOString()
      })
    );
    const warmInfo = inspectTranscriptForAutoCompact(warmPath, { ttlMs: 1800_000 });
    const warmEval = evaluateAutoCompactCandidate({
      conversationId: "conv-warm",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: warmInfo,
      config: cfg,
      effectiveTtlSec: 1800,
      nowMs
    });
    assert.equal(warmEval.state, "warm_window");
    assert.equal(warmEval.eligible, true);
    assert.equal(warmEval.reason, "ready_warm_window");
    assert.ok(warmEval.warmthScore > 0 && warmEval.warmthScore < 100);

    // 2. Cold cutoff guard: idle=1700s > coldCutoffSec=1620s (even though < 1800s) -> NEVER activate
    const nearColdEval = evaluateAutoCompactCandidate({
      conversationId: "conv-near-cold",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: warmInfo,
      config: cfg,
      effectiveTtlSec: 1800,
      nowMs: nowMs + 500_000
    });
    assert.equal(nearColdEval.state, "cold");
    assert.equal(nearColdEval.eligible, false);
    assert.equal(nearColdEval.reason, "ttl_cold_cutoff");
    assert.equal(nearColdEval.warmthScore, 0);

    // 3. Exceeds maxIdleSec guard: TTL=3600s, maxIdle=1800s, idle=2000s -> cold (exceeds_max_idle)
    const overMaxEval = evaluateAutoCompactCandidate({
      conversationId: "conv-over-max",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: warmInfo,
      config: cfg,
      effectiveTtlSec: 3600,
      nowMs: nowMs + 800_000
    });
    assert.equal(overMaxEval.state, "cold");
    assert.equal(overMaxEval.eligible, false);
    assert.equal(overMaxEval.reason, "exceeds_max_idle");

    // 4. Active grace guard: idle=300s < triggerIdle=1053s -> active
    const graceEval = evaluateAutoCompactCandidate({
      conversationId: "conv-grace",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: warmInfo,
      config: cfg,
      effectiveTtlSec: 1800,
      nowMs: nowMs - 900_000
    });
    assert.equal(graceEval.state, "active");
    assert.equal(graceEval.eligible, false);
    assert.equal(graceEval.reason, "within_active_grace");

    // 5. Below minTurns guard
    const shortPath = path.join(dir, "short.jsonl");
    fs.writeFileSync(
      shortPath,
      makeTranscriptLines({
        turns: 4,
        activeTokens: 280000,
        cacheReadTokens: 260000,
        lastCreatedAtIso: new Date(nowMs - 1200_000 - 10_000).toISOString()
      })
    );
    const shortEval = evaluateAutoCompactCandidate({
      conversationId: "conv-short",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: inspectTranscriptForAutoCompact(shortPath, { ttlMs: 1800_000 }),
      config: cfg,
      effectiveTtlSec: 1800,
      nowMs
    });
    assert.equal(shortEval.state, "active");
    assert.equal(shortEval.reason, "below_min_turns");

    // 6. Cache not warm (cacheReadTokens === 0) -> cold
    const uncachedEval = evaluateAutoCompactCandidate({
      conversationId: "conv-uncached",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: {
        ...warmInfo,
        lastTurn: { ...warmInfo.lastTurn, cacheReadTokens: 0, isCacheBreak: false }
      },
      config: cfg,
      effectiveTtlSec: 1800,
      nowMs
    });
    assert.equal(uncachedEval.state, "cold");
    assert.equal(uncachedEval.reason, "cache_not_warm");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("prevents infinite loops via human-input fingerprint, max count, failures, and low reduction", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "nooa-context.db");
    const statePath = getAutoCompactStatePath(dbPath);
    const nowMs = Date.parse("2026-12-07T12:00:00.000Z");
    const cfg = {
      autoCompactEnabled: true,
      minActiveTokens: 250000,
      autoCompactMinTurns: 6,
      autoCompactMaxIdleSec: 1800,
      autoCompactMaxCount: 2,
      paused: false
    };

    const tPath = path.join(dir, "loop.jsonl");
    fs.writeFileSync(
      tPath,
      makeTranscriptLines({
        turns: 8,
        activeTokens: 300000,
        cacheReadTokens: 280000,
        lastCreatedAtIso: new Date(nowMs - 1200_000 - 10_000).toISOString()
      })
    );
    const info = inspectTranscriptForAutoCompact(tPath, { ttlMs: 1800_000 });

    // Record attempt + success #1
    markAutoCompactAttempt(statePath, "conv-loop", {
      lastHumanStepIndex: info.lastHumanStepIndex,
      lastCompactStepIndex: info.lastTurn.stepIndex,
      activeTokensBefore: 300000
    });
    markAutoCompactOutcome(statePath, "conv-loop", { ok: true, maxCount: 2 });

    // Without new human input, must stay waiting_human (anti-loop!)
    const s1 = getSessionAutoCompactState(loadAutoCompactState(statePath), "conv-loop");
    const evalNoHuman = evaluateAutoCompactCandidate({
      conversationId: "conv-loop",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: info,
      config: cfg,
      effectiveTtlSec: 1800,
      sessionState: s1,
      nowMs
    });
    assert.equal(evalNoHuman.state, "waiting_human");
    assert.equal(evalNoHuman.eligible, false);
    assert.equal(evalNoHuman.reason, "no_new_human_input");

    // Low reduction (<20%): after compact still 270k vs 300k before -> opens circuit!
    const lowRedEval = evaluateAutoCompactCandidate({
      conversationId: "conv-loop",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: {
        ...info,
        lastHumanStepIndex: info.lastHumanStepIndex + 2,
        lastTurn: { ...info.lastTurn, stepIndex: info.lastTurn.stepIndex + 4, activeTokens: 270000 }
      },
      config: cfg,
      effectiveTtlSec: 1800,
      sessionState: s1,
      nowMs
    });
    assert.equal(lowRedEval.state, "circuit_open");
    assert.equal(lowRedEval.shouldOpenCircuit, "low_reduction");
    persistCircuitEvaluation(statePath, "conv-loop", lowRedEval);

    // PreInvocation hook emits auto_compact_circuit once and does not spam
    const hookOut1 = evaluatePreInvocation({ conversationId: "conv-loop", transcriptPath: tPath }, { dbPath });
    assert.ok(hookOut1.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('kind="auto_compact_circuit"'));
    const hookOut2 = evaluatePreInvocation({ conversationId: "conv-loop", transcriptPath: tPath }, { dbPath });
    assert.deepEqual(hookOut2, {});

    // Manual reset clears circuit
    const resetState = resetAutoCompactSessionState(statePath, "conv-loop");
    assert.equal(resetState.circuitOpen, false);
    assert.equal(resetState.totalAutoCount, 0);

    // Consecutive failures (2x) trip circuit
    markAutoCompactOutcome(statePath, "conv-fail", { ok: false, error: "timeout", maxCount: 3 });
    const after1 = markAutoCompactOutcome(statePath, "conv-fail", { ok: false, error: "timeout", maxCount: 3 });
    assert.equal(after1.circuitOpen, true);
    assert.equal(after1.circuitReason, "consecutive_failures");

    // Compact command recognition & message builder
    assert.equal(isCompactCommandText("<USER_REQUEST>[/compact](slashCommand;compact) foo</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>[compact](slashCommand;compact) foo</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>[@compact](slashCommand;compact)</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>\u200b  /compact\nnext line</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>/compact\tfoo</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>[@nooa-context](skill;nooa-context)\u200b compact</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>/nc /compact</USER_REQUEST>"), true);
    assert.equal(isCompactCommandText("<USER_REQUEST>/compactness</USER_REQUEST>"), false);
    assert.equal(isCompactCommandText("<USER_REQUEST>normal message</USER_REQUEST>"), false);

    const zhCmd = buildCompactCommand({
      archives: [null, { tag: "" }, { tag: "m1" }],
      checkpointId: 9,
      transcriptPath: "/tmp/transcript_full.jsonl",
      lang: "zh"
    });
    assert.ok(zhCmd.startsWith("[/compact](slashCommand;compact)"));
    assert.match(zhCmd, /"checkpoint":9/);
    assert.match(zhCmd, /"archive_tags":\["m1"\]/);
    assert.match(zhCmd, /"transcript":"\/tmp\/transcript_full\.jsonl"/);
    assert.match(zhCmd, /\[NOOA Context\]\(sidecar:\/\/nooa-context\/telemetry\/\)/);
    assert.match(zhCmd, /勿调用任何工具。$/);

    const enTranscriptOnly = buildCompactCommand({
      archives: null,
      checkpointId: 0,
      transcriptPath: "/tmp/only-transcript.jsonl",
      lang: "en",
      format: "plain"
    });
    assert.ok(enTranscriptOnly.startsWith("/compact "));
    assert.match(enTranscriptOnly, /"transcript":"\/tmp\/only-transcript\.jsonl"/);
    assert.doesNotMatch(enTranscriptOnly, /"checkpoint"/);
    assert.match(enTranscriptOnly, /\[NOOA Context\]\(sidecar:\/\/nooa-context\/telemetry\/\)/);
    assert.match(enTranscriptOnly, /do not call any tools\.$/);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("derives real-time auto-compact parameters by TTL and profile while supporting manual override", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "nooa-context.db");
    const cfg0 = loadNooaConfig({ dbPath });
    assert.equal(cfg0.autoCompactMode, "auto");
    assert.equal(cfg0.autoCompactProfile, "balanced");

    const saved = saveNooaConfig(
      { autoCompactMode: "manual", autoCompactProfile: "aggressive" },
      { dbPath }
    );
    assert.equal(saved.autoCompactMode, "manual");
    assert.equal(saved.autoCompactProfile, "aggressive");

    // 5m TTL (300s): balanced & conservative skip short TTL (<600s / <900s); aggressive allows 5m
    const agg5m = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "aggressive", cooldownTurns: 8 },
      effectiveTtlSec: 300
    });
    const bal5m = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "balanced", cooldownTurns: 8 },
      effectiveTtlSec: 300
    });
    const con5m = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "conservative", cooldownTurns: 8 },
      effectiveTtlSec: 300
    });
    assert.equal(agg5m.minTurns, 8);
    assert.equal(agg5m.maxCount, 4);
    assert.equal(agg5m.shortTtlSkipped, false);
    assert.equal(bal5m.minTurns, 12);
    assert.equal(bal5m.maxCount, 3);
    assert.equal(bal5m.shortTtlSkipped, true);
    assert.equal(con5m.minTurns, 18);
    assert.equal(con5m.maxCount, 2);
    assert.equal(con5m.shortTtlSkipped, true);

    // evaluateAutoCompactCandidate blocks short TTL under balanced auto profile
    const shortTtlEval = evaluateAutoCompactCandidate({
      conversationId: "conv-short-ttl",
      runState: "RUN_STATE_IDLE",
      transcriptInfo: { found: true, lastTurn: { activeTokens: 300000, cacheReadTokens: 280000, createdAt: new Date().toISOString() }, turnsSinceLastCompact: 20, lastHumanStepIndex: 5 },
      config: { autoCompactEnabled: true, autoCompactMode: "auto", autoCompactProfile: "balanced", minActiveTokens: 250000 },
      effectiveTtlSec: 300
    });
    assert.equal(shortTtlEval.state, "ineligible");
    assert.equal(shortTtlEval.reason, "short_ttl_skip");

    // 1h TTL (3600s): maxIdleSec scales per profile (27m / 36m / 42m) and triggerIdleSec is monotonic
    const agg1h = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "aggressive", cooldownTurns: 8 },
      effectiveTtlSec: 3600
    });
    const bal1h = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "balanced", cooldownTurns: 8 },
      effectiveTtlSec: 3600
    });
    const con1h = resolveAutoCompactParams({
      config: { autoCompactMode: "auto", autoCompactProfile: "conservative", cooldownTurns: 8 },
      effectiveTtlSec: 3600
    });
    assert.equal(agg1h.maxIdleSec, 1620);
    assert.equal(bal1h.maxIdleSec, 2160);
    assert.equal(con1h.maxIdleSec, 2520);
    assert.ok(agg1h.triggerIdleSec < bal1h.triggerIdleSec && bal1h.triggerIdleSec < con1h.triggerIdleSec);

    // Manual mode respects explicit thresholds
    const manual = resolveAutoCompactParams({
      config: {
        autoCompactMode: "manual",
        autoCompactMinTurns: 9,
        autoCompactMaxIdleSec: 900,
        autoCompactMaxCount: 4
      },
      effectiveTtlSec: 3600
    });
    assert.equal(manual.mode, "manual");
    assert.equal(manual.minTurns, 9);
    assert.equal(manual.maxIdleSec, 900);
    assert.equal(manual.maxCount, 4);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("evaluates closed-loop compaction feedback verdicts (premature, cold, low_roi, healthy)", () => {
    const tooAgg = evaluateAutoCompactFeedback({
      currentProfile: "aggressive",
      sessionFeedbacks: [{
        missedColdBreaks: 0,
        compactions: [
          { hasUsage: true, uncachedTokens: 20000, cacheReadTokens: 280000, outputTokens: 1000, postCompactGapSec: 60, isPremature: true, reductionPct: 65 },
          { hasUsage: true, uncachedTokens: 20000, cacheReadTokens: 280000, outputTokens: 1000, postCompactGapSec: 90, isPremature: true, reductionPct: 60 },
          { hasUsage: true, uncachedTokens: 20000, cacheReadTokens: 280000, outputTokens: 1000, postCompactGapSec: 900, isPremature: false, reductionPct: 55 }
        ]
      }]
    });
    assert.equal(tooAgg.status, "too_aggressive");
    assert.equal(tooAgg.suggestedProfile, "balanced");

    const tooLate = evaluateAutoCompactFeedback({
      currentProfile: "conservative",
      sessionFeedbacks: [{
        missedColdBreaks: 1,
        compactions: [
          { hasUsage: true, uncachedTokens: 300000, cacheReadTokens: 0, outputTokens: 2000, postCompactGapSec: 1200, isPremature: false, reductionPct: 70 },
          { hasUsage: true, uncachedTokens: 250000, cacheReadTokens: 50000, outputTokens: 2000, postCompactGapSec: 1200, isPremature: false, reductionPct: 60 },
          { hasUsage: true, uncachedTokens: 200000, cacheReadTokens: 100000, outputTokens: 2000, postCompactGapSec: 1200, isPremature: false, reductionPct: 60 }
        ]
      }]
    });
    assert.equal(tooLate.status, "too_late");
    assert.equal(tooLate.suggestedProfile, "balanced");

    const healthy = evaluateAutoCompactFeedback({
      currentProfile: "balanced",
      sessionFeedbacks: [{
        missedColdBreaks: 1,
        compactions: [
          { hasUsage: true, uncachedTokens: 20000, cacheReadTokens: 280000, outputTokens: 1500, postCompactGapSec: 1800, isPremature: false, reductionPct: 65 },
          { hasUsage: true, uncachedTokens: 25000, cacheReadTokens: 275000, outputTokens: 1500, postCompactGapSec: 1200, isPremature: false, reductionPct: 60 },
          { hasUsage: true, uncachedTokens: 30000, cacheReadTokens: 270000, outputTokens: 1500, postCompactGapSec: 900, isPremature: false, reductionPct: 58 }
        ]
      }]
    });
    assert.equal(healthy.status, "healthy");
    assert.equal(healthy.suggestedProfile, "balanced");
  });

  it("dispatches native /compact using agentapi send-message --as-user and schedules manual bridge dispatch", async () => {
    const calls = [];
    const mockExec = (file, args, opts) => {
      calls.push({ file, args, envProject: opts?.env?.ANTIGRAVITY_PROJECT_ID || "" });
      return JSON.stringify({ ok: true });
    };

    const resExe = sendMessageAsUser("conv-as-user-1", "[/compact](slashCommand;compact) test", {
      projectId: "proj-42",
      execFile: mockExec,
      env: { ANTIGRAVITY_AGENTAPI_EXE: "/opt/agy/language_server" }
    });
    assert.deepEqual(resExe, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].file, "/opt/agy/language_server");
    assert.deepEqual(calls[0].args, ["agentapi", "send-message", "--as-user", "conv-as-user-1", "[/compact](slashCommand;compact) test"]);
    assert.equal(calls[0].envProject, "proj-42");

    sendMessageAsUser("conv-as-user-2", "/compact hi", {
      execFile: mockExec,
      env: { ANTIGRAVITY_APP_DATA_DIR: "/nonexistent-dir-for-test" }
    });
    assert.equal(calls.length, 2);
    assert.ok(calls[1].args.includes("send-message"));
    assert.ok(calls[1].args.includes("--as-user"));
    assert.equal(calls[1].args[calls[1].args.length - 2], "conv-as-user-2");

    // createAutoCompactRunner: handleTrigger & scheduleManualCompact invoke sendAsUser
    const dir = makeTempDir("nooa-runner-test-");
    const dbPath = path.join(dir, "runner.db");
    const store = new NooaContextStore(dbPath);
    const dispatched = [];
    const runner = createAutoCompactRunner({
      store,
      fetchLsInteractiveConversations: async () => [],
      sendAsUser: (cid, msg, opts) => {
        dispatched.push({ cid, msg, opts });
        return { ok: true };
      }
    });
    try {
      const immediate = await runner.handleTrigger({ conversationId: "conv-trigger-1", lang: "en" });
      assert.equal(immediate.ok, true);
      assert.equal(immediate.asUser, true);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].cid, "conv-trigger-1");
      assert.match(dispatched[0].msg, /^\/compact Output only a concise handoff/);

      const scheduled = runner.scheduleManualCompact(
        { conversationId: "conv-sched-1", message: "[/compact](slashCommand;compact) custom" },
        null,
        { delayMs: 30 }
      );
      assert.equal(scheduled.ok, true);
      assert.equal(scheduled.dispatched, true);
      assert.equal(scheduled.asUser, true);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[1].cid, "conv-sched-1");
      assert.equal(dispatched[1].msg, "/compact custom");
    } finally {
      runner.stop();
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves /api/ui-events init and long-poll timeout cleanly in standalone sidecar server", async () => {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const { port: p } = srv.address();
        srv.close(() => resolve(p));
      });
    });
    const dir = makeTempDir("nooa-uievents-");
    const dbPath = path.join(dir, "uievents.db");
    const sidecarEnv = { ...process.env };
    delete sidecarEnv.ANTIGRAVITY_SIDECAR_WEB_PORT;
    delete sidecarEnv.ANTIGRAVITY_LS_ADDRESS;
    delete sidecarEnv.ANTIGRAVITY_CSRF_TOKEN;
    delete sidecarEnv.ANTIGRAVITY_APP_DATA_DIR;

    const child = spawn("node", [path.resolve(import.meta.dirname, "../sidecars/telemetry/server.mjs")], {
      env: { ...sidecarEnv, HOME: dir, USERPROFILE: dir, PORT: String(port), NOOA_CTX_DB_PATH: dbPath },
      stdio: ["ignore", "pipe", "pipe"]
    });
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Sidecar startup timeout")), 4000);
        child.stdout.on("data", (chunk) => {
          if (chunk.toString("utf8").includes("listening")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      const init = await (await fetch(`http://127.0.0.1:${port}/api/ui-events?init=1`)).json();
      assert.deepEqual(init, { seq: 0, event: null });
      const poll = await (await fetch(`http://127.0.0.1:${port}/api/ui-events?since=0&timeoutMs=60`)).json();
      assert.deepEqual(poll, { seq: 0, event: null });
    } finally {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
