# Hisaabo Deployment Guide

## Architecture Overview

```
                  Cloudflare Pages           Cloudflare Pages
                  +--------------+           +--------------+
   Users -------> | apps/web     |           | apps/store   |
                  | (React SPA)  |           | (Store SPA)  |
                  +------+-------+           +------+-------+
                         |                          |
                         |   HTTPS (tRPC / REST)    |
                         +----------+---------------+
                                    |
                                    v
                  +-------------------------------+
                  | api.hisaabo.in (nginx)        |
                  | - /api/*   -> tRPC            |
                  | - /store/* -> public catalog  |
                  | - /health  -> health check    |
                  +------+------------------------+
                         |
                         v
                  +-------------------------------+
                  | hisaabo-api (Docker / GHCR)   |
                  | packages/api + db + shared    |
                  | Runs migrations on startup    |
                  +------+------------------------+
                         |
                         v
                  +-------------------------------+
                  | PostgreSQL 16                  |
                  | (managed or self-hosted)       |
                  +-------------------------------+
```

## CI/CD Pipeline

### On every PR and push to `main`

**`ci.yml`** runs typecheck, lint, and build for the entire monorepo. On PRs it also builds both release images (`Dockerfile` and `Dockerfile.once`, no push) to catch Dockerfile issues early, and checks that the version and commit are baked into them.

### On push to `main` (path-filtered): previews only

Nothing from the app reaches production from `main` (the documentation site below is the one exception). Frontend changes deploy a **preview** to each Cloudflare Pages project's `preview` branch alias (for example `preview.hisaabo-web.pages.dev`):

