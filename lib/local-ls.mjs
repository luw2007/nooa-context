import http from "node:http";
import { isIP } from "node:net";

const ALLOWED_LS_METHODS = new Set([
  "ListConversations",
  "GetConversation",
  "CreateConversation",
  "UpdateConversation"
]);

/** Parse and validate only literal loopback host:port authorities; never resolve arbitrary DNS. */
export function parseLocalLsTarget(address, method) {
  const match = typeof address === "string"
    ? address.match(/^(localhost|127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\]):([1-9][0-9]{0,4})$/i)
    : null;
  if (!match) throw new Error("Language server address must be a loopback host:port");
  const rawHost = match[1].toLowerCase();
  const port = Number(match[2]);
  if (port < 1 || port > 65535 || (rawHost.startsWith("127.") && isIP(rawHost) !== 4)) {
    throw new Error("Invalid loopback language server address");
  }
  if (typeof method !== "string" || !ALLOWED_LS_METHODS.has(method)) {
    throw new Error("Invalid language server RPC method");
  }
  // Pin localhost to a literal IP, avoiding DNS/hosts-file overrides.
  const urlHost = rawHost === "localhost" ? "127.0.0.1" : rawHost;
  const connectHost = urlHost === "[::1]" ? "::1" : urlHost;
  const pathname = `/product.v1.ConversationService/${method}`;
  return {
    connectHost,
    urlHost,
    port,
    pathname,
    url: `http://${urlHost}:${port}${pathname}`
  };
}

export function localLsUrl(address, method) {
  return parseLocalLsTarget(address, method).url;
}

/**
 * Direct loopback HTTP request via node:http.
 * - Connects directly to validated literal loopback IP (agent: false); never obeys HTTP_PROXY / NODE_USE_ENV_PROXY.
 * - Never follows HTTP redirects (rejects 3xx before any Location could be contacted).
 * - Enforces a bounded timeout (default 5000ms).
 */
export async function fetchLocalLs(address, method, options = {}) {
  const target = parseLocalLsTarget(address, method);
  const signal = options.signal || AbortSignal.timeout(5000);
  const reqMethod = typeof options.method === "string" ? options.method.toUpperCase() : "GET";
  const headers = { ...(options.headers || {}) };
  const body = options.body == null ? null : Buffer.from(String(options.body), "utf8");
  if (body !== null && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(body.length);
  }

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.connectHost,
        port: target.port,
        path: target.pathname,
        method: reqMethod,
        headers,
        agent: false,
        signal
      },
      (res) => {
        const status = Number(res.statusCode) || 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error(`Language server redirect rejected (HTTP ${status})`));
          return;
        }
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const textStr = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: res.headers,
            async text() {
              return textStr;
            },
            async json() {
              return JSON.parse(textStr);
            }
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}
