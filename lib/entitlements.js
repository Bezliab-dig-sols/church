// Cryptographically signed offline entitlements for the Daily Reading app.
//
// Algorithm: Ed25519 (raw message = base64url JSON payload, base64url signature).
// Token format: "<base64url(payloadJSON)>.<base64url(Ed25519 signature)>"
// Private key stays server-side (ENTITLEMENT_PRIVATE_KEY); only public keys are exposed.
// No premium feature list is invented: `features` is always [] until configured.

const crypto = require("crypto");
const { getConfig } = require("./config");

const TOKEN_TYPE = "daily-reading-entitlement/v1";
const ISSUER = "hmagbc-daily-reading";
const ALGORITHM = "Ed25519";
const CLOCK_SKEW_SECONDS = 60; // Tolerance for minor client/server clock drift on iat/nbf.

const PREMIUM_STATUSES = new Set(["ACTIVE", "CANCELLED_PENDING_EXPIRY"]);
const KNOWN_STATUSES = new Set([
  "FREE",
  "PENDING_PAYMENT",
  "ACTIVE",
  "CANCELLED_PENDING_EXPIRY",
  "EXPIRED",
  "REVOKED",
]);
const REVOKED_STATUSES = new Set(["REVOKED", "REFUNDED", "CHARGEBACK"]);

function addMonths(date, months) {
  const targetMonth = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate();
  // Set month and clamped day together to avoid JS Date overflow (31 Jan + 1 month => 28/29 Feb).
  return new Date(Date.UTC(date.getUTCFullYear(), targetMonth, Math.min(date.getUTCDate(), lastDay), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()));
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function unb64url(input) {
  return Buffer.from(String(input), "base64url");
}

function parsePublicKeyMap(json) {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out = {};
    for (const [kid, pem] of Object.entries(parsed)) {
      if (typeof kid === "string" && typeof pem === "string" && /BEGIN PUBLIC KEY/.test(pem)) {
        out[kid] = pem.replace(/\\n/g, "\n");
      }
    }
    return out;
  } catch (_) {
    console.error("[entitlements] ENTITLEMENT_PUBLIC_KEYS is not valid JSON");
    return {};
  }
}

function getPublicKeyInfo(cfg = getConfig()) {
  const previous = parsePublicKeyMap(cfg.subscriptions.entitlementPublicKeys);
  const privatePem = cfg.subscriptions.entitlementPrivateKey;
  let activePublicKey = null;

  if (privatePem) {
    try {
      const privateKey = crypto.createPrivateKey(privatePem);
      activePublicKey = crypto.createPublicKey(privateKey).export({ type: "spki", format: "pem" });
    } catch (err) {
      console.error("[entitlements] Invalid ENTITLEMENT_PRIVATE_KEY:", err.message);
    }
  }

  // During rotation the currently configured active key is included alongside previous keys.
  const keys = { ...previous };
  if (activePublicKey) keys[cfg.subscriptions.entitlementKeyId] = activePublicKey;

  return {
    configured: Boolean(activePublicKey),
    kid: cfg.subscriptions.entitlementKeyId,
    publicKeyPem: activePublicKey,
    // Public keys only — safe to return to Flutter for offline verification.
    verificationKeys: Object.entries(keys).map(([kid, publicKeyPem]) => ({ kid, publicKeyPem })),
    algorithm: ALGORITHM,
  };
}

function signEntitlement(payload, cfg = getConfig()) {
  const privatePem = cfg.subscriptions.entitlementPrivateKey;
  if (!privatePem) return null;

  const privateKey = crypto.createPrivateKey(privatePem);
  const payloadB64 = b64url(JSON.stringify(payload));
  const signature = crypto.sign(null, Buffer.from(payloadB64, "ascii"), privateKey);
  return `${payloadB64}.${signature.toString("base64url")}`;
}

function parseNow(value) {
  if (value === undefined) return Math.floor(Date.now() / 1000);
  // A non-finite or non-integer `now` would make every `>` comparison false and bypass expiry.
  return Number.isSafeInteger(value) ? value : null;
}

