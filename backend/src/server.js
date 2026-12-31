require("./env");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const multer = require("multer");
const Razorpay = require("razorpay");
const { seed } = require("./seed");
const {
  db,
  id,
  mapUser,
  mapArtist,
  mapService,
  mapProduct,
  mapOrder,
  mapPayout,
} = require("./db");
const { ADDONS, SIZE_MULTIPLIERS, calculatePrice } = require("./pricing");
const { createAuthRateLimiter } = require("./rateLimit");
const {
  getGoogleConfig,
  createGoogleAuthUrl,
  exchangeGoogleCodeForProfile,
  verifyGoogleIdToken,
  resolveGoogleProfile,
  storeOauthExchangeCode,
  consumeOauthExchangeCode,
} = require("./googleAuth");
const {
  ORDER_STATUSES,
  normalizeOrderStatus,
  canTransition,
  markPaymentPaid,
  markPaymentFailed,
  reverseOrderLedgerProportionally,
  completeOrderAndReleasePayouts,
  computeAdminFinancialStats,
} = require("./lifecycle");

const app = express();
app.set("trust proxy", 1);

const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET || "dev-only-change-me";

function resolveClientUrl(req) {
  if (process.env.CLIENT_URL) return process.env.CLIENT_URL.replace(/\/$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (req) {
    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    if (host) return `${proto}://${host}`;
  }
  return "http://localhost:5173";
}

app.use(
  cors({
    origin: process.env.CLIENT_URL ? process.env.CLIENT_URL.replace(/\/$/, "") : true,
    credentials: true,
  })
);
app.use("/api/payments/razorpay/webhook", express.raw({ type: "application/json" }));
app.use(express.json({ limit: "2mb" }));

const uploadDir = process.env.VERCEL
  ? path.join(os.tmpdir(), "cresin-uploads")
  : path.join(__dirname, "..", "uploads");
fs.mkdirSync(uploadDir, { recursive: true });
app.use("/uploads", express.static(uploadDir));
app.use("/api/uploads", express.static(uploadDir));

const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (_req, file, cb) =>
      cb(null, `${Date.now()}-${crypto.randomUUID()}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith("image/")),
});

function razorpayClient() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

const sign = (user) =>
  jwt.sign({ sub: user.id, role: user.role, email: user.email }, JWT_SECRET, {
    expiresIn: "30d",
    algorithm: "HS256",
  });

const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone,
  role: u.role,
  authProvider: u.authProvider || "LOCAL",
  avatarUrl: u.avatarUrl || "",
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const slugify = (t) =>
  String(t || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || crypto.randomUUID();

const isValidEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim());
const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function artistByUserId(userId, options = {}) {
  return mapArtist(db.prepare("SELECT * FROM artist_profiles WHERE user_id = ?").get(userId), true, options);
}

function artistById(artistId, options = {}) {
  return mapArtist(db.prepare("SELECT * FROM artist_profiles WHERE id = ?").get(artistId), true, options);
}

function tryAuthUser(req) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(payload.sub);
    if (!row) return null;
    const user = mapUser(row);
    if (user.role === "ARTIST") {
      user.artist = artistByUserId(user.id, { includePayout: true, includeOnboarding: true });
    }
    return user;
  } catch {
    return null;
  }
}

function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return res.status(401).json({ error: "Login required" });
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    const row = db.prepare("SELECT * FROM users WHERE id = ?").get(payload.sub);
    if (!row) return res.status(401).json({ error: "User not found" });
    req.user = mapUser(row);
    if (req.user.role === "ARTIST") {
      req.user.artist = artistByUserId(req.user.id, { includePayout: true, includeOnboarding: true });
    }
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ error: "Not allowed for your role" });

function canAccessOrder(req, orderRow) {
  const user = tryAuthUser(req);
  if (user) {
    if (user.role === "ADMIN") return { allowed: true, user };
    if (orderRow.customer_id && orderRow.customer_id === user.id) return { allowed: true, user };
    if (user.role === "ARTIST" && user.artist?.id === orderRow.artist_id) return { allowed: true, user };
    return { allowed: false, status: 403, error: "Not allowed to access this order" };
  }
  const rawOrderToken = String(req.headers["x-order-token"] || req.query.orderToken || "").trim();
  if (rawOrderToken && orderRow.access_token_hash && safeTimingEqual(hashToken(rawOrderToken), orderRow.access_token_hash)) {
    return { allowed: true, user: null };
  }
  return { allowed: false, status: 401, error: "Authentication or valid order token required" };
}

const authLimiter = createAuthRateLimiter();

let vercelSeedPromise = null;
async function ensureVercelSeeded() {
  if (!process.env.VERCEL) return;
  const count = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
  if (count > 0) return;
  if (!vercelSeedPromise) {
    vercelSeedPromise = seed().finally(() => {
      vercelSeedPromise = null;
    });
  }
  await vercelSeedPromise;
}

app.use(
  wrap(async (_req, _res, next) => {
    await ensureVercelSeeded();
    next();
  })
);

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "resin-artist-platform" }));
app.get("/api/pricing-rules", (_req, res) =>
  res.json({
    sizes: SIZE_MULTIPLIERS,
    addons: ADDONS,
    platformFeePercent: Number(process.env.PLATFORM_FEE_PERCENT || 5.5),
    gatewayFeeIncludedInCommission: true,
    commissionAppliesToDelivery: false,
  })
);

// ---------- Auth ----------
app.get("/api/auth/providers", (req, res) => {
  const cfg = getGoogleConfig(req);
  res.json({
    googleEnabled: cfg.enabled,
    googleIdTokenEnabled: cfg.idTokenEnabled,
  });
});

app.post(
  "/api/auth/register",
  authLimiter,
  wrap(async (req, res) => {
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const phone = req.body.phone ? String(req.body.phone).trim() : null;
    const password = String(req.body.password || "");
    const role = String(req.body.role || "CUSTOMER").toUpperCase();
    const city = String(req.body.city || "").trim();
    const displayName = String(req.body.displayName || "").trim();

    if (name.length < 2 || !isValidEmail(email) || password.length < 8) {
      return res.status(400).json({ error: "Valid name, email and password (min 8 characters) are required" });
    }
    if (!["CUSTOMER", "ARTIST"].includes(role)) {
      return res.status(403).json({ error: "Registration is only allowed for Customer or Artist roles" });
    }
    if (db.prepare("SELECT id FROM users WHERE LOWER(email) = ?").get(email)) {
      return res.status(409).json({ error: "Email already registered" });
    }

    const userId = id();
    db.prepare(
      "INSERT INTO users (id, name, email, phone, password_hash, role, auth_provider) VALUES (?, ?, ?, ?, ?, ?, 'LOCAL')"
    ).run(userId, name, email, phone, await bcrypt.hash(password, 12), role);

    if (role === "ARTIST") {
      const studioName = displayName || name;
      db.prepare(
        `INSERT INTO artist_profiles (id, user_id, display_name, slug, city, approval_status, is_approved, is_visible)
         VALUES (?, ?, ?, ?, ?, 'PENDING', 0, 0)`
      ).run(
        id(),
        userId,
        studioName,
        `${slugify(studioName)}-${crypto.randomUUID().slice(0, 6)}`,
        city || "India"
      );
    }

    const user = mapUser(db.prepare("SELECT * FROM users WHERE id = ?").get(userId));
    const artist =
      role === "ARTIST" ? artistByUserId(userId, { includePayout: true, includeOnboarding: true }) : null;
    res.status(201).json({ token: sign(user), user: publicUser(user), artist });
  })
);

app.post(
  "/api/auth/login",
  authLimiter,
  wrap(async (req, res) => {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!isValidEmail(email) || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const row = db.prepare("SELECT * FROM users WHERE LOWER(email) = ?").get(email);
    const user = mapUser(row);
    if (!user || !user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(401).json({ error: "Wrong email or password" });
    }
    const artist =
      user.role === "ARTIST"
        ? artistByUserId(user.id, { includePayout: true, includeOnboarding: true })
        : null;
    res.json({ token: sign(user), user: publicUser(user), artist });
  })
);

app.get("/api/auth/google", authLimiter, (req, res) => {
  const clientUrl = resolveClientUrl(req);
  try {
    const url = createGoogleAuthUrl(JWT_SECRET, req);
    if (req.query.mode === "json") return res.json({ url });
    return res.redirect(url);
  } catch (err) {
    if (req.query.mode === "json" || (req.headers.accept || "").includes("application/json")) {
      return res.status(err.statusCode || 503).json({ error: err.message });
    }
    return res.redirect(`${clientUrl}/?auth_error=${encodeURIComponent(err.message)}`);
  }
});

app.get(
  "/api/auth/google/callback",
  authLimiter,
  wrap(async (req, res) => {
    const clientUrl = resolveClientUrl(req);
    if (req.query.error) {
      return res.redirect(`${clientUrl}/?auth_error=${encodeURIComponent("Google sign-in was cancelled or denied.")}`);
    }
    const state = String(req.query.state || "");
    const code = String(req.query.code || "");
    if (!state || !code) {
      return res.redirect(`${clientUrl}/?auth_error=${encodeURIComponent("Missing Google OAuth callback parameters.")}`);
    }
    try {
      const statePayload = jwt.verify(state, JWT_SECRET, { algorithms: ["HS256"] });
      if (statePayload.type !== "google_oauth_state") throw new Error("Invalid OAuth state");
      const profile = await exchangeGoogleCodeForProfile(code, req);
      const outcome = resolveGoogleProfile(profile, JWT_SECRET);
      const exchangeCode = storeOauthExchangeCode(
        outcome.needsRoleSelection
          ? { type: "ROLE_REQUIRED", pendingToken: outcome.pendingToken, profile: outcome.profile }
          : { type: "LOGIN", userId: outcome.user.id }
      );
      return res.redirect(`${clientUrl}/?google_code=${encodeURIComponent(exchangeCode)}`);
    } catch (err) {
      return res.redirect(`${clientUrl}/?auth_error=${encodeURIComponent(err.message || "Google sign-in failed")}`);
    }
  })
);

app.post("/api/auth/google/exchange", authLimiter, (req, res) => {
  const code = String(req.body.code || "").trim();
  if (!code) return res.status(400).json({ error: "Exchange code is required" });
  const payload = consumeOauthExchangeCode(code);
  if (!payload) return res.status(401).json({ error: "Invalid or expired Google sign-in code" });

  if (payload.type === "ROLE_REQUIRED") {
    return res.json({
      needsRoleSelection: true,
      pendingToken: payload.pendingToken,
      profile: payload.profile,
    });
  }

  const user = mapUser(db.prepare("SELECT * FROM users WHERE id = ?").get(payload.userId));
  if (!user || user.role === "ADMIN") {
    return res.status(403).json({ error: "Account not eligible for Google sign-in" });
  }
  const artist =
    user.role === "ARTIST"
      ? artistByUserId(user.id, { includePayout: true, includeOnboarding: true })
      : null;
  return res.json({ token: sign(user), user: publicUser(user), artist });
});

app.post(
  "/api/auth/google/id-token",
  authLimiter,
  wrap(async (req, res) => {
    const idToken = String(req.body.idToken || "").trim();
    if (!idToken) return res.status(400).json({ error: "Google ID token is required" });
    const profile = await verifyGoogleIdToken(idToken);
    const outcome = resolveGoogleProfile(profile, JWT_SECRET);
    if (outcome.needsRoleSelection) {
      return res.json(outcome);
    }
    return res.json({
      token: sign(outcome.user),
      user: publicUser(outcome.user),
      artist: outcome.artist,
    });
  })
);

app.post("/api/auth/google/complete-role", authLimiter, (req, res) => {
  const pendingToken = String(req.body.pendingToken || "").trim();
  const role = String(req.body.role || "").toUpperCase();
  const city = String(req.body.city || "").trim();
  const displayName = String(req.body.displayName || "").trim();
  const phone = req.body.phone ? String(req.body.phone).trim() : null;

  if (!pendingToken) return res.status(400).json({ error: "Pending Google session token is required" });
  if (!["CUSTOMER", "ARTIST"].includes(role)) {
    return res.status(403).json({ error: "Google sign-in can only create Customer or Artist accounts" });
  }

  let payload;
  try {
    payload = jwt.verify(pendingToken, JWT_SECRET, { algorithms: ["HS256"] });
  } catch {
    return res.status(401).json({ error: "Google role selection session expired. Please sign in again." });
  }
  if (payload.type !== "google_role_selection" || !payload.sub || !payload.email) {
    return res.status(400).json({ error: "Invalid role selection token" });
  }

  const email = String(payload.email).toLowerCase();
  const existing = db.prepare("SELECT * FROM users WHERE google_sub = ? OR LOWER(email) = ?").get(payload.sub, email);
  if (existing) {
    if (existing.role === "ADMIN") {
      return res.status(403).json({ error: "Admin accounts must sign in with email and password." });
    }
    const user = mapUser(existing);
    const artist =
      user.role === "ARTIST"
        ? artistByUserId(user.id, { includePayout: true, includeOnboarding: true })
        : null;
    return res.json({ token: sign(user), user: publicUser(user), artist });
  }

  const userId = id();
  db.prepare(
    `INSERT INTO users (id, name, email, phone, password_hash, role, auth_provider, google_sub, avatar_url)
     VALUES (?, ?, ?, ?, '', ?, 'GOOGLE', ?, ?)`
  ).run(userId, payload.name || email.split("@")[0], email, phone, role, payload.sub, payload.picture || "");

  if (role === "ARTIST") {
    const studioName = displayName || payload.name || "Resin Studio";
    db.prepare(
      `INSERT INTO artist_profiles
       (id, user_id, display_name, slug, city, image_url, approval_status, is_approved, is_visible)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, 0)`
    ).run(
      id(),
      userId,
      studioName,
      `${slugify(studioName)}-${crypto.randomUUID().slice(0, 6)}`,
      city || "India",
      payload.picture || ""
    );
  }

  const user = mapUser(db.prepare("SELECT * FROM users WHERE id = ?").get(userId));
  const artist =
    role === "ARTIST" ? artistByUserId(userId, { includePayout: true, includeOnboarding: true }) : null;
  return res.status(201).json({ token: sign(user), user: publicUser(user), artist });
});

app.get("/api/auth/me", auth, (req, res) =>
  res.json({ user: publicUser(req.user), artist: req.user.artist || null })
);

// ---------- Public marketplace ----------
app.get("/api/artists", (req, res) => {
  const { search = "", city = "", category = "" } = req.query;
  const rows = db
    .prepare(
      `SELECT * FROM artist_profiles
       WHERE approval_status = 'APPROVED' AND is_approved = 1 AND is_visible = 1
       ORDER BY is_featured DESC, created_at ASC`
    )
    .all();
  let artists = rows.map((r) => mapArtist(r, true));
  if (city) artists = artists.filter((a) => a.city.toLowerCase().includes(String(city).toLowerCase()));
  if (category) artists = artists.filter((a) => a.services.some((s) => s.category === category));
  if (search) {
    const q = String(search).toLowerCase();
    artists = artists.filter(
      (a) =>
        a.displayName.toLowerCase().includes(q) ||
        a.city.toLowerCase().includes(q) ||
        a.services.some((s) => s.name.toLowerCase().includes(q) || s.category.toLowerCase().includes(q))
    );
  }
  res.json({ artists });
});

app.get("/api/artists/:slug", (req, res) => {
  const row = db
    .prepare(
      `SELECT * FROM artist_profiles
       WHERE slug = ? AND approval_status = 'APPROVED' AND is_approved = 1 AND is_visible = 1`
    )
    .get(req.params.slug);
  if (!row) return res.status(404).json({ error: "Artist not found" });
  res.json({ artist: mapArtist(row, true) });
});

function serviceWithArtist(serviceId, artistOptions = {}) {
  const service = mapService(db.prepare("SELECT * FROM services WHERE id = ?").get(serviceId));
  if (!service) return null;
  service.artist = artistById(service.artistId, artistOptions);
  return service;
}

app.post("/api/quote", (req, res) => {
  const service = serviceWithArtist(req.body.serviceId);
  if (
    !service ||
    !service.isActive ||
    !service.artist ||
    service.artist.approvalStatus !== "APPROVED" ||
    !service.artist.isApproved ||
    !service.artist.isVisible
  ) {
    return res.status(404).json({ error: "Service not found" });
  }
  res.json({
    quote: calculatePrice({
      service,
      artist: service.artist,
      size: req.body.size,
      addons: req.body.addons,
      urgent: req.body.urgent,
    }),
  });
});

// ---------- Orders + real Razorpay checkout ----------
app.post("/api/orders", (req, res) => {
  const b = req.body;
  for (const field of ["serviceId", "customerName", "customerEmail", "customerPhone", "address", "city", "pincode"]) {
    if (!String(b[field] || "").trim()) return res.status(400).json({ error: `${field} is required` });
  }
  if (!isValidEmail(b.customerEmail)) {
    return res.status(400).json({ error: "Valid customerEmail is required" });
  }

  const service = serviceWithArtist(b.serviceId);
  if (
    !service ||
    !service.isActive ||
    !service.artist ||
    service.artist.approvalStatus !== "APPROVED" ||
    !service.artist.isApproved ||
    !service.artist.isVisible
  ) {
    return res.status(404).json({ error: "Service not available" });
  }

  const quote = calculatePrice({
    service,
    artist: service.artist,
    size: b.size || "MEDIUM",
    addons: Array.isArray(b.addons) ? b.addons : [],
    urgent: Boolean(b.urgent),
  });

  const authUser = tryAuthUser(req);
  const customerId = authUser ? authUser.id : null;
  const orderId = id();
  const orderToken = crypto.randomBytes(24).toString("hex");
  const accessTokenHash = hashToken(orderToken);

  db.prepare(
    `INSERT INTO orders
     (id, order_number, customer_id, artist_id, service_id, customer_name, customer_email,
      customer_phone, address, city, pincode, size, addons_json, custom_text, notes, urgent,
      product_amount_paise, delivery_paise, total_paise, advance_due_paise, remaining_paise,
      platform_fee_paise, artist_amount_paise, status, access_token_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_PAYMENT', ?)`
  ).run(
    orderId,
    `RA-${Date.now().toString(36).toUpperCase()}`,
    customerId,
    service.artistId,
    service.id,
    String(b.customerName).trim(),
    String(b.customerEmail).trim().toLowerCase(),
    String(b.customerPhone).trim(),
    String(b.address).trim(),
    String(b.city).trim(),
    String(b.pincode).trim(),
    quote.size,
    JSON.stringify(quote.addons),
    String(b.customText || ""),
    String(b.notes || ""),
    b.urgent ? 1 : 0,
    quote.productAmountPaise,
    quote.deliveryPaise,
    quote.totalPaise,
    quote.advanceDuePaise,
    quote.totalPaise,
    quote.platformFeePaise,
    quote.artistAmountPaise,
    accessTokenHash
  );

  const order = mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
  res.status(201).json({ order, quote, orderToken });
});

