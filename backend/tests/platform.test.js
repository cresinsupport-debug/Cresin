const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const jwt = require("jsonwebtoken");

// Configure isolated test environment before requiring app/db.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cresin-test-"));
process.env.DATABASE_PATH = path.join(tmpDir, "test.db");
process.env.JWT_SECRET = "test-jwt-secret-key-for-automated-suite";
process.env.RAZORPAY_KEY_ID = "rzp_test_suite_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_suite_secret";
process.env.RAZORPAY_WEBHOOK_SECRET = "rzp_test_webhook_secret";
process.env.PLATFORM_FEE_PERCENT = "5.5";
process.env.AUTH_RATE_LIMIT_MAX = "100";

const app = require("../src/server");
const { db, id } = require("../src/db");
const { calculatePrice } = require("../src/pricing");
const { clearRateLimits } = require("../src/rateLimit");
const { seed } = require("../src/seed");

let server;
let baseUrl;

async function req(urlPath, options = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...options,
    headers: {
      ...(options.body && typeof options.body === "string" ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json };
}

function signWebhook(rawBody) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBody)
    .digest("hex");
}

function signRazorpayPayment(orderId, paymentId) {
  return crypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
}

test.before(async () => {
  await seed();
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("Pricing and exact commission formula: ₹1,000 product + ₹199 delivery = ₹1,199 paid, ₹55 commission, ₹1,144 artist payout", () => {
  const quote = calculatePrice({
    service: { basePricePaise: 100000 },
    artist: {
      deliveryChargePaise: 19900,
      freeDeliveryAbovePaise: 299900,
      advancePercent: 50,
    },
    size: "SMALL",
    addons: [],
    urgent: false,
  });

  assert.equal(quote.productAmountPaise, 100000);
  assert.equal(quote.deliveryPaise, 19900);
  assert.equal(quote.totalPaise, 119900);
  assert.equal(quote.platformFeePaise, 5500);
  assert.equal(quote.artistAmountPaise, 114400);
  assert.equal(quote.advanceDuePaise, 59950);

  // Free delivery threshold eliminates delivery fee, commission remains 5.5% of product only.
  const freeQuote = calculatePrice({
    service: { basePricePaise: 300000 },
    artist: {
      deliveryChargePaise: 19900,
      freeDeliveryAbovePaise: 299900,
      advancePercent: 50,
    },
    size: "SMALL",
    addons: ["custom_name"],
    urgent: true,
  });
  // base 300000 + addon 19900 = 319900; urgent 20% = 63980; product = 383880
  assert.equal(freeQuote.productAmountPaise, 383880);
  assert.equal(freeQuote.deliveryPaise, 0);
  assert.equal(freeQuote.totalPaise, 383880);
  assert.equal(freeQuote.platformFeePaise, Math.round((383880 * 5.5) / 100));
  assert.equal(freeQuote.artistAmountPaise, freeQuote.totalPaise - freeQuote.platformFeePaise);
});

test("Free artist onboarding stays PENDING and hidden until admin approves; payout details masked and absent from public APIs", async () => {
  const unique = crypto.randomUUID().slice(0, 8);
  const reg = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: `Meera Studio ${unique}`,
      email: `meera.${unique}@example.com`,
      password: "Password@123",
      role: "ARTIST",
      city: "Jaipur",
    }),
  });
  assert.equal(reg.status, 201);
  const artistToken = reg.json.token;
  const artist = reg.json.artist;
  assert.equal(artist.approvalStatus, "PENDING");
  assert.equal(artist.isApproved, false);
  assert.equal(artist.isVisible, false);

  // Public listing and slug endpoint must hide PENDING artist.
  const pubList1 = await req("/api/artists");
  assert.equal(pubList1.status, 200);
  assert.equal(pubList1.json.artists.some((a) => a.id === artist.id), false);

  const pubSlug1 = await req(`/api/artists/${artist.slug}`);
  assert.equal(pubSlug1.status, 404);

  // Complete onboarding steps (profile, service, portfolio, payout details, commission terms).
  const prof = await req("/api/artist/profile", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      bio: "Handcrafted botanical resin keepsakes made in Jaipur.",
      imageUrl: "/images/artist1.jpg",
      deliveryChargeRupees: 199,
      freeDeliveryAboveRupees: 2999,
      advancePercent: 50,
      makingDaysMin: 4,
      makingDaysMax: 7,
    }),
  });
  assert.equal(prof.status, 200);

  const svc = await req("/api/artist/services", {
    method: "POST",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      name: "Custom Resin Frame",
      category: "Photo Frames",
      description: "Clear resin frame",
      basePriceRupees: 1000,
    }),
  });
  assert.equal(svc.status, 201);

  const port = await req("/api/artist/portfolio", {
    method: "POST",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ url: "/images/artist2.jpg", caption: "Sample frame" }),
  });
  assert.equal(port.status, 201);

  const payout = await req("/api/artist/payout-details", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      accountHolderName: "Meera Nair",
      accountNumber: "918273645566",
      ifsc: "HDFC0001234",
      upiId: "meera.resin@okaxis",
    }),
  });
  assert.equal(payout.status, 200);
  // Payout details must be masked in artist dashboard response.
  assert.equal(payout.json.artist.payoutSummary.accountNumberMasked, "••••••••5566");
  assert.equal(payout.json.artist.payoutSummary.ifscMasked, "•••••••1234");
  assert.equal(payout.json.artist.payoutSummary.upiIdMasked, "me•••••••••@okaxis");
  assert.equal(JSON.stringify(payout.json).includes("918273645566"), false);

  const terms = await req("/api/artist/accept-terms", {
    method: "POST",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ accepted: true }),
  });
  assert.equal(terms.status, 200);
  assert.equal(terms.json.artist.onboarding.completedCount, 6);
  assert.equal(terms.json.artist.onboarding.isReadyForReview, true);

  const submit = await req("/api/artist/submit-onboarding", {
    method: "POST",
    headers: { Authorization: `Bearer ${artistToken}` },
  });
  assert.equal(submit.status, 200);

  // Admin logs in and approves artist.
  const adminLogin = await req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "admin@cresin.local", password: process.env.ADMIN_PASSWORD || "Admin@12345" }),
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.json.token;

  const approve = await req(`/api/admin/artists/${artist.id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ approvalStatus: "APPROVED", isVisible: true }),
  });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.artist.isApproved, true);
  assert.equal(approve.json.artist.isVisible, true);

  // Now visible in public API, and raw/masked payout details are completely absent from public APIs.
  const pubList2 = await req("/api/artists");
  const foundPub = pubList2.json.artists.find((a) => a.id === artist.id);
  assert.ok(foundPub);
  assert.equal("payoutSummary" in foundPub, false);
  assert.equal(JSON.stringify(foundPub).includes("918273645566"), false);
  assert.equal(JSON.stringify(foundPub).includes("meera.resin"), false);

  // Admin hide / suspend hides artist again.
  const suspend = await req(`/api/admin/artists/${artist.id}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ approvalStatus: "SUSPENDED", moderationNote: "Verification check" }),
  });
  assert.equal(suspend.status, 200);
  const pubSlug2 = await req(`/api/artists/${artist.slug}`);
  assert.equal(pubSlug2.status, 404);
});

