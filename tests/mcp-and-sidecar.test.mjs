import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { extractConversationIdFromPath, formatRelayTitle, normalizeProjectId, resolveRelayScope } from "../lib/relay.mjs";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-e2e-test-"));
const tmpDb = path.join(tmpDir, "e2e.db");
const tmpConvDir = path.join(tmpDir, "antigravity", "brain", "e2e-conv");
const tmpLogsDir = path.join(tmpConvDir, ".system_generated", "logs");
fs.mkdirSync(tmpLogsDir, { recursive: true });
const tmpTranscript = path.join(tmpLogsDir, "transcript.jsonl");

fs.writeFileSync(
  tmpTranscript,
  [
    { step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Run acceptance check</USER_REQUEST>" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon",
      input_tokens: 22000,
      cache_read_tokens: 0,
      output_tokens: 180,
      tool_calls: [{ name: "read_file", args: { Path: "server.mjs" } }]
    },
    { step_index: 2, type: "GENERIC", content: "console.log('ok');\n".repeat(15) },
    {
      step_index: 3,
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon",
      input_tokens: 1200,
      cache_read_tokens: 22200,
      output_tokens: 120
    }
  ]
    .map((r) => JSON.stringify(r))
    .join("\n") + "\n",
  "utf8"
);

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10 });
});

