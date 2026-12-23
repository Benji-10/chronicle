# Deployment Architecture (Target)

**Status: Phase 2 in progress.** The API side — authentication, TLS via Caddy,
encrypted backups and the keep-alive probe — is fully scripted in `deploy/`
together with the runbook below. Only the console steps (VM creation, DNS,
one Netlify variable) are manual. Khoj/Ollama (step 4 of the plan) wait
until the VM exists and can be benchmarked.

Interim: until the VM exists, a trimmed notes API runs on Netlify Functions
with Neon Postgres and serves the deployed site's own `/api/*` — same REST
contract, Markdown rows in Postgres instead of files. It is documented in the
README ("The hosted notes backend"); this document remains the target
topology for the full deployment.

This document describes the production topology that Phase 2 will build
([spec v1.1 §3.3](SPEC.md#33-deployment-topology)). Phase 1 develops entirely
on localhost; the API and storage boundaries introduced now are what make the
move possible without redesigning the frontend.

## Topology

```text
Phone / laptop — browser or installed PWA
        │  HTTPS
        ▼
Netlify — static frontend (React build)
        │  HTTPS — REST API only
        ▼
Oracle Cloud Always Free VM (Ampere A1: 2 OCPU, 12 GB RAM)
 ├── Reverse proxy (Caddy or Nginx, TLS via Let's Encrypt)   ← only 80/443 public
 ├── Chronicle API (FastAPI)
 │    ├── Markdown archive on disk (authoritative)
 │    └── SQLite (metadata and application state)
 ├── Khoj (Docker) + PostgreSQL + pgvector
 └── Ollama (optional, resource permitting)
```

## Principles

- **Frontend independent of host and backend.** The frontend is a standard
  static build deployed to Netlify from the existing Git workflow. It talks to
  the backend exclusively through the REST API; the backend origin is a build
  variable (`VITE_API_BASE_URL`), so pointing the same build at localhost or
  the Oracle VM requires no code changes. Until that variable is set, the
  deployment's in-app connection screen can point each device at any reachable
  backend at runtime (see README, "Using Chronicle before the cloud VM").
- **Archive, indexing and AI loosely coupled.** Markdown files are the source of
  truth. SQLite metadata and Khoj's vector index are caches that can be
  rebuilt from the archive. Khoj sits behind an adapter so it can be replaced.
- **Zero ongoing cost.** Netlify free tier + Oracle Always Free. No paid APIs,
  databases, inference services or subscriptions (spec §2).

## The Oracle VM as a constrained, best-effort host

Target allocation: **2 OCPU / 12 GB RAM (Ampere A1)** shared by everything on
the box.

- Benchmark the complete stack on the VM **before** committing to
  resource-intensive services. In particular, measure Khoj + PostgreSQL +
  Ollama together; if the LLM does not fit comfortably, run without it — the
  diary and plain-text search must remain fully usable (spec §3.1D).
- Oracle applies capacity limitations and reclaims **idle** Always Free
  instances. Do not assume guaranteed uptime:
  - keep a lightweight keep-alive/load so the instance is not idle,
  - treat the VM as replaceable — everything of value must be restorable from
    backups + the Git repo.

## Security posture

- Only the reverse proxy's ports (80/443) are public; SSH restricted to keys.
- FastAPI, PostgreSQL, Khoj and Ollama bind to localhost / private Docker
  networks — never published ports.
- TLS everywhere: Let's Encrypt on the proxy; the frontend reaches the API
  over HTTPS only.
- Authentication on the API (chosen in Phase 2; must not be a subscription
  service — spec §2.1). The frontend already sends credentials with every
  request.
- CORS is an explicit allow-list via `CHRONICLE_CORS_ORIGINS` (defaults to
  localhost only), so the Netlify origin must be added when the frontend is
  deployed.

## Data durability

- The VM holds the single authoritative archive → automated, **encrypted**
  (e.g. age/GPG) backups stored **off the VM** (user's machines or a
  free-tier object store), on a daily schedule.
- Full Markdown export available at any time.
- Restore path validated by restoring to a fresh instance.

## Netlify

`netlify.toml` at the repo root already defines the build:

- command: `cd frontend && npm ci && npm run build` (the `npm ci` is required
  because package.json lives in `frontend/`, so Netlify does not auto-install)
- publish: `frontend/dist`
- SPA fallback redirect to `index.html`

When the backend is deployed, set `VITE_API_BASE_URL` in the Netlify site's
environment variables to the backend's HTTPS origin and redeploy.

## Rollout plan (Phase 2, issue #2) — status

1. Provision the VM; firewall to 80/443. — **scripted** (`deploy/cloud-init.yaml`)
2. Run the Chronicle API behind Caddy with TLS; add authentication. —
   **scripted** (`deploy/setup.sh`; auth = scrypt password hash + signed
   session cookies in `backend/chronicle/auth.py`; the frontend sign-in gate
   lives in `frontend/src`)
3. Deploy the frontend to Netlify with `VITE_API_BASE_URL` set; add the
   Netlify origin to `CHRONICLE_CORS_ORIGINS`. — **one manual variable** (below)
4. Stand up Khoj + PostgreSQL (+ Ollama) with resource benchmarking; wire the
   retrieval adapter and incremental indexing. — **deferred** until the VM
   exists: benchmark first (see "The Oracle VM as a constrained, best-effort
   host" above and spec §3.1D); the diary and plain-text search remain fully
   usable without them.
5. Enable scheduled encrypted backups; test a full restore. — **scripted**
   (`deploy/backup.sh` + `chronicle-backup.timer`, daily 03:30, age-encrypted,
   restore path documented below)

## Phase 2 runbook

Three steps are manual (console/UI); everything else is automated.

### 1. Provision the VM — MANUAL (Oracle Cloud console)

1. Compute → Instances → **Create instance**:
   - Image: Canonical **Ubuntu 24.04 LTS**; Shape: **VM.Standard.A1.Flex**,
     2 OCPU, 12 GB (Ampere A1 — Always Free).
   - Boot volume: 50 GB. SSH key: your public key (password login stays off).
   - Advanced → **User data**: paste the contents of
     [`deploy/cloud-init.yaml`](../deploy/cloud-init.yaml).
2. Security list / NSG of the instance's subnet — MANUAL: allow ingress
   TCP **80** and **443** from 0.0.0.0/0. (The instance-side iptables rules
   are handled by cloud-init; Oracle's Ubuntu images otherwise block
   everything but SSH.)
3. DNS: point a hostname at the VM's public IP (e.g. `api.example.com A <ip>`).
   A free subdomain works; a bare IP does not — Let's Encrypt issues
   certificates for names, not addresses.

### 2. Configure secrets and the domain — one command

```sh
ssh ubuntu@<vm-ip>
sudo /usr/local/sbin/chronicle-setup.sh
```

It prompts for the API domain, the Netlify origin (CORS) and the archive
password; generates the scrypt hash and `CHRONICLE_SESSION_SECRET`
(`openssl rand -hex 32`); clones the repository (a read-only deploy key is
generated for you if it is private — add it under Settings → Deploy keys,
then re-run); starts `chronicle-api`; configures Caddy with automatic
Let's Encrypt TLS; and produces the first encrypted backup.

### 3. Point the frontend at the API — MANUAL (Netlify)

Site configuration → Environment variables:

```text
VITE_API_BASE_URL = https://api.example.com
```

then **Trigger deploy → Deploy site**. `VITE_` variables are baked at build
time — this is also why the same code runs against localhost with the
variable unset.

### 4. Verify

- `https://api.example.com/api/health` → `{"status":"ok",...}`
- Open the Netlify site: the sign-in gate appears; sign in with the archive
  password and the journal loads.
- Unauthenticated API access: every `/api` call except `/api/health` and
  `/api/auth/*` returns `401` (`curl -i https://api.example.com/api/notes`).
- A session lasts 30 days per device (`CHRONICLE_SESSION_DAYS`).

### Restoring a backup (validated on a fresh instance)

On any machine holding the age private key:

```sh
age -d -i chronicle-backup-key.txt -o chronicle.tar.gz < chronicle-YYYYmmdd-HHMM.tar.age
tar -xzf chronicle.tar.gz        # produces ./archive
```

Move `archive` to `/var/lib/chronicle/` on the fresh VM (re-running
`sudo chronicle-setup.sh` recreates everything else), then
`sudo chown -R chronicle:chronicle /var/lib/chronicle/archive`.