function resolveVerificationKeys(keys) {
  const list = Array.isArray(keys) ? keys : [];
  const out = [];
  for (const entry of list) {
    if (!entry || typeof entry.kid !== "string" || !entry.kid) continue;
    try {
      const keyObject = crypto.createPublicKey(entry.publicKeyPem);
      // Only Ed25519 keys can validate this token format; reject misconfigured non-Ed25519 keys.
      if (keyObject.asymmetricKeyType !== "ed25519") continue;
      out.push({ kid: entry.kid, keyObject });
    } catch (_) {
      // Ignore unusable key entries; never fall back to trusting an unverified payload.
    }
  }
  return out;
}

// Runs ONLY after the Ed25519 signature has been verified against a trusted key.
// Validates complete claim structure, types, time ordering and status semantics before
// any expiry or offline-grace decision is made.
function validateSignedClaims(payload, now) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  if (
    payload.typ !== TOKEN_TYPE ||
    payload.alg !== ALGORITHM ||
    payload.iss !== ISSUER ||
    typeof payload.kid !== "string" ||
    !payload.kid
  ) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  if (!Number.isSafeInteger(payload.sub) || payload.sub <= 0) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }

  // Required timestamps and grace claim must be finite integers (reject NaN/Infinity/strings).
  for (const key of ["iat", "nbf", "exp", "subscriptionExpiresAt", "graceHours"]) {
    if (!Number.isSafeInteger(payload[key]) || payload[key] < 0) {
      return { ok: false, reason: "INVALID_CLAIMS" };
    }
  }
  if (payload.iat > payload.nbf || payload.nbf > payload.exp) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  if (!KNOWN_STATUSES.has(payload.status) || typeof payload.premium !== "boolean") {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  // Status and premium flag must agree: a non-premium status can never assert premium access.
  if (payload.premium !== PREMIUM_STATUSES.has(payload.status)) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  if (payload.premium && payload.subscriptionExpiresAt < payload.iat) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }
  if (!Array.isArray(payload.features) || !payload.features.every((f) => typeof f === "string")) {
    return { ok: false, reason: "INVALID_CLAIMS" };
  }

  // Optional issuer metadata, validated when present so unexpected shapes cannot slip through.
  const optional = {
    sid: (v) => Number.isSafeInteger(v) && v > 0,
    email: (v) => typeof v === "string",
    planCode: (v) => typeof v === "string",
    billingInterval: (v) => typeof v === "string",
    durationMonths: (v) => Number.isSafeInteger(v) && v > 0,
    currency: (v) => typeof v === "string",
    amountMinorUnits: (v) => Number.isSafeInteger(v) && v > 0,
    lastSyncAt: (v) => Number.isSafeInteger(v) && v >= 0,
    nonce: (v) => typeof v === "string",
  };
  for (const [key, check] of Object.entries(optional)) {
    if (payload[key] !== undefined && payload[key] !== null && !check(payload[key])) {
      return { ok: false, reason: "INVALID_CLAIMS" };
    }
  }

  // Security order after signature + structure:
  // 1. Revocation is absolute (and must never qualify for offline grace).
  // 2. Future-dated tokens are not valid yet.
  // 3. Paid subscription expiry is the hard upper bound, checked BEFORE token expiry/grace.
  // 4. Signed token expiry bounds staleness of revocation information.
  if (REVOKED_STATUSES.has(payload.status)) return { ok: false, reason: "REVOKED" };
  if (now + CLOCK_SKEW_SECONDS < payload.iat || now + CLOCK_SKEW_SECONDS < payload.nbf) {
    return { ok: false, reason: "NOT_YET_VALID" };
  }
  if (now > payload.subscriptionExpiresAt) return { ok: false, reason: "SUBSCRIPTION_EXPIRED" };
  if (now > payload.exp) return { ok: false, reason: "TOKEN_EXPIRED" };
  return { ok: true };
}

