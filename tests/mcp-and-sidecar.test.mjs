import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { extractConversationIdFromPath, formatRelayTitle, normalizeProjectId, resolveRelayScope } from "../lib/relay.mjs";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-e2e-test-"));
const tmpDb = path.join(tmpDir, "e2e.db");
const tmpTranscript = path.join(tmpDir, "transcript.jsonl");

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
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

describe("manifests, MCP server, and telemetry sidecar", () => {
  it("validates manifests, right-pane-only sidecar.json, and AGENTS.md budget", () => {
    for (const rel of ["package.json", "plugin.json", "hooks.json", "mcp_config.json", "sidecars/telemetry/sidecar.json"]) {
      JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, rel), "utf8"));
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "package.json"), "utf8"));
    assert.equal(pkg.engines.node, ">=22.13.0");

    const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8"));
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

      const retQuery = await rpc("tools/call", {
        name: "nooa_retrieve",
        arguments: { conversation_id: "e2e-conv", query: "round-trip" }
      });
      assert.match(retQuery.result.content[0].text, /milestone-1/);

      const cpLocal = await rpc("tools/call", {
        name: "nooa_checkpoint",
        arguments: {
          conversation_id: "e2e-conv",
          goal: "Local checkpoint test",
          verified_invariants: ["Tests pass"],
          artifact_dir: tmpDir,
          relay: false,
          next_action: "Verify relay"
        }
      });
      assert.equal(cpLocal.result.isError, false);
      assert.match(cpLocal.result.content[0].text, /LSM Archives Auto-Merged\*\*: 1/);
      assert.match(cpLocal.result.content[0].text, /Persisted Phase Archives \(LSM High-Recall Ledger\)/);
      assert.match(cpLocal.result.content[0].text, /Verified MCP server round-trip/);
      assert.ok(fs.existsSync(path.join(tmpDir, "scratch", "nooa-context-checkpoint.md")));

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

  it("serves right-pane telemetry sidecar HTTP routes and rejects /full", async () => {
    const port = await getFreePort();
    const seededLogDir = path.join(
      tmpDir,
      ".gemini",
      "antigravity",
      "brain",
      "e2e-sidecar-conv",
      ".system_generated",
      "logs"
    );
    fs.mkdirSync(seededLogDir, { recursive: true });
    fs.copyFileSync(tmpTranscript, path.join(seededLogDir, "transcript.jsonl"));

    const sidecarEnv = { ...process.env };
    delete sidecarEnv.ANTIGRAVITY_SIDECAR_WEB_PORT;
    delete sidecarEnv.ANTIGRAVITY_LS_ADDRESS;
    delete sidecarEnv.ANTIGRAVITY_CSRF_TOKEN;
    delete sidecarEnv.ANTIGRAVITY_APP_DATA_DIR;

    const child = spawn("node", [path.join(PLUGIN_DIR, "sidecars/telemetry/server.mjs")], {
      env: {
        ...sidecarEnv,
        HOME: tmpDir,
        USERPROFILE: tmpDir,
        AGY_HOME: path.join(tmpDir, ".gemini"),
        PORT: String(port),
        NOOA_CTX_DB_PATH: tmpDb
      },
      stdio: ["ignore", "pipe", "pipe"]
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Sidecar startup timeout")), 4000);
        child.stdout.on("data", (chunk) => {
          if (chunk.toString("utf8").includes("listening")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      const rootRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(rootRes.status, 200);
      const html = await rootRes.text();
      assert.match(html, /构成/);
      assert.match(html, /id="tab-delta-btn"/);
      assert.match(html, /id="tab-top-btn"/);
      assert.match(html, /NOOA/);
      const uiAssetPaths = [
        "/ui/base.css",
        "/ui/components.css",
        "/ui/core.js",
        "/ui/conv-picker.js",
        "/ui/settings-modal.js",
        "/ui/hero.js",
        "/ui/chart.js",
        "/ui/modal-and-list.js",
        "/ui/request-panel.js",
        "/ui/global-and-app.js"
      ];
      const uiChunks = [html];
      for (const p of uiAssetPaths) {
        const assetRes = await fetch(`http://127.0.0.1:${port}${p}`);
        assert.equal(assetRes.status, 200, `expected 200 for ${p}`);
        if (p.endsWith(".css")) {
          assert.match(assetRes.headers.get("content-type") || "", /text\/css/);
        } else {
          assert.match(assetRes.headers.get("content-type") || "", /javascript/);
        }
        uiChunks.push(await assetRes.text());
      }
      const uiBundle = uiChunks.join("\n");

      assert.match(html, /全局视图/);
      assert.match(html, /ttl-pill/);
      assert.match(html, /id="raw-modal-backdrop"/);
      assert.match(html, /id="modal-load-more-btn"/);
      assert.match(html, /id="modal-copy-btn"/);
      assert.match(html, /id="tab-diagnose-btn"/);
      assert.match(html, /id="gtab-compare-btn"/);
      assert.match(html, /id="theme-toggle-btn"/);
      assert.match(html, /id="conv-picker-btn"/);
      assert.match(html, /id="conv-dropdown"/);
      assert.match(html, /\/preload\.js/);
      assert.match(uiBundle, /dot-matrix/);
      assert.match(uiBundle, /data-theme="light"/);
      assert.match(uiBundle, /detectAppTheme/);
      assert.match(uiBundle, /prefers-color-scheme: light/);
      assert.match(uiBundle, /--nc-muted/);
      assert.match(uiBundle, /--nc-tab-fg/);
      assert.equal(/var\(--(?:muted|border)\)/.test(uiBundle), false);
      assert.match(uiBundle, /step-search-input/);
      assert.match(uiBundle, /MODAL_CHUNK_LIMIT = 2048/);
      assert.match(uiBundle, /X-Sidecar-Token/);
      assert.match(uiBundle, /SESSION_POLL_INTERVAL_MS = 15000/);
      assert.match(uiBundle, /sessionPollInFlight/);
      assert.match(uiBundle, /formatCheckpointModalText/);
      assert.match(uiBundle, /verified_invariants/);
      assert.equal(uiBundle.includes('preserveAspectRatio="none"'), false);

      const preloadRes = await fetch(`http://127.0.0.1:${port}/preload.js`);
      assert.equal(preloadRes.status, 200);

      const globalPageRes = await fetch(`http://127.0.0.1:${port}/global`);
      assert.equal(globalPageRes.status, 200);

      const logoRes = await fetch(`http://127.0.0.1:${port}/logo.svg`);
      assert.equal(logoRes.status, 200);
      assert.match(await logoRes.text(), /<svg/);

      const fullRes = await fetch(`http://127.0.0.1:${port}/full`);
      assert.equal(fullRes.status, 404);

      const convs = await (await fetch(`http://127.0.0.1:${port}/api/conversations`)).json();
      assert.ok(Array.isArray(convs.conversations));
      if (convs.conversations.length > 0) {
        assert.equal(typeof convs.conversations[0].isSubagent, "boolean");
      }

      const emptyExplicit = await (
        await fetch(`http://127.0.0.1:${port}/api/session?conversationId=brand-new-empty-session`)
      ).json();
      assert.equal(emptyExplicit.conversationId, "brand-new-empty-session");
      assert.equal(emptyExplicit.found, false);

      let activeCid = "";
      for (const c of convs.conversations.slice(0, 6)) {
        const probe = await (await fetch(`http://127.0.0.1:${port}/api/session?conversationId=${encodeURIComponent(c.conversationId)}`)).json();
        if (probe.found && probe.summary?.totalTurns > 0) {
          activeCid = c.conversationId;
          break;
        }
      }
      const cq = activeCid ? `conversationId=${encodeURIComponent(activeCid)}&` : "";

      const sess = await (await fetch(`http://127.0.0.1:${port}/api/session?${cq}`)).json();
      assert.equal(sess.found, true);
      assert.ok(sess.summary.regime && sess.summary.breakEven);

      const cfgGet = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
      assert.equal(cfgGet.minActiveTokens, 250000);
      assert.equal(cfgGet.envelopeTokens, 350000);
      assert.equal(cfgGet.preset, "balanced");

      const crossOriginPost = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ preset: "tight" })
      });
      assert.equal(crossOriginPost.status, 403);

      const plainTextPost = await fetch(`http://127.0.0.1:${port}/api/config`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ preset: "tight" })
      });
      assert.equal(plainTextPost.status, 415);

      const cfgPreset = await (
        await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset: "relaxed" })
        })
      ).json();
      assert.equal(cfgPreset.ok, true);
      assert.equal(cfgPreset.config.preset, "relaxed");
      assert.equal(cfgPreset.config.minActiveTokens, 300000);
      assert.equal(cfgPreset.config.envelopeTokens, 460000);
      assert.equal(cfgPreset.config.deltaVarTokens, 80000);

      const cfgPost = await (
        await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            minActiveTokens: 120000,
            envelopeTokens: 420000,
            deltaVarTokens: 40000,
            toolVelocityTokens: 9000
          })
        })
      ).json();
      assert.equal(cfgPost.ok, true);
      assert.equal(cfgPost.config.preset, "custom");
      assert.equal(cfgPost.config.minActiveTokens, 120000);
      assert.equal(cfgPost.config.envelopeTokens, 420000);
      assert.equal(cfgPost.config.deltaVarTokens, 40000);
      assert.equal(cfgPost.config.toolVelocityTokens, 9000);

      // Per-session override must not mutate global default and can be cleared back to global
      const sessCid = activeCid || "session-override-test";
      const cfgSess = await (
        await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: "session", conversationId: sessCid, preset: "tight" })
        })
      ).json();
      assert.equal(cfgSess.ok, true);
      assert.equal(cfgSess.config.scope, "session");
      assert.equal(cfgSess.config.hasSessionOverride, true);
      assert.equal(cfgSess.config.preset, "tight");
      assert.equal(cfgSess.config.minActiveTokens, 120000);
      assert.equal(cfgSess.config.deltaVarTokens, 30000);

      const cfgGlobalCheck = await (await fetch(`http://127.0.0.1:${port}/api/config`)).json();
      assert.equal(cfgGlobalCheck.scope, "global");
      assert.equal(cfgGlobalCheck.deltaVarTokens, 40000);

      const cfgExplicitGlobal = await (
        await fetch(`http://127.0.0.1:${port}/api/config?scope=global&conversationId=${encodeURIComponent(sessCid)}`)
      ).json();
      assert.equal(cfgExplicitGlobal.scope, "global");
      assert.equal(cfgExplicitGlobal.hasSessionOverride, false);
      assert.equal(cfgExplicitGlobal.deltaVarTokens, 40000);

      const cfgSessClear = await (
        await fetch(`http://127.0.0.1:${port}/api/config`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ scope: "session", conversationId: sessCid, clearSessionOverride: true })
        })
      ).json();
      assert.equal(cfgSessClear.ok, true);
      assert.equal(cfgSessClear.config.scope, "global");
      assert.equal(cfgSessClear.config.hasSessionOverride, false);
      assert.equal(cfgSessClear.config.deltaVarTokens, 40000);

      const packRes = await (await fetch(`http://127.0.0.1:${port}/api/recovery-pack?${cq}`)).json();
      assert.match(packRes.markdown, /NOOA Context Zero-Inference Recovery Pack/);

      const req = await (await fetch(`http://127.0.0.1:${port}/api/request?${cq}turn=1`)).json();
      assert.equal(req.found, true);
      assert.equal(req.segments.length, 5);
      assert.ok(req.window && Number(req.window.maxTokens) > 0);
      assert.ok(req.window.remainingTokens >= 0);
      for (const seg of req.segments) {
        assert.equal(typeof seg.windowSharePct, "number");
      }

      const globalRes = await (await fetch(`http://127.0.0.1:${port}/api/global`)).json();
      assert.ok(globalRes.execution && globalRes.roi);
      assert.equal(globalRes.range?.key, "7d");
      assert.equal(globalRes.range?.maxDays, 7);
      assert.ok(Array.isArray(globalRes.sessions));
      assert.ok(Array.isArray(globalRes.archives));
      assert.ok(Array.isArray(globalRes.checkpoints));

      const global24h = await (await fetch(`http://127.0.0.1:${port}/api/global?range=24h`)).json();
      assert.equal(global24h.range?.key, "24h");
      const globalToday = await (await fetch(`http://127.0.0.1:${port}/api/global?range=today`)).json();
      assert.equal(globalToday.range?.key, "today");
      const globalClamped = await (await fetch(`http://127.0.0.1:${port}/api/global?range=30d`)).json();
      assert.equal(globalClamped.range?.key, "7d");

      const itemsRes = await (
        await fetch(`http://127.0.0.1:${port}/api/items?${cq}turn=1&category=all&page=1&pageSize=5`)
      ).json();
      assert.equal(itemsRes.found, true);
      assert.ok(Array.isArray(itemsRes.items));

      const sysItemsEn = await (
        await fetch(`http://127.0.0.1:${port}/api/items?${cq}turn=1&category=system_prefix&lang=en`)
      ).json();
      assert.equal(sysItemsEn.found, true);
      assert.equal(/[\u4e00-\u9fff]/.test(sysItemsEn.items[0]?.preview || ""), false);

      const sysItemsZh = await (
        await fetch(`http://127.0.0.1:${port}/api/items?${cq}turn=1&category=system_prefix&lang=zh`)
      ).json();
      assert.equal(sysItemsZh.found, true);
      assert.match(sysItemsZh.items[0]?.preview || "", /静态前缀基座占用约/);

      const searchItems = await (
        await fetch(`http://127.0.0.1:${port}/api/items?${cq}turn=1&category=all&q=Accept`)
      ).json();
      assert.equal(searchItems.found, true);
      assert.equal(searchItems.q, "accept");

      if (itemsRes.items.length > 0) {
        const stepRes = await (
          await fetch(`http://127.0.0.1:${port}/api/step?${cq}stepIndex=${itemsRes.items[0].stepIndex}&offset=0&limit=256`)
        ).json();
        assert.equal(stepRes.found, true);
        assert.equal(typeof stepRes.content, "string");
        assert.ok(stepRes.content.length <= 256);
        if (stepRes.hasMore) {
          const stepRes2 = await (
            await fetch(
              `http://127.0.0.1:${port}/api/step?stepIndex=${itemsRes.items[0].stepIndex}&offset=${stepRes.nextOffset}&limit=256`
            )
          ).json();
          assert.equal(stepRes2.found, true);
          assert.equal(stepRes2.offset, stepRes.nextOffset);
          assert.ok(stepRes2.content.length > 0);
        }
      }
    } finally {
      child.kill();
    }
  });

  it("coalesces concurrent ListConversations calls, caches results, and applies failure cooldown", async () => {
    let lsCalls = 0;
    let lsStatus = 200;
    let lsDelayMs = 80;
    const mockLs = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/product.v1.ConversationService/ListConversations") {
        lsCalls += 1;
        setTimeout(() => {
          if (lsStatus !== 200) {
            res.writeHead(lsStatus);
            res.end();
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              conversations: [
                {
                  id: "ls-conv-1",
                  annotations: { title: "Mock LS Title" },
                  state: { summary: "# NOOA Context Zero-Inference Recovery Pack" },
                  metadata: { createTime: "2026-12-04T00:00:00Z" }
                }
              ]
            })
          );
        }, lsDelayMs);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => mockLs.listen(0, "127.0.0.1", resolve));
    const lsAddr = `127.0.0.1:${mockLs.address().port}`;

    const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), "nooa-ls-home-"));
    const convDir = path.join(isoHome, ".gemini", "antigravity", "brain", "ls-conv-1", ".system_generated", "logs");
    fs.mkdirSync(convDir, { recursive: true });
    fs.writeFileSync(
      path.join(convDir, "transcript.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Mock LS</USER_REQUEST>" }) +
        "\n" +
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 20000,
          cache_read_tokens: 0,
          tool_calls: [{ name: "exit_plan_mode", args: {} }]
        }) +
        "\n" +
        JSON.stringify({
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          content: "Plan mode is off: this turn runs on the execution model."
        }) +
        "\n" +
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-hydrogen-high",
          input_tokens: 18000,
          cache_read_tokens: 0
        }) +
        "\n" +
        JSON.stringify({
          step_index: 4,
          type: "SYSTEM_MESSAGE",
          source: "SYSTEM",
          content: "[plan review] Plan mode is on: this turn runs on the planning model."
        }) +
        "\n" +
        JSON.stringify({
          step_index: 5,
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 12000,
          cache_read_tokens: 20000
        }) +
        "\n",
      "utf8"
    );
    async function startSidecar() {
      const port = await getFreePort();
      const childEnv = { ...process.env };
      delete childEnv.ANTIGRAVITY_SIDECAR_WEB_PORT;
      delete childEnv.ANTIGRAVITY_APP_DATA_DIR;
      const child = spawn("node", [path.join(PLUGIN_DIR, "sidecars/telemetry/server.mjs")], {
        env: {
          ...childEnv,
          HOME: isoHome,
          USERPROFILE: isoHome,
          AGY_HOME: path.join(isoHome, ".gemini"),
          PORT: String(port),
          NOOA_CTX_DB_PATH: tmpDb,
          ANTIGRAVITY_LS_ADDRESS: lsAddr,
          ANTIGRAVITY_CSRF_TOKEN: "csrf-sidecar-test"
        },
        stdio: ["ignore", "pipe", "pipe"]
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Sidecar startup timeout")), 4000);
        child.stdout.on("data", (chunk) => {
          if (chunk.toString("utf8").includes("listening")) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
      return { port, child };
    }

    const first = await startSidecar();
    try {
      // 1. Concurrent requests coalesce into a single ListConversations call, and subsequent hit uses TTL cache
      const [r1, r2] = await Promise.all([
        fetch(`http://127.0.0.1:${first.port}/api/conversations`).then((r) => r.json()),
        fetch(`http://127.0.0.1:${first.port}/api/conversations`).then((r) => r.json())
      ]);
      assert.equal(lsCalls, 1);
      assert.ok(r1.conversations.some((c) => c.conversationId === "ls-conv-1" && c.title === "Mock LS Title"));
      assert.ok(r2.conversations.some((c) => c.conversationId === "ls-conv-1" && c.title === "Mock LS Title"));

      const r3 = await fetch(`http://127.0.0.1:${first.port}/api/conversations`).then((r) => r.json());
      assert.equal(lsCalls, 1);
      const lsItem = r3.conversations.find((c) => c.conversationId === "ls-conv-1");
      assert.ok(lsItem);
      assert.equal(lsItem.alert, null);

      // Verify /api/session reports orchestrator tracks & no false handoff break alert
      const sessLs = await fetch(`http://127.0.0.1:${first.port}/api/session?conversationId=ls-conv-1`).then((r) => r.json());
      assert.equal(sessLs.summary.sessionMode, "orchestrator");
      assert.equal(sessLs.alert, null);
      assert.equal(sessLs.turns[2].isCacheBreak, false);

      // R2-7 & R2-10: verify low-hit alert distinguishes 91.7% hit/55% retention (no alert) vs 55%/55% (alert), and /api/step forwards rowSeq
      const r2ConvDir = path.join(isoHome, ".gemini", "antigravity", "brain", "r2-alert-high-hit", ".system_generated", "logs");
      fs.mkdirSync(r2ConvDir, { recursive: true });
      const nowIso = new Date().toISOString();
      fs.writeFileSync(
        path.join(r2ConvDir, "transcript.jsonl"),
        [
          { step_index: 0, type: "USER_INPUT", content: "start", created_at: nowIso },
          { step_index: 1, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 10000, cache_read_tokens: 0, created_at: nowIso },
          { step_index: 16, type: "GENERIC", content: "OLD_16", created_at: nowIso },
          { step_index: 2, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 1000, cache_read_tokens: 9000, created_at: nowIso },
          { step_index: 16, type: "GENERIC", content: "NEW_16", created_at: nowIso },
          { step_index: 3, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 500, cache_read_tokens: 5500, created_at: nowIso }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );
      const sessHighHit = await fetch(`http://127.0.0.1:${first.port}/api/session?conversationId=r2-alert-high-hit`).then((r) => r.json());
      assert.equal(sessHighHit.alert, null);

      const stepOld = await fetch(`http://127.0.0.1:${first.port}/api/step?conversationId=r2-alert-high-hit&stepIndex=16&rowSeq=2`).then((r) => r.json());
      assert.equal(stepOld.content, "OLD_16");

      const r2LowDir = path.join(isoHome, ".gemini", "antigravity", "brain", "r2-alert-low-hit", ".system_generated", "logs");
      fs.mkdirSync(r2LowDir, { recursive: true });
      fs.writeFileSync(
        path.join(r2LowDir, "transcript.jsonl"),
        [
          { step_index: 0, type: "USER_INPUT", content: "start", created_at: nowIso },
          { step_index: 1, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 10000, cache_read_tokens: 0, created_at: nowIso },
          { step_index: 2, type: "PLANNER_RESPONSE", model: "m1", input_tokens: 4500, cache_read_tokens: 5500, created_at: nowIso }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );
      const sessLowHit = await fetch(`http://127.0.0.1:${first.port}/api/session?conversationId=r2-alert-low-hit`).then((r) => r.json());
      assert.ok(sessLowHit.alert?.reasons?.some((r) => r.includes("缓存命中率低")));

      // R3-5: Expired Planner track does NOT suppress low-hit alert on fresh Executor turn
      const oldIso = new Date(Date.now() - 400000).toISOString();
      const r3TrackAlertDir = path.join(isoHome, ".gemini", "antigravity", "brain", "r3-alert-exec-low-hit", ".system_generated", "logs");
      fs.mkdirSync(r3TrackAlertDir, { recursive: true });
      fs.writeFileSync(
        path.join(r3TrackAlertDir, "transcript.jsonl"),
        [
          { step_index: 0, type: "USER_INPUT", content: "plan", created_at: oldIso },
          { step_index: 1, type: "PLANNER_RESPONSE", model: "m-plan", input_tokens: 50000, cache_read_tokens: 0, tool_calls: [{ name: "exit_plan_mode", args: {} }], created_at: oldIso },
          { step_index: 2, type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "Plan mode is off: this turn runs on the execution model.", created_at: nowIso },
          { step_index: 3, type: "PLANNER_RESPONSE", model: "m-exec", input_tokens: 10000, cache_read_tokens: 0, created_at: nowIso },
          { step_index: 4, type: "PLANNER_RESPONSE", model: "m-exec", input_tokens: 4500, cache_read_tokens: 5500, created_at: nowIso }
        ]
          .map((r) => JSON.stringify(r))
          .join("\n") + "\n",
        "utf8"
      );
      const sessR3ExecAlert = await fetch(`http://127.0.0.1:${first.port}/api/session?conversationId=r3-alert-exec-low-hit`).then((r) => r.json());
      assert.ok(sessR3ExecAlert.alert?.reasons?.some((r) => r.includes("缓存命中率低")));
    } finally {
      first.child.kill();
    }

    // 2. Failing LS triggers cooldown so consecutive requests do not hammer LS
    lsCalls = 0;
    lsStatus = 500;
    lsDelayMs = 10;
    const second = await startSidecar();
    try {
      const f1 = await fetch(`http://127.0.0.1:${second.port}/api/conversations`).then((r) => r.json());
      const f2 = await fetch(`http://127.0.0.1:${second.port}/api/conversations`).then((r) => r.json());
      assert.equal(lsCalls, 1);
      assert.ok(Array.isArray(f1.conversations));
      assert.ok(Array.isArray(f2.conversations));
    } finally {
      second.child.kill();
      mockLs.close();
      fs.rmSync(isoHome, { recursive: true, force: true });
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
