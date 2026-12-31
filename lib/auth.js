// Account authentication, opaque rotating tokens, and server-side pricing region resolution.
// No secret key or password hash is ever returned to clients.

const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const { getConfig } = require("./config");
const { prisma, withTimeout } = require("./data");
const { isValidEmail } = require("./http");

const DB_TIMEOUT_MS = 3000;
const ISO_COUNTRY_RE = /^[A-Z]{2}$/;

class AppError extends Error {
  constructor(message, status = 400, code = "BAD_REQUEST") {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.code = code;
  }
}

async function dbCall(fn) {
  try {
    return await withTimeout(Promise.resolve().then(fn), DB_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof AppError || (err && err.code && /^P20/.test(String(err.code)))) throw err;
    console.error("[app-auth] Database unavailable:", (err.message || String(err)).split("\n")[0]);
    throw new AppError("Service temporarily unavailable. Please try again shortly.", 503, "SERVICE_UNAVAILABLE");
  }
}

function generateToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function clean(value, max = 160) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function validatePassword(password) {
  const value = String(password ?? "");
  if (value.length < 8 || value.length > 128) {
    throw new AppError("Password must be between 8 and 128 characters.", 400, "INVALID_PASSWORD");
  }
  return value;
}

function validateInstallationId(value) {
  const id = clean(value, 128);
  if (!/^[A-Za-z0-9._:-]{8,128}$/.test(id)) {
    throw new AppError("Invalid installationId (8-128 characters: letters, digits, . _ : -).", 400, "INVALID_DEVICE_ID");
  }
  return id;
}

function normalizeCountry(code) {
  const c = String(code || "").trim().toUpperCase();
  if (!ISO_COUNTRY_RE.test(c) || ["XX", "T1", "A1", "A2", "O1"].includes(c)) return null;
  return c;
}

// Authoritative server-side country determination. A client-supplied country is never trusted
// for pricing; it can only be recorded as unverified metadata at registration.
function resolveCountry(req, user = null, cfg = getConfig()) {
  const sub = cfg.subscriptions;
  if (user && user.countryVerified && normalizeCountry(user.countryCode)) {
    return {
      countryCode: user.countryCode,
      region: user.countryCode === "NG" ? "NIGERIA" : "INTERNATIONAL",
      source: "verified_account",
    };
  }
  if (sub.trustCountryHeader) {
    const header = normalizeCountry(req.get(sub.trustedCountryHeader));
    if (header) {
      return { countryCode: header, region: header === "NG" ? "NIGERIA" : "INTERNATIONAL", source: "trusted_header" };
    }
  }
  const fallback = normalizeCountry(sub.defaultCountry) || "NG";
  return {
    countryCode: fallback,
    region: fallback === "NG" ? "NIGERIA" : "INTERNATIONAL",
    source: sub.countryPolicy === "trusted_header" ? "policy_fallback" : sub.countryPolicy,
  };
}

function currencyForRegion(region) {
  return region === "NIGERIA" ? "NGN" : "USD";
}

function safeUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    countryCode: user.countryCode || null,
    countryVerified: Boolean(user.countryVerified),
    pricingRegion: user.countryVerified ? (user.countryCode === "NG" ? "NIGERIA" : "INTERNATIONAL") : null,
    status: user.status,
    createdAt: user.createdAt,
  };
}

async function createSession({ userId, installationId = null, userAgent = null }, cfg = getConfig()) {
  const accessToken = generateToken();
  const refreshToken = generateToken();
  const now = Date.now();
  const accessExpiresAt = new Date(now + cfg.subscriptions.accessTtlSeconds * 1000);
  const refreshExpiresAt = new Date(now + cfg.subscriptions.refreshTtlSeconds * 1000);

  await dbCall(() =>
    prisma.authSession.create({
      data: {
        userId,
        accessTokenHash: hashToken(accessToken),
        refreshTokenHash: hashToken(refreshToken),
        installationId,
        userAgent: userAgent ? String(userAgent).slice(0, 250) : null,
        accessExpiresAt,
        refreshExpiresAt,
      },
    }),
  );

  return {
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    expiresIn: cfg.subscriptions.accessTtlSeconds,
    refreshExpiresIn: cfg.subscriptions.refreshTtlSeconds,
  };
}

