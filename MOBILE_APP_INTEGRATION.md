# Daily Reading — Website Backend ↔ Flutter App Integration Contract

> **Subscriptions update:** the app now pays through the website's `/subscribe` page. See `SUBSCRIPTION_INTEGRATION.md`, which takes precedence over checkout details below.

This document reflects the **actual implemented code** in this website project. It is the contract for the separate Daily Reading Flutter application. Anything not implemented is listed in **Outstanding requirements**.

- Base URL (development): `http://localhost:3000`
- API base: `<BASE_URL>/api/v1`
- Mobile API base: `<BASE_URL>/api/v1/app`
- All `/api/v1/*` responses are JSON with `{ "ok": true, "data": ... }` on success and `{ "ok": false, "error": "...", "code": "..." }` on error (existing content/giving routes and webhooks return `{ "ok": false, "error": "..." }` without `code`).
- All `/api/v1/*` routes are CORS-enabled (`API_ALLOWED_ORIGINS`, default `*` in development). Set explicit origins in production.
- Authenticated requests send `Authorization: Bearer <accessToken>` and `Content-Type: application/json`.

## 1. Architecture

| Layer | Files | Responsibility |
| --- | --- | --- |
| Express bootstrap | `server.js` | Raw-body webhook mount first, security headers, sessions, CORS, static files, route mounting, 404/error handling. |
| Web / content APIs | `routes/public.js`, `routes/api.js`, `lib/data.js`, `lib/config.js`, `lib/http.js` | Church site pages, Daily Reading content API, giving API, resilient Prisma + curated fallback. **Unchanged response shapes.** |
| Church giving | `lib/payments.js`, `routes/webhook.js` (donation branch) | One-time donations (`Donation` + `WebhookEvent` tables). Completely separate ledger from subscriptions. |
| App auth | `lib/auth.js`, `routes/app.js` | `AppUser`, opaque rotating `AuthSession` tokens, admin-issued `PasswordResetToken`, server-side country resolution. |
| Subscriptions | `lib/subscriptions.js`, `routes/webhook.js` (subscription branch) | Four plans, checkout, server verification, lifecycle, `Subscription`, `SubscriptionPayment`, `SubscriptionWebhookEvent`. |
| Offline entitlements | `lib/entitlements.js` | Ed25519 signing/verification, entitlement derivation, offline grace evaluation. |
| Deep links / download | `routes/app-pages.js`, `views/pages/app-callback.ejs`, `views/pages/download.ejs` | App Links / Universal Links files, callback fallbacks, official download page. |
| Admin | `routes/admin.js`, `views/pages/admin.ejs`, `public/church.js` | Session-protected management for plans, subscriptions, users/devices, subscription payments. |
| Database | `prisma/schema.prisma`, `prisma/migrations/` | PostgreSQL via Prisma (`DATABASE_URI`). **Pending additive migration:** `20261230000000_daily_reading_app`. |

### Database responsibilities
- Content: `DailyReading`, `Announcement`, `Event`, `Sermon`, `Resource`.
- Church giving (unchanged): `Donation`, `WebhookEvent`.
- App accounts: `AppUser`, `AuthSession`, `PasswordResetToken`, `MobileDevice`.
- App subscriptions: `SubscriptionPlan`, `Subscription`, `SubscriptionPayment`, `SubscriptionWebhookEvent`.

### Separate financial systems
`/api/v1/giving/*`, `/give/*` and the `Donation`/`WebhookEvent` tables are church donations. Subscription payments live only in `SubscriptionPayment`/`Subscription`/`SubscriptionWebhookEvent`. They share only low-level Flutterwave helpers (`flutterwaveRequest`, `verifyTransaction`, `verifyWebhookSignature`, `generateReference`) and the same `FLUTTERWAVE_WEBHOOK_SECRET`.

### Migration status (important)
`prisma/migrations/20261230000000_daily_reading_app/migration.sql` is **additive** (only `CREATE TABLE IF NOT EXISTS`, indexes, foreign keys, and idempotent seeding of the four official plans). It has **NOT been applied** because `DATABASE_URI` currently points to a Supabase pooler tenant/user that the server rejects (see §12). On a host with a working PostgreSQL connection and a fresh backup:

```bash
npx prisma migrate status
npx prisma migrate deploy
npx prisma generate
```

`npx prisma validate` and `npx prisma generate` passed locally against the updated schema.

## 2. Daily Reading content APIs (existing, unchanged)

All return `{ "ok": true, "data": ... }`. Errors: `{ "ok": false, "error": "..." }`.

