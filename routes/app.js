// Daily Reading mobile API — versioned under /api/v1/app.
// Content APIs stay in routes/api.js unchanged; this router adds accounts, plans,
// subscription checkout, entitlements, devices and synchronization.

const express = require("express");
const router = express.Router();

const { getConfig, baseUrlFromRequest } = require("../lib/config");
const { corsMiddleware, asyncHandler, rateLimit } = require("../lib/http");
const auth = require("../lib/auth");
const payments = require("../lib/payments");
const subscriptions = require("../lib/subscriptions");
const entitlements = require("../lib/entitlements");
const webCheckout = require("../lib/web-checkout");

router.use(corsMiddleware);

const authLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, keyPrefix: "app-auth" });
const checkoutLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, keyPrefix: "app-checkout" });
const deviceLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, keyPrefix: "app-device" });

function ok(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

function requireLocalTestMode(req, res, next) {
  if (!getConfig().payments.localTestMode) {
    return res.status(404).json({ ok: false, error: "Not found", code: "NOT_FOUND" });
  }
  return next();
}

async function optionalUser(req) {
  const token = auth.bearerToken(req);
  if (!token) return null;
  try {
    const { prisma } = require("../lib/data");
    const session = await auth.dbCall(() =>
      prisma.authSession.findUnique({ where: { accessTokenHash: auth.hashToken(token) } }),
    );
    if (!session || session.revokedAt || new Date(session.accessExpiresAt).getTime() <= Date.now()) return null;
    const user = await auth.dbCall(() => prisma.appUser.findUnique({ where: { id: session.userId } }));
    if (!user || user.status !== "ACTIVE") return null;
    return user;
  } catch (_) {
    return null;
  }
}

// Public verification keys (Ed25519 SPKI PEM); never contains the private key.
router.get("/entitlement/public-key", (req, res) => {
  const info = entitlements.getPublicKeyInfo();
  ok(res, {
    configured: info.configured,
    algorithm: info.algorithm,
    activeKid: info.kid,
    publicKeyPem: info.publicKeyPem,
    verificationKeys: info.verificationKeys,
  });
});

// Official four plans, with eligible plan codes for the authenticated user's server-resolved region.
router.get("/plans", asyncHandler(async (req, res) => {
  const user = await optionalUser(req);
  const plans = await subscriptions.getPlans();
  const pricing = user ? auth.resolveCountry(req, user) : null;
  const eligiblePlanCodes = pricing
    ? plans.filter((p) => p.active && p.region === pricing.region).map((p) => p.code)
    : [];
  ok(res, {
    plans,
    pricing,
    eligiblePlanCodes,
    currency: pricing ? auth.currencyForRegion(pricing.region) : null,
    authenticated: Boolean(user),
  });
}));

// --- Authentication ---
router.post("/auth/register", authLimiter, asyncHandler(async (req, res) => {
  const result = await auth.registerUser(req.body || {}, req);
  ok(res, result, 201);
}));

router.post("/auth/login", authLimiter, asyncHandler(async (req, res) => {
  ok(res, await auth.loginUser(req.body || {}, req));
}));

router.post("/auth/refresh", authLimiter, asyncHandler(async (req, res) => {
  ok(res, await auth.rotateSession((req.body || {}).refreshToken, req));
}));

router.post("/auth/recovery/redeem", authLimiter, asyncHandler(async (req, res) => {
  ok(res, await auth.redeemRecoveryCode(req.body || {}));
}));

router.post("/auth/logout", auth.requireAppAuth, asyncHandler(async (req, res) => {
  await auth.revokeSession(req.appSession.id);
  ok(res, { loggedOut: true });
}));

router.get("/auth/me", auth.requireAppAuth, asyncHandler(async (req, res) => {
  ok(res, {
    user: auth.safeUser(req.appUser),
    pricing: auth.resolveCountry(req, req.appUser),
  });
}));

router.post("/auth/password", auth.requireAppAuth, asyncHandler(async (req, res) => {
  ok(res, await auth.changePassword(req.appUser, req.body || {}));
}));

// One-time link that opens the website subscription page signed in as this account.
router.post("/web-session", auth.requireAppAuth, checkoutLimiter, asyncHandler(async (req, res) => {
  const planCode = String((req.body || {}).planCode || "").trim().toLowerCase() || null;
  const platform = (req.body || {}).platform === "ios" ? "ios" : "android";
  if (planCode) await subscriptions.resolveEligiblePlan(planCode, req, req.appUser);
  const { token, expiresIn } = await webCheckout.createHandoff(req.appUser, { planCode, platform });
  ok(res, { url: `${baseUrlFromRequest(req)}/subscribe/start#t=${token}`, expiresIn }, 201);
}));

// --- Subscription checkout & status ---
router.post("/checkout", auth.requireAppAuth, checkoutLimiter, asyncHandler(async (req, res) => {
  ok(res, await subscriptions.initializeCheckout(req.body || {}, req, req.appUser), 201);
}));

router.get("/payment-status/:reference", auth.requireAppAuth, asyncHandler(async (req, res) => {
  ok(res, await subscriptions.getPaymentStatus(req.appUser, req.params.reference));
}));

router.get("/entitlement", auth.requireAppAuth, asyncHandler(async (req, res) => {
  await subscriptions.reconcileRecent(req.appUser);
  ok(res, await subscriptions.getEntitlement(req.appUser, req));
}));

router.get("/sync", auth.requireAppAuth, asyncHandler(async (req, res) => {
  await subscriptions.verifyDeviceActivation(
    req.appUser,
    req.get("x-device-installation-id"),
    req.get("x-device-activation"),
  );
  await subscriptions.reconcileRecent(req.appUser);
  ok(res, await subscriptions.getSyncData(req.appUser, req));
}));

router.post("/subscriptions/:reference/cancel", auth.requireAppAuth, asyncHandler(async (req, res) => {
  ok(res, {
    subscription: await subscriptions.cancelSubscription(req.appUser, req.params.reference),
    entitlement: await subscriptions.getEntitlement(req.appUser, req),
  });
}));

// --- Device registration, activation & revocation ---
router.post("/devices", auth.requireAppAuth, deviceLimiter, asyncHandler(async (req, res) => {
  ok(res, await subscriptions.registerDevice(req.appUser, req.body || {}), 201);
}));

router.get("/devices", auth.requireAppAuth, asyncHandler(async (req, res) => {
  const { prisma } = require("../lib/data");
  const rows = await subscriptions.dbCall(() =>
    prisma.mobileDevice.findMany({ where: { userId: req.appUser.id }, orderBy: { createdAt: "desc" } }),
  );
  ok(res, { devices: rows.map(subscriptions.safeDevice) });
}));

router.delete("/devices/:id", auth.requireAppAuth, asyncHandler(async (req, res) => {
  ok(res, { device: await subscriptions.revokeDevice(req.appUser, req.params.id) });
}));

// --- Local test mode only: simulated Flutterwave checkout + signed webhook (no real money) ---
router.get("/mock-checkout", requireLocalTestMode, asyncHandler(async (req, res) => {
  const { prisma } = require("../lib/data");
  const reference = String(req.query.reference || "").slice(0, 100);
  const payment = await subscriptions.dbCall(() =>
    prisma.subscriptionPayment.findUnique({ where: { reference }, include: { plan: true, user: true } }),
  );
  if (!payment) return res.status(404).send("Unknown payment reference");
  res.render("pages/app-mock-checkout", {
    payment,
    amountMajor: (payment.amountMinorUnits / 100).toLocaleString("en-US", { minimumFractionDigits: 2 }),
    reference,
    localWebhookSecret: payments.localWebhookSecret(),
    baseUrl: baseUrlFromRequest(req),
  });
}));

router.post("/mock-webhook", requireLocalTestMode, asyncHandler(async (req, res) => {
  const result = await subscriptions.handleWebhook(
    JSON.stringify(req.body || {}),
    req.get("verif-hash") || req.get("x-flutterwave-signature"),
  );
  res.status(result.status).json(result.body);
}));

// Consistent JSON errors for the app API.
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof auth.AppError || err instanceof payments.PaymentError) {
    return res.status(err.status).json({
      ok: false,
      error: err.message,
      code: err.code || (err instanceof payments.PaymentError ? "PAYMENT_ERROR" : "ERROR"),
    });
  }
  console.error("[app-api] Unhandled error:", err.message);
  return res.status(500).json({ ok: false, error: "Unexpected server error", code: "INTERNAL_ERROR" });
});

module.exports = router;
