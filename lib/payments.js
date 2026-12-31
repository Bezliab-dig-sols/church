// Flutterwave v3 giving flow: initialize -> redirect -> verify (callback + webhook).
// Security rules enforced here:
//   * Every payment starts as a PENDING Donation row with a server-generated reference.
//   * Redirect query params are never trusted; every transaction is verified with Flutterwave.
//   * Webhooks require a constant-time signature check and are applied at most once.
//   * Amount, currency, tx_ref, and customer email are compared against the stored donation.

const crypto = require("crypto");
const { getConfig, funds } = require("./config");
const { prisma } = require("./data");
const { isValidEmail, escapeHtml } = require("./http");

const REQUEST_TIMEOUT_MS = 15000;
const LOCAL_WEBHOOK_SECRET = "local-test-webhook-secret";

class PaymentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = "PaymentError";
    this.status = status;
  }
}

function generateReference(prefix = "HMAGBC") {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${prefix}-${stamp}-${random}`;
}

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function validateDonationInput(body = {}, cfg = getConfig()) {
  const donorName = clean(body.donorName ?? body.name, 120);
  const donorEmail = clean(body.donorEmail ?? body.email, 160).toLowerCase();
  const donorPhone = clean(body.donorPhone ?? body.phone, 30);
  const fund = funds.includes(body.fund) ? body.fund : "General Offering";
  const note = clean(body.note, 500);
  const amountValue = Number(body.amount);

  if (!donorName) throw new PaymentError("Please enter your full name.");
  if (!isValidEmail(donorEmail)) throw new PaymentError("Please enter a valid email address.");
  if (!Number.isFinite(amountValue) || amountValue <= 0) {
    throw new PaymentError("Please enter a valid amount.");
  }

  const amountKobo = Math.round(amountValue * 100);
  if (amountKobo < cfg.payments.minAmountKobo) {
    throw new PaymentError(`Minimum giving amount is ₦${cfg.payments.minAmountKobo / 100}.`);
  }
  if (amountKobo > cfg.payments.maxAmountKobo) {
    throw new PaymentError(`Maximum giving amount is ₦${(cfg.payments.maxAmountKobo / 100).toLocaleString("en-NG")}.`);
  }

  return { donorName, donorEmail, donorPhone, fund, note, amountKobo };
}

async function flutterwaveRequest(method, path, body) {
  const cfg = getConfig();
  if (!cfg.payments.secretKey) {
    throw new PaymentError("Flutterwave is not configured yet. Please contact the church office.", 503);
  }

  const url = `${cfg.payments.baseUrl}${path}`;
  let lastError;

  // Retry transient network / 5xx failures; never retry a 4xx client error.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${cfg.payments.secretKey}`,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      let json = null;
      try {
        json = await response.json();
      } catch (_) {
        // Non-JSON response; treat as transient.
      }

      if (response.ok && json) return json;
      if (response.status < 500 && response.status !== 429) {
        throw new PaymentError(
          (json && json.message) || "Flutterwave rejected the payment request.",
          502,
        );
      }
      lastError = new Error(`Flutterwave HTTP ${response.status}: ${(json && json.message) || "transient error"}`);
    } catch (err) {
      if (err instanceof PaymentError) throw err;
      lastError = err;
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }

  console.error("[payments] Flutterwave request failed:", lastError && lastError.message);
  throw new PaymentError("The payment gateway is temporarily unreachable. Please try again.", 503);
}

async function initializePayment(body, origin) {
  const cfg = getConfig();
  const input = validateDonationInput(body, cfg);
  const reference = generateReference();

  let donation;
  try {
    donation = await prisma.donation.create({
      data: {
        reference,
        amountKobo: input.amountKobo,
        currency: cfg.payments.currency,
        fund: input.fund,
        donorName: input.donorName,
        donorEmail: input.donorEmail,
        donorPhone: input.donorPhone || null,
        note: input.note || null,
        status: "PENDING",
        provider: cfg.payments.provider,
        flwTxRef: cfg.payments.localTestMode ? null : reference,
      },
    });
  } catch (err) {
    console.error("[payments] Could not create donation record:", err.message);
    throw new PaymentError("Giving is temporarily unavailable. Please try again shortly.", 503);
  }

  if (cfg.payments.localTestMode) {
    return {
      reference: donation.reference,
      authorizationUrl: `${origin}/give/mock-checkout?reference=${encodeURIComponent(donation.reference)}`,
      amountKobo: donation.amountKobo,
      fund: donation.fund,
      mode: "local_test",
    };
  }

  const payload = {
    tx_ref: reference,
    amount: donation.amountKobo / 100,
    currency: cfg.payments.currency,
    redirect_url: `${origin}/give/callback`,
    customer: {
      email: donation.donorEmail,
      name: donation.donorName,
      ...(donation.donorPhone ? { phonenumber: donation.donorPhone } : {}),
    },
    customizations: {
      title: cfg.site.shortName,
      description: `${donation.fund} — ${reference}`,
    },
    meta: {
      fund: donation.fund,
      donationReference: reference,
    },
  };

  try {
    const result = await flutterwaveRequest("POST", "/v3/payments", payload);
    const link = result && result.data && result.data.link;
    if (!link) throw new Error("Flutterwave did not return a checkout link");
    return {
      reference,
      authorizationUrl: link,
      amountKobo: donation.amountKobo,
      fund: donation.fund,
      mode: cfg.payments.env === "live" ? "live" : "sandbox",
    };
  } catch (err) {
    const reason = err instanceof PaymentError ? err.message : "Payment initialization failed";
    await prisma.donation
      .update({ where: { id: donation.id }, data: { status: "FAILED", failureReason: reason.slice(0, 300) } })
      .catch(() => {});
    throw err;
  }
}

