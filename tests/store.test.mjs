import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { NooaContextStore } from "../lib/store.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-store-test-"));
const dbPath = path.join(tmpDir, "test-nooa.db");
const store = new NooaContextStore(dbPath);

after(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("NooaContextStore (SQLite + FTS5)", () => {
  it("tracks watermarks per conversation and supports reset", () => {
    const def = store.getWatermark("conv-1");
    assert.equal(def.lastTier, 0);

    store.setWatermark("conv-1", 1, 92000);
    store.setWatermark("conv-2", 2, 150000);
    assert.equal(store.getWatermark("conv-1").lastTier, 1);
    assert.equal(store.getWatermark("conv-2").lastTier, 2);

    store.setWatermark("conv-1", 0, 20000);
    assert.equal(store.getWatermark("conv-1").lastTier, 0);
    assert.equal(store.getWatermark("conv-2").lastTier, 2);

    // Compaction anchor reset counts as compliance ack when an unacked signal is pending
    store.recordSignalSent({
      conversationId: "conv-compact",
      kind: "incremental_archive",
      signature: "sig-1",
      turnCount: 5,
      anchorVarTokens: 40000
    });
    const afterCompact = store.resetSignalAnchor("conv-compact", 12000);
    assert.equal(afterCompact.acknowledged, true);
    assert.equal(afterCompact.totalSignalsSent, 1);
    assert.equal(afterCompact.totalSignalsAcked, 1);
    // Repeated reset when already acknowledged must not double-count
    const afterSecondReset = store.resetSignalAnchor("conv-compact", 10000);
    assert.equal(afterSecondReset.totalSignalsAcked, 1);
  });

  it("upserts archives idempotently, rejects invalid inputs, and searches via FTS5 + LIKE fallback", () => {
    assert.throws(() => store.upsertArchive({ conversationId: "conv-1", tag: "", summary: "x" }));
    assert.throws(() => store.upsertArchive({ conversationId: "conv-1", tag: "t1", summary: "" }));

    store.upsertArchive({
      conversationId: "conv-1",
      tag: "auth-audit",
      scope: "subagent",
      summary: "JWT refresh token rotation verified in middleware.",
      rawPointers: ["src/auth/refresh_token_handler.mjs#L10-L45"]
    });

    // Update same tag idempotently
    store.upsertArchive({
      conversationId: "conv-1",
      tag: "auth-audit",
      scope: "milestone",
      summary: "JWT refresh token rotation verified and merged.",
      rawPointers: ["src/auth/refresh_token_handler.mjs#L10-L60"]
    });

    const byTag = store.getArchiveByTag("auth-audit", { conversationId: "conv-1" });
    assert.equal(byTag.length, 1);
    assert.equal(byTag[0].scope, "milestone");
    assert.match(byTag[0].summary, /merged/);

    // Session isolation
    assert.equal(store.getArchiveByTag("auth-audit", { conversationId: "conv-other" }).length, 0);
    assert.equal(store.getArchiveByTag("auth-audit", { conversationId: "conv-other", allSessions: true }).length, 1);

    // FTS5 BM25 search with special punctuation operators (must not throw)
    const ftsHits = store.searchArchives('rotation:jwt (verified)-* "middleware"', { conversationId: "conv-1" });
    assert.equal(ftsHits.length, 1);
    assert.equal(ftsHits[0].tag, "auth-audit");

    // LIKE fallback on substring inside pointer
    const likeHits = store.searchArchives("refresh_token_handler", { conversationId: "conv-1" });
    assert.equal(likeHits.length, 1);
    assert.equal(likeHits[0].tag, "auth-audit");

    // Node 22.13.0 compatibility: full lifecycle when SQLite is compiled without FTS5
    const noFtsStore = new NooaContextStore(path.join(tmpDir, "no-fts.db"), { disableFts: true });
    try {
      noFtsStore.upsertArchive({
        conversationId: "conv-no-fts",
        tag: "auth-audit",
        summary: "JWT refresh token rotation verified and merged.",
        rawPointers: ["src/auth/refresh_token_handler.mjs#L10-L60"]
      });
      assert.equal(noFtsStore.ftsEnabled, false);
      const noFtsHits = noFtsStore.searchArchives('rotation:jwt (verified)-* "middleware"', {
        conversationId: "conv-no-fts"
      });
      assert.equal(noFtsHits.length, 1);
      assert.equal(noFtsHits[0].tag, "auth-audit");
      const noFtsCp = noFtsStore.saveCheckpoint({
        conversationId: "conv-no-fts",
        goal: "Verify non-FTS5 Node 22.13 build",
        payload: { goal: "Verify non-FTS5 Node 22.13 build" }
      });
      assert.ok(noFtsCp.id >= 1);
    } finally {
      noFtsStore.close();
    }
  });

  it("saves and retrieves structured checkpoints", () => {
    const saved = store.saveCheckpoint({
      conversationId: "conv-1",
      goal: "Complete test suite",
      payload: {
        goal: "Complete test suite",
        verified_invariants: ["WAL mode enabled"],
        ruled_out: ["in-place history edit"],
        changed_files: ["lib/store.mjs"],
        archive_tags: ["auth-audit"],
        next_action: "Run npm test"
      },
      filePath: "/tmp/cp.md",
      relayConversationId: "relay-123"
    });

    assert.ok(saved.id >= 1);
    const latest = store.getLatestCheckpoint("conv-1");
    assert.equal(latest.goal, "Complete test suite");
    assert.equal(latest.relayConversationId, "relay-123");
    assert.deepEqual(latest.payload.archive_tags, ["auth-audit"]);
    assert.equal(store.getLatestCheckpoint("conv-none"), null);

    const global = store.getGlobalSummary();
    assert.equal(global.totalArchives, 1);
    assert.equal(global.totalRawPointers, 1);
    assert.equal(global.totalCheckpoints, 1);
    assert.equal(global.totalRelays, 1);
    assert.equal(global.tier2Sessions, 1);
  });
});
