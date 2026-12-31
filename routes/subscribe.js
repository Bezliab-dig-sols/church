// Website subscription page. Plans, pricing, checkout and verification all come from
// lib/subscriptions.js (the same system the app API uses); this file only adds the pages.

const express = require("express");
const router = express.Router();

const { getConfig } = require("../lib/config");
const { asyncHandler, rateLimit, safeEqual } = require("../lib/http");
const auth = require("../lib/auth");
const payments = require("../lib/payments");
const subscriptions = require("../lib/subscriptions");
const webCheckout = require("../lib/web-checkout");

const limiter = rateLimit({ windowMs: 60 * 1000, max: 15, keyPrefix: "web-subscribe" });

router.use("/subscribe", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Reject cross-site form posts (login CSRF); SameSite=Lax alone does not cover them.
function sameOrigin(req, res, next) {
  const site = req.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return res.status(403).send("Cross-site request refused.");
  const origin = req.get("origin");
  if (!site && origin && origin !== "null") {
    let host = null;
    try { host = new URL(origin).host; } catch (_) { /* refused below */ }
    const expected = getConfig().appBaseUrl ? new URL(getConfig().appBaseUrl).host : req.get("host");
    if (host !== expected && host !== req.get("host")) return res.status(403).send("Cross-site request refused.");
  }
  return next();
}

function browserPlatform(req) {
  return /iphone|ipad|ipod/i.test(req.get("user-agent") || "") ? "ios" : "android";
}

async function renderPage(req, res, { status = 200, error = null, session } = {}) {
  const current = session === undefined ? await webCheckout.currentSession(req) : session;
  const plans = (await subscriptions.getPlans()).filter((p) => p.active);
  let entitlement = null;
  let pendingReference = null;
  let visible = plans;
  if (current) {
    await subscriptions.reconcileRecent(current.user);
    entitlement = await subscriptions.getEntitlement(current.user, req);
    visible = plans.filter((p) => p.region === entitlement.pricing.region);
    const data = await subscriptions.getSyncData(current.user, req);
    const recent = data.payments.find(
      (p) => p.status === "PENDING" && Date.now() - new Date(p.createdAt).getTime() < 60 * 60 * 1000,
    );
    pendingReference = recent ? recent.reference : null;
  }
  const wanted = current && current.row.planCode;
  const selected = (visible.find((p) => p.code === wanted) || visible[0] || {}).code;
  res.status(status).render("pages/subscribe", {
    pageTitle: "Daily Reading Subscription",
    error,
    user: current ? current.user : null,
    csrf: current ? current.csrf : null,
    plans: visible,
    selected,
    entitlement,
    pendingReference,
  });
}

router.get("/subscribe", asyncHandler(async (req, res) => renderPage(req, res)));

// The one-time token arrives in the URL fragment, which browsers never send to servers.
router.get("/subscribe/start", (req, res) => {
  res.render("pages/subscribe-start", { pageTitle: "Connecting your account" });
});

router.post("/subscribe/handoff", limiter, sameOrigin, asyncHandler(async (req, res) => {
  const sessionToken = await webCheckout.redeemHandoff(req.body.token);
  if (!sessionToken) {
    webCheckout.clearCookie(res); // never fall back to whichever account was here before
    return renderPage(req, res, {
      status: 400,
      session: null,
      error: "This link has expired or was already used. Tap Subscribe in the app again, or sign in below.",
    });
  }
  webCheckout.setCookie(res, sessionToken);
  return res.redirect(303, "/subscribe");
}));

router.post("/subscribe/login", limiter, sameOrigin, asyncHandler(async (req, res) => {
  let user;
  try {
    user = await auth.verifyCredentials(req.body);
  } catch (err) {
    if (!(err instanceof auth.AppError)) throw err;
    return renderPage(req, res, { status: err.status, session: null, error: err.message });
  }
  webCheckout.setCookie(res, await webCheckout.createLoginSession(user, { platform: browserPlatform(req) }));
  return res.redirect(303, "/subscribe");
}));

router.post("/subscribe/logout", sameOrigin, asyncHandler(async (req, res) => {
  await webCheckout.endSession(req);
  webCheckout.clearCookie(res);
  res.redirect(303, "/subscribe");
}));

router.post("/subscribe/checkout", limiter, sameOrigin, asyncHandler(async (req, res) => {
  const session = await webCheckout.currentSession(req);
  if (!session || !safeEqual(req.body.csrf, session.csrf)) {
    return renderPage(req, res, { status: 401, session: null, error: "Your session expired. Please sign in again." });
  }
  try {
    const result = await subscriptions.initializeCheckout(
      { planCode: req.body.planCode, platform: session.row.platform || browserPlatform(req) },
      req,
      session.user,
    );
    return res.redirect(303, result.authorizationUrl);
  } catch (err) {
    if (!(err instanceof auth.AppError) && !(err instanceof payments.PaymentError)) throw err;
    return renderPage(req, res, { status: err.status, session, error: err.message });
  }
}));

module.exports = router;
