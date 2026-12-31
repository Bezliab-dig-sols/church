// Identity handoff from the app to the website subscription page.
// The app (already authenticated) asks for a one-time link; the browser exchanges it
// once for an HttpOnly cookie. Passwords and app API tokens never appear in a URL.

const crypto = require("crypto");
const { getConfig } = require("./config");
const { prisma } = require("./data");
const auth = require("./auth");

const HANDOFF_TTL_SECONDS = 180;
const SESSION_TTL_SECONDS = 30 * 60;
const COOKIE = "dr_checkout";

async function createHandoff(user, { planCode = null, platform = null } = {}) {
  const token = auth.generateToken();
  await auth.dbCall(() =>
    prisma.webCheckoutSession.deleteMany({
      where: { userId: user.id, createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
    }),
  );
  await auth.dbCall(() =>
    prisma.webCheckoutSession.create({
      data: {
        userId: user.id,
        handoffTokenHash: auth.hashToken(token),
        planCode,
        platform,
        handoffExpiresAt: new Date(Date.now() + HANDOFF_TTL_SECONDS * 1000),
      },
    }),
  );
  return { token, expiresIn: HANDOFF_TTL_SECONDS };
}

// Single use: the conditional update succeeds for exactly one caller.
async function redeemHandoff(token) {
  if (!token || String(token).length > 200) return null;
  const handoffTokenHash = auth.hashToken(token);
  const sessionToken = auth.generateToken();
  const claimed = await auth.dbCall(() =>
    prisma.webCheckoutSession.updateMany({
      where: { handoffTokenHash, consumedAt: null, handoffExpiresAt: { gt: new Date() } },
      data: {
        consumedAt: new Date(),
        sessionTokenHash: auth.hashToken(sessionToken),
        sessionExpiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
      },
    }),
  );
  return claimed.count === 1 ? sessionToken : null;
}

async function createLoginSession(user, { planCode = null, platform = null } = {}) {
  const sessionToken = auth.generateToken();
  await auth.dbCall(() =>
    prisma.webCheckoutSession.create({
      data: {
        userId: user.id,
        planCode,
        platform,
        consumedAt: new Date(),
        sessionTokenHash: auth.hashToken(sessionToken),
        sessionExpiresAt: new Date(Date.now() + SESSION_TTL_SECONDS * 1000),
      },
    }),
  );
  return sessionToken;
}

function readCookie(req) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE) return rest.join("=");
  }
  return null;
}

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: "lax",
  secure: getConfig().isProduction,
  path: "/subscribe",
});

function setCookie(res, token) {
  res.cookie(COOKIE, token, { ...cookieOptions(), maxAge: SESSION_TTL_SECONDS * 1000 });
}

function clearCookie(res) {
  res.clearCookie(COOKIE, cookieOptions());
}

function csrfToken(sessionToken) {
  return crypto.createHash("sha256").update(`csrf:${sessionToken}`).digest("base64url");
}

async function currentSession(req) {
  const token = readCookie(req);
  if (!token) return null;
  const row = await auth.dbCall(() =>
    prisma.webCheckoutSession.findUnique({ where: { sessionTokenHash: auth.hashToken(token) } }),
  );
  if (!row || !row.sessionExpiresAt || new Date(row.sessionExpiresAt).getTime() <= Date.now()) return null;
  const user = await auth.dbCall(() => prisma.appUser.findUnique({ where: { id: row.userId } }));
  if (!user || user.status !== "ACTIVE") return null;
  return { row, user, csrf: csrfToken(token) };
}

async function endSession(req) {
  const token = readCookie(req);
  if (!token) return;
  await auth.dbCall(() =>
    prisma.webCheckoutSession.deleteMany({ where: { sessionTokenHash: auth.hashToken(token) } }),
  );
}

module.exports = {
  HANDOFF_TTL_SECONDS,
  createHandoff,
  redeemHandoff,
  createLoginSession,
  currentSession,
  endSession,
  setCookie,
  clearCookie,
};
