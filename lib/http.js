// Small HTTP helpers used across public routes, the app API, and admin routes.

const crypto = require("crypto");
const { getConfig } = require("./config");

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function corsMiddleware(req, res, next) {
  const { allowedOrigins } = getConfig().api;
  const origin = req.get("origin");

  if (origin) {
    const allowed =
      allowedOrigins.includes("*") ||
      allowedOrigins.some((o) => o.toLowerCase() === origin.toLowerCase());
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", allowedOrigins.includes("*") ? "*" : origin);
    }
  } else if (allowedOrigins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Requested-With");
  res.setHeader("Access-Control-Max-Age", "86400");

  if (req.method === "OPTIONS") return res.status(204).end();
  return next();
}

function securityHeaders(req, res, next) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
}

// Simple in-memory rate limiter for sensitive endpoints (no extra dependency).
function rateLimit({ windowMs = 60 * 1000, max = 20, keyPrefix = "rl" } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = `${keyPrefix}:${req.ip || req.socket.remoteAddress || "unknown"}`;
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= max) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - now) / 1000));
      return res.status(429).json({ ok: false, error: "Too many requests. Please try again shortly." });
    }
    entry.count += 1;
    return next();
  };
}

function safeEqual(a, b) {
  const hash = (v) => crypto.createHash("sha256").update(String(v ?? "")).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function isValidEmail(value) {
  return EMAIL_RE.test(String(value || "").trim());
}

function nairaFromKobo(kobo) {
  return (Number(kobo || 0) / 100).toLocaleString("en-NG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

module.exports = {
  asyncHandler,
  corsMiddleware,
  securityHeaders,
  rateLimit,
  escapeHtml,
  safeEqual,
  isValidEmail,
  nairaFromKobo,
};
