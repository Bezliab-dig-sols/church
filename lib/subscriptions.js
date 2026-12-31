// Daily Reading subscription system — deliberately separate from church donations in lib/payments.js.
// Reuses only low-level Flutterwave HTTP / verification / signature helpers.
// Authoritative pricing, eligibility and activation always happen server-side.

const crypto = require("crypto");
const { getConfig } = require("./config");
const { prisma, withTimeout } = require("./data");
const payments = require("./payments");
const auth = require("./auth");
const entitlements = require("./entitlements");

const DB_TIMEOUT_MS = 3000;
const REF_PREFIX = "DRSUB";
// Gateway states that mean "not decided yet". They must never be recorded as a failure.
const IN_PROGRESS = new Set(["pending", "new", "processing"]);
const OPEN_PAYMENT = ["PENDING", "FAILED"]; // a retry inside the same checkout can still succeed
const RECONCILE_THROTTLE_MS = 5000;
const RECONCILE_WINDOW_MS = 48 * 60 * 60 * 1000;

// Official confirmed initial prices (integer minor units: kobo for NGN, cents for USD).
const DEFAULT_PLANS = [
  { code: "ngn-monthly", name: "Nigerian Monthly", region: "NIGERIA", countryEligibility: "NG", billingInterval: "MONTH", durationMonths: 1, amountMinorUnits: 50000, currency: "NGN", sortOrder: 1 },
  { code: "ngn-yearly", name: "Nigerian Yearly", region: "NIGERIA", countryEligibility: "NG", billingInterval: "YEAR", durationMonths: 12, amountMinorUnits: 550000, currency: "NGN", sortOrder: 2 },
  { code: "usd-monthly", name: "International Monthly", region: "INTERNATIONAL", countryEligibility: "INTERNATIONAL", billingInterval: "MONTH", durationMonths: 1, amountMinorUnits: 1000, currency: "USD", sortOrder: 3 },
  { code: "usd-yearly", name: "International Yearly", region: "INTERNATIONAL", countryEligibility: "INTERNATIONAL", billingInterval: "YEAR", durationMonths: 12, amountMinorUnits: 11000, currency: "USD", sortOrder: 4 },
];

function clean(value, max = 200) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

async function dbCall(fn) {
  try {
    return await withTimeout(Promise.resolve().then(fn), DB_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof auth.AppError || (err && err.code && /^P20/.test(String(err.code)))) throw err;
    console.error("[subscriptions] Database unavailable:", (err.message || String(err)).split("\n")[0]);
    throw new auth.AppError("Service temporarily unavailable. Please try again shortly.", 503, "SERVICE_UNAVAILABLE");
  }
}

// Creates any missing official plans without overwriting admin-configured prices/status.
async function ensureDefaultPlans() {
  for (const p of DEFAULT_PLANS) {
    const existing = await dbCall(() => prisma.subscriptionPlan.findUnique({ where: { code: p.code } }));
    if (!existing) {
      try {
        await dbCall(() => prisma.subscriptionPlan.create({ data: p }));
      } catch (err) {
        if (err.code !== "P2002") throw err;
      }
    }
  }
}

function publicPlan(p) {
  if (!p) return null;
  return {
    id: p.id,
    code: p.code,
    name: p.name,
    region: p.region,
    countryEligibility: p.countryEligibility,
    billingInterval: p.billingInterval,
    durationMonths: p.durationMonths,
    amountMinorUnits: p.amountMinorUnits,
    amountMajorUnits: p.amountMinorUnits / 100,
    currency: p.currency,
    active: Boolean(p.active),
    sortOrder: p.sortOrder,
  };
}

function safePayment(p) {
  if (!p) return null;
  return {
    id: p.id,
    reference: p.reference,
    amountMinorUnits: p.amountMinorUnits,
    currency: p.currency,
    status: p.status,
    verificationStatus: p.verificationStatus,
    failureReason: p.failureReason || null,
    paidAt: p.paidAt,
    createdAt: p.createdAt,
    planCode: p.plan && p.plan.code ? p.plan.code : null,
  };
}