| Workflow | Trigger paths | Preview |
|---|---|---|
| `deploy-web.yml` | `apps/web/**`, `packages/shared/**`, `packages/api/src/{index,router}.ts`, `packages/api/src/routers/**` | Web SPA, only when the `PREVIEW_API_URL` repository variable is set |
| `deploy-store.yml` | `apps/store/**` | Store SPA, only when `PREVIEW_API_URL` is set |
| `deploy-api-docs.yml` | `apps/api-docs/**`, the API router files | API reference site |
| `deploy-docs.yml` | `apps/docs/**` | Documentation site: deploys to production on `main` (it documents, it doesn't run against the API) |

Web and store previews are built against `PREVIEW_API_URL` (a staging API) rather than production, so unreleased frontend code never talks to the production API with real sessions. Without a staging API, set nothing and no preview is built. The staging API's `CORS_ORIGINS` must include the preview origins, and the Turnstile widget must allow the preview hostnames.

Container images are not published from `main` either: `release.yml` builds and pushes both of them for every release tag, whichever paths changed (see [Container images](#container-images-ghcr)).

### On a release tag (`v*`): production

The web app, the store and the API reference reach production only for a **release tag**, by one of two routes. A `v*` tag push runs **`release.yml`**, the normal route, described here. The other is a manual run of a deploy workflow (Deploy Web, Deploy Store, Deploy API Docs) with a tag, for a redeploy or rollback; it passes through the same `production` approval and the same API version check below, but does not build images or wait. `release.yml` runs these jobs in order:

1. `changes` checks that the tag matches every version manifest.
2. `prepare-release` creates the **one** GitHub release for the tag (a draft), or reuses one that already exists, draft or published. Every other job attaches to it by id; none creates another.
3. `docker` builds both images, pushes them, signs them with cosign and verifies the signatures.
4. `wait-for-api` polls `GET /api/version` on the production API until it reports the tag's version.
5. `deploy-web`, `deploy-store` and `deploy-api-docs` deploy the tagged commit (only the apps that changed since the previous tag). Each runs in the `production` GitHub environment, so its required reviewers approve it.
6. `release-notes` fills in the notes, including the result of each step above, and publishes the release.

The `@hisaabo/cli` and `@hisaabo/mcp` npm publishes (API clients, and npm cannot unpublish) also wait for step 4, so they never ship before the API they talk to. The desktop installers and the Android APK build alongside steps 3 to 5 and only attach files to the release from step 2.

**The workflow does not deploy the API.** It runs on its own server (Docker Compose behind nginx, `HISAABO_API_IMAGE` pinned to a tag), and the operator upgrades it by hand. That is why step 4 only waits: a new frontend must not go live before the API it was built against, and in 0.10.0 it did. The wait polls with backoff (10 s growing to 60 s) and logs the version production reports next to the one it expects. It fails after 350 minutes (GitHub stops a hosted job at 360); upgrade the API, then **Re-run failed jobs** on the workflow run. Nothing is rebuilt (the finished `docker` job is kept), and the deploys follow. Until then the GitHub release stays a **draft**. It is published only when `wait-for-api` ran and succeeded: production reports the version, nothing in the release needed the wait (an API-only release), or the operator deliberately ticked `skip_api_wait`. After a timed-out or failed wait, **and when an earlier job such as the image build failed** (the wait then never runs and shows as skipped, which is not a deliberate skip), the notes are updated but the release is not published, so the desktop installers and the Android APK never go public while production runs the old API or with no API image to match. The re-run publishes it.

**Every production deploy re-checks the API version.** The first thing `deploy-web.yml`, `deploy-store.yml` and `deploy-api-docs.yml` do with a release tag, after any `production` approval, is read `GET /api/version` once and compare it with the tag. They deploy only when production reports **exactly that version**. They refuse when production is **older** (the frontend would run ahead of its API) and when it is **newer** (an older tag would downgrade the frontend: an approval that sat for days and was granted after a newer release, or an API upgrade in between). They also refuse when the version cannot be read. This covers the release run and manual runs alike. The `allow_api_mismatch` input on those workflows, and `skip_api_wait` on a release run (which passes it on), override the check; it is logged as a warning. An intentional rollback needs it, because the API is still on the newer version when the frontends go back first.

#### Release runbook

1. **Tag.** `pnpm release <version>` bumps every manifest and commits; merge it to `main`; run `pnpm release:tag` on `main`. The script refuses if a GitHub release for the tag already exists, a hand-made pre-release included: delete it first (`gh release delete vX.Y.Z --yes`). It needs `gh` and `jq`, or `--skip-release-check`.
2. **Images publish.** The `Docker Images` job is green once `ghcr.io/<owner>/hisaabo-api:vX.Y.Z` and the all-in-one image are pushed, signed and their signatures verified. Only then does `wait-for-api` start; its log and step summary print the exact `HISAABO_API_IMAGE` lines to use, with and without the digest.
3. **Operator upgrades the API.** Back up first (see [UPGRADING.md](UPGRADING.md)), set `HISAABO_API_IMAGE=ghcr.io/<owner>/hisaabo-api:vX.Y.Z` in `.env.prod` (or the digest-pinned form), then `pull api` and `up -d api` as in [Upgrading a pinned install](#upgrading-a-pinned-install).
4. **The workflow detects the version.** Check by hand with `curl https://api.hisaabo.in/api/version`, which returns `{"version":"X.Y.Z"}`. When it matches, `wait-for-api` logs `MATCH` and finishes, and the web, store and API-reference deploys queue.
5. **A reviewer approves.** Open the workflow run, choose **Review deployments**, tick `production` and approve. The deploys run only now. Add required reviewers under Settings → Environments → production; without them nothing holds the deploys after the API check.
6. **Web and store deploy** to Cloudflare Pages production, and the release is published with its notes (only because the API check passed; see above).
7. **Purge `/store/*` on the CDN** in front of the store domain (Cloudflare → Caching → Purge Cache → by prefix `<store-host>/store/`; purge everything if your plan has no prefix purge). The catalog, meta, logo and image responses are cached for up to a minute and the new store build may change their shape.
8. **Check** the release notes table (every row green, `API in production` reports the version), and the version in the web sidebar footer.

Emergencies and recovery:

- **Run the release again on its tag** (to skip the wait, or to change its timeout). Run the Release workflow manually on the tag ref (Actions → Release → Run workflow, ref = the tag) with `skip_api_wait` ticked or `api_wait_timeout_minutes` set. A second run on a tag does not rebuild anything: `docker` finds both images already published, **verifies their existing cosign signatures** (this workflow, this tag, this commit) and carries on with those exact digests, so it reaches the wait and the deploys. The same applies to **Re-run all jobs**. With `skip_api_wait` the job logs a loud warning, the release notes say `Version NOT verified`, and the frontends run against whatever API is live, so use it only when that is known to be compatible.
- **`force` is a separate, deliberate act.** It is the only way to overwrite release images: tick `force` on a manual run to re-push both images when a publish was partial (only one image exists) or an existing image has no valid signature. It is never implied by a re-run or by `skip_api_wait`, and without it a partial publish fails with a message saying so.
- **Change the wait.** `api_wait_timeout_minutes` on a manual run, or the `API_WAIT_TIMEOUT_MINUTES` repository variable (which tag pushes use), sets how long `wait-for-api` polls (default and maximum 350 minutes).
- **Redeploy or roll back a frontend.** Run Deploy Web / Deploy Store / Deploy API Docs manually with a release tag such as `v0.9.1` (see [ROLLBACK.md](ROLLBACK.md#6-rolling-back-a-release)). These runs do not wait for the API, but they never skip the version check described above, and need the `production` approval.
- **Cloudflare settings:** the projects use direct uploads from these workflows. If a Pages project is also connected to the GitHub repository in the Cloudflare dashboard, disconnect it (or disable automatic production deployments), otherwise Cloudflare keeps deploying `main` itself. The production branch name defaults to `main`; set the `CF_PAGES_PRODUCTION_BRANCH` repository variable if a project uses another.

## Environment Variables

### Cloudflare Pages (Web App)

| Variable | Description | Example |
|---|---|---|
| `VITE_API_URL` | API server URL (build-time) | `https://api.hisaabo.in` |
| `VITE_ANDROID_APP_CERT_SHA256` | Comma-separated SHA-256 fingerprints of your Android signing certificate(s); written into `/.well-known/assetlinks.json` so mobile sign-in app links verify | `AB:CD:...` |
| `VITE_APPLE_TEAM_ID` | Apple developer team ID; written into `/.well-known/apple-app-site-association` | `ABCDE12345` |
| `VITE_WEBMCP_ORIGIN_TRIAL_TOKEN` | Optional. Chrome/Edge origin-trial token for **your** web origin; it injects `<meta http-equiv="origin-trial">` into `index.html` so the browser exposes the WebMCP API (browser AI agents). It only makes the API available: the feature stays off until each user enables it in Settings. Unset = no tag; not needed when testing behind `chrome://flags/#enable-webmcp-testing`. See [Browser AI agents](https://docs.hisaabo.in/ai/webmcp/) | `Az4f...` |
| `VITE_TURNSTILE_SITE_KEY` | Turnstile site key used by the sign-in page. The published Docker images contain only the API; you build the web app yourself. Leave it unset in a self-hosted web build that does not use Turnstile: the sign-in form then skips the challenge, and the API must not have `TURNSTILE_SECRET_KEY` set (it would answer "Turnstile verification required") | `0x4AAA...` |

### Cloudflare Pages (Store)

| Variable | Description | Example |
|---|---|---|
| `VITE_API_URL` | API server URL (build-time) | `https://api.hisaabo.in` |

### Backend (Docker / GHCR)

| Variable | Required | Description | Example |
|---|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string | `postgresql://user:pass@host:5432/hisaabo` |
| `PORT` | No | API port (default 3000) | `3000` |
| `NODE_ENV` | Yes | Environment | `production` |
| `CORS_ORIGINS` | Yes | Comma-separated allowed origins, which get credentialed access to the whole API, so list only your own app origins. The public read-only store endpoints (`catalog.json`, `meta.json`, `logo`, `og.png` and item images under `/store/<slug>/`) are served with `Access-Control-Allow-Origin: *` and no credentials, so a website that reads a catalog or shows its images needs no `CORS_ORIGINS` entry | `https://app.hisaabo.in,https://store.hisaabo.in` |
| `APP_URL` | Yes | Frontend URL (for magic links and the native sign-in page) | `https://app.hisaabo.in` |
| `API_PUBLIC_URL` | Recommended (production) | Public base URL of the API, used for absolute links (UPI pay links in PDFs) and store share metadata. Optional: if unset the API starts with a warning and falls back (see [Upgrading from v0.9.x](#upgrading-from-v09x)). In production a set value that is not a valid `http(s)` URL fails startup (outside production it is ignored with a warning) | `https://api.hisaabo.in` |
| `LEGACY_V09_CLIENT_COMPAT` | No | Default on; set to `false` to disable every v0.9.x client compatibility path at once: the Turnstile exemption for installed v0.9.x mobile/desktop apps on `sendMagicLink`, the bearer-token sign-in signature, and the `source=` app handoff. Deprecated, removed in 0.11.0 | `false` |
| `EXPOSE_VERSION` | No | Default on. `false` removes the public `GET /api/version` endpoint (it then answers 404 like any unknown path), for operators who do not want the exact version readable by anyone. Leave it on for a deployment whose release workflow gates frontend deploys on it (see the [Release runbook](#release-runbook)): with it off that gate can only time out, or be bypassed. `/health` never reports a version either way | `false` |
| `ALLOW_OPEN_SIGNUP` | No | Self-hosted only. By default signup is invite-only after the first owner; `true` restores open signup | `false` |
| `WEBMCP_DISABLED` | No | Operator kill switch for browser AI agents (WebMCP). `true` (or `1`, `yes`, `on`) makes the web app skip registering Hisaabo tools with the browser's AI agent for **everyone** on this server, regardless of each user's or organization's setting; the Settings page says it is turned off by the administrator. The API also refuses requests that carry the browser-agent marker header (`X-Hisaabo-Agent: webmcp`) with 403. It does not affect the MCP server or the CLI, which are separate, deliberately installed integrations, and the marker is attribution rather than a security boundary: sessions and roles still decide what any call may do. Read at request time (restart the API after changing it). Default: unset (agents allowed, each user still has to opt in) | `true` |
| `ENCRYPTION_KEY` | Yes (production and `MULTI_TENANT=true`) | AES-256-GCM key for field-level encryption: exactly **64 hex characters** (32 bytes); startup rejects anything else in multi-tenant mode. In single-tenant production a malformed key only logs a warning and saving/reading encrypted credentials (e-invoice, carrier API keys) fails until it is fixed. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | `a1b2c3...` |
| `ENCRYPTION_KEY_PREVIOUS` | No | Previous encryption key — set only during key rotation | |
| `DB_ENCRYPTION_KEY` | No | Legacy alias for `ENCRYPTION_KEY`: the encryption code reads it when `ENCRYPTION_KEY` is unset, but startup validation in production and multi-tenant mode still requires `ENCRYPTION_KEY` itself, so set that (to the same value) instead | |
| `RESEND_API_KEY` | Yes | Email service API key (magic links, invites) | `re_xxx` |
| `EMAIL_FROM` | No | From address for emails | `Hisaabo <noreply@hisaabo.in>` |
| `MULTI_TENANT` | No | Enable multi-tenancy | `true` |
| `CONTROL_DATABASE_URL` | No | Separate control DB (multi-tenant only). Also used for the cache invalidation `LISTEN` connection, so it must be a direct (non-PgBouncer-transaction-mode) URL; see [caching](architecture/caching.md) | `postgresql://...` |
| `TRUST_PROXY_HOPS` | No | Number of trusted reverse proxies in front of the API (default `1`; `0` = API exposed directly, forwarding headers ignored). Drives client-IP detection for rate limiting and audit logs | `1` |
| `TRUST_CLOUDFLARE` | No | `true` to honour `cf-connecting-ip`; only when the API is reachable exclusively via Cloudflare | `false` |
| `SESSION_SECRET` | No | Fallback root secret for signing export/import tokens and store OTP codes. The signing key is derived from the first of `ENCRYPTION_KEY`, `SESSION_SECRET`, `EXPORT_SECRET` that is set. Because production and multi-tenant mode require `ENCRYPTION_KEY`, leave this unset there; it only matters in development, where a fixed built-in secret is used when none is set. | |
| `EXPORT_SECRET` | No | Last-priority fallback for the same signing root as `SESSION_SECRET` (used only when neither `ENCRYPTION_KEY` nor `SESSION_SECRET` is set). Leave unset in production | |
| `TURNSTILE_SECRET_KEY` | Yes (production) | Cloudflare Turnstile secret. Required for every sign-in request and for the public store. The only exception is the deprecated v0.9.x native-app exemption below (`LEGACY_V09_CLIENT_COMPAT`); account creation always requires a token | `0x4AAA...` |
| `SMS_PROVIDER` | No | Store phone OTP provider: `console` (dev only) or `webhook`. Needed before a store can enable phone OTP | `webhook` |
| `SMS_WEBHOOK_URL` | With `SMS_PROVIDER=webhook` | Endpoint that receives `{ "to": "+91...", "message": "..." }` | `https://sms.example.com/send` |
| `SMS_WEBHOOK_SECRET` | With `SMS_PROVIDER=webhook` | HMAC-SHA256 key; each request carries `X-Hisaabo-Signature` (hex of the body HMAC) | |
| `STORE_PUBLIC_URL` | No | Public base URL of the storefront, used as the canonical URL in storefront share metadata (Open Graph). Unset: the API's own public base URL is used (the storefront is assumed to live on the API origin, as on a single-host self-host) | `https://store.hisaabo.in` |
| `STORE_ALLOWED_ORIGINS` | No | Extra exact origins (comma-separated, full origins) allowed to call the public store endpoints, in addition to `CORS_ORIGINS`. A request with a disallowed `Origin`/`Referer` is rejected and logged; requests that carry neither header are not rejected (Turnstile and rate limits still apply) | `https://shop.example.com` |
| `STORE_ALLOWED_SUBDOMAINS_OF` | No | Comma-separated parent domains whose subdomains are all allowed on the public store endpoints (for custom storefront domains under one zone) | `hisaabo.in` |
| `STORE_DIST_DIR` | No | Directory holding a built store SPA (`index.html`) colocated with the API, so `GET /store/<slug>` serves it with per-store meta injected. The published images do not ship the store, so by default a minimal SEO shell is served | `/app/store` |
| `OG_FONT_DIR` | No | Override the directory the storefront Open Graph image renderer loads fonts from (`NotoSans-Regular.ttf` and `NotoSans-Bold.ttf` are required; default: the fonts bundled with the API). Only needed for a custom image | `/app/packages/api/fonts` |
| `SHIPPING_WEBHOOK_SECRET` | To receive carrier webhooks | HMAC-SHA256 secret for `POST /webhooks/shipping/:businessId`. Without it the endpoint answers 503; each request must carry `x-webhook-signature` (hex HMAC of the raw body, or of `<timestamp>.<body>` when the carrier also sends `x-webhook-timestamp`) | |
| `SHIPPING_WEBHOOK_REQUIRE_TIMESTAMP` | No | `true` rejects carrier webhooks that lack a valid timestamp (optional by default) | `false` |
| `BACKUP_ENCRYPTION_KEY` | With offsite backup | Passphrase for backup encryption; offsite upload is refused without it | |
| `QUEUE_DATABASE_URL` | No | Database holding the job queue (`pgboss` schema). Defaults to `CONTROL_DATABASE_URL`, then `DATABASE_URL`; only set it to point at the same database through a different (e.g. direct) URL | `postgresql://...` |
| `QUEUE_POOLS` | No | Worker only. Comma-separated pools this worker runs: `default`, `heavy`, `system` (default: all) | `heavy` |
| `QUEUE_CONCURRENCY_DEFAULT` / `_HEAVY` / `_SYSTEM` | No | Worker only. Jobs worked at once per queue in that pool, per worker process (defaults 8 / 2 / 2) | `4` |
| `QUEUE_COMPLETED_RETENTION_HOURS` | No | How long completed jobs are kept (default 24) | `24` |
| `QUEUE_FAILED_RETENTION_DAYS` | No | How long failed (dead-lettered) jobs are kept for retry (default 14) | `14` |
| `QUEUE_SHUTDOWN_GRACE_SECONDS` | No | Worker only. Time in-flight jobs get to finish on SIGTERM before they are aborted (default 25) | `25` |
| `QUEUE_POLLING_INTERVAL_SECONDS` | No | Worker only. Idle poll interval in seconds (default 2, minimum 0.5) | `2` |
| `QUEUE_PING_SCHEDULE` | No | Worker only. `true` schedules the hourly `system.ping` diagnostic job | `false` |
| `QUEUE_DASHBOARD_ENABLED` | No | `true` serves the operator dashboard at `/ops` (off by default; every `/ops` path is a plain 404 otherwise). Requires `ENCRYPTION_KEY` | `false` |
| `OPS_IP_ALLOWLIST` | No (recommended with `/ops`) | Comma-separated CIDRs (IPv4/IPv6) allowed to reach `/ops`; others get a plain 404. Uses the same client-IP rules as rate limiting (`TRUST_PROXY_HOPS`) | `203.0.113.0/24` |
| `OPS_SESSION_IDLE_MINUTES` / `OPS_SESSION_MAX_HOURS` / `OPS_STEP_UP_MINUTES` | No | `/ops` session idle timeout, absolute lifetime, and how long a TOTP step-up covers destructive actions (defaults 15 / 8 / 5) | `15` |
| `QUEUE_HEARTBEAT_FILE` | No | Worker only. File the worker touches every 10 seconds to prove liveness (default `/tmp/worker-heartbeat`; the bundled compose healthcheck reads that path, so change it only together with the healthcheck) | `/tmp/worker-heartbeat` |
| `NOTIFICATIONS_WORKER` | No | The in-process notification dispatcher (outbox delivery plus the hourly collections sweep) that runs inside the **API** process. `true` = on, `false` = off (case-insensitive; any other value is ignored with a warning and the default applies). **Unset: on for single-tenant / self-hosted installs, off when `MULTI_TENANT=true`.** A multi-tenant operator who wants notifications dispatched sets `NOTIFICATIONS_WORKER=true`; until then nothing is dispatched and events queue in `notification_outbox`. Once it is enabled they are delivered, except events older than 72 hours, which are expired instead (so enable it before you need notifications, not after a long pause). With it on, a multi-tenant deployment scans **every** tenant database each `NOTIFICATIONS_FULL_SWEEP_SECONDS`, which opens one short-lived connection per tenant (not the shared tenant pools) and takes time and load when there are many tenants. Set `false` on replicas that should only serve requests (claiming from the outbox is safe across replicas) | `true` |
| `NOTIFICATIONS_FULL_SWEEP_SECONDS` | No | Multi-tenant only, and only where the dispatcher is on: how often every active tenant is scanned for pending notification events (default 60, minimum 5; smaller or invalid values fall back to 60). Raise it on large installs | `60` |
| `PUSH_PROVIDER` | No | Mobile push transport: `none` (default; the inbox and email copies still work) or `gorush`. `gorush` needs `GORUSH_URL` and your own app build with Apple/Firebase credentials; any other value logs a warning and disables push | `gorush` |
| `GORUSH_URL` | With `PUSH_PROVIDER=gorush` | Base URL of the Gorush sidecar. Gorush's push endpoint has no authentication, so use a private-network address (a compose service name) and never publish its port | `http://gorush:8088` |
| `APNS_TOPIC` | No | iOS bundle id passed to Gorush for APNs (default `in.hisaabo.app`). Set it to the bundle id of **your** app build | `in.hisaabo.app` |
| `PUSH_INSTANCE_ID` | No | Name this deployment uses in the shared push quota counters (default `default`) | `prod` |
| `PUSH_QUOTA_INSTANCE_DAY` / `PUSH_QUOTA_INSTANCE_MINUTE` | No | Hard ceiling on pushes this deployment may send per day / per minute. Defaults: unlimited when self-hosted, 2,000,000 / 2,000 when `MULTI_TENANT=true` | `2000000` |
| `PUSH_QUOTA_USER_HOUR` / `PUSH_QUOTA_USER_DAY` | No | Pushes per recipient per hour / day; overflow stays inbox-only (urgent security and compliance events are exempt). Defaults 60 / 200 | `60` |
| `STORAGE_DRIVER` | No | Where uploaded item images are stored: `local` (default) or `s3` (Cloudflare R2, AWS S3, MinIO). An unknown value falls back to `local` with a warning | `s3` |
| `STORAGE_LOCAL_DIR` | No | Directory for `STORAGE_DRIVER=local`. The images set it to `/storage/objects` and `docker-compose.prod.yml` pins it there (the `api_storage` volume), so a value in `.env.prod` has no effect with that compose file. Without it the default is `./.storage/objects` relative to the working directory | `/storage/objects` |
| `STORAGE_S3_ENDPOINT` / `STORAGE_S3_BUCKET` / `STORAGE_S3_ACCESS_KEY_ID` / `STORAGE_S3_SECRET_ACCESS_KEY` | With `STORAGE_DRIVER=s3` | S3-compatible endpoint, bucket and credentials. The driver is created the first time storage is used (for example an item image upload), and fails with a configuration error if any of the four is missing. `STORAGE_S3_REGION` is optional (default `auto`) | `https://<account>.r2.cloudflarestorage.com` |
| `TENANT_POOL_MAX` / `TENANT_POOL_PER_DB_MAX` | No | Multi-tenant only. Maximum number of cached tenant database pools (LRU, default 50) and connections per tenant pool (default 5). Together with `TENANT_POOL_DRAINING_MAX` they bound the tenant connections one process can hold: `(TENANT_POOL_MAX + TENANT_POOL_DRAINING_MAX) x TENANT_POOL_PER_DB_MAX`, which is 500 with the defaults, five times Postgres' default `max_connections`. Size them together; see [Tenant connection budget](#tenant-connection-budget-multi-tenant) | `10` / `2` |
| `TENANT_POOL_DRAINING_MAX` | No | Multi-tenant only. How many pools that were evicted from the cache may still hold open connections at once (default: `TENANT_POOL_MAX`; `0` closes every evicted pool at once). Past it the oldest is closed, which can fail a request still using it in a storm. See [Tenant connection budget](#tenant-connection-budget-multi-tenant) | `10` |
| `NIC_EWB_CLIENT_ID` / `NIC_EWB_CLIENT_SECRET` / `NIC_EWB_USERNAME` / `NIC_EWB_PASSWORD` | To generate e-way bills | Server-wide NIC E-Way Bill API credentials. All four are required: without them e-way bill generation, cancellation and the other mutations fail with "E-Way Bill API credentials are not configured". (E-invoice IRP credentials are different: they are entered per business in the app and stored encrypted.) | |
| `NIC_EWB_SANDBOX` | No | E-way bill calls go to the NIC sandbox unless this is exactly `false`. Set `false` in production | `false` |
| `IRP_PUBLIC_KEY_PEM` / `IRP_PUBLIC_KEY_PATH` | To use e-invoicing against the real IRP | The NIC e-invoice **production** public key: the PEM text itself (`IRP_PUBLIC_KEY_PEM`, newlines may be written as a literal `\n`) or the path of a PEM file (`IRP_PUBLIC_KEY_PATH`, preferred in Docker). `_PEM` wins if both are set. Used for businesses whose e-invoice settings have sandbox mode off. Without a valid key e-invoice generation, retry and cancel are refused with "E-invoicing is not configured: the NIC public key is missing or invalid". See [E-invoicing (IRP)](#e-invoicing-irp) | `/run/secrets/irp_public_key` |
| `IRP_SANDBOX_PUBLIC_KEY_PEM` / `IRP_SANDBOX_PUBLIC_KEY_PATH` | To use e-invoicing in sandbox mode | The same for the NIC e-invoice **sandbox**. NIC issues a different key for the sandbox; the sandbox and production keys are never substituted for each other | `/run/secrets/irp_sandbox_public_key` |
| `LOG_LEVEL` | No | Log level: a pino level such as `debug`, `info`, `warn`, `error` (default `info` in production, `debug` otherwise) | `info` |
| `MIGRATION_LOCK_TIMEOUT` | No | Migrations set a Postgres `lock_timeout` so DDL that cannot get its table lock gives up instead of queueing every other query behind it (a full outage of that table). A number with an optional `ms`, `s` or `min` suffix (a bare number is milliseconds); `0` disables the timeout. Default `5s`; an invalid value logs a warning and uses the default | `5s` |
| `MIGRATION_LOCK_RETRIES` | No | How many times a migration that hit that lock timeout is retried, with exponential backoff (1 s, 2 s, 4 s, ... capped at 30 s, plus jitter), after the first attempt. Default 5; an invalid value logs a warning and uses the default. Raise both on a busy database if an upgrade logs `lock timeout - retrying` and finally `could not acquire a lock` | `5` |
| `HISAABO_LOG_STDERR` | No | `1` sends log lines to stderr instead of stdout. The `admin api-key` command sets it itself so that stdout carries only the key block; set it when you capture the stdout of another operator command in a script. Not needed for the API or the worker | `1` |
| `DISABLE_RATE_LIMIT` | No | `1` bypasses the tRPC rate limiter for test harnesses that seed in tight bursts. Ignored when `NODE_ENV=production`; never set it on a real deployment | `1` |

When the online store is enabled for a business, its public catalog (including the business phone, email and address) can be read by any website a visitor's browser loads, so an intranet-only self-hosted install must not treat network position as protection for store data.

### Tenant connection budget (multi-tenant)

With `MULTI_TENANT=true` each API process keeps an LRU of tenant database pools (`TENANT_POOL_MAX`), and each pool may open up to `TENANT_POOL_PER_DB_MAX` connections. A connection that sits idle for 20 seconds is closed, so an idle pool holds **no** connections, but a burst across many tenants can reach the ceiling.

When a pool is evicted from the cache it is **not** closed (since 0.10.1): a request that already holds it finishes normally, and the pool's connections close by themselves after 20 idle seconds. Those evicted pools are "draining", and `TENANT_POOL_DRAINING_MAX` (default: the same as `TENANT_POOL_MAX`) caps how many may drain at once. When the cap is passed, the oldest draining pool is closed (waiting up to 30 seconds for the queries already running on it), so the number of tenant connections a process holds has a hard bound:

```
tenant connections per process  <=  (TENANT_POOL_MAX + TENANT_POOL_DRAINING_MAX) x TENANT_POOL_PER_DB_MAX
```

plus one for each background visit in progress (the recurring-invoice scheduler, the notification dispatcher and the like each visit one tenant at a time through their own single connection, closed afterwards; none of them uses the shared pools). Add everything that connects to the server and keep the total below Postgres' `max_connections`:

```
(TENANT_POOL_MAX + TENANT_POOL_DRAINING_MAX) x TENANT_POOL_PER_DB_MAX     tenant pools, per API process
+ about 15 per API process      control pool, LISTEN and watchdog, queue client
+ about 25 per worker           queue client and control pool (conservative: today the worker only runs
                                the system ping job and opens no tenant pools; this grows with 0.11.0 jobs)
+ about 5 per process           background tenant visits
+ about 10 in total             operators: psql, backups, the admin dashboard, migrations
+ 3                             superuser_reserved_connections
<= max_connections
```

The defaults (`50`, `50`, `5`) allow 500 tenant connections from one API process, so they only fit a server with `max_connections` of several hundred; a second API replica doubles the figure. **Never raise `TENANT_POOL_MAX` alone**: it raises the bound twice (once for live pools, once for draining ones) and `TENANT_POOL_PER_DB_MAX` multiplies both.

Starting points for about 230 tenants, one API process and one worker:

| `max_connections` | `TENANT_POOL_MAX` | `TENANT_POOL_DRAINING_MAX` | `TENANT_POOL_PER_DB_MAX` | Tenant connections (at most) | Spare |
|---|---|---|---|---|---|
| 100 (Postgres default) | 10 | 10 (default) | 2 | 40 | 2 |
| 300 | 50 | 50 (default) | 2 | 200 | 42 |

The spare column is `max_connections` minus the tenant bound minus the other consumers in the list above (15 + 25 + 5 + 10 + 3 = 58).

At 100 connections the budget is tight (a second API replica does not fit: raise `max_connections` first). Only the tenants active within the last few seconds need a pool, so 10 cached pools serve a quiet period well, but a busy period with more than about 20 distinct tenants inside 20 seconds exceeds the draining cap and starts closing draining pools. The API logs a `[tenant-pool] ... ended the oldest` warning (at most once a minute) when that happens; it is the signal to raise `max_connections` and then `TENANT_POOL_MAX`, not a reason to raise `TENANT_POOL_MAX` on its own.

**What the cap can cost.** Closing the oldest draining pool is the only place a request can still see `CONNECTION_ENDED`, and only in such a storm: a request that holds that pool keeps any query or transaction already running on it (up to 30 seconds), but a new query or transaction it starts afterwards fails. If you would rather spend connections than risk that, raise `max_connections` and `TENANT_POOL_DRAINING_MAX`; if connections matter more, lower `TENANT_POOL_DRAINING_MAX` (`0` closes every evicted pool as soon as its running queries finish, which is the pre-0.10.1 behaviour apart from letting those queries complete).

Keep `TENANT_POOL_PER_DB_MAX` at 2 or more: a request that opens a transaction holds one connection and may still run a query beside it. To see who holds connections: `SELECT datname, application_name, count(*) FROM pg_stat_activity GROUP BY 1, 2 ORDER BY 3 DESC;`.

### GitHub Actions Secrets

| Secret | Used by | Description |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | deploy-web, deploy-store, deploy-api-docs, deploy-docs | Cloudflare API token with Pages edit permission |
| `CLOUDFLARE_ACCOUNT_ID` | deploy-web, deploy-store, deploy-api-docs, deploy-docs | Cloudflare account ID |
| `VITE_API_URL` | deploy-web, deploy-store | Production API URL injected into production builds |

### GitHub Actions Variables

| Variable | Used by | Description |
|---|---|---|
| `PREVIEW_API_URL` | deploy-web, deploy-store | Staging API URL for `main` previews. Unset = no web/store previews |
| `CF_PAGES_PRODUCTION_BRANCH` | deploy-web, deploy-store, deploy-api-docs | Production branch of the Pages projects (default `main`) |
| `PRODUCTION_API_URL` | release (wait-for-api) | Base URL of the production API whose `/api/version` the release waits on. Default `https://api.hisaabo.in`; set it on a fork or another deployment |
| `API_WAIT_TIMEOUT_MINUTES` | release (wait-for-api) | How long a tag-triggered release waits for the production API to report the new version. Default and maximum 350 (GitHub stops a hosted job at 360 minutes) |
| `VITE_WEBMCP_ORIGIN_TRIAL_TOKEN` | deploy-web | Chrome/Edge origin-trial token for the web origin, passed to the web build so the page carries the `origin-trial` meta tag. A variable, not a secret (the token is public in the page HTML). Tokens are bound to one origin, so define it on the `production` environment to keep it off the preview alias. Unset or empty = no tag. Desktop builds do not use it |

Note: `GITHUB_TOKEN` is provided automatically by GitHub Actions for GHCR pushes.

## Self-Hosting with Docker Compose

### Quick start

1. Clone the repo and create your prod env file:

```bash
cp .env.prod.example .env.prod
```

2. Edit `.env.prod` with your production values:
   - Set a strong `POSTGRES_PASSWORD`
   - Generate an `ENCRYPTION_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   - Set `CORS_ORIGINS` and `APP_URL` to your domain
   - Set `RESEND_API_KEY` for email delivery
   - Set `API_PUBLIC_URL` (recommended) and the Turnstile keys
   - Signup is invite-only after the first owner; invite teammates from Settings → Team, or set `ALLOW_OPEN_SIGNUP=true`

3. Choose the API image. `docker-compose.prod.yml` reads it from `HISAABO_API_IMAGE` and defaults to `ghcr.io/hisaabo/hisaabo-api:latest`. For production, pin a release in `.env.prod` so an upgrade is always a deliberate edit:
   ```bash
   HISAABO_API_IMAGE=ghcr.io/hisaabo/hisaabo-api:v0.10.0
   ```
   Use your own `ghcr.io/<owner>/hisaabo-api` path if you build from a fork. To pin the exact bytes, append the digest from the release notes (see [Container images](#container-images-ghcr)).

4. Start the stack:

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d
```

5. Put a TLS reverse proxy in front. `docker-compose.prod.yml` publishes the API on
   the host loopback only (`127.0.0.1:3000`); expose 80/443 through Caddy, nginx
   (`nginx/nginx.conf`) or a Cloudflare Tunnel running on the same host. Keep
   `TRUST_PROXY_HOPS=1` for exactly one proxy, or `0` if you deliberately expose
   the API port directly (set `API_BIND=0.0.0.0`).

6. Verify health (from the host):

```bash
curl http://localhost:3000/health
# {"status":"ok","timestamp":"2026-03-25T..."}
```

### Updating

Read [UPGRADING.md](UPGRADING.md) first. Some releases need env, compose or client changes; upgrading from v0.9.0 does.

```bash
# 1. Back up every database (copy the files off the host)
docker compose --env-file .env.prod -f docker-compose.prod.yml exec backup backup.sh
# 2. Pull and restart
docker compose --env-file .env.prod -f docker-compose.prod.yml pull api worker
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d api worker
```

The entrypoint script runs pending migrations automatically before starting the server (the `api` container only). A migration that cannot get a table lock within `MIGRATION_LOCK_TIMEOUT` rolls back and is retried (`MIGRATION_LOCK_RETRIES`), so live queries are not left queued behind a long-running transaction. Migrations are forward-only; see [ROLLBACK.md](ROLLBACK.md) before downgrading.

### Background job worker

Long-running and scheduled work runs in a separate `worker` container built from the same image (`command: worker`); see [the queue design](architecture/queue.md). Jobs live in Postgres (the `pgboss` schema, installed by the API's migration step), so the worker needs no extra services.

- The worker never runs migrations. It starts after the API is healthy and, if the queue schema is not there yet, retries with backoff until it is.
- The queue schema install is best-effort in this release. If the migration role cannot create the `pgboss` schema, the API logs `job queue schema NOT installed` with the remediation (grant `CREATE` on the database, use a direct non-pooled connection, restart the `api` container) and starts normally; nothing depends on the queue yet.
- It writes `/tmp/worker-heartbeat` every 10 seconds; the compose healthcheck fails when that file is older than 60 seconds.
- On `SIGTERM` it stops taking jobs and gives running ones `QUEUE_SHUTDOWN_GRACE_SECONDS` to finish. Jobs that still don't finish are retried by another worker once they time out.
- Scale out by running more worker containers (`docker compose up -d --scale worker=2`), or dedicate containers to a pool with `QUEUE_POOLS=heavy`.
- Check it is consuming jobs: `docker compose -f docker-compose.prod.yml logs worker` shows `queue worker started`; set `QUEUE_PING_SCHEDULE=true` to get an hourly `pong` line.

### Operator dashboard (`/ops`)

A Horizon-style dashboard for the job queue (throughput, queues, pending/active/completed/failed jobs, workers, schedules, audit log) is served by the API at `/ops`. It is **off** unless `QUEUE_DASHBOARD_ENABLED=true`; the full threat model is in [the queue design](architecture/queue.md) §7.2.

Getting in takes three things, all required: a normal Hisaabo sign-in in the same browser (a browser cookie session; API keys and bearer tokens are refused), an operator record for that email, and a code from an authenticator app (TOTP). Operators can only be created and enrolled from the server shell — there is no web or API path — so access to the shell is the root of trust:

```bash
# 1. Make sure ENCRYPTION_KEY is set (TOTP secrets are encrypted with it), then enable the dashboard
#    in .env.prod: QUEUE_DASHBOARD_ENABLED=true and, strongly recommended, OPS_IP_ALLOWLIST=<your VPN/office CIDRs>
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d api

# 2. Add an operator (admin can act; viewer is read-only)
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api node packages/api/dist/bin/ops.js operator add you@example.com --role admin

# 3. Enroll their authenticator. The secret, otpauth:// URI and 10 recovery codes are printed ONCE:
#    add the secret to an authenticator app and store the recovery codes offline.
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api node packages/api/dist/bin/ops.js operator enroll you@example.com
```

Then sign in to the web app as that email and open `https://<API_PUBLIC_URL host>/ops/`. Destructive actions (retry, delete, pause/resume) and revealing a job's payload ask for a fresh code. Every sign-in attempt, step-up and action is written to the audit log (Audit page, or the `ops_audit_log` table).

Other operator commands: `ops operator list`, `ops operator remove <email>`, `ops operator revoke-sessions <email>`, and re-running `enroll` to replace a lost authenticator (signs them out everywhere). Queue commands mirror Laravel's: `ops queue list | failed | retry <id…> | retry --queue q --all-failed | forget <id…> | flush | clear <queue> | pause <queue> | resume <queue>` (`ops help` for details). In the ONCE image run the same tool with `docker exec -it <container> su-exec node node /app/packages/api/dist/bin/ops.js …`.

The bundled `nginx/nginx.conf` proxies `/ops/` with its own small rate limit and shows how to add an `allow`/`deny` list there as well.

### Upgrading from v0.9.x

You can upgrade by only pulling the new image (`docker compose pull && docker compose up -d`) with your existing `docker-compose.prod.yml` and `.env.prod`; no edits are required to boot. What to know:

- **`API_PUBLIC_URL` (new, optional).** If it is missing the API starts and logs `API_PUBLIC_URL is not set. Falling back to ...` at startup. Fallbacks: invoice and ledger PDF payment links use the request origin (exactly what v0.9.0 did); everything else (store share metadata, the og:image URL) uses `APP_URL`, then the first `CORS_ORIGINS` entry. Only share-preview metadata (the og:image and canonical store URL) uses the `APP_URL` fallback. The Docker images, including the ONCE image, contain only the API and the web app is hosted separately, so `APP_URL` is normally a different host than the API (`app.example.com` vs `api.example.com`) and those links point at it: set `API_PUBLIC_URL=https://api.example.com` to fix them and silence the warning. PDF payment links are unaffected.
- **`ENCRYPTION_KEY` format.** The key must be 64 hex characters. A malformed key no longer prevents boot in single-tenant mode (it only logs a warning, as v0.9.0 only failed when a credential was actually encrypted); it still prevents boot when `MULTI_TENANT=true`. Nothing can have been encrypted under a malformed key, so fixing it later loses no data: generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
- **Sign-up is invite-only by default (self-hosted).** After the first owner exists, new accounts need an invitation (Settings → Team). If your server relied on open registration, set `ALLOW_OPEN_SIGNUP=true`. Existing accounts are unaffected.
- **Round-off on existing documents.** New and changed round-off values are limited to +/-1.00. Documents saved earlier with a larger round-off remain editable as long as the round-off is left unchanged. Converting such a document (quotation -> invoice, etc.) asks you to bring its round-off within +/-1.00 first.
- **v0.9.x mobile and desktop apps keep working (deprecated; removed in 0.11.0).** Controlled by `LEGACY_V09_CLIENT_COMPAT` (on by default; `false` turns all of the following off):
  - *Sign-in token.* The v0.9.0 mobile app (no `X-Hisaabo-Client`, no `Origin`) still receives its session token at sign-in; browsers never do. New v0.9.0 mobile sign-ins get bearer sessions (7-day sliding window, 30-day cap), as current apps do.
  - *Turnstile.* v0.9.0 never required Turnstile for magic links and those apps cannot solve a challenge, so when `TURNSTILE_SECRET_KEY` is set, a token-less `sendMagicLink` from the exact v0.9.0 mobile header shape, or from the Tauri desktop webview (`X-Hisaabo-Client: desktop` plus a `tauri.localhost` origin), is accepted. It is bounded: only for emails that already have an account or a pending invitation (anything else gets the same response and no mail), at most 10 links per address per 24 hours on top of the existing limits, and each use logs a `turnstile_legacy_exempt` event. A request that sends a token is always verified, and a browser can never match the exemption.
  - *App handoff.* The emailed link carries `source=mobile|desktop` and the web `/auth/verify` page offers a button to open the app (`hisaabo://verify?token=...`) instead of signing the browser in.
  - *Account creation is not exempt.* `auth.register` always requires a Turnstile token, so creating a new account from a v0.9.x app on a Turnstile-enabled server no longer works: update the app or sign up in the browser. The desktop app is told so.
  - *Session idle timeout.* Sessions that v0.9.0 mobile apps created before the upgrade are cookie-type sessions used as Bearer tokens; they now get the 14-day idle timeout of cookie sessions (v0.9.0 skipped it on the Bearer path), so a v0.9.0 app unused for 14 days asks the user to sign in again.
  - Ask users to update their apps; there is no code change to remove these paths other than the 0.11.0 release.
- **Accounts that registered with a password and never verified their email.** They keep signing in with the password until the first time they sign in with a magic link. That first magic-link sign-in proves the mailbox, so it signs out every other session of the account, deletes its API keys, clears its password and deletes the pending invitations it issued (this closes an account-takeover hole where someone else could pre-register your address); the user continues with magic links. Members who already have access to an organisation the account owns are not removed; the owner gets an email listing them (with roles) to review in Settings → Team.
  - **Multi-tenant cloud:** this applies to every such account, and an unverified account additionally cannot invite members or change roles until it has signed in once by email link.
  - **Self-hosted:** under v0.9.0 every password account counts as "never verified", the owner included, so the wipe applies only to accounts with no membership or only the legacy `member` role (a stranger's sign-up or self-join). Owners, admins and members with an invited role (`seller_manager`, `seller`, `accountant`) are simply marked verified by their first magic-link sign-in and keep their password, sessions, API keys and invitations; no notice is sent. An account pre-registered by someone else therefore keeps its password after the real owner's first email-link sign-in if it already held an invited role or was promoted by an admin: after upgrading, review Settings → Team for members you do not recognise.
  - Already-verified accounts are unaffected. On a server without working email, such accounts can only use the password, and an operator `login-link` does not trigger any of this (it neither verifies the email nor revokes anything).
- **Invitations need working email.** An invited person signs up by requesting an email sign-in link and then accepts the invitation. Email (`RESEND_API_KEY`) is required in production, as it was in v0.9.0; there is no password sign-up form, and onboarding new people on a server without working email is not supported. For an account that already exists (for example one created with a password under v0.9.0), opening the invitation link while signed in still accepts the invitation on a self-hosted server, where the invitation token counts as proof of the address (not on the cloud). The in-app "accept" button (no link) requires a verified email.
- **No working email?** Accounts that have a password can use "Sign in with password instead" on the web login page, and operators can print a one-time link with the [break-glass command](#break-glass-sign-in-when-email-is-not-working).

### Tenant databases and roles (multi-tenant)

With `MULTI_TENANT=true` the control database (`CONTROL_DATABASE_URL`: users, sessions, tenants) is separate from one database per tenant, all on the same server (or on the host each `tenants.db_host`/`db_port` names).

| | New tenants (0.10.1 and later) | Tenants created before 0.10.1 |
|---|---|---|
| Database | `t_<32 random hex>` | `tenant_<slug, lowercased, at most 40 characters>` |
| Role (used by the API at runtime) | `t_<same hex>_u`, random password | `tenant_<slug...>_user`, random password |

- **The names are data, not a convention.** They are stored in `tenants.db_name` and `tenants.db_user` (the password, encrypted with `ENCRYPTION_KEY`, in `tenants.db_password`) and every component reads them from there. New names are random and unrelated to the slug (so two organisations with similar names can never collide); do not derive a tenant database from a slug in scripts, read `tenants.db_name`. Nothing is renamed on upgrade.
- **Who can connect to a tenant database:** the tenant's own role, the role that owns the database (the `CONTROL_DATABASE_URL` role, which creates the database, runs its migrations and is what the admin dashboard, `ops`, `rotate-key` and `backup.sh` use) and superusers. Every other role, including the roles of other tenants, is refused with `permission denied for database`. Provisioning grants `CONNECT`/`TEMPORARY` to the tenant role and revokes them from `PUBLIC` (Postgres grants them to `PUBLIC` on every new database); the migration step repeats this for every database in `tenants` on each start, so databases created by older releases are closed too. See [UPGRADING.md](UPGRADING.md#from-v0100-to-v0101-docker-compose-and-once).
- **Giving another role access** (BI, monitoring, a separate backup role): grant it explicitly, per database, from the control database. Explicit grants are kept; only `PUBLIC` is revoked:

  ```sql
  SELECT format('GRANT CONNECT ON DATABASE %I TO %I', db_name, 'bi_reader')
  FROM tenants WHERE db_name IS NOT NULL \gexec
  ```

  Postgres has no default privileges for databases, so run it again after new tenants are created. Granting to `PUBLIC` again does not stick (the next start revokes it).
- **Re-running the access pass by hand:** `docker compose ... exec api node packages/db/dist/migrate.mjs --restrict-tenant-db-access` (multi-tenant only; exit code 1 if any database could not be changed). Run it after restoring a tenant database from a dump, which comes back with default privileges.
- The control database and the `postgres` maintenance database are not part of this and keep the default `PUBLIC` connect privilege.

### Admin dashboard

The API image ships a read-only terminal dashboard with platform statistics (tenants, users, businesses, invoices, amount managed, collections, receivables, a 12-month sales chart, per-tenant table, Postgres health) and an Ops Health screen (e-invoicing, recurring invoice runs, bank and GSTR-2B reconciliation, e-way bills, store orders, shipments, recent failures) with an alerts strip that flags failed e-invoices, failed recurring runs, stalled imports, unreachable tenant databases and similar problems. It runs with the plain `node` binary in the image and needs nothing else:

```bash
# Live dashboard inside the API container
docker exec -it hisaabo-api node packages/api/dist/bin/admin.js
# or, with compose
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api node packages/api/dist/bin/admin.js

# One static snapshot (no TTY needed — handy for logs, cron, or pasting into chat)
docker exec hisaabo-api node packages/api/dist/bin/admin.js --once --width 140

# Raw numbers as JSON
docker exec hisaabo-api node packages/api/dist/bin/admin.js --json
```

If you would rather not enter the API container, the same tool can run on the host and query Postgres through `docker compose exec postgres psql`, the way you would by hand:

```bash
node packages/api/dist/bin/admin.js --via docker --env-file .env.prod -f docker-compose.yml
```

The Infra screen compares each database's migration tracking table (`drizzle.__drizzle_tenant_migrations`, `__drizzle_control_migrations`, or `__drizzle_migrations` for self-hosted) against the journals shipped in the image under `packages/db/drizzle*`, so a tenant that was skipped during a deploy, restored from an older backup, or created with `db:push` and never tracked shows up as behind, ahead or untracked, with the exact pending migration tags. When running from the host, the journals are read from the checkout; pass `--migrations-dir` (or set `HISAABO_MIGRATIONS_DIR`) if they live elsewhere.

All personally identifiable data (tenant names and slugs, database names, user emails and names) and where the databases live (each tenant database's host and port, shown as `db-host-<id>:•••`) is masked by default, in the tables, the tenant detail, the `--json` output and inside error messages and the footer (connection errors, `host:port/db` keys, IP addresses, database user names), so output can be shared freely. Add `--reveal` or press `p` in the live view to see the real values.

In multi-tenant deployments it queries each tenant database once per refresh (four in parallel by default, `--concurrency` to change) using the control-plane credentials, so the `POSTGRES_USER` must be able to connect to the tenant databases (it owns them, see [Tenant databases and roles](#tenant-databases-and-roles-multi-tenant)). A tenant database that cannot be reached is shown as unreachable and excluded from the totals; nothing else is affected.

**Large multi-tenant installs (hundreds of tenants).** The dashboard shares Postgres' `max_connections` (100 by default) with the live API, so it is built never to hold a connection per tenant:

- `--concurrency <n>` is the bound. At most `n` tenant connections plus one control connection are open at any moment (default `4 + 1`, hard cap 16). Each tenant connection is a single-connection pool that is closed as soon as that tenant has been read, so a refresh over 228 tenants peaks at 5 connections, not 229. Keep `n` well below `max_connections` minus what the API and workers use. The connections identify themselves as `application_name = 'hisaabo-admin'` in `pg_stat_activity`.
- Every query has a server-side `statement_timeout` (15 s) and every connect a timeout (8 s); `--query-timeout <seconds>` (1-600) changes the first. A tenant database that hangs or is unreachable is shown as unreachable and the refresh carries on instead of stalling. The timeout is sent as a connection startup parameter, so tenant databases behind a transaction-mode PgBouncer need `ignore_startup_parameters = statement_timeout` (or a direct connection URL); otherwise PgBouncer rejects the connection and they show as unreachable.
- Quitting (`q`, Ctrl-C), a crash or a signal closes every connection before the process exits.
- Prefer `--via direct` (the default inside the API container). `--via docker` starts a `docker exec ... psql` process for every query, defaults to `--concurrency 2`, and is much slower on many tenants; it is bounded the same way (one short-lived connection per process, each with the same `statement_timeout`) but is meant for small installs. Run the dashboard inside the API container for a large cloud database.

The refresh interval is counted from the end of the previous refresh and refreshes never overlap. If a pass over many tenants is long, raise `--interval` (or use `--interval 0` and press `r` when you need fresh numbers) rather than `--concurrency`.

### Operator-issued API keys

API access is a paid feature (and most customers use the WebMCP integration instead), so an operator may need to hand a specific customer a key without signing in as them. From the API container:

```bash
# Issue a key (the key is printed once; store it now, it cannot be shown again)
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api \
  node packages/api/dist/bin/admin.js api-key create owner@example.com --tenant acme --name "MCP server" --expires-days 90

# List a user's keys (id, name, prefix, tenant, created, last used, expiry; never the key or hash)
docker exec hisaabo-api node packages/api/dist/bin/admin.js api-key list owner@example.com [--tenant acme] [--reveal]

# Revoke by id (takes effect at once; running API processes are notified through the database)
docker exec hisaabo-api node packages/api/dist/bin/admin.js api-key revoke <key-id>
```

- **Keys act with the user's role.** A key has no scopes: it can do whatever that user can in that organisation. So `create` only works for an existing user who is an owner, superadmin or admin of the tenant (`--tenant` takes the slug or the id) and refuses everyone else with a message naming their role. It never creates users or tenants, and refuses a suspended organisation. Treat the printed key like that user's password.
- **Plan limits apply** (the free plan has no API keys; Pro allows 3). `--override-plan` issues the key anyway when the plan would have refused it. The override is recorded durably: the tenant's "API key created" alert then names "Hisaabo operator (plan override)" and its payload carries `planOverride: true`. The command also warns on stderr and notes it in its audit line and the `api_key_operator_issued` event.
- **Unverified accounts are refused.** If the user has not verified their email address, nobody has proven they own it, and on the multi-tenant cloud a key issued to such an account is revoked at its first email-link sign-in. `create` explains this and refuses unless you add `--allow-unverified` (on a self-hosted install upgraded from 0.9.0 an owner counts as unverified until their first email-link sign-in, so you may need the flag there).
- `--expires-days <n>` (1-365, default 90) sets the lifetime. `list` masks the tenant name and email like the dashboard does unless you add `--reveal`.
- **Audit.** The tenant's owners and admins receive the same locked "API key created" security alert as for a web-created key, naming "Hisaabo operator" as the creator (the command only queues it; a running notification dispatcher delivers it, on the multi-tenant cloud at its next full sweep, about a minute later). That alert and the key row (`created_at`, name) are the durable record. The command also prints an `[audit]` line and writes structured `api_key_operator_issued` / `api_key_operator_revoked` security events (ids and flags only, never the key or its hash) to its own stderr, so stdout carries only the key block. They are the output of the command you ran, not entries in the API container's long-running log: keep the session record if you need it. There is no platform-level audit table. Like `login-link`, it is shell-only: there is no HTTP route to it, and on the ONCE image it derives the database URL the same way.

### Break-glass sign-in (when email is not working)

Sign-in is by emailed magic link. In production the API refuses to send mail without `RESEND_API_KEY`, so a misconfigured install can lock everyone out, including the owner who needs to fix it. With shell access to the API container, print a one-time sign-in link for an existing user:

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml exec api \
  node packages/api/dist/bin/admin.js login-link owner@example.com
# or, with plain docker
docker exec -it hisaabo-api node packages/api/dist/bin/admin.js login-link owner@example.com
```

It prints `${APP_URL}/auth/verify?token=...`; open it in a browser. Unlike an emailed link, it does not mark the account's email as verified and does not revoke the account's existing sessions, API keys or password (an operator link proves nothing about the mailbox). The link is the same kind of token an emailed link carries: it is valid for 15 minutes (`--ttl-minutes 1..60` to change), usable once, and signs in as that user, so treat it like a password. The command only works for emails that already have an account (it never creates users). Pass `--base-url https://app.example.com` if `APP_URL` is not set in the container. In multi-tenant mode it uses the control database (`CONTROL_DATABASE_URL`, else `DATABASE_URL`), where users live.

On the ONCE all-in-one image the same command works inside the container (`docker exec -it <container> node packages/api/dist/bin/admin.js login-link <email>`); it reads the database password from `/storage/secrets/pg_app_password` automatically because `docker exec` shells do not inherit the API's `DATABASE_URL`.

A login-link proves nothing about the mailbox. Before issuing one for an account that has never signed in by email link (for example an invited address), check that the account was created by that person: the address may have been registered with a password by someone else under v0.9.0 or through the legacy API, and that password stays valid after an operator link. If in doubt, delete the user and re-invite them.

Each issued link leaves a row in `magic_link_tokens` with `ip_address = 'admin-cli'` (issue time in `created_at`, redemption time in `used_at`) and a line on stderr. There is no platform-level audit table; the per-business audit log is not used. After signing in, fix `RESEND_API_KEY` / `EMAIL_FROM` so normal sign-in works.

## E-invoicing (IRP)

E-invoicing has two kinds of configuration:

- **Per business, in the app** (E-Invoicing, Settings): the business's IRP API GSTIN, client id and secret, username and password, and sandbox on/off. These are stored encrypted with `ENCRYPTION_KEY`.
- **Per server, in the environment:** the **NIC public key**. The IRP only accepts a sign-in request that is RSA-encrypted with NIC's public key, and NIC issues a different key for the sandbox and for production, so no key is bundled in Hisaabo. Before v0.10.1 a key was bundled and it was not a valid key: e-invoicing never signed in to the IRP (see [UPGRADING.md](UPGRADING.md#e-invoicing-never-signed-in-to-the-irp)).

### Getting the key

Download the public key from the NIC e-invoice portal you are connecting to, after logging in with that portal's API credentials: the **sandbox** portal for the sandbox key, the **production** portal for the production key. The two keys are different files. Use the portal's own API documentation to find the download for your account (portal menus and addresses change, so follow the documentation NIC gives you rather than a link copied from here). The file is a PEM public key (it starts with `-----BEGIN PUBLIC KEY-----`) or a PEM certificate containing one; it must be an RSA key. Treat it as configuration, not a secret, but do not edit it.

### Configuring it

| Variable | Used when | Holds |
|---|---|---|
| `IRP_SANDBOX_PUBLIC_KEY_PATH` or `IRP_SANDBOX_PUBLIC_KEY_PEM` | a business has sandbox mode **on** | the sandbox key |
| `IRP_PUBLIC_KEY_PATH` or `IRP_PUBLIC_KEY_PEM` | a business has sandbox mode **off** | the production key |

Prefer a file (`*_PATH`). With Docker Compose, mount it as a file-based secret and point the variable at the mounted path. In `docker-compose.prod.yml` (or an override file):

```yaml
secrets:
  irp_public_key:
    file: ./irp-public-key.pem            # the production key
  irp_sandbox_public_key:
    file: ./irp-sandbox-public-key.pem    # the sandbox key (only if you use sandbox mode)

services:
  api:
    secrets:
      - irp_public_key
      - irp_sandbox_public_key
```

and in `.env.prod`:

```bash
IRP_PUBLIC_KEY_PATH=/run/secrets/irp_public_key
IRP_SANDBOX_PUBLIC_KEY_PATH=/run/secrets/irp_sandbox_public_key
```

To put the PEM text in the environment instead (a `.env` value cannot contain real newlines), write the newlines as a literal `\n`: `IRP_PUBLIC_KEY_PEM=-----BEGIN PUBLIC KEY-----\nMIIB...\n-----END PUBLIC KEY-----`. Restart the API after changing any of these. The key is read once and cached, and a key file that changes on disk is picked up on the next request.

Only the sandbox key is used in sandbox mode and only the production key in production mode: there is no fallback from one to the other, because a wrong key only shows up as the IRP rejecting the sign-in, which is much harder to diagnose than "not configured".

### Checking it

In the app, open **E-Invoicing, Settings** and press **Test Connection** (`eInvoice.testConnection`). It reports which step failed:

- **Server setup: the NIC public key is missing or invalid.** The variable for that mode is not set, the file cannot be read, or the value is not an RSA PEM public key. The message names the variable. Fix the environment and restart.
- **Network.** The IRP could not be reached or did not answer within 30 seconds.
- **Sign-in.** The IRP answered and rejected the credentials (client id/secret, username, password, GSTIN, or a key for the wrong environment).

At startup the API logs a warning (`E-invoicing is not configured: ...`) if a key variable is set but does not hold a valid key. With no key set, nothing is logged, because e-invoicing is optional.

If the key is missing or invalid, generating, retrying or cancelling an e-invoice is refused up front with a precondition error and **nothing is changed**: an invoice is never marked `failed` because of server configuration, and it works again as soon as the key is configured. Finishing a half-done cancel (the IRN is already cancelled, only the invoice is left) needs no IRP and works without a key.

:::note
The sign-in request follows NIC's published e-invoice documentation (see the e-invoicing entries in [compliance-audit.md](compliance-audit.md)). It has not been verified against NIC's live sandbox in this release: run **Test Connection** in sandbox mode with real sandbox credentials before relying on it, and report what it says.
:::

## Kamal / Once.com Compatibility

The `docker-compose.prod.yml` is compatible with Kamal's deploy model:

- Health check endpoint: `GET /health` on port 3000
- The container runs migrations on startup (idempotent)
- Graceful shutdown: entrypoint uses `exec` so Node receives SIGTERM directly
- Images are tagged with the immutable `vX.Y.Z` and with `sha-<commit>` (see [Container images](#container-images-ghcr)); deploy a pinned `vX.Y.Z` and roll back by deploying the previous one

## Container images (GHCR)

`release.yml` (on a `v*` tag) first checks that the tag matches every version manifest (`pnpm release <version>` bumps them together), then builds and pushes both images for **every** release tag, whichever paths changed, so a released version always has images. Each image is signed with cosign (keyless) and carries SLSA provenance and an SBOM. The workflow verifies both signatures before it starts waiting for you to upgrade the API, so an image you are asked to deploy is complete and verifiable (see the [Release runbook](#release-runbook)).

Two images are published, both multi-arch (`linux/amd64`, `linux/arm64`):

| Image | Dockerfile | Use |
|---|---|---|
| `ghcr.io/hisaabo/hisaabo-api` | `Dockerfile` | API only; bring your own PostgreSQL (`docker-compose.prod.yml`) |
| `ghcr.io/hisaabo/hisaabo` | `Dockerfile.once` | All-in-one (PostgreSQL + API) for ONCE |

### Tags

Each release publishes the following tags for both images (shown for `v0.10.0`):

| Tag | Example | Moves? |
|---|---|---|
| `vX.Y.Z` | `v0.10.0` | No. Published once; the release workflow refuses to overwrite it. |
| `X.Y.Z` | `0.10.0` | No (same image as `vX.Y.Z`) |
| `sha-<12 hex>` | `sha-26c61bb0f3a1` | No. The first 12 characters of the commit the image was built from. |
| `X.Y` | `0.10` | Yes: follows the latest patch release of that minor version |
| `latest` | `latest` | Yes: follows every stable release |

A pre-release such as `v0.10.0-rc.1` is published as `v0.10.0-rc.1`, `0.10.0-rc.1` and `sha-<12 hex>` only; it never moves `latest` or `X.Y`.

For production, pin `vX.Y.Z` (or a digest), not `latest` or `X.Y`, so a restart or a `pull` can never change the running version unexpectedly.

### Upgrading a pinned install

Set `HISAABO_API_IMAGE` in `.env.prod` to the new version, then pull and restart. `--env-file` is required: Compose reads the image name from it, not from the container's `env_file`.

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml pull api
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d api
```

To roll back, restore the previous `HISAABO_API_IMAGE` value and run the same commands (if the newer version already applied database migrations, restore a backup taken before the upgrade). If you left the default `:latest`, the same commands upgrade to the newest stable release.

### Pinning by digest

The release notes list the digest of each image. A digest pins the exact bytes, even in the unlikely event a tag is ever re-pointed:

```bash
docker pull ghcr.io/hisaabo/hisaabo-api@sha256:<digest>
# in .env.prod (keep the tag for readability; Docker resolves by the digest)
HISAABO_API_IMAGE=ghcr.io/hisaabo/hisaabo-api:v0.10.0@sha256:<digest>
```

### Verifying an image

Images are signed with cosign (keyless, via GitHub's OIDC identity). Verify the digest from the release notes:

```bash
cosign verify ghcr.io/hisaabo/hisaabo-api@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/hisaabo/hisaabo/.github/workflows/release.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Provenance and the SBOM are attached to the image (`docker buildx imagetools inspect <image> --format '{{ json .Provenance }}'`).

### Which build is this?

Every release image records the source revision, so any running instance can be matched to a commit:

- **Image labels** (`org.opencontainers.image.revision`, `.version`, `.created`, `.source`): `docker inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' <image>`
- **Container environment**: `HISAABO_VERSION` (`0.10.0`, no leading `v`) and `HISAABO_COMMIT` (full SHA), set by the image. Do not override them in `.env.prod`.
- **Startup log**: `Hisaabo API v0.10.0 (commit 26c61bb0f3a1)`
- **Admin dashboard** header (`node packages/api/dist/bin/admin.js`): `v0.10.0 · 26c61bb0f3a1`
- **Signed-in API clients**: `auth.me` returns `server: { version, commit }`. The unauthenticated `/health` deliberately does not.
- **Public version probe** (0.10.1 and later): `GET /api/version` returns `{"version":"0.10.1"}`, the version only (no commit, no health verdict), uncacheable, with no database access. The release workflow polls it on the production API to know when the operator has upgraded (see the [Release runbook](#release-runbook)). An API older than 0.10.1 answers 404, and so does one started with `EXPOSE_VERSION=false`, the opt-out for operators who do not want the version public (see the environment table).
- **Web app**: the sidebar footer shows `v0.10.0 · 26c61bb` for the CI-built web deploy and the desktop release builds.

An image built locally without the build args reports version `dev` (resolved from `package.json`) and commit `unknown`.

## Nginx Reverse Proxy

The `nginx/nginx.conf` provides:

- Upstream keepalive connections to the API container
- Security headers (X-Content-Type-Options, X-Frame-Options, Referrer-Policy; HSTS only when the edge proxy reports `X-Forwarded-Proto: https`), `server_tokens off`
- Gzip compression for JSON responses
- Path-based routing (`/api/trpc/*`, `/api/*` including `/api/version`, `/store/*`, `/webhooks/*`, `/health`). If you replace this file with your own proxy rules, keep `/api/version` reachable: the release workflow depends on it
- Per-IP `limit_req` zones (stricter for auth procedures) and a per-IP `limit_conn` cap; header/body timeouts against slow clients
- Per-location body limits: 10MB for tRPC/API (bulk imports), 64KB for auth, 256KB for the public store, 1MB for webhooks and as the default
- Overwrites `X-Forwarded-For` with the connecting address and strips `CF-Connecting-IP` (no client-supplied forwarding headers reach the API). nginx does not cache store responses.
- Documented `real_ip` blocks (top of the file) for when a TLS proxy or Cloudflare sits in front of nginx

### TLS Termination

TLS is expected to be terminated upstream (Cloudflare Tunnel, Caddy, or a cloud load balancer). The nginx config listens on port 80 only. If you need nginx to handle TLS directly, add an `ssl` server block with your certificate paths.

## Logging and fail2ban

`docker-compose.prod.yml` ships container logs to **systemd-journald** via the `journald` Docker driver, with stable `CONTAINER_TAG` labels (`hisaabo-api`, `hisaabo-postgres`, `hisaabo-backup`). This gives you:

- **Bounded disk use.** journald's own rotation (configure `SystemMaxUse=`/`MaxRetentionSec=` in `/etc/systemd/journald.conf`) caps log volume — no need for `logrotate` or Docker's `max-size`/`max-file` json-file options.
- **Historical logs.** Retention is set on the host, not per-container, so logs survive container restarts and image upgrades.
- **fail2ban integration.** The API emits a structured **security event log** (`{"sec":true,"event":"...","ip":"..."}`) at every rate-limit hit, CSRF/origin rejection, and failed login. fail2ban's `systemd` backend tails journald directly and bans repeat offenders at the host firewall.

Install the host-side fail2ban filter and jails from `docs/fail2ban/` — see `docs/fail2ban/README.md` for step-by-step instructions and tuning notes.

If your host does not run systemd, switch each service's `logging:` block to:

```yaml
logging:
  driver: json-file
  options:
    max-size: "10m"
    max-file: "5"
    compress: "true"
```

This caps each container at ~50 MB and gives fail2ban a JSON file under `/var/lib/docker/containers/<id>/` to tail (use `backend = polling` instead of `systemd` in the jail).

## Native app sign-in

Desktop, mobile and the CLI do not show a password or magic-link form. They open `${APP_URL}/auth/native` in the system browser (PKCE), and the browser returns a one-time code to the app: a loopback `http://127.0.0.1:<port>/callback` for desktop and CLI, and the verified app link `${APP_URL}/auth/native/callback` for mobile. Requirements:

- `APP_URL` must be the public web origin, served over HTTPS.
- The web build must publish the well-known files. Set `VITE_ANDROID_APP_CERT_SHA256` and `VITE_APPLE_TEAM_ID` when building the web app; without them the build emits placeholders and logs a warning, and mobile app links will not verify.
- `/.well-known/apple-app-site-association` must be served as `application/json` (the generated `_headers` does this on Cloudflare Pages; do the same on other hosts).
- The nginx config rate-limits `auth.nativeStart` and `auth.nativeExchange` with the other credential procedures.

## ONCE all-in-one image

`Dockerfile.once` bundles PostgreSQL 16, the API and the background job worker under s6-overlay (the worker is its own s6 service and waits for the API's migrations). Persistent state lives in `/storage` (`pgdata`, `run`, `backups`, `objects`, `secrets`).

- **Database password:** PostgreSQL uses `scram-sha-256` for the local socket, `127.0.0.1` and `::1`; `trust` is never used. A random password is generated on first boot and kept at `/storage/secrets/pg_app_password` (mode `0600`). The API, migrations and the `/hooks/pre-backup` and `/hooks/post-restore` hooks read it automatically, so no configuration is needed.
- **Upgrading an existing install:** on the first boot of the new image the password is created and applied and `pg_hba.conf` is rewritten; the previous file is kept as `/storage/pgdata/pg_hba.conf.bak.<timestamp>`. Later boots change nothing.
- **Connecting by hand:** `docker exec -it <container> sh -c 'PGPASSWORD=$(cat /storage/secrets/pg_app_password) psql -h /storage/run -U postgres hisaabo'`.
- **Backups:** ONCE backs up all of `/storage`, which includes the password file and the database. Treat backups as sensitive. Restoring, by ONCE or by hand, is described in [ROLLBACK.md](./ROLLBACK.md#once-container).
- **Rotation:** delete `/storage/secrets/pg_app_password` and restart the container; a new password is generated and applied.