| Method & path | Query / Body | Response `data` |
| --- | --- | --- |
| `GET /api/v1/health` | — | `{ status:"ok", database:"connected"\|"fallback", paymentMode:"local_test"\|"sandbox"\|"live", timestamp }` |
| `GET /api/v1/config` | — | `publicConfig()` — `site`, `dailyReading` (`appUrl`, `deepLink`, `playStoreUrl`, `appStoreUrl`, `version`), `payments` (`provider`, `mode`, `configured`, `currency`, `minAmount`, `maxAmount`, `webhookPath`), `dailyReadingApp` (`version`, `playStoreUrl`, `appStoreUrl`, `deepLinkConfigured`, `iosExternalCheckoutEnabled`, `offlineGraceHours`, `entitlementSigningConfigured`). No secrets. |
| `GET /api/v1/daily-reading` | `date=YYYY-MM-DD` (defaults to today UTC) | Single reading object: `{ id, readingDate, title, passage, verse, body, prayer, published, isSample, createdAt, updatedAt }`. Falls back to today's published reading or curated sample when unavailable. |
| `GET /api/v1/daily-readings` | `limit` (1–31, default 7) | Array of reading objects (newest first, `isSample` flag). |
| `GET /api/v1/announcements` | — | Array of active `Announcement` rows (max 10, or fallback). |
| `GET /api/v1/events` | `category` (optional, case-insensitive exact match) | Array of `Event` rows (or fallback). |
| `GET /api/v1/sermons` | `category` (optional) | Array of `Sermon` rows (or fallback). |
| `GET /api/v1/resources` | `category` (optional) | Array of `Resource` rows (or fallback). |
| `GET /api/v1/giving/config` | — | Giving `payments` fields + `webhookUrl` + `funds`. **Donations only.** |
| `POST /api/v1/giving/initialize` | body: `donorName`, `donorEmail`, `amount`, `fund`, optional `donorPhone`, `note` | 201 `{ authorizationUrl, reference, amountKobo, fund, mode }` |
| `GET /api/v1/giving/status/:reference` | — | `safeDonation`: `{ reference, amountKobo, amountNaira, currency, fund, donorName, donorEmail, status, createdAt, checkedAt }` |
| `POST /api/v1/payments/verify` | `tx_ref`, optional `transaction_id` | `safeDonation` (donations only; 400 `{ ok:false, error }` when unconfirmed). |

Legacy `/api/daily-reading`, `/api/announcements`, `/api/events`, `/api/sermons`, `/api/resources` still return raw arrays for backwards compatibility.

## 3. Official subscription plans

Seeded by migration and `ensureDefaultPlans()` (creates missing rows only; admin edits are preserved). Four distinct plans, **no discounts, no free trials, no additional plans, no invented premium features**.

| Plan code | Name | Region | Country eligibility | Billing interval | Duration | Currency | Amount (major) | Amount (minor units) |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: |
| `ngn-monthly` | Nigerian Monthly | `NIGERIA` | `NG` | `MONTH` | 1 month | `NGN` | ₦500 | `50000` kobo |
| `ngn-yearly` | Nigerian Yearly | `NIGERIA` | `NG` | `YEAR` | 12 months | `NGN` | ₦5,500 | `550000` kobo |
| `usd-monthly` | International Monthly | `INTERNATIONAL` | `INTERNATIONAL` | `MONTH` | 1 month | `USD` | $10 | `1000` cents |
| `usd-yearly` | International Yearly | `INTERNATIONAL` | `INTERNATIONAL` | `YEAR` | 12 months | `USD` | $110 | `11000` cents |

`GET /api/v1/app/plans` returns each plan as `{ id, code, name, region, countryEligibility, billingInterval, durationMonths, amountMinorUnits, amountMajorUnits, currency, active, sortOrder }`.

### Country-based pricing policy
The backend — never the Flutter app — determines region, plan, currency and price.

- `APP_COUNTRY_POLICY=verified_account` (default): uses `AppUser.countryCode` **only when `countryVerified=true`** (set by admin at `/admin` → **App Users & Devices** → *Verify NG*). Otherwise uses `APP_DEFAULT_COUNTRY` (`NG` by default → NGN pricing).
- `APP_COUNTRY_POLICY=trusted_header`: honours `TRUSTED_COUNTRY_HEADER` (default `CF-IPCountry`) **only when `NODE_ENV=production` behind a trusted CDN/proxy**, falling back to `APP_DEFAULT_COUNTRY`.
- `default_ng` / `default_international`: fixed pricing region via `APP_DEFAULT_COUNTRY`.
- Registration's optional `country` field is **never trusted** for pricing; it is stored as unverified metadata (`countryVerified=false`). No automatic NGN↔USD conversion occurs.
- Checkout rejects any plan whose `region` or `currency` does not match the server-resolved region (`403 PLAN_NOT_ELIGIBLE`). Client-supplied `amount`/`currency` are ignored; `planCode` is the only pricing input.

## 4. Authentication

Opaque bearer tokens (SHA-256 hashes stored in `AuthSession`); no JWT secret required, no password hash returned. Access TTL default 900s (`AUTH_ACCESS_TTL_SECONDS`), refresh TTL default 30 days (`AUTH_REFRESH_TTL_SECONDS`). Rate limit: 15 requests/minute per IP on `register`, `login`, `refresh`, `recovery/redeem`.

| Method & path | Status | Auth | Body | Response `data` |
| --- | ---: | --- | --- | --- |
| `POST /api/v1/app/auth/register` | 201 | none | `name`, `email`, `password` (8–128 chars), optional `country` | `{ user, tokens, country }` |
| `POST /api/v1/app/auth/login` | 200 | none | `email`, `password` | `{ user, tokens, country }` |
| `POST /api/v1/app/auth/refresh` | 200 | none | `refreshToken` | `{ user, tokens, country }` — **rotates** (old refresh token revoked) |
| `POST /api/v1/app/auth/logout` | 200 | Bearer | — | `{ loggedOut: true }` (revokes current session) |
| `GET /api/v1/app/auth/me` | 200 | Bearer | — | `{ user, pricing }` |
| `POST /api/v1/app/auth/password` | 200 | Bearer | `currentPassword`, `newPassword` | `{ passwordChanged: true, sessionsRevoked: true }` |
| `POST /api/v1/app/auth/recovery/redeem` | 200 | none | `recoveryCode`, `newPassword` | `{ passwordReset: true, sessionsRevoked: true }` |