app.get("/api/orders/mine", auth, (req, res) => {
  let rows;
  if (req.user.role === "ADMIN") {
    rows = db.prepare("SELECT * FROM orders ORDER BY created_at DESC").all();
  } else if (req.user.role === "ARTIST") {
    rows = db
      .prepare("SELECT * FROM orders WHERE artist_id = ? ORDER BY created_at DESC")
      .all(req.user.artist?.id || "");
  } else {
    rows = db
      .prepare("SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC")
      .all(req.user.id);
  }
  res.json({ orders: rows.map((r) => mapOrder(r)) });
});

app.get("/api/orders/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Order not found" });
  const access = canAccessOrder(req, row);
  if (!access.allowed) return res.status(access.status).json({ error: access.error });
  res.json({ order: mapOrder(row) });
});

function amountForPurpose(order, purpose) {
  if (purpose === "FULL") return order.totalPaise - order.amountPaidPaise;
  if (purpose === "REMAINING") return order.remainingPaise;
  return Math.min(order.advanceDuePaise, order.remainingPaise);
}

app.post(
  "/api/payments/razorpay/create-order",
  wrap(async (req, res) => {
    const rzp = razorpayClient();
    if (!rzp) {
      return res.status(503).json({
        error: "Razorpay is not configured. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in backend/.env",
      });
    }

    const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.body.orderId);
    if (!row) return res.status(404).json({ error: "Order not found" });
    const access = canAccessOrder(req, row);
    if (!access.allowed) return res.status(access.status).json({ error: access.error });

    if (["CANCELLED", "REJECTED", "REFUNDED", "COMPLETED"].includes(row.status)) {
      return res.status(400).json({ error: `Cannot accept payment for a ${row.status} order` });
    }

    const order = mapOrder(row, true, { includeInternal: true });
    const purpose = ["ADVANCE", "FULL", "REMAINING"].includes(req.body.purpose)
      ? req.body.purpose
      : "ADVANCE";
    const amountPaise = amountForPurpose(order, purpose);
    if (amountPaise <= 0) return res.status(400).json({ error: "Nothing left to pay for this order" });

    const payload = {
      amount: amountPaise,
      currency: "INR",
      receipt: order.orderNumber,
      notes: { orderId: order.id, purpose },
    };

    // Optional Razorpay Route split: keep transfer on hold until order reaches COMPLETED.
    if (process.env.RAZORPAY_ROUTE_ENABLED === "true" && order.artist?._razorpayAccountId) {
      payload.transfers = [
        {
          account: order.artist._razorpayAccountId,
          amount: Math.round(order.artistAmountPaise * (amountPaise / order.totalPaise)),
          currency: "INR",
          notes: { orderId: order.id, purpose },
          on_hold: 1,
        },
      ];
    }

    const rzpOrder = await rzp.orders.create(payload);
    const paymentId = id();
    db.prepare(
      `INSERT INTO payments (id, order_id, purpose, amount_paise, razorpay_order_id, raw_json)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(paymentId, order.id, purpose, amountPaise, rzpOrder.id, JSON.stringify(rzpOrder));

    res.json({
      keyId: process.env.RAZORPAY_KEY_ID,
      razorpayOrderId: rzpOrder.id,
      amountPaise,
      currency: "INR",
      paymentId,
      orderNumber: order.orderNumber,
    });
  })
);

app.post("/api/payments/razorpay/verify", (req, res) => {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
  if (!process.env.RAZORPAY_KEY_SECRET) return res.status(503).json({ error: "Razorpay not configured" });
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return res.status(400).json({ error: "Missing Razorpay verification fields" });
  }
  const expected = crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest("hex");
  if (!safeTimingEqual(expected, razorpay_signature)) {
    return res.status(400).json({ error: "Payment signature mismatch" });
  }
  const order = markPaymentPaid(razorpay_order_id, razorpay_payment_id, req.body);
  if (!order) return res.status(404).json({ error: "Payment record not found" });
  res.json({ ok: true, order });
});

app.post("/api/payments/razorpay/fail", (req, res) => {
  const { razorpay_order_id, reason } = req.body;
  if (!razorpay_order_id) return res.status(400).json({ error: "razorpay_order_id is required" });
  const payment = db.prepare("SELECT * FROM payments WHERE razorpay_order_id = ?").get(razorpay_order_id);
  if (!payment) return res.status(404).json({ error: "Payment record not found" });
  const orderRow = db.prepare("SELECT * FROM orders WHERE id = ?").get(payment.order_id);
  const access = canAccessOrder(req, orderRow);
  if (!access.allowed) return res.status(access.status).json({ error: access.error });
  const order = markPaymentFailed(razorpay_order_id, reason || "Payment failed at checkout", req.body);
  res.json({ ok: true, order });
});

app.post("/api/payments/razorpay/webhook", (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: "Webhook secret not configured" });
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || ""));
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const signature = req.headers["x-razorpay-signature"];
  if (!safeTimingEqual(expected, signature)) {
    return res.status(400).json({ error: "Invalid webhook signature" });
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return res.status(400).json({ error: "Invalid JSON webhook payload" });
  }

  const eventType = String(event.event || "");
  const headerEventId = String(req.headers["x-razorpay-event-id"] || "").trim();
  const entityId =
    event?.payload?.payment?.entity?.id ||
    event?.payload?.refund?.entity?.id ||
    "";
  const bodyHash = crypto.createHash("sha256").update(rawBody).digest("hex").slice(0, 16);
  const eventKey = headerEventId || `${eventType}:${entityId}:${event.created_at || bodyHash}`;

  const rzpOrderId = event?.payload?.payment?.entity?.order_id || null;
  const rzpPaymentId =
    event?.payload?.payment?.entity?.id || event?.payload?.refund?.entity?.payment_id || null;
  const rzpRefundId = event?.payload?.refund?.entity?.id || null;

  const insertEvent = db
    .prepare(
      `INSERT OR IGNORE INTO webhook_events
       (id, event_key, event_type, razorpay_order_id, razorpay_payment_id, razorpay_refund_id, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id(), eventKey, eventType, rzpOrderId, rzpPaymentId, rzpRefundId, rawBody.toString("utf8"));

  if (!insertEvent.changes) {
    return res.json({ ok: true, duplicate: true });
  }

  if (eventType === "payment.captured") {
    const p = event.payload?.payment?.entity;
    if (p?.order_id) {
      markPaymentPaid(p.order_id, p.id, event, {
        transferId: event?.payload?.transfer?.entity?.id || null,
      });
    }
  } else if (eventType === "payment.failed") {
    const p = event.payload?.payment?.entity;
    if (p?.order_id) {
      markPaymentFailed(p.order_id, p.error_description || p.error_reason || "Payment failed", event);
    }
  } else if (eventType === "refund.created" || eventType === "refund.processed") {
    const r = event.payload?.refund?.entity;
    if (r?.payment_id) {
      const payment = db.prepare("SELECT * FROM payments WHERE razorpay_payment_id = ?").get(r.payment_id);
      if (payment) {
        const refundAmount = Number(r.amount || payment.amount_paise);
        const alreadyPaymentRefunded = payment.refunded_paise || 0;
        const newPaymentRefunded = Math.min(payment.amount_paise, alreadyPaymentRefunded + refundAmount);
        db.prepare(
          `UPDATE payments
           SET refunded_paise = ?,
               status = CASE WHEN ? >= amount_paise THEN 'REFUNDED' ELSE status END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(newPaymentRefunded, newPaymentRefunded, payment.id);

        reverseOrderLedgerProportionally({
          orderId: payment.order_id,
          refundPaise: refundAmount,
          referenceKey: `refund:${r.id}`,
          targetStatus: "REFUNDED",
          reason: `Razorpay refund ${r.id}`,
        });
      }
    }
  }

  res.json({ ok: true });
});

// ---------- Order Lifecycle & Refunds ----------
app.patch(
  "/api/orders/:id/status",
  auth,
  requireRole("ARTIST", "ADMIN"),
  wrap(async (req, res) => {
    const nextStatus = normalizeOrderStatus(String(req.body.status || "").trim().toUpperCase());
    if (!ORDER_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: "Invalid status" });
    }
    const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "Order not found" });
    if (req.user.role === "ARTIST" && row.artist_id !== req.user.artist?.id) {
      return res.status(403).json({ error: "Not your order" });
    }

    if (row.status === nextStatus) {
      return res.json({ order: mapOrder(row) });
    }

    if (nextStatus === "PAID") {
      return res.status(400).json({ error: "Orders can only become PAID via verified Razorpay payment" });
    }
    if (nextStatus === "REFUNDED" && req.user.role !== "ADMIN") {
      return res.status(403).json({ error: "Only admin can mark an order REFUNDED directly" });
    }
    if (!canTransition(row.status, nextStatus)) {
      return res.status(400).json({
        error: `Invalid order transition from ${row.status} to ${nextStatus}. Paid orders must be ACCEPTED before MAKING.`,
      });
    }

    if (nextStatus === "ACCEPTED") {
      db.prepare(
        "UPDATE orders SET status = 'ACCEPTED', accepted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      ).run(row.id);
      return res.json({ order: mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(row.id)) });
    }

    if (nextStatus === "REJECTED") {
      const reason = String(req.body.reason || "Order rejected by artist").trim();
      const order = reverseOrderLedgerProportionally({
        orderId: row.id,
        referenceKey: `reject:${row.id}`,
        targetStatus: "REJECTED",
        reason,
      });
      return res.json({ order });
    }

    if (nextStatus === "CANCELLED") {
      const reason = String(req.body.reason || "Order cancelled").trim();
      const order = reverseOrderLedgerProportionally({
        orderId: row.id,
        referenceKey: `cancel:${row.id}`,
        targetStatus: "CANCELLED",
        reason,
      });
      return res.json({ order });
    }

    if (nextStatus === "REFUNDED") {
      const reason = String(req.body.reason || "Order refunded by admin").trim();
      const order = reverseOrderLedgerProportionally({
        orderId: row.id,
        referenceKey: `admin_refund:${row.id}`,
        targetStatus: "REFUNDED",
        reason,
      });
      return res.json({ order });
    }

    if (nextStatus === "COMPLETED") {
      const order = await completeOrderAndReleasePayouts(row.id, razorpayClient());
      return res.json({ order });
    }

    db.prepare("UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(nextStatus, row.id);
    res.json({ order: mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(row.id)) });
  })
);

app.post(
  "/api/orders/:id/cancel",
  wrap(async (req, res) => {
    const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "Order not found" });
    const access = canAccessOrder(req, row);
    if (!access.allowed) return res.status(access.status).json({ error: access.error });

    if (!canTransition(row.status, "CANCELLED")) {
      return res.status(400).json({ error: `Order cannot be cancelled once ${row.status}` });
    }
    const reason = String(req.body.reason || "Cancelled by customer").trim();
    const order = reverseOrderLedgerProportionally({
      orderId: row.id,
      referenceKey: `cancel:${row.id}`,
      targetStatus: "CANCELLED",
      reason,
    });
    res.json({ order });
  })
);

app.post(
  "/api/orders/:id/confirm-completion",
  auth,
  wrap(async (req, res) => {
    const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "Order not found" });
    if (req.user.role !== "ADMIN" && row.customer_id !== req.user.id) {
      return res.status(403).json({ error: "Only the customer or admin can confirm delivery completion" });
    }
    if (row.status !== "DELIVERED") {
      return res.status(400).json({ error: "Order must be DELIVERED before completing" });
    }
    const order = await completeOrderAndReleasePayouts(row.id, razorpayClient());
    res.json({ order });
  })
);

// ---------- Artist dashboard & free onboarding ----------
const ARTIST_FIELDS = {
  displayName: "display_name",
  city: "city",
  bio: "bio",
  imageUrl: "image_url",
  instagram: "instagram",
  advancePercent: "advance_percent",
  deliveryChargePaise: "delivery_charge_paise",
  freeDeliveryAbovePaise: "free_delivery_above_paise",
  makingDaysMin: "making_days_min",
  makingDaysMax: "making_days_max",
  deliveryDaysMin: "delivery_days_min",
  deliveryDaysMax: "delivery_days_max",
};

function updateArtist(artistId, body, extraFields = {}, returnOptions = {}) {
  const fields = { ...ARTIST_FIELDS, ...extraFields };
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(fields)) {
    if (body[key] !== undefined) {
      sets.push(`${column} = ?`);
      values.push(typeof body[key] === "boolean" ? (body[key] ? 1 : 0) : body[key]);
    }
  }
  if (Array.isArray(body.portfolioImages)) {
    sets.push("portfolio_images_json = ?");
    values.push(JSON.stringify(body.portfolioImages));
  }
  if (!sets.length) return artistById(artistId, returnOptions);
  db.prepare(`UPDATE artist_profiles SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(
    ...values,
    artistId
  );
  return artistById(artistId, returnOptions);
}

app.patch("/api/artist/profile", auth, requireRole("ARTIST"), (req, res) => {
  const b = { ...req.body };
  if (b.advancePercent !== undefined) {
    const n = Number(b.advancePercent);
    if (!Number.isFinite(n) || n < 0 || n > 100) {
      return res.status(400).json({ error: "advancePercent must be between 0 and 100" });
    }
    b.advancePercent = Math.round(n);
  }
  if (b.deliveryChargeRupees !== undefined) {
    b.deliveryChargePaise = Math.max(0, Math.round(Number(b.deliveryChargeRupees) * 100));
  }
  if (b.freeDeliveryAboveRupees !== undefined) {
    b.freeDeliveryAbovePaise = Math.max(0, Math.round(Number(b.freeDeliveryAboveRupees) * 100));
  }
  if (b.makingDaysMin !== undefined && Number(b.makingDaysMin) < 1) {
    return res.status(400).json({ error: "makingDaysMin must be at least 1" });
  }
  if (b.makingDaysMin !== undefined && b.makingDaysMax !== undefined && Number(b.makingDaysMax) < Number(b.makingDaysMin)) {
    return res.status(400).json({ error: "makingDaysMax must be >= makingDaysMin" });
  }
  if (b.deliveryDaysMin !== undefined && Number(b.deliveryDaysMin) < 1) {
    return res.status(400).json({ error: "deliveryDaysMin must be at least 1" });
  }
  if (b.deliveryDaysMin !== undefined && b.deliveryDaysMax !== undefined && Number(b.deliveryDaysMax) < Number(b.deliveryDaysMin)) {
    return res.status(400).json({ error: "deliveryDaysMax must be >= deliveryDaysMin" });
  }

  const artist = updateArtist(req.user.artist.id, b, {}, { includePayout: true, includeOnboarding: true });
  res.json({ artist });
});

app.post("/api/artist/portfolio", auth, requireRole("ARTIST"), (req, res) => {
  const url = String(req.body.url || "").trim();
  const caption = String(req.body.caption || "").trim();
  if (!url) return res.status(400).json({ error: "Image URL is required" });
  const current = req.user.artist.portfolioImages || [];
  if (current.length >= 24) return res.status(400).json({ error: "Maximum 24 portfolio images allowed" });
  const next = [...current, { id: id(), url, caption }];
  db.prepare("UPDATE artist_profiles SET portfolio_images_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
    JSON.stringify(next),
    req.user.artist.id
  );
  res.status(201).json({
    artist: artistById(req.user.artist.id, { includePayout: true, includeOnboarding: true }),
  });
});

app.delete("/api/artist/portfolio/:imageId", auth, requireRole("ARTIST"), (req, res) => {
  const current = req.user.artist.portfolioImages || [];
  const next = current.filter((img) => img.id !== req.params.imageId);
  db.prepare("UPDATE artist_profiles SET portfolio_images_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(
    JSON.stringify(next),
    req.user.artist.id
  );
  res.json({
    artist: artistById(req.user.artist.id, { includePayout: true, includeOnboarding: true }),
  });
});

app.patch("/api/artist/payout-details", auth, requireRole("ARTIST"), (req, res) => {
  const accountHolderName = String(req.body.accountHolderName || "").trim();
  const accountNumber = String(req.body.accountNumber || "").trim();
  const ifsc = String(req.body.ifsc || "").trim().toUpperCase();
  const upiId = String(req.body.upiId || "").trim();
  const razorpayAccountId =
    req.body.razorpayAccountId !== undefined ? String(req.body.razorpayAccountId || "").trim() : undefined;

  if (!accountHolderName) {
    return res.status(400).json({ error: "Account holder name is required" });
  }
  const existingRow = db.prepare("SELECT * FROM artist_profiles WHERE id = ?").get(req.user.artist.id);
  const nextAccountNumber = accountNumber || existingRow.payout_account_number || "";
  const nextIfsc = ifsc || existingRow.payout_ifsc || "";
  const nextUpi = upiId || existingRow.payout_upi_id || "";
  const nextRzpAccount =
    razorpayAccountId !== undefined ? razorpayAccountId : existingRow.razorpay_account_id || "";

  const hasBank = Boolean(nextAccountNumber && nextIfsc);
  const hasUpi = Boolean(nextUpi);
  if (!hasBank && !hasUpi) {
    return res.status(400).json({ error: "Provide bank account number + IFSC, or a UPI ID" });
  }
  if (hasBank && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(nextIfsc)) {
    return res.status(400).json({ error: "Enter a valid 11-character IFSC code (e.g. HDFC0001234)" });
  }
  if (nextUpi && !nextUpi.includes("@")) {
    return res.status(400).json({ error: "Enter a valid UPI ID (e.g. name@bank)" });
  }

  db.prepare(
    `UPDATE artist_profiles
     SET payout_holder_name = ?,
         payout_account_number = ?,
         payout_ifsc = ?,
         payout_upi_id = ?,
         razorpay_account_id = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(accountHolderName, nextAccountNumber, nextIfsc, nextUpi, nextRzpAccount || null, req.user.artist.id);

  res.json({
    artist: artistById(req.user.artist.id, { includePayout: true, includeOnboarding: true }),
  });
});

app.post("/api/artist/accept-terms", auth, requireRole("ARTIST"), (req, res) => {
  if (!req.body.accepted) {
    return res.status(400).json({ error: "You must accept the 5.5% commission terms to continue" });
  }
  db.prepare(
    `UPDATE artist_profiles
     SET commission_terms_accepted = 1,
         commission_terms_accepted_at = COALESCE(commission_terms_accepted_at, CURRENT_TIMESTAMP),
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(req.user.artist.id);
  res.json({
    artist: artistById(req.user.artist.id, { includePayout: true, includeOnboarding: true }),
  });
});

app.post("/api/artist/submit-onboarding", auth, requireRole("ARTIST"), (req, res) => {
  const artist = artistById(req.user.artist.id, { includePayout: true, includeOnboarding: true });
  if (!artist.onboarding.isReadyForReview) {
    const missing = artist.onboarding.steps.filter((s) => !s.done).map((s) => s.label);
    return res.status(400).json({
      error: `Complete all onboarding steps first: ${missing.join(", ")}`,
    });
  }
  db.prepare(
    `UPDATE artist_profiles
     SET onboarding_submitted_at = COALESCE(onboarding_submitted_at, CURRENT_TIMESTAMP),
         approval_status = CASE WHEN approval_status = 'REJECTED' THEN 'PENDING' ELSE approval_status END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(artist.id);
  res.json({
    artist: artistById(artist.id, { includePayout: true, includeOnboarding: true }),
  });
});

app.post("/api/artist/services", auth, requireRole("ARTIST", "ADMIN"), (req, res) => {
  const artistId = req.user.role === "ADMIN" ? req.body.artistId : req.user.artist.id;
  const name = String(req.body.name || "").trim();
  const category = String(req.body.category || "").trim();
  const basePriceRupees = Number(req.body.basePriceRupees);
  if (!artistId || !name || !category || !Number.isFinite(basePriceRupees) || basePriceRupees <= 0) {
    return res.status(400).json({ error: "Service name, category, and positive basePriceRupees are required" });
  }
  const serviceId = id();
  db.prepare(
    `INSERT INTO services (id, artist_id, name, category, description, base_price_paise, image_url)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    serviceId,
    artistId,
    name,
    category,
    String(req.body.description || "").trim(),
    Math.round(basePriceRupees * 100),
    String(req.body.imageUrl || "").trim()
  );
  res.status(201).json({
    service: mapService(db.prepare("SELECT * FROM services WHERE id = ?").get(serviceId)),
    artist: artistById(artistId, { includePayout: true, includeOnboarding: true }),
  });
});

app.delete("/api/artist/services/:id", auth, requireRole("ARTIST", "ADMIN"), (req, res) => {
  const service = mapService(db.prepare("SELECT * FROM services WHERE id = ?").get(req.params.id));
  if (!service) return res.status(404).json({ error: "Service not found" });
  if (req.user.role === "ARTIST" && service.artistId !== req.user.artist.id) {
    return res.status(403).json({ error: "Not your service" });
  }
  db.prepare("UPDATE services SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(service.id);
  res.json({
    ok: true,
    artist: artistById(service.artistId, { includePayout: true, includeOnboarding: true }),
  });
});

app.post("/api/artist/products", auth, requireRole("ARTIST", "ADMIN"), (req, res) => {
  const artistId = req.user.role === "ADMIN" ? req.body.artistId : req.user.artist.id;
  const name = String(req.body.name || "").trim();
  const category = String(req.body.category || "").trim();
  const priceRupees = Number(req.body.priceRupees);
  if (!artistId || !name || !category || !Number.isFinite(priceRupees) || priceRupees <= 0) {
    return res.status(400).json({ error: "Product name, category, and positive priceRupees are required" });
  }
  const productId = id();
  db.prepare(
    `INSERT INTO products (id, artist_id, name, category, description, price_paise, image_url)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    productId,
    artistId,
    name,
    category,
    String(req.body.description || "").trim(),
    Math.round(priceRupees * 100),
    String(req.body.imageUrl || "").trim()
  );
  res.status(201).json({
    product: mapProduct(db.prepare("SELECT * FROM products WHERE id = ?").get(productId)),
    artist: artistById(artistId, { includePayout: true, includeOnboarding: true }),
  });
});

app.delete("/api/artist/products/:id", auth, requireRole("ARTIST", "ADMIN"), (req, res) => {
  const product = mapProduct(db.prepare("SELECT * FROM products WHERE id = ?").get(req.params.id));
  if (!product) return res.status(404).json({ error: "Product not found" });
  if (req.user.role === "ARTIST" && product.artistId !== req.user.artist.id) {
    return res.status(403).json({ error: "Not your product" });
  }
  db.prepare("UPDATE products SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(product.id);
  res.json({
    ok: true,
    artist: artistById(product.artistId, { includePayout: true, includeOnboarding: true }),
  });
});

app.post("/api/upload", auth, upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Image file required" });
  res.status(201).json({ url: `/uploads/${req.file.filename}` });
});

// ---------- Admin panel ----------
app.get("/api/admin/stats", auth, requireRole("ADMIN"), (_req, res) => {
  res.json(computeAdminFinancialStats());
});

app.get("/api/admin/artists", auth, requireRole("ADMIN"), (_req, res) => {
  const rows = db.prepare("SELECT * FROM artist_profiles ORDER BY created_at DESC").all();
  const artists = rows.map((row) => {
    const artist = mapArtist(row, true, { includePayout: true, includeOnboarding: true });
    const user = db.prepare("SELECT email, phone, auth_provider FROM users WHERE id = ?").get(row.user_id);
    artist.user = user;
    artist._count = {
      orders: db.prepare("SELECT COUNT(*) AS c FROM orders WHERE artist_id = ?").get(row.id).c,
    };
    return artist;
  });
  res.json({ artists });
});

app.post(
  "/api/admin/artists",
  auth,
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const b = req.body;
    if (!b.displayName) return res.status(400).json({ error: "displayName is required" });
    const email = (
      b.email || `${slugify(b.displayName)}-${crypto.randomUUID().slice(0, 6)}@demo.local`
    ).toLowerCase();
    if (db.prepare("SELECT id FROM users WHERE LOWER(email) = ?").get(email)) {
      return res.status(409).json({ error: "Email already registered" });
    }
    const userId = id();
    const artistId = id();
    db.prepare(
      "INSERT INTO users (id, name, email, phone, password_hash, role, auth_provider) VALUES (?, ?, ?, ?, ?, 'ARTIST', 'LOCAL')"
    ).run(userId, b.displayName, email, b.phone || null, await bcrypt.hash(b.password || "Artist@12345", 12));

    db.prepare(
      `INSERT INTO artist_profiles
       (id, user_id, display_name, slug, city, bio, image_url, instagram, is_demo,
        approval_status, is_approved, is_visible, advance_percent, delivery_charge_paise)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', 1, 1, ?, ?)`
    ).run(
      artistId,
      userId,
      b.displayName,
      `${slugify(b.displayName)}-${crypto.randomUUID().slice(0, 6)}`,
      b.city || "India",
      b.bio || "",
      b.imageUrl || "",
      b.instagram || "",
      b.isDemo ? 1 : 0,
      Number(b.advancePercent || 50),
      Math.round(Number(b.deliveryChargeRupees || 149) * 100)
    );

    if (b.serviceName && b.basePriceRupees) {
      db.prepare(
        `INSERT INTO services (id, artist_id, name, category, description, base_price_paise, image_url)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id(),
        artistId,
        b.serviceName,
        b.category || b.serviceName,
        b.serviceDescription || "",
        Math.round(Number(b.basePriceRupees) * 100),
        b.imageUrl || ""
      );
    }
    res.status(201).json({
      artist: artistById(artistId, { includePayout: true, includeOnboarding: true }),
      loginEmail: email,
    });
  })
);

app.patch("/api/admin/artists/:id", auth, requireRole("ADMIN"), (req, res) => {
  const current = artistById(req.params.id);
  if (!current) return res.status(404).json({ error: "Artist not found" });

  const updates = { ...req.body };
  if (updates.approvalStatus) {
    const st = String(updates.approvalStatus).toUpperCase();
    if (!["PENDING", "APPROVED", "REJECTED", "SUSPENDED"].includes(st)) {
      return res.status(400).json({ error: "Invalid approvalStatus" });
    }
    updates.approvalStatus = st;
    if (st === "APPROVED") {
      updates.isApproved = true;
      if (updates.isVisible === undefined) updates.isVisible = true;
    } else {
      updates.isApproved = false;
      updates.isVisible = false;
    }
  } else if (updates.isApproved !== undefined) {
    updates.approvalStatus = updates.isApproved ? "APPROVED" : "PENDING";
    if (!updates.isApproved) updates.isVisible = false;
  }

  const artist = updateArtist(
    req.params.id,
    updates,
    {
      isApproved: "is_approved",
      isVisible: "is_visible",
      isFeatured: "is_featured",
      approvalStatus: "approval_status",
      moderationNote: "moderation_note",
    },
    { includePayout: true, includeOnboarding: true }
  );
  res.json({ artist });
});

// Remove an artist completely. If they have orders, hide & suspend instead to keep history.
app.delete("/api/admin/artists/:id", auth, requireRole("ADMIN"), (req, res) => {
  const artist = artistById(req.params.id);
  if (!artist) return res.status(404).json({ error: "Artist not found" });
  const orderCount = db.prepare("SELECT COUNT(*) AS c FROM orders WHERE artist_id = ?").get(artist.id).c;
  if (orderCount > 0) {
    db.prepare(
      "UPDATE artist_profiles SET is_visible = 0, is_approved = 0, approval_status = 'SUSPENDED', updated_at = CURRENT_TIMESTAMP WHERE id = ?"
    ).run(artist.id);
    return res.json({
      ok: true,
      action: "hidden",
      message: "Artist has orders, so profile was hidden and suspended instead of deleted to keep order history.",
    });
  }
  db.prepare("DELETE FROM users WHERE id = ?").run(artist.userId);
  res.json({ ok: true, action: "deleted" });
});

app.get("/api/admin/orders", auth, requireRole("ADMIN"), (_req, res) => {
  const rows = db.prepare("SELECT * FROM orders ORDER BY created_at DESC").all();
  res.json({ orders: rows.map((r) => mapOrder(r, true, { includePayout: true })) });
});

app.post(
  "/api/admin/orders/:id/refund",
  auth,
  requireRole("ADMIN"),
  wrap(async (req, res) => {
    const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(req.params.id);
    if (!row) return res.status(404).json({ error: "Order not found" });
    const paid = row.amount_paid_paise || 0;
    const alreadyRefunded = row.refunded_paise || 0;
    const remainingRefundable = Math.max(0, paid - alreadyRefunded);
    if (remainingRefundable <= 0) {
      return res.status(400).json({ error: "No paid amount available to refund" });
    }

    const requestedPaise =
      req.body.amountPaise !== undefined
        ? Math.round(Number(req.body.amountPaise))
        : req.body.amountRupees !== undefined
        ? Math.round(Number(req.body.amountRupees) * 100)
        : remainingRefundable;

    if (!Number.isFinite(requestedPaise) || requestedPaise <= 0) {
      return res.status(400).json({ error: "Refund amount must be greater than 0" });
    }

    const refundPaise = Math.min(remainingRefundable, requestedPaise);
    const rzp = razorpayClient();
    let gatewayRefundId = null;

    if (req.body.refundViaGateway && rzp) {
      const paidPayment = db
        .prepare(
          "SELECT * FROM payments WHERE order_id = ? AND status = 'PAID' AND razorpay_payment_id IS NOT NULL ORDER BY created_at DESC"
        )
        .get(row.id);
      if (paidPayment) {
        const refundResp = await rzp.payments.refund(paidPayment.razorpay_payment_id, {
          amount: Math.min(paidPayment.amount_paise - (paidPayment.refunded_paise || 0), refundPaise),
          notes: { orderId: row.id, reason: String(req.body.reason || "Admin refund") },
        });
        gatewayRefundId = refundResp?.id || null;
      }
    }

    const order = reverseOrderLedgerProportionally({
      orderId: row.id,
      refundPaise,
      referenceKey: gatewayRefundId ? `refund:${gatewayRefundId}` : `admin_refund:${row.id}:${alreadyRefunded + refundPaise}`,
      targetStatus: "REFUNDED",
      reason: String(req.body.reason || "Refund processed by admin").trim(),
    });
    res.json({ order, gatewayRefundId });
  })
);

app.get("/api/admin/payouts", auth, requireRole("ADMIN"), (_req, res) => {
  const rows = db.prepare("SELECT * FROM payout_ledger ORDER BY created_at DESC").all();
  const payouts = rows.map((row) => {
    const payout = mapPayout(row);
    payout.artist = artistById(row.artist_id, { includePayout: true });
    payout.order = mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(row.order_id), false);
    return payout;
  });
  res.json({ payouts });
});

app.patch("/api/admin/payouts/:id", auth, requireRole("ADMIN"), (req, res) => {
  const existing = db.prepare("SELECT * FROM payout_ledger WHERE id = ?").get(req.params.id);
  if (!existing) return res.status(404).json({ error: "Payout not found" });
  const orderRow = db.prepare("SELECT * FROM orders WHERE id = ?").get(existing.order_id);
  if (!orderRow || orderRow.status !== "COMPLETED") {
    return res.status(400).json({
      error: "Payout can only be released/marked paid after the order is COMPLETED",
    });
  }
  if (!["RELEASABLE", "DUE"].includes(existing.status)) {
    return res.status(400).json({ error: `Payout in status ${existing.status} cannot be marked manually paid` });
  }
  const nextStatus = req.body.status || "PAID_MANUALLY";
  db.prepare(
    `UPDATE payout_ledger
     SET status = ?,
         note = ?,
         paid_at = CURRENT_TIMESTAMP,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(nextStatus, String(req.body.note || "Manual bank/UPI transfer completed by admin"), req.params.id);

  const row = db.prepare("SELECT * FROM payout_ledger WHERE id = ?").get(req.params.id);
  res.json({ payout: mapPayout(row) });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.statusCode || 500).json({ error: err.message || "Server error" });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT}`));
}

module.exports = app;