async function verifyTransaction(transactionId) {
  if (!transactionId) return null;
  const result = await flutterwaveRequest(
    "GET",
    `/v3/transactions/${encodeURIComponent(String(transactionId))}/verify`,
  );
  return result && result.data ? result.data : null;
}

async function verifyTransactionByReference(reference) {
  const result = await flutterwaveRequest(
    "GET",
    `/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(String(reference))}`,
  );
  return result && result.data ? result.data : null;
}

function safeEqual(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a ?? "")).digest();
  const hashB = crypto.createHash("sha256").update(String(b ?? "")).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const cfg = getConfig();
  const expected = cfg.payments.localTestMode
    ? LOCAL_WEBHOOK_SECRET
    : cfg.payments.webhookSecret;
  if (!expected) return false;
  if (!signatureHeader) return false;
  return safeEqual(signatureHeader, expected);
}

// Applies a verified transaction to the Donation record, at most once per eventId.
async function settleDonation(verified) {
  const {
    reference,
    transactionId,
    amount,
    currency,
    status,
    email,
    eventId,
    eventType = "charge.completed",
    failureReason,
  } = verified;

  if (!reference) return { ok: false, error: "Missing payment reference" };

  const donation = await prisma.donation.findUnique({ where: { reference } });
  if (!donation) return { ok: false, error: "Unknown payment reference" };

  const isSuccess = String(status).toLowerCase() === "successful";
  const amountKobo = amount === undefined || amount === null ? null : Math.round(Number(amount) * 100);
  const mismatch = [];
  if (amountKobo !== null && amountKobo !== donation.amountKobo) mismatch.push("amount");
  if (currency && String(currency).toUpperCase() !== donation.currency) mismatch.push("currency");
  if (email && String(email).trim().toLowerCase() !== donation.donorEmail.toLowerCase()) mismatch.push("email");

  const finalStatus = isSuccess && mismatch.length === 0 ? "SUCCESS" : "FAILED";
  const reason =
    failureReason ||
    (mismatch.length ? `Gateway data mismatch (${mismatch.join(", ")})` : !isSuccess ? `Payment ${status || "failed"}` : null);

  try {
    // Transaction guarantees the webhook dedupe marker and donation update commit together.
    const result = await prisma.$transaction(async (tx) => {
      if (eventId) {
        const marker = await tx.webhookEvent.findUnique({ where: { eventId: String(eventId) } });
        if (marker) return { duplicate: true, donation };
        await tx.webhookEvent.create({
          data: { eventId: String(eventId), eventType, reference },
        });
      }

      // Never downgrade an already successful donation.
      if (donation.status === "SUCCESS") return { duplicate: false, donation };

      return {
        duplicate: false,
        donation: await tx.donation.update({
          where: { id: donation.id },
          data: {
            status: finalStatus,
            flwTransactionId: transactionId ? String(transactionId) : donation.flwTransactionId,
            amountPaidKobo: finalStatus === "SUCCESS" ? (amountKobo ?? donation.amountKobo) : amountKobo,
            failureReason: reason,
            checkedAt: new Date(),
          },
        }),
      };
    });
    return { ok: true, ...result };
  } catch (err) {
    // P2002 means another request processed the same event concurrently.
    if (err && err.code === "P2002") {
      const existing = await prisma.donation.findUnique({ where: { reference } });
      return { ok: true, duplicate: true, donation: existing || donation };
    }
    console.error("[payments] Could not settle donation:", err.message);
    return { ok: false, error: "Could not record payment status" };
  }
}

function extractWebhookEvent(payload) {
  const event = payload && payload.event;
  if (event && typeof event === "object") {
    return { type: String(event.type || ""), data: event.data || {} };
  }
  return { type: String(event || ""), data: (payload && payload.data) || {} };
}