function safeSubscription(s) {
  if (!s) return null;
  return {
    id: s.id,
    status: s.status,
    planCode: s.plan ? s.plan.code : null,
    planName: s.plan ? s.plan.name : null,
    billingInterval: s.plan ? s.plan.billingInterval : null,
    durationMonths: s.plan ? s.plan.durationMonths : null,
    provider: s.provider,
    reference: s.providerPaymentReference,
    providerTransactionId: s.providerTransactionId,
    amountMinorUnits: s.amountMinorUnits,
    currency: s.currency,
    startsAt: s.startsAt,
    expiresAt: s.expiresAt,
    cancelledAt: s.cancelledAt,
    revokedAt: s.revokedAt,
    reason: s.reason,
    createdAt: s.createdAt,
  };
}

function safeDevice(d) {
  if (!d) return null;
  return {
    id: d.id,
    installationId: d.installationId,
    label: d.label,
    platform: d.platform,
    active: Boolean(d.active),
    lastSeenAt: d.lastSeenAt,
    revokedAt: d.revokedAt,
    createdAt: d.createdAt,
  };
}

async function getPlans(cfg = getConfig()) {
  await ensureDefaultPlans();
  const rows = await dbCall(() =>
    prisma.subscriptionPlan.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }),
  );
  return rows.map(publicPlan);
}

async function resolveEligiblePlan(planCode, req, user, cfg = getConfig()) {
  const country = auth.resolveCountry(req, user, cfg);
  const expectedCurrency = auth.currencyForRegion(country.region);
  const code = clean(planCode, 60).toLowerCase();
  if (!code) throw new auth.AppError("planCode is required.", 400, "INVALID_PLAN");

  const plan = await dbCall(() => prisma.subscriptionPlan.findUnique({ where: { code } }));
  if (!plan || !plan.active) {
    throw new auth.AppError("This subscription plan is not available.", 400, "PLAN_UNAVAILABLE");
  }
  if (plan.region !== country.region || plan.currency !== expectedCurrency) {
    throw new auth.AppError(
      `This plan is not available for your pricing region (${country.region}).`,
      403,
      "PLAN_NOT_ELIGIBLE",
    );
  }
  return { plan, country };
}

async function initializeCheckout(body, req, user, cfg = getConfig()) {
  if (!cfg.payments.configured) {
    throw new auth.AppError("Subscriptions are not configured yet. Please contact the church office.", 503, "PAYMENT_NOT_CONFIGURED");
  }

  const platform = clean(body.platform, 20).toLowerCase();
  if (platform === "ios" && !cfg.payments.localTestMode && !cfg.subscriptions.iosExternalCheckoutEnabled) {
    throw new auth.AppError(
      "iOS external checkout is disabled pending App Store payment compliance configuration.",
      403,
      "IOS_EXTERNAL_PAYMENT_DISABLED",
    );
  }

  const { plan, country } = await resolveEligiblePlan(body.planCode, req, user, cfg);
  const reference = payments.generateReference(REF_PREFIX);
  const origin = require("./config").baseUrlFromRequest(req);

  const created = await dbCall(() =>
    prisma.$transaction(async (tx) => {
      const sub = await tx.subscription.create({
        data: {
          userId: user.id,
          planId: plan.id,
          provider: cfg.payments.provider,
          providerPaymentReference: reference,
          amountMinorUnits: plan.amountMinorUnits,
          currency: plan.currency,
          status: "PENDING",
        },
      });
      const payment = await tx.subscriptionPayment.create({
        data: {
          userId: user.id,
          subscriptionId: sub.id,
          planId: plan.id,
          provider: cfg.payments.provider,
          reference,
          amountMinorUnits: plan.amountMinorUnits,
          currency: plan.currency,
          status: "PENDING",
          verificationStatus: "UNVERIFIED",
        },
      });
      return { sub, payment };
    }),
  );

  if (cfg.payments.localTestMode) {
    return {
      reference,
      authorizationUrl: `${origin}/api/v1/app/mock-checkout?reference=${encodeURIComponent(reference)}`,
      amountMinorUnits: plan.amountMinorUnits,
      currency: plan.currency,
      plan: publicPlan(plan),
      pricing: country,
      mode: "local_test",
    };
  }

  const flutterwavePayload = {
    tx_ref: reference,
    amount: plan.amountMinorUnits / 100,
    currency: plan.currency,
    redirect_url: `${origin}/app/payment-success?reference=${encodeURIComponent(reference)}`,
    customer: { email: user.email, name: user.name },
    customizations: {
      title: "Daily Reading",
      description: `${plan.name} — ${reference}`,
    },
    meta: {
      subscription: true,
      planCode: plan.code,
      userId: user.id,
      reference,
    },
  };

  try {
    const result = await payments.flutterwaveRequest("POST", "/v3/payments", flutterwavePayload);
    const link = result && result.data && result.data.link;
    if (!link) throw new Error("Flutterwave did not return a checkout link");
    return {
      reference,
      authorizationUrl: link,
      amountMinorUnits: plan.amountMinorUnits,
      currency: plan.currency,
      plan: publicPlan(plan),
      pricing: country,
      mode: cfg.payments.env === "live" ? "live" : "sandbox",
    };
  } catch (err) {
    const reason = clean(err.message || "Payment initialization failed", 300);
    await dbCall(() =>
      prisma.subscriptionPayment.update({
        where: { id: created.payment.id },
        data: { status: "FAILED", verificationStatus: "FAILED", failureReason: reason, checkedAt: new Date() },
      }),
    ).catch(() => {});
    await dbCall(() =>
      prisma.subscription.update({
        where: { id: created.sub.id },
        data: { reason },
      }),
    ).catch(() => {});
    throw err;
  }
}

