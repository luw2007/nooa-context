import { isIP } from "node:net";

/** Accept only literal loopback host:port authorities; never resolve arbitrary DNS. */
export function localLsUrl(address, method) {
  const match = typeof address === "string"
    ? address.match(/^(localhost|127\.[0-9]+\.[0-9]+\.[0-9]+|\[::1\]):([0-9]{1,5})$/i)
    : null;
  if (!match) throw new Error("Language server address must be a loopback host:port");
  const host = match[1].toLowerCase();
  const port = Number(match[2]);
  if (port < 1 || port > 65535 || (host.startsWith("127.") && isIP(host) !== 4)) {
    throw new Error("Invalid loopback language server address");
  }
  if (typeof method !== "string" || !/^[A-Za-z]+$/.test(method)) {
    throw new Error("Invalid language server RPC method");
  }
  // Pin localhost to a literal IP, avoiding DNS/hosts-file overrides.
  return `http://${host === "localhost" ? "127.0.0.1" : host}:${port}/product.v1.ConversationService/${method}`;
}

export async function fetchLocalLs(address, method, options = {}) {
  return fetch(localLsUrl(address, method), {
    ...options,
    redirect: "error",
    signal: options.signal || AbortSignal.timeout(5000)
  });
}
