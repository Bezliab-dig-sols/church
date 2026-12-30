const express = require("express");
const bcrypt = require("bcryptjs");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const router = express.Router();
const prisma = require("../lib/db");
const data = require("../lib/data");
const payments = require("../lib/payments");
const subscriptions = require("../lib/subscriptions");
const auth = require("../lib/auth");
const { getConfig, publicConfig, baseUrlFromRequest } = require("../lib/config");
const { asyncHandler } = require("../lib/http");
const { requireAuth } = require("../middleware/auth");

// File upload setup
const UPLOAD_DIR = path.join(__dirname, "../public/uploads");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const safe = file.originalname.replace(/[^a-z0-9.\-_]/gi, "_");
    cb(null, `${Date.now()}-${safe}`);
  },
});
const ALLOWED_MIME = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/jpeg",
  "image/png",
  "audio/mpeg",
  "video/mp4",
];
const upload = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    ALLOWED_MIME.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error("File type not allowed. Allowed: PDF, DOC/DOCX, JPG, PNG, MP3, MP4"));
  },
});
const handleUpload = (req, res, next) =>
  upload.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, error: err.message });
    return next();
  });

// GET /admin/login
router.get("/login", (req, res) => {
  if (req.session.isAdmin) return res.redirect("/admin");
  res.render("pages/admin-login", { error: req.flash("error") });
});

// POST /admin/login
router.post("/login", async (req, res) => {
  const { email, password } = req.body;
  const adminEmail = process.env.ADMIN_EMAIL || "";
  const adminHash = process.env.ADMIN_PASSWORD_HASH || "";

  if (!email || !password) {
    req.flash("error", "Please enter your email and password.");
    return res.redirect("/admin/login");
  }

  const emailMatch = email.trim().toLowerCase() === adminEmail.toLowerCase();
  const passMatch = await bcrypt.compare(password, adminHash);

  if (emailMatch && passMatch) {
    req.session.isAdmin = true;
    req.session.adminEmail = email.trim().toLowerCase();
    const returnTo = req.session.returnTo || "/admin";
    delete req.session.returnTo;
    return res.redirect(returnTo);
  }

  req.flash("error", "Incorrect email or password.");
  res.redirect("/admin/login");
});

// POST /admin/logout
router.post("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/admin/login"));
});

// All routes below require login
router.use(requireAuth);

// GET /admin — dashboard
router.get("/", asyncHandler(async (req, res) => {
  const [announcements, events, sermons, resources, readings, donations, messages, appPlans, appSubscriptions, appPayments, appUsers, appDevices] = await Promise.all([
    data.safeQuery(() => prisma.announcement.findMany({ orderBy: { createdAt: "desc" } }), []),
    data.safeQuery(() => prisma.event.findMany({ orderBy: { createdAt: "desc" } }), []),
    data.safeQuery(() => prisma.sermon.findMany({ orderBy: { createdAt: "desc" } }), []),
    data.safeQuery(() => prisma.resource.findMany({ orderBy: { uploadedAt: "desc" } }), []),
    data.safeQuery(() => prisma.dailyReading.findMany({ orderBy: { readingDate: "desc" }, take: 30 }), []),
    data.safeQuery(() => prisma.donation.findMany({ orderBy: { createdAt: "desc" }, take: 100 }), []),
    data.safeQuery(() => prisma.contactMessage.findMany({ orderBy: { createdAt: "desc" }, take: 50 }), []),
    data.safeQuery(() => subscriptions.getPlans().catch(() => []), []),
    data.safeQuery(() => prisma.subscription.findMany({ include: { plan: true, user: { select: { id: true, email: true, name: true } } }, orderBy: { createdAt: "desc" }, take: 100 }), []),
    data.safeQuery(() => prisma.subscriptionPayment.findMany({ include: { plan: true, user: { select: { id: true, email: true } } }, orderBy: { createdAt: "desc" }, take: 100 }), []),
    data.safeQuery(() => prisma.appUser.findMany({ include: { devices: { orderBy: { createdAt: "desc" } } }, orderBy: { createdAt: "desc" }, take: 100 }), []),
    data.safeQuery(() => prisma.mobileDevice.findMany({ include: { user: { select: { id: true, email: true } } }, orderBy: { createdAt: "desc" }, take: 100 }), []),
  ]);

  const cfg = publicConfig();
  const successful = donations.filter((d) => d.status === "SUCCESS");
  res.render("pages/admin", {
    adminEmail: req.session.adminEmail,
    stats: {
      announcements: announcements.filter((a) => a.active).length,
      events: events.length,
      sermons: sermons.length,
      resources: resources.length,
      readings: readings.length,
      donations: donations.length,
      givingTotalKobo: successful.reduce((sum, d) => sum + d.amountKobo, 0),
      appUsers: appUsers.length,
      appSubscriptions: appSubscriptions.filter((s) => s.status === "ACTIVE").length,
    },
    announcements,
    events,
    sermons,
    resources,
    readings,
    donations,
    messages,
    appPlans,
    appSubscriptions,
    appPayments,
    appUsers,
    appDevices,
    integrations: {
      database: data.dbStatus(),
      paymentMode: cfg.payments.mode,
      paymentConfigured: cfg.payments.configured,
      webhookConfigured: cfg.payments.webhookConfigured,
      webhookUrl: `${baseUrlFromRequest(req)}${cfg.payments.webhookPath}`,
      appWebhookUrl: `${baseUrlFromRequest(req)}/api/v1/app/payments/webhook`,
      dailyReadingAppUrl: cfg.dailyReading.appUrl,
      apiBaseUrl: `${baseUrlFromRequest(req)}/api/v1`,
      countryPolicy: getConfig().subscriptions.countryPolicy,
      defaultCountry: getConfig().subscriptions.defaultCountry,
      entitlementSigningConfigured: Boolean(getConfig().subscriptions.entitlementPrivateKey),
    },
  });
}));