- `tokens`: `{ accessToken, refreshToken, tokenType: "Bearer", expiresIn, refreshExpiresIn }`.
- `user`: `{ id, name, email, countryCode, countryVerified, pricingRegion, status, createdAt }` (`pricingRegion` is `null` until verified).
- `pricing` / `country`: `{ countryCode, region, source }` where `source` is `verified_account`, `trusted_header`, `policy_fallback`, `default_ng`, or `default_international` according to policy.

**Account restoration:** sign in on the new device → `GET /api/v1/app/sync` returns subscriptions, payments, devices and entitlements. Self-service email reset is **not implemented** (no mail provider); an admin issues a one-time recovery code from `/admin` → **App Users & Devices** → *Recovery code* (12 uppercase hex chars, expires in `AUTH_RECOVERY_CODE_TTL_SECONDS`, single use, revokes existing sessions on redemption).

### Error catalogue (`/api/v1/app/*`)

| Status | `code` | Meaning |
| ---: | --- | --- |
| 400 | `INVALID_NAME`, `INVALID_EMAIL`, `INVALID_CREDENTIALS`, `INVALID_PASSWORD`, `INVALID_RECOVERY_CODE`, `INVALID_DEVICE_ID` | Invalid auth input. |
| 400 | `INVALID_PLAN`, `PLAN_UNAVAILABLE`, `INVALID_STATE`, `NO_ACTIVE_SUBSCRIPTION` | Invalid plan or cancellation state. |
| 401 | `UNAUTHENTICATED`, `TOKEN_EXPIRED`, `INVALID_REFRESH_TOKEN`, `INVALID_DEVICE_ACTIVATION` | Missing/expired/revoked credentials or activation token. |
| 403 | `ACCOUNT_SUSPENDED`, `PLAN_NOT_ELIGIBLE`, `IOS_EXTERNAL_PAYMENT_DISABLED`, `DEVICE_REVOKED` | Account, region, iOS gate or device restriction. |
| 404 | `NOT_FOUND` | Subscription, payment or device not found for this account. |
| 409 | `EMAIL_EXISTS`, `DEVICE_CONFLICT` | Duplicate email or installation ID owned by another account. |
| 500 | `INTERNAL_ERROR` | Unhandled server error. |
| 503 | `SERVICE_UNAVAILABLE`, `PAYMENT_NOT_CONFIGURED` | Database timeout or Flutterwave keys missing. |

Webhook errors are `{ "ok": false, "error": "..." }` without `code`: `401 Invalid webhook signature`, `400 Invalid JSON payload`, `404 Unknown payment reference`, `502 Verification unavailable` / `Verification temporarily unavailable`.

## 5. Subscription & device APIs

All require `Authorization: Bearer <accessToken>` unless noted. Rate limits: checkout 15/min, `POST /devices` 30/min.

| Method & path | Status | Body / headers | Response `data` |
| --- | ---: | --- | --- |
| `GET /api/v1/app/plans` | 200 | optional Bearer | `{ plans, pricing, eligiblePlanCodes, currency, authenticated }` (public without Bearer: `pricing:null`, `eligiblePlanCodes:[]`, `currency:null`, `authenticated:false`) |
| `POST /api/v1/app/checkout` | 201 | `planCode`, optional `platform` (`android`\|`ios`) | `{ reference, authorizationUrl, amountMinorUnits, currency, plan, pricing, mode }` |
| `GET /api/v1/app/payment-status/:reference` | 200 | — | Safe `SubscriptionPayment`: `{ id, reference, amountMinorUnits, currency, status, verificationStatus, failureReason, paidAt, createdAt, planCode }` (owner only) |
| `GET /api/v1/app/entitlement` | 200 | — | Authoritative entitlement + signed offline entitlement (see §7) |
| `GET /api/v1/app/sync` | 200 | optional `X-Device-Installation-Id` + `X-Device-Activation` | `{ entitlement, subscriptions, payments, devices, serverTime }` |
| `POST /api/v1/app/subscriptions/:reference/cancel` | 200 | — | `{ subscription, entitlement }` — cancels at paid expiry; access continues until `expiresAt` |
| `POST /api/v1/app/devices` | 201 | `installationId` (8–128 of `[A-Za-z0-9._:-]`), optional `platform` (`android`\|`ios`\|`web`), `label` | `{ device, activationToken }` — token returned **once**, store securely on device |
| `GET /api/v1/app/devices` | 200 | — | `{ devices }` |
| `DELETE /api/v1/app/devices/:id` | 200 | — | `{ device }` — revokes device and bound sessions |
| `GET /api/v1/app/entitlement/public-key` | 200 | none | `{ configured, algorithm, activeKid, publicKeyPem, verificationKeys }` |

