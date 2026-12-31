// Mounted BEFORE express.json() so the exact raw body is available for signature checks.
// Both church donations and Daily Reading subscriptions use the same Flutterwave webhook secret,
// but keep separate databases, idempotency tables and settlement logic.
const express = require("express");
const { asyncHandler } = require("../lib/http");
const payments = require("../lib/payments");
const subscriptions = require("../lib/subscriptions");

const router = express.Router();
const rawJson = express.raw({ type: "*/*", limit: "1mb" });

async function webhookHandler(req, res) {
  const signature = req.get("verif-hash") || req.get("x-flutterwave-signature");
  if (!payments.verifyWebhookSignature(req.body, signature)) {
    return res.status(401).json({ ok: false, error: "Invalid webhook signature" });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString("utf8"));
  } catch (_) {
    return res.status(400).json({ ok: false, error: "Invalid JSON payload" });
  }
  const { type, data } = payments.extractWebhookEvent(payload);
  const reference = String((data && (data.tx_ref || data.txRef)) || "");

  // The dedicated app webhook always uses subscription settlement.
  // Shared webhook endpoints dispatch subscription-only references to the subscription ledger.
  let isSubscription = req.path === "/api/v1/app/payments/webhook";
  // Refund / chargeback events often carry only the original transaction id.
  const isReversal = /refund|chargeback|dispute|reversal/i.test(type);
  if (!isSubscription && (isReversal || reference.toUpperCase().startsWith(subscriptions.REF_PREFIX))) {
    isSubscription = Boolean(await subscriptions.findPaymentForWebhook(data || {}));
  }

  const result = isSubscription
    ? await subscriptions.handleWebhook(req.body, signature)
    : await payments.handleWebhook(req.body, signature);
  return res.status(result.status).json(result.body);
}

router.post("/give/webhook", rawJson, asyncHandler(webhookHandler));
router.post("/api/v1/payments/webhook", rawJson, asyncHandler(webhookHandler));
router.post("/api/v1/app/payments/webhook", rawJson, asyncHandler(webhookHandler));

module.exports = router;
