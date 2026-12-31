PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  phone TEXT,
  password_hash TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'CUSTOMER',
  auth_provider TEXT NOT NULL DEFAULT 'LOCAL',
  google_sub TEXT UNIQUE,
  avatar_url TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS artist_profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  city TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  image_url TEXT NOT NULL DEFAULT '',
  instagram TEXT NOT NULL DEFAULT '',
  portfolio_images_json TEXT NOT NULL DEFAULT '[]',
  is_demo INTEGER NOT NULL DEFAULT 0,
  is_approved INTEGER NOT NULL DEFAULT 0,
  is_visible INTEGER NOT NULL DEFAULT 0,
  is_featured INTEGER NOT NULL DEFAULT 0,
  approval_status TEXT NOT NULL DEFAULT 'PENDING',
  moderation_note TEXT NOT NULL DEFAULT '',
  advance_percent INTEGER NOT NULL DEFAULT 50,
  delivery_charge_paise INTEGER NOT NULL DEFAULT 14900,
  free_delivery_above_paise INTEGER NOT NULL DEFAULT 299900,
  making_days_min INTEGER NOT NULL DEFAULT 5,
  making_days_max INTEGER NOT NULL DEFAULT 10,
  delivery_days_min INTEGER NOT NULL DEFAULT 3,
  delivery_days_max INTEGER NOT NULL DEFAULT 7,
  razorpay_account_id TEXT,
  payout_holder_name TEXT NOT NULL DEFAULT '',
  payout_account_number TEXT NOT NULL DEFAULT '',
  payout_ifsc TEXT NOT NULL DEFAULT '',
  payout_upi_id TEXT NOT NULL DEFAULT '',
  commission_terms_accepted INTEGER NOT NULL DEFAULT 0,
  commission_terms_accepted_at TEXT,
  onboarding_submitted_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artist_profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  base_price_paise INTEGER NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  artist_id TEXT NOT NULL REFERENCES artist_profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_paise INTEGER NOT NULL,
  image_url TEXT NOT NULL DEFAULT '',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL UNIQUE,
  customer_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  artist_id TEXT NOT NULL REFERENCES artist_profiles(id) ON DELETE RESTRICT,
  service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_phone TEXT NOT NULL,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  pincode TEXT NOT NULL,
  size TEXT NOT NULL DEFAULT 'MEDIUM',
  addons_json TEXT NOT NULL DEFAULT '[]',
  custom_text TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  urgent INTEGER NOT NULL DEFAULT 0,
  product_amount_paise INTEGER NOT NULL,
  delivery_paise INTEGER NOT NULL,
  total_paise INTEGER NOT NULL,
  advance_due_paise INTEGER NOT NULL,
  amount_paid_paise INTEGER NOT NULL DEFAULT 0,
  remaining_paise INTEGER NOT NULL,
  refunded_paise INTEGER NOT NULL DEFAULT 0,
  platform_fee_paise INTEGER NOT NULL,
  artist_amount_paise INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
  access_token_hash TEXT,
  rejected_reason TEXT NOT NULL DEFAULT '',
  cancelled_reason TEXT NOT NULL DEFAULT '',
  accepted_at TEXT,
  completed_at TEXT,
  cancelled_at TEXT,
  refunded_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'RAZORPAY',
  purpose TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  razorpay_order_id TEXT UNIQUE,
  razorpay_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'CREATED',
  failure_reason TEXT NOT NULL DEFAULT '',
  refunded_paise INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payout_ledger (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  artist_id TEXT NOT NULL REFERENCES artist_profiles(id) ON DELETE CASCADE,
  payment_id TEXT,
  entry_type TEXT NOT NULL DEFAULT 'CREDIT',
  reference_id TEXT UNIQUE,
  amount_paise INTEGER NOT NULL,
  platform_fee_paise INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'RESERVED',
  transfer_id TEXT,
  note TEXT NOT NULL DEFAULT '',
  released_at TEXT,
  paid_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  razorpay_refund_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  processed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_artists_visible ON artist_profiles(approval_status, is_approved, is_visible);
CREATE INDEX IF NOT EXISTS idx_services_artist ON services(artist_id, is_active);
CREATE INDEX IF NOT EXISTS idx_orders_artist ON orders(artist_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payout_order ON payout_ledger(order_id, status);