async function registerUser(body, req, cfg = getConfig()) {
  const name = clean(body.name, 120);
  const email = clean(body.email, 160).toLowerCase();
  const password = validatePassword(body.password);

  if (!name) throw new AppError("Name is required.", 400, "INVALID_NAME");
  if (!isValidEmail(email)) throw new AppError("A valid email address is required.", 400, "INVALID_EMAIL");

  const country = resolveCountry(req, null, cfg);
  const passwordHash = await bcrypt.hash(password, 10);

  let user;
  try {
    user = await dbCall(() =>
      prisma.appUser.create({
        data: {
          name,
          email,
          passwordHash,
          // Server-detected country may be marked verified when behind a trusted proxy.
          countryCode: country.source === "trusted_header" ? country.countryCode : normalizeCountry(body.country) || country.countryCode,
          countryVerified: country.source === "trusted_header",
        },
      }),
    );
  } catch (err) {
    if (err.code === "P2002") throw new AppError("An account with this email already exists.", 409, "EMAIL_EXISTS");
    throw err;
  }

  const tokens = await createSession({ userId: user.id, userAgent: req.get("user-agent") }, cfg);
  return { user: safeUser(user), tokens, country: resolveCountry(req, user, cfg) };
}

async function verifyCredentials(body) {
  const email = clean(body.email, 160).toLowerCase();
  const password = String(body.password ?? "");
  if (!email || !password) throw new AppError("Email and password are required.", 400, "INVALID_CREDENTIALS");

  const user = await dbCall(() => prisma.appUser.findUnique({ where: { email } }));
  // Always run bcrypt comparison to avoid user enumeration timing differences.
  const hash = user ? user.passwordHash : "$2a$10$00000000000000000000000000000000000000000000000000000";
  const matches = await bcrypt.compare(password, hash).catch(() => false);
  if (!user || !matches) throw new AppError("Invalid email or password.", 401, "INVALID_CREDENTIALS");
  if (user.status !== "ACTIVE") throw new AppError("This account is suspended. Please contact the church office.", 403, "ACCOUNT_SUSPENDED");

  return user;
}

async function loginUser(body, req, cfg = getConfig()) {
  const user = await verifyCredentials(body);
  const tokens = await createSession({ userId: user.id, userAgent: req.get("user-agent") }, cfg);
  return { user: safeUser(user), tokens, country: resolveCountry(req, user, cfg) };
}

async function rotateSession(refreshToken, req, cfg = getConfig()) {
  if (!refreshToken) throw new AppError("refreshToken is required.", 400, "INVALID_REFRESH_TOKEN");
  const tokenHash = hashToken(refreshToken);
  const session = await dbCall(() => prisma.authSession.findUnique({ where: { refreshTokenHash: tokenHash } }));
  if (!session || session.revokedAt || new Date(session.refreshExpiresAt).getTime() <= Date.now()) {
    throw new AppError("Your session has expired. Please sign in again.", 401, "INVALID_REFRESH_TOKEN");
  }

  const user = await dbCall(() => prisma.appUser.findUnique({ where: { id: session.userId } }));
  if (!user || user.status !== "ACTIVE") {
    throw new AppError("Account unavailable.", 403, "ACCOUNT_SUSPENDED");
  }

  // Rotation: invalidate the presented refresh token before issuing a new pair.
  await dbCall(() =>
    prisma.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } }),
  );
  const tokens = await createSession(
    { userId: user.id, installationId: session.installationId, userAgent: req.get("user-agent") },
    cfg,
  );
  return { user: safeUser(user), tokens, country: resolveCountry(req, user, cfg) };
}

async function revokeSession(sessionId) {
  if (!sessionId) return;
  await dbCall(() =>
    prisma.authSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
}

async function revokeAllSessions(userId) {
  await dbCall(() => prisma.webCheckoutSession.deleteMany({ where: { userId } }));
  await dbCall(() =>
    prisma.authSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    }),
  );
}

