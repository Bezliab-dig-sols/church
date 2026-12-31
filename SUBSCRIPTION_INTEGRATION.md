# Daily Reading app + church website: subscriptions

The same copy of this file is in both projects. "Website" is `hmagbc`, "app" is `DSG2`.

## 1. How it works

1. The member signs in inside the app with their Daily Reading account. It is the same account the website uses.
2. They tap a plan. The app calls `POST /api/v1/app/web-session` with its access token.
3. The website returns `https://<site>/subscribe/start#t=<token>`. The token is random, single-use, lasts 180 seconds and is stored only as a hash. It sits after `#`, so it is not sent in the request URL or written to server logs.
4. The browser posts the token to `/subscribe/handoff`, which swaps it for a 30-minute HttpOnly cookie limited to `/subscribe`.
5. The page shows the account name and email, the existing plans with the chosen one preselected, and **Continue to payment**.
6. The website creates the payment with a unique reference and redirects to Flutterwave.
7. Flutterwave returns to `/app/payment-success`. The website **verifies with Flutterwave server-side** (amount, currency, reference, customer) and only then records the subscription. Webhooks do the same independently.
8. The return page opens the app (`dailyreading://payment-success`, or an Android intent link).
9. The link unlocks nothing by itself. The app fetches `/api/v1/app/sync` with its own token and unlocks only what the server reports.

| Situation | Behaviour |
| --- | --- |
| Cancel or fail | Nothing unlocks; the page offers to try again. |
| Browser closed, or paid without returning | The webhook activates it. The app rechecks on resume and launch, and the server re-verifies recent pending payments with Flutterwave. |
| App not installed or link does not open | The page offers the download and says to open the app. |
| Already subscribed | The app does not send them to pay again; the website shows the expiry date, with early renewal as an explicit choice that adds time. |
| Website opened directly | The member signs in with their app account, so the purchase attaches to that account. |
| Offline | A signed entitlement is checked on the device, with expiry and a clock-rollback guard. |

There is no automatic renewal. That matches the existing one-off payment system.

### Offline window

With default settings a subscriber can stay offline for about **48 hours** (24 h token + 24 h grace) before the app must reconnect. For an offline reading app you may want longer: raise `ENTITLEMENT_TOKEN_TTL_SECONDS` and `OFFLINE_GRACE_HOURS`. The trade-off is that a refund takes longer to reach an offline phone. The token never runs past the subscription's expiry plus the grace period.

## 2. API endpoints used

JSON endpoints are under `/api/v1/app` and reply `{ok:true,data}` or `{ok:false,error,code}`. "Bearer" means `Authorization: Bearer <accessToken>`.

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `POST /auth/register`, `/auth/login`, `/auth/refresh` | none | Accounts and tokens (existing) |
| `GET /plans` | optional | Plans and eligible plan codes (existing) |
| **`POST /web-session`** | Bearer | New. Body `{planCode?, platform}`; returns `201 {url, expiresIn}` |
| `POST /checkout` | Bearer | Existing direct checkout. Kept; the updated app no longer calls it |
| `GET /payment-status/:reference` | Bearer, owner only | Status; re-verifies a pending payment |
| `GET /entitlement`, `GET /sync` | Bearer | Authoritative access; now reconcile recent pending payments |
| `POST /subscriptions/:reference/cancel` | Bearer | Existing |
| `POST /payments/webhook` | `verif-hash` | Existing subscription webhook |

Website pages (form posts, same-origin only, rate limited):

| Path | Purpose |
| --- | --- |
| `GET /subscribe` | Plans; sign-in if there is no session |
| `GET /subscribe/start` | Receives the one-time token from the URL fragment |
| `POST /subscribe/handoff`, `/login`, `/logout`, `/checkout` | Token exchange, sign-in, sign-out, start payment (CSRF token) |
| `GET /app/payment-success` | Verified result: success, pending, cancelled or failed |
| `GET /app/payment-cancelled`, `/app/payment-failed`, `/app/activate` | Return pages |
| `POST /give/webhook` | Shared webhook for donations and subscriptions |

## 3. Database migration