// ANNOUNCEMENTS
router.post("/announcements", async (req, res) => {
  const { title, body, color } = req.body;
  if (!title || !body)
    return res.status(400).json({ error: "Title and body are required" });
  const item = await prisma.announcement.create({
    data: { title, body, color: color || "green" },
  });
  res.json({ success: true, item });
});

router.put("/announcements/:id", async (req, res) => {
  const id = parseInt(req.params.id);
  const item = await prisma.announcement.update({
    where: { id },
    data: req.body,
  });
  res.json({ success: true, item });
});

router.delete("/announcements/:id", async (req, res) => {
  await prisma.announcement.delete({ where: { id: parseInt(req.params.id) } });
  res.json({ success: true });
});

// EVENTS
router.post("/events", async (req, res) => {
  const { title, category, date, venue, description } = req.body;
  if (!title || !date || !venue)
    return res.status(400).json({ error: "Title, date and venue required" });
  const item = await prisma.event.create({
    data: {
      title,
      category: category || "special",
      date,
      venue,
      description: description || "",
    },
  });
  res.json({ success: true, item });
});

router.delete("/events/:id", async (req, res) => {
  await prisma.event.delete({ where: { id: parseInt(req.params.id) } });
  res.json({ success: true });
});

// SERMONS
router.post("/sermons", async (req, res) => {
  const { title, speaker, date, category, mediaUrl } = req.body;
  if (!title || !speaker || !date)
    return res.status(400).json({ error: "Title, speaker and date required" });
  const item = await prisma.sermon.create({
    data: {
      title,
      speaker,
      date,
      category: category || "Faith",
      mediaUrl: mediaUrl || "",
    },
  });
  res.json({ success: true, item });
});

router.delete("/sermons/:id", async (req, res) => {
  await prisma.sermon.delete({ where: { id: parseInt(req.params.id) } });
  res.json({ success: true });
});

// RESOURCES — file upload
router.post("/resources/upload", handleUpload, asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });
  const { title, category, description } = req.body;
  if (!title) return res.status(400).json({ error: "Title is required" });

  const item = await prisma.resource.create({
    data: {
      title,
      category: (category || "OTHER").toUpperCase(),
      description: description || "",
      filePath: `/uploads/${req.file.filename}`,
      fileSize: `${(req.file.size / 1024).toFixed(0)} KB`,
      fileType: req.file.originalname.split(".").pop().toUpperCase(),
    },
  });
  res.json({ success: true, item });
}));

router.delete("/resources/:id", async (req, res) => {
  const item = await prisma.resource.findUnique({
    where: { id: parseInt(req.params.id) },
  });
  if (!item) return res.status(404).json({ error: "Not found" });
  if (item.filePath) {
    const abs = path.join(__dirname, "../public", item.filePath);
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  }
  await prisma.resource.delete({ where: { id: item.id } });
  res.json({ success: true });
});

