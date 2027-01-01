# Cloud Deployment

This guide covers deploying the Toodledo MCP server to Google Cloud Run with HTTP transport, enabling remote MCP clients like claude.ai to connect.

## How Cloud Mode Differs

| Aspect | Local (STDIO) | Cloud (HTTP) |
|--------|---------------|--------------|
| Transport | stdin/stdout | HTTP on port 8080 |
| Token storage | `~/.toodledo-mcp/tokens.json` | Google Secret Manager |
| Client auth | None (local process) | OAuth2 server with bearer tokens |
| Token refresh | Writes to local file | Writes back to Secret Manager |
| Session lifecycle | Single persistent connection | Per-request sessions (ephemeral) |

## Prerequisites

- A **Google Cloud project** with billing enabled
- The **`gcloud` CLI** installed and authenticated
- A **GitHub repository** for the code
- A **working local setup** — you should have already run `npm run setup` and have tokens at `~/.toodledo-mcp/tokens.json`

## Infrastructure Setup

Two scripts automate the GCP infrastructure setup. Run them in order.

### Step 1: GitHub Actions Deploy Setup

```bash
bash scripts/setup-github-deploy.sh <github-org/repo>
```

This script:
- Enables required GCP APIs (Cloud Run, Artifact Registry, Secret Manager, IAM)
- Creates an Artifact Registry Docker repository
- Creates a `github-deploy` service account with roles:
  - `roles/run.admin` — deploy to Cloud Run
  - `roles/artifactregistry.writer` — push container images
  - `roles/iam.serviceAccountUser` — act as the runtime service account
  - `roles/secretmanager.secretAccessor` — read secrets during deploy
- Creates a Workload Identity Federation pool and provider for GitHub OIDC
- Binds the GitHub repo to the service account for passwordless auth

The script outputs two values you need to save as GitHub repository secrets:

| GitHub Secret | Description |
|---------------|-------------|
| `WIF_PROVIDER` | Workload Identity Federation provider path |
| `WIF_SERVICE_ACCOUNT` | Deploy service account email |

Add these at **Settings > Secrets and variables > Actions** in your GitHub repo.

### Step 2: Secret Manager Setup

```bash
bash scripts/setup-secrets.sh
```

This script:
- Creates four secrets in Google Secret Manager:
  - `TOODLEDO_CLIENT_ID`
  - `TOODLEDO_CLIENT_SECRET`
  - `TOODLEDO_TOKENS` (uploaded from your local `~/.toodledo-mcp/tokens.json`)
  - `MCP_BEARER_TOKEN` (randomly generated 48-character token)
- Grants the Cloud Run runtime service account access to all secrets
- Grants `secretVersionAdder` on `TOODLEDO_TOKENS` so the server can write refreshed tokens back

**Save the generated MCP Bearer Token** — you'll need it to configure claude.ai.

## Deployment

Pushing to the `master` branch triggers the GitHub Actions workflow (`.github/workflows/deploy.yml`), which:

1. Authenticates to GCP via Workload Identity Federation
2. Builds the Docker image (multi-stage: Node 24 Alpine build + runtime)
3. Pushes to Artifact Registry tagged with the commit SHA
4. Deploys to Cloud Run with:
   - 256 MiB memory
   - 120 second timeout
   - Port 8080
   - All four secrets mounted as environment variables
   - Unauthenticated access allowed (the server handles auth itself via bearer tokens)

## OAuth2 Server

The cloud deployment includes an OAuth2 server that implements the MCP specification's authentication requirements. This allows MCP clients like claude.ai to authenticate automatically.

### Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/.well-known/oauth-protected-resource` | GET | OAuth resource metadata |
| `/.well-known/oauth-authorization-server` | GET | OAuth server metadata |
| `/oauth/register` | POST | Dynamic client registration |
| `/oauth/authorize` | GET, POST | Passphrase page (GET) and approval (POST) |
| `/oauth/token` | POST | Token exchange endpoint |

### Behavior

- **Passphrase approval** — `/oauth/authorize` shows a page asking for the `MCP_BEARER_TOKEN` value; only the right passphrase issues an auth code. If `MCP_BEARER_TOKEN` is unset, nothing is approved.
- **PKCE required** — every authorization must carry an S256 code challenge, and the token exchange must present the matching verifier.
- **Ephemeral sessions** — auth codes and access tokens are stored in memory. They are cleared on redeploy, and clients re-authenticate automatically.
- **Dynamic client registration** — MCP spec requires it. The server accepts any registration and returns the fixed public `client_id` with no secret (`token_endpoint_auth_method: none`). Clients configured with the secret as `client_secret` keep working.

## MCP Endpoints

| Path | Description |
|------|-------------|
| `/mcp` | MCP protocol endpoint |
| `/mcp/` | MCP protocol endpoint (trailing slash) |
| `/v1/mcp` | MCP protocol endpoint (versioned alias) |
| `/v1/mcp/` | MCP protocol endpoint (versioned alias, trailing slash) |
| `/health` | Health check — returns `{"status": "ok"}` |

All MCP endpoints require a valid bearer token in the `Authorization` header.

## Configuring claude.ai

Once deployed, add your Cloud Run URL as a remote MCP server in claude.ai:

1. Go to claude.ai Settings
2. Navigate to the MCP servers section
3. Add a new remote MCP server with your Cloud Run service URL (e.g. `https://toodledo-mcp-HASH-uc.a.run.app/v1/mcp`)

claude.ai runs the OAuth2 flow using the server's discovery endpoints. A browser page asks for the passphrase: paste the `MCP_BEARER_TOKEN` value (`gcloud secrets versions access latest --secret=MCP_BEARER_TOKEN --project=<project>`).

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `TRANSPORT` | Transport mode | `http` (set in Dockerfile) |
| `PORT` | HTTP server port | `8080` |
| `TOODLEDO_CLIENT_ID` | Toodledo OAuth2 client ID | — |
| `TOODLEDO_CLIENT_SECRET` | Toodledo OAuth2 client secret | — |
| `TOODLEDO_TOKENS` | Token JSON blob (enables Secret Manager mode) | — |
| `MCP_BEARER_TOKEN` | Bearer token for MCP endpoint auth | — |
| `OAUTH_CLIENT_ID` | OAuth2 server client ID | `toodledo-mcp` |
| `GOOGLE_CLOUD_PROJECT` | GCP project for Secret Manager API calls | — |
