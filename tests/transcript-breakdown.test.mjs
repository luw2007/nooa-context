import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  buildCategoryItemsPage,
  buildRequestBreakdown,
  buildSessionTelemetry,
  getStepFullContent
} from "../lib/breakdown.mjs";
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

    // system_prefix returns synthetic explanation item
    const sys = buildCategoryItemsPage(p, { turnNumber: 2, category: "system_prefix" });
    assert.equal(sys.totalItems, 1);
    assert.match(sys.items[0].preview, /Static Prefix/);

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
});
