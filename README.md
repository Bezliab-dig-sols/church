# His Mercy and Glory Bible Church — Website & App Integrations

Express + EJS church website with:

- **Daily Reading app integration**: visible app CTAs in the nav, hero banner, footer, and resources, plus a CORS-enabled JSON API so the mobile app can read live church content.
- **Online giving via Flutterwave**: `/give` → Flutterwave checkout → server-side verification → receipt, with idempotent webhook handling and an admin giving dashboard.
- **Daily Reading accounts, subscriptions & entitlements**: separate mobile backend for auth, the four official subscription plans, Flutterwave subscription checkout, lifecycle management, cryptographically signed offline entitlements, device activation, synchronization, deep links and `/download`. See `MOBILE_APP_INTEGRATION.md`.
- **Database-backed content** with a safe fallback so pages still render during a database outage.

## Install & run

```bash
npm install
cp .env.example .env   # fill in your values
npx prisma migrate deploy   # apply the migrations to your PostgreSQL database
npm start
```

Open http://localhost:3000.

## Environment variables

See `.env.example` for all keys. The important ones:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URI`, `DIRECT_URL` | PostgreSQL connection strings for Prisma |
| `APP_BASE_URL` | Public HTTPS origin used for payment return & webhook URLs |
| `DAILY_READING_APP_URL` | Where "Daily Reading" links point (defaults to `/daily-reading` on this site) |
| `DAILY_READING_DEEP_LINK` | Optional app deep link / universal link (e.g. `hismercydailyreading://today`) |
| `DAILY_READING_PLAY_STORE_URL`, `DAILY_READING_APP_STORE_URL` | Optional store buttons on `/daily-reading` |
| `API_ALLOWED_ORIGINS` | Comma-separated allowed origins for the app API (`*` for development) |
| `FLUTTERWAVE_ENV` | `sandbox`, `live`, or `local_test` |
| `FLUTTERWAVE_SECRET_KEY` | Flutterwave API secret key (never exposed to the browser) |
| `FLUTTERWAVE_WEBHOOK_SECRET` | Exactly the secret set in Flutterwave's webhook settings (`verif-hash`) |
| `APP_COUNTRY_POLICY`, `APP_DEFAULT_COUNTRY`, `TRUSTED_COUNTRY_HEADER` | Server-side pricing region/currency authorization (`verified_account` by default, `NG` default) |
| `AUTH_ACCESS_TTL_SECONDS`, `AUTH_REFRESH_TTL_SECONDS`, `AUTH_RECOVERY_CODE_TTL_SECONDS` | Opaque token and recovery-code lifetimes |
| `ENTITLEMENT_PRIVATE_KEY`, `ENTITLEMENT_KEY_ID`, `ENTITLEMENT_PUBLIC_KEYS` | Server-only Ed25519 offline entitlement signing key and rotation map (generate with `node scripts/generate-entitlement-keys.js`) |
| `ENTITLEMENT_TOKEN_TTL_SECONDS`, `OFFLINE_GRACE_HOURS` | Signed entitlement TTL and bounded offline grace (never extends past paid expiry) |
| `IOS_EXTERNAL_PAYMENT_ENABLED` | iOS external Flutterwave checkout gate; `false` by default pending App Store compliance decision |
| `ANDROID_PACKAGE_NAME`, `ANDROID_SHA256_FINGERPRINTS`, `IOS_BUNDLE_ID`, `IOS_TEAM_ID` | Real app identifiers for `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association` (no values invented) |

## Flutterwave setup

1. In the Flutterwave dashboard, set the **Webhook URL** to:
   `https://your-domain.com/give/webhook` (serves both donations and subscriptions, dispatched by reference), or use the subscription-only `https://your-domain.com/api/v1/app/payments/webhook`.
2. Set the **Webhook Secret** to a long random string and copy the same value into `FLUTTERWAVE_WEBHOOK_SECRET`.
3. Set `FLUTTERWAVE_ENV=sandbox` while testing, and `live` with your live keys in production.
4. Set `APP_BASE_URL` to your public HTTPS domain and `NODE_ENV=production` (behind a TLS proxy) so secure cookies and redirect URLs work correctly.

Church donations and Daily Reading subscription payments share only the low-level Flutterwave helpers and webhook secret; they have completely separate database tables, references (`HMAGBC-...` vs `DRSUB-...`), and settlement logic.

### How the giving flow stays reliable

