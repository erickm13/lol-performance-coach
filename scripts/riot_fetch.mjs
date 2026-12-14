#!/usr/bin/env node
// Narrow Riot GET transport bridge. Input and response envelopes use stdin/stdout;
// credentials are never accepted in argv/environment or written to disk.

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const ALLOWED = new Map([
  ["la1.api.riotgames.com", ["/lol/league/v4/entries/"]],
  ["americas.api.riotgames.com", ["/lol/match/v5/"]],
]);
const RESPONSE_HEADERS = [
  "content-type",
  "server",
  "via",
  "x-cache",
  "x-mitmproxy-blocked-reason",
  "x-squid-error",
  "proxy-status",
  "retry-after",
  "x-app-rate-limit",
  "x-app-rate-limit-count",
  "x-method-rate-limit",
  "x-method-rate-limit-count",
  "x-rate-limit-type",
];

function emit(value, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exitCode = exitCode;
}

function redactBody(body, token) {
  let safe = body;
  if (token) safe = safe.split(token).join("[redacted]");
  return safe.replace(/RGAPI-[A-Za-z0-9-]+/g, "[redacted]");
}

function readInput() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    process.stdin.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        reject(new Error("input-too-large"));
        process.stdin.destroy();
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid-input"));
      }
    });
    process.stdin.on("error", () => reject(new Error("input-error")));
  });
}

async function main() {
  let input;
  try {
    input = await readInput();
  } catch {
    emit({ ok: false, error: { kind: "input" } }, 2);
    return;
  }

  const token = typeof input?.token === "string" ? input.token : "";
  const rawUrl = typeof input?.url === "string" ? input.url : "";
  const timeoutMs = Number.isInteger(input?.timeoutMs)
    ? Math.min(30000, Math.max(1000, input.timeoutMs))
    : 30000;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    emit({ ok: false, error: { kind: "input" } }, 2);
    return;
  }

  const prefixes = ALLOWED.get(url.hostname);
  if (
    !token || url.protocol !== "https:" || !prefixes ||
    !prefixes.some((prefix) => url.pathname.startsWith(prefix)) ||
    url.username || url.password || url.hash
  ) {
    emit({ ok: false, error: { kind: "input" } }, 2);
    return;
  }

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { "X-Riot-Token": token },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      emit({ ok: false, error: { kind: "response-too-large" } }, 1);
      return;
    }
    const rawBody = new TextDecoder("utf-8").decode(bytes);
    const body = redactBody(rawBody, token);
    const headers = {};
    for (const name of RESPONSE_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    emit({ ok: true, status: response.status, headers, body });
  } catch (error) {
    const kind = error?.name === "TimeoutError" || error?.name === "AbortError"
      ? "timeout"
      : "network";
    emit({ ok: false, error: { kind } }, 1);
  }
}

main().catch(() => {
  emit({ ok: false, error: { kind: "internal" } }, 1);
});
