import { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";

// Client credentials — set via env vars (Secret Manager in Cloud Run)
const CLIENT_ID = process.env.OAUTH_CLIENT_ID ?? "toodledo-mcp";
const CLIENT_SECRET = process.env.MCP_BEARER_TOKEN ?? "";

// In-memory stores — wiped on redeploy, claude.ai will re-auth automatically
const authCodes = new Map<
  string,
  { clientId: string; redirectUri: string; codeChallenge?: string; expiresAt: number }
>();
const accessTokens = new Set<string>();

// --- Metadata endpoints ---

export function handleResourceMetadata(req: IncomingMessage, res: ServerResponse) {
  const origin = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      resource: origin,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
    })
  );
}

export function handleAuthServerMetadata(req: IncomingMessage, res: ServerResponse) {
  const origin = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      code_challenge_methods_supported: ["S256"],
    })
  );
}

// --- Dynamic client registration (MCP spec requires it) ---

export function handleRegister(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk));
  req.on("end", () => {
    // Single-user server: every client gets the same public client_id and no
    // secret. Access is gated by the passphrase on /oauth/authorize plus PKCE.
    let redirectUris: unknown = [];
    try {
      redirectUris = (JSON.parse(body || "{}") as { redirect_uris?: unknown }).redirect_uris ?? [];
    } catch {
      // ignore malformed body; registration carries nothing we rely on
    }
    res.writeHead(201, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        client_id: CLIENT_ID,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        redirect_uris: redirectUris,
      })
    );
  });
}

// --- Authorization endpoint ---

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function passphraseMatches(given: string): boolean {
  if (!CLIENT_SECRET) return false; // fail closed when the secret is not configured
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(CLIENT_SECRET).digest();
  return crypto.timingSafeEqual(a, b);
}

function sendAuthorizeForm(res: ServerResponse, params: URLSearchParams, status: number, error?: string) {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method"]
    .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k) ?? "")}">`)
    .join("");
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect Toodledo MCP</title></head>
<body style="font-family:system-ui;max-width:24rem;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.3rem">Connect to Toodledo MCP</h1>
<p>Enter the server passphrase (the <code>MCP_BEARER_TOKEN</code> secret) to allow this connection.</p>
${error ? `<p style="color:#b00">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}
<input type="password" name="passphrase" autofocus required style="width:100%;padding:.5rem;box-sizing:border-box">
<button type="submit" style="margin-top:1rem;padding:.5rem 1rem">Allow</button>
</form></body></html>`);
}

function authorizeError(params: URLSearchParams): string | null {
  if (params.get("client_id") !== CLIENT_ID) return "Invalid client_id";
  const redirectUri = params.get("redirect_uri");
  if (!redirectUri) return "Missing redirect_uri";
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return "Invalid redirect_uri";
  }
  const isLocal = redirect.hostname === "localhost" || redirect.hostname === "127.0.0.1";
  if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && isLocal))
    return "redirect_uri must be https";
  if (!params.get("code_challenge") || params.get("code_challenge_method") !== "S256")
    return "PKCE (S256) is required";
  return null;
}

export function handleAuthorize(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method === "GET") {
    const error = authorizeError(url.searchParams);
    if (error) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(error);
      return;
    }
    sendAuthorizeForm(res, url.searchParams, 200);
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405);
    res.end("Method not allowed");
    return;
  }

  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk));
  req.on("end", () => {
    const params = new URLSearchParams(body);
    const error = authorizeError(params);
    if (error) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end(error);
      return;
    }
    if (!passphraseMatches(params.get("passphrase") ?? "")) {
      sendAuthorizeForm(res, params, 401, "Wrong passphrase.");
      return;
    }

    const redirectUri = params.get("redirect_uri")!;
    const code = crypto.randomUUID();
    authCodes.set(code, {
      clientId: CLIENT_ID,
      redirectUri,
      codeChallenge: params.get("code_challenge")!,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });

    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    const state = params.get("state");
    if (state) redirect.searchParams.set("state", state);

    res.writeHead(302, { Location: redirect.toString() });
    res.end();
  });
}

// --- Token endpoint ---

export function handleToken(req: IncomingMessage, res: ServerResponse) {
  let body = "";
  req.on("data", (chunk: Buffer) => (body += chunk));
  req.on("end", () => {
    const params = new URLSearchParams(body);
    const grantType = params.get("grant_type");
    const code = params.get("code");
    const clientId = params.get("client_id");
    const clientSecret = params.get("client_secret");
    const codeVerifier = params.get("code_verifier");

    // Public client (PKCE) by default; a client that sends a secret must send the right one.
    if (clientId !== CLIENT_ID || (clientSecret !== null && clientSecret !== CLIENT_SECRET)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_client" }));
      return;
    }

    if (grantType !== "authorization_code" || !code) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_request" }));
      return;
    }

    const stored = authCodes.get(code);
    if (!stored || stored.expiresAt < Date.now()) {
      authCodes.delete(code);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }

    // Codes are single-use, even when the exchange below fails.
    authCodes.delete(code);

    const redirectUri = params.get("redirect_uri");
    const pkceOk =
      !!stored.codeChallenge &&
      !!codeVerifier &&
      crypto.createHash("sha256").update(codeVerifier).digest("base64url") === stored.codeChallenge;
    if (!pkceOk || (redirectUri !== null && redirectUri !== stored.redirectUri)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }

    const token = crypto.randomUUID();
    accessTokens.add(token);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        access_token: token,
        token_type: "Bearer",
      })
    );
  });
}

// --- Token validation ---

export function validateBearerToken(req: IncomingMessage): boolean {
  const auth = req.headers.authorization;
  if (!auth?.startsWith("Bearer ")) return false;
  return accessTokens.has(auth.slice(7));
}

export function sendUnauthorized(req: IncomingMessage, res: ServerResponse): void {
  const origin = `${req.headers["x-forwarded-proto"] ?? "http"}://${req.headers.host}`;
  res.writeHead(401, {
    "Content-Type": "application/json",
    "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
  });
  res.end(JSON.stringify({ error: "Unauthorized" }));
}