async function loadPaymentByReference(reference, tx = prisma) {
  return tx.subscriptionPayment.findUnique({
    where: { reference: String(reference) },
    include: { plan: true, user: true, subscription: true },
  });
}

async function findPaymentForWebhook(data, cfg = getConfig()) {
  const reference = String(data.tx_ref || data.txRef || "");
  const original = data.transaction_id || data.tx_id || data.TransactionId;
  const txId = String(original || data.id || "");
  if (reference && reference.toUpperCase().startsWith(REF_PREFIX)) {
    const byRef = await dbCall(() => loadPaymentByReference(reference));
    if (byRef) return byRef;
  }
  if (txId) {
    return dbCall(() =>
      prisma.subscriptionPayment.findUnique({
        where: { flwTransactionId: txId },
        include: { plan: true, user: true, subscription: true },
      }),
    );
  }
  return null;
}

// Applies a verified gateway result at most once per eventId.
async function settlePayment(verified, cfg = getConfig()) {
  const {
    reference,
    transactionId,
    amount,
    currency,
    status,
    email,
    gatewayTxRef,
    eventId,
    eventType = "charge.completed",
    failureReason,
  } = verified;

  if (!reference) return { ok: false, error: "Missing payment reference" };
  const payment = await dbCall(() => loadPaymentByReference(reference));
  if (!payment) return { ok: false, error: "Unknown payment reference" };

  const isSuccess = String(status).toLowerCase() === "successful";
  const amountMinor = amount === undefined || amount === null ? null : Math.round(Number(amount) * 100);
  const mismatch = [];
  if (gatewayTxRef && String(gatewayTxRef) !== payment.reference) mismatch.push("tx_ref");
  if (amountMinor !== null && amountMinor !== payment.amountMinorUnits) mismatch.push("amount");
  if (currency && String(currency).toUpperCase() !== payment.currency) mismatch.push("currency");
  if (email && !sameCustomerEmail(email, payment.user.email, cfg)) mismatch.push("email");

  if (IN_PROGRESS.has(String(status || "").toLowerCase())) {
    // No event marker: the final notification for this transaction must still be processed.
    return { ok: true, pending: true, duplicate: false, payment, subscription: payment.subscription };
  }

  try {
    const result = await dbCall(() =>
      prisma.$transaction(async (tx) => {
        if (eventId) {
          const exists = await tx.subscriptionWebhookEvent.findUnique({ where: { eventId: String(eventId) } });
          if (exists) return { duplicate: true, payment, subscription: payment.subscription };
          await tx.subscriptionWebhookEvent.create({
            data: { eventId: String(eventId), eventType, reference },
          });
        }

        // Serialise settlements per account (row lock). Webhook, return page and status
        // check can arrive together and must not each add a paid period.
        await tx.appUser.update({ where: { id: payment.userId }, data: { updatedAt: new Date() } });

        const now = new Date();
        const ok = isSuccess && mismatch.length === 0;
        const reason = failureReason || (mismatch.length ? `Gateway data mismatch (${mismatch.join(", ")})` : !isSuccess ? `Payment ${status || "failed"}` : null);
        const txId = transactionId ? String(transactionId) : null;

        // Atomic claim against the CURRENT row, not the copy read before the transaction.
        // SUCCESS / REFUNDED / CHARGEBACK payments are final and never re-settled.
        const claim = await tx.subscriptionPayment.updateMany({
          where: { id: payment.id, status: { in: OPEN_PAYMENT } },
          data: ok
            ? { status: "SUCCESS", verificationStatus: "VERIFIED", flwTransactionId: txId, paidAt: now, checkedAt: now, failureReason: null }
            : { status: "FAILED", verificationStatus: mismatch.length ? "MISMATCH" : "FAILED", flwTransactionId: txId, failureReason: reason ? reason.slice(0, 500) : null, checkedAt: now },
        });
        const current = await loadPaymentByReference(reference, tx);
        let subscription = current.subscription;
        // A revoked subscription is never re-activated by a replayed charge.
        const revoked = subscription && ["REFUNDED", "CHARGEBACK", "REVOKED"].includes(subscription.status);
        if (claim.count === 0 || revoked) return { duplicate: true, payment: current, subscription };

        if (ok) {
          // Renewals stack from the latest active/cancelled period so no paid time is lost or double-counted.
          const latestActive = await tx.subscription.findFirst({
            where: {
              userId: payment.userId,
              status: { in: ["ACTIVE", "CANCELLED"] },
              expiresAt: { gt: now },
            },
            orderBy: { expiresAt: "desc" },
          });
          const base = latestActive && latestActive.expiresAt > now ? latestActive.expiresAt : now;
          subscription = await tx.subscription.update({
            where: { id: payment.subscriptionId },
            data: {
              status: "ACTIVE",
              startsAt: base,
              expiresAt: entitlements.addMonths(base, payment.plan.durationMonths),
              providerTransactionId: txId,
              reason: null,
            },
          });
        } else if (subscription) {
          subscription = await tx.subscription.update({
            where: { id: subscription.id },
            data: { reason: reason ? reason.slice(0, 500) : null },
          });
        }
        return { duplicate: false, payment: current, subscription };
      }),
    );
    return { ok: true, ...result };
  } catch (err) {
    if (err && err.code === "P2002") {
      const existing = await dbCall(() => loadPaymentByReference(reference));
      return { ok: true, duplicate: true, payment: existing, subscription: existing && existing.subscription };
    }
    throw err;
  }
}

