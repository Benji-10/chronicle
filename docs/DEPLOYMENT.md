# Deployment Architecture (Target)

**Status: design target — nothing here is provisioned yet.**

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
  the Oracle VM requires no code changes.
- **Archive, indexing and AI loosely coupled.** Markdown files are the source
  of truth. SQLite metadata and Khoj's vector index are caches that can be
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

## Rollout plan (Phase 2, issue #2)

1. Provision the VM; firewall to 80/443; install Docker.
2. Run the Chronicle API behind Caddy/Nginx with TLS; add authentication.
3. Deploy the frontend to Netlify with `VITE_API_BASE_URL` set; add the
   Netlify origin to `CHRONICLE_CORS_ORIGINS`.
4. Stand up Khoj + PostgreSQL (+ Ollama) with resource benchmarking; wire the
   retrieval adapter and incremental indexing.
5. Enable scheduled encrypted backups; test a full restore.
