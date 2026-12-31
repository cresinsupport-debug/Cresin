const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { db, id, mapUser, mapArtist } = require("./db");

function inferRequestOrigin(req) {
  if (!req) return "";
  const proto = String(req.headers?.["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
  const host = String(req.headers?.["x-forwarded-host"] || req.headers?.host || "").split(",")[0].trim();
  return host ? `${proto}://${host}` : "";
}

function getGoogleConfig(req = null) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
  const inferredOrigin = inferRequestOrigin(req);
  const vercelUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : "";
  const backendUrl = (
    process.env.BACKEND_URL ||
    inferredOrigin ||
    vercelUrl ||
    `http://localhost:${process.env.PORT || 4000}`
  ).replace(/\/$/, "");
  const callbackUrl = (process.env.GOOGLE_CALLBACK_URL || `${backendUrl}/api/auth/google/callback`).trim();
  return {
    clientId,
    clientSecret,
    callbackUrl,
    enabled: Boolean(clientId && clientSecret),
    idTokenEnabled: Boolean(clientId),
  };
}

function createGoogleAuthUrl(jwtSecret, req = null) {
  const cfg = getGoogleConfig(req);
  if (!cfg.enabled) {
    const err = new Error("Google login is not configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env");
    err.statusCode = 503;
    throw err;
  }
  const state = jwt.sign({ type: "google_oauth_state", nonce: crypto.randomUUID() }, jwtSecret, {
    expiresIn: "10m",
    algorithm: "HS256",
  });
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.callbackUrl,
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function exchangeGoogleCodeForProfile(code, req = null) {
  const cfg = getGoogleConfig(req);
  if (!cfg.enabled) {
    const err = new Error("Google login is not configured");
    err.statusCode = 503;
    throw err;
  }
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: cfg.callbackUrl,
      grant_type: "authorization_code",
    }),
  });
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenData.access_token) {
    const err = new Error(tokenData.error_description || "Failed to exchange Google authorization code");
    err.statusCode = 401;
    throw err;
  }

  const profileRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${tokenData.access_token}` },
  });
  const profile = await profileRes.json().catch(() => ({}));
  if (!profileRes.ok || !profile.sub || !profile.email || !profile.email_verified) {
    const err = new Error("Google account email could not be verified");
    err.statusCode = 401;
    throw err;
  }
  return {
    sub: String(profile.sub),
    email: String(profile.email).toLowerCase(),
    name: String(profile.name || profile.email.split("@")[0]),
    picture: String(profile.picture || ""),
  };
}

async function verifyGoogleIdToken(idToken) {
  const cfg = getGoogleConfig();
  if (!cfg.idTokenEnabled) {
    const err = new Error("Google login is not configured. Add GOOGLE_CLIENT_ID in backend/.env");
    err.statusCode = 503;
    throw err;
  }
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  const info = await res.json().catch(() => ({}));
  if (!res.ok || !info.sub || !info.email || String(info.email_verified) !== "true") {
    const err = new Error("Invalid Google ID token");
    err.statusCode = 401;
    throw err;
  }
  if (info.aud !== cfg.clientId) {
    const err = new Error("Google token audience mismatch");
    err.statusCode = 401;
    throw err;
  }
  return {
    sub: String(info.sub),
    email: String(info.email).toLowerCase(),
    name: String(info.name || info.email.split("@")[0]),
    picture: String(info.picture || ""),
  };
}

function resolveGoogleProfile(profile, jwtSecret) {
  const existingBySub = db.prepare("SELECT * FROM users WHERE google_sub = ?").get(profile.sub);
  const existingByEmail = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(profile.email);
  const existing = existingBySub || existingByEmail;

  if (existing) {
    if (existing.role === "ADMIN") {
      const err = new Error("Admin accounts must sign in with email and password.");
      err.statusCode = 403;
      throw err;
    }
    if (existing.google_sub && existing.google_sub !== profile.sub) {
      const err = new Error("This email is linked to a different Google account.");
      err.statusCode = 409;
      throw err;
    }
    db.prepare(
      `UPDATE users
       SET google_sub = COALESCE(google_sub, ?),
           avatar_url = CASE WHEN avatar_url = '' THEN ? ELSE avatar_url END,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(profile.sub, profile.picture || "", existing.id);

    const user = mapUser(db.prepare("SELECT * FROM users WHERE id = ?").get(existing.id));
    const artist =
      user.role === "ARTIST"
        ? mapArtist(db.prepare("SELECT * FROM artist_profiles WHERE user_id = ?").get(user.id), true, {
            includePayout: true,
            includeOnboarding: true,
          })
        : null;
    return { needsRoleSelection: false, user, artist };
  }

  const pendingToken = jwt.sign(
    {
      type: "google_role_selection",
      sub: profile.sub,
      email: profile.email,
      name: profile.name,
      picture: profile.picture || "",
    },
    jwtSecret,
    { expiresIn: "15m", algorithm: "HS256" }
  );

  return {
    needsRoleSelection: true,
    pendingToken,
    profile: { name: profile.name, email: profile.email, picture: profile.picture || "" },
  };
}

function storeOauthExchangeCode(payload) {
  const code = crypto.randomUUID();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  db.prepare("DELETE FROM oauth_codes WHERE expires_at < ? OR used = 1").run(Date.now());
  db.prepare("INSERT INTO oauth_codes (code, payload_json, expires_at, used) VALUES (?, ?, ?, 0)")
    .run(code, JSON.stringify(payload), expiresAt);
  return code;
}

function consumeOauthExchangeCode(code) {
  const row = db.prepare("SELECT * FROM oauth_codes WHERE code = ?").get(code);
  if (!row || row.used || row.expires_at < Date.now()) {
    return null;
  }
  const result = db.prepare("UPDATE oauth_codes SET used = 1 WHERE code = ? AND used = 0").run(code);
  if (!result.changes) return null;
  return JSON.parse(row.payload_json);
}

module.exports = {
  getGoogleConfig,
  createGoogleAuthUrl,
  exchangeGoogleCodeForProfile,
  verifyGoogleIdToken,
  resolveGoogleProfile,
  storeOauthExchangeCode,
  consumeOauthExchangeCode,
};
