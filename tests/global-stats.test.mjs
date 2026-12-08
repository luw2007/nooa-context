import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { buildGlobalOverview, scanSessionForGlobal } from "../lib/global-stats.mjs";
import { NooaContextStore } from "../lib/store.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-global-test-"));
const dbPath = path.join(tmpDir, "global.db");
const store = new NooaContextStore(dbPath);

after(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeJsonl(name, rows) {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  return filePath;
}

describe("buildGlobalOverview", () => {
  it("separates governed vs baseline sessions and computes execution + ROI metrics", () => {
    const govPath = writeJsonl("gov.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Investigate module" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [{ name: "invoke_subagent", args: {} }] // pre-watermark: should NOT count as postWatermarkOffload
      },
      {
        step_index: 2,
        type: "SYSTEM_MESSAGE",
        content: '<nooa_context_watermark tier="1" active_tokens="95000">Tier 1 notice</nooa_context_watermark>'
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 5000,
        cache_read_tokens: 90000,
        tool_calls: [
          { name: "invoke_subagent", args: {} },
          { name: "mcp_nooa-context_nooa_archive", args: { tag: "m1", summary: "Archived milestone 1" } },
          { name: "call_mcp_tool", args: { ServerName: '"nooa-context_nooa"', ToolName: '"nooa_retrieve"' } }
        ]
      },
      {
        step_index: 3.1,
        type: "GENERIC",
        content: "subagent spawned"
      },
      {
        step_index: 3.2,
        type: "GENERIC",
        content: "## NOOA Context Archive Saved\nTag: m1"
      },
      {
        step_index: 3.3,
        type: "GENERIC",
        content: "## NOOA Context Retrieve\n1. [m1] Archived milestone 1"
      },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 3000,
        cache_read_tokens: 95000,
        tool_calls: [{ name: "nooa_checkpoint", args: {} }]
      },
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 18000,
        cache_read_tokens: 0
      }
    ]);

    const basePath = writeJsonl("base.jsonl", [
      { step_index: 0, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 20000, cache_read_tokens: 0 },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 10000, cache_read_tokens: 15000 }
    ]);

    store.setWatermark("gov-conv", 1, 95000);
    store.upsertArchive({
      conversationId: "gov-conv",
      tag: "m1",
      summary: "Milestone 1",
      rawPointers: ["a.js#L1", "b.js#L2"]
    });
    store.saveCheckpoint({
      conversationId: "gov-conv",
      goal: "Finish",
      payload: { goal: "Finish" },
      relayConversationId: "relay-1"
    });

    const out = buildGlobalOverview({
      store,
      conversations: [
        {
          conversationId: "gov-conv",
          product: "antigravity",
          title: "Governed Task",
          updatedAt: "2026-12-03T00:00:00Z",
          transcriptPath: govPath
        },
        {
          conversationId: "base-conv",
          product: "antigravity",
          title: "Baseline Task",
          updatedAt: "2026-12-03T00:00:00Z",
          transcriptPath: basePath
        }
      ]
    });

    assert.equal(out.execution.scannedSessions, 2);
    assert.equal(out.execution.governedSessions, 1);
    assert.equal(out.execution.baselineSessions, 1);
    assert.equal(out.execution.totalWatermarkInjections, 1);
    assert.equal(out.execution.tier1Injections, 1);
    assert.equal(out.execution.postWatermarkOffloads, 1);
    assert.equal(out.execution.toolCalls.nooa_archive, 1);
    assert.equal(out.execution.toolCalls.nooa_retrieve, 1);
    assert.equal(out.execution.toolCalls.nooa_checkpoint, 1);
    assert.equal(out.execution.toolCalls.total, 3);
    assert.equal(out.execution.selfConsumption.totalExecutions, 4);
    assert.equal(out.execution.selfConsumption.hookInjections, 1);
    assert.equal(out.execution.selfConsumption.toolCallCount, 3);
    assert.ok(out.execution.selfConsumption.toolCallTokens > 0);
    assert.ok(out.execution.selfConsumption.toolResultTokens > 0);
    assert.equal(
      out.execution.selfConsumption.totalTokens,
      out.execution.selfConsumption.hookTokens + out.execution.selfConsumption.toolTokens
    );
    assert.ok(out.execution.selfConsumption.byTool.nooa_archive.tokens > 0);
    assert.ok(out.execution.selfConsumption.byTool.nooa_retrieve.tokens > 0);
    assert.equal(out.sessions[0].nooaExecCount, 4);
    assert.equal(out.sessions[0].nooaSelfTokens, out.execution.selfConsumption.totalTokens);
    assert.equal(out.sessions[0].totalMissTokens, 20000 + 5000 + 3000 + 18000);
    assert.equal(out.execution.hookTriggeredCacheBreaks, 0);
    assert.equal(out.execution.dbCounts.archives, 1);
    assert.equal(out.execution.dbCounts.rawPointers, 2);
    assert.equal(out.execution.dbCounts.checkpoints, 1);
    assert.equal(out.execution.dbCounts.relays, 1);

    // Governed cache_read = 90000 + 95000 = 185000
    assert.equal(out.roi.governedCacheReadTokens, 185000);
    assert.equal(out.roi.equivalentUncachedTokensSaved, Math.round(185000 * 0.9));
    // Compaction drop from 98000 -> 18000 freed 80000
    assert.equal(out.roi.compactionDrops, 1);
    assert.equal(out.roi.compactionTokensFreed, 80000);
    assert.ok(out.roi.warmHitDeltaPct !== null);
    assert.ok(Array.isArray(out.modelBreakdown));
    assert.equal(out.modelBreakdown.length, 1);
    assert.equal(out.modelBreakdown[0].model, "gemini-4-neon");
    assert.equal(out.modelBreakdown[0].sessions, 2);
    assert.equal(out.modelBreakdown[0].governedSessions, 1);
    assert.ok(out.modelBreakdown[0].avgPeakTokens > 0);
  });

  it("attributes turns per actual model across orchestrator sessions with zero double counting", () => {
    const orchPath = writeJsonl("orch-global.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Start" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 20000,
        cache_read_tokens: 0,
        tool_calls: [{ name: "exit_plan_mode", args: {} }]
      },
      { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model." },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen",
        input_tokens: 22000,
        cache_read_tokens: 0
      },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen",
        input_tokens: 2000,
        cache_read_tokens: 22000
      },
      { step_index: 5, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "[plan review] Plan mode is on: this turn runs on the planning model." },
      {
        step_index: 6,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 6000,
        cache_read_tokens: 20000
      }
    ]);
    store.upsertArchive({ conversationId: "orch-conv", tag: "m1", summary: "Archived" });
    const out = buildGlobalOverview({
      store,
      conversations: [
        {
          conversationId: "orch-conv",
          product: "antigravity",
          title: "Orch Session",
          updatedAt: "2026-12-05T00:00:00Z",
          transcriptPath: orchPath
        }
      ]
    });

    assert.equal(out.sessions[0].sessionMode, "orchestrator");
    assert.deepEqual(out.sessions[0].modelsUsed, ["gemini-4-neon", "gemini-4-hydrogen"]);
    assert.equal(out.modelBreakdown.length, 2);
    const totalModelMiss = out.modelBreakdown.reduce((acc, m) => acc + m.totalMissTokens, 0);
    assert.equal(totalModelMiss, out.sessions[0].totalMissTokens);
    assert.equal(out.sessions[0].cacheBreaks, 0);

    // R2-13: manualSwitchCount exported for manual A -> B -> A sessions
    const abaPath = writeJsonl("aba-global.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "1" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "mA", input_tokens: 20000, cache_read_tokens: 0 },
      { step_index: 2, type: "USER_INPUT", content: "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from A to B.</USER_SETTINGS_CHANGE>" },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "mB", input_tokens: 21000, cache_read_tokens: 0 },
      { step_index: 4, type: "USER_INPUT", content: "<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from B to A.</USER_SETTINGS_CHANGE>" },
      { step_index: 5, type: "PLANNER_RESPONSE", model: "mA", input_tokens: 2000, cache_read_tokens: 20000 }
    ]);
    store.upsertArchive({ conversationId: "aba-conv", tag: "m1", summary: "ABA" });
    const abaOut = buildGlobalOverview({
      store,
      conversations: [
        { conversationId: "aba-conv", product: "antigravity", title: "ABA", updatedAt: "2026-12-05T00:00:00Z", transcriptPath: abaPath }
      ]
    });
    assert.equal(abaOut.sessions[0].sessionMode, "model_switch");
    assert.equal(abaOut.sessions[0].manualSwitchCount, 2);
  });

  it("filters sessions, stats, archives, and checkpoints by range (24h, today, 7d) and clamps >7d to 7d", () => {
    const rangeDb = path.join(tmpDir, "range-global.db");
    const rangeStore = new NooaContextStore(rangeDb);
    try {
      const mkTranscript = (name, model, cacheRead) =>
        writeJsonl(name, [
          { step_index: 0, type: "USER_INPUT", content: name },
          { step_index: 1, type: "PLANNER_RESPONSE", model, input_tokens: 10000, cache_read_tokens: 0 },
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            content: '<nooa_context_watermark tier="1" active_tokens="60000">Tier 1</nooa_context_watermark>'
          },
          { step_index: 3, type: "PLANNER_RESPONSE", model, input_tokens: 2000, cache_read_tokens: cacheRead }
        ]);

      // Use local noon so "today" (local 00:00) is 12h ago while "24h" includes yesterday evening (18h ago)
      const nowMs = new Date(2026, 11, 8, 12, 0, 0, 0).getTime();
      const HOUR = 60 * 60 * 1000;
      const DAY = 24 * HOUR;
      const items = [
        { id: "c-today", ts: nowMs - 2 * HOUR, model: "m-today", cacheRead: 10000 },
        { id: "c-18h", ts: nowMs - 18 * HOUR, model: "m-18h", cacheRead: 20000 },
        { id: "c-5d", ts: nowMs - 5 * DAY, model: "m-5d", cacheRead: 30000 },
        { id: "c-10d", ts: nowMs - 10 * DAY, model: "m-10d", cacheRead: 40000 }
      ];

      const conversations = items.map((item) => {
        const iso = new Date(item.ts).toISOString();
        rangeStore.setWatermark(item.id, 1, 60000);
        rangeStore.upsertArchive({ conversationId: item.id, tag: `tag-${item.id}`, summary: `Summary ${item.id}`, rawPointers: ["p.js#L1"] });
        rangeStore.saveCheckpoint({ conversationId: item.id, goal: `Goal ${item.id}`, payload: {} });
        rangeStore.db.prepare("UPDATE watermarks SET updated_at = ? WHERE conversation_id = ?").run(iso, item.id);
        rangeStore.db.prepare("UPDATE archives SET created_at = ? WHERE conversation_id = ?").run(iso, item.id);
        rangeStore.db.prepare("UPDATE checkpoints SET created_at = ? WHERE conversation_id = ?").run(iso, item.id);
        return {
          conversationId: item.id,
          product: "antigravity",
          title: item.id,
          updatedAt: iso,
          mtimeMs: item.ts,
          transcriptPath: mkTranscript(`${item.id}.jsonl`, item.model, item.cacheRead)
        };
      });

      const outToday = buildGlobalOverview({ store: rangeStore, conversations, range: "today", nowMs });
      assert.equal(outToday.range.key, "today");
      assert.equal(outToday.range.maxDays, 7);
      assert.deepEqual(outToday.sessions.map((s) => s.conversationId), ["c-today"]);
      assert.equal(outToday.execution.scannedSessions, 1);
      assert.equal(outToday.execution.dbCounts.archives, 1);
      assert.equal(outToday.execution.dbCounts.checkpoints, 1);
      assert.equal(outToday.archives.length, 1);
      assert.equal(outToday.checkpoints.length, 1);
      assert.equal(outToday.roi.governedCacheReadTokens, 10000);

      const out24h = buildGlobalOverview({ store: rangeStore, conversations, range: "24h", nowMs });
      assert.equal(out24h.range.key, "24h");
      assert.deepEqual(out24h.sessions.map((s) => s.conversationId), ["c-today", "c-18h"]);
      assert.equal(out24h.execution.scannedSessions, 2);
      assert.equal(out24h.execution.dbCounts.archives, 2);
      assert.equal(out24h.archives.length, 2);
      assert.equal(out24h.checkpoints.length, 2);
      assert.equal(out24h.roi.governedCacheReadTokens, 30000);

      const out7d = buildGlobalOverview({ store: rangeStore, conversations, range: "7d", nowMs });
      assert.equal(out7d.range.key, "7d");
      assert.deepEqual(out7d.sessions.map((s) => s.conversationId), ["c-today", "c-18h", "c-5d"]);
      assert.equal(out7d.execution.scannedSessions, 3);
      assert.equal(out7d.execution.dbCounts.archives, 3);
      assert.equal(out7d.archives.length, 3);
      assert.equal(out7d.checkpoints.length, 3);
      assert.equal(out7d.roi.governedCacheReadTokens, 60000);

      // Invalid / >7d ranges must clamp to 7d (max 7 days)
      const outClamped = buildGlobalOverview({ store: rangeStore, conversations, range: "30d", nowMs });
      assert.equal(outClamped.range.key, "7d");
      assert.deepEqual(outClamped.sessions.map((s) => s.conversationId), ["c-today", "c-18h", "c-5d"]);
      assert.equal(outClamped.archives.length, 3);
    } finally {
      rangeStore.close();
    }
  });

  it("tracks CHECKPOINT compaction token usage separately without polluting planner totals", () => {
    const compPath = writeJsonl("comp-usage.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "Long task" },
      { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 400 },
      {
        step_index: 2,
        type: "CHECKPOINT",
        input_tokens: 514595,
        cache_read_tokens: 0,
        output_tokens: 4721,
        content: "# Resuming from a compaction"
      },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4", input_tokens: 34000, cache_read_tokens: 0, output_tokens: 600 }
    ]);

    const scan = scanSessionForGlobal(compPath);
    assert.equal(scan.totalUncachedInput, 44000);
    assert.equal(scan.totalCacheRead, 90000);
    assert.equal(scan.compactionUsage.count, 1);
    assert.equal(scan.compactionUsage.reportedCount, 1);
    assert.equal(scan.compactionUsage.uncachedInputTokens, 514595);
    assert.equal(scan.compactionUsage.cacheReadTokens, 0);
    assert.equal(scan.compactionUsage.outputTokens, 4721);
    assert.equal(scan.compactionUsage.hitPct, 0);

    store.upsertArchive({ conversationId: "comp-conv", tag: "c1", summary: "Compacted" });
    const overview = buildGlobalOverview({
      store,
      conversations: [
        { conversationId: "comp-conv", product: "antigravity", title: "Comp", updatedAt: "2026-12-08T00:00:00Z", transcriptPath: compPath }
      ]
    });
    assert.equal(overview.roi.governedTotalPromptTokens, 134000);
    assert.equal(overview.roi.compactionUsage.uncachedInputTokens, 514595);
    assert.equal(overview.roi.compactionUsage.outputTokens, 4721);
    assert.equal(overview.sessions[0].compactionUncachedTokens, 514595);
    assert.equal(overview.sessions[0].compactionOutputTokens, 4721);
  });
});