test("Role protection, Google OAuth admin guard, server-side pricing, and auth rate limiting", async () => {
  const unique = crypto.randomUUID().slice(0, 8);
  const custReg = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: "Customer One",
      email: `cust.${unique}@example.com`,
      password: "Password@123",
      role: "CUSTOMER",
    }),
  });
  assert.equal(custReg.status, 201);
  const custToken = custReg.json.token;

  // Cannot register directly as ADMIN.
  const adminReg = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: "Fake Admin",
      email: `fakeadmin.${unique}@example.com`,
      password: "Password@123",
      role: "ADMIN",
    }),
  });
  assert.equal(adminReg.status, 403);

  // Customer cannot access artist or admin routes.
  const custToArtist = await req("/api/artist/profile", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${custToken}` },
    body: JSON.stringify({ city: "Delhi" }),
  });
  assert.equal(custToArtist.status, 403);

  const custToAdmin = await req("/api/admin/stats", {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.equal(custToAdmin.status, 403);

  // Unauthenticated cannot access protected routes.
  const unauthAdmin = await req("/api/admin/orders");
  assert.equal(unauthAdmin.status, 401);

  // Google user cannot become ADMIN via complete-role.
  const pendingToken = jwt.sign(
    {
      type: "google_role_selection",
      sub: `google-sub-${unique}`,
      email: `guser.${unique}@example.com`,
      name: "Google User",
    },
    process.env.JWT_SECRET,
    { expiresIn: "10m", algorithm: "HS256" }
  );
  const googleAdminAttempt = await req("/api/auth/google/complete-role", {
    method: "POST",
    body: JSON.stringify({ pendingToken, role: "ADMIN" }),
  });
  assert.equal(googleAdminAttempt.status, 403);

  // Google user choosing ARTIST enters free onboarding as PENDING.
  const googleArtist = await req("/api/auth/google/complete-role", {
    method: "POST",
    body: JSON.stringify({ pendingToken, role: "ARTIST", city: "Mumbai" }),
  });
  assert.equal(googleArtist.status, 201);
  assert.equal(googleArtist.json.user.role, "ARTIST");
  assert.equal(googleArtist.json.artist.approvalStatus, "PENDING");

  // Artist cannot access admin endpoints.
  const artistToAdmin = await req("/api/admin/stats", {
    headers: { Authorization: `Bearer ${googleArtist.json.token}` },
  });
  assert.equal(artistToAdmin.status, 403);

  // Client-sent fake price fields are ignored when creating an order.
  const pubArtists = await req("/api/artists");
  const liveArtist = pubArtists.json.artists[0];
  const liveService = liveArtist.services[0];
  const orderRes = await req("/api/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${custToken}` },
    body: JSON.stringify({
      serviceId: liveService.id,
      customerName: "Customer One",
      customerEmail: `cust.${unique}@example.com`,
      customerPhone: "9876543210",
      address: "12 MG Road",
      city: "Pune",
      pincode: "411001",
      size: "SMALL",
      addons: [],
      urgent: false,
      totalPaise: 100, // attempt to tamper price from frontend
      productAmountPaise: 100,
    }),
  });
  assert.equal(orderRes.status, 201);
  assert.equal(orderRes.json.order.productAmountPaise, liveService.basePricePaise);
  assert.notEqual(orderRes.json.order.totalPaise, 100);

  // Another customer cannot read this order.
  const otherCust = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: "Other Customer",
      email: `other.${unique}@example.com`,
      password: "Password@123",
      role: "CUSTOMER",
    }),
  });
  const peekRes = await req(`/api/orders/${orderRes.json.order.id}`, {
    headers: { Authorization: `Bearer ${otherCust.json.token}` },
  });
  assert.equal(peekRes.status, 403);

  // Rate limiting on auth endpoints returns 429 after limit exceeded.
  clearRateLimits();
  process.env.AUTH_RATE_LIMIT_MAX = "3";
  for (let i = 0; i < 3; i++) {
    await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email: "nobody@example.com", password: "wrongpassword" }),
    });
  }
  const limited = await req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "nobody@example.com", password: "wrongpassword" }),
  });
  assert.equal(limited.status, 429);
  process.env.AUTH_RATE_LIMIT_MAX = "100";
  clearRateLimits();
});

