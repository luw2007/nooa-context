import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { evaluatePreInvocation, handleSlashCommand } from "../hooks/pre-invocation.mjs";
import { saveNooaConfig } from "../lib/config.mjs";
import { parseNooaSlashCommand } from "../lib/context-prompts.mjs";
import { getRelayBridgeDir, startRelayBridgeWatcher } from "../lib/relay.mjs";
import { NooaContextStore } from "../lib/store.mjs";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const HOOK_PATH = path.join(PLUGIN_DIR, "hooks", "pre-invocation.mjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-hook-slash-test-"));
const prevAgyHome = process.env.AGY_HOME;
process.env.AGY_HOME = tmpDir;
const tmpDb = path.join(tmpDir, "hook-slash.db");
const tmpBrainDir = path.join(tmpDir, "antigravity", "brain");
const mkBrainTranscript = (cid) => {
  const dir = path.join(tmpBrainDir, cid, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "transcript.jsonl");
};
const tmpTranscript = mkBrainTranscript("hook-slash-default");

after(() => {
  if (prevAgyHome === undefined) delete process.env.AGY_HOME;
  else process.env.AGY_HOME = prevAgyHome;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function writeTrajectory(turns) {
  const rows = [];
  let step = 0;
  rows.push({ step_index: step++, type: "USER_INPUT", content: "<USER_REQUEST>Build NOOA v2</USER_REQUEST>" });
  for (const t of turns) {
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
    env: { ...process.env, AGY_HOME: tmpDir, NOOA_CTX_DB_PATH: tmpDb, ...extraEnv },
    encoding: "utf8"
  });
}

describe("hooks/pre-invocation.mjs (zero-token slash commands, relay bridge, and path sandbox)", () => {
  it("intercepts /nooa-context new|compact|export at zero tokens via PreInvocation", async () => {
    assert.deepEqual(parseNooaSlashCommand("<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>"), {
      command: "compact",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[/nooa-context](slashCommand;nooa-context) relay next phase"), {
      command: "new",
      args: "next phase"
    });
    assert.deepEqual(parseNooaSlashCommand("[nooa-context](slashCommand;nooa-context) compact"), {
      command: "compact",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[nooa-context](slashCommand;nooa-context) export"), {
      command: "export",
      args: ""
    });
    assert.deepEqual(parseNooaSlashCommand("[@nooa-context](skill;nooa-context)\u200b new"), {
      command: "new",
      args: ""
    });
    assert.equal(parseNooaSlashCommand("[other-skill](slashCommand;other-skill) compact"), null);
    assert.deepEqual(parseNooaSlashCommand("/nooa-context export"), { command: "export", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc new"), { command: "new", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc compact"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc /compact"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc [/compact](slashCommand;compact)"), { command: "compact", args: "" });
    assert.deepEqual(parseNooaSlashCommand("/nc export"), { command: "export", args: "" });
    assert.equal(parseNooaSlashCommand("请帮我修改 /nooa-context new 的逻辑"), null);
    assert.equal(parseNooaSlashCommand("这里提到 /nc new 但不是指令"), null);

    const cid = "hook-slash-conv";
    const store = new NooaContextStore(tmpDb);
    store.upsertArchive({ conversationId: cid, tag: "phase-1", summary: "Completed auth refactor" });
    store.close();

    writeTrajectory([{ uncached: 42000, cacheRead: 18000, createdAt: "2026-12-06T02:00:00.000Z" }]);

    // 1) /nooa-context compact via subprocess
    const compactRun = invokeHook({
      conversationId: cid,
      transcriptPath: tmpTranscript,
      invocationNum: 1,
      lastUserInput: "<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>"
    });
    assert.equal(compactRun.status, 0);
    const compactOut = JSON.parse(compactRun.stdout.trim());
    assert.equal(compactOut.terminationBehavior, "terminate");
    assert.match(compactOut.injectSteps[0].errorMessage.userMessage, /\[\/compact\]\(slashCommand;compact\) .*phase-1/);

    // 2a) /nc export in pure English (lang="en")
    const exportDir = path.join(tmpBrainDir, cid);
    const copiedTexts = [];
    const exportOutEn = await handleSlashCommand(
      {
        conversationId: cid,
        transcriptPath: tmpTranscript,
        artifactDirectoryPath: exportDir,
        invocationNum: 1,
        lastUserInput: "/nc export"
      },
      {
        dbPath: tmpDb,
        lang: "en",
        copyToClipboard: (txt) => {
          copiedTexts.push(txt);
          return true;
        }
      }
    );
    assert.equal(exportOutEn.terminationBehavior, "terminate");
    const exportedFile = path.join(exportDir, "scratch", "nooa-context-export.md");
    assert.ok(fs.existsSync(exportedFile));
    assert.equal(copiedTexts.length, 1);
    assert.match(exportOutEn.injectSteps[0].errorMessage.userMessage, /Copied to Clipboard/);
    assert.equal(/[\u4e00-\u9fff]/.test(exportOutEn.injectSteps[0].errorMessage.userMessage), false);
    assert.match(exportOutEn.injectSteps[0].errorMessage.userMessage, /nooa-context-export\.md/);
    assert.match(fs.readFileSync(exportedFile, "utf8"), /Completed auth refactor/);

    // 2b) /nc export in pure Chinese (lang="zh")
    const exportOutZh = await handleSlashCommand(
      {
        conversationId: cid,
        transcriptPath: tmpTranscript,
        artifactDirectoryPath: exportDir,
        invocationNum: 2,
        lastUserInput: "/nc export"
      },
      {
        dbPath: tmpDb,
        lang: "zh",
        copyToClipboard: () => true
      }
    );
    assert.match(exportOutZh.injectSteps[0].errorMessage.userMessage, /已复制到剪贴板/);
    assert.doesNotMatch(exportOutZh.injectSteps[0].errorMessage.userMessage, /0 Token\b/);

    // 3) /nooa-context new relays via mock ConversationService at 0 tokens, uses annotations.title -> "Title (1)",
    // and respects autoArchiveOnRelay (default false, archives source only when enabled)
    let createdReqBody = null;
    const updateCalls = [];
    const mockLs = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/GetConversation") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: cid,
              metadata: { projectId: "proj-1" },
              annotations: { title: "Inkling-2-mini-rtx vs J-Space V2.5" },
              state: { summary: "https://example.com/raw-first-prompt" }
            })
          );
          return;
        }
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/CreateConversation") {
          createdReqBody = raw ? JSON.parse(raw) : null;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: "zero-tok-relay-42" } }));
          return;
        }
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/UpdateConversation") {
          updateCalls.push(raw ? JSON.parse(raw) : null);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: cid, annotations: { archived: true } }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    try {
      const lsPort = mockLs.address().port;
      const newOut = await handleSlashCommand(
        {
          conversationId: cid,
          transcriptPath: tmpTranscript,
          invocationNum: 1,
          lastUserInput: "/nooa-context new"
        },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(newOut.terminationBehavior, "terminate");
      assert.match(newOut.injectSteps[0].errorMessage.userMessage, /conversation:\/\/zero-tok-relay-42/);
      assert.equal(createdReqBody?.title, "Inkling-2-mini-rtx vs J-Space V2.5 (1)");
      assert.equal(updateCalls.length, 0);

      // Enable autoArchiveOnRelay -> source conversation is archived after relay succeeds
      saveNooaConfig({ scope: "global", autoArchiveOnRelay: true }, { dbPath: tmpDb });
      const archivedOut = await handleSlashCommand(
        {
          conversationId: cid,
          transcriptPath: tmpTranscript,
          invocationNum: 2,
          lastUserInput: "/nooa-context new"
        },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok", lang: "zh" }
      );
      assert.equal(archivedOut.terminationBehavior, "terminate");
      assert.match(archivedOut.injectSteps[0].errorMessage.userMessage, /已归档源会话/);
      assert.deepEqual(updateCalls, [{ conversationId: cid, annotations: { archived: true } }]);
      saveNooaConfig({ scope: "global", autoArchiveOnRelay: false }, { dbPath: tmpDb });

      // 3b) Distinct slash command (/nooa-context new) still intercepts when transcript tail is ERROR_MESSAGE from prior /nooa-context compact,
      // while re-entering the same /nooa-context compact after ERROR_MESSAGE is blocked.
      const postErrTranscript = mkBrainTranscript("post-err-slash");
      fs.writeFileSync(
        postErrTranscript,
        [
          { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\n/nooa-context compact\n</USER_REQUEST>" },
          { step_index: 1, type: "ERROR_MESSAGE", content: "" }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );
      const sameCmdAfterErr = await handleSlashCommand(
        { conversationId: cid, transcriptPath: postErrTranscript, lastUserInput: "/nooa-context compact" },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(sameCmdAfterErr, null);

      const newCmdAfterErr = await handleSlashCommand(
        { conversationId: cid, transcriptPath: postErrTranscript, lastUserInput: "/nooa-context new" },
        { dbPath: tmpDb, lsAddress: `127.0.0.1:${lsPort}`, csrfToken: "csrf-ok" }
      );
      assert.equal(newCmdAfterErr?.terminationBehavior, "terminate");
      assert.match(newCmdAfterErr.injectSteps[0].errorMessage.userMessage, /conversation:\/\/zero-tok-relay-42/);
    } finally {
      mockLs.close();
    }

    // 4) Still intercepts when cumulative invocationNum > 1 (multi-turn conversations)
    const compactCopied = [];
    const multiTurn = await handleSlashCommand(
      { conversationId: cid, transcriptPath: tmpTranscript, invocationNum: 15, lastUserInput: "/nc compact" },
      {
        dbPath: tmpDb,
        copyToClipboard: (txt) => {
          compactCopied.push(txt);
          return true;
        }
      }
    );
    assert.equal(multiTurn.terminationBehavior, "terminate");
    assert.equal(compactCopied.length, 1);
    assert.match(compactCopied[0], /^\[\/compact\]\(slashCommand;compact\) /);
    assert.match(multiTurn.injectSteps[0].errorMessage.userMessage, /\[\/compact\]\(slashCommand;compact\) /);
  });

  it("relays /nooa-context new through local Sidecar bridge when hook lacks LS credentials", async () => {
    const bridgeDirRoot = fs.mkdtempSync(path.join(tmpDir, "bridge-"));
    const bridgeDb = path.join(bridgeDirRoot, "nooa-context.db");
    const cid = "hook-bridge-conv";
    writeTrajectory([{ uncached: 30000, cacheRead: 120000, createdAt: "2026-12-08T10:00:00.000Z" }]);

    // 1) Without running Sidecar bridge, fails fast to clipboard fallback
    const fallbackOut = await handleSlashCommand(
      { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nooa-context new" },
      { dbPath: bridgeDb, lsAddress: "", csrfToken: "", lang: "zh", copyToClipboard: () => true }
    );
    assert.equal(fallbackOut?.terminationBehavior, "terminate");
    assert.match(fallbackOut.injectSteps[0].errorMessage.userMessage, /未检测到运行中的 NOOA Sidecar/);

    // 2) With active Sidecar bridge watcher, creates relay (with autoSwitched) without LS env vars in hook
    const receivedReqs = [];
    const watcher = startRelayBridgeWatcher({
      dbPath: bridgeDb,
      onRequest: async (req) => {
        receivedReqs.push(req);
        return { ok: true, conversationId: "relay-bridge-new-1", archivedSource: true, autoSwitched: true };
      }
    });
    try {
      const bridgedOut = await handleSlashCommand(
        { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nooa-context new Bridge Title" },
        { dbPath: bridgeDb, lsAddress: "", csrfToken: "", lang: "zh", copyToClipboard: () => false }
      );
      assert.equal(bridgedOut?.terminationBehavior, "terminate");
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /conversation:\/\/relay-bridge-new-1/);
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /已归档源会话/);
      assert.match(bridgedOut.injectSteps[0].errorMessage.userMessage, /已自动切换/);
      assert.equal(receivedReqs[0]?.action, "relay");
      assert.equal(receivedReqs[0]?.conversationId, cid);
      assert.equal(receivedReqs[0]?.title, "Bridge Title");
      assert.match(receivedReqs[0]?.packMarkdown || "", /NOOA Context Zero-Inference Recovery Pack/);

      // /nc compact stays 0-token ultra-short clipboard copy (pill on App/IDE, plain /compact on CLI)
      const copiedCompact = [];
      const localCompact = await handleSlashCommand(
        { conversationId: cid, transcriptPath: tmpTranscript, lastUserInput: "/nc compact" },
        {
          dbPath: bridgeDb,
          lang: "zh",
          copyToClipboard: (txt) => {
            copiedCompact.push(txt);
            return true;
          }
        }
      );
      assert.equal(localCompact?.terminationBehavior, "terminate");
      assert.equal(receivedReqs.length, 1);
      assert.equal(copiedCompact.length, 1);
      assert.match(copiedCompact[0], /^\[\/compact\]\(slashCommand;compact\) /);
      assert.equal(/[\r\n]/.test(copiedCompact[0]), false);
      assert.ok(copiedCompact[0].length <= 140);

      // /nc compact references authored checkpoint ID (skipping synthetic relay stubs) and uses plain /compact on CLI
      const fullRefDir = path.join(tmpDir, "antigravity-cli", "brain", cid, ".system_generated", "logs");
      fs.mkdirSync(fullRefDir, { recursive: true });
      const baseTr = path.join(fullRefDir, "transcript.jsonl");
      const fullTr = path.join(fullRefDir, "transcript_full.jsonl");
      fs.copyFileSync(tmpTranscript, baseTr);
      fs.copyFileSync(tmpTranscript, fullTr);
      const cpStore = new NooaContextStore(bridgeDb);
      const authoredCp = cpStore.saveCheckpoint({
        conversationId: cid,
        goal: "Authored before stub",
        payload: { verified_invariants: ["OK"] }
      });
      cpStore.saveCheckpoint({
        conversationId: cid,
        goal: "Zero-Token Relay (0 LSM archives merged)",
        payload: { goal: "stub" },
        relayConversationId: "relay-stub-id"
      });
      cpStore.close();

      let copiedFull = "";
      const fullCompact = await handleSlashCommand(
        { conversationId: cid, transcriptPath: baseTr, lastUserInput: "/nc compact keep auth notes" },
        {
          dbPath: bridgeDb,
          lang: "en",
          copyToClipboard: (txt) => {
            copiedFull = txt;
            return true;
          }
        }
      );
      assert.equal(fullCompact?.terminationBehavior, "terminate");
      assert.match(copiedFull, /^\/compact /);
      assert.doesNotMatch(copiedFull, /slashCommand;compact/);
      assert.match(copiedFull, new RegExp(`cp#${authoredCp.id}\\b`));
      assert.match(copiedFull, /keep auth notes/);
      assert.ok(copiedFull.length <= 140);

      const leftover = fs.readdirSync(getRelayBridgeDir(bridgeDb)).filter((f) => f.endsWith(".json"));
      assert.deepEqual(leftover, []);
    } finally {
      watcher.close();
    }
  });

  it("sandboxes hook transcript reads and artifact writes strictly to Antigravity brain directories", async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-outside-hook-"));
    try {
      const outsideTranscript = path.join(outsideDir, "transcript.jsonl");
      fs.writeFileSync(
        outsideTranscript,
        [
          { step_index: 0, type: "USER_INPUT", content: "secret" },
          { step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon", input_tokens: 400000, cache_read_tokens: 0 }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );

      // Outside transcript path must be ignored (returns silent {})
      const blocked = evaluatePreInvocation(
        { conversationId: "outside-conv", transcriptPath: outsideTranscript },
        { dbPath: tmpDb, envelopeTokens: 100000 }
      );
      assert.deepEqual(blocked, {});

      // Outside artifactDirectoryPath must NOT be written; /nc export falls back beside dbPath
      const exportFallback = await handleSlashCommand(
        {
          conversationId: "outside-export-conv",
          transcriptPath: tmpTranscript,
          artifactDirectoryPath: outsideDir,
          lastUserInput: "/nc export"
        },
        { dbPath: tmpDb, lang: "en", copyToClipboard: () => true }
      );
      assert.equal(exportFallback?.terminationBehavior, "terminate");
      assert.equal(fs.existsSync(path.join(outsideDir, "scratch", "nooa-context-export.md")), false);
      assert.ok(fs.existsSync(path.join(path.dirname(tmpDb), "recovery", "outside-export-conv.md")));
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
