import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { buildSessionTelemetry } from "../lib/breakdown.mjs";
import { loadNooaConfig, saveNooaConfig } from "../lib/config.mjs";
import {
  buildModelTtlIndex,
  clearTtlEstimatorCache,
  estimateTtlFromObservations,
  getModelFamily
} from "../lib/ttl-estimator.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-ttl-test-"));

after(() => {
  clearTtlEstimatorCache();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTranscript(filePath, model, intervals, startMs = Date.parse("2026-12-01T00:00:00.000Z")) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const rows = [{ step_index: 0, type: "USER_INPUT", content: "start", created_at: new Date(startMs).toISOString() }];
  let t = startMs + 1000;
  let step = 1;
  rows.push({
    step_index: step++,
    type: "PLANNER_RESPONSE",
    model,
    input_tokens: 30000,
    cache_read_tokens: 0,
    created_at: new Date(t).toISOString()
  });
  for (const iv of intervals) {
    t += iv.dt * 1000;
    rows.push({
      step_index: step++,
      type: "PLANNER_RESPONSE",
      model,
      input_tokens: iv.warm ? 2000 : 40000,
      cache_read_tokens: iv.warm ? 38000 : 0,
      created_at: new Date(t).toISOString()
    });
  }
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

describe("dynamic history TTL estimator", () => {
  it("estimates short, medium, and long TTLs accurately via PAV and resists short-gap noise", () => {
    const nowMs = Date.parse("2026-12-06T00:00:00.000Z");

    // 1. Short (~3.5m) model
    const shortObs = [
      { idleSec: 60, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 100, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 150, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 180, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 240, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 360, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 600, warm: 0, tsMs: nowMs - 1000 }
    ];
    const shortEst = estimateTtlFromObservations(shortObs, { nowMs });
    assert.equal(shortEst.estimated, true);
    assert.equal(shortEst.ttlSeconds, 210);
    assert.equal(shortEst.censored, null);

    // 2. Medium (~7.5m) model
    const medObs = [
      { idleSec: 120, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 240, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 360, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 420, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 480, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 600, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 900, warm: 0, tsMs: nowMs - 1000 }
    ];
    const medEst = estimateTtlFromObservations(medObs, { nowMs });
    assert.equal(medEst.estimated, true);
    assert.equal(medEst.ttlSeconds, 450);

    // 3. Long (~55m) model with ~10% short-gap prefix-invalidation noise (must NOT collapse to ~150s)
    const longObs = [
      { idleSec: 120, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 140, warm: 0, tsMs: nowMs - 1000 }, // prefix invalidation noise
      { idleSec: 180, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 300, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 600, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 900, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 1200, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 1800, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 2400, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 3000, warm: 1, tsMs: nowMs - 1000 },
      { idleSec: 3600, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 4200, warm: 0, tsMs: nowMs - 1000 },
      { idleSec: 5400, warm: 0, tsMs: nowMs - 1000 }
    ];
    const longEst = estimateTtlFromObservations(longObs, { nowMs });
    assert.equal(longEst.estimated, true);
    assert.equal(longEst.ttlSeconds, 3300);
  });

  it("handles right-censored, left-censored, and recency-weighted observations safely", () => {
    const nowMs = Date.parse("2026-12-06T00:00:00.000Z");

    // Right-censored: 4 warm observations > 300s uses 2nd highest (outlier resistant)
    const rightObs = [
      { idleSec: 400, warm: 1, tsMs: nowMs },
      { idleSec: 900, warm: 1, tsMs: nowMs },
      { idleSec: 1200, warm: 1, tsMs: nowMs },
      { idleSec: 6000, warm: 1, tsMs: nowMs }
    ];
    const rightEst = estimateTtlFromObservations(rightObs, { nowMs, fallbackTtlSeconds: 300 });
    assert.equal(rightEst.estimated, true);
    assert.equal(rightEst.censored, "right");
    assert.equal(rightEst.ttlSeconds, 1200);

    // Short-only warm samples -> fallback 300s
    const shortWarm = [
      { idleSec: 45, warm: 1, tsMs: nowMs },
      { idleSec: 90, warm: 1, tsMs: nowMs },
      { idleSec: 150, warm: 1, tsMs: nowMs }
    ];
    const fbEst = estimateTtlFromObservations(shortWarm, { nowMs, fallbackTtlSeconds: 300 });
    assert.equal(fbEst.estimated, false);
    assert.equal(fbEst.ttlSeconds, 300);

    // Left-censored: clamped >= 60s
    const leftObs = [
      { idleSec: 40, warm: 0, tsMs: nowMs },
      { idleSec: 80, warm: 0, tsMs: nowMs },
      { idleSec: 120, warm: 0, tsMs: nowMs }
    ];
    const leftEst = estimateTtlFromObservations(leftObs, { nowMs });
    assert.equal(leftEst.estimated, true);
    assert.equal(leftEst.censored, "left");
    assert.equal(leftEst.ttlSeconds, 60);

    // Recency weighting: 60-day-old 60m behavior overridden by today's 10m expiration
    const oldMs = nowMs - 60 * 86_400_000;
    const recencyObs = [
      { idleSec: 900, warm: 1, tsMs: oldMs },
      { idleSec: 1800, warm: 1, tsMs: oldMs },
      { idleSec: 2700, warm: 1, tsMs: oldMs },
      { idleSec: 3600, warm: 0, tsMs: oldMs },
      { idleSec: 120, warm: 1, tsMs: nowMs },
      { idleSec: 300, warm: 1, tsMs: nowMs },
      { idleSec: 450, warm: 1, tsMs: nowMs },
      { idleSec: 700, warm: 0, tsMs: nowMs },
      { idleSec: 900, warm: 0, tsMs: nowMs },
      { idleSec: 1200, warm: 0, tsMs: nowMs }
    ];
    const recEst = estimateTtlFromObservations(recencyObs, { nowMs });
    assert.equal(recEst.estimated, true);
    assert.ok(recEst.ttlSeconds < 700, `expected recent <700s TTL, got ${recEst.ttlSeconds}`);
  });

  it("extracts model families, builds incremental disk cache, and resolves model > family > fallback", () => {
    assert.equal(getModelFamily("gemini-4-neon-high"), "gemini-4-neon");
    assert.equal(getModelFamily("gemini-4-hydrogen-tiered-high"), "gemini-4-hydrogen-tiered");
    assert.equal(getModelFamily("claude-sonnet-4-5"), "claude-sonnet-4-5");

    const geminiRoot = path.join(tmpDir, "gemini-idx");
    const cachePath = path.join(tmpDir, "ttl-cache.json");
    const t0 = Date.parse("2026-12-05T10:00:00.000Z");

    const hydroPath = path.join(geminiRoot, "antigravity", "brain", "s-hydro", ".system_generated", "logs", "transcript.jsonl");
    writeTranscript(hydroPath, "gemini-4-hydrogen-high", [
      { dt: 120, warm: true },
      { dt: 240, warm: true },
      { dt: 360, warm: true },
      { dt: 480, warm: false },
      { dt: 600, warm: false },
      { dt: 720, warm: false }
    ], t0);

    const tieredPath = path.join(geminiRoot, "antigravity", "brain", "s-tiered", ".system_generated", "logs", "transcript.jsonl");
    writeTranscript(tieredPath, "gemini-4-hydrogen-tiered-high", [
      { dt: 90, warm: true },
      { dt: 150, warm: true },
      { dt: 240, warm: false },
      { dt: 300, warm: false },
      { dt: 400, warm: false },
      { dt: 500, warm: false }
    ], t0);

    clearTtlEstimatorCache();
    const idx1 = buildModelTtlIndex({ geminiDir: geminiRoot, cachePath, nowMs: t0 + 100000 });
    assert.ok(fs.existsSync(cachePath));

    const exactHydro = idx1.resolveForModel("gemini-4-hydrogen-high");
    assert.equal(exactHydro.source, "history_model");
    assert.equal(exactHydro.ttlSeconds, 420);

    const exactTiered = idx1.resolveForModel("gemini-4-hydrogen-tiered-high");
    assert.equal(exactTiered.source, "history_model");
    assert.equal(exactTiered.ttlSeconds, 210);

    // Family fallback: gemini-4-hydrogen-low inherits gemini-4-hydrogen (420s), not tiered (210s)
    const famHydro = idx1.resolveForModel("gemini-4-hydrogen-low");
    assert.equal(famHydro.source, "history_family");
    assert.equal(famHydro.matchedKey, "gemini-4-hydrogen");
    assert.equal(famHydro.ttlSeconds, 420);

    // Unseen model falls back to 300s
    const unknownRes = idx1.resolveForModel("brand-new-model");
    assert.equal(unknownRes.source, "fallback");
    assert.equal(unknownRes.ttlSeconds, 300);

    // Updating a file invalidates only its disk cache entry on subsequent scan
    writeTranscript(hydroPath, "gemini-4-hydrogen-high", [
      { dt: 600, warm: true },
      { dt: 900, warm: true },
      { dt: 1200, warm: true },
      { dt: 1800, warm: false },
      { dt: 2400, warm: false },
      { dt: 3000, warm: false }
    ], t0 + 1000);
    // Ensure mtime shifts so stat cache detects change
    const futureStat = new Date(Date.now() + 5000);
    fs.utimesSync(hydroPath, futureStat, futureStat);

    clearTtlEstimatorCache();
    const idx2 = buildModelTtlIndex({ geminiDir: geminiRoot, cachePath, nowMs: t0 + 200000 });
    const updatedHydro = idx2.resolveForModel("gemini-4-hydrogen-high");
    assert.equal(updatedHydro.source, "history_model");
    assert.equal(updatedHydro.ttlSeconds, 1500);
  });

  it("integrates per-track dynamic TTL into buildSessionTelemetry and honors ttlMode config", () => {
    const geminiRoot = path.join(tmpDir, "gemini-e2e");
    const t0 = Date.parse("2026-12-05T12:00:00.000Z");

    // Planner model (~55m TTL) & Executor model (~7m TTL)
    writeTranscript(
      path.join(geminiRoot, "antigravity", "brain", "h-plan", ".system_generated", "logs", "transcript.jsonl"),
      "gemini-4-neon-high",
      [
        { dt: 600, warm: true },
        { dt: 1800, warm: true },
        { dt: 3000, warm: true },
        { dt: 3600, warm: false },
        { dt: 4200, warm: false },
        { dt: 4800, warm: false }
      ],
      t0
    );
    writeTranscript(
      path.join(geminiRoot, "antigravity", "brain", "h-exec", ".system_generated", "logs", "transcript.jsonl"),
      "gemini-4-hydrogen-high",
      [
        { dt: 120, warm: true },
        { dt: 360, warm: true },
        { dt: 480, warm: false },
        { dt: 600, warm: false },
        { dt: 720, warm: false },
        { dt: 900, warm: false }
      ],
      t0
    );

    const orchPath = path.join(tmpDir, "orch-dynamic.jsonl");
    const ts = (sec) => new Date(t0 + 200000 + sec * 1000).toISOString();
    fs.writeFileSync(
      orchPath,
      [
        { step_index: 0, type: "USER_INPUT", content: "plan", created_at: ts(0) },
        { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 40000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: ts(1) },
        { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: ts(2) },
        { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 40000, cache_read_tokens: 0, created_at: ts(3) },
        // Executor breaks after 500s (>= 420s dynamic TTL -> ttl_expired)
        { step_index: 4, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 45000, cache_read_tokens: 0, created_at: ts(503) },
        // Planner breaks after 505s (< 3300s dynamic TTL -> prefix_or_ttl_invalidation)
        { step_index: 5, type: "USER_INPUT", content: "back", created_at: ts(505) },
        { step_index: 6, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 45000, cache_read_tokens: 0, created_at: ts(506) }
      ]
        .map((r) => JSON.stringify(r))
        .join("\n") + "\n",
      "utf8"
    );

    clearTtlEstimatorCache();
    const autoCfg = loadNooaConfig({ configPath: path.join(tmpDir, "nonexistent.json") });
    assert.equal(autoCfg.ttlMode, "auto");

    const tel = buildSessionTelemetry(orchPath, {
      config: autoCfg,
      geminiDir: geminiRoot,
      ttlCachePath: null,
      nowMs: t0 + 200000 + 520000
    });
    assert.equal(tel.thresholds.ttlMode, "auto");
    assert.equal(tel.thresholds.ttlSource, "history_model");
    assert.equal(tel.thresholds.ttlSeconds, 3300);
    assert.equal(tel.turns[2].breakReason, "ttl_expired"); // Executor 500s >= 420s
    assert.equal(tel.turns[3].breakReason, "prefix_or_ttl_invalidation"); // Planner 505s < 3300s

    const planTrack = tel.summary.tracks.find((tr) => tr.role === "planner");
    const execTrack = tel.summary.tracks.find((tr) => tr.role === "executor");
    assert.equal(planTrack.ttlSeconds, 3300);
    assert.equal(execTrack.ttlSeconds, 420);

    // Legacy settings.json without ttlMode seamlessly resolves to auto
    const legacyCfgPath = path.join(tmpDir, "legacy-settings.json");
    fs.writeFileSync(legacyCfgPath, JSON.stringify({ ttlSeconds: 300 }) + "\n", "utf8");
    const legacyCfg = loadNooaConfig({ configPath: legacyCfgPath });
    assert.equal(legacyCfg.ttlMode, "auto");

    // Manual override persists ttlMode: "manual" and forces fixed TTL
    const savedManual = saveNooaConfig({ ttlSeconds: 3600 }, { configPath: legacyCfgPath });
    assert.equal(savedManual.ttlMode, "manual");
    assert.equal(savedManual.ttlSeconds, 3600);
    const manualTel = buildSessionTelemetry(orchPath, {
      config: savedManual,
      geminiDir: geminiRoot,
      ttlCachePath: null,
      nowMs: t0 + 200000 + 520000
    });
    assert.equal(manualTel.thresholds.ttlMode, "manual");
    assert.equal(manualTel.thresholds.ttlSeconds, 3600);
    assert.equal(manualTel.turns[2].breakReason, "prefix_or_ttl_invalidation");
  });
});
