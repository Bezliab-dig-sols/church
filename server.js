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
const publicRoutes  = require("./routes/public");
const adminRoutes   = require("./routes/admin");

const app  = express();
const PORT = process.env.PORT || 3000;

if (process.env.NODE_ENV === "production") {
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
  secret:            process.env.SESSION_SECRET || "fallback_secret_change_me",
  resave:            false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure:   process.env.NODE_ENV === "production", // true behind HTTPS in prod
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
