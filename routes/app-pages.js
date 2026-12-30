// Website-side deep link callbacks, App Links / Universal Links association files,
// and the official Daily Reading app download portal.
// Deep links only return users to the app; they never grant premium access.

const express = require("express");
const router = express.Router();

const { getConfig, baseUrlFromRequest } = require("../lib/config");
const { asyncHandler } = require("../lib/http");
const subscriptions = require("../lib/subscriptions");

function buildAppDeepLink(outcome, reference, cfg) {
  const base = cfg.dailyReading.deepLink;
  if (!base) return null;
  const cleanBase = base.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (reference) params.set("reference", reference);
  const suffix = params.toString() ? `?${params.toString()}` : "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleanBase)) {
    return `${cleanBase}/${outcome}${suffix}`;
  }
  return `${base}${outcome}${suffix}`;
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

const CALLBACK_OUTCOMES = {
  "payment-success": { title: "Payment Complete", outcome: "payment-success", success: true },
  "payment-cancelled": { title: "Payment Cancelled", outcome: "payment-cancelled", success: false },
  "payment-failed": { title: "Payment Failed", outcome: "payment-failed", success: false },
  activate: { title: "Activate Daily Reading", outcome: "activate", success: null },
};

for (const [pathKey, meta] of Object.entries(CALLBACK_OUTCOMES)) {
  router.get(`/app/${pathKey}`, asyncHandler(async (req, res) => {
    const cfg = getConfig();
    const reference = String(req.query.reference || req.query.tx_ref || "").slice(0, 100);
    const transactionId = String(req.query.transaction_id || "").slice(0, 100);

    // Verify server-side only when gateway identifiers are supplied; never trust the URL alone.
    let verification = null;
    if (meta.outcome === "payment-success" && reference && (transactionId || cfg.payments.localTestMode)) {
      verification = await subscriptions.handleCallback({ reference, transaction_id: transactionId }, cfg);
    }
    const invalidCallback =
      meta.outcome === "payment-success" &&
      (verification
        ? !verification.ok
        : Boolean(reference) && !cfg.payments.localTestMode && !transactionId);

    if (invalidCallback) {
      return res.status(400).render("pages/app-callback", {
        ...meta,
        title: "Invalid Payment Callback",
        verification: verification || { ok: false, error: "Missing transaction_id. Payment cannot be confirmed from this link." },
        deepLink: null,
        reference,
        downloadUrl: `${baseUrlFromRequest(req)}/download`,
        appDeepLinkConfigured: false,
      });
    }

    res.render("pages/app-callback", {
      ...meta,
      verification,
      reference,
      deepLink: buildAppDeepLink(meta.outcome, reference, cfg),
      downloadUrl: "/download",
      appDeepLinkConfigured: Boolean(cfg.dailyReading.deepLink),
    });
  }));
}

module.exports = router;
