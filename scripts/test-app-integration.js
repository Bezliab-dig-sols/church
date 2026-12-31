// Integration + unit test suite using an in-memory Prisma fake (no live PostgreSQL/Flutterwave required).
// Run: node scripts/test-app-integration.js
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

process.env.NODE_ENV = "development";
process.env.FLUTTERWAVE_ENV = "local_test";
process.env.ADMIN_EMAIL = "admin@example.test";
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync("admin-pass-123", 4);
process.env.SESSION_SECRET = "test-session-secret";
process.env.DATABASE_URI = "postgresql://unused";
process.env.ENTITLEMENT_PRIVATE_KEY = privateKey.replace(/\n/g, "\\n");
process.env.ENTITLEMENT_KEY_ID = "dr-key-1";
process.env.ENTITLEMENT_PUBLIC_KEYS = JSON.stringify({ "dr-key-0": publicKey });
process.env.ENTITLEMENT_TOKEN_TTL_SECONDS = "86400";
process.env.OFFLINE_GRACE_HOURS = "24";
process.env.APP_COUNTRY_POLICY = "verified_account";
process.env.APP_DEFAULT_COUNTRY = "NG";

const data = require("../lib/data");
const entitlements = require("../lib/entitlements");
const app = require("../server");

// --- In-memory Prisma fake -------------------------------------------------
const store = {
  appUser: [],
  authSession: [],
  passwordResetToken: [],
  mobileDevice: [],
  subscriptionPlan: [],
  subscription: [],
  subscriptionPayment: [],
  subscriptionWebhookEvent: [],
  donation: [],
  webhookEvent: [],
  webCheckoutSession: [],
};
const sequences = {};
const UNIQUE = {
  appUser: ["id", "email"],
  authSession: ["id", "accessTokenHash", "refreshTokenHash"],
  passwordResetToken: ["id", "tokenHash"],
  mobileDevice: ["id", "userId_installationId"],
  subscriptionPlan: ["id", "code"],
  subscription: ["id", "providerPaymentReference"],
  subscriptionPayment: ["id", "reference", "flwTransactionId"],
  subscriptionWebhookEvent: ["id", "eventId"],
  donation: ["id", "reference", "flwTxRef"],
  webhookEvent: ["id", "eventId"],
  webCheckoutSession: ["id", "handoffTokenHash", "sessionTokenHash"],
};
let seq = 1000;
const uid = () => ++seq;

function compoundKey(model, where) {
  if (model === "mobileDevice" && where.userId_installationId) {
    const { userId, installationId } = where.userId_installationId;
    return (r) => r.userId === userId && r.installationId === installationId;
  }
  if (where.id !== undefined) return (r) => r.id === where.id;
  for (const key of UNIQUE[model]) {
    if (where[key] !== undefined && key !== "id") return (r) => r[key] === where[key];
  }
  return null;
}

function matches(row, where = {}) {
  if (!where) return true;
  for (const [k, v] of Object.entries(where)) {
    if (k === "userId_installationId") {
      if (row.userId !== v.userId || row.installationId !== v.installationId) return false;
      continue;
    }
    if (v === null) {
      if (row[k] !== null && row[k] !== undefined) return false;
    } else if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      if ("in" in v && !v.in.includes(row[k])) return false;
      if ("gt" in v && !(new Date(row[k]).getTime() > new Date(v.gt).getTime())) return false;
      if ("lt" in v && !(new Date(row[k]).getTime() < new Date(v.lt).getTime())) return false;
      if ("not" in v && row[k] === v.not) return false;
    } else if (row[k] !== v) {
      return false;
    }
  }
  return true;
}

function hydrate(model, row, include) {
  if (!row || !include) return row;
  const out = { ...row };
  if (include.plan && out.planId) out.plan = store.subscriptionPlan.find((p) => p.id === out.planId) || null;
  if (include.user && out.userId) {
    const u = store.appUser.find((x) => x.id === out.userId);
    out.user = include.user.select && u
      ? Object.fromEntries(Object.keys(include.user.select).map((k) => [k, u[k]]))
      : u || null;
  }
  if (include.subscription && out.subscriptionId) {
    out.subscription = store.subscription.find((x) => x.id === out.subscriptionId) || null;
  }
  if (include.devices) out.devices = store.mobileDevice.filter((d) => d.userId === out.id);
  if (include.payments) out.payments = store.subscriptionPayment.filter((p) => p.userId === out.id);
  return out;
}

function uniqueKey(model, row) {
  for (const key of UNIQUE[model]) {
    if (key === "id" || key === "userId_installationId") continue;
    if (row[key] !== undefined && row[key] !== null) return `${key}=${row[key]}`;
  }
  if (model === "mobileDevice") return `userId_installationId=${row.userId}:${row.installationId}`;
  return null;
}