function verifyEntitlement(token, options = {}) {
  const cfg = getConfig();
  const now = parseNow(options.now);
  if (now === null) return { valid: false, reason: "INVALID_TIME" };

  // Step 1: envelope syntax. Only the key-selector fields are read before signature verification,
  // strictly to choose the verification key; no claim is trusted or returned at this stage.
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, reason: "MALFORMED" };
  }
  const parts = token.split(".");
  if (
    parts.length !== 2 ||
    !/^[A-Za-z0-9_-]+$/.test(parts[0]) ||
    !/^[A-Za-z0-9_-]+$/.test(parts[1])
  ) {
    return { valid: false, reason: "MALFORMED" };
  }

  let payload;
  try {
    payload = JSON.parse(unb64url(parts[0]).toString("utf8"));
  } catch (_) {
    return { valid: false, reason: "MALFORMED" };
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.typ !== TOKEN_TYPE ||
    payload.alg !== ALGORITHM ||
    typeof payload.kid !== "string" ||
    !payload.kid
  ) {
    return { valid: false, reason: "UNSUPPORTED_PAYLOAD" };
  }

  // Step 2: key lookup by signed kid among trusted public keys.
  const keys = resolveVerificationKeys(options.verificationKeys || getPublicKeyInfo(cfg).verificationKeys);
  const keyEntry = keys.find((k) => k.kid === payload.kid);
  if (!keyEntry) return { valid: false, reason: "UNKNOWN_KEY" };

  // Step 3: Ed25519 signature verification over the exact ASCII payload segment.
  // This is the trust boundary: no claim is acted upon or returned before it succeeds.
  const signature = unb64url(parts[1]);
  let signatureOk = false;
  try {
    signatureOk =
      signature.length === 64 &&
      crypto.verify(null, Buffer.from(parts[0], "ascii"), keyEntry.keyObject, signature);
  } catch (_) {
    signatureOk = false;
  }
  if (!signatureOk) return { valid: false, reason: "INVALID_SIGNATURE" };

  // Step 4: full claim validation on the authenticated payload, before any expiry/grace decision.
  const claimCheck = validateSignedClaims(payload, now);
  if (!claimCheck.ok) return { valid: false, reason: claimCheck.reason, payload };

  return { valid: true, reason: "VALID", payload };
}

// Offline access uses a fully verified signed entitlement plus a bounded grace window
// for connectivity loss. Grace is capped by BOTH the server's configured maximum and the
// paid subscription expiry; it never extends access past paid validity or overrides revocation.
function validateOfflineAccess(token, options = {}) {
  const cfg = getConfig();
  const now = parseNow(options.now);
  if (now === null) return { allowed: false, reason: "INVALID_TIME" };

  // verifyEntitlement enforces signature verification and ALL claim/temporal/status checks
  // before returning TOKEN_EXPIRED, so grace can never rely on an unverified or partial payload.
  const result = verifyEntitlement(token, { ...options, now });
  if (!result.valid) {
    if (result.reason === "TOKEN_EXPIRED" && result.payload) {
      const p = result.payload;
      // Defense in depth: offline grace is a subset of the remaining paid period.
      if (now > p.subscriptionExpiresAt) {
        return { allowed: false, reason: "SUBSCRIPTION_EXPIRED", payload: p };
      }
      if (!p.premium || REVOKED_STATUSES.has(p.status)) {
        return { allowed: false, reason: REVOKED_STATUSES.has(p.status) ? "REVOKED" : "FREE", payload: p };
      }
      const configuredGraceHours = Number.isSafeInteger(cfg.subscriptions.offlineGraceHours)
        ? Math.max(0, cfg.subscriptions.offlineGraceHours)
        : 0;
      const overrideHours = options.graceHours === undefined
        ? configuredGraceHours
        : Number(options.graceHours);
      // Caller/payload grace can only REDUCE the window, never exceed server policy.
      const effectiveHours = Number.isFinite(overrideHours)
        ? Math.min(Math.max(0, p.graceHours), configuredGraceHours, Math.max(0, overrideHours))
        : 0;
      if (now <= p.exp + effectiveHours * 3600) {
        return { allowed: true, reason: "OFFLINE_GRACE", payload: p };
      }
      return { allowed: false, reason: "OFFLINE_GRACE_EXPIRED", payload: p };
    }
    return { allowed: false, reason: result.reason, payload: result.payload || null };
  }

  const p = result.payload;
  return {
    allowed: p.premium,
    reason: p.premium ? "SIGNED_VALID" : "FREE",
    payload: p,
  };
}

