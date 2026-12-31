# CRESIN — Created in resin, by artists.

Complete marketplace platform: **React + Vite frontend + Express backend + SQLite database + Google OAuth + real Razorpay checkout + free artist onboarding + admin panel**.

## What is included

- Locked obsidian-black + champagne-gold night theme and warm-ivory light theme
- Free artist onboarding flow (zero listing fee, zero subscription):
  - account creation (email/password or Google login), profile photo upload, studio bio, Instagram
  - services/products with base price, advance %, making days, delivery charge & free-delivery threshold
  - portfolio image uploads, masked bank/UPI payout details, 6-step onboarding checklist
  - explicit acceptance of 5.5% commission terms
  - new artists stay `PENDING` and hidden until admin approves (`Approve`, `Reject`, `Hide/Show`, `Suspend`, `Remove`)
- Google OAuth 2.0 login for Customers and Artists (first-time users choose `Customer` or `Artist`), with email + password fallback and separate protected Admin login
- Custom order auto-pricing on the server (`backend/src/pricing.js`):
  - size multipliers, add-ons, urgent charge, delivery & free-delivery threshold, advance & remaining amount
- Real Razorpay checkout for `ADVANCE`, `FULL`, and `REMAINING` payments:
  - server-calculated order totals, HMAC-SHA256 signature verification, payment failure & retry support
  - idempotent webhook handling (`payment.captured`, `payment.failed`, `refund.created`, `refund.processed`)
  - proportional commission & payout reversal on cancellation/rejection/refund
- Commission & artist payout ledger:
  - **5.5% platform commission** charged to the artist on the **product/service amount of `COMPLETED` orders only**
  - **delivery charge excluded** from commission
  - **payment gateway charges included inside the 5.5%** (never deducted separately from the artist)
  - commission stays `RESERVED` until order reaches `COMPLETED`, then finalises and payout becomes `RELEASABLE` (or Route hold is released)

---

## 1. Run locally

Requirements: Node.js 22.5+ (uses built-in `node:sqlite` and `node:test`).

```bash
npm run install:all
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
npm run db:setup
```

Start backend (Terminal 1):

```bash
npm run dev:backend
```

Start frontend (Terminal 2):

```bash
npm run dev:frontend
```

Open `http://localhost:5173`.

### Default seed logins (local dev only)

- Admin: `admin@cresin.local` / `Admin@12345` (change `ADMIN_EMAIL` / `ADMIN_PASSWORD` or password immediately before deployment)
- Demo artists (labelled `DEMO ARTIST`, removable from Admin Panel): `demo.artist1@cresin.local` to `demo.artist6@cresin.local` / `Artist@12345`

---

## 2. Google Login Setup (Customers & Artists)

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → **APIs & Services → Credentials → Create Credentials → OAuth client ID** (Web application).
2. Add **Authorized JavaScript origins**:
   - Localhost:
     - `http://localhost:5173`
     - `http://localhost:4000`
   - Production:
     - `https://your-frontend-domain.com`
3. Add **Authorized redirect URIs** (exact callback URLs):
   - Localhost:
     - `http://localhost:4000/api/auth/google/callback`
   - Production (replace with your real backend API domain):
     - `https://api.your-domain.com/api/auth/google/callback`
     (If your reverse proxy serves backend under the frontend domain at `/api`, use `https://your-domain.com/api/auth/google/callback` and set `GOOGLE_CALLBACK_URL` accordingly.)
4. Paste your Google keys into `backend/.env`:
   ```env
   GOOGLE_CLIENT_ID="your-google-client-id.apps.googleusercontent.com"
   GOOGLE_CLIENT_SECRET="your-google-client-secret"
   GOOGLE_CALLBACK_URL="http://localhost:4000/api/auth/google/callback"
   ```
5. Optionally paste your client ID into `frontend/.env`:
   ```env
   VITE_GOOGLE_CLIENT_ID="your-google-client-id.apps.googleusercontent.com"
   ```
6. Restart the backend. First-time Google users are asked to choose **Customer** or **Artist**. Admin accounts never log in via Google and always remain email + password only.

---

## 3. Razorpay Setup (Test & Live)

No payment keys are committed. Checkout never fakes a successful payment; if keys are missing, Razorpay order creation returns HTTP `503` with a clear configuration message.

1. Create a Razorpay account and complete KYC.
2. Paste **Test keys** first into `backend/.env`:
   ```env
   RAZORPAY_KEY_ID="rzp_test_..."
   RAZORPAY_KEY_SECRET="your_test_key_secret"
   RAZORPAY_WEBHOOK_SECRET="your_webhook_secret"
   ```
   Never put `RAZORPAY_KEY_SECRET` or `RAZORPAY_WEBHOOK_SECRET` in `frontend/.env`.