function makeModel(model) {
  return {
    async findUnique({ where = {}, include } = {}) {
      const fn = compoundKey(model, where);
      const row = fn ? store[model].find(fn) : store[model].find((r) => matches(r, where));
      return hydrate(model, row || null, include);
    },
    async findFirst({ where = {}, include, orderBy, take } = {}) {
      let rows = store[model].filter((r) => matches(r, where));
      rows = sortRows(rows, orderBy);
      if (take) rows = rows.slice(0, take);
      return hydrate(model, rows[0] || null, include);
    },
    async findMany({ where = {}, include, orderBy, take } = {}) {
      let rows = store[model].filter((r) => matches(r, where));
      rows = sortRows(rows, orderBy);
      if (take) rows = rows.slice(0, take);
      return rows.map((r) => hydrate(model, r, include));
    },
    async create({ data, include }) {
      const now = new Date();
      const defaults = {
        appUser: { status: "ACTIVE", countryVerified: false },
        subscriptionPlan: { active: true },
        subscription: { status: "PENDING" },
        subscriptionPayment: { status: "PENDING", verificationStatus: "UNVERIFIED" },
        mobileDevice: { active: true },
      }[model] || {};
      const row = {
        id: uid(),
        createdAt: now,
        updatedAt: now,
        ...defaults,
        ...data,
      };
      if (model === "mobileDevice") row.userId_installationId = `${row.userId}:${row.installationId}`;
      const key = uniqueKey(model, row);
      if (key && store[model].some((r) => uniqueKey(model, r) === key)) {
        const err = new Error("Unique constraint failed");
        err.code = "P2002";
        throw err;
      }
      store[model].push(row);
      return hydrate(model, row, include);
    },
    async update({ where, data, include }) {
      const fn = compoundKey(model, where);
      const row = fn ? store[model].find(fn) : store[model].find((r) => matches(r, where));
      if (!row) {
        const err = new Error("Record not found");
        err.code = "P2025";
        throw err;
      }
      const candidate = { ...row, ...data, updatedAt: new Date() };
      const key = uniqueKey(model, candidate);
      if (key && store[model].some((r) => r !== row && uniqueKey(model, r) === key)) {
        const err = new Error("Unique constraint failed");
        err.code = "P2002";
        throw err;
      }
      if (data.flwTransactionId && store[model].some((r) => r !== row && r.flwTransactionId === data.flwTransactionId)) {
        const err = new Error("Unique constraint failed");
        err.code = "P2002";
        throw err;
      }
      Object.assign(row, data, { updatedAt: new Date() });
      return hydrate(model, row, include);
    },
    async updateMany({ where = {}, data }) {
      let count = 0;
      for (const row of store[model]) {
        if (matches(row, where)) {
          Object.assign(row, data, { updatedAt: new Date() });
          count += 1;
        }
      }
      return { count };
    },
    async upsert({ where, update, create }) {
      const fn = compoundKey(model, where);
      const existing = fn ? store[model].find(fn) : null;
      if (existing) return makeModel(model).update({ where: { id: existing.id }, data: update });
      return makeModel(model).create({ data: create });
    },
    async deleteMany({ where = {} } = {}) {
      const before = store[model].length;
      store[model] = store[model].filter((r) => !matches(r, where));
      return { count: before - store[model].length };
    },
    async delete({ where }) {
      const fn = compoundKey(model, where);
      const idx = store[model].findIndex(fn || ((r) => matches(r, where)));
      if (idx === -1) throw new Error("Not found");
      return store[model].splice(idx, 1)[0];
    },
    async count({ where } = {}) {
      return store[model].filter((r) => matches(r, where)).length;
    },
  };
}

function sortRows(rows, orderBy) {
  if (!orderBy) return rows;
  const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const o of orders) {
      const [field, dir] = Object.entries(o)[0];
      const av = a[field] instanceof Date ? a[field].getTime() : a[field];
      const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
      if (av === bv) continue;
      return (av > bv ? 1 : -1) * (dir === "desc" ? -1 : 1);
    }
    return 0;
  });
}

// data.prisma and routes/admin.js's prisma are the same lib/db.js singleton.
const prismaSingleton = require("../lib/db");
for (const model of Object.keys(store)) {
  data.prisma[model] = makeModel(model);
  prismaSingleton[model] = data.prisma[model];
}
data.prisma.$transaction = async (arg) => {
  if (Array.isArray(arg)) return Promise.all(arg);
  return arg(data.prisma);
};
prismaSingleton.$transaction = data.prisma.$transaction;

// Seed official plans through the real ensureDefaultPlans() helper.
const subscriptions = require("../lib/subscriptions");

