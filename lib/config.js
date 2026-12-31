// Central, environment-driven configuration shared by routes, views, and the app API.
// Never expose secret values through publicConfig() or any API response.

const funds = [
  "Tithe",
  "General Offering",
  "Thanksgiving",
  "Missions & Outreach",
  "Building & Projects",
  "Benevolence",
  "Special Programme",
];

const serviceTimes = [
  { day: "Sunday", time: "8:00 AM", name: "Celebration of His Resurrection" },
  { day: "Tuesday", time: "5:00 PM", name: "Hour of Revelation" },
  { day: "Friday", time: "7:00 PM", name: "Bible Study" },
];

const site = {
  name: "His Mercy and Glory Bible Church",
  shortName: "His Mercy & Glory",
  tagline: "Rooted in the Word. Growing in grace. Reaching out in love.",
  established: 2006,
  address: "No 10 Aanuoluwapo Lane 2, Ogunremi, Gbopa, Oyo, Nigeria",
  phones: ["+234 703 943 2323", "+234 701 000 4135"],
  emails: ["kingdomofhismercyandglory@gmail.com", "admin@hismercyandglory.org"],
  serviceTimes,
  funds,
};

function env(name, fallback = "") {
  return (process.env[name] ?? fallback).trim();
}

function isTrue(name) {
  return /^(1|true|yes|on)$/i.test(env(name));
}

function positiveInt(name, fallback) {
  const n = Number(env(name));
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function getConfig() {
  const paymentEnv = env("FLUTTERWAVE_ENV", "sandbox").toLowerCase();
  const localTestMode = paymentEnv === "local_test" || isTrue("PAYMENT_TEST_MODE");
  const isProduction = env("NODE_ENV") === "production";
  const countryPolicy = env("APP_COUNTRY_POLICY", "verified_account").toLowerCase();
  const defaultCountry = env("APP_DEFAULT_COUNTRY", "NG").toUpperCase();

  return {
    site,
    isProduction,
    appBaseUrl: env("APP_BASE_URL").replace(/\/$/, ""),
    dailyReading: {
      // Default points to the on-site landing page so the link always works,
      // even before the external Daily Reading app URL is configured.
      appUrl: env("DAILY_READING_APP_URL", "/daily-reading"),
      deepLink: env("DAILY_READING_DEEP_LINK"),
      playStoreUrl: env("DAILY_READING_PLAY_STORE_URL"),
      appStoreUrl: env("DAILY_READING_APP_STORE_URL"),
      version: env("DAILY_READING_VERSION"),
      apkUrl: env("DAILY_READING_APK_URL"),
    },
    api: {
      allowedOrigins: env("API_ALLOWED_ORIGINS", "*")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    },
    payments: {
      provider: "flutterwave",
      env: paymentEnv,
      localTestMode,
      secretKey: env("FLUTTERWAVE_SECRET_KEY"),
      webhookSecret: env("FLUTTERWAVE_WEBHOOK_SECRET"),
      webhookPath: "/give/webhook",
      currency: "NGN",
      minAmountKobo: 10000, // ₦100
      maxAmountKobo: 100000000, // ₦1,000,000
      // Flutterwave v3 uses one host; test vs live is decided by the secret key.
      baseUrl: "https://api.flutterwave.com",
      configured: localTestMode || Boolean(env("FLUTTERWAVE_SECRET_KEY")),
      webhookConfigured: localTestMode || Boolean(env("FLUTTERWAVE_WEBHOOK_SECRET")),
    },
    subscriptions: {
      // Country policy: verified_account | trusted_header | default_ng | default_international
      countryPolicy,
      defaultCountry,
      trustedCountryHeader: env("TRUSTED_COUNTRY_HEADER", "CF-IPCountry"),
      // Header-based country detection is only honoured in production behind a trusted proxy/CDN.
      trustCountryHeader: isProduction && countryPolicy === "trusted_header",
      iosExternalCheckoutEnabled: isTrue("IOS_EXTERNAL_PAYMENT_ENABLED"),
      accessTtlSeconds: positiveInt("AUTH_ACCESS_TTL_SECONDS", 900),
      refreshTtlSeconds: positiveInt("AUTH_REFRESH_TTL_SECONDS", 2592000),
      recoveryCodeTtlSeconds: positiveInt("AUTH_RECOVERY_CODE_TTL_SECONDS", 3600),
      entitlementTokenTtlSeconds: positiveInt("ENTITLEMENT_TOKEN_TTL_SECONDS", 86400),
      offlineGraceHours: positiveInt("OFFLINE_GRACE_HOURS", 24),
      entitlementPrivateKey: env("ENTITLEMENT_PRIVATE_KEY").replace(/\\n/g, "\n"),
      entitlementKeyId: env("ENTITLEMENT_KEY_ID", "dr-key-1"),
      entitlementPublicKeys: env("ENTITLEMENT_PUBLIC_KEYS"),
    },
    appLinks: {
      androidPackage: env("ANDROID_PACKAGE_NAME"),
      androidFingerprints: env("ANDROID_SHA256_FINGERPRINTS")
        .split(",")
        .map((f) => f.trim().replace(/^SHA256:/i, ""))
        .filter(Boolean),
      iosBundleId: env("IOS_BUNDLE_ID"),
      iosTeamId: env("IOS_TEAM_ID"),
    },
  };
}

// Safe to send to browser views and the Daily Reading app.
function publicConfig() {
  const cfg = getConfig();
  return {
    site: cfg.site,
    dailyReading: cfg.dailyReading,
    payments: {
      provider: cfg.payments.provider,
      mode: cfg.payments.localTestMode
        ? "local_test"
        : cfg.payments.env === "live"
          ? "live"
          : "sandbox",
      configured: cfg.payments.configured,
      currency: cfg.payments.currency,
      minAmount: cfg.payments.minAmountKobo / 100,
      maxAmount: cfg.payments.maxAmountKobo / 100,
      webhookPath: cfg.payments.webhookPath,
    },
    dailyReadingApp: {
      version: cfg.dailyReading.version || null,
      playStoreUrl: cfg.dailyReading.playStoreUrl || null,
      appStoreUrl: cfg.dailyReading.appStoreUrl || null,
      deepLinkConfigured: Boolean(cfg.dailyReading.deepLink),
      iosExternalCheckoutEnabled: cfg.subscriptions.iosExternalCheckoutEnabled,
      offlineGraceHours: cfg.subscriptions.offlineGraceHours,
      entitlementSigningConfigured: Boolean(cfg.subscriptions.entitlementPrivateKey),
    },
  };
}

function baseUrlFromRequest(req) {
  const cfg = getConfig();
  if (cfg.appBaseUrl) return cfg.appBaseUrl;
  const host = req.get("host") || `localhost:${process.env.PORT || 3000}`;
  const proto = (req.get("x-forwarded-proto") || req.protocol || "http").split(",")[0].trim();
  return `${proto}://${host}`;
}

module.exports = { getConfig, publicConfig, baseUrlFromRequest, funds, serviceTimes, site };