// DAILY READINGS — content consumed by the Daily Reading app
router.post("/daily-readings", asyncHandler(async (req, res) => {
  const { readingDate, title, passage, verse, body, prayer, published } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(readingDate || "")) || !title || !passage || !body) {
    return res.status(400).json({ error: "Date (YYYY-MM-DD), title, passage, and body are required" });
  }
  const item = await prisma.dailyReading.upsert({
    where: { readingDate: String(readingDate) },
    update: {
      title: String(title).trim().slice(0, 200),
      passage: String(passage).trim().slice(0, 120),
      verse: String(verse || "").trim().slice(0, 500) || null,
      body: String(body).trim().slice(0, 6000),
      prayer: String(prayer || "").trim().slice(0, 2000) || null,
      published: published !== false && published !== "false",
    },
    create: {
      readingDate: String(readingDate),
      title: String(title).trim().slice(0, 200),
      passage: String(passage).trim().slice(0, 120),
      verse: String(verse || "").trim().slice(0, 500) || null,
      body: String(body).trim().slice(0, 6000),
      prayer: String(prayer || "").trim().slice(0, 2000) || null,
      published: published !== false && published !== "false",
    },
  });
  res.json({ success: true, item });
}));

router.delete("/daily-readings/:id", asyncHandler(async (req, res) => {
  await prisma.dailyReading.delete({ where: { id: parseInt(req.params.id, 10) } });
  res.json({ success: true });
}));

// GIVING — manual re-verification of a pending donation
router.post("/donations/:reference/verify", asyncHandler(async (req, res) => {
  const reference = String(req.params.reference).slice(0, 100);
  const donation = await prisma.donation.findUnique({ where: { reference } });
  if (!donation) return res.status(404).json({ error: "Donation not found" });
  if (donation.status === "SUCCESS") return res.json({ success: true, donation });

  if (getConfig().payments.localTestMode) {
    return res.status(400).json({ error: "Manual verification is only available with live/sandbox gateway keys" });
  }

  const txId = donation.flwTransactionId || reference;
  const verified = await payments.verifyTransaction(txId);
  if (!verified) return res.status(502).json({ error: "Gateway verification unavailable" });

  const result = await payments.settleDonation({
    reference: String(verified.tx_ref || reference),
    transactionId: verified.id || txId,
    amount: verified.amount,
    currency: verified.currency,
    status: verified.status,
    email: verified.customer && verified.customer.email,
    eventId: `admin-verify:${verified.id || txId}:${Date.now()}`,
  });
  if (!result.ok) return res.status(400).json(result);
  res.json({ success: result.donation.status === "SUCCESS", donation: result.donation });
}));

// --- Daily Reading subscription management (separate from church donations) ---

// Edit one of the four official plans; prices are stored in integer minor units.
router.post("/app/plans/:id", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid plan id" });
  const existing = await prisma.subscriptionPlan.findUnique({ where: { id } });
  if (!existing) return res.status(404).json({ error: "Plan not found" });

  const body = req.body || {};
  const amountMinorUnits = Number(body.amountMinorUnits);
  const durationMonths = Number(body.durationMonths);
  if (!Number.isInteger(amountMinorUnits) || amountMinorUnits <= 0) {
    return res.status(400).json({ error: "amountMinorUnits must be a positive integer" });
  }
  if (!Number.isInteger(durationMonths) || durationMonths < 1 || durationMonths > 120) {
    return res.status(400).json({ error: "durationMonths must be between 1 and 120" });
  }
  const currency = String(body.currency || existing.currency).toUpperCase();
  const region = String(body.region || existing.region).toUpperCase();
  if (!["NGN", "USD"].includes(currency) || !["NIGERIA", "INTERNATIONAL"].includes(region)) {
    return res.status(400).json({ error: "Invalid currency or region" });
  }
  if ((currency === "NGN") !== (region === "NIGERIA")) {
    return res.status(400).json({ error: "NGN plans must be NIGERIA and USD plans INTERNATIONAL" });
  }

  const item = await prisma.subscriptionPlan.update({
    where: { id },
    data: {
      name: String(body.name || existing.name).trim().slice(0, 120),
      region,
      countryEligibility: region === "NIGERIA" ? "NG" : "INTERNATIONAL",
      billingInterval: durationMonths === 12 ? "YEAR" : "MONTH",
      durationMonths,
      amountMinorUnits,
      currency,
      active: body.active === undefined ? existing.active : (body.active === true || body.active === "true" || body.active === "on"),
    },
  });
  res.json({ success: true, item: subscriptions.publicPlan(item) });
}));

