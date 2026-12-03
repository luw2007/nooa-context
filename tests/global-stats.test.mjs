import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { buildGlobalOverview } from "../lib/global-stats.mjs";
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
  });
});
