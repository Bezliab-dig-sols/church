// Generates an Ed25519 key pair for signing Daily Reading offline entitlements.
// Copy ENTITLEMENT_PRIVATE_KEY into your server-only .env and ship ENTITLEMENT_PUBLIC_KEY
// (or GET /api/v1/app/entitlement/public-key) to the Flutter app. Never commit the private key.

const crypto = require("crypto");

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

console.log("ENTITLEMENT_KEY_ID=dr-key-1");
console.log(`ENTITLEMENT_PRIVATE_KEY="${privateKey.replace(/\n/g, "\\n")}"`);
console.log("# Public key (safe for Flutter):");
console.log(publicKey.trim());
