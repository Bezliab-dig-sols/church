// CORS-enabled JSON API for the Daily Reading app and other church integrations.
const express = require("express");
const router = express.Router();

const { publicConfig, baseUrlFromRequest } = require("../lib/config");
const { corsMiddleware, asyncHandler, rateLimit } = require("../lib/http");
const data = require("../lib/data");
const payments = require("../lib/payments");

router.use(corsMiddleware);

const initLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, keyPrefix: "api-giving-init" });

function dateParam(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) ? String(value) : data.todayISO();
}

router.get("/health", asyncHandler(async (req, res) => {
  const status = data.dbStatus();
  res.json({
    ok: true,
    data: {
      status: "ok",
      database: status.connected ? "connected" : "fallback",
      paymentMode: publicConfig().payments.mode,
      timestamp: new Date().toISOString(),
    },
  });
}));

router.get("/config", (req, res) => {
  res.json({ ok: true, data: publicConfig() });
});

router.get("/daily-reading", asyncHandler(async (req, res) => {
  const reading = await data.getDailyReading(dateParam(req.query.date));
  res.json({ ok: true, data: reading });
}));

router.get("/daily-readings", asyncHandler(async (req, res) => {
  const readings = await data.getDailyReadings(req.query.limit || 7);
  res.json({ ok: true, data: readings });
}));

router.get("/announcements", asyncHandler(async (req, res) => {
  const rows = await data.getAnnouncements();
  res.json({ ok: true, data: rows });
}));

router.get("/events", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getEvents();
  if (category) rows = rows.filter((e) => e.category.toLowerCase() === String(category).toLowerCase());
  res.json({ ok: true, data: rows });
}));

router.get("/sermons", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getSermons();
  if (category) rows = rows.filter((s) => s.category.toLowerCase() === String(category).toLowerCase());
  res.json({ ok: true, data: rows });
}));

router.get("/resources", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getResources();
  if (category) rows = rows.filter((r) => r.category.toLowerCase() === String(category).toLowerCase());
  res.json({ ok: true, data: rows });
}));

router.get("/giving/config", (req, res) => {
  const { payments: pay } = publicConfig();
  res.json({
    ok: true,
    data: {
      ...pay,
      webhookUrl: `${baseUrlFromRequest(req)}${pay.webhookPath}`,
      funds: publicConfig().site.funds,
    },
  });
});

// Used by the Daily Reading app / website to start a Flutterwave donation.
router.post("/giving/initialize", initLimiter, asyncHandler(async (req, res) => {
  const result = await payments.initializePayment(req.body, baseUrlFromRequest(req));
  res.status(201).json({ ok: true, data: result });
}));

router.get("/giving/status/:reference", asyncHandler(async (req, res) => {
  const donation = await data.prisma.donation.findUnique({
    where: { reference: String(req.params.reference).slice(0, 100) },
  });
  if (!donation) return res.status(404).json({ ok: false, error: "Donation not found" });
  res.json({ ok: true, data: payments.safeDonation(donation) });
}));

// Server-side verification for apps that receive Flutterwave's callback parameters.
router.post("/payments/verify", initLimiter, asyncHandler(async (req, res) => {
  const { transaction_id, tx_ref } = req.body || {};
  if (!tx_ref) return res.status(400).json({ ok: false, error: "tx_ref is required" });

  const result = transaction_id
    ? await payments.handleCallback({ transaction_id, tx_ref })
    : await payments.handleCallback({ tx_ref, status: "failed" });

  if (!result.ok) return res.status(400).json(result);
  res.json({ ok: true, data: payments.safeDonation(result.donation) });
}));

module.exports = router;