async function handleWebhook(rawBody, signatureHeader) {
  if (!verifyWebhookSignature(rawBody, signatureHeader)) {
    return { status: 401, body: { ok: false, error: "Invalid webhook signature" } };
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch (_) {
    return { status: 400, body: { ok: false, error: "Invalid JSON payload" } };
  }

  const { type, data } = extractWebhookEvent(payload);
  if (type !== "charge.completed" && type !== "transfer.completed") {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const reference = String(data.tx_ref || data.txRef || "");
  const transactionId = data.id || data.transaction_id || null;

  try {
    let verified = data;
    if (!getConfig().payments.localTestMode) {
      const apiData = await verifyTransaction(transactionId || reference);
      if (!apiData) {
        return { status: 502, body: { ok: false, error: "Verification unavailable" } };
      }
      verified = { ...data, ...apiData };
    }

    const result = await settleDonation({
      reference: String(verified.tx_ref || reference),
      transactionId: verified.id || transactionId,
      amount: verified.amount,
      currency: verified.currency,
      status: verified.status,
      email: (verified.customer && verified.customer.email) || data.customer?.email,
      eventId: transactionId ? `${type}:${transactionId}` : `${reference}:${verified.status}`,
      eventType: type,
    });

    if (!result.ok) return { status: 404, body: result };
    return { status: 200, body: { ok: true, duplicate: Boolean(result.duplicate), status: result.donation.status } };
  } catch (err) {
    console.error("[payments] Webhook processing error:", err.message);
    return { status: 502, body: { ok: false, error: "Verification temporarily unavailable" } };
  }
}

async function handleCallback(query = {}) {
  const reference = clean(query.tx_ref || query.reference, 100);
  const transactionId = clean(query.transaction_id, 100);
  if (!reference) return { ok: false, error: "Missing payment reference" };

  try {
    if (getConfig().payments.localTestMode) {
      const isSuccess = String(query.status || "successful").toLowerCase() === "successful";
      const result = await settleDonation({
        reference,
        transactionId: `local-${Date.now()}`,
        status: isSuccess ? "successful" : "failed",
        eventId: `callback:local:${reference}:${isSuccess}`,
        eventType: "charge.completed",
        failureReason: isSuccess ? null : "Payment was cancelled in test checkout",
      });
      return result.ok
        ? { ok: true, donation: result.donation }
        : { ok: false, error: result.error };
    }

    if (!transactionId) {
      const result = await settleDonation({
        reference,
        status: "failed",
        failureReason: "Payment was cancelled or incomplete",
        eventId: `callback:cancelled:${reference}:${Date.now()}`,
      });
      return result.ok
        ? { ok: false, error: "Payment was not completed", donation: result.donation }
        : { ok: false, error: "Payment could not be confirmed" };
    }

    const verified = await verifyTransaction(transactionId);
    if (!verified) {
      return { ok: false, error: "We could not confirm your payment with Flutterwave yet. Please check back shortly." };
    }

    const result = await settleDonation({
      reference: String(verified.tx_ref || reference),
      transactionId: verified.id || transactionId,
      amount: verified.amount,
      currency: verified.currency,
      status: verified.status,
      email: verified.customer && verified.customer.email,
      eventId: `callback:${verified.id || transactionId}`,
      eventType: "charge.completed",
    });

    if (!result.ok) return { ok: false, error: result.error };
    if (result.donation.status !== "SUCCESS") {
      return {
        ok: false,
        error: result.donation.failureReason || "Your payment was not successful.",
        donation: result.donation,
      };
    }
    return { ok: true, donation: result.donation };
  } catch (err) {
    console.error("[payments] Callback verification error:", err.message);
    return { ok: false, error: "We are still confirming your payment. Please refresh this page in a moment." };
  }
}

function safeDonation(donation) {
  if (!donation) return null;
  return {
    reference: donation.reference,
    amountKobo: donation.amountKobo,
    amountNaira: donation.amountKobo / 100,
    currency: donation.currency,
    fund: donation.fund,
    donorName: donation.donorName,
    donorEmail: donation.donorEmail,
    status: donation.status,
    createdAt: donation.createdAt,
    checkedAt: donation.checkedAt,
  };
}

function localWebhookSecret() {
  return getConfig().payments.localTestMode ? LOCAL_WEBHOOK_SECRET : null;
}

module.exports = {
  PaymentError,
  generateReference,
  validateDonationInput,
  initializePayment,
  verifyTransaction,
  verifyTransactionByReference,
  verifyWebhookSignature,
  settleDonation,
  handleWebhook,
  handleCallback,
  safeDonation,
  localWebhookSecret,
  flutterwaveRequest,
  safeEqual,
  extractWebhookEvent,
  escapeHtml,
};
