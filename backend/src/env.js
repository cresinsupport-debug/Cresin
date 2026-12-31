const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

// Load backend/.env and root .env, filling any missing or empty ("") values
// without overwriting non-empty variables already set by the host environment.
function loadEnvFiles() {
  const candidates = [
    path.resolve(__dirname, "..", ".env"),
    path.resolve(__dirname, "..", "..", ".env"),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const parsed = dotenv.parse(fs.readFileSync(filePath, "utf8"));
    for (const [key, value] of Object.entries(parsed)) {
      if ((process.env[key] === undefined || process.env[key] === "") && value !== "") {
        process.env[key] = value;
      }
    }
  }
}

loadEnvFiles();