// Derives authoritative entitlement from persisted subscription periods.
// Rows are ordered by creation time (newest purchase wins) so renewals/revocations are unambiguous.
function deriveEntitlement(subscriptions = [], pendingPayment = null, nowDate = new Date()) {
  const now = nowDate.getTime();
  const rows = [...subscriptions].sort((a, b) => {
    const ta = new Date(a.createdAt || a.startsAt || 0).getTime();
    const tb = new Date(b.createdAt || b.startsAt || 0).getTime();
    return tb - ta || (b.id || 0) - (a.id || 0);
  });

  const latest = rows[0] || null;
  // The live period that ends last (stacked renewals).
  const activePeriod = rows
    .filter(
      (s) =>
        (s.status === "ACTIVE" || s.status === "CANCELLED") &&
        s.expiresAt &&
        new Date(s.expiresAt).getTime() > now,
    )
    .sort((a, b) => new Date(b.expiresAt).getTime() - new Date(a.expiresAt).getTime())[0];

  let status = "FREE";
  let premiumAccess = false;
  let current = null;

  if (latest && ["REFUNDED", "CHARGEBACK", "REVOKED"].includes(latest.status)) {
    status = "REVOKED";
    current = latest;
  } else if (activePeriod) {
    status = activePeriod.status === "CANCELLED" ? "CANCELLED_PENDING_EXPIRY" : "ACTIVE";
    premiumAccess = true;
    current = activePeriod;
  } else if (latest && ["ACTIVE", "CANCELLED", "EXPIRED"].includes(latest.status)) {
    status = "EXPIRED";
    current = latest;
  } else if (latest && latest.status === "PENDING") {
    status = "PENDING_PAYMENT";
    current = latest;
  } else if (pendingPayment) {
    status = "PENDING_PAYMENT";
  }

  return { status, premiumAccess, current, activePeriod: premiumAccess ? activePeriod : null };
}

function buildOfflinePayload({ user, subscription, plan, entitlement, nowDate = new Date(), cfg = getConfig() }) {
  const nowSec = Math.floor(nowDate.getTime() / 1000);
  const subExpirySec = subscription && subscription.expiresAt
    ? Math.floor(new Date(subscription.expiresAt).getTime() / 1000)
    : nowSec;
  const ttl = cfg.subscriptions.entitlementTokenTtlSeconds;
  // Clamp exp >= iat so even an already-expired subscription produces a well-formed token
  // that is rejected for SUBSCRIPTION_EXPIRED rather than INVALID_CLAIMS.
  const exp = Math.min(Math.max(subExpirySec, nowSec), nowSec + ttl);

  return {
    typ: TOKEN_TYPE,
    alg: "Ed25519",
    kid: cfg.subscriptions.entitlementKeyId,
    iss: ISSUER,
    sub: user.id,
    email: user.email,
    sid: subscription ? subscription.id : null,
    planCode: plan ? plan.code : null,
    billingInterval: plan ? plan.billingInterval : null,
    durationMonths: plan ? plan.durationMonths : null,
    currency: subscription ? subscription.currency : null,
    amountMinorUnits: subscription ? subscription.amountMinorUnits : null,
    status: entitlement.status,
    premium: entitlement.premiumAccess,
    features: [], // No premium features invented; configurable later.
    iat: nowSec,
    nbf: nowSec,
    exp,
    subscriptionExpiresAt: subExpirySec,
    graceHours: cfg.subscriptions.offlineGraceHours,
    lastSyncAt: nowSec,
    nonce: crypto.randomBytes(8).toString("hex"),
  };
}

module.exports = {
  addMonths,
  getPublicKeyInfo,
  signEntitlement,
  verifyEntitlement,
  validateOfflineAccess,
  deriveEntitlement,
  buildOfflinePayload,
  TOKEN_TYPE,
};