- `GET /sync` `subscriptions` entries are `safeSubscription`: `{ id, status, planCode, planName, billingInterval, durationMonths, provider, reference, providerTransactionId, amountMinorUnits, currency, startsAt, expiresAt, cancelledAt, revokedAt, reason, createdAt }`. `payments` are `safePayment` (above). `devices` are `safeDevice`: `{ id, installationId, label, platform, active, lastSeenAt, revokedAt, createdAt }`. Timestamps are ISO-8601 strings or `null`.
- **Device activation nuance:** the activation check on `/sync` runs **only when BOTH** `X-Device-Installation-Id` and `X-Device-Activation` are present. If both are sent, the device must be active and the token must match the stored SHA-256 hash (`403 DEVICE_REVOKED` / `401 INVALID_DEVICE_ACTIVATION`). Re-registering the same `installationId` rotates `activationToken`.
- **Renewal:** manually purchase any eligible plan again via `POST /checkout`. No automatic recurring billing is configured. Renewals stack from the latest active/cancelled period's `expiresAt` so no paid time is lost or duplicated.
- **Device limits:** no arbitrary device limit is imposed; policy is undefined until established. Device ID alone is **never** an identity credential; all device endpoints require a valid user access token.
- `GET /entitlement/public-key`: `configured` is `false` and `publicKeyPem` is `null` until `ENTITLEMENT_PRIVATE_KEY` is set; `activeKid` echoes `ENTITLEMENT_KEY_ID`; `verificationKeys` contains retired public keys plus the active key when configured.

`GET /api/v1/app/entitlement` `data` (also embedded as `entitlement` in `/sync` and `/subscriptions/:reference/cancel`):

```json
{
  "status": "ACTIVE",
  "premiumAccess": true,
  "currentPlan": { "id": 1, "code": "ngn-monthly", "name": "Nigerian Monthly", "region": "NIGERIA", "countryEligibility": "NG", "billingInterval": "MONTH", "durationMonths": 1, "amountMinorUnits": 50000, "amountMajorUnits": 500, "currency": "NGN", "active": true, "sortOrder": 1 },
  "currency": "NGN",
  "amountMinorUnits": 50000,
  "startsAt": "2026-12-30T10:00:00.000Z",
  "expiresAt": "2027-01-30T10:00:00.000Z",
  "features": [],
  "onlineEntitlementStatus": "ACTIVE",
  "offlineEntitlement": {
    "token": "<base64url(payloadJSON)>.<base64url(Ed25519 signature)>",
    "algorithm": "Ed25519",
    "kid": "dr-key-1",
    "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
    "verificationKeys": [{ "kid": "dr-key-1", "publicKeyPem": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n" }],
    "issuedAt": 1798600000,
    "expiresAt": 1798686400,
    "subscriptionExpiresAt": 1801288000,
    "graceHours": 24
  },
  "offlineVerificationConfigured": true,
  "offlineGraceHours": 24,
  "pricing": { "countryCode": "NG", "region": "NIGERIA", "source": "verified_account" },
  "serverTime": "2026-12-30T10:00:00.000Z"
}
```

`currentPlan`, `currency`, `amountMinorUnits`, `startsAt`, and `expiresAt` are `null` when there is no current period. `offlineEntitlement` is `null` when `ENTITLEMENT_PRIVATE_KEY` is not configured (`offlineVerificationConfigured: false`).

### Subscription state machine
```
PENDING ──(verified charge.completed)──▶ ACTIVE
PENDING ──(charge.failed / cancelled / mismatch)──▶ [payment FAILED; subscription remains PENDING with reason]
ACTIVE ──(now > expiresAt)──▶ EXPIRED (derived)
ACTIVE ──(user cancel)──▶ CANCELLED (premium access continues until expiresAt)
CANCELLED ──(now > expiresAt)──▶ EXPIRED (derived)
ACTIVE / CANCELLED ──(refund.completed)──▶ REFUNDED (revoked immediately)
ACTIVE / CANCELLED ──(chargeback.completed)──▶ CHARGEBACK (revoked immediately)
ACTIVE / PENDING ──(admin revoke)──▶ REVOKED (revoked immediately)
```
Each verified payment reference is unique (`Subscription.providerPaymentReference`, `SubscriptionPayment.reference`) and every webhook carries a unique `SubscriptionWebhookEvent.eventId`, so replays/duplicates never create duplicate subscriptions or extend periods. A revoked/refunded/chargeback subscription is never re-activated by a replayed `charge.completed`.

Entitlement `status` values returned by `/entitlement` and `/sync`: `FREE`, `PENDING_PAYMENT`, `ACTIVE`, `CANCELLED_PENDING_EXPIRY` (premium until expiry), `EXPIRED`, `REVOKED`. `features` is always `[]`.

## 6. Payment integration

