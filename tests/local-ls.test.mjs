import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fetchLocalLs, localLsUrl } from "../lib/local-ls.mjs";

const execFileAsync = promisify(execFile);
const rpc = "GetConversation";

test("language server accepts only literal loopback authorities and allowlisted RPCs", () => {
  for (const [address, host] of [
    ["127.0.0.1:1234", "127.0.0.1"],
    ["127.255.0.2:65535", "127.255.0.2"],
    ["[::1]:1234", "[::1]"],
    ["localhost:1234", "127.0.0.1"],
    ["LOCALHOST:1234", "127.0.0.1"]
  ]) {
    assert.equal(localLsUrl(address, rpc), `http://${host}:${Number(address.split(":").at(-1))}/product.v1.ConversationService/${rpc}`);
  }
  for (const method of ["ListConversations", "GetConversation", "CreateConversation", "UpdateConversation"]) {
    assert.match(localLsUrl("127.0.0.1:1234", method), new RegExp(`/${method}$`));
  }
  for (const address of [
    undefined, {}, "", "evil.example:1234", "192.168.1.1:1234", "0.0.0.0:1234",
    "[::]:1234", "[::ffff:127.0.0.1]:1234", "127.1:1234", "2130706433:1234",
    "0x7f000001:1234", "127.000.0.1:1234", "127.256.0.1:1234", "localhost.:1234",
    "localhost:0", "localhost:080", "127.0.0.1:00080", "localhost:65536", "localhost",
    "http://localhost:1234", "localhost:1234@evil.example", "localhost:1234/path",
    "localhost:1234?x", "localhost:1234#x", "localhost:1234\\evil", " localhost:1234", "localhost:1234\n"
  ]) assert.throws(() => localLsUrl(address, rpc), /loopback/i, String(address));
  assert.throws(() => localLsUrl("localhost:1234", "../evil"), /RPC method/);
  assert.throws(() => localLsUrl("localhost:1234", "DeleteConversation"), /RPC method/);
  assert.throws(() => localLsUrl("localhost:1234", null), /RPC method/);
});

test("rejected addresses never call http.request or transmit credentials", async (t) => {
  let calls = 0;
  t.mock.method(http, "request", () => { calls++; });
  await assert.rejects(fetchLocalLs("evil.example:80", rpc, {
    headers: { "x-antigravity-csrf-token": "test-secret" }
  }), /loopback/);
  assert.equal(calls, 0);
});

test("loopback HTTP works over IPv4 and IPv6 while redirects never forward CSRF headers", async (t) => {
  let forwarded = 0;
  const target = http.createServer((_req, res) => { forwarded++; res.end("unexpected"); });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));
  const source = http.createServer((req, res) => {
    assert.equal(req.headers["x-antigravity-csrf-token"], "test-secret");
    if (req.url.endsWith("GetConversation")) {
      res.setHeader("Content-Type", "application/json");
      res.end('{"ok":true}');
    } else {
      res.writeHead(307, { Location: `http://127.0.0.1:${target.address().port}/leak` });
      res.end();
    }
  });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => source.close(resolve)));

  const address = `localhost:${source.address().port}`;
  const options = { method: "POST", headers: { "x-antigravity-csrf-token": "test-secret" }, body: "{}" };
  const okRes = await fetchLocalLs(address, rpc, options);
  assert.equal(okRes.ok, true);
  assert.deepEqual(await okRes.json(), { ok: true });
  await assert.rejects(fetchLocalLs(address, "CreateConversation", { ...options, redirect: "follow" }), /redirect rejected/i);
  assert.equal(forwarded, 0);

  // Verify IPv6 [::1] loopback connectHost unwrapping when IPv6 loopback is available
  const ipv6Server = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end('{"v6":true}');
  });
  let v6Listening = false;
  try {
    await new Promise((resolve, reject) => {
      ipv6Server.once("error", reject);
      ipv6Server.listen(0, "::1", () => { v6Listening = true; resolve(); });
    });
  } catch {}
  if (v6Listening) {
    t.after(() => new Promise((resolve) => ipv6Server.close(resolve)));
    const v6Res = await fetchLocalLs(`[::1]:${ipv6Server.address().port}`, rpc, options);
    assert.deepEqual(await v6Res.json(), { v6: true });
  }
});

test("loopback helper bypasses HTTP_PROXY even when NODE_USE_ENV_PROXY=1", async (t) => {
  let proxyHits = 0;
  const proxy = http.createServer((_req, res) => {
    proxyHits++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"from":"proxy"}');
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => proxy.close(resolve)));

  const target = http.createServer((req, res) => {
    assert.equal(req.headers["x-antigravity-csrf-token"], "proxy-test-secret");
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"from":"target"}');
  });
  await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => target.close(resolve)));

  const modUrl = new URL("../lib/local-ls.mjs", import.meta.url).href;
  const script = `
    import { fetchLocalLs } from ${JSON.stringify(modUrl)};
    const res = await fetchLocalLs(${JSON.stringify(`127.0.0.1:${target.address().port}`)}, "GetConversation", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-antigravity-csrf-token": "proxy-test-secret" },
      body: "{}"
    });
    process.stdout.write(await res.text());
  `;
  const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
    env: {
      ...process.env,
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`,
      http_proxy: `http://127.0.0.1:${proxy.address().port}`,
      NO_PROXY: "",
      no_proxy: ""
    },
    encoding: "utf8"
  });
  assert.deepEqual(JSON.parse(stdout), { from: "target" });
  assert.equal(proxyHits, 0);
});

test("all production backend files route outbound HTTP exclusively through fetchLocalLs", () => {
  const rootDir = path.resolve(import.meta.dirname, "..");
  const lsCallSites = new Set([
    "server.mjs",
    "hooks/pre-invocation.mjs",
    "sidecars/telemetry/server.mjs",
    "lib/relay.mjs"
  ]);
  const prodFiles = [
    "server.mjs",
    "sidecars/telemetry/server.mjs",
    ...fs.readdirSync(path.join(rootDir, "hooks")).filter((f) => f.endsWith(".mjs")).map((f) => `hooks/${f}`),
    ...fs.readdirSync(path.join(rootDir, "lib")).filter((f) => f.endsWith(".mjs") && f !== "local-ls.mjs").map((f) => `lib/${f}`)
  ];
  for (const rel of prodFiles) {
    const src = fs.readFileSync(path.join(rootDir, rel), "utf8");
    if (lsCallSites.has(rel)) {
      assert.match(src, /import.*fetchLocalLs/, rel);
    }
    assert.doesNotMatch(src, /\bfetch\s*\(/, rel);
    assert.doesNotMatch(src, /\bhttps?\.(?:request|get)\s*\(/, rel);
  }
});
