// End-to-end check of the HTTP OAuth flow against the built server (npm run build first).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const PORT = 18931;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-passphrase-123";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let server;

before(async () => {
  server = spawn("node", ["dist/index.js"], {
    env: { ...process.env, TRANSPORT: "http", PORT: String(PORT), MCP_BEARER_TOKEN: SECRET, TOODLEDO_TOKENS: "" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
after(() => server.kill());

const verifier = crypto.randomBytes(32).toString("base64url");
const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
const authParams = { client_id: "toodledo-mcp", redirect_uri: REDIRECT, state: "s1", code_challenge: challenge, code_challenge_method: "S256" };

const authorize = (passphrase, extra = {}) =>
  fetch(`${BASE}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...authParams, passphrase, ...extra }),
  });

const exchange = (code, v = verifier) =>
  fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: "toodledo-mcp", code_verifier: v, redirect_uri: REDIRECT }),
  });

test("registration does not hand out the secret", async () => {
  const res = await fetch(`${BASE}/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [REDIRECT] }) });
  const body = await res.json();
  assert.equal(body.client_secret, undefined);
  assert.equal(body.token_endpoint_auth_method, "none");
});

test("GET authorize shows the passphrase form instead of approving", async () => {
  const res = await fetch(`${BASE}/oauth/authorize?${new URLSearchParams(authParams)}`, { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /name="passphrase"/);
});

test("authorize without PKCE is refused", async () => {
  const res = await authorize(SECRET, { code_challenge: "" });
  assert.equal(res.status, 400);
});

test("wrong passphrase is refused", async () => {
  const res = await authorize("nope");
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("location"), null);
});

test("right passphrase + PKCE yields a working token; code is single-use", async () => {
  const res = await authorize(SECRET);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location"));
  assert.equal(loc.searchParams.get("state"), "s1");
  const code = loc.searchParams.get("code");

  const tok = await exchange(code);
  assert.equal(tok.status, 200);
  const { access_token } = await tok.json();

  const mcp = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
  });
  assert.equal(mcp.status, 200);

  assert.equal((await exchange(code)).status, 400);
});

test("wrong PKCE verifier is refused", async () => {
  const code = new URL((await authorize(SECRET)).headers.get("location")).searchParams.get("code");
  assert.equal((await exchange(code, "wrong-verifier")).status, 400);
});

test("MCP endpoint without a token is refused", async () => {
  assert.equal((await fetch(`${BASE}/mcp`, { method: "POST" })).status, 401);
});