- Each attempt creates a `PENDING` `Donation` row with a server-generated `reference` (`tx_ref`).
- The browser redirects to Flutterwave; card details never touch this server.
- On return to `/give/callback`, the server calls Flutterwave's **verify** endpoint and checks `amount`, `currency`, `tx_ref`, and customer `email` against the stored donation before showing a receipt.
- Webhooks (`charge.completed`) verify the `verif-hash` header in constant time, re-verify with the Flutterwave API, and apply updates inside a transaction guarded by a unique `WebhookEvent.eventId`, so duplicate webhooks cannot double-count or downgrade a confirmed gift.
- `/api/v1/payments/verify` lets the Daily Reading app confirm a payment server-side after Flutterwave's callback; `/api/v1/giving/status/:reference` lets it poll a donation status.
- Admins can re-check stuck `PENDING` donations from `/admin` → **Giving**.

### Local test mode (no gateway keys)

Set `FLUTTERWAVE_ENV=local_test` to simulate the entire flow without calling Flutterwave. `/give` shows a test checkout where you can trigger either a successful callback or a signed `charge.completed` webhook. This mode requires the database to be reachable so donation rows can be stored.

## Daily Reading app API

All `/api/v1` endpoints are CORS-enabled and return `{ "ok": true, "data": ... }`:

| Endpoint | Description |
| --- | --- |
| `GET /api/v1/config` | Site info, Daily Reading URLs, public payment mode |
| `GET /api/v1/health` | Service and database status |
| `GET /api/v1/daily-reading?date=YYYY-MM-DD` | Reading for a date (falls back to today's published or sample reading) |
| `GET /api/v1/daily-readings?limit=7` | Recent readings (max 31) |
| `GET /api/v1/announcements` | Active announcements |
| `GET /api/v1/events?category=` | Events |
| `GET /api/v1/sermons?category=` | Sermons |
| `GET /api/v1/resources?category=` | Downloadable resources |
| `GET /api/v1/giving/config` | Giving mode, limits, funds, and webhook URL |
| `POST /api/v1/giving/initialize` | Start a Flutterwave donation from the app (`donorName`, `donorEmail`, `amount`, `fund`, optional `donorPhone`, `note`) → `{ authorizationUrl, reference }` |
| `GET /api/v1/giving/status/:reference` | Status of a donation |
| `POST /api/v1/payments/verify` | Verify `tx_ref` + `transaction_id` returned by Flutterwave |

Legacy `/api/*` routes (returning raw arrays) are kept for backwards compatibility.

Admins publish dated readings at `/admin` → **Daily Readings**; they appear immediately on `/daily-reading` and in `/api/v1/daily-reading`.

### Daily Reading accounts, subscriptions & offline entitlements

Full contract for the Flutter app: **`MOBILE_APP_INTEGRATION.md`**. Summary:

- Additive Prisma migration `prisma/migrations/20261230000000_daily_reading_app/migration.sql` creates the app auth/subscription tables and seeds the four official plans. It is **pending** whenever the database is unreachable locally; apply `npx prisma migrate deploy` on the host with PostgreSQL access after backing up production.
- Authenticated `/api/v1/app/*` endpoints handle registration/login/refresh/logout, plans, checkout, entitlement, sync, cancellation, and devices. Country/region/currency/amount authorization is always server-side; the client sends only `planCode`.
- Offline entitlements are Ed25519-signed with a server-only private key. Generate keys via `node scripts/generate-entitlement-keys.js`; the Flutter app verifies using `/api/v1/app/entitlement/public-key`.
- `/download` is the official app portal; `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association` are generated from env and return empty documents until real app IDs are configured.
- Admins manage plans, subscriptions, users/devices, country verification, recovery codes, and subscription payments at `/admin`.

### Tests

```bash
node scripts/test-app-integration.js
```

Runs syntax-equivalent integration and unit tests against an in-memory Prisma fake (no live PostgreSQL or Flutterwave credentials required): website/API regression, CORS, well-known link files, giving flow, auth/token rotation/recovery, four exact plans, country eligibility, price manipulation rejection, signed webhook verification/idempotency, renewal/cancellation/refund lifecycle, Ed25519 entitlement signing and offline grace, and device activation/revocation. Live gateway and PostgreSQL migration verification require real credentials and database access and are **not** covered by this suite.

## Where the reusable parts are

- `views/partials/head.ejs`, `views/partials/scripts.ejs` — shared HTML shell
- `views/partials/nav.ejs`, `views/partials/footer.ejs` — shared navigation & footer
- `lib/config.js` — env-driven config shared by views and API
- `lib/data.js` — resilient Prisma access with curated fallback content
- `lib/payments.js` — Flutterwave initialization, verification, and webhook settlement