// Flutterwave test mode rewrites customer emails as "ravesb_<id>_<email>".
function sameCustomerEmail(gatewayEmail, accountEmail, cfg) {
  const got = String(gatewayEmail).trim().toLowerCase();
  const want = String(accountEmail).trim().toLowerCase();
  if (got === want) return true;
  return cfg.payments.env !== "live" && got.startsWith("ravesb_") && got.endsWith(`_${want}`);
}

// Asks Flutterwave directly about a still-pending payment, so a user who closed the
// browser (or a webhook that never arrived) is still activated on the next status check.
async function reconcilePayment(payment, cfg = getConfig()) {
  if (!payment || payment.status !== "PENDING" || cfg.payments.localTestMode) return payment;
  if (!cfg.payments.secretKey) return payment;
  if (payment.checkedAt && Date.now() - new Date(payment.checkedAt).getTime() < RECONCILE_THROTTLE_MS) return payment;
  try {
    await dbCall(() =>
      prisma.subscriptionPayment.update({ where: { id: payment.id }, data: { checkedAt: new Date() } }),
    );
    const verified = await payments.verifyTransactionByReference(payment.reference);
    if (!verified || String(verified.tx_ref) !== payment.reference) return payment;
    await settlePayment({
      reference: payment.reference,
      gatewayTxRef: verified.tx_ref,
      transactionId: verified.id,
      amount: verified.amount,
      currency: verified.currency,
      status: verified.status,
      email: verified.customer && verified.customer.email,
      eventId: `reconcile:${verified.id}:${verified.status}`,
      eventType: "charge.completed",
    }, cfg);
  } catch (err) {
    // "No transaction found" (checkout never completed) or a gateway outage: stay pending.
    console.warn("[subscriptions] Reconciliation skipped:", err.message);
  }
  return (await dbCall(() => loadPaymentByReference(payment.reference))) || payment;
}

