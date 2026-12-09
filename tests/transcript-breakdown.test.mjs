import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  buildCategoryItemsPage,
  buildRecoveryPackMarkdown,
  buildRequestBreakdown,
  buildSessionTelemetry,
  getStepFullContent
} from "../lib/breakdown.mjs";
import { estimateLocalPrefixBreakdown } from "../lib/prefix-audit.mjs";
import { analyzeTranscript, resolveFullTranscriptPath } from "../lib/transcript.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-tb-test-"));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeJsonl(name, rows) {
  const filePath = path.join(tmpDir, name);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = rows.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

describe("transcript & breakdown engine", () => {
  it("handles missing files and bytes_estimate fallback on malformed/tokenless logs", () => {
    const missing = analyzeTranscript(path.join(tmpDir, "does-not-exist.jsonl"));
    assert.equal(missing.found, false);
    assert.equal(missing.activeContextTokens, 0);

    const tokenlessPath = writeJsonl("tokenless.jsonl", [
      "not-valid-json",
      { step_index: 0, type: "USER_INPUT", content: "Hello world ".repeat(20) },
      { step_index: 1, type: "PLANNER_RESPONSE", thinking: "Thinking..." }
    ]);
    const stats = analyzeTranscript(tokenlessPath);
    assert.equal(stats.found, true);
    assert.equal(stats.tokenSource, "bytes_estimate");
    assert.equal(stats.plannerTurns, 0);
    assert.ok(stats.activeContextTokens > 0);
  });

  it("prefers sibling transcript_full.jsonl over transcript.jsonl", () => {
    const dir = path.join(tmpDir, "conv-a");
    const shortPath = writeJsonl("conv-a/transcript.jsonl", [{ step_index: 0, type: "USER_INPUT", content: "hi" }]);
    const fullPath = writeJsonl("conv-a/transcript_full.jsonl", [{ step_index: 0, type: "USER_INPUT", content: "full" }]);
    assert.equal(resolveFullTranscriptPath(shortPath), fullPath);

    const onlyShort = writeJsonl("conv-b/transcript.jsonl", [{ step_index: 0, type: "USER_INPUT", content: "hi" }]);
    assert.equal(resolveFullTranscriptPath(onlyShort), onlyShort);
  });

  it("computes additive accounting, startKind (cold/partial/warm), and cache break reasons", () => {
    const tPath = writeJsonl("breaks.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Start task" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon",
        input_tokens: 24000,
        cache_read_tokens: 0,
        output_tokens: 300,
        tool_calls: [{ name: "read_file", args: { Path: "a.js" } }]
      },
      { step_index: 2, type: "GENERIC", content: "file content a ".repeat(30) },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon",
        input_tokens: 10000,
        cache_read_tokens: 15000,
        output_tokens: 200,
        tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }]
      },
      { step_index: 4, type: "GENERIC", content: "all tests passed" },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon",
        input_tokens: 2000,
        cache_read_tokens: 24000,
        output_tokens: 100
      },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 26500,
        cache_read_tokens: 0,
        output_tokens: 120
      },
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 25000,
        cache_read_tokens: 2000,
        output_tokens: 80
      }
    ]);

    const telemetry = buildSessionTelemetry(tPath);
    assert.equal(telemetry.found, true);
    assert.equal(telemetry.turns.length, 5);
    assert.equal(telemetry.turns[0].startKind, "cold");
    assert.equal(telemetry.turns[1].startKind, "partial");
    assert.equal(telemetry.turns[2].startKind, "warm");
    assert.equal(telemetry.turns[3].isCacheBreak, true);
    assert.equal(telemetry.turns[3].breakReason, "model_switch");
    assert.equal(telemetry.turns[4].isCacheBreak, true);
    assert.equal(telemetry.turns[4].breakReason, "prefix_or_ttl_invalidation");
    assert.equal(telemetry.summary.cacheBreakCount, 2);
  });

  it("reconstructs 5-category breakdown, tool pairing, deltaItems, and post-compaction window reset", () => {
    const tPath = writeJsonl("compaction.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Inspect big file</USER_REQUEST>" },
      { step_index: 1, type: "SYSTEM_MESSAGE", content: "Hook notice" },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 24500,
        cache_read_tokens: 0,
        output_tokens: 200,
        thinking: "Let me read two files",
        tool_calls: [
          { name: "read_file", args: { Path: "big.js" } },
          { name: "run_command", args: { CommandLine: "git status" } }
        ]
      },
      { step_index: 3, type: "GENERIC", content: "X".repeat(3600) },
      { step_index: 4, type: "GENERIC", content: "M server.mjs" },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 5000,
        cache_read_tokens: 115000,
        output_tokens: 400,
        thinking: "Compacting now"
      },
      { step_index: 6, type: "USER_INPUT", content: "/compact" },
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 18000,
        cache_read_tokens: 0,
        output_tokens: 150,
        thinking: "Fresh after compaction"
      },
      { step_index: 8, type: "USER_INPUT", content: "Continue" },
      {
        step_index: 9,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 1000,
        cache_read_tokens: 18500,
        output_tokens: 100
      }
    ]);

    const telemetry = buildSessionTelemetry(tPath);
    assert.equal(telemetry.summary.compactionCheckpoints.length, 1);
    assert.equal(telemetry.turns[2].isCompactionDrop, true);
    assert.equal(typeof telemetry.summary.runway.burnRatePerTurn, "number");
    assert.equal(
      telemetry.summary.breakBreakdown.modelSwitch +
        telemetry.summary.breakBreakdown.ttlExpired +
        telemetry.summary.breakBreakdown.prefixInvalidated,
      telemetry.summary.cacheBreakCount
    );

    const turn2 = buildRequestBreakdown(tPath, 2);
    assert.equal(turn2.segments.length, 5);
    const sum2 = turn2.segments.reduce((acc, s) => acc + s.tokens, 0);
    assert.equal(sum2, turn2.turn.activeTokens);
    assert.equal(turn2.toolBreakdown[0].toolName, "read_file");
    assert.ok(turn2.toolBreakdown.some((t) => t.toolName === "run_command"));
    assert.ok(turn2.deltaItems.every((d) => d.stepIndex > 2));
    for (let i = 1; i < turn2.largestItems.length; i++) {
      assert.ok(turn2.largestItems[i - 1].tokens >= turn2.largestItems[i].tokens);
    }

    // Post-compaction turn 4 must exclude pre-compaction stepIndex 3 (big.js)
    const turn4 = buildRequestBreakdown(tPath, 4);
    assert.equal(turn4.toolBreakdown.length, 0);
    assert.ok(turn4.largestItems.every((it) => it.stepIndex >= 7));
  });

  it("paginates category/tool items, handles system_prefix, chunks full content, and invalidates cache on update", () => {
    const rows = [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Paginate</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 24500,
        cache_read_tokens: 0,
        output_tokens: 150,
        tool_calls: [
          { name: "read_file", args: { Path: "f1.js" } },
          { name: "read_file", args: { Path: "f2.js" } },
          { name: "run_command", args: { CommandLine: "echo hi" } }
        ]
      },
      { step_index: 2, type: "GENERIC", content: "A".repeat(1200) },
      { step_index: 3, type: "GENERIC", content: "B".repeat(300) },
      { step_index: 4, type: "GENERIC", content: "C".repeat(100) },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 1200,
        cache_read_tokens: 25000,
        output_tokens: 100
      }
    ];
    const p = writeJsonl("paged.jsonl", rows);

    // Paginate tool_outputs with pageSize=2 -> 2 pages
    const p1 = buildCategoryItemsPage(p, { turnNumber: 2, category: "tool_outputs", page: 1, pageSize: 2, sort: "tokens" });
    assert.equal(p1.found, true);
    assert.equal(p1.totalItems, 3);
    assert.equal(p1.totalPages, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.items.length, 2);
    assert.equal(p1.items[0].stepIndex, 2);
    assert.equal(p1.items[0].hasMoreContent, true);

    const p2 = buildCategoryItemsPage(p, { turnNumber: 2, category: "tool_outputs", page: 2, pageSize: 2, sort: "tokens" });
    assert.equal(p2.hasMore, false);
    assert.equal(p2.items.length, 1);
    assert.equal(p2.items[0].stepIndex, 4);

    // Filter by toolName + sort by step desc
    const readOnly = buildCategoryItemsPage(p, {
      turnNumber: 2,
      category: "tool_outputs",
      toolName: "read_file",
      sort: "step"
    });
    assert.equal(readOnly.totalItems, 2);
    assert.equal(readOnly.items[0].stepIndex, 3);

    // Keyword query filters matching step content cleanly
    const searchHits = buildCategoryItemsPage(p, {
      turnNumber: 2,
      category: "all",
      q: "AAAA"
    });
    assert.equal(searchHits.totalItems, 1);
    assert.equal(searchHits.items[0].stepIndex, 2);

    // Duplicate read_file diagnostics & subagent offloads (disjoint ranged reads must NOT be flagged)
    const dupPath = writeJsonl("dup-reads.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Check duplicate reads" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [
          { name: "read_file", args: { Path: "src/shared.mjs" } },
          { name: "read_file", args: { Path: "src/shared.mjs" } },
          { name: "read_file", args: { Path: "src/large.mjs", StartLine: 1, EndLine: 180 } },
          { name: "read_file", args: { Path: "src/large.mjs", StartLine: 181, EndLine: 360 } },
          { name: "invoke_subagent", args: {} }
        ]
      },
      { step_index: 2, type: "GENERIC", content: "S".repeat(2000) },
      { step_index: 3, type: "GENERIC", content: "S".repeat(1600) },
      { step_index: 4, type: "GENERIC", content: "L".repeat(2400) },
      { step_index: 5, type: "GENERIC", content: "L".repeat(2400) },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 5000,
        cache_read_tokens: 20000
      }
    ]);
    const dupReq = buildRequestBreakdown(dupPath, 2);
    assert.equal(dupReq.diagnostics.duplicateReads.length, 1);
    assert.equal(dupReq.diagnostics.duplicateReads[0].basename, "shared.mjs");
    assert.equal(dupReq.diagnostics.duplicateReads[0].count, 2);
    assert.ok(dupReq.diagnostics.reclaimableTokens > 0);
    assert.equal(dupReq.diagnostics.subagentOffloads, 1);

    // system_prefix returns synthetic explanation item in pure English or pure Chinese
    const sys = buildCategoryItemsPage(p, { turnNumber: 2, category: "system_prefix" });
    assert.equal(sys.totalItems, 1);
    assert.match(sys.items[0].preview, /Static Prefix/);
    assert.equal(/[\u4e00-\u9fff]/.test(sys.items[0].preview), false);

    const sysZh = buildCategoryItemsPage(p, { turnNumber: 2, category: "system_prefix", lang: "zh" });
    assert.match(sysZh.items[0].preview, /静态前缀基座占用约/);

    // Chunked full content loading
    const c1 = getStepFullContent(p, 2, { offset: 0, limit: 500 });
    assert.equal(c1.found, true);
    assert.equal(c1.totalChars, 1200);
    assert.equal(c1.content.length, 500);
    assert.equal(c1.hasMore, true);
    assert.equal(c1.nextOffset, 500);

    const c2 = getStepFullContent(p, 2, { offset: c1.nextOffset, limit: 1000 });
    assert.equal(c2.content.length, 700);
    assert.equal(c2.hasMore, false);

    // PLANNER_RESPONSE fullText formats non-empty sections cleanly
    const plannerFull = getStepFullContent(p, 1, { offset: 0, limit: 2048 });
    assert.equal(plannerFull.found, true);
    assert.match(plannerFull.content, /^\[Tool Calls\]\n\[/);

    // Append new turn -> mtime/size cache invalidates cleanly
    fs.appendFileSync(
      p,
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 500,
        cache_read_tokens: 26200,
        output_tokens: 50
      }) + "\n",
      "utf8"
    );
    const updated = buildSessionTelemetry(p);
    assert.equal(updated.turns.length, 3);
  });

  it("builds a zero-inference recovery pack separating modified files, assistant statements, and command results", () => {
    const packTranscript = writeJsonl("recovery-pack.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Upgrade recovery pack</USER_REQUEST>" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 18000,
        cache_read_tokens: 0,
        content: "Inspected lib/breakdown.mjs and ready to patch.",
        tool_calls: [
          { name: "read_file", args: { Path: "/tmp/demo/readonly.mjs" } },
          { name: "read_file", args: { Path: "/tmp/demo/edited.mjs" } },
          { name: "edit_file", args: { Path: "/tmp/demo/edited.mjs" } },
          { name: "run_command", args: { CommandLine: "npm test" } }
        ]
      },
      { step_index: 2, type: "GENERIC", content: "readonly file content" },
      { step_index: 3, type: "GENERIC", content: "edited file before" },
      { step_index: 4, type: "GENERIC", content: "Made 1 replacement" },
      { step_index: 5, type: "GENERIC", content: "Command exited with code 0.\npass 16" },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 2000,
        cache_read_tokens: 18000,
        content: "Completed recovery pack upgrade and verified 16/16 tests pass."
      }
    ]);

    const md = buildRecoveryPackMarkdown({
      conversationId: "conv-pack-1",
      transcriptPath: packTranscript,
      activeTokens: 20000,
      reason: "test",
      includeGitStatus: false,
      latestCheckpoint: {
        id: 7,
        goal: "Preserve ruled-out approaches on relay",
        payload: {
          verified_invariants: ["All 16 tests pass"],
          ruled_out: ["Polling in loop causes wasted turns"],
          next_action: "Run final diff audit"
        }
      }
    });

    assert.match(md, /## Latest Saved Checkpoint \(#7\)/);
    assert.match(md, /- Invariant: All 16 tests pass/);
    assert.match(md, /- Ruled Out: Polling in loop causes wasted turns/);
    assert.match(md, /- \*\*Next Action\*\*: Run final diff audit/);
    assert.match(md, /## Recent Assistant Statements \(not independently verified\)/);
    assert.match(md, /Completed recovery pack upgrade and verified 16\/16 tests pass\./);
    assert.match(md, /## Modified Files[\s\S]*\/tmp\/demo\/edited\.mjs/);
    assert.match(md, /## Recently Inspected Files[\s\S]*\/tmp\/demo\/readonly\.mjs/);
    const inspectedSection = md.split("## Recently Inspected Files")[1].split("## ")[0];
    assert.doesNotMatch(inspectedSection, /\/tmp\/demo\/edited\.mjs/);
    assert.match(md, /## Recent Command & Verification Results[\s\S]*PASS \(exit 0\)/);
  });

  it("attributes static prefix into local Rules, Skills frontmatter, and platform/MCP residual", () => {
    const fakeRoot = fs.mkdtempSync(path.join(tmpDir, "prefix-audit-"));
    const fakeHome = path.join(fakeRoot, "home");
    const fakeGemini = path.join(fakeHome, ".gemini");
    const fakeAgents = path.join(fakeHome, ".agents");
    fs.mkdirSync(path.join(fakeGemini, "config", "plugins", "demo-plugin", "rules"), { recursive: true });
    fs.mkdirSync(path.join(fakeGemini, "config", "plugins", "demo-plugin", "skills", "alpha"), { recursive: true });
    fs.mkdirSync(path.join(fakeAgents, "skills", "alpha-dup"), { recursive: true });

    fs.writeFileSync(path.join(fakeHome, "AGENTS.md"), "Always verify tests before finishing.\n".repeat(10), "utf8");
    fs.writeFileSync(
      path.join(fakeGemini, "config", "plugins", "demo-plugin", "rules", "AGENTS.md"),
      "插件规则说明文本。\n".repeat(12),
      "utf8"
    );
    const skillMd = "---\nname: alpha-skill\ndescription: Search and summarize code modules accurately.\n---\n# Body\n";
    fs.writeFileSync(path.join(fakeGemini, "config", "plugins", "demo-plugin", "skills", "alpha", "SKILL.md"), skillMd, "utf8");
    fs.writeFileSync(path.join(fakeAgents, "skills", "alpha-dup", "SKILL.md"), skillMd, "utf8");

    const res = estimateLocalPrefixBreakdown({
      totalPrefixTokens: 20000,
      geminiHome: fakeGemini,
      agentsHome: fakeAgents,
      homeDir: fakeHome,
      bypassCache: true
    });

    assert.equal(res.rulesCount, 2);
    assert.ok(res.rulesTokens > 0);
    assert.equal(res.uniqueSkills, 1);
    assert.equal(res.duplicateSkillsCount, 1);
    assert.ok(res.skillsTokens > 0);
    assert.equal(res.userControllableTokens, res.rulesTokens + res.skillsTokens);
    assert.equal(res.platformResidualTokens, 20000 - res.userControllableTokens);
  });

  it("handles orchestrator handoffs, manual model switches, silent executor changes, CHECKPOINT, rewind, and configured TTL consistently", () => {
    const t0 = Date.parse("2026-12-05T10:00:00.000Z");
    const ts = (sec) => new Date(t0 + sec * 1000).toISOString();

    const mixedPath = writeJsonl("orchestrator-mixed.jsonl", [
      // 1. Single-model phase before Orchestrator
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Start single</USER_REQUEST>", created_at: ts(0) },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-medium", input_tokens: 20000, cache_read_tokens: 0, output_tokens: 100, created_at: ts(1) },
      // 2. Manual model switch -> epoch 1 (still single until exit_plan_mode in new userTurnSeq)
      {
        step_index: 2,
        type: "USER_INPUT",
        content: "<USER_REQUEST>Switch to neon</USER_REQUEST>\n<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Carbon (Medium) to Gemini 4 Neon (High).</USER_SETTINGS_CHANGE>",
        created_at: ts(10)
      },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 69260, cache_read_tokens: 0, output_tokens: 200, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: ts(11) },
      { step_index: 4, type: "GENERIC", content: "Plan exited", created_at: ts(12) },
      { step_index: 5, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: ts(12) },
      // 3. Executor starts (cold start -> not abnormal cache break)
      { step_index: 6, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 65000, cache_read_tokens: 0, output_tokens: 300, tool_calls: [{ name: "read_file", args: { Path: "a.mjs" } }], created_at: ts(15) },
      { step_index: 7, type: "GENERIC", content: "A".repeat(1600), created_at: ts(16) },
      // 4. Silent executor model change (no USER_SETTINGS_CHANGE)
      { step_index: 8, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-medium", input_tokens: 70000, cache_read_tokens: 0, output_tokens: 120, created_at: ts(20) },
      // 5. Return to Planner within TTL with 30% hit but 100% prefix retention (db00d7fa step 657 pattern)
      { step_index: 9, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[plan review] Plan mode is on: this turn runs on the planning model.", created_at: ts(200) },
      { step_index: 10, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 161788, cache_read_tokens: 69261, output_tokens: 150, created_at: ts(201) },
      // 6. Explicit CHECKPOINT compaction -> advances window for all tracks, preserves post-checkpoint user input
      { step_index: 11, type: "CHECKPOINT", content: "Compacted", created_at: ts(210) },
      { step_index: 12, type: "USER_INPUT", content: "<USER_REQUEST>After compact</USER_REQUEST>", created_at: ts(211) },
      { step_index: 13, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 28000, cache_read_tokens: 0, output_tokens: 100, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: ts(212) },
      { step_index: 14, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: ts(213) },
      { step_index: 15, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-high", input_tokens: 27000, cache_read_tokens: 0, output_tokens: 100, created_at: ts(215) },
      // 7. Planner resumes 400s after its own turn (ts(212) -> ts(612) = 400s >= 300s) with cr=0 -> ttl_expired (not model_switch!)
      { step_index: 16, type: "USER_INPUT", content: "<USER_REQUEST>Back to planner after 400s</USER_REQUEST>", created_at: ts(611) },
      { step_index: 17, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 42000, cache_read_tokens: 0, output_tokens: 100, created_at: ts(612) }
    ]);

    const tel300 = buildSessionTelemetry(mixedPath, { nowMs: t0 + 620 * 1000, config: { ttlSeconds: 300 } });
    assert.equal(tel300.summary.sessionMode, "orchestrator");
    assert.equal(tel300.summary.manualSwitchCount, 1);
    assert.ok(tel300.summary.orchestratorHandoffCount >= 2);
    assert.equal(tel300.turns[0].role, "single");
    assert.equal(tel300.turns[1].role, "planner");
    assert.equal(tel300.turns[1].transition, "manual_model_switch");
    assert.equal(tel300.turns[2].role, "executor");
    assert.equal(tel300.turns[2].isCacheBreak, false);
    assert.equal(tel300.turns[3].transition, "executor_model_change");
    // db00d7fa step 657 pattern: hitPct ~30%, prefixRetentionPct = 100 -> NOT a cache break, NOT cold
    assert.equal(tel300.turns[4].role, "planner");
    assert.equal(tel300.turns[4].isCacheBreak, false);
    assert.equal(tel300.turns[4].prefixRetentionPct, 100);
    // Explicit CHECKPOINT resets window and counts once
    assert.equal(tel300.summary.compactionCheckpoints.length, 1);
    assert.equal(tel300.turns[5].isCompactionDrop, true);
    assert.equal(tel300.turns[5].compactionSource, "checkpoint");
    assert.equal(tel300.turns[5].isCacheBreak, false);
    // Planner 400s after own turn with cr=0 -> ttl_expired at 300s TTL, but prefix_or_ttl_invalidation at 3600s TTL
    assert.equal(tel300.turns[7].isCacheBreak, true);
    assert.equal(tel300.turns[7].breakReason, "ttl_expired");
    const tel3600 = buildSessionTelemetry(mixedPath, { nowMs: t0 + 620 * 1000, config: { ttlSeconds: 3600 } });
    assert.equal(tel3600.turns[7].breakReason, "prefix_or_ttl_invalidation");

    // Post-checkpoint request breakdown includes step 12 ("After compact") user input
    const reqTurn6 = buildRequestBreakdown(mixedPath, 6);
    assert.ok(reqTurn6.largestItems.some((it) => it.stepIndex === 12));
    // Reconstructed segments never exceed activeTokens even when variableBudget is 0
    const zeroVarPath = writeJsonl("zero-var.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "hi" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 20000, cache_read_tokens: 0 },
      { step_index: 2, type: "SYSTEM_MESSAGE", content: "sys" },
      { step_index: 3, type: "USER_INPUT", content: "next" },
      { step_index: 4, type: "PLANNER_RESPONSE", model: "m2", input_tokens: 15000, cache_read_tokens: 0 }
    ]);
    const zeroReq = buildRequestBreakdown(zeroVarPath, 2);
    assert.equal(zeroReq.segments.reduce((a, s) => a + s.tokens, 0), 15000);

    // Rewind step_index collision (40 -> 16) must not leak future step 16 into old turn 2
    const rewindPath = writeJsonl("rewind.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "start" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0, tool_calls: [{ name: "read_file", args: { Path: "old.js" } }] },
      { step_index: 40, type: "GENERIC", content: "OLD_BRANCH_DATA" },
      { step_index: 41, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 22000, cache_read_tokens: 0 },
      { step_index: 16, type: "GENERIC", content: "FUTURE_REWIND_DATA" },
      { step_index: 17, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 23000, cache_read_tokens: 0 }
    ]);
    const oldTurnReq = buildRequestBreakdown(rewindPath, 2);
    assert.equal(oldTurnReq.largestItems.some((it) => String(it.preview).includes("FUTURE_REWIND_DATA")), false);

    // Manual A -> B -> A without protocol markers stays model_switch (not orchestrator)
    const manualReturnPath = writeJsonl("manual-aba.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "1" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "mA", input_tokens: 20000, cache_read_tokens: 0 },
      { step_index: 2, type: "USER_INPUT", content: "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from A to B.</USER_SETTINGS_CHANGE>" },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "mB", input_tokens: 21000, cache_read_tokens: 0 },
      { step_index: 4, type: "USER_INPUT", content: "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from B to A.</USER_SETTINGS_CHANGE>" },
      { step_index: 5, type: "PLANNER_RESPONSE", model: "mA", input_tokens: 2000, cache_read_tokens: 20000 }
    ]);
    const abaTel = buildSessionTelemetry(manualReturnPath);
    assert.equal(abaTel.summary.sessionMode, "model_switch");
    assert.equal(abaTel.turns[2].isCacheBreak, false);

    // Same-model dual role distinguishes planner vs executor tracks, and Plan-only degrades to single
    const sameModelPath = writeJsonl("same-model-orch.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "go" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }] },
      { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model." },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 21000, cache_read_tokens: 0 }
    ]);
    const sameTel = buildSessionTelemetry(sameModelPath);
    assert.equal(sameTel.summary.sessionMode, "orchestrator");
    assert.equal(sameTel.summary.tracks.length, 2);

    const planOnlyPath = writeJsonl("plan-only.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "plan" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }] }
    ]);
    assert.equal(buildSessionTelemetry(planOnlyPath).summary.sessionMode, "single");

    // Cross-consumer parity between analyzeTranscript and buildSessionTelemetry
    const aStats = analyzeTranscript(mixedPath);
    assert.equal(aStats.plannerTurns, tel300.summary.totalTurns);
    assert.equal(aStats.sessionUncachedInput, tel300.summary.totalMissTokens);
    assert.equal(aStats.sessionCacheRead, tel300.summary.totalCacheReadTokens);
    assert.equal(aStats.cacheBreaks.length, tel300.summary.cacheBreakCount);
    // R2-6: analyzeTranscript honors configured ttlMs
    const aStats3600 = analyzeTranscript(mixedPath, { ttlMs: 3600 * 1000 });
    assert.equal(aStats3600.cacheBreaks.at(-1).reason, "prefix_or_ttl_invalidation");

    // R2-3: explicit Plan mode stays planner across multiple consecutive turns without exit_plan_mode
    const multiPlanPath = writeJsonl("multi-plan.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "start", created_at: ts(0) },
      { step_index: 1, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is on: this turn runs on the planning model.", created_at: ts(1) },
      { step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0, created_at: ts(2) },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 2000, cache_read_tokens: 20000, created_at: ts(5) }
    ]);
    const multiPlanTel = buildSessionTelemetry(multiPlanPath);
    assert.equal(multiPlanTel.turns[0].role, "planner");
    assert.equal(multiPlanTel.turns[1].role, "planner");
    assert.equal(multiPlanTel.turns[1].prevSameTrackTurnIndex, 1);

    // R2-2: post-checkpoint Executor-only turn must NOT resurrect invalidated pre-compaction Planner track as incomingTrack
    const postCpExecPath = writeJsonl("post-cp-exec.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "plan", created_at: ts(0) },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 400000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: ts(1) },
      { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: ts(2) },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen", input_tokens: 390000, cache_read_tokens: 0, created_at: ts(5) },
      { step_index: 4, type: "CHECKPOINT", content: "Compacted", created_at: ts(10) },
      { step_index: 5, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen", input_tokens: 25000, cache_read_tokens: 0, created_at: ts(11) }
    ]);
    const postCpTel = buildSessionTelemetry(postCpExecPath, { nowMs: t0 + 15000 });
    assert.equal(postCpTel.summary.incomingTrack.role, "executor");
    assert.equal(postCpTel.summary.incomingTrack.activeTokens, 25000);
    assert.equal(postCpTel.summary.regime.envelopeExceeded, false);

    // R2-10: getStepFullContent with rowSeq distinguishes duplicate step_index and sort=step orders by rowSeq
    const dupIdxPath = writeJsonl("dup-step-idx.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "first branch" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0, tool_calls: [{ name: "read_file", args: { Path: "x.js" } }] },
      { step_index: 16, type: "GENERIC", content: "OLD_STEP_16_CONTENT" },
      { step_index: 17, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 21000, cache_read_tokens: 0, tool_calls: [{ name: "read_file", args: { Path: "y.js" } }] },
      { step_index: 16, type: "GENERIC", content: "NEW_STEP_16_CONTENT" },
      { step_index: 18, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 22000, cache_read_tokens: 0 }
    ]);
    const pageSortStep = buildCategoryItemsPage(dupIdxPath, { turnNumber: 3, category: "tool_outputs", sort: "step" });
    assert.equal(pageSortStep.items[0].rowSeq, 4);
    assert.equal(pageSortStep.items[1].rowSeq, 2);
    const oldStepContent = getStepFullContent(dupIdxPath, 16, { rowSeq: 2 });
    assert.equal(oldStepContent.content, "OLD_STEP_16_CONTENT");
    const newStepContent = getStepFullContent(dupIdxPath, 16, { rowSeq: 4 });
    assert.equal(newStepContent.content, "NEW_STEP_16_CONTENT");

    // R3-1: Plan-only session (role='planner', track role='single') still resolves incomingTrack & idleSecondsNow
    const planOnlyR3Path = writeJsonl("plan-only-r3.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "plan only", created_at: ts(0) },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 30000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: ts(5) }
    ]);
    const planOnlyTel = buildSessionTelemetry(planOnlyR3Path, { nowMs: t0 + 405000 });
    assert.equal(planOnlyTel.summary.sessionMode, "single");
    assert.ok(planOnlyTel.summary.incomingTrack !== null);
    assert.equal(planOnlyTel.summary.incomingTrack.role, "single");
    assert.ok(planOnlyTel.summary.idleSecondsNow >= 400);

    // R3-3: single -> planner switch without executor is NOT an orchestrator_handoff
    const singleToPlanPath = writeJsonl("single-to-plan-r3.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "hi", created_at: ts(0) },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen", input_tokens: 20000, cache_read_tokens: 0, created_at: ts(1) },
      { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is on: this turn runs on the planning model.", created_at: ts(2) },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 25000, cache_read_tokens: 0, created_at: ts(3) }
    ]);
    const singleToPlanTel = buildSessionTelemetry(singleToPlanPath);
    assert.equal(singleToPlanTel.summary.sessionMode, "model_switch");
    assert.equal(singleToPlanTel.summary.orchestratorHandoffCount, 0);
    assert.equal(singleToPlanTel.turns[1].transition, "implicit_model_switch");
  });

  it("computes window capacity metadata and windowSharePct for normal and overflow requests", () => {
    const tPath = writeJsonl("window-cap.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Inspect window" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 120000,
        cache_read_tokens: 0,
        output_tokens: 100
      }
    ]);

    const normalReq = buildRequestBreakdown(tPath, 1);
    assert.equal(normalReq.found, true);
    assert.equal(normalReq.segments.length, 5);
    assert.equal(normalReq.window.maxTokens, 500000);
    assert.equal(normalReq.window.usedTokens, 120000);
    assert.equal(normalReq.window.remainingTokens, 380000);
    assert.equal(normalReq.window.usedPct, 24);
    assert.equal(normalReq.window.remainingPct, 76);
    assert.equal(normalReq.window.isOverflow, false);
    for (const seg of normalReq.segments) {
      assert.equal(typeof seg.windowSharePct, "number");
    }

    const overflowReq = buildRequestBreakdown(tPath, 1, { config: { modelWindowTokens: 50000 } });
    assert.equal(overflowReq.window.maxTokens, 50000);
    assert.equal(overflowReq.window.usedTokens, 120000);
    assert.equal(overflowReq.window.remainingTokens, 0);
    assert.equal(overflowReq.window.remainingPct, 0);
    assert.equal(overflowReq.window.usedPct, 240);
    assert.equal(overflowReq.window.isOverflow, true);
  });
});
