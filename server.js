require("dotenv").config();

const path    = require("path");
const express = require("express");
const session = require("express-session");
const flash   = require("connect-flash");

const { publicConfig } = require("./lib/config");
const { securityHeaders } = require("./lib/http");

const webhookRoutes = require("./routes/webhook");
const apiRoutes     = require("./routes/api");
const appRoutes     = require("./routes/app");
const appPages      = require("./routes/app-pages");
const subscribe     = require("./routes/subscribe");
const publicRoutes  = require("./routes/public");
const adminRoutes   = require("./routes/admin");

const app  = express();
const PORT = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";

// Local development only. Never used when NODE_ENV=production.
const DEV_ONLY_SESSION_SECRET = "development-only-session-secret-do-not-use-in-production";

function resolveSessionSecret() {
  const configured = process.env.SESSION_SECRET;
  if (isProduction) {
    const forbidden = ["fallback_secret_change_me", DEV_ONLY_SESSION_SECRET];
    if (!configured || configured.trim().length < 32 || forbidden.includes(configured)) {
      throw new Error(
        "SESSION_SECRET is required in production: set a random string of at least 32 characters " +
        "(do not use fallback_secret_change_me or a development-only value)."
      );
    }
    return configured;
  }
  return configured || DEV_ONLY_SESSION_SECRET;
}

const SESSION_SECRET = resolveSessionSecret();

if (isProduction) {
  app.set("trust proxy", 1);
}

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Security headers + raw-body webhooks must run before JSON parsing.
app.use(securityHeaders);
app.use(webhookRoutes);

// Body parsing
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(express.json({ limit: "1mb" }));

// Static files
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h" }));

// Sessions
app.use(session({
  secret:            SESSION_SECRET,
  resave:            false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure:   isProduction, // true behind HTTPS in prod
    maxAge:   8 * 60 * 60 * 1000,                    // 8-hour session
  },
}));

// Flash messages
app.use(flash());

// Shared view locals
app.use((req, res, next) => {
  res.locals.isAdmin = Boolean(req.session && req.session.isAdmin);
  res.locals.config  = publicConfig();
  res.locals.currentPath = req.path;
  res.locals.year = new Date().getFullYear();
  next();
});

// Routes
app.use("/api/v1/app", appRoutes);
app.use("/api/v1", apiRoutes);
app.use("/",      appPages);
app.use("/",      subscribe);
app.use("/",      publicRoutes);
app.use("/admin", adminRoutes);

// 404 handler
app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ ok: false, error: "Endpoint not found" });
  }
  res.status(404).render("pages/404");
});

// Error handler
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error("[server] Error:", err);
  const message = status < 500 ? err.message : "Something went wrong. Please try again.";

  if (req.path.startsWith("/api/") || req.path.includes("/give/")) {
    return res.status(status).json({ ok: false, error: message });
  }
  res.status(status).render("pages/404", { error: message });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`✝  Server running on http://localhost:${PORT}`));
}

module.exports = app;