(async () => {
await subscriptions.ensureDefaultPlans();

// --- HTTP helper -----------------------------------------------------------
const server = await new Promise((resolve) => {
  const s = app.listen(0, "127.0.0.1", () => resolve(s));
});
const BASE = `http://127.0.0.1:${server.address().port}`;

async function req(path, { method = "GET", headers = {}, body, redirect } = {}) {
  const opts = { method, headers: { ...headers } };
  if (redirect) opts.redirect = redirect;
  if (body !== undefined) {
    if (!opts.headers["content-type"]) opts.headers["content-type"] = "application/json";
    opts.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${path}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text, headers: res.headers };
}

const authHeaders = (token) => ({ authorization: `Bearer ${token}` });
const LOCAL_SECRET = "local-test-webhook-secret";
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${err.message}`);
  }
}

// --- Pure entitlement tests ------------------------------------------------
await test("addMonths clamps to last day of month", () => {
  assert.equal(entitlements.addMonths(new Date("2026-01-31T00:00:00Z"), 1).toISOString().slice(0, 10), "2026-02-28");
  assert.equal(entitlements.addMonths(new Date("2026-03-31T00:00:00Z"), 9).toISOString().slice(0, 10), "2026-12-31");
});

const entitlementCfg = {
  subscriptions: {
    entitlementPrivateKey: privateKey,
    entitlementKeyId: "dr-key-1",
    entitlementPublicKeys: JSON.stringify({ "dr-key-0": publicKey }),
    entitlementTokenTtlSeconds: 3600,
    offlineGraceHours: 24,
  },
};
const info = entitlements.getPublicKeyInfo(entitlementCfg);
const verificationKeys = info.verificationKeys;

function validPayload(overrides = {}) {
  return {
    typ: entitlements.TOKEN_TYPE,
    alg: "Ed25519",
    kid: "dr-key-1",
    iss: "hmagbc-daily-reading",
    sub: 7,
    email: "ada@example.test",
    sid: 12,
    planCode: "ngn-monthly",
    billingInterval: "MONTH",
    durationMonths: 1,
    currency: "NGN",
    amountMinorUnits: 50000,
    status: "ACTIVE",
    premium: true,
    features: [],
    iat: 1000,
    nbf: 1000,
    exp: 2000,
    subscriptionExpiresAt: 100000,
    graceHours: 24,
    lastSyncAt: 1000,
    nonce: "abcd1234",
    ...overrides,
  };
}

function signPayload(payload, keyPem = privateKey) {
  const cfg = { ...entitlementCfg, subscriptions: { ...entitlementCfg.subscriptions, entitlementPrivateKey: keyPem } };
  return entitlements.signEntitlement(payload, cfg);
}

await test("Ed25519 sign/verify, invalid signature, unknown kid, rotation", () => {
  assert.equal(info.configured, true);
  assert.equal(info.verificationKeys.length, 2);
  const token = signPayload(validPayload());
  assert.equal(entitlements.verifyEntitlement(token, { now: 1500, verificationKeys }).valid, true);
  const tampered = token.slice(0, -2) + (token.endsWith("AA") ? "BB" : "AA");
  const tamperedResult = entitlements.verifyEntitlement(tampered, { now: 1500, verificationKeys });
  assert.equal(tamperedResult.reason, "INVALID_SIGNATURE");
  assert.equal(tamperedResult.payload, undefined, "No unauthenticated claims may be returned before signature verification");

  assert.equal(entitlements.verifyEntitlement(token, { now: 1500, verificationKeys: [{ kid: "dr-key-2", publicKeyPem: publicKey }] }).reason, "UNKNOWN_KEY");
  assert.equal(entitlements.verifyEntitlement(token, { now: 2500, verificationKeys }).reason, "TOKEN_EXPIRED");
  assert.equal(entitlements.validateOfflineAccess(token, { now: 2500, verificationKeys }).reason, "OFFLINE_GRACE");
  assert.equal(entitlements.validateOfflineAccess(token, { now: 90000, verificationKeys }).reason, "OFFLINE_GRACE_EXPIRED");
  assert.equal(entitlements.validateOfflineAccess(token, { now: 100001, verificationKeys }).reason, "SUBSCRIPTION_EXPIRED");
});

await test("ORDERING: signature is verified before any claim is trusted or returned", () => {
  const attackerKeys = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const forged = signPayload(
    validPayload({ exp: "9999999999", subscriptionExpiresAt: null, iat: "bad", status: "REVOKED" }),
    attackerKeys.privateKey,
  );
  // kid selects the trusted key, so signature verification fails BEFORE claim checks/grace.
  for (const fn of [entitlements.verifyEntitlement, entitlements.validateOfflineAccess]) {
    const result = fn(forged, { now: 2500, verificationKeys });
    assert.equal(result.reason || result.valid, "INVALID_SIGNATURE");
    assert.equal(result.payload ?? undefined, undefined);
  }
  // Non-Ed25519 public key entries cannot be used to verify this token format.
  const rsaPublic = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" });
  const rsaCheck = entitlements.verifyEntitlement(signPayload(validPayload()), {
    now: 1500,
    verificationKeys: [{ kid: "dr-key-1", publicKeyPem: rsaPublic }],
  });
  assert.equal(rsaCheck.reason, "UNKNOWN_KEY");
});

await test("ORDERING: expired token with invalid iat/nbf/claims cannot enter offline grace", () => {
  const cases = [
    { label: "future nbf", overrides: { nbf: 90000, exp: 100000 }, expected: "NOT_YET_VALID" },
    { label: "future iat", overrides: { iat: 5000, nbf: 5000, exp: 6000 }, expected: "NOT_YET_VALID" },
    { label: "nbf after exp", overrides: { nbf: 90000 }, expected: "INVALID_CLAIMS" },
    { label: "wrong issuer", overrides: { iss: "attacker" }, expected: "INVALID_CLAIMS" },
    { label: "wrong subject type", overrides: { sub: "7" }, expected: "INVALID_CLAIMS" },
    { label: "premium/status mismatch", overrides: { status: "FREE" }, expected: "INVALID_CLAIMS" },
    { label: "missing subscriptionExpiresAt", overrides: { subscriptionExpiresAt: undefined }, expected: "INVALID_CLAIMS" },
    { label: "NaN subscriptionExpiresAt", overrides: { subscriptionExpiresAt: null }, expected: "INVALID_CLAIMS" },
    { label: "string exp", overrides: { exp: "9999999999" }, expected: "INVALID_CLAIMS" },
    { label: "non-integer exp", overrides: { exp: 2000.5 }, expected: "INVALID_CLAIMS" },
    { label: "NaN graceHours", overrides: { graceHours: null }, expected: "INVALID_CLAIMS" },
  ];
  for (const c of cases) {
    const token = signPayload(validPayload(c.overrides));
    const verify = entitlements.verifyEntitlement(token, { now: 2500, verificationKeys });
    assert.equal(verify.valid, false, c.label);
    assert.equal(verify.reason, c.expected, c.label);
    const offline = entitlements.validateOfflineAccess(token, { now: 2500, verificationKeys });
    assert.equal(offline.allowed, false, c.label);
    assert.equal(offline.reason, c.expected, c.label);
  }
});

await test("ORDERING: offline grace never extends past subscription expiry or server cap", () => {
  const token = signPayload(validPayload({ exp: 2000, subscriptionExpiresAt: 5000, graceHours: 24 }));
  assert.equal(entitlements.validateOfflineAccess(token, { now: 2500, verificationKeys }).reason, "OFFLINE_GRACE");
  assert.equal(entitlements.validateOfflineAccess(token, { now: 5000, verificationKeys }).allowed, true);
  // 5001 is well inside exp + 24h grace, but past the paid subscription expiry.
  const afterPaid = entitlements.validateOfflineAccess(token, { now: 5001, verificationKeys });
  assert.equal(afterPaid.allowed, false);
  assert.equal(afterPaid.reason, "SUBSCRIPTION_EXPIRED");

  // Caller-supplied grace hours can only reduce the window, never extend it.
  const longToken = signPayload(validPayload({ exp: 2000, subscriptionExpiresAt: 100000, graceHours: 999 }));
  for (const badGrace of [100000, Infinity, NaN, "100000", -1]) {
    const res = entitlements.validateOfflineAccess(longToken, { now: 90000, verificationKeys, graceHours: badGrace });
    assert.equal(res.allowed, false, `graceHours=${badGrace}`);
    assert.equal(res.reason, "OFFLINE_GRACE_EXPIRED", `graceHours=${badGrace}`);
  }
  // Explicit smaller override is allowed (can shorten grace).
  assert.equal(entitlements.validateOfflineAccess(signPayload(validPayload()), { now: 2500, verificationKeys, graceHours: 0 }).reason, "OFFLINE_GRACE_EXPIRED");
});

await test("ORDERING: revoked and non-premium signed entitlements are denied without grace", () => {
  const revoked = signPayload(validPayload({ status: "REVOKED", premium: false, exp: 2000 }));
  assert.equal(entitlements.verifyEntitlement(revoked, { now: 2500, verificationKeys }).reason, "REVOKED");
  const offlineRevoked = entitlements.validateOfflineAccess(revoked, { now: 2500, verificationKeys });
  assert.equal(offlineRevoked.allowed, false);
  assert.equal(offlineRevoked.reason, "REVOKED");

  const free = signPayload(validPayload({ status: "FREE", premium: false, exp: 2000 }));
  assert.equal(entitlements.verifyEntitlement(free, { now: 1500, verificationKeys }).valid, true);
  assert.equal(entitlements.validateOfflineAccess(free, { now: 1500, verificationKeys }).reason, "FREE");
  assert.equal(entitlements.validateOfflineAccess(free, { now: 2500, verificationKeys }).allowed, false);
});

await test("ORDERING: invalid timestamps and unexpected payload structures are rejected", () => {
  for (const badNow of [NaN, Infinity, -Infinity, "2500", null]) {
    const token = signPayload(validPayload());
    assert.equal(entitlements.verifyEntitlement(token, { now: badNow, verificationKeys }).reason, "INVALID_TIME");
    assert.equal(entitlements.validateOfflineAccess(token, { now: badNow, verificationKeys }).allowed, false);
  }
  for (const [label, payload, expected] of [
    ["array payload", [], "UNSUPPORTED_PAYLOAD"],
    ["null payload", null, "UNSUPPORTED_PAYLOAD"],
    ["wrong typ", validPayload({ typ: "other/v1" }), "UNSUPPORTED_PAYLOAD"],
    ["wrong alg", validPayload({ alg: "HS256" }), "UNSUPPORTED_PAYLOAD"],
    ["missing kid", validPayload({ kid: undefined }), "UNSUPPORTED_PAYLOAD"],
    ["unknown status", validPayload({ status: "MYSTERY" }), "INVALID_CLAIMS"],
    ["features not array", validPayload({ features: true }), "INVALID_CLAIMS"],
    ["features non-string", validPayload({ features: [123] }), "INVALID_CLAIMS"],
    ["bad sid", validPayload({ sid: "12" }), "INVALID_CLAIMS"],
    ["bad email", validPayload({ email: 42 }), "INVALID_CLAIMS"],
    ["bad lastSyncAt", validPayload({ lastSyncAt: "1000" }), "INVALID_CLAIMS"],
    ["bad nonce", validPayload({ nonce: 123 }), "INVALID_CLAIMS"],
    ["iat > nbf", validPayload({ iat: 2000, nbf: 1000 }), "INVALID_CLAIMS"],
    ["premium but expired at issue", validPayload({ subscriptionExpiresAt: 500, exp: 1000 }), "INVALID_CLAIMS"],
    ["non-base64url token", "not.valid!", "MALFORMED"],
    ["three segments", "abc.def.ghi", "MALFORMED"],
  ]) {
    const token = label === "null payload"
      ? `${Buffer.from("null").toString("base64url")}.${"A".repeat(86)}`
      : label === "non-base64url token" || label === "three segments"
        ? label === "non-base64url token" ? "not.valid!" : "abc.def.ghi"
        : signPayload(payload);
    const verify = entitlements.verifyEntitlement(token, { now: 1500, verificationKeys });
    assert.equal(verify.valid, false, label);
    assert.equal(verify.reason, expected, label);
    assert.equal(entitlements.validateOfflineAccess(token, { now: 2500, verificationKeys }).allowed, false, label);
  }
});

await test("deriveEntitlement covers all states", () => {
  const now = new Date("2026-06-15T00:00:00Z");
  const future = new Date("2026-07-15T00:00:00Z");
  const past = new Date("2026-05-15T00:00:00Z");
  const base = { id: 1, createdAt: past, status: "ACTIVE", startsAt: past, expiresAt: future };
  assert.equal(entitlements.deriveEntitlement([base], null, now).status, "ACTIVE");
  assert.equal(entitlements.deriveEntitlement([{ ...base, status: "CANCELLED" }], null, now).status, "CANCELLED_PENDING_EXPIRY");
  assert.equal(entitlements.deriveEntitlement([{ ...base, expiresAt: past }], null, now).status, "EXPIRED");
  assert.equal(entitlements.deriveEntitlement([{ ...base, status: "REFUNDED" }], null, now).status, "REVOKED");
  assert.equal(entitlements.deriveEntitlement([{ ...base, status: "PENDING", startsAt: null, expiresAt: null }], null, now).status, "PENDING_PAYMENT");
  assert.equal(entitlements.deriveEntitlement([], null, now).status, "FREE");
});

// --- Regression tests (existing site + APIs) -------------------------------
for (const path of ["/", "/about", "/services", "/events", "/sermons", "/resources", "/daily-reading", "/give", "/contact", "/admin/login", "/download", "/api/v1/health", "/api/v1/config", "/api/v1/daily-reading", "/api/v1/daily-readings?limit=3", "/api/v1/announcements", "/api/v1/events", "/api/v1/sermons", "/api/v1/resources", "/api/v1/giving/config", "/api/v1/app/plans", "/api/v1/app/entitlement/public-key"]) {
  await test(`GET ${path} returns 200`, async () => {
    const r = await req(path);
    assert.equal(r.status, 200, r.text.slice(0, 200));
  });
}

await test("CORS preflight returns 204", async () => {
  const r = await req("/api/v1/app/plans", { method: "OPTIONS", headers: { origin: "https://app.example.test" } });
  assert.equal(r.status, 204);
});

await test("Well-known association files return unconfigured empty documents (no invented IDs)", async () => {
  const a = await req("/.well-known/assetlinks.json");
  const b = await req("/.well-known/apple-app-site-association");
  assert.equal(a.status, 200);
  assert.equal(a.headers.get("x-app-links-status"), "unconfigured");
  assert.deepEqual(a.json, []);
  assert.equal(b.status, 200);
  assert.equal(b.headers.get("x-app-links-status"), "unconfigured");
  assert.deepEqual(b.json, {});
});

await test("App callback fallback pages and invalid callback params", async () => {
  for (const p of ["/app/payment-cancelled", "/app/payment-failed", "/app/activate"]) {
    const r = await req(p);
    assert.equal(r.status, 200, p);
    assert.ok(r.text.includes("Get the App"));
  }
  const bad = await req("/app/payment-success?reference=DRSUB-UNKNOWN");
  assert.equal(bad.status, 400);
  const good = await req("/app/payment-cancelled?reference=DRSUB-XYZ");
  assert.equal(good.status, 200);
  assert.ok(good.text.includes("DRSUB-XYZ"));
});

await test("Existing church giving initialization + webhook + dedupe regression", async () => {
  const init = await req("/api/v1/giving/initialize", {
    method: "POST",
    body: { donorName: "Test Giver", donorEmail: "giver@example.test", amount: 1000, fund: "Tithe" },
  });
  assert.equal(init.status, 201, init.text);
  const reference = init.json.data.reference;
  const body = JSON.stringify({
    event: "charge.completed",
    data: { id: `flw-give-${reference}`, tx_ref: reference, amount: 1000, currency: "NGN", status: "successful", customer: { email: "giver@example.test" } },
  });
  const bad = await req("/give/webhook", { method: "POST", headers: { "verif-hash": "wrong", "content-type": "application/json" }, body });
  assert.equal(bad.status, 401);
  const ok = await req("/give/webhook", { method: "POST", headers: { "verif-hash": LOCAL_SECRET, "content-type": "application/json" }, body });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.status, "SUCCESS");
  const dup = await req("/give/webhook", { method: "POST", headers: { "verif-hash": LOCAL_SECRET, "content-type": "application/json" }, body });
  assert.equal(dup.json.duplicate, true);
  const status = await req(`/api/v1/giving/status/${reference}`);
  assert.equal(status.json.data.status, "SUCCESS");
});

// --- Plans & country eligibility ------------------------------------------
await test("Four official plans have exact confirmed prices, currencies and durations", async () => {
  const r = await req("/api/v1/app/plans");
  assert.equal(r.status, 200);
  const plans = r.json.data.plans;
  assert.equal(plans.length, 4);
  assert.deepEqual(
    plans.map((p) => [p.code, p.amountMinorUnits, p.currency, p.durationMonths, p.countryEligibility]),
    [
      ["ngn-monthly", 50000, "NGN", 1, "NG"],
      ["ngn-yearly", 550000, "NGN", 12, "NG"],
      ["usd-monthly", 1000, "USD", 1, "INTERNATIONAL"],
      ["usd-yearly", 11000, "USD", 12, "INTERNATIONAL"],
    ],
  );
});

// --- Auth tests ------------------------------------------------------------
let userToken, refreshToken, userId, secondToken;
await test("Registration, duplicate email, invalid login, refresh rotation, logout", async () => {
  const reg = await req("/api/v1/app/auth/register", {
    method: "POST",
    body: { name: "Ada Okafor", email: "ada@example.test", password: "strong-password-1" },
  });
  assert.equal(reg.status, 201, reg.text);
  userToken = reg.json.data.tokens.accessToken;
  refreshToken = reg.json.data.tokens.refreshToken;
  userId = reg.json.data.user.id;
  assert.ok(!JSON.stringify(reg.json).includes("passwordHash"));

  const dup = await req("/api/v1/app/auth/register", {
    method: "POST",
    body: { name: "Ada", email: "ada@example.test", password: "strong-password-1" },
  });
  assert.equal(dup.status, 409);

  const bad = await req("/api/v1/app/auth/login", {
    method: "POST",
    body: { email: "ada@example.test", password: "wrong-password" },
  });
  assert.equal(bad.status, 401);

  const unauth = await req("/api/v1/app/auth/me");
  assert.equal(unauth.status, 401);

  const me = await req("/api/v1/app/auth/me", { headers: authHeaders(userToken) });
  assert.equal(me.status, 200);
  assert.equal(me.json.data.user.email, "ada@example.test");

  const rotated = await req("/api/v1/app/auth/refresh", { method: "POST", body: { refreshToken } });
  assert.equal(rotated.status, 200, rotated.text);
  const oldRefresh = await req("/api/v1/app/auth/refresh", { method: "POST", body: { refreshToken } });
  assert.equal(oldRefresh.status, 401);
  const oldAccess = await req("/api/v1/app/auth/me", { headers: authHeaders(userToken) });
  assert.equal(oldAccess.status, 401);
  userToken = rotated.json.data.tokens.accessToken;
  refreshToken = rotated.json.data.tokens.refreshToken;

  const second = await req("/api/v1/app/auth/login", {
    method: "POST",
    body: { email: "ada@example.test", password: "strong-password-1" },
  });
  assert.equal(second.status, 200);
  secondToken = second.json.data.tokens.accessToken;
  const logout = await req("/api/v1/app/auth/logout", { method: "POST", headers: authHeaders(secondToken) });
  assert.equal(logout.status, 200);
  assert.equal((await req("/api/v1/app/auth/me", { headers: authHeaders(secondToken) })).status, 401);
});

await test("Token expiry is enforced", async () => {
  store.authSession.forEach((s) => { s.accessExpiresAt = new Date(Date.now() - 1000); });
  const expired = await req("/api/v1/app/auth/me", { headers: authHeaders(userToken) });
  assert.equal(expired.status, 401);
  assert.equal(expired.json.code, "TOKEN_EXPIRED");
  const rotated = await req("/api/v1/app/auth/refresh", { method: "POST", body: { refreshToken } });
  assert.equal(rotated.status, 200);
  userToken = rotated.json.data.tokens.accessToken;
  refreshToken = rotated.json.data.tokens.refreshToken;
});

await test("Account recovery code redemption resets password and revokes sessions", async () => {
  const adminLogin = await req("/admin/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=admin%40example.test&password=admin-pass-123",
    redirect: "manual",
  });
  assert.equal(adminLogin.status, 302);
  const cookie = adminLogin.headers.get("set-cookie").split(";")[0];
  const codeRes = await req(`/admin/app/users/${userId}/recovery-code`, { method: "POST", headers: { cookie }, body: {} });
  assert.equal(codeRes.status, 200, codeRes.text);
  const redeemed = await req("/api/v1/app/auth/recovery/redeem", {
    method: "POST",
    body: { recoveryCode: codeRes.json.recoveryCode, newPassword: "new-strong-password-2" },
  });
  assert.equal(redeemed.status, 200, redeemed.text);
  assert.equal((await req("/api/v1/app/auth/me", { headers: authHeaders(userToken) })).status, 401);
  const login = await req("/api/v1/app/auth/login", {
    method: "POST",
    body: { email: "ada@example.test", password: "new-strong-password-2" },
  });
  assert.equal(login.status, 200);
  userToken = login.json.data.tokens.accessToken;
  assert.ok(adminLogin.headers.get("set-cookie"));
});

// --- Checkout, country eligibility & price manipulation --------------------
let ngnRef, ngnExpires;
await test("NG user gets NGN plans; USD plan rejected; client amount/currency ignored", async () => {
  const plans = await req("/api/v1/app/plans", { headers: authHeaders(userToken) });
  assert.deepEqual(plans.json.data.eligiblePlanCodes, ["ngn-monthly", "ngn-yearly"]);
  assert.equal(plans.json.data.pricing.region, "NIGERIA");

  const wrong = await req("/api/v1/app/checkout", {
    method: "POST", headers: authHeaders(userToken),
    body: { planCode: "usd-monthly", amount: 1, currency: "NGN" },
  });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.code, "PLAN_NOT_ELIGIBLE");

  const init = await req("/api/v1/app/checkout", {
    method: "POST", headers: authHeaders(userToken),
    body: { planCode: "ngn-monthly", amount: 1, currency: "USD" },
  });
  assert.equal(init.status, 201, init.text);
  assert.equal(init.json.data.amountMinorUnits, 50000);
  assert.equal(init.json.data.currency, "NGN");
  ngnRef = init.json.data.reference;
  assert.ok(ngnRef.startsWith("DRSUB-"));
  const mock = await req(init.json.data.authorizationUrl.replace(BASE, ""));
  assert.equal(mock.status, 200);
});

function localWebhook(event, data) {
  return {
    method: "POST",
    headers: { "verif-hash": LOCAL_SECRET, "content-type": "application/json" },
    body: JSON.stringify({ event, data }),
  };
}
const paymentEmail = "ada@example.test";

await test("Webhook signature failure, amount mismatch, and successful activation", async () => {
  const bad = await req("/api/v1/app/payments/webhook", {
    method: "POST", headers: { "verif-hash": "bad", "content-type": "application/json" },
    body: JSON.stringify({ event: "charge.completed", data: { tx_ref: ngnRef } }),
  });
  assert.equal(bad.status, 401);

  const mismatch = await req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id: `flw-mismatch-${ngnRef}`, tx_ref: ngnRef, amount: 1, currency: "NGN", status: "successful", customer: { email: paymentEmail },
  }));
  assert.equal(mismatch.status, 200, mismatch.text);
  const p1 = await req(`/api/v1/app/payment-status/${ngnRef}`, { headers: authHeaders(userToken) });
  assert.equal(p1.json.data.status, "FAILED");
  assert.equal(p1.json.data.verificationStatus, "MISMATCH");

  const success = await req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id: `flw-ok-${ngnRef}`, tx_ref: ngnRef, amount: 500, currency: "NGN", status: "successful", customer: { email: paymentEmail },
  }));
  assert.equal(success.status, 200, success.text);
  assert.equal(success.json.status, "ACTIVE");

  const ent = await req("/api/v1/app/entitlement", { headers: authHeaders(userToken) });
  assert.equal(ent.json.data.status, "ACTIVE");
  assert.equal(ent.json.data.premiumAccess, true);
  assert.equal(ent.json.data.currentPlan.code, "ngn-monthly");
  ngnExpires = ent.json.data.expiresAt;
  assert.ok(ent.json.data.offlineEntitlement.token);
  const verified = entitlements.verifyEntitlement(ent.json.data.offlineEntitlement.token, {
    verificationKeys: ent.json.data.offlineEntitlement.verificationKeys,
    now: Math.floor(Date.now() / 1000),
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.payload.premium, true);
});

await test("Duplicate webhook does not extend subscription", async () => {
  const dup = await req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id: `flw-ok-${ngnRef}`, tx_ref: ngnRef, amount: 500, currency: "NGN", status: "successful", customer: { email: paymentEmail },
  }));
  assert.equal(dup.json.duplicate, true);
  const ent = await req("/api/v1/app/entitlement", { headers: authHeaders(userToken) });
  assert.equal(ent.json.data.expiresAt, ngnExpires);
});

await test("Admin verifies US country; USD checkout works and renewal stacks periods", async () => {
  const login = await req("/admin/login", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=admin%40example.test&password=admin-pass-123",
    redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const country = await req(`/admin/app/users/${userId}/country`, {
    method: "POST", headers: { cookie }, body: { countryCode: "US", verified: true },
  });
  assert.equal(country.status, 200, country.text);

  const plans = await req("/api/v1/app/plans", { headers: authHeaders(userToken) });
  assert.deepEqual(plans.json.data.eligiblePlanCodes, ["usd-monthly", "usd-yearly"]);

  const init = await req("/api/v1/app/checkout", {
    method: "POST", headers: authHeaders(userToken), body: { planCode: "usd-yearly", amount: 1, currency: "NGN" },
  });
  assert.equal(init.status, 201, init.text);
  assert.equal(init.json.data.amountMinorUnits, 11000);
  assert.equal(init.json.data.currency, "USD");
  const ref = init.json.data.reference;
  const ok = await req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id: `flw-usd-${ref}`, tx_ref: ref, amount: 110, currency: "USD", status: "successful", customer: { email: paymentEmail },
  }));
  assert.equal(ok.json.status, "ACTIVE");

  const ent = await req("/api/v1/app/entitlement", { headers: authHeaders(userToken) });
  assert.equal(ent.json.data.currentPlan.code, "usd-yearly");
  assert.equal(ent.json.data.currency, "USD");
  // Renewal starts from the previous expiry (no gap, no double-extension).
  const base = new Date(ngnExpires).getTime();
  const expected = entitlements.addMonths(new Date(base), 12).getTime();
  assert.equal(new Date(ent.json.data.expiresAt).getTime(), expected);
});

await test("Cancellation preserves access until expiry; refund revokes immediately", async () => {
  const init = await req("/api/v1/app/checkout", {
    method: "POST", headers: authHeaders(userToken), body: { planCode: "usd-monthly" },
  });
  const ref = init.json.data.reference;
  await req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id: `flw-cancel-${ref}`, tx_ref: ref, amount: 10, currency: "USD", status: "successful", customer: { email: paymentEmail },
  }));
  const cancelled = await req(`/api/v1/app/subscriptions/${ref}/cancel`, { method: "POST", headers: authHeaders(userToken) });
  assert.equal(cancelled.status, 200, cancelled.text);
  assert.equal(cancelled.json.data.subscription.status, "CANCELLED");
  assert.equal(cancelled.json.data.entitlement.status, "CANCELLED_PENDING_EXPIRY");
  assert.equal(cancelled.json.data.entitlement.premiumAccess, true);

  const refund = await req("/api/v1/app/payments/webhook", localWebhook("refund.completed", {
    id: `flw-cancel-${ref}`, tx_ref: ref, reason: "Customer refund",
  }));
  assert.equal(refund.status, 200, refund.text);
  assert.equal(refund.json.status, "REFUNDED");
  const ent = await req("/api/v1/app/entitlement", { headers: authHeaders(userToken) });
  assert.equal(ent.json.data.status, "REVOKED");
  assert.equal(ent.json.data.premiumAccess, false);
  const offline = ent.json.data.offlineEntitlement;
  assert.equal(entitlements.verifyEntitlement(offline.token, { verificationKeys: offline.verificationKeys }).reason, "REVOKED");
  assert.equal(entitlements.validateOfflineAccess(offline.token, { verificationKeys: offline.verificationKeys }).allowed, false);
});

await test("Device registration, activation check, conflict and revocation", async () => {
  const reg = await req("/api/v1/app/devices", {
    method: "POST", headers: authHeaders(userToken),
    body: { installationId: "device-abc-12345", platform: "android" },
  });
  assert.equal(reg.status, 201, reg.text);
  const activationToken = reg.json.data.activationToken;
  const deviceId = reg.json.data.device.id;

  const sync = await req("/api/v1/app/sync", {
    headers: { ...authHeaders(userToken), "x-device-installation-id": "device-abc-12345", "x-device-activation": activationToken },
  });
  assert.equal(sync.status, 200, sync.text);
  assert.ok(sync.json.data.entitlement);
  assert.ok(sync.json.data.subscriptions.length > 0);

  const badActivation = await req("/api/v1/app/sync", {
    headers: { ...authHeaders(userToken), "x-device-installation-id": "device-abc-12345", "x-device-activation": "wrong" },
  });
  assert.equal(badActivation.status, 401);

  const second = await req("/api/v1/app/auth/register", {
    method: "POST", body: { name: "Second User", email: "second@example.test", password: "strong-password-3" },
  });
  const conflict = await req("/api/v1/app/devices", {
    method: "POST", headers: authHeaders(second.json.data.tokens.accessToken),
    body: { installationId: "device-abc-12345" },
  });
  assert.equal(conflict.status, 409);

  const revoked = await req(`/api/v1/app/devices/${deviceId}`, { method: "DELETE", headers: authHeaders(userToken) });
  assert.equal(revoked.status, 200);
  const afterRevoke = await req("/api/v1/app/sync", {
    headers: { ...authHeaders(userToken), "x-device-installation-id": "device-abc-12345", "x-device-activation": activationToken },
  });
  assert.equal(afterRevoke.status, 403);
});

await test("Admin plan edit is reflected in plans API and can be restored", async () => {
  const login = await req("/admin/login", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "email=admin%40example.test&password=admin-pass-123",
    redirect: "manual",
  });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const plan = store.subscriptionPlan.find((p) => p.code === "ngn-monthly");
  const edit = await req(`/admin/app/plans/${plan.id}`, { method: "POST", headers: { cookie }, body: { amountMinorUnits: 60000, durationMonths: 1, active: true } });
  assert.equal(edit.status, 200, edit.text);
  const plans = await req("/api/v1/app/plans");
  assert.equal(plans.json.data.plans.find((p) => p.code === "ngn-monthly").amountMinorUnits, 60000);
  await req(`/admin/app/plans/${plan.id}`, { method: "POST", headers: { cookie }, body: { amountMinorUnits: 50000, durationMonths: 1, active: true } });
  assert.equal((await req("/api/v1/app/plans")).json.data.plans.find((p) => p.code === "ngn-monthly").amountMinorUnits, 50000);
});

// --- Website subscription page, handoff and payment edge cases -------------
const form = (path, fields, headers = {}) => req(path, {
  method: "POST", redirect: "manual",
  headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  body: new URLSearchParams(fields).toString(),
});
const tokens = {};
async function newUser(name) {
  const r = await subscriptionsAuth.registerUser(
    { name, email: `${name}@example.test`, password: "strong-password-9" }, { get: () => "" });
  tokens[name] = r.tokens.accessToken;
  return r.user;
}
const subscriptionsAuth = require("../lib/auth");
const entitlementOf = async (name) =>
  (await req("/api/v1/app/entitlement", { headers: authHeaders(tokens[name]) })).json.data;
const handoffFor = async (name, planCode) => {
  const r = await req("/api/v1/app/web-session", { method: "POST", headers: authHeaders(tokens[name]), body: { planCode } });
  assert.equal(r.status, 201, r.text);
  return new URL(r.json.data.url).hash.slice(3);
};
const signIn = async (name, planCode) => {
  const r = await form("/subscribe/handoff", { token: await handoffFor(name, planCode) });
  assert.equal(r.status, 303, r.text);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const page = await req("/subscribe", { headers: { cookie } });
  const csrf = /name="csrf" value="([^"]+)"/.exec(page.text);
  return { cookie, page, csrf: csrf && csrf[1] };
};
const buy = async (session, planCode) => {
  const r = await form("/subscribe/checkout", { csrf: session.csrf, planCode }, { cookie: session.cookie });
  assert.equal(r.status, 303, r.text);
  return new URL(r.headers.get("location")).searchParams.get("reference");
};
const hook = (ref, status, amount, email, id = `tx-${status}-${ref}`) =>
  req("/api/v1/app/payments/webhook", localWebhook("charge.completed", {
    id, tx_ref: ref, amount, currency: "NGN", status, customer: { email },
  }));

await test("Handoff is authenticated, single use, expiring and keeps identity", async () => {
  await newUser("web");
  assert.equal((await req("/api/v1/app/web-session", { method: "POST", body: {} })).status, 401);
  const token = await handoffFor("web", "ngn-yearly");
  const first = await form("/subscribe/handoff", { token });
  assert.equal(first.status, 303);
  assert.match(first.headers.get("set-cookie"), /HttpOnly/i);
  assert.equal((await form("/subscribe/handoff", { token })).status, 400);
  const stale = await handoffFor("web", "ngn-yearly");
  store.webCheckoutSession.at(-1).handoffExpiresAt = new Date(Date.now() - 1000);
  assert.equal((await form("/subscribe/handoff", { token: stale })).status, 400);
  const session = await signIn("web", "ngn-yearly");
  assert.match(session.page.text, /web@example\.test/);
  assert.match(session.page.text, /value="ngn-yearly" checked/);
  assert.doesNotMatch(session.page.text, /value="usd-/);
});

await test("Checkout page rejects cross-site posts, bad CSRF and ineligible plans", async () => {
  const session = await signIn("web", "ngn-monthly");
  const fields = { csrf: session.csrf, planCode: "ngn-monthly" };
  assert.equal((await form("/subscribe/checkout", fields, { cookie: session.cookie, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await form("/subscribe/checkout", { ...fields, csrf: "x" }, { cookie: session.cookie })).status, 401);
  assert.equal((await form("/subscribe/checkout", { ...fields, planCode: "usd-monthly" }, { cookie: session.cookie })).status, 403);
});

await test("Cancelled, pending and failed returns never unlock; later success does", async () => {
  await newUser("edge");
  const session = await signIn("edge", "ngn-monthly");
  const ref = await buy(session, "ngn-monthly");
  const cancelled = await req(`/app/payment-success?status=cancelled&reference=${ref}&tx_ref=${ref}`);
  assert.equal(cancelled.status, 200);
  assert.match(cancelled.text, /Payment Cancelled/);
  assert.match(cancelled.text, /dailyreading:\/\/payment-cancelled\?reference=/);
  assert.match((await req(`/app/payment-success?status=successful&reference=${ref}`)).text, /Being Confirmed/);
  await hook(ref, "pending", 500, "edge@example.test", "bank-1");
  assert.equal((await entitlementOf("edge")).premiumAccess, false);
  assert.equal(store.subscriptionPayment.find((p) => p.reference === ref).status, "PENDING");
  await hook(ref, "failed", 500, "edge@example.test", "card-1");
  assert.match((await req(`/app/payment-success?reference=${ref}`)).text, /Payment Failed/);
  assert.equal((await entitlementOf("edge")).premiumAccess, false);
  await hook(ref, "successful", 500, "edge@example.test", "bank-1");
  assert.equal((await entitlementOf("edge")).premiumAccess, true);
  const done = await req(`/app/payment-success?reference=${ref}`);
  assert.match(done.text, /Payment Complete/);
  assert.match(done.text, /dailyreading:\/\/payment-success/);
  const page = await signIn("edge", "ngn-monthly");
  assert.match(page.page.text, /already have an active subscription/);
});

await test("Simultaneous notifications for one payment add exactly one period", async () => {
  await newUser("race");
  const ref = await buy(await signIn("race", "ngn-monthly"), "ngn-monthly");
  await Promise.all(["a", "b", "c"].map((id) => hook(ref, "successful", 500, "race@example.test", `race-${id}`)));
  const ent = await entitlementOf("race");
  const months = (new Date(ent.expiresAt) - Date.now()) / 86400000;
  assert.ok(months < 32, `expected one month, got ${months} days`);
});

await test("Unconfirmed payment is reconciled with Flutterwave when status is checked", async () => {
  await newUser("closed");
  const ref = await buy(await signIn("closed", "ngn-monthly"), "ngn-monthly");
  const realFetch = global.fetch;
  let lookups = 0;
  global.fetch = (url, opts) => {
    if (!String(url).startsWith("https://api.flutterwave.com/")) return realFetch(url, opts);
    lookups += 1;
    assert.match(String(url), /verify_by_reference\?tx_ref=DRSUB-/);
    return Promise.resolve(new Response(JSON.stringify({ status: "success", data: {
      id: 991, tx_ref: ref, amount: 500, currency: "NGN", status: "successful",
      customer: { email: "ravesb_abc123_closed@example.test" },
    } }), { status: 200 }));
  };
  process.env.FLUTTERWAVE_ENV = "sandbox";
  process.env.FLUTTERWAVE_SECRET_KEY = "FLWSECK_TEST-fake";
  try {
    const status = await req(`/api/v1/app/payment-status/${ref}`, { headers: authHeaders(tokens.closed) });
    assert.equal(status.json.data.status, "SUCCESS");
    assert.equal((await entitlementOf("closed")).premiumAccess, true);
    assert.equal(lookups, 1);
    const other = await req(`/api/v1/app/payment-status/${ref}`, { headers: authHeaders(tokens.web) });
    assert.equal(other.status, 404);
  } finally {
    global.fetch = realFetch;
    process.env.FLUTTERWAVE_ENV = "local_test";
    delete process.env.FLUTTERWAVE_SECRET_KEY;
  }
});

await test("Expired subscription loses access", async () => {
  const user = store.appUser.find((u) => u.email === "closed@example.test");
  for (const s of store.subscription.filter((x) => x.userId === user.id)) s.expiresAt = new Date(Date.now() - 1000);
  const ent = await entitlementOf("closed");
  assert.equal(ent.status, "EXPIRED");
  assert.equal(ent.premiumAccess, false);
});

server.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error("TEST SUITE CRASHED:", err);
  process.exit(1);
});
