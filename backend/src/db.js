const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { DatabaseSync } = require("node:sqlite");

const defaultDbPath = process.env.VERCEL
  ? path.join(os.tmpdir(), "cresin.db")
  : path.join(__dirname, "..", "database", "app.db");
const dbPath = process.env.DATABASE_PATH || defaultDbPath;
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);

function hasColumn(table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

function addColumnIfMissing(table, column, definition) {
  if (!hasColumn(table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    return true;
  }
  return false;
}

function runMigrations() {
  const schemaSql = fs.readFileSync(path.join(__dirname, "..", "database", "schema.sql"), "utf8");
  // Create new tables without failing on new indexes for legacy columns before ALTER TABLE runs.
  const withoutNewIdx = schemaSql.replace(
    /CREATE INDEX IF NOT EXISTS idx_artists_visible[\s\S]*?;/,
    ""
  );
  db.exec(withoutNewIdx);

  addColumnIfMissing("users", "auth_provider", "TEXT NOT NULL DEFAULT 'LOCAL'");
  addColumnIfMissing("users", "google_sub", "TEXT");
  addColumnIfMissing("users", "avatar_url", "TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL");

  addColumnIfMissing("artist_profiles", "portfolio_images_json", "TEXT NOT NULL DEFAULT '[]'");
  const addedApprovalStatus = addColumnIfMissing(
    "artist_profiles",
    "approval_status",
    "TEXT NOT NULL DEFAULT 'PENDING'"
  );
  if (addedApprovalStatus) {
    db.exec(`UPDATE artist_profiles
      SET approval_status = CASE WHEN is_approved = 1 THEN 'APPROVED' ELSE 'PENDING' END`);
  }
  addColumnIfMissing("artist_profiles", "moderation_note", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("artist_profiles", "payout_holder_name", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("artist_profiles", "payout_account_number", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("artist_profiles", "payout_ifsc", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("artist_profiles", "payout_upi_id", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("artist_profiles", "commission_terms_accepted", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("artist_profiles", "commission_terms_accepted_at", "TEXT");
  addColumnIfMissing("artist_profiles", "onboarding_submitted_at", "TEXT");

  addColumnIfMissing("orders", "refunded_paise", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing("orders", "access_token_hash", "TEXT");
  addColumnIfMissing("orders", "rejected_reason", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("orders", "cancelled_reason", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("orders", "accepted_at", "TEXT");
  addColumnIfMissing("orders", "completed_at", "TEXT");
  addColumnIfMissing("orders", "cancelled_at", "TEXT");
  addColumnIfMissing("orders", "refunded_at", "TEXT");
  db.exec("UPDATE orders SET status = 'DRYING/CURING' WHERE status = 'CURING'");
  db.exec("UPDATE orders SET status = 'PAID' WHERE status = 'ADVANCE_PAID'");

  addColumnIfMissing("payments", "failure_reason", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing("payments", "refunded_paise", "INTEGER NOT NULL DEFAULT 0");

  addColumnIfMissing("payout_ledger", "payment_id", "TEXT");
  addColumnIfMissing("payout_ledger", "entry_type", "TEXT NOT NULL DEFAULT 'CREDIT'");
  addColumnIfMissing("payout_ledger", "reference_id", "TEXT");
  addColumnIfMissing("payout_ledger", "released_at", "TEXT");
  addColumnIfMissing("payout_ledger", "paid_at", "TEXT");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_payout_ref ON payout_ledger(reference_id) WHERE reference_id IS NOT NULL");
  db.exec("CREATE INDEX IF NOT EXISTS idx_artists_visible ON artist_profiles(approval_status, is_approved, is_visible)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_payout_order ON payout_ledger(order_id, status)");
}

runMigrations();

const id = () => crypto.randomUUID();
const bool = (v) => Boolean(v);

function parseJsonSafe(raw, fallback) {
  try {
    return JSON.parse(raw || "");
  } catch {
    return fallback;
  }
}

function maskSecret(value, visibleEnd = 4) {
  const s = String(value || "").trim();
  if (!s) return "";
  if (s.includes("@")) {
    const [local, domain] = s.split("@");
    const keep = local.slice(0, Math.min(2, local.length));
    return `${keep}${"•".repeat(Math.max(3, local.length - keep.length))}@${domain}`;
  }
  if (s.length <= visibleEnd) return "•".repeat(s.length);
  return `${"•".repeat(s.length - visibleEnd)}${s.slice(-visibleEnd)}`;
}

function buildPayoutSummary(row) {
  const hasBank = Boolean(row.payout_account_number && row.payout_ifsc);
  const hasUpi = Boolean(row.payout_upi_id);
  const hasHolder = Boolean(row.payout_holder_name);
  return {
    hasPayoutDetails: hasHolder && (hasBank || hasUpi),
    accountHolderName: row.payout_holder_name || "",
    accountNumberMasked: maskSecret(row.payout_account_number, 4),
    ifscMasked: maskSecret(row.payout_ifsc, 4),
    upiIdMasked: maskSecret(row.payout_upi_id, 4),
    razorpayAccountIdMasked: maskSecret(row.razorpay_account_id, 4),
    hasRazorpayAccountId: Boolean(row.razorpay_account_id),
  };
}

function computeOnboardingChecklist(row, services = [], products = []) {
  const portfolioImages = parseJsonSafe(row.portfolio_images_json, []);
  const hasProfile = Boolean(
    row.display_name && row.display_name.trim().length >= 2 &&
    row.city && row.city.trim().length >= 2 &&
    row.bio && row.bio.trim().length >= 10 &&
    row.image_url && row.image_url.trim()
  );
  const hasCatalog = services.length > 0 || products.length > 0;
  const hasDeliveryPricing =
    Number.isFinite(row.advance_percent) &&
    row.advance_percent >= 0 &&
    row.advance_percent <= 100 &&
    Number(row.making_days_min) >= 1 &&
    Number(row.making_days_max) >= Number(row.making_days_min) &&
    Number(row.delivery_charge_paise) >= 0 &&
    Number(row.free_delivery_above_paise) >= 0;
  const hasServicesAndRules = services.length > 0 && hasDeliveryPricing;
  const hasPortfolio = Array.isArray(portfolioImages) && portfolioImages.length > 0;
  const payout = buildPayoutSummary(row);
  const hasTerms = Boolean(row.commission_terms_accepted);

  const steps = [
    { key: "account", label: "Free artist account created", done: true },
    { key: "profile", label: "Studio profile (name, city, bio, photo)", done: hasProfile },
    { key: "services", label: "Services, pricing, making days & delivery rules", done: hasServicesAndRules, hasCatalog },
    { key: "portfolio", label: "Portfolio images uploaded", done: hasPortfolio },
    { key: "payout", label: "Masked bank or UPI payout details saved", done: payout.hasPayoutDetails },
    { key: "terms", label: "5.5% commission terms accepted", done: hasTerms },
  ];
  const completedCount = steps.filter((s) => s.done).length;
  return {
    steps,
    completedCount,
    totalCount: steps.length,
    isReadyForReview: completedCount === steps.length,
    approvalStatus: row.approval_status || (row.is_approved ? "APPROVED" : "PENDING"),
    moderationNote: row.moderation_note || "",
    submittedAt: row.onboarding_submitted_at || null,
  };
}

function mapUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    role: row.role,
    authProvider: row.auth_provider || "LOCAL",
    googleLinked: Boolean(row.google_sub),
    avatarUrl: row.avatar_url || "",
    passwordHash: row.password_hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapService(row) {
  if (!row) return null;
  return {
    id: row.id,
    artistId: row.artist_id,
    name: row.name,
    category: row.category,
    description: row.description,
    basePricePaise: row.base_price_paise,
    imageUrl: row.image_url,
    isActive: bool(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProduct(row) {
  if (!row) return null;
  return {
    id: row.id,
    artistId: row.artist_id,
    name: row.name,
    category: row.category,
    description: row.description,
    pricePaise: row.price_paise,
    imageUrl: row.image_url,
    isActive: bool(row.is_active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapArtist(row, withChildren = true, options = {}) {
  if (!row) return null;
  const { includePayout = false, includeOnboarding = false, includeInternal = false } = options;
  const portfolioImages = parseJsonSafe(row.portfolio_images_json, []);
  const services = withChildren
    ? db.prepare("SELECT * FROM services WHERE artist_id = ? AND is_active = 1 ORDER BY base_price_paise ASC").all(row.id).map(mapService)
    : [];
  const products = withChildren
    ? db.prepare("SELECT * FROM products WHERE artist_id = ? AND is_active = 1 ORDER BY price_paise ASC").all(row.id).map(mapProduct)
    : [];

  const artist = {
    id: row.id,
    userId: row.user_id,
    displayName: row.display_name,
    slug: row.slug,
    city: row.city,
    bio: row.bio,
    imageUrl: row.image_url,
    instagram: row.instagram,
    portfolioImages: Array.isArray(portfolioImages) ? portfolioImages : [],
    isDemo: bool(row.is_demo),
    isApproved: bool(row.is_approved),
    isVisible: bool(row.is_visible),
    isFeatured: bool(row.is_featured),
    approvalStatus: row.approval_status || (row.is_approved ? "APPROVED" : "PENDING"),
    advancePercent: row.advance_percent,
    deliveryChargePaise: row.delivery_charge_paise,
    freeDeliveryAbovePaise: row.free_delivery_above_paise,
    makingDaysMin: row.making_days_min,
    makingDaysMax: row.making_days_max,
    deliveryDaysMin: row.delivery_days_min,
    deliveryDaysMax: row.delivery_days_max,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (withChildren) {
    artist.services = services;
    artist.products = products;
  }
  if (includePayout) {
    artist.payoutSummary = buildPayoutSummary(row);
    artist.commissionTermsAccepted = bool(row.commission_terms_accepted);
    artist.commissionTermsAcceptedAt = row.commission_terms_accepted_at || null;
  }
  if (includeOnboarding) {
    artist.moderationNote = row.moderation_note || "";
    artist.onboarding = computeOnboardingChecklist(row, services, products);
  }
  if (includeInternal) {
    // Only for server-internal Razorpay Route execution; never serialize directly to public APIs.
    artist._razorpayAccountId = row.razorpay_account_id || null;
  }
  return artist;
}

function mapPayment(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    provider: row.provider,
    purpose: row.purpose,
    amountPaise: row.amount_paise,
    razorpayOrderId: row.razorpay_order_id,
    razorpayPaymentId: row.razorpay_payment_id,
    status: row.status,
    failureReason: row.failure_reason || "",
    refundedPaise: row.refunded_paise || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPayout(row) {
  if (!row) return null;
  return {
    id: row.id,
    orderId: row.order_id,
    artistId: row.artist_id,
    paymentId: row.payment_id || null,
    entryType: row.entry_type || "CREDIT",
    referenceId: row.reference_id || null,
    amountPaise: row.amount_paise,
    platformFeePaise: row.platform_fee_paise,
    status: row.status,
    transferId: row.transfer_id,
    note: row.note,
    releasedAt: row.released_at || null,
    paidAt: row.paid_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function summarizeOrderPayout(orderId, payouts) {
  const netArtistPaise = payouts.reduce((s, p) => s + p.amountPaise, 0);
  const netFeePaise = payouts.reduce((s, p) => s + p.platformFeePaise, 0);
  const statuses = new Set(payouts.map((p) => p.status));
  let payoutStatus = "AWAITING_PAYMENT";
  if (payouts.length > 0) {
    if (statuses.has("REVERSED") && netArtistPaise <= 0) payoutStatus = "REVERSED";
    else if (statuses.has("PAID_MANUALLY")) payoutStatus = "PAID_MANUALLY";
    else if (statuses.has("TRANSFERRED")) payoutStatus = "TRANSFERRED";
    else if (statuses.has("RELEASABLE") || statuses.has("DUE")) payoutStatus = "RELEASABLE";
    else if (statuses.has("RESERVED")) payoutStatus = "RESERVED";
  }
  return { netArtistPaise, netFeePaise, payoutStatus };
}

function mapOrder(row, withChildren = true, artistOptions = {}) {
  if (!row) return null;
  const order = {
    id: row.id,
    orderNumber: row.order_number,
    customerId: row.customer_id,
    artistId: row.artist_id,
    serviceId: row.service_id,
    customerName: row.customer_name,
    customerEmail: row.customer_email,
    customerPhone: row.customer_phone,
    address: row.address,
    city: row.city,
    pincode: row.pincode,
    size: row.size,
    addons: parseJsonSafe(row.addons_json, []),
    customText: row.custom_text,
    notes: row.notes,
    urgent: bool(row.urgent),
    productAmountPaise: row.product_amount_paise,
    deliveryPaise: row.delivery_paise,
    totalPaise: row.total_paise,
    advanceDuePaise: row.advance_due_paise,
    amountPaidPaise: row.amount_paid_paise,
    remainingPaise: row.remaining_paise,
    refundedPaise: row.refunded_paise || 0,
    platformFeePaise: row.platform_fee_paise,
    artistAmountPaise: row.artist_amount_paise,
    paymentState:
      (row.refunded_paise || 0) >= row.amount_paid_paise && row.amount_paid_paise > 0
        ? "REFUNDED"
        : row.amount_paid_paise === 0
        ? "UNPAID"
        : row.remaining_paise === 0
        ? "FULLY_PAID"
        : "ADVANCE_PAID",
    status: row.status,
    rejectedReason: row.rejected_reason || "",
    cancelledReason: row.cancelled_reason || "",
    acceptedAt: row.accepted_at || null,
    completedAt: row.completed_at || null,
    cancelledAt: row.cancelled_at || null,
    refundedAt: row.refunded_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (withChildren) {
    order.artist = mapArtist(
      db.prepare("SELECT * FROM artist_profiles WHERE id = ?").get(row.artist_id),
      false,
      artistOptions
    );
    order.service = mapService(db.prepare("SELECT * FROM services WHERE id = ?").get(row.service_id));
    order.payments = db.prepare("SELECT * FROM payments WHERE order_id = ? ORDER BY created_at ASC").all(row.id).map(mapPayment);
    order.payouts = db.prepare("SELECT * FROM payout_ledger WHERE order_id = ? ORDER BY created_at ASC").all(row.id).map(mapPayout);
    const summary = summarizeOrderPayout(row.id, order.payouts);
    order.payoutStatus = summary.payoutStatus;
    order.ledgerArtistPaise = summary.netArtistPaise;
    order.ledgerFeePaise = summary.netFeePaise;
  }
  return order;
}

module.exports = {
  db,
  id,
  maskSecret,
  buildPayoutSummary,
  computeOnboardingChecklist,
  mapUser,
  mapArtist,
  mapService,
  mapProduct,
  mapOrder,
  mapPayment,
  mapPayout,
};