1. App calls `POST /api/v1/app/checkout` with `planCode` only (optionally `platform`).
2. Backend authenticates, resolves pricing region, loads active plan, creates `Subscription(PENDING)` + `SubscriptionPayment(PENDING)` with unique `DRSUB-...` `tx_ref`, and calls Flutterwave v3 `POST /v3/payments`.
3. App opens `authorizationUrl` in the system browser (Chrome Custom Tabs / ASWebAuthenticationSession).
4. Flutterwave posts to `<BASE_URL>/give/webhook` (shared URL; dispatches `DRSUB` references to the subscription ledger) or `<BASE_URL>/api/v1/app/payments/webhook` (subscription-only). Signature `verif-hash` (or `x-flutterwave-signature`) is checked in constant time against `FLUTTERWAVE_WEBHOOK_SECRET`; raw body is captured before `express.json()`.
5. On `charge.completed`, backend independently calls `GET /v3/transactions/:id/verify` and merges that authoritative response over the webhook data; `settlePayment()` then checks `tx_ref`, `amount` (converted to minor units), `currency`, `status === "successful"`, and customer email against the stored payment before setting `ACTIVE`. (Amount/currency mismatch checks run on the fields returned by Flutterwave's verify API.)
6. Flutterwave redirects to `<BASE_URL>/app/payment-success?reference=...&transaction_id=...`; that page re-verifies server-side and returns the user to the app via deep link. **The redirect never grants access.**
7. App calls `GET /api/v1/app/sync` or `/entitlement` to obtain the verified entitlement.

`FLUTTERWAVE_ENV=local_test` uses `/api/v1/app/mock-checkout` and a locally signed `/api/v1/app/mock-webhook` (no real money, requires reachable DB). Sandbox/live require `FLUTTERWAVE_SECRET_KEY` and `FLUTTERWAVE_WEBHOOK_SECRET`.

## 7. Offline entitlement verification (Flutter implementation spec)

The authoritative check is always `GET /api/v1/app/entitlement` or `/sync` when online. Offline, Flutter stores the **signed token** (plus `lastSyncAt`) and reproduces the verification below. Do **not** store a local Boolean as proof of premium access. Reference implementation: `lib/entitlements.js` (`verifyEntitlement()` and `validateOfflineAccess()`).

### 7.1 Ed25519 signature format and exact signed bytes

- Token: `<payloadB64>.<signatureB64>` — exactly two segments separated by one `.`.
- `payloadB64` = RFC 4648 **base64url without padding** of the UTF-8 bytes of `JSON.stringify(payload)` (compact JSON, insertion order as produced by `buildOfflinePayload`).
- `signatureB64` = RFC 4648 **base64url without padding** of the **64-byte raw Ed25519 signature**.
- Signed message = the **exact ASCII bytes of `payloadB64`** (the first token segment as transmitted). Ed25519 signs the raw message directly (`crypto.sign(null, Buffer.from(payloadB64, "ascii"), privateKey)`), **no pre-hashing**, no JWT header segment.
- Verify with standard Ed25519 (`ed25519_verify(publicKey, signatureBytes, asciiBytes(payloadB64))`). Reject if the signature is not 64 bytes or verification fails. **Never parse, act on, or cache any claim before signature verification succeeds.**

### 7.2 Public-key format, key identifier and rotation

- `GET /api/v1/app/entitlement/public-key` returns `{ configured: bool, algorithm: "Ed25519", activeKid: string, publicKeyPem: string|null, verificationKeys: [{ kid: string, publicKeyPem: string }] }`.
- `publicKeyPem` is an **SPKI PEM** (`-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----`) Ed25519 public key. Retired keys are included in `verificationKeys` during rotation.
- Select the verifying key by exact string match of the payload's `kid` against your trusted `verificationKeys` map. Reject unknown `kid`. Only Ed25519 keys are valid.
- Pin/refresh the key map at app launch and on `/sync`; do not accept a key supplied inside an unverified token.
- `ENTITLEMENT_PRIVATE_KEY` is server-only and never returned by any API. Generate with `node scripts/generate-entitlement-keys.js`.

### 7.3 Claim validation (all required after signature verification)

All checks below must pass on the authenticated payload. Reject on any failure.

| Claim | Requirement |
| --- | --- |
| `typ` | Exactly `"daily-reading-entitlement/v1"` |
| `alg` | Exactly `"Ed25519"` |
| `iss` | Exactly `"hmagbc-daily-reading"` |
| `kid` | Non-empty string, present in trusted verification keys |
| `sub` | Positive safe integer = `AppUser.id`; offline token must belong to the currently signed-in account |
| `iat`, `nbf`, `exp`, `subscriptionExpiresAt`, `graceHours` | Required non-negative **safe integer** seconds since Unix epoch (reject strings, floats, `NaN`, `Infinity`, `null`, missing) |
| Ordering | `iat <= nbf <= exp`; if `premium === true`, `subscriptionExpiresAt >= iat` |
| `status` | One of `FREE`, `PENDING_PAYMENT`, `ACTIVE`, `CANCELLED_PENDING_EXPIRY`, `EXPIRED`, `REVOKED` |
| `premium` | Boolean; must equal (`status` in `{ACTIVE, CANCELLED_PENDING_EXPIRY}`) |
| `features` | Array of strings (currently always `[]`; no premium feature list invented) |
| Optional metadata | `sid` positive safe int, `email` string, `planCode` string, `billingInterval` string, `durationMonths` positive safe int, `currency` string, `amountMinorUnits` positive safe int, `lastSyncAt` non-negative safe int, `nonce` string — validate types when present (`null` allowed for `sid`/`planCode`/etc. when no subscription) |

**Temporal and status checks in security order:**

1. **Revocation is absolute:** if `status` is `REVOKED`, `REFUNDED`, or `CHARGEBACK`, deny immediately (no offline grace).
2. **Not yet valid:** if `now + 60 < iat` or `now + 60 < nbf`, deny (`NOT_YET_VALID`). **Clock-skew tolerance is +60 seconds on `iat`/`nbf` only.**
3. **Paid subscription expiry:** if `now > subscriptionExpiresAt`, deny (`SUBSCRIPTION_EXPIRED`). No skew or grace is applied to this bound.
4. **Token expiry:** if `now > exp`, the token is `TOKEN_EXPIRED` — proceed **only** to the offline grace check in §7.5.
5. Otherwise, access is allowed iff `premium === true` (`SIGNED_VALID`), else `FREE`.

`now` must be integer Unix seconds (device clock); reject non-finite values.

### 7.4 Issuer time bounds

- `subscriptionExpiresAt` = `floor(Subscription.expiresAt / 1000)`, or `nowSec` when there is no active period.
- `iat = nbf = nowSec`, `lastSyncAt = nowSec`, `nonce` = 16 hex chars.
- `exp = min(max(subscriptionExpiresAt, nowSec), nowSec + ENTITLEMENT_TOKEN_TTL_SECONDS)` (default TTL 86400s). This keeps `exp >= iat`; a non-premium/expired token is therefore well-formed and rejected by the temporal rules above.
- `graceHours` = `OFFLINE_GRACE_HOURS` (default `24`).

### 7.5 Offline grace-period calculation

Grace applies **only** when steps 1–3 above passed and step 4 returned `TOKEN_EXPIRED` (i.e. signature and all claims validated, `now <= subscriptionExpiresAt`, `premium === true`, not revoked):

1. `serverCapHours` = `dailyReadingApp.offlineGraceHours` from `GET /api/v1/config` (server `OFFLINE_GRACE_HOURS`).
2. `effectiveHours = min(payload.graceHours, serverCapHours)` (if an optional local override exists, it can only **reduce** this; never extend beyond either cap).
3. Allow `OFFLINE_GRACE` while `now <= payload.exp + effectiveHours * 3600`; otherwise deny `OFFLINE_GRACE_EXPIRED`.
4. **Hard upper bound:** if `now > payload.subscriptionExpiresAt`, always deny `SUBSCRIPTION_EXPIRED` — grace can never extend a paid subscription.

When connectivity returns, call `/sync` immediately; a revoked, refunded, chargeback, or cancelled-then-expired state takes effect at once and the cached token must be discarded. Renewal issues a new token with a new `sid` and `subscriptionExpiresAt`.

### 7.6 Language-independent verification pseudocode

```text
verifyOffline(token, nowSec, trustedKeysByKid, serverCapHours, accountId):
  # 1. Envelope and signature FIRST — no claim is trusted yet
  if token is not string or count(token.split(".")) != 2: return DENY("MALFORMED")
  payloadB64, sigB64 = token.split(".")
  if payloadB64 or sigB64 not strict base64url (A-Z a-z 0-9 - _): return DENY("MALFORMED")
  payload = parse_json(utf8_decode(base64url_decode(payloadB64)))
  if payload is not object or payload.typ != "daily-reading-entitlement/v1" \
     or payload.alg != "Ed25519" or payload.kid is not non_empty_string:
       return DENY("UNSUPPORTED_PAYLOAD")
  if payload.kid not in trustedKeysByKid: return DENY("UNKNOWN_KEY")
  sig = base64url_decode(sigB64)
  if len(sig) != 64: return DENY("INVALID_SIGNATURE")
  if not ed25519_verify(trustedKeysByKid[payload.kid], sig, ascii_bytes(payloadB64)):
       return DENY("INVALID_SIGNATURE")   # do NOT return payload

  # 2. Full claim structure, types, and consistency
  if nowSec is not safe_integer: return DENY("INVALID_TIME")
  if payload.iss != "hmagbc-daily-reading": return DENY("INVALID_CLAIMS")
  if payload.sub is not safe_integer or payload.sub <= 0 or payload.sub != accountId:
       return DENY("INVALID_CLAIMS")
  for k in ["iat","nbf","exp","subscriptionExpiresAt","graceHours"]:
       if payload[k] is not safe_integer or payload[k] < 0: return DENY("INVALID_CLAIMS")
  if payload.iat > payload.nbf or payload.nbf > payload.exp: return DENY("INVALID_CLAIMS")
  if payload.status not in KNOWN_STATUSES or payload.premium is not bool: return DENY("INVALID_CLAIMS")
  if payload.premium != (payload.status in {"ACTIVE","CANCELLED_PENDING_EXPIRY"}):
       return DENY("INVALID_CLAIMS")
  if payload.premium and payload.subscriptionExpiresAt < payload.iat: return DENY("INVALID_CLAIMS")
  if payload.features is not array of strings: return DENY("INVALID_CLAIMS")
  validate_optional_metadata_types(payload)  # see §7.3 table

  # 3. Revocation, future-dated, paid expiry, then token expiry
  if payload.status in {"REVOKED","REFUNDED","CHARGEBACK"}: return DENY("REVOKED")
  if nowSec + 60 < payload.iat or nowSec + 60 < payload.nbf: return DENY("NOT_YET_VALID")
  if nowSec > payload.subscriptionExpiresAt: return DENY("SUBSCRIPTION_EXPIRED")
  if nowSec <= payload.exp:
       return ALLOW("SIGNED_VALID") if payload.premium else DENY("FREE")

  # 4. Bounded offline grace (only after passing all of the above)
  effectiveHours = min(payload.graceHours, serverCapHours)
  if nowSec <= payload.exp + effectiveHours * 3600:
       return ALLOW("OFFLINE_GRACE")
  return DENY("OFFLINE_GRACE_EXPIRED")
```

### 7.7 Example payload (placeholder values — illustrative only, NOT a signed token)

```json
{
  "typ": "daily-reading-entitlement/v1",
  "alg": "Ed25519",
  "kid": "dr-key-1",
  "iss": "hmagbc-daily-reading",
  "sub": 101,
  "email": "member@example.com",
  "sid": 204,
  "planCode": "ngn-monthly",
  "billingInterval": "MONTH",
  "durationMonths": 1,
  "currency": "NGN",
  "amountMinorUnits": 50000,
  "status": "ACTIVE",
  "premium": true,
  "features": [],
  "iat": 1798600000,
  "nbf": 1798600000,
  "exp": 1798686400,
  "subscriptionExpiresAt": 1801288000,
  "graceHours": 24,
  "lastSyncAt": 1798600000,
  "nonce": "0123456789abcdef"
}
```

## 8. Deep linking

Callback routes (`routes/app-pages.js`, `views/pages/app-callback.ejs`):
- `GET /app/payment-success` — accepts `reference` (or `tx_ref`) and `transaction_id`; when both are present (or in `local_test`), re-verifies server-side. A `reference` without `transaction_id` outside `local_test` returns HTTP 400 with an invalid-callback page. Without a `reference`, it renders the fallback page with no verification.
- `GET /app/payment-cancelled`
- `GET /app/payment-failed`
- `GET /app/activate`

Each renders a fallback page with *Open in Daily Reading App* (only when `DAILY_READING_DEEP_LINK` is configured) and *Get the App* → `/download`. Deep link target is built as `DAILY_READING_DEEP_LINK` + `/<outcome>?reference=...` when the value contains `<scheme>://` (trailing slashes stripped before appending `/`), otherwise `<value><outcome>?reference=...`. Configure with a scheme or HTTPS host that matches your Flutter route handlers. **Deep links never grant premium access.**

Association files (dynamically generated from env; **no values invented**):
- `GET /.well-known/assetlinks.json` — `[]` with `X-App-Links-Status: unconfigured` until `ANDROID_PACKAGE_NAME` and `ANDROID_SHA256_FINGERPRINTS` are set; otherwise the Android App Links statement with `sha256_cert_fingerprints`.
- `GET /.well-known/apple-app-site-association` — `{}` with `X-App-Links-Status: unconfigured` until `IOS_BUNDLE_ID` and `IOS_TEAM_ID` are set; otherwise `{ applinks: { apps: [], details: [{ appID: "<TEAM_ID>.<BUNDLE_ID>", paths: ["/app/*"] }] } }`.

Official download portal: `GET /download` shows configured store links only; otherwise "not yet configured" with no fabricated URLs or published status.

## 9. App configuration

Recommended Flutter packages: `http` or `dio`, `shared_preferences` or `flutter_secure_storage`, `url_launcher` (or `flutter_inappwebview`/`webview_flutter`), `pointycastle` / `cryptography` for Ed25519 verification.

Required client configuration:
- Base API URL (`<APP_BASE_URL>/api/v1`).
- `Authorization: Bearer <accessToken>` on authenticated requests; `Content-Type: application/json`; `X-Device-Installation-Id` and `X-Device-Activation` on `/sync` **together** if device activation tokens are used.
- Allowed CORS origin registered via `API_ALLOWED_ORIGINS` for web builds.
- Ed25519 public key fetched from `/api/v1/app/entitlement/public-key` (or pinned per `kid`) and `offlineGraceHours` from `/api/v1/config`.
- Deep link scheme/host matching `DAILY_READING_DEEP_LINK` and well-known association files.
- Android `intent-filter` (`autoVerify="true"`) and iOS Associated Domains (`applinks:<domain>`) configured in the Flutter project (not modified here).

## 10. iOS App Store payment compliance (current official guidance)

Sources checked: [Apple App Review Guidelines §3.1.1, 3.1.1(a), 3.1.2, 3.1.3](https://developer.apple.com/app-store/review/guidelines/) (last updated 16 Oct 2026), [External Purchase](https://developer.apple.com/documentation/storekit/external-purchase.md), [Payment options on the App Store in the EU](https://developer.apple.com/support/payment-options-on-the-app-store-in-the-eu/), [Distributing "reader" apps](https://developer.apple.com/support/reader-apps/).

Findings:
1. **Digital subscription subject to IAP**: Daily Reading unlocks paid digital content inside the iOS app. Under Guideline 3.1.1, Apple requires In-App Purchase for unlocking digital content/subscriptions unless a specific exception or entitlement applies.
2. **External links / other purchase methods**: Under 3.1.1(a), developers may apply for StoreKit External Purchase Link Entitlements in specific regions; **the United States storefront does not require those entitlements** for external purchase links/calls-to-action. In all other storefronts (except US), apps and metadata may not include buttons/links/CTAs directing users to other purchasing mechanisms unless the applicable entitlement applies.
3. **EU**: Since 1 Oct 2026, EU distribution allows Apple IAP, alternative in-app payment processing, and/or out-of-app offers, subject to the StoreKit External Purchases or Offers Entitlement, `ExternalPurchaseCustomLink` disclosure sheet/tokens, and server-side reporting via the External Purchase Server API; IAP must be displayed at least as prominently where both are offered. Choice must be maintained for 12 months.
4. **Reader apps (3.1.3(a))**: Apps primarily providing previously purchased/read content (books, magazines, newspapers, audio, video) may apply for the External Link Account Entitlement for account creation/management links on their own website; compliance depends on qualifying app type and region.
5. **Required decision**: Because this is a digital Bible reading/devotional subscription, the Android Flutterwave checkout **cannot be assumed compliant on iOS**. A separate iOS purchase implementation (Apple IAP with server-side receipt verification, or an approved external-purchase entitlement flow) may be required. If both payment methods are supported, reconcile them in `Subscription`/`SubscriptionPayment` by provider + provider transaction ID with one entitlement derived per `AppUser`; the `provider` field is already provider-agnostic.

**Implemented safety gate:** `IOS_EXTERNAL_PAYMENT_ENABLED=false` by default. `POST /api/v1/app/checkout` with `platform: "ios"` returns `403 IOS_EXTERNAL_PAYMENT_DISABLED` in sandbox/live until you explicitly set it to `true` after making the compliance decision. (`local_test` bypasses this gate.)

## 11. Exact values still required from the Flutter / deployment side

Do not invent or guess any of these:

| Value | Env variable(s) | Used for |
| --- | --- | --- |
| Android application ID (package name) | `ANDROID_PACKAGE_NAME` | `/.well-known/assetlinks.json` |
| Android SHA-256 signing certificate fingerprint(s) | `ANDROID_SHA256_FINGERPRINTS` (comma-separated; `SHA256:` prefix optional) | Android App Links verification |
| iOS bundle identifier | `IOS_BUNDLE_ID` | `/.well-known/apple-app-site-association` |
| Apple Team ID | `IOS_TEAM_ID` | iOS Universal Links `appID` |
| Production API domain (HTTPS) | `APP_BASE_URL` | Checkout `redirect_url`, webhook URL, absolute links |
| Deep link scheme / universal-link host | `DAILY_READING_DEEP_LINK` | Callback → app return |
| Android download URL (Google Play) | `DAILY_READING_PLAY_STORE_URL` | `/download` and `/api/v1/config` |
| iOS App Store URL (when available) | `DAILY_READING_APP_STORE_URL` | `/download` and `/api/v1/config` |
| App version (optional) | `DAILY_READING_VERSION` | `/download` and `/api/v1/config` |

## 12. Database readiness findings

- `DATABASE_URI` is set and syntactically valid: `postgresql://postgres.<project-ref>:<password>@aws-0-eu-west-1.pooler.supabase.com:6543/postgres` (credentials not shown here).
- DNS resolves (`aws-0-eu-west-1.pooler.supabase.com` → `34.241.16.247`); TCP connections to ports **6543** and **5432** both succeed. The host is reachable — this is **not** a network outage.
- `npx prisma migrate status` fails with `FATAL: (ENOTFOUND) tenant/user postgres.<project-ref> not found`, i.e. the Supabase pooler does not recognize that project ref/tenant or password. Until corrected, the database is unavailable and `npx prisma migrate deploy` cannot run.
- Migration compatibility verified offline: `npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` matches the combined existing migrations (`20260517213021_init`, `20261228000000_app_integrations`, `20261230000000_daily_reading_app`). `20261230000000_daily_reading_app` is strictly additive — 8 new `App*` / `Subscription*` / `MobileDevice` / `AuthSession` / `PasswordResetToken` tables, their indexes and FKs, plus idempotent four-plan seeding with `ON CONFLICT ("code") DO NOTHING`. No `DROP`, `ALTER COLUMN`, or `DELETE` statements; content and `Donation`/`WebhookEvent` tables are untouched.
- FK constraints use plain `ALTER TABLE ... ADD CONSTRAINT` (no `IF NOT EXISTS`), so do not re-run the SQL file manually on a database that already has those constraints; `prisma migrate deploy` handles tracking via `_prisma_migrations`.

**Before running `npx prisma migrate deploy`:** take a production backup, replace `DATABASE_URI` with the correct Supabase **session/direct** connection string (verify the project ref and password in the Supabase dashboard; transaction pooler port 6543 can reject DDL/migrations), confirm `npx prisma migrate status` succeeds, then run `npx prisma migrate deploy` and `npx prisma generate`.

## 13. Outstanding requirements

**Your input / decisions**
- Choice of iOS payment implementation (IAP vs approved external purchase entitlement) and target storefronts.
- Pricing-country verification workflow (admin-verify each account, or trusted CDN header in production).
- Password recovery delivery method (currently admin-issued one-time code; no email service).
- Device-limit policy (currently unlimited).
- Premium feature list (currently `[]`; no features invented).

**Flutter project information needed**
- Android `package_name` + SHA-256 signing certificate fingerprint(s) → `ANDROID_PACKAGE_NAME`, `ANDROID_SHA256_FINGERPRINTS`.
- iOS `bundle_id` + Apple Team ID → `IOS_BUNDLE_ID`, `IOS_TEAM_ID`.
- Deep link scheme/host → `DAILY_READING_DEEP_LINK`.
- Production API domain → `APP_BASE_URL`; Android download URL → `DAILY_READING_PLAY_STORE_URL`; iOS App Store URL → `DAILY_READING_APP_STORE_URL`.

**Credentials & deployment**
- Correct `DATABASE_URI`; apply `npx prisma migrate deploy` after backup (pending).
- `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_WEBHOOK_SECRET` (sandbox then live), and Flutterwave dashboard webhook URL `<APP_BASE_URL>/give/webhook`.
- `ENTITLEMENT_PRIVATE_KEY` (generated by `scripts/generate-entitlement-keys.js`), `ENTITLEMENT_KEY_ID`, optional `ENTITLEMENT_PUBLIC_KEYS`.
- Production `APP_BASE_URL` (HTTPS), `API_ALLOWED_ORIGINS`, `SESSION_SECRET`, `NODE_ENV=production`.
- Publish app on Google Play / Apple App Store before setting store URLs. Until set, `/download` shows "not yet configured" and no fabricated links.