One new migration, additive only: `prisma/migrations/20261231000000_web_checkout/migration.sql` (table for one-time and browser checkout sessions). No existing column is changed.

Back up the database, then:

```bash
npx prisma migrate status
npx prisma migrate deploy
```

If `status` shows the earlier migrations as unapplied although their tables exist (the database was made with `db push`), baseline them with `npx prisma migrate resolve --applied <name>` before deploying.

## 4. Environment variables (website)

`.env.example` lists them all. Set real values in your host's settings, never in code.

| Variable | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `SESSION_SECRET` | Long random string |
| `DATABASE_URI` | PostgreSQL connection string |
| `APP_BASE_URL` | `https://your-domain` (required for correct return links) |
| `FLUTTERWAVE_ENV` | `sandbox` while testing, `live` in production. Never `local_test` on a public server |
| `FLUTTERWAVE_SECRET_KEY` | Test or live secret key |
| `FLUTTERWAVE_WEBHOOK_SECRET` | Same value as the dashboard's secret hash |
| `ENTITLEMENT_PRIVATE_KEY` | From `node scripts/generate-entitlement-keys.js`. Without it there is no offline premium |
| `ENTITLEMENT_KEY_ID` | Default `dr-key-1` |
| `ANDROID_PACKAGE_NAME` | `com.bezliab.daily_readings_reminder` |
| `ANDROID_SHA256_FINGERPRINTS` | Release certificate fingerprint |
| `DAILY_READING_APK_URL` | New, optional. HTTPS link to the signed APK on `/download` |
| `DAILY_READING_DEEP_LINK` | Optional; default `dailyreading://` |
| `ENTITLEMENT_TOKEN_TTL_SECONDS`, `OFFLINE_GRACE_HOURS` | Optional; offline window |

The app holds no secrets. Build settings are in section 7.

## 5. Flutterwave setup

1. In the dashboard, copy the **secret key** (test first) into `FLUTTERWAVE_SECRET_KEY`.
2. Under Webhooks set the URL to `https://your-domain/give/webhook` (it handles donations and subscriptions).
3. Set a long random **secret hash** and put the same value in `FLUTTERWAVE_WEBHOOK_SECRET`.
4. Pay once with a test card from Flutterwave's developer documentation and confirm the webhook shows as delivered.
5. Switch to the live key and `FLUTTERWAVE_ENV=live`, then make one small real payment.

One code change affects donations too: the API host is now `https://api.flutterwave.com` in every mode (test or live is decided by the key).

## 6. Deploy the website

1. Back up the database.
2. Set the variables in section 4.
3. `npm ci` (runs `prisma generate`), then `npm test`.
4. `npx prisma migrate deploy`.
5. Deploy (`vercel --prod` with the included `vercel.json`, or `npm start` behind HTTPS).
6. Check `/subscribe`, `/download` and `/.well-known/assetlinks.json`.

Keep the legacy PHP `server/` folder in the app project undeployed.

## 7. Build the app and configure deep links

Needs Flutter 3.47.0 or newer (from `pubspec.lock`).

1. Create a release keystore and `signing/key.properties` (see `SETUP_GUIDE.md`, signing section). Without it the release build is signed with debug keys.
2. Run `./setup_native.sh` (Windows: `.\setup_native.ps1`). This replaces `android/`.
3. Build:

```bash
export APP_LINK_HOST=your-domain          # PowerShell: $env:APP_LINK_HOST="your-domain"
flutter test
flutter build apk --release \
  --dart-define=APP_BASE_URL=https://your-domain \
  --dart-define=DEEP_LINK_HOST=your-domain
```

4. Get the fingerprint with `keytool -list -v -keystore your.jks -alias your-alias`, put the SHA-256 line in `ANDROID_SHA256_FINGERPRINTS`, and redeploy the website.
5. Install, then check verification: `adb shell pm get-app-links com.bezliab.daily_readings_reminder` should show `verified`.
6. Test a link: `adb shell am start -a android.intent.action.VIEW -d "dailyreading://payment-success" com.bezliab.daily_readings_reminder`.

