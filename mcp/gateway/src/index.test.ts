import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

import worker from "./index";
import { COUNTER_METRICS } from "./counter";

function signingKeyForTests(): string {
  return Array.from({ length: 40 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
}

function healthEnv(scorerVersion: string): Env {
  return {
    SCORER_VERSION: "2.9.1",
    EDITOR_SHARED_SECRET: signingKeyForTests(),
    REPORT_SHARED_SECRET: signingKeyForTests(),
    SCORER: {
      fetch: async () => Response.json({ ok: true, scorerVersion }),
    },
  } as unknown as Env;
}

test("lifetime counters require the report-only bearer token", async () => {
  const env = healthEnv("2.9.1");
  env.MCP_COUNTER = {
    getByName(name: string) {
      return {
        async fetch() {
          return Response.json({
            schema: 1,
            startedAt: name === "global" ? "2026-09-03T20:00:00.000Z" : null,
            updatedAt: name === "global" ? "2026-09-03T20:01:00.000Z" : null,
            counters: Object.fromEntries(COUNTER_METRICS.map((metric) => [
              metric,
              name === "global" && metric === "mcp_tool_calls"
                ? 3
                : name === "global" && metric === "messages_deslopped"
                  ? 2
                  : 0,
            ])),
          });
        },
      };
    },
  } as unknown as Env["MCP_COUNTER"];

  const denied = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/internal/counters"),
    env,
    {} as ExecutionContext,
  );
  assert.equal(denied.status, 401);

  const allowed = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/internal/counters", {
      headers: { authorization: `Bearer ${signingKeyForTests()}` },
    }),
    env,
    {} as ExecutionContext,
  );
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("cache-control"), "no-store");
  assert.deepEqual(await allowed.json(), {
    schema: 1,
    startedAt: "2026-09-03T20:00:00.000Z",
    updatedAt: "2026-09-03T20:01:00.000Z",
    counters: Object.fromEntries(COUNTER_METRICS.map((metric) => [
      metric,
      metric === "mcp_tool_calls" ? 3 : metric === "messages_deslopped" ? 2 : 0,
    ])),
  });
  assert.equal(denied.headers.get("www-authenticate"), 'Bearer realm="zero-slop-reports"');
});

test("health fails closed when the private scorer release drifts", async () => {
  const response = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/health"),
    healthEnv("2.8.4"),
    {} as ExecutionContext,
  );

  assert.equal(response.status, 503);
  assert.equal((await response.json() as { ok: boolean }).ok, false);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("health passes only for the exact scorer release", async () => {
  const response = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/health"),
    healthEnv("2.9.1"),
    {} as ExecutionContext,
  );

  assert.equal(response.status, 200);
  assert.equal((await response.json() as { ok: boolean }).ok, true);
});

test("health fails closed when connector signing is not configured", async () => {
  const env = healthEnv("2.9.1");
  env.EDITOR_SHARED_SECRET = "";
  const response = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/health"),
    env,
    {} as ExecutionContext,
  );

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    service: "zero-slop-mcp",
    version: "2.9.1",
    scorer: { ok: true, scorerVersion: "2.9.1" },
    editorConfigured: false,
  });
});

test("the MCP host publishes crawl rules for the protocol endpoint", async () => {
  const url = "https://mcp.zero-slop.ai/robots.txt";
  const env = healthEnv("2.9.1");
  const ctx = {} as ExecutionContext;
  const response = await worker.fetch(new Request(url), env, ctx);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/plain\b/);
  assert.equal(await response.text(), "User-agent: Googlebot\nDisallow: /mcp$\nDisallow: /mcp?\n");

  const head = await worker.fetch(new Request(url, { method: "HEAD" }), env, ctx);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("publishes a static server card for registry scanners", async () => {
  const response = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/.well-known/mcp/server-card.json"),
    healthEnv("2.9.1"),
    {} as ExecutionContext,
  );
  const card = await response.json() as {
    serverInfo: { name: string; version: string };
    authentication: { required: boolean };
    tools: Array<{ name: string; inputSchema: { properties: { text: { maxLength: number } } } }>;
  };
  assert.equal(response.status, 200);
  assert.deepEqual(card.serverInfo, { name: "zero-slop", version: "2.9.1" });
  assert.equal(card.authentication.required, false);
  assert.equal(card.tools[0]?.name, "deslop");
  assert.equal(card.tools[0]?.inputSchema.properties.text.maxLength, 20_000);
});

test("the server card names, describes and locates the server before a client connects", async () => {
  const card = await (await worker.fetch(
    new Request("https://mcp.zero-slop.ai/.well-known/mcp/server-card.json"), healthEnv("2.9.1"), {} as ExecutionContext,
  )).json() as Record<string, unknown> & { icons: Array<{ src: string; mimeType: string }>; description: string };
  const registry = JSON.parse(readFileSync(new URL("../../../server.json", import.meta.url), "utf8"));
  assert.equal(card.name, registry.name);
  assert.equal(card.title, "Zero Slop");
  assert.equal(card.version, "2.9.1");
  assert.match(card.description, /Cloudflare Workers AI[\s\S]*OpenRouter/, "the card keeps the provider disclosure");
  assert.equal(card.websiteUrl, registry.websiteUrl);
  assert.deepEqual(card.remotes, registry.remotes);
  assert.deepEqual(card.icons, [{ src: "https://zero-slop.ai/brand/zero-slop-app-icon-transparent-512.png", mimeType: "image/png", sizes: ["512x512"] }]);
});

test("MCP and REST answers state the configured per-client editing limits", async () => {
  const env = { ...healthEnv("2.9.1"), EDITOR_CLIENT_DAILY_CALLS: "4", EDITOR_CLIENT_MINUTE_CALLS: "3" } as unknown as Env;
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const policy = '"client-minute";q=3;w=60, "client-day";q=4;w=86400';
  const list = await worker.fetch(new Request("https://mcp.zero-slop.ai/mcp", {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  }), env, ctx);
  assert.equal(list.headers.get("ratelimit-policy"), policy);
  const rest = await worker.fetch(new Request("https://mcp.zero-slop.ai/v1/deslop"), env, ctx);
  assert.equal(rest.headers.get("ratelimit-policy"), policy);
  for (const path of ["/health", "/openapi.json", "/"]) {
    assert.equal((await worker.fetch(new Request(`https://mcp.zero-slop.ai${path}`), env, ctx)).headers.get("ratelimit-policy"), null, `${path} has no editing limit`);
  }
});

test("rejects oversized MCP bodies before parsing or rate limiting", async () => {
  const env = healthEnv("2.9.1") as Env & { PIPELINE_LIMITER?: unknown };
  let limiterCalled = false;
  env.PIPELINE_LIMITER = {
    async limit() {
      limiterCalled = true;
      return { success: true };
    },
  };
  const body = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "deslop", arguments: { text: "x".repeat(140_000) } },
    id: 1,
  });
  const response = await worker.fetch(
    new Request("https://mcp.zero-slop.ai/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    }),
    env,
    {} as ExecutionContext,
  );

  assert.equal(response.status, 413);
  assert.equal(limiterCalled, false);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("the request limit permits the full documented Unicode draft size", async () => {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "deslop", arguments: { text: "🧭".repeat(20_000) } },
    id: 1,
  });
  const { readRequestBody } = await import("./index");
  assert.equal(await readRequestBody(new Request("https://mcp.zero-slop.ai/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  })), body);
});