3. In Razorpay Dashboard → **Account & Settings → Webhooks → Add New Webhook**:
   - **Webhook URL**:
     - Production: `https://api.your-domain.com/api/payments/razorpay/webhook`
     - Local testing via ngrok/tunnel: `https://your-ngrok-url.ngrok-free.app/api/payments/razorpay/webhook`
   - **Secret**: same value as `RAZORPAY_WEBHOOK_SECRET` in `backend/.env`
   - **Active Events** (enable all four):
     - `payment.captured`
     - `payment.failed`
     - `refund.created`
     - `refund.processed`
4. Restart the backend and test with Razorpay test UPI/card.
5. After verifying a complete test order, replace test keys with live keys in `backend/.env`.

### Artist Payout Modes (Manual vs Razorpay Route)

- **Default manual payout mode (`RAZORPAY_ROUTE_ENABLED="false"`)**:
  - Client payments arrive in your platform Razorpay account.
  - Paid orders reserve commission & artist payout in `payout_ledger` (`RESERVED`).
  - Once the order reaches `COMPLETED`, the payout status becomes `RELEASABLE`.
  - **MANUAL STEP REQUIRED**: Admin transfers the artist payout via bank/UPI outside the app using the artist's saved payout details, then clicks **Mark Paid Manually** in the Admin Panel (`PATCH /api/admin/payouts/:id`).
- **Razorpay Route mode (`RAZORPAY_ROUTE_ENABLED="true"`)**:
  - Enable Razorpay Route on your Razorpay account and create linked accounts (`acc_...`) for artists.
  - Artists save their linked account ID in **Dashboard → Payout details**.
  - Checkout creates the Route transfer with `on_hold: 1` until the order reaches `COMPLETED`, when the backend releases the hold (`rzp.transfers.edit(transferId, { on_hold: 0 })`).

### Commission Formula

- **5.5% platform commission** applies to **product/service amount only** of `COMPLETED` orders.
- **Delivery charge is excluded** from commission.
- **Payment gateway charges are included inside the 5.5%** (no extra gateway fee deducted from the artist).
- Example:
  - Product ₹1,000 + Delivery ₹199 = Client pays **₹1,199**
  - Platform commission (5.5% of ₹1,000) = **₹55**
  - Artist payout = **₹1,144**

---

## 4. Order Lifecycle

Valid statuses:
`PENDING_PAYMENT` → `PAID` → `ACCEPTED` → `MAKING` → `DRYING/CURING` → `PACKED` → `SHIPPED` → `DELIVERED` → `COMPLETED`
Terminal / exception statuses: `REJECTED`, `CANCELLED`, `REFUNDED`

- Paid custom orders must be explicitly **Accepted** or **Rejected** by the artist before `MAKING` starts.
- Customers track progress and pay remaining balances (or retry failed payments) from **My Orders**.
- Commission finalises and payouts become releasable only on `COMPLETED`.

---

## 5. Testing One Full Order End-to-End

1. Start backend (`npm run dev:backend`) and frontend (`npm run dev:frontend`) with Razorpay Test keys in `backend/.env`.
2. Sign up as an Artist (via Google → Artist or email/password), complete all 6 onboarding steps (profile, service, portfolio image, masked payout details, accept 5.5% commission terms), and submit for review.
3. Log in as Admin (`admin@cresin.local`), verify the new artist appears in **Admin Panel → Artist profiles**, and click **Approve**. Confirm the artist is now visible on the public site.
4. Log in (or browse) as a Customer, open the artist page, configure a custom order, and pay **Advance** via Razorpay Test checkout. Confirm order enters `PAID` and commission appears in Admin **Pending / reserved commission**.
5. Log in as Artist → **My orders**: verify product/delivery/commission/payout breakdown, click **Accept Order**, then advance through `MAKING` → `DRYING/CURING` → `PACKED` → `SHIPPED` → `DELIVERED`.
6. Log in as Customer → **My Orders**: click **Pay Remaining** and complete the remaining Razorpay test payment, then click **Confirm Delivery & Complete**.
7. Verify order is `COMPLETED`, Admin **Commission earned (Completed)** reflects the 5.5% fee on product amount only, and payout is `RELEASABLE` (or transferred via Route) for Admin **Mark Paid Manually**.

### Automated tests & build

```bash
npm test
npm run build
```

---

## Project structure

```text
frontend/            React + Vite app
backend/             Express API, Google OAuth, Razorpay, lifecycle, admin, uploads
backend/database/    SQL schema and SQLite database file
backend/tests/       Node test runner automated backend suite
docs/                Locked theme details and design reference
```