async function reconcileRecent(user, cfg = getConfig()) {
  if (cfg.payments.localTestMode) return;
  try {
    const rows = await dbCall(() =>
      prisma.subscriptionPayment.findMany({
        where: { userId: user.id, status: "PENDING", createdAt: { gt: new Date(Date.now() - RECONCILE_WINDOW_MS) } },
        orderBy: { createdAt: "desc" },
        take: 3,
      }),
    );
    await Promise.all(rows.map((row) => reconcilePayment(row, cfg)));
  } catch (err) {
    console.warn("[subscriptions] Reconciliation skipped:", err.message);
  }
}

// Handles refunds / chargebacks / reversals for a verified subscription payment.
async function settleReversal({ payment, status, transactionId, reason, eventId, eventType }) {
  const nextStatus = status === "CHARGEBACK" || /chargeback|dispute/i.test(eventType || "") ? "CHARGEBACK" : "REFUNDED";
  try {
    const result = await dbCall(() =>
      prisma.$transaction(async (tx) => {
        if (eventId) {
          const exists = await tx.subscriptionWebhookEvent.findUnique({ where: { eventId: String(eventId) } });
          if (exists) return { duplicate: true, payment, subscription: payment.subscription };
          await tx.subscriptionWebhookEvent.create({
            data: { eventId: String(eventId), eventType, reference: payment.reference },
          });
        }
        const now = new Date();
        const updatedPayment = await tx.subscriptionPayment.update({
          where: { id: payment.id },
          data: {
            status: nextStatus,
            verificationStatus: "VERIFIED",
            failureReason: reason ? String(reason).slice(0, 500) : `${nextStatus} reported by Flutterwave`,
            checkedAt: now,
          },
        });
        let subscription = payment.subscription;
        if (subscription) {
          subscription = await tx.subscription.update({
            where: { id: subscription.id },
            data: {
              status: nextStatus,
              revokedAt: now,
              reason: reason ? String(reason).slice(0, 500) : `${nextStatus} reported by Flutterwave`,
            },
          });
        }
        return { duplicate: false, payment: updatedPayment, subscription };
      }),
    );
    return { ok: true, ...result };
  } catch (err) {
    if (err && err.code === "P2002") return { ok: true, duplicate: true, payment, subscription: payment.subscription };
    throw err;
  }
}

function isReversalEvent(type) {
  const t = String(type || "").toLowerCase();
  return /refund|chargeback|dispute|reversal/.test(t);
}

