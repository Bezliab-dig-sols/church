const express = require("express");
const router = express.Router();

const data = require("../lib/data");
const payments = require("../lib/payments");
const { publicConfig, baseUrlFromRequest } = require("../lib/config");
const { asyncHandler, corsMiddleware, rateLimit, isValidEmail, escapeHtml } = require("../lib/http");

const initLimiter = rateLimit({ windowMs: 60 * 1000, max: 15, keyPrefix: "web-giving-init" });
const contactLimiter = rateLimit({ windowMs: 60 * 1000, max: 10, keyPrefix: "web-contact" });

router.get("/", asyncHandler(async (req, res) => {
  const { announcements, events } = await data.getHomeData();
  const reading = await data.getDailyReading();
  res.render("pages/home", { announcements, events, reading });
}));

router.get("/about", (req, res) => res.render("pages/about"));
router.get("/services", (req, res) => res.render("pages/services"));

router.get("/events", asyncHandler(async (req, res) => {
  const events = await data.getEvents();
  res.render("pages/events", { events });
}));

router.get("/sermons", asyncHandler(async (req, res) => {
  const sermons = await data.getSermons();
  res.render("pages/sermons", { sermons });
}));

router.get("/resources", asyncHandler(async (req, res) => {
  const resources = await data.getResources();
  res.render("pages/resources", { resources });
}));

// Landing page for the Daily Reading app link (deep link / web app / stores).
router.get("/daily-reading", asyncHandler(async (req, res) => {
  const reading = await data.getDailyReading();
  res.render("pages/daily-reading", { reading });
}));

// ---------- Giving / Flutterwave ----------

router.get("/give", (req, res) => {
  res.render("pages/give", {
    error: req.flash("error")[0] || null,
    formData: req.flash("formData")[0] || {},
  });
});

router.post("/give/initialize", initLimiter, asyncHandler(async (req, res) => {
  try {
    const result = await payments.initializePayment(req.body, baseUrlFromRequest(req));
    if (req.get("accept") === "application/json" || req.xhr) {
      return res.json({ ok: true, data: result });
    }
    return res.redirect(result.authorizationUrl);
  } catch (err) {
    const message = err.status && err.status < 500 ? err.message : "We could not start your payment. Please try again.";
    const safeForm = {
      donorName: String(req.body.donorName || "").slice(0, 120),
      donorEmail: String(req.body.donorEmail || "").slice(0, 160),
      donorPhone: String(req.body.donorPhone || "").slice(0, 30),
      fund: req.body.fund,
      amount: req.body.amount,
      note: String(req.body.note || "").slice(0, 500),
    };
    if (req.get("accept") === "application/json" || req.xhr) {
      return res.status(err.status || 400).json({ ok: false, error: message });
    }
    req.flash("error", message);
    req.flash("formData", safeForm);
    res.redirect("/give");
  }
}));

function requireLocalTestMode(req, res, next) {
  if (!publicConfig().payments.mode || publicConfig().payments.mode !== "local_test") {
    return res.status(404).render("pages/404");
  }
  return next();
}

router.get("/give/mock-checkout", requireLocalTestMode, asyncHandler(async (req, res) => {
  const donation = await data.prisma.donation.findUnique({
    where: { reference: String(req.query.reference || "").slice(0, 100) },
  });
  if (!donation) return res.status(404).redirect("/give");
  res.render("pages/mock-checkout", { donation, localWebhookSecret: payments.localWebhookSecret() });
}));

// Local test-mode webhook simulator: signs a realistic payload and runs the real webhook handler.
router.post("/give/mock-webhook", requireLocalTestMode, asyncHandler(async (req, res) => {
  const reference = String(req.body.reference || "").slice(0, 100);
  const success = req.body.status !== "failed";
  const donation = await data.prisma.donation.findUnique({ where: { reference } });
  if (!donation) return res.status(404).redirect("/give");

  const txId = `local-webhook-${Date.now()}`;
  const payload = {
    event: "charge.completed",
    data: {
      id: txId,
      tx_ref: donation.reference,
      status: success ? "successful" : "failed",
      amount: donation.amountKobo / 100,
      currency: donation.currency,
      customer: { email: donation.donorEmail },
    },
  };
  await payments.handleWebhook(JSON.stringify(payload), payments.localWebhookSecret());
  res.redirect(`/give/callback?tx_ref=${encodeURIComponent(donation.reference)}&status=${success ? "successful" : "failed"}`);
}));

router.get("/give/callback", asyncHandler(async (req, res) => {
  const result = await payments.handleCallback(req.query);
  if (result.ok) {
    return res.redirect(`/give/receipt/${encodeURIComponent(result.donation.reference)}`);
  }
  const donation = result.donation || null;
  res.render("pages/give-result", { error: result.error, donation });
}));

router.get("/give/status/:reference", asyncHandler(async (req, res) => {
  const donation = await data.prisma.donation.findUnique({
    where: { reference: String(req.params.reference).slice(0, 100) },
  });
  if (!donation) return res.status(404).json({ ok: false, error: "Donation not found" });
  res.json({ ok: true, data: payments.safeDonation(donation) });
}));

router.get("/give/receipt/:reference", asyncHandler(async (req, res) => {
  const donation = await data.prisma.donation.findUnique({
    where: { reference: String(req.params.reference).slice(0, 100) },
  });
  if (!donation || donation.status !== "SUCCESS") {
    return res.render("pages/give-result", {
      error: "This donation has not been confirmed yet.",
      donation,
    });
  }
  res.render("pages/give-receipt", { donation });
}));

// ---------- Contact ----------

router.get("/contact", (req, res) =>
  res.render("pages/contact", { success: false, error: null }),
);

router.post("/contact", contactLimiter, asyncHandler(async (req, res) => {
  const name = escapeHtml(String(req.body.name || "").trim()).slice(0, 120);
  const email = String(req.body.email || "").trim().toLowerCase();
  const phone = escapeHtml(String(req.body.phone || "").trim()).slice(0, 30);
  const subject = escapeHtml(String(req.body.subject || "General Inquiry").trim()).slice(0, 120);
  const message = escapeHtml(String(req.body.message || "").trim()).slice(0, 3000);

  if (!name || !isValidEmail(email) || !message) {
    return res.status(400).render("pages/contact", {
      success: false,
      error: "Please provide your name, a valid email address, and your message.",
    });
  }

  await data.safeQuery(
    () => data.prisma.contactMessage.create({ data: { name, email, phone: phone || null, subject, message } }),
    null,
  );
  res.render("pages/contact", { success: true, error: null });
}));

// ---------- Legacy public API (kept for backwards compatibility) ----------

router.use("/api", corsMiddleware);

router.get("/api/daily-reading", asyncHandler(async (req, res) => {
  res.json(await data.getDailyReading(req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date)) ? String(req.query.date) : undefined));
}));

router.get("/api/announcements", asyncHandler(async (req, res) => {
  res.json(await data.getAnnouncements());
}));

router.get("/api/events", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getEvents();
  if (category) rows = rows.filter((e) => e.category.toLowerCase() === String(category).toLowerCase());
  res.json(rows);
}));

router.get("/api/sermons", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getSermons();
  if (category) rows = rows.filter((s) => s.category.toLowerCase() === String(category).toLowerCase());
  res.json(rows);
}));

router.get("/api/resources", asyncHandler(async (req, res) => {
  const { category } = req.query;
  let rows = await data.getResources();
  if (category) rows = rows.filter((r) => r.category.toLowerCase() === String(category).toLowerCase());
  res.json(rows);
}));

module.exports = router;