function bearerToken(req) {
  const header = req.get("authorization") || "";
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

async function requireAppAuth(req, res, next) {
  try {
    const token = bearerToken(req);
    if (!token) throw new AppError("Authentication required.", 401, "UNAUTHENTICATED");
    const session = await dbCall(() =>
      prisma.authSession.findUnique({ where: { accessTokenHash: hashToken(token) } }),
    );
    if (!session || session.revokedAt || new Date(session.accessExpiresAt).getTime() <= Date.now()) {
      throw new AppError("Session expired. Refresh your token or sign in again.", 401, "TOKEN_EXPIRED");
    }
    const user = await dbCall(() => prisma.appUser.findUnique({ where: { id: session.userId } }));
    if (!user || user.status !== "ACTIVE") {
      throw new AppError("Account unavailable.", 403, "ACCOUNT_SUSPENDED");
    }
    req.appUser = user;
    req.appSession = session;
    // Best-effort last-used timestamp; never fail a valid request because of it.
    prisma.authSession
      .update({ where: { id: session.id }, data: { lastUsedAt: new Date() } })
      .catch(() => {});
    return next();
  } catch (err) {
    return next(err);
  }
}

async function changePassword(user, body) {
  const current = String(body.currentPassword ?? "");
  const next = validatePassword(body.newPassword);
  const matches = await bcrypt.compare(current, user.passwordHash).catch(() => false);
  if (!matches) throw new AppError("Current password is incorrect.", 400, "INVALID_PASSWORD");
  const passwordHash = await bcrypt.hash(next, 10);
  await dbCall(() => prisma.appUser.update({ where: { id: user.id }, data: { passwordHash } }));
  await revokeAllSessions(user.id);
  return { passwordChanged: true, sessionsRevoked: true };
}

// Admin-issued one-time recovery code; no email provider is assumed.
async function issueRecoveryCode(userId, cfg = getConfig()) {
  const code = crypto.randomBytes(6).toString("hex").toUpperCase(); // 12 hex chars
  const expiresAt = new Date(Date.now() + cfg.subscriptions.recoveryCodeTtlSeconds * 1000);
  await dbCall(() =>
    prisma.passwordResetToken.create({
      data: { userId, tokenHash: hashToken(code), expiresAt },
    }),
  );
  return { recoveryCode: code, expiresAt };
}

async function redeemRecoveryCode(body, cfg = getConfig()) {
  const code = clean(body.recoveryCode, 40).toUpperCase();
  const password = validatePassword(body.newPassword);
  if (!code) throw new AppError("Recovery code is required.", 400, "INVALID_RECOVERY_CODE");

  const record = await dbCall(() =>
    prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(code) } }),
  );
  if (!record || record.usedAt || new Date(record.expiresAt).getTime() <= Date.now()) {
    throw new AppError("This recovery code is invalid or has expired.", 400, "INVALID_RECOVERY_CODE");
  }
  const passwordHash = await bcrypt.hash(password, 10);
  await dbCall(async () => {
    await prisma.$transaction([
      prisma.passwordResetToken.update({ where: { id: record.id }, data: { usedAt: new Date() } }),
      prisma.appUser.update({ where: { id: record.userId }, data: { passwordHash } }),
      prisma.authSession.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      prisma.webCheckoutSession.deleteMany({ where: { userId: record.userId } }),
    ]);
  });
  return { passwordReset: true, sessionsRevoked: true };
}

module.exports = {
  AppError,
  dbCall,
  generateToken,
  hashToken,
  clean,
  validatePassword,
  validateInstallationId,
  resolveCountry,
  currencyForRegion,
  safeUser,
  createSession,
  registerUser,
  verifyCredentials,
  loginUser,
  rotateSession,
  revokeSession,
  revokeAllSessions,
  requireAppAuth,
  changePassword,
  issueRecoveryCode,
  redeemRecoveryCode,
  bearerToken,
};
