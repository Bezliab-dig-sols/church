// Vercel serverless entry point: reuse the existing Express application unchanged.
// server.js only calls app.listen() when run directly (require.main === module),
// so importing it here does not start a local HTTP listener.
module.exports = require("../server");