// Manually re-verify a pending subscription payment with Flutterwave.
router.post("/app/subscriptions/:id/verify", asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const sub = await prisma.subscription.findUnique({ where: { id }, include: { payments: true, user: true } });
  if (!sub) return res.status(404).json({ error: "Subscription not found" });
  const payment = sub.payments.find((p) => p.status === "PENDING") || sub.payments[0];
  if (!payment || payment.status === "SUCCESS") {
    return res.status(400).json({ error: "No pending payment for this subscription" });
  }
  if (getConfig().payments.localTestMode) {
    return res.status(400).json({ error: "Manual gateway verification is unavailable in local_test mode" });
  }
  const verified = await payments.verifyTransaction(payment.flwTransactionId || payment.reference);
  if (!verified) return res.status(502).json({ error: "Gateway verification unavailable" });
  const result = await subscriptions.settlePayment({
    reference: String(verified.tx_ref || payment.reference),
    gatewayTxRef: verified.tx_ref,
    transactionId: verified.id || payment.flwTransactionId,
    amount: verified.amount,
    currency: verified.currency,
    status: verified.status,
    email: verified.customer && verified.customer.email,
    eventId: `admin-verify:${verified.id || payment.reference}:${Date.now()}`,
  });
  if (!result.ok) return res.status(400).json(result);
  res.json({ success: result.payment.status === "SUCCESS", payment: subscriptions.safePayment(result.payment), subscription: subscriptions.safeSubscription(result.subscription) });
}));

// Revoke a subscription (e.g. confirmed refund or chargeback).
router.post("/app/subscriptions/:id/revoke", asyncHandler(async (req, res) => {
  const item = await subscriptions.revokeSubscription(req.params.id, req.body && req.body.reason);
  res.json({ success: true, subscription: item });
}));

router.post("/app/devices/:id/revoke", asyncHandler(async (req, res) => {
  const device = await prisma.mobileDevice.findUnique({ where: { id: Number(req.params.id) } });
  if (!device) return res.status(404).json({ error: "Device not found" });
  const updated = await prisma.mobileDevice.update({
    where: { id: device.id },
    data: { active: false, revokedAt: new Date() },
  });
  await prisma.authSession.updateMany({
    where: { userId: device.userId, installationId: device.installationId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  res.json({ success: true, device: subscriptions.safeDevice(updated) });
}));

// One-time password recovery code for account restoration (displayed once; not emailed).
router.post("/app/users/:id/recovery-code", asyncHandler(async (req, res) => {
  const user = await prisma.appUser.findUnique({ where: { id: Number(req.params.id) } });
  if (!user) return res.status(404).json({ error: "User not found" });
  res.json({ success: true, ...(await auth.issueRecoveryCode(user.id)) });
}));

router.post("/app/users/:id/status", asyncHandler(async (req, res) => {
  const status = String((req.body || {}).status || "").toUpperCase();
  if (!["ACTIVE", "SUSPENDED"].includes(status)) return res.status(400).json({ error: "Invalid status" });
  const user = await prisma.appUser.update({
    where: { id: Number(req.params.id) },
    data: { status },
  });
  if (status === "SUSPENDED") await auth.revokeAllSessions(user.id);
  res.json({ success: true, user: auth.safeUser(user) });
}));

// Verify a user's country for NGN/USD pricing eligibility.
router.post("/app/users/:id/country", asyncHandler(async (req, res) => {
  const countryCode = String((req.body || {}).countryCode || "").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) return res.status(400).json({ error: "Use a 2-letter ISO country code" });
  const user = await prisma.appUser.update({
    where: { id: Number(req.params.id) },
    data: { countryCode, countryVerified: (req.body || {}).verified !== false },
  });
  res.json({ success: true, user: auth.safeUser(user) });
}));

// Admin API errors return JSON instead of an HTML page.
router.use((err, req, res, next) => {
  console.error("[admin] Route error:", err.message);
  res.status(err.status || 500).json({ success: false, error: "Request failed. Please try again." });
});

module.exports = router;