`APP_LINK_HOST` and `DEEP_LINK_HOST` are host names only, without `https://`. The custom scheme works without verification; verified App Links are an addition.

**iOS:** the project is Android-only. iOS was not built or tested, Universal Links are not configured in the iOS project, and the server keeps external iOS checkout off (`IOS_EXTERNAL_PAYMENT_ENABLED=false`) pending an Apple policy decision.

## 8. Testing

Automated: `npm test` (website), `flutter analyze && flutter test` (app).

Without real money, on a private machine only: set `FLUTTERWAVE_ENV=local_test`.

On a real phone, against a staging site with a test key:

| # | Do | Expect |
| --- | --- | --- |
| 1 | New account, subscribe | Page shows that account; app opens; premium unlocked |
| 2 | Existing account, subscribe | Same, with no second account |
| 3 | Each plan | Chosen plan preselected; correct expiry |
| 4 | Declined test card | Locked; retry offered |
| 5 | Cancel at Flutterwave | Locked |
| 6 | Close browser before paying, reopen app | Locked |
| 7 | Pay, close browser before return, open app later | Unlocks |
| 8 | Open `dailyreading://payment-success` without paying | Stays locked |
| 9 | Subscribe again while active | Told it is already active |
| 10 | Airplane mode after subscribing, restart app | Premium stays within the offline window |
| 11 | Reconnect | Status refreshes |
| 12 | Let a test subscription expire (edit `expiresAt` in staging) | Locks |
| 13 | Refund in Flutterwave | Locks after next sync |
| 14 | Reuse a `/subscribe/start` link | Rejected |

### What has and has not been verified

Verified: website tests (51 passing); app static analysis and 59 logic tests, run on a plain Dart VM with stand-ins for Flutter plugins; an end-to-end run of the app's subscription logic against the website on real PostgreSQL with simulated payments; screenshots of the web pages.

**Not verified:** an Android build, the app's screens on a device, a real Flutterwave test-mode payment, App Links verification, either setup script after these edits, and anything on iOS. Do the table above before going live.

## 9. Remaining manual steps and known limits

You need to supply: domain and HTTPS hosting, database, Flutterwave keys and secret hash, entitlement private key, Android release keystore and its fingerprint, and the hosted APK link.

Worth knowing:

- **Admin sessions on Vercel:** the existing `express-session` memory store does not persist across serverless instances. Member checkout is unaffected because it uses the database.
- **Rate limits** are counted per server instance, so they are weaker on serverless.
- **Pricing region:** unverified users get the default country's (NGN) prices.
- **Refunds:** a partial refund revokes the whole subscription. Refunding the newest renewal also locks access even if earlier paid time remains (existing rule, kept).
- **Google Play:** this setup assumes the APK comes from the church website. Check Play's payments policy before ever publishing there.

## 10. Files created and modified

**Website, created:** `lib/web-checkout.js`, `routes/subscribe.js`, `views/pages/subscribe.ejs`, `views/pages/subscribe-start.ejs`, `public/js/subscribe.js`, `public/js/app-return.js`, `prisma/migrations/20261231000000_web_checkout/migration.sql`, `SUBSCRIPTION_INTEGRATION.md`

**Website, modified:** `.env.example`, `server.js`, `prisma/schema.prisma`, `lib/{auth,config,entitlements,http,payments,subscriptions}.js`, `routes/{app,app-pages,webhook}.js`, `views/pages/{app-callback,app-mock-checkout,download}.ejs`, `scripts/test-app-integration.js`, `MOBILE_APP_INTEGRATION.md`

**App, created:** `SUBSCRIPTION_INTEGRATION.md`

**App, modified:** `lib/main.dart`, `lib/api/{api_client,app_deep_link,auth_repository,entitlement_service,secure_store,subscription_repository}.dart`, `lib/core/deep_link.dart`, `lib/premium/premium_service.dart`, `android/app/build.gradle.kts`, `android/app/src/main/AndroidManifest.xml`, `native/android/AndroidManifest.xml`, `setup_native.ps1`, `tool/setup_native.py`, `test/subscriptions_devices_test.dart`, `README.md`, `FLUTTER_BACKEND_INTEGRATION.md`
