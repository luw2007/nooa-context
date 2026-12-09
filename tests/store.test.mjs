import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { NooaContextStore, getDefaultDbPath } from "../lib/store.mjs";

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

  it("supports getCheckpointById, authoredOnly skipping multiple relay stubs, and newest-N listArchivesAsc", () => {
    const cid = "conv-cp-authored";
    const authored = store.saveCheckpoint({
      conversationId: cid,
      goal: "Authored relay milestone",
      payload: {
        goal: "Authored relay milestone",
        verified_invariants: ["Authored invariant"],
        next_action: "Verify handoff"
      },
      relayConversationId: "relay-authored-1"
    });
    const stub1 = store.saveCheckpoint({
      conversationId: cid,
      goal: "Zero-Token Relay (1 LSM archives merged)",
      payload: { goal: "Zero-Token Relay from " + cid, archive_tags: [], next_action: "Continue seamlessly" },
      relayConversationId: "relay-stub-1"
    });
    const stub2 = store.saveCheckpoint({
      conversationId: cid,
      goal: "Sidecar Zero-Inference Relay (1 LSM archives merged)",
      payload: { goal: "Sidecar Zero-Inference Relay", verified_invariants: ["   "] },
      relayConversationId: "relay-stub-2"
    });

    // Default getLatestCheckpoint still returns latest operational record; authoredOnly skips multiple stubs
    assert.equal(store.getLatestCheckpoint(cid).id, stub2.id);
    assert.equal(store.getLatestCheckpoint(cid, { authoredOnly: true }).id, authored.id);
    assert.notEqual(stub1.id, authored.id);

    // getCheckpointById respects conversation scoping and rejects invalid IDs
    assert.equal(store.getCheckpointById(authored.id, { conversationId: cid })?.goal, "Authored relay milestone");
    assert.equal(store.getCheckpointById(authored.id, { conversationId: "other-conv" }), null);
    assert.equal(store.getCheckpointById(authored.id, { conversationId: "other-conv", allSessions: true })?.id, authored.id);
    assert.equal(store.getCheckpointById(0, { allSessions: true }), null);
    assert.equal(store.getCheckpointById(-5, { allSessions: true }), null);
    assert.equal(store.getCheckpointById("abc", { allSessions: true }), null);
    assert.equal(store.getCheckpointById(1.5, { allSessions: true }), null);

    // listArchivesAsc retains newest 50 archives in ascending chronological order
    const manyCid = "conv-55-archives";
    for (let i = 1; i <= 55; i++) {
      store.upsertArchive({
        conversationId: manyCid,
        tag: `m-${String(i).padStart(2, "0")}`,
        summary: `Milestone ${i}`
      });
    }
    const asc = store.listArchivesAsc(manyCid);
    assert.equal(asc.length, 50);
    assert.equal(asc[0].tag, "m-06");
    assert.equal(asc[49].tag, "m-55");
  });

  it("resolves PLUGIN_DATA for both standalone and companion plugin IDs while rejecting foreign dirs", () => {
    const prevDb = process.env.NOOA_CTX_DB_PATH;
    const prevPluginData = process.env.PLUGIN_DATA;
    try {
      delete process.env.NOOA_CTX_DB_PATH;

      process.env.PLUGIN_DATA = path.join(tmpDir, "nooa-context");
      assert.equal(getDefaultDbPath(), path.join(tmpDir, "nooa-context", "nooa-context.db"));

      process.env.PLUGIN_DATA = path.join(tmpDir, "agy-powertools-mods-nooa-context");
      assert.equal(getDefaultDbPath(), path.join(tmpDir, "agy-powertools-mods-nooa-context", "nooa-context.db"));

      process.env.PLUGIN_DATA = path.join(tmpDir, "agy-powertools");
      assert.notEqual(getDefaultDbPath(), path.join(tmpDir, "agy-powertools", "nooa-context.db"));
    } finally {
      if (prevDb === undefined) delete process.env.NOOA_CTX_DB_PATH;
      else process.env.NOOA_CTX_DB_PATH = prevDb;
      if (prevPluginData === undefined) delete process.env.PLUGIN_DATA;
      else process.env.PLUGIN_DATA = prevPluginData;
    }
  });
});
