import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { buildRecoveryPackMarkdown } from "../lib/breakdown.mjs";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-rp-test-"));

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

describe("zero-inference recovery pack", () => {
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

    assert.match(md, /\[NOOA Context\]\(sidecar:\/\/agy-powertools-mods-nooa-context\/telemetry\/\)/);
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

  it("filters control turns, notes omitted/truncated requests and commands, extracts failure snippets, and skips synthetic relay checkpoints", () => {
    const longReq = "Keep security rule: never touch prod keys. " + "x".repeat(1300);
    const packTranscript = writeJsonl("recovery-controls.jsonl", [
      { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>First constraint: do not push to remote</USER_REQUEST>" },
      { step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>Second user request</USER_REQUEST>" },
      { step_index: 2, type: "USER_INPUT", content: "<USER_REQUEST>Third user request</USER_REQUEST>" },
      { step_index: 3, type: "USER_INPUT", content: `<USER_REQUEST>${longReq}</USER_REQUEST>` },
      {
        step_index: 4,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 10000,
        cache_read_tokens: 0,
        content: "Running verification commands for fourth request.",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "cmd1" } },
          { name: "run_command", args: { CommandLine: "cmd2" } },
          { name: "run_command", args: { CommandLine: "cmd3" } },
          { name: "run_command", args: { CommandLine: "npm test" } }
        ]
      },
      { step_index: 5, type: "GENERIC", content: "Command exited with code 0.\nok1" },
      { step_index: 6, type: "GENERIC", content: "Command exited with code 0.\nok2" },
      { step_index: 7, type: "GENERIC", content: "Command exited with code 0.\nok3" },
      { step_index: 8, type: "GENERIC", content: "Command exited with code 1.\nCommand output:\nAssertionError: expected 2 to equal 1" },
      { step_index: 9, type: "USER_INPUT", content: "<USER_REQUEST>\u200b[compact](slashCommand;compact) summarize</USER_REQUEST>" },
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon",
        input_tokens: 1000,
        cache_read_tokens: 9000,
        content: "Compaction assistant response should be excluded from statements.",
        tool_calls: [{ name: "edit_file", args: { Path: "/tmp/control-ignored.mjs" } }]
      },
      { step_index: 11, type: "GENERIC", content: "Made 1 replacement" }
    ]);

    const mdWithStub = buildRecoveryPackMarkdown({
      conversationId: "conv-ctrl",
      transcriptPath: packTranscript,
      activeTokens: 12000,
      reason: "test-controls",
      includeGitStatus: false,
      latestCheckpoint: {
        id: 11,
        goal: "Zero-Token Relay (0 LSM archives merged)",
        payload: { goal: "Zero-Token Relay", archive_tags: [] },
        relayConversationId: "relay-stub-99"
      }
    });

    assert.match(mdWithStub, /1 earlier user request\(s\) omitted and some excerpts truncated/);
    assert.match(mdWithStub, /Transcript line 4 \(excerpt; see source for the rest\):/);
    assert.doesNotMatch(mdWithStub, /summarize/);
    assert.doesNotMatch(mdWithStub, /Compaction assistant response should be excluded/);
    assert.doesNotMatch(mdWithStub, /control-ignored\.mjs/);
    assert.match(mdWithStub, /1 earlier command result\(s\) omitted/);
    assert.match(mdWithStub, /FAIL \(exit 1\): AssertionError: expected 2 to equal 1/);
    assert.doesNotMatch(mdWithStub, /## Latest Saved Checkpoint/);

    const mdWithAuthored = buildRecoveryPackMarkdown({
      conversationId: "conv-ctrl",
      transcriptPath: packTranscript,
      activeTokens: 12000,
      reason: "test-authored",
      includeGitStatus: false,
      latestCheckpoint: {
        id: 12,
        createdAt: "2026-12-09T04:00:00.000Z",
        goal: "Authored checkpoint",
        payload: {
          verified_invariants: ["Invariant A"],
          changed_files: ["lib/store.mjs"],
          next_action: "Run tests"
        }
      }
    });
    assert.match(mdWithAuthored, /## Latest Saved Checkpoint \(#12\) — historical model-authored, 2026-12-09T04:00:00\.000Z/);
    assert.match(mdWithAuthored, /- Changed File: "lib\/store\.mjs"/);
  });
});