async function handleWebhook(rawBody, signatureHeader, cfg = getConfig()) {
  if (!payments.verifyWebhookSignature(rawBody, signatureHeader)) {
    return { status: 401, body: { ok: false, error: "Invalid webhook signature" } };
  }
  let payload;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch (_) {
    return { status: 400, body: { ok: false, error: "Invalid JSON payload" } };
  }
  const { type, data } = payments.extractWebhookEvent(payload);
  if (!type || !/^(charge|refund|chargeback|dispute)/i.test(type)) {
    return { status: 200, body: { ok: true, ignored: true } };
  }

  const payment = await findPaymentForWebhook(data, cfg);
  if (!payment) {
    return { status: 404, body: { ok: false, error: "Unknown payment reference" } };
  }

  const reference = payment.reference;
  const transactionId = String(data.id || data.transaction_id || payment.flwTransactionId || "");
  const eventId = `${type}:${transactionId || reference}`;

  try {
    if (isReversalEvent(type)) {
      const result = await settleReversal({
        payment,
        status: /chargeback|dispute/i.test(type) ? "CHARGEBACK" : "REFUNDED",
        transactionId,
        reason: data.reason || data.narration,
        eventId,
        eventType: type,
      });
      return { status: 200, body: { ok: true, duplicate: Boolean(result.duplicate), status: result.subscription && result.subscription.status } };
    }

    if (type !== "charge.completed" && type !== "charge.failed") {
      return { status: 200, body: { ok: true, ignored: true } };
    }

    let verified = data;
    if (type === "charge.completed" && !cfg.payments.localTestMode) {
      const apiData = await payments.verifyTransaction(transactionId || reference);
      if (!apiData) return { status: 502, body: { ok: false, error: "Verification unavailable" } };
      verified = { ...data, ...apiData };
    }

    const result = await settlePayment({
      reference: String(verified.tx_ref || verified.txRef || reference),
      gatewayTxRef: verified.tx_ref || verified.txRef,
      transactionId: verified.id || verified.transaction_id || transactionId,
      amount: verified.amount,
      currency: verified.currency,
      status: verified.status || (type === "charge.failed" ? "failed" : undefined),
      email: (verified.customer && verified.customer.email) || (data.customer && data.customer.email),
      eventId,
      eventType: type,
      failureReason: data.reason || data.narration,
    });
    if (!result.ok) return { status: 404, body: result };
    return { status: 200, body: { ok: true, duplicate: Boolean(result.duplicate), status: result.subscription && result.subscription.status } };
  } catch (err) {
    console.error("[subscriptions] Webhook processing error:", err.message);
    return { status: 502, body: { ok: false, error: "Verification temporarily unavailable" } };
  }
}

// Redirects are never proof of payment: the transaction is re-verified with Flutterwave.
async function handleCallback(query, cfg = getConfig()) {
  const reference = clean(query.reference || query.tx_ref, 100);
  const transactionId = clean(query.transaction_id, 100);
  if (!reference) return { ok: false, error: "Missing payment reference" };

  const payment = await dbCall(() => loadPaymentByReference(reference));
  if (!payment) return { ok: false, error: "Unknown payment reference" };

  try {
    if (cfg.payments.localTestMode) {
      // Local test settlement happens only via the signed mock webhook; a URL alone never activates.
      return {
        ok: payment.status === "SUCCESS",
        error: payment.status === "SUCCESS" ? null : "Payment has not been confirmed by the test webhook yet.",
        payment,
        subscription: payment.subscription,
      };
    }

    if (payment.status === "SUCCESS") return { ok: true, payment, subscription: payment.subscription };

    // Without a transaction id (cancelled, or the page was opened by hand) the URL proves
    // nothing either way: ask Flutterwave by our own reference.
    if (!transactionId) {
      const latest = await reconcilePayment(payment, cfg);
      return latest.status === "SUCCESS"
        ? { ok: true, payment: latest, subscription: latest.subscription }
        : { ok: false, error: latest.failureReason || "Payment has not been completed.", payment: latest };
    }

    const verified = await payments.verifyTransaction(transactionId);
    if (!verified) return { ok: false, error: "We could not confirm your payment with Flutterwave yet.", payment };
    if (String(verified.tx_ref) !== payment.reference) {
      return { ok: false, error: "This transaction does not belong to this payment.", payment };
    }

    const result = await settlePayment({
      reference: String(verified.tx_ref || reference),
      gatewayTxRef: verified.tx_ref,
      transactionId: verified.id || transactionId,
      amount: verified.amount,
      currency: verified.currency,
      status: verified.status,
      email: verified.customer && verified.customer.email,
      eventId: `callback:${verified.id || transactionId}`,
      eventType: "charge.completed",
    });
    if (!result.ok) return result;
    if (result.payment.status !== "SUCCESS") {
      return { ok: false, error: result.payment.failureReason || "Your payment was not successful.", payment: result.payment };
    }
    return { ok: true, payment: result.payment, subscription: result.subscription };
  } catch (err) {
    console.error("[subscriptions] Callback verification error:", err.message);
    return { ok: false, error: "We are still confirming your payment. Please check back shortly.", payment };
  }
}

