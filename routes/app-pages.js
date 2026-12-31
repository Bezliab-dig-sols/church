// Website-side deep link callbacks, App Links / Universal Links association files,
// and the official Daily Reading app download portal.
// Deep links only return users to the app; they never grant premium access.

const express = require("express");
const router = express.Router();

const { getConfig, baseUrlFromRequest } = require("../lib/config");
const { asyncHandler, rateLimit } = require("../lib/http");
const subscriptions = require("../lib/subscriptions");

// The app registers dailyreading:// itself, so it is the default when unset.
const DEFAULT_DEEP_LINK = "dailyreading://";

function buildAppDeepLink(outcome, reference, cfg) {
  const base = cfg.dailyReading.deepLink || DEFAULT_DEEP_LINK;
  const params = new URLSearchParams();
  if (reference) params.set("reference", reference);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return `${base}${base.endsWith("/") ? "" : "/"}${outcome}${suffix}`;
}

// Android Chrome: an intent:// URL opens the installed app, else goes to the download page.
function buttonLink(deepLink, req, cfg) {
  const pkg = cfg.appLinks.androidPackage;
  const match = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(deepLink);
  if (!pkg || !match || !/android/i.test(req.get("user-agent") || "")) return deepLink;
  const fallback = encodeURIComponent(`${baseUrlFromRequest(req)}/download`);
  return `intent://${match[2]}#Intent;scheme=${match[1]};package=${pkg};S.browser_fallback_url=${fallback};end`;
}

// Android App Links: never invent package name or SHA-256 fingerprints.
router.get("/.well-known/assetlinks.json", (req, res) => {
  const links = getConfig().appLinks;
  const configured = Boolean(links.androidPackage && links.androidFingerprints.length);
  const statement = configured
    ? [{
        relation: ["delegate_permission/common.handle_all_urls"],
        target: {
          namespace: "android_app",
          package_name: links.androidPackage,
          sha256_cert_fingerprints: links.androidFingerprints,
        },
      }]
    : [];
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-App-Links-Status", configured ? "configured" : "unconfigured");
  res.status(200).json(statement);
});

// iOS Universal Links: never invent bundle identifier or Apple Team ID.
router.get("/.well-known/apple-app-site-association", (req, res) => {
  const links = getConfig().appLinks;
  const configured = Boolean(links.iosBundleId && links.iosTeamId);
  const document = configured
    ? { applinks: { apps: [], details: [{ appID: `${links.iosTeamId}.${links.iosBundleId}`, paths: ["/app/*"] }] } }
    : {};
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-App-Links-Status", configured ? "configured" : "unconfigured");
  res.status(200).json(document);
});

// Official download portal (no fabricated store links or published status).
router.get("/download", (req, res) => {
  const cfg = getConfig();
  res.render("pages/download", {
    dailyReading: cfg.dailyReading,
    links: cfg.appLinks,
  });
});

const OUTCOMES = {
  "payment-success": { title: "Payment Complete", message: "Your payment is confirmed. Return to the app to start using your subscription." },
  "payment-pending": { title: "Payment Being Confirmed", message: "Flutterwave has not confirmed this payment yet. If you were charged, do not pay again: the app will unlock once it is confirmed." },
  "payment-cancelled": { title: "Payment Cancelled", message: "No subscription charge was made for this attempt.", retry: true },
  "payment-failed": { title: "Payment Failed", message: "The payment did not go through and nothing was activated.", retry: true },
  activate: { title: "Open Daily Reading", message: "Return to the app to check your subscription." },
};

function renderCallback(req, res, outcome, { reference = "", status = 200, error = null } = {}) {
  const cfg = getConfig();
  const deepLink = outcome ? buttonLink(buildAppDeepLink(outcome, reference, cfg), req, cfg) : null;
  res.setHeader("Cache-Control", "no-store");
  res.status(status).render("pages/app-callback", {
    ...(OUTCOMES[outcome] || { title: "Invalid Payment Link", message: "This payment could not be found." }),
    outcome,
    error,
    reference,
    deepLink,
    autoOpen: Boolean(outcome) && outcome !== "activate" && outcome !== "payment-pending",
    downloadUrl: "/download",
  });
}

const verifyLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, keyPrefix: "app-return" });
const referenceOf = (req) => String(req.query.reference || req.query.tx_ref || "").slice(0, 100);

// Flutterwave returns here for success, failure AND cancel. The outcome shown is decided
// by the server's verification, never by the query string alone.
router.get("/app/payment-success", verifyLimiter, asyncHandler(async (req, res) => {
  const cfg = getConfig();
  // When Flutterwave appends to our URL both ?reference= and tx_ref= are present.
  const reference = referenceOf(req);
  if (!reference) return renderCallback(req, res, "activate");
  const gatewayStatus = String(req.query.status || "").toLowerCase();
  const result = await subscriptions.handleCallback(
    { reference, transaction_id: String(req.query.transaction_id || "").slice(0, 100) },
    cfg,
  );
  if (!result.payment) {
    return renderCallback(req, res, null, { status: 400, error: result.error });
  }
  const state = result.payment.status;
  let outcome;
  if (result.ok && state === "SUCCESS") outcome = "payment-success";
  else if (state === "FAILED") outcome = "payment-failed";
  else if (state !== "PENDING") outcome = "payment-failed";
  else outcome = gatewayStatus === "cancelled" ? "payment-cancelled" : "payment-pending";
  return renderCallback(req, res, outcome, {
    reference,
    error: outcome === "payment-failed" ? result.error : null,
  });
}));

for (const outcome of ["payment-cancelled", "payment-failed", "activate"]) {
  router.get(`/app/${outcome}`, (req, res) => renderCallback(req, res, outcome, { reference: referenceOf(req) }));
}

module.exports = router;
