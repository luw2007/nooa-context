import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { test } from "node:test";
import { fetchLocalLs, localLsUrl } from "../lib/local-ls.mjs";

const rpc = "GetConversation";
test("language server accepts only literal loopback authorities", () => {
  for (const [address, host] of [
    ["127.0.0.1:1234", "127.0.0.1"],
    ["127.255.0.2:65535", "127.255.0.2"],
    ["[::1]:1234", "[::1]"],
    ["localhost:1234", "127.0.0.1"],
    ["LOCALHOST:1234", "127.0.0.1"]
  ]) {
    assert.equal(localLsUrl(address, rpc), `http://${host}:${Number(address.split(":").at(-1))}/product.v1.ConversationService/${rpc}`);
  }
  for (const address of [
    undefined, {}, "", "evil.example:1234", "192.168.1.1:1234", "0.0.0.0:1234",
    "[::]:1234", "[::ffff:127.0.0.1]:1234", "127.1:1234", "2130706433:1234",
    "0x7f000001:1234", "127.000.0.1:1234", "127.256.0.1:1234", "localhost.:1234",
    "localhost:0", "localhost:65536", "localhost", "http://localhost:1234",
    "localhost:1234@evil.example", "localhost:1234/path", "localhost:1234?x",
    "localhost:1234#x", "localhost:1234\\evil", " localhost:1234", "localhost:1234\n"
  ]) assert.throws(() => localLsUrl(address, rpc), /loopback/i, String(address));
  assert.throws(() => localLsUrl("localhost:1234", "../evil"), /RPC method/);
  assert.throws(() => localLsUrl("localhost:1234", null), /RPC method/);
});

test("rejected addresses never call fetch or transmit credentials", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => { calls++; });
  await assert.rejects(fetchLocalLs("evil.example:80", rpc, {
    headers: { "x-antigravity-csrf-token": "test-secret" }
  }), /loopback/);
  assert.equal(calls, 0);
});

test("loopback HTTP works but redirects never forward CSRF headers", async (t) => {
  let forwarded = 0;
  const target = http.createServer((_req, res) => { forwarded++; res.end("unexpected"); });
  await new Promise(resolve => target.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => target.close(resolve)));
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
  await new Promise(resolve => source.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => source.close(resolve)));
  const address = `localhost:${source.address().port}`;
  const options = { method: "POST", headers: { "x-antigravity-csrf-token": "test-secret" }, body: "{}" };
  assert.deepEqual(await (await fetchLocalLs(address, rpc, options)).json(), { ok: true });
  await assert.rejects(fetchLocalLs(address, "CreateConversation", { ...options, redirect: "follow" }));
  assert.equal(forwarded, 0);
});

test("all backend language-server call sites use the guarded helper", () => {
  for (const file of ["server.mjs", "hooks/pre-invocation.mjs", "sidecars/telemetry/server.mjs", "lib/relay.mjs"]) {
    const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(src, /import.*fetchLocalLs/);
    assert.doesNotMatch(src, /\bfetch\s*\(/, file);
  }
});