async function getEntitlement(user, req, cfg = getConfig()) {
  const [subscriptions, pending] = await dbCall(() =>
    Promise.all([
      prisma.subscription.findMany({
        where: { userId: user.id },
        include: { plan: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      }),
      prisma.subscriptionPayment.findFirst({
        where: { userId: user.id, status: "PENDING" },
        include: { plan: true },
        orderBy: { createdAt: "desc" },
      }),
    ]),
  );

  const nowDate = new Date();
  const derived = entitlements.deriveEntitlement(subscriptions, pending, nowDate);
  const current = derived.current;
  const keyInfo = entitlements.getPublicKeyInfo(cfg);
  const payload = entitlements.buildOfflinePayload({
    user,
    subscription: derived.activePeriod || current,
    plan: current ? current.plan : null,
    entitlement: derived,
    nowDate,
    cfg,
  });
  const token = entitlements.signEntitlement(payload, cfg);

  return {
    status: derived.status,
    premiumAccess: derived.premiumAccess,
    currentPlan: current && current.plan ? publicPlan(current.plan) : null,
    currency: current ? current.currency : null,
    amountMinorUnits: current ? current.amountMinorUnits : null,
    startsAt: current ? current.startsAt : null,
    expiresAt: current ? current.expiresAt : null,
    features: [], // No premium feature list invented.
    onlineEntitlementStatus: derived.status,
    offlineEntitlement: token
      ? {
          token,
          algorithm: "Ed25519",
          kid: keyInfo.kid,
          publicKeyPem: keyInfo.publicKeyPem,
          verificationKeys: keyInfo.verificationKeys,
          issuedAt: payload.iat,
          expiresAt: payload.exp,
          subscriptionExpiresAt: payload.subscriptionExpiresAt,
          graceHours: payload.graceHours,
        }
      : null,
    offlineVerificationConfigured: keyInfo.configured,
    offlineGraceHours: cfg.subscriptions.offlineGraceHours,
    pricing: auth.resolveCountry(req, user, cfg),
    serverTime: nowDate.toISOString(),
  };
}

async function getSyncData(user, req, cfg = getConfig()) {
  const [entitlement, subscriptions, payments, devices] = await dbCall(() =>
    Promise.all([
      getEntitlement(user, req, cfg),
      prisma.subscription.findMany({ where: { userId: user.id }, include: { plan: true }, orderBy: { createdAt: "desc" }, take: 50 }),
      prisma.subscriptionPayment.findMany({ where: { userId: user.id }, include: { plan: true }, orderBy: { createdAt: "desc" }, take: 50 }),
      prisma.mobileDevice.findMany({ where: { userId: user.id }, orderBy: { createdAt: "desc" } }),
    ]),
  );
  return {
    entitlement,
    subscriptions: subscriptions.map(safeSubscription),
    payments: payments.map(safePayment),
    devices: devices.map(safeDevice),
    serverTime: new Date().toISOString(),
  };
}

async function cancelSubscription(user, reference) {
  const sub = await dbCall(() =>
    prisma.subscription.findFirst({
      where: { userId: user.id, providerPaymentReference: String(reference).slice(0, 100) },
      include: { plan: true },
    }),
  );
  if (!sub) throw new auth.AppError("Subscription not found.", 404, "NOT_FOUND");
  if (["REFUNDED", "CHARGEBACK", "REVOKED", "EXPIRED", "CANCELLED"].includes(sub.status)) {
    throw new auth.AppError("This subscription cannot be cancelled in its current state.", 400, "INVALID_STATE");
  }
  if (sub.status !== "ACTIVE" || !sub.expiresAt || new Date(sub.expiresAt).getTime() <= Date.now()) {
    throw new auth.AppError("There is no active subscription to cancel.", 400, "NO_ACTIVE_SUBSCRIPTION");
  }
  const updated = await dbCall(() =>
    prisma.subscription.update({
      where: { id: sub.id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        reason: "Cancelled by account owner; access continues until paid expiry.",
      },
      include: { plan: true },
    }),
  );
  return safeSubscription(updated);
}

async function revokeSubscription(subscriptionId, reason = "Revoked by administrator") {
  const updated = await dbCall(() =>
    prisma.subscription.update({
      where: { id: Number(subscriptionId) },
      data: { status: "REVOKED", revokedAt: new Date(), reason: clean(reason, 500) },
      include: { plan: true },
    }),
  );
  return safeSubscription(updated);
}

async function registerDevice(user, body, cfg = getConfig()) {
  const installationId = auth.validateInstallationId(body.installationId);
  const platform = ["android", "ios", "web"].includes(String(body.platform || "").toLowerCase())
    ? String(body.platform).toLowerCase()
    : null;
  const label = clean(body.label, 100) || null;

  const existing = await dbCall(() =>
    prisma.mobileDevice.findUnique({ where: { installationId } }),
  );
  if (existing && existing.userId !== user.id) {
    throw new auth.AppError("This installation is already associated with another account.", 409, "DEVICE_CONFLICT");
  }

  const activationToken = crypto.randomBytes(24).toString("base64url");
  const device = await dbCall(() =>
    prisma.mobileDevice.upsert({
      where: { userId_installationId: { userId: user.id, installationId } },
      update: {
        activationTokenHash: auth.hashToken(activationToken),
        platform,
        label,
        active: true,
        revokedAt: null,
        lastSeenAt: new Date(),
      },
      create: {
        userId: user.id,
        installationId,
        platform,
        label,
        activationTokenHash: auth.hashToken(activationToken),
        active: true,
        lastSeenAt: new Date(),
      },
    }),
  );
  return { device: safeDevice(device), activationToken };
}

async function verifyDeviceActivation(user, installationId, activationToken) {
  if (!installationId || !activationToken) return true; // sessions alone are authenticated
  const id = auth.validateInstallationId(installationId);
  const device = await dbCall(() =>
    prisma.mobileDevice.findUnique({ where: { userId_installationId: { userId: user.id, installationId: id } } }),
  );
  if (!device || !device.active || device.revokedAt) {
    throw new auth.AppError("Device activation has been revoked.", 403, "DEVICE_REVOKED");
  }
  if (device.activationTokenHash !== auth.hashToken(activationToken)) {
    throw new auth.AppError("Invalid device activation token.", 401, "INVALID_DEVICE_ACTIVATION");
  }
  prisma.mobileDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } }).catch(() => {});
  return true;
}