describe("manifests, MCP server, and telemetry sidecar", () => {
  it("validates manifests, right-pane-only sidecar.json, and AGENTS.md budget", () => {
    for (const rel of ["package.json", "plugin.json", "hooks.json", "mcp_config.json", "sidecars/telemetry/sidecar.json"]) {
      JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, rel), "utf8"));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
    assert.equal(pkg.engines.node, ">=22.13.0");

    const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"));
    assert.equal(pluginManifest.version, pkg.version, "plugin.json and package.json versions must match");
    assert.equal(pluginManifest.logo, "assets/logo.svg");
    assert.ok(fs.existsSync(path.join(PLUGIN_DIR, pluginManifest.logo)), "plugin logo SVG must exist");

    const sidecar = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "sidecars/telemetry/sidecar.json"), "utf8"));
    assert.equal(sidecar.ui_config.views.length, 1);
    assert.equal(sidecar.ui_config.views[0].entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");
    assert.equal(sidecar.ui_config.views[0].path, "/");

    const rulesSize = fs.statSync(path.join(PLUGIN_DIR, "rules", "AGENTS.md")).size;
    assert.ok(rulesSize < 2048, `rules/AGENTS.md (${rulesSize} B) should stay concise (<2048 B)`);

    // Language purity: English manifests, skills, rules, and README.md must not mix Chinese prose
    for (const enRel of ["plugin.json", "rules/AGENTS.md", "skills/nooa-context/SKILL.md", "docs/CACHE_ANALYSIS.md"]) {
      const txt = fs.readFileSync(path.join(PLUGIN_DIR, enRel), "utf8");
      assert.equal(/[\u4e00-\u9fff]/.test(txt), false, `${enRel} should be pure English without mixed Chinese`);
    }
    const readmeEn = fs
      .readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8")
      .replace("[简体中文](./README.zh-CN.md)", "");
    assert.equal(/[\u4e00-\u9fff]/.test(readmeEn), false, "README.md body should be pure English");
    const readmeZh = fs.readFileSync(path.join(PLUGIN_DIR, "README.zh-CN.md"), "utf8");
    assert.match(readmeZh, /\[English\]\(\.\/README\.md\)/);

    // Sidecar UI scripts and HTML must use safe DOM APIs (no HTML injection / dynamic code execution sinks)
    const uiDir = path.join(PLUGIN_DIR, "sidecars", "telemetry", "ui");
    for (const file of fs.readdirSync(uiDir).filter((f) => f.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(uiDir, file), "utf8");
      assert.equal(
        /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval|srcdoc)\b|\bdocument\.write\s*\(|\bnew\s+Function\b|\bFunction\s*\(|javascript:/i.test(src),
        false,
        `sidecars/telemetry/ui/${file} must not use unsafe HTML/eval sinks`
      );
    }
    const indexHtml = fs.readFileSync(path.join(PLUGIN_DIR, "sidecars", "telemetry", "index.html"), "utf8");
    for (const m of indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(m[1], /\bsrc=/i, "index.html script tags must load external src");
      assert.equal(m[2].trim(), "", "index.html must not contain inline scripts");
    }
    assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, "index.html must not contain inline event handlers");
  });

  it("handles MCP stdio lifecycle, all 4 tools, and ConversationService relay", async () => {
    let relayHeaders = null;
    let relayBody = null;
    const mockLs = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/product.v1.ConversationService/CreateConversation") {
        relayHeaders = req.headers;
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          relayBody = JSON.parse(raw);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversation: { id: "relay-conv-99" } }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    const lsPort = mockLs.address().port;

    const child = spawn("node", [path.join(PLUGIN_DIR, "server.mjs")], {
      env: {
        ...process.env,
        AGY_HOME: tmpDir,
        NOOA_CTX_DB_PATH: tmpDb,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-test-token",
        ANTIGRAVITY_PROJECT_ID: "proj-test-1"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    const pending = new Map();
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });

    let nextId = 1;
    function rpc(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout on ${method}`)), 4000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    }

    try {
      const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
      assert.equal(init.result.serverInfo.name, "nooa-context");
      assert.equal(init.result.serverInfo.version, JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8")).version);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const ping = await rpc("ping", {});
      assert.deepEqual(ping.result, {});

      const list = await rpc("tools/list", {});
      assert.deepEqual(
        list.result.tools.map((t) => t.name),
        ["nooa_status", "nooa_archive", "nooa_retrieve", "nooa_checkpoint"]
      );

      const unknownMethod = await rpc("unknown/method", {});
      assert.equal(unknownMethod.error.code, -32601);

      const unknownTool = await rpc("tools/call", { name: "nooa_nope", arguments: {} });
      assert.equal(unknownTool.error.code, -32601);

      const arch = await rpc("tools/call", {
        name: "nooa_archive",
        arguments: {
          conversation_id: "e2e-conv",
          tag: "milestone-1",
          summary: "Verified MCP server round-trip",
          raw_pointers: ["server.mjs#L1-L50"]
        }
      });
      assert.equal(arch.result.isError, false);

      const retTag = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", tag: "milestone-1" }
      });
      assert.match(retTag.result.content[0].text, /Verified MCP server round-trip/);
      assert.match(retTag.result.content[0].text, /Source Conversation\*\*: "e2e-conv"/);

      const retQuery = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", query: "round-trip" }
      });
      assert.match(retQuery.result.content[0].text, /milestone-1/);

      // Whitespace-only verified_invariants must be rejected after normalization
      const cpInvalid = await rpc("tools/call", {
        name: "nooa_checkpoint",
        arguments: {
          conversation_id: "e2e-conv",
          goal: "Blank invariants",
          verified_invariants: ["   "],
          next_action: "Should fail"
        }
      });
      assert.equal(cpInvalid.result.isError, true);

      const cpLocal = await rpc("tools/call", {
        name: "nooa_checkpoint",
        arguments: {
          conversation_id: "e2e-conv",
          goal: "Local checkpoint test",
          verified_invariants: ["Tests pass"],
          changed_files: ["server.mjs"],
          artifact_dir: tmpConvDir,
          relay: false,
          next_action: "Verify relay"
        }
      });
      assert.equal(cpLocal.result.isError, false);
      assert.match(cpLocal.result.content[0].text, /LSM Archives Auto-Merged\*\*: 1/);
      assert.match(cpLocal.result.content[0].text, /Persisted Phase Archives \(LSM High-Recall Ledger\)/);
      assert.match(cpLocal.result.content[0].text, /Verified MCP server round-trip/);
      assert.match(cpLocal.result.content[0].text, /- "server\.mjs"/);
      assert.ok(fs.existsSync(path.join(tmpConvDir, "scratch", "nooa-context-checkpoint.md")));

      // Sandbox: artifact_dir outside Antigravity brain roots must be rejected
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-outside-mcp-"));
      try {
        const cpOutside = await rpc("tools/call", {
          name: "nooa_checkpoint",
          arguments: {
            conversation_id: "e2e-conv",
            goal: "Outside write attempt",
            verified_invariants: ["Blocked"],
            artifact_dir: outsideDir,
            relay: false,
            next_action: "None"
          }
        });
        assert.equal(cpOutside.result.isError, true);
        assert.match(cpOutside.result.content[0].text, /brain directory/i);
        assert.equal(fs.existsSync(path.join(outsideDir, "scratch", "nooa-context-checkpoint.md")), false);

        // Sandbox: transcript_path outside brain roots or non-transcript filename must be rejected
        const outsideFile = path.join(outsideDir, "transcript.jsonl");
        fs.writeFileSync(outsideFile, "{}\n", "utf8");
        const statusOutside = await rpc("tools/call", {
          name: "nooa_status",
          arguments: { conversation_id: "e2e-conv", transcript_path: outsideFile }
        });
        assert.equal(statusOutside.result.isError, true);
        assert.match(statusOutside.result.content[0].text, /brain directory/i);

        const nonTranscript = path.join(tmpConvDir, "notes.txt");
        fs.writeFileSync(nonTranscript, "secret", "utf8");
        const statusBadName = await rpc("tools/call", {
          name: "nooa_status",
          arguments: { conversation_id: "e2e-conv", transcript_path: nonTranscript }
        });
        assert.equal(statusBadName.result.isError, true);
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }

      // Retrieve saved checkpoint by exact checkpoint_id, enforce conversation scope & input validation
      const cpIdMatch = cpLocal.result.content[0].text.match(/Checkpoint Saved \(#(\d+)\)/);
      assert.ok(cpIdMatch);
      const savedCpId = Number(cpIdMatch[1]);

      const retCp = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", checkpoint_id: savedCpId }
      });
      assert.equal(retCp.result.isError, false);
      assert.match(retCp.result.content[0].text, /Checkpoint #\d+, historical record/);
      assert.match(retCp.result.content[0].text, /Local checkpoint test/);
      assert.match(retCp.result.content[0].text, /- "server\.mjs"/);

      const retCpWrongConv = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "other-conv", checkpoint_id: savedCpId }
      });
      assert.equal(retCpWrongConv.result.isError, false);
      assert.match(retCpWrongConv.result.content[0].text, /No matching checkpoint found/);
      assert.doesNotMatch(retCpWrongConv.result.content[0].text, /milestone-1/);

      const retCpCross = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "other-conv", checkpoint_id: savedCpId, all_sessions: true }
      });
      assert.equal(retCpCross.result.isError, false);
      assert.match(retCpCross.result.content[0].text, /Source Conversation\*\*: "e2e-conv"/);

      const retCpConflict = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", checkpoint_id: savedCpId, tag: "milestone-1" }
      });
      assert.equal(retCpConflict.result.isError, true);

      const retCpInvalid = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", checkpoint_id: 0 }
      });
      assert.equal(retCpInvalid.result.isError, true);

      const cpRelay = await rpc("tools/call", {
        name: "nooa_checkpoint",
        arguments: {
          conversation_id: "e2e-conv",
          goal: "Relay checkpoint test",
          verified_invariants: ["Mock LS active"],
          archive_tags: ["milestone-1"],
          relay: true,
          next_action: "Continue in new window"
        }
      });
      assert.equal(cpRelay.result.isError, false);
      assert.match(cpRelay.result.content[0].text, /relay-conv-99/);
      assert.equal(relayHeaders["x-antigravity-csrf-token"], "csrf-test-token");
      assert.equal(relayBody.projectId, "proj-test-1");

      const status = await rpc("tools/call", {
        name: "nooa_status",
        arguments: { conversation_id: "e2e-conv", transcript_path: tmpTranscript }
      });
      assert.match(status.result.content[0].text, /23,400/);
      assert.match(status.result.content[0].text, /Warm Cruise/);
      assert.match(status.result.content[0].text, /milestone-1/);
      assert.equal(/[\u4e00-\u9fff]/.test(status.result.content[0].text), false, "MCP nooa_status must be pure English");
    } finally {
      child.kill();
      mockLs.close();
    }
  });

  it("resolves relay scope without leaking outside-of-project or guessing ambiguous default sessions", async () => {
    assert.equal(normalizeProjectId("outside-of-project"), "");
    assert.equal(normalizeProjectId("  proj-123  "), "proj-123");
    assert.equal(
      extractConversationIdFromPath("/Users/test/.gemini/antigravity/brain/conv-abc-123"),
      "conv-abc-123"
    );
    assert.equal(extractConversationIdFromPath("/tmp/nooa-e2e-test-xyz"), "");

    let getConvCalls = [];
    let listConvsPayload = [];
    const mockLs = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/GetConversation") {
          getConvCalls.push(body.conversationId);
          if (body.conversationId === "conv-outside") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ id: "conv-outside", metadata: { projectId: "outside-of-project" } }));
            return;
          }
          if (body.conversationId === "conv-proj") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                id: "conv-proj",
                metadata: { projectId: "proj-source", environmentId: "env-source" },
                annotations: { title: "Auth Refactor (Relay)" },
                state: { summary: "# NOOA Context Zero-Inference Recovery Pack" }
              })
            );
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }
        if (req.method === "POST" && req.url === "/product.v1.ConversationService/ListConversations") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversations: listConvsPayload }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    const addr = `127.0.0.1:${mockLs.address().port}`;
    const prevEnvProj = process.env.ANTIGRAVITY_PROJECT_ID;
    process.env.ANTIGRAVITY_PROJECT_ID = "proj-stale-env";

    try {
      // 1. Source is outside-of-project -> omit projectId and do NOT fall back to stale env project
      const outside = await resolveRelayScope(addr, "csrf", "conv-outside");
      assert.equal(outside.known, true);
      assert.equal(outside.projectId, "");
      assert.equal(outside.environmentId, "");

      // 2. Source has real projectId + environmentId + annotations.title -> inherit all and ignore state.summary
      const real = await resolveRelayScope(addr, "csrf", "conv-proj");
      assert.equal(real.known, true);
      assert.equal(real.projectId, "proj-source");
      assert.equal(real.environmentId, "env-source");
      assert.equal(real.title, "Auth Refactor (Relay)");
      assert.equal(formatRelayTitle("Auth Refactor"), "Auth Refactor (1)");
      assert.equal(formatRelayTitle("Auth Refactor (1)"), "Auth Refactor (2)");
      assert.equal(formatRelayTitle(real.title), "Auth Refactor (2)");
      assert.equal(formatRelayTitle("Auth Refactor (Relay #2)"), "Auth Refactor (3)");

      // 3. Default cid -> skips GetConversation("default") and uses sole RUN_STATE_RUNNING conversation
      getConvCalls = [];
      listConvsPayload = [
        { id: "conv-idle", metadata: { projectId: "proj-other" }, state: { runState: "RUN_STATE_IDLE" } },
        {
          id: "conv-active",
          metadata: { projectId: "proj-running", environmentId: "env-r" },
          annotations: { title: "Active Session Title" },
          state: { runState: "RUN_STATE_RUNNING", summary: "Raw first prompt" }
        }
      ];
      const sole = await resolveRelayScope(addr, "csrf", "default");
      assert.deepEqual(getConvCalls, []);
      assert.equal(sole.known, true);
      assert.equal(sole.resolvedConversationId, "conv-active");
      assert.equal(sole.projectId, "proj-running");
      assert.equal(sole.environmentId, "env-r");
      assert.equal(sole.title, "Active Session Title");

      // 4. Default cid with multiple running conversations -> does not guess, falls back safely
      listConvsPayload = [
        { id: "conv-r1", metadata: { projectId: "proj-1" }, state: { runState: "RUN_STATE_RUNNING" } },
        { id: "conv-r2", metadata: { projectId: "proj-2" }, state: { runState: "RUN_STATE_RUNNING" } }
      ];
      const ambiguous = await resolveRelayScope(addr, "csrf", "default");
      assert.equal(ambiguous.known, false);
      assert.equal(ambiguous.projectId, "proj-stale-env");
      assert.equal(ambiguous.environmentId, "");
    } finally {
      if (prevEnvProj === undefined) delete process.env.ANTIGRAVITY_PROJECT_ID;
      else process.env.ANTIGRAVITY_PROJECT_ID = prevEnvProj;
      mockLs.close();
    }
  });
});