test("Idempotent Razorpay webhook, payment failure handling, lifecycle enforcement, completion payout release, and proportional refund reversal", async () => {
  const unique = crypto.randomUUID().slice(0, 8);
  const adminLogin = await req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: "admin@cresin.local", password: process.env.ADMIN_PASSWORD || "Admin@12345" }),
  });
  const adminToken = adminLogin.json.token;

  // Create approved artist with ₹1,000 service and ₹199 delivery for exact formula verification.
  const artistReg = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: `Studio Formula ${unique}`,
      email: `formula.${unique}@example.com`,
      password: "Password@123",
      role: "ARTIST",
      city: "Pune",
    }),
  });
  const artistToken = artistReg.json.token;
  const artistId = artistReg.json.artist.id;

  await req("/api/artist/profile", {
    method: "PATCH",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      deliveryChargeRupees: 199,
      freeDeliveryAboveRupees: 2999,
      advancePercent: 50,
    }),
  });
  const svcRes = await req("/api/artist/services", {
    method: "POST",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({
      name: "Exact Formula Piece",
      category: "Photo Frames",
      basePriceRupees: 1000,
    }),
  });
  const serviceId = svcRes.json.service.id;

  await req(`/api/admin/artists/${artistId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ approvalStatus: "APPROVED", isVisible: true }),
  });

  const custReg = await req("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name: "Buyer Two",
      email: `buyer2.${unique}@example.com`,
      password: "Password@123",
      role: "CUSTOMER",
    }),
  });
  const custToken = custReg.json.token;

  // Place order (SMALL -> product ₹1,000 + delivery ₹199 = ₹1,199).
  const orderRes = await req("/api/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${custToken}` },
    body: JSON.stringify({
      serviceId,
      customerName: "Buyer Two",
      customerEmail: `buyer2.${unique}@example.com`,
      customerPhone: "9876543210",
      address: "10 FC Road",
      city: "Pune",
      pincode: "411004",
      size: "SMALL",
      addons: [],
      urgent: false,
    }),
  });
  assert.equal(orderRes.status, 201);
  const orderId = orderRes.json.order.id;
  assert.equal(orderRes.json.order.totalPaise, 119900);
  assert.equal(orderRes.json.order.platformFeePaise, 5500);
  assert.equal(orderRes.json.order.artistAmountPaise, 114400);

  // Artist cannot mark unpaid order ACCEPTED or MAKING.
  const illegalAccept = await req(`/api/orders/${orderId}/status`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ status: "ACCEPTED" }),
  });
  assert.equal(illegalAccept.status, 400);

  // Simulate payment record created by server create-order, then test payment.failed webhook keeps order unpaid.
  const failedRzpOrderId = `order_fail_${unique}`;
  db.prepare(
    "INSERT INTO payments (id, order_id, purpose, amount_paise, razorpay_order_id, status) VALUES (?, ?, 'FULL', ?, ?, 'CREATED')"
  ).run(id(), orderId, 119900, failedRzpOrderId);

  const failPayload = JSON.stringify({
    event: "payment.failed",
    created_at: 1735600001,
    payload: {
      payment: {
        entity: {
          id: `pay_fail_${unique}`,
          order_id: failedRzpOrderId,
          error_description: "Insufficient funds",
        },
      },
    },
  });
  const failWebhook = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": signWebhook(failPayload),
      "x-razorpay-event-id": `evt_fail_${unique}`,
    },
    body: failPayload,
  });
  assert.equal(failWebhook.status, 200);

  const afterFail = await req(`/api/orders/${orderId}`, {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.equal(afterFail.json.order.status, "PENDING_PAYMENT");
  assert.equal(afterFail.json.order.amountPaidPaise, 0);

  // Now simulate full payment capture via webhook AND send duplicate webhook + /verify call.
  const rzpOrderId = `order_ok_${unique}`;
  const rzpPaymentId = `pay_ok_${unique}`;
  db.prepare(
    "INSERT INTO payments (id, order_id, purpose, amount_paise, razorpay_order_id, status) VALUES (?, ?, 'FULL', ?, ?, 'CREATED')"
  ).run(id(), orderId, 119900, rzpOrderId);

  const capPayload = JSON.stringify({
    event: "payment.captured",
    created_at: 1735600002,
    payload: {
      payment: {
        entity: {
          id: rzpPaymentId,
          order_id: rzpOrderId,
          amount: 119900,
          status: "captured",
        },
      },
    },
  });
  const capSig = signWebhook(capPayload);

  // First webhook delivery
  const wh1 = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": capSig,
      "x-razorpay-event-id": `evt_cap_1_${unique}`,
    },
    body: capPayload,
  });
  assert.equal(wh1.status, 200);
  assert.equal(wh1.json.duplicate, undefined);

  // Duplicate webhook delivery (same event id)
  const wh2 = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": capSig,
      "x-razorpay-event-id": `evt_cap_1_${unique}`,
    },
    body: capPayload,
  });
  assert.equal(wh2.status, 200);
  assert.equal(wh2.json.duplicate, true);

  // Duplicate webhook delivery with different event id AND /verify endpoint call
  const wh3 = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": capSig,
      "x-razorpay-event-id": `evt_cap_2_${unique}`,
    },
    body: capPayload,
  });
  assert.equal(wh3.status, 200);

  const verifyDup = await req("/api/payments/razorpay/verify", {
    method: "POST",
    body: JSON.stringify({
      razorpay_order_id: rzpOrderId,
      razorpay_payment_id: rzpPaymentId,
      razorpay_signature: signRazorpayPayment(rzpOrderId, rzpPaymentId),
    }),
  });
  assert.equal(verifyDup.status, 200);

  // Verify zero duplicate payment, commission, or payout rows.
  const ledgerRows = db.prepare("SELECT * FROM payout_ledger WHERE order_id = ?").all(orderId);
  assert.equal(ledgerRows.length, 1);
  assert.equal(ledgerRows[0].amount_paise, 114400);
  assert.equal(ledgerRows[0].platform_fee_paise, 5500);
  assert.equal(ledgerRows[0].status, "RESERVED");

  // Commission must be RESERVED (not earned) while order is PAID.
  const statsPaid = await req("/api/admin/stats", {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.ok(statsPaid.json.reservedCommissionPaise >= 5500);

  // Artist cannot jump PAID -> MAKING without ACCEPTED first.
  const skipAccept = await req(`/api/orders/${orderId}/status`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${artistToken}` },
    body: JSON.stringify({ status: "MAKING" }),
  });
  assert.equal(skipAccept.status, 400);

  // Walk full lifecycle: PAID -> ACCEPTED -> MAKING -> DRYING/CURING -> PACKED -> SHIPPED -> DELIVERED -> COMPLETED.
  for (const st of ["ACCEPTED", "MAKING", "DRYING/CURING", "PACKED", "SHIPPED", "DELIVERED", "COMPLETED"]) {
    const step = await req(`/api/orders/${orderId}/status`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${artistToken}` },
      body: JSON.stringify({ status: st }),
    });
    assert.equal(step.status, 200, `Failed moving to ${st}: ${JSON.stringify(step.json)}`);
  }

  // On COMPLETED, commission finalises as earned and payout becomes RELEASABLE.
  const completedOrder = await req(`/api/orders/${orderId}`, {
    headers: { Authorization: `Bearer ${custToken}` },
  });
  assert.equal(completedOrder.json.order.status, "COMPLETED");
  assert.equal(completedOrder.json.order.payoutStatus, "RELEASABLE");

  const statsCompleted = await req("/api/admin/stats", {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.ok(statsCompleted.json.earnedCommissionPaise >= 5500);

  // Test proportional refund reversal on a second paid order via refund.processed webhook.
  const order2Res = await req("/api/orders", {
    method: "POST",
    headers: { Authorization: `Bearer ${custToken}` },
    body: JSON.stringify({
      serviceId,
      customerName: "Buyer Two",
      customerEmail: `buyer2.${unique}@example.com`,
      customerPhone: "9876543210",
      address: "10 FC Road",
      city: "Pune",
      pincode: "411004",
      size: "SMALL",
      addons: [],
      urgent: false,
    }),
  });
  const order2Id = order2Res.json.order.id;
  const rzpOrder2 = `order2_${unique}`;
  const rzpPay2 = `pay2_${unique}`;
  db.prepare(
    "INSERT INTO payments (id, order_id, purpose, amount_paise, razorpay_order_id, status) VALUES (?, ?, 'FULL', ?, ?, 'CREATED')"
  ).run(id(), order2Id, 119900, rzpOrder2);

  await req("/api/payments/razorpay/verify", {
    method: "POST",
    body: JSON.stringify({
      razorpay_order_id: rzpOrder2,
      razorpay_payment_id: rzpPay2,
      razorpay_signature: signRazorpayPayment(rzpOrder2, rzpPay2),
    }),
  });

  // 50% refund webhook (approx half of 119900 = 59950) + duplicate delivery
  const refundPayload = JSON.stringify({
    event: "refund.processed",
    created_at: 1735600009,
    payload: {
      refund: {
        entity: {
          id: `rfnd_${unique}`,
          payment_id: rzpPay2,
          amount: 59950,
        },
      },
    },
  });
  const rfSig = signWebhook(refundPayload);
  const rf1 = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": rfSig,
      "x-razorpay-event-id": `evt_rf_1_${unique}`,
    },
    body: refundPayload,
  });
  assert.equal(rf1.status, 200);

  // Duplicate refund webhook
  const rf2 = await req("/api/payments/razorpay/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-razorpay-signature": rfSig,
      "x-razorpay-event-id": `evt_rf_2_${unique}`,
    },
    body: refundPayload,
  });
  assert.equal(rf2.status, 200);

  const ledger2 = db.prepare("SELECT * FROM payout_ledger WHERE order_id = ?").all(order2Id);
  assert.equal(ledger2.length, 2); // 1 CREDIT + 1 proportional REVERSAL (not duplicated!)
  const netArtist2 = ledger2.reduce((s, r) => s + r.amount_paise, 0);
  const netFee2 = ledger2.reduce((s, r) => s + r.platform_fee_paise, 0);
  assert.equal(netArtist2, 57200); // half of 114400
  assert.equal(netFee2, 2750); // half of 5500
});