async function revokeDevice(user, deviceId) {
  const id = Number(deviceId);
  if (!Number.isInteger(id)) throw new auth.AppError("Invalid device id.", 400, "INVALID_DEVICE_ID");
  const device = await dbCall(() => prisma.mobileDevice.findFirst({ where: { id, userId: user.id } }));
  if (!device) throw new auth.AppError("Device not found.", 404, "NOT_FOUND");
  const updated = await dbCall(() =>
    prisma.mobileDevice.update({
      where: { id },
      data: { active: false, revokedAt: new Date() },
    }),
  );
  // Also revoke sessions bound to this installation.
  await dbCall(() =>
    prisma.authSession.updateMany({
      where: { userId: user.id, installationId: device.installationId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
  return safeDevice(updated);
}

async function getPaymentStatus(user, reference) {
  const payment = await dbCall(() => loadPaymentByReference(String(reference).slice(0, 100)));
  if (!payment || payment.userId !== user.id) {
    throw new auth.AppError("Payment not found.", 404, "NOT_FOUND");
  }
  return safePayment(await reconcilePayment(payment));
}

module.exports = {
  DEFAULT_PLANS,
  REF_PREFIX,
  dbCall,
  ensureDefaultPlans,
  getPlans,
  publicPlan,
  safePayment,
  safeSubscription,
  safeDevice,
  resolveEligiblePlan,
  initializeCheckout,
  findPaymentForWebhook,
  settlePayment,
  settleReversal,
  handleWebhook,
  handleCallback,
  loadPaymentByReference,
  reconcilePayment,
  reconcileRecent,
  getEntitlement,
  getSyncData,
  cancelSubscription,
  revokeSubscription,
  registerDevice,
  verifyDeviceActivation,
  revokeDevice,
  getPaymentStatus,
};
