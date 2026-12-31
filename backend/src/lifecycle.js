const crypto = require("crypto");
const { db, id, mapOrder } = require("./db");

const ORDER_STATUSES = [
  "PENDING_PAYMENT",
  "PAID",
  "ACCEPTED",
  "MAKING",
  "DRYING/CURING",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
  "COMPLETED",
  "REJECTED",
  "CANCELLED",
  "REFUNDED",
];

const ACTIVE_WORKFLOW_STATUSES = [
  "PAID",
  "ACCEPTED",
  "MAKING",
  "DRYING/CURING",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
];

const ALLOWED_TRANSITIONS = {
  PENDING_PAYMENT: ["CANCELLED"],
  PAID: ["ACCEPTED", "REJECTED", "CANCELLED", "REFUNDED"],
  ACCEPTED: ["MAKING", "CANCELLED", "REFUNDED"],
  MAKING: ["DRYING/CURING", "CANCELLED", "REFUNDED"],
  "DRYING/CURING": ["PACKED", "CANCELLED", "REFUNDED"],
  PACKED: ["SHIPPED", "REFUNDED"],
  SHIPPED: ["DELIVERED", "REFUNDED"],
  DELIVERED: ["COMPLETED", "REFUNDED"],
  COMPLETED: ["REFUNDED"],
  REJECTED: ["REFUNDED"],
  CANCELLED: ["REFUNDED"],
  REFUNDED: [],
};

function normalizeOrderStatus(status) {
  if (status === "CURING") return "DRYING/CURING";
  if (status === "ADVANCE_PAID") return "PAID";
  return status;
}

function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

function markPaymentPaid(razorpayOrderId, razorpayPaymentId, raw = {}, options = {}) {
  const payment = db.prepare("SELECT * FROM payments WHERE razorpay_order_id = ?").get(razorpayOrderId);
  if (!payment) return null;

  const existingOrder = db.prepare("SELECT * FROM orders WHERE id = ?").get(payment.order_id);
  if (!existingOrder) return null;

  if (payment.status === "PAID") {
    return mapOrder(existingOrder, true, options.artistOptions);
  }

  const order = mapOrder(existingOrder, false);
  const amountPaidPaise = order.amountPaidPaise + payment.amount_paise;
  const remainingPaise = Math.max(0, order.totalPaise - amountPaidPaise);
  const nextStatus = order.status === "PENDING_PAYMENT" ? "PAID" : order.status;
  const share = order.totalPaise > 0 ? payment.amount_paise / order.totalPaise : 0;

  const existingCredits = db
    .prepare(
      `SELECT COALESCE(SUM(amount_paise), 0) AS artistSum,
              COALESCE(SUM(platform_fee_paise), 0) AS feeSum
       FROM payout_ledger
       WHERE order_id = ? AND entry_type = 'CREDIT'`
    )
    .get(order.id);

  const ledgerArtistPaise =
    remainingPaise === 0
      ? Math.max(0, order.artistAmountPaise - existingCredits.artistSum)
      : Math.round(order.artistAmountPaise * share);
  const ledgerFeePaise =
    remainingPaise === 0
      ? Math.max(0, order.platformFeePaise - existingCredits.feeSum)
      : Math.round(order.platformFeePaise * share);

  const transferId =
    options.transferId ||
    raw?.payload?.transfer?.entity?.id ||
    raw?.transfers?.[0]?.id ||
    null;

  const referenceId = `payment:${payment.id}`;

  db.exec("BEGIN IMMEDIATE");
  try {
    // Re-check inside lock for strict concurrency idempotency.
    const lockedPayment = db.prepare("SELECT * FROM payments WHERE id = ?").get(payment.id);
    if (lockedPayment.status === "PAID") {
      db.exec("COMMIT");
      return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id), true, options.artistOptions);
    }

    db.prepare(
      `UPDATE payments
       SET status = 'PAID',
           razorpay_payment_id = COALESCE(?, razorpay_payment_id),
           failure_reason = '',
           raw_json = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(razorpayPaymentId || null, JSON.stringify(raw || {}), payment.id);

    db.prepare(
      `UPDATE orders
       SET amount_paid_paise = ?,
           remaining_paise = ?,
           status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(amountPaidPaise, remainingPaise, nextStatus, order.id);

    const ledgerStatus = nextStatus === "COMPLETED" ? "RELEASABLE" : "RESERVED";
    const ledgerNote = transferId
      ? "Razorpay Route transfer created on hold until order completion"
      : "Commission and payout reserved until order completion";

    db.prepare(
      `INSERT OR IGNORE INTO payout_ledger
       (id, order_id, artist_id, payment_id, entry_type, reference_id, amount_paise, platform_fee_paise, status, transfer_id, note)
       VALUES (?, ?, ?, ?, 'CREDIT', ?, ?, ?, ?, ?, ?)`
    ).run(
      id(),
      order.id,
      order.artistId,
      payment.id,
      referenceId,
      ledgerArtistPaise,
      ledgerFeePaise,
      ledgerStatus,
      transferId,
      ledgerNote
    );

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id), true, options.artistOptions);
}

function markPaymentFailed(razorpayOrderId, reason = "Payment failed", raw = {}) {
  const payment = db.prepare("SELECT * FROM payments WHERE razorpay_order_id = ?").get(razorpayOrderId);
  if (!payment) return null;
  if (payment.status === "PAID") {
    return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(payment.order_id));
  }
  db.prepare(
    `UPDATE payments
     SET status = 'FAILED',
         failure_reason = ?,
         raw_json = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status != 'PAID'`
  ).run(String(reason || "Payment failed"), JSON.stringify(raw || {}), payment.id);
  return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(payment.order_id));
}

function reverseOrderLedgerProportionally({
  orderId,
  refundPaise = null,
  referenceKey,
  targetStatus = "REFUNDED",
  reason = "",
}) {
  const orderRow = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  if (!orderRow) return null;

  const paid = orderRow.amount_paid_paise || 0;
  const alreadyRefunded = orderRow.refunded_paise || 0;
  const refundableRemaining = Math.max(0, paid - alreadyRefunded);
  const actualRefund =
    refundPaise == null ? refundableRemaining : Math.min(refundableRemaining, Math.max(0, Math.round(refundPaise)));

  db.exec("BEGIN IMMEDIATE");
  try {
    if (referenceKey) {
      const existingReversal = db
        .prepare("SELECT id FROM payout_ledger WHERE reference_id = ?")
        .get(referenceKey);
      if (existingReversal) {
        db.exec("COMMIT");
        return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
      }
    }

    if (paid > 0 && actualRefund > 0) {
      const credits = db
        .prepare(
          `SELECT COALESCE(SUM(amount_paise), 0) AS artistSum,
                  COALESCE(SUM(platform_fee_paise), 0) AS feeSum
           FROM payout_ledger
           WHERE order_id = ? AND entry_type = 'CREDIT'`
        )
        .get(orderId);

      const reversals = db
        .prepare(
          `SELECT COALESCE(SUM(ABS(amount_paise)), 0) AS artistRev,
                  COALESCE(SUM(ABS(platform_fee_paise)), 0) AS feeRev
           FROM payout_ledger
           WHERE order_id = ? AND entry_type = 'REVERSAL'`
        )
        .get(orderId);

      const newRefundedPaise = Math.min(paid, alreadyRefunded + actualRefund);
      const ratio = newRefundedPaise / paid;
      const targetReversedArtist = Math.round(credits.artistSum * ratio);
      const targetReversedFee = Math.round(credits.feeSum * ratio);
      const deltaArtist = Math.max(0, targetReversedArtist - reversals.artistRev);
      const deltaFee = Math.max(0, targetReversedFee - reversals.feeRev);

      if (deltaArtist > 0 || deltaFee > 0) {
        const ref = referenceKey || `reversal:${orderId}:${newRefundedPaise}:${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO payout_ledger
           (id, order_id, artist_id, entry_type, reference_id, amount_paise, platform_fee_paise, status, note)
           VALUES (?, ?, ?, 'REVERSAL', ?, ?, ?, 'REVERSED', ?)`
        ).run(
          id(),
          orderId,
          orderRow.artist_id,
          ref,
          -deltaArtist,
          -deltaFee,
          reason || `Proportional reversal for refund of ₹${(actualRefund / 100).toFixed(2)}`
        );
      }

      const isFullRefund = newRefundedPaise >= paid;
      const nextStatus = targetStatus === "REJECTED" || targetStatus === "CANCELLED"
        ? targetStatus
        : isFullRefund
        ? "REFUNDED"
        : orderRow.status;

      db.prepare(
        `UPDATE orders
         SET refunded_paise = ?,
             status = ?,
             refunded_at = CASE WHEN ? > 0 THEN CURRENT_TIMESTAMP ELSE refunded_at END,
             rejected_reason = CASE WHEN ? = 'REJECTED' AND ? != '' THEN ? ELSE rejected_reason END,
             cancelled_reason = CASE WHEN ? = 'CANCELLED' AND ? != '' THEN ? ELSE cancelled_reason END,
             cancelled_at = CASE WHEN ? = 'CANCELLED' THEN CURRENT_TIMESTAMP ELSE cancelled_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        newRefundedPaise,
        nextStatus,
        actualRefund,
        nextStatus,
        reason,
        reason,
        nextStatus,
        reason,
        reason,
        nextStatus,
        orderId
      );

      if (isFullRefund) {
        db.prepare(
          `UPDATE payout_ledger
           SET status = 'REVERSED', updated_at = CURRENT_TIMESTAMP
           WHERE order_id = ? AND entry_type = 'CREDIT' AND status IN ('RESERVED', 'RELEASABLE', 'DUE')`
        ).run(orderId);
      }
    } else {
      db.prepare(
        `UPDATE orders
         SET status = ?,
             rejected_reason = CASE WHEN ? = 'REJECTED' AND ? != '' THEN ? ELSE rejected_reason END,
             cancelled_reason = CASE WHEN ? = 'CANCELLED' AND ? != '' THEN ? ELSE cancelled_reason END,
             cancelled_at = CASE WHEN ? = 'CANCELLED' THEN CURRENT_TIMESTAMP ELSE cancelled_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        targetStatus,
        targetStatus,
        reason,
        reason,
        targetStatus,
        reason,
        reason,
        targetStatus,
        orderId
      );
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
}

async function completeOrderAndReleasePayouts(orderId, razorpayClient) {
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  if (!row) return null;
  if (row.amount_paid_paise <= 0 || row.remaining_paise > 0) {
    const err = new Error("Full order payment must be received before marking the order COMPLETED");
    err.statusCode = 400;
    throw err;
  }

  const routeEnabled = process.env.RAZORPAY_ROUTE_ENABLED === "true";
  const reservedRows = db
    .prepare("SELECT * FROM payout_ledger WHERE order_id = ? AND entry_type = 'CREDIT' AND status = 'RESERVED'")
    .all(orderId);

  // Release any held Razorpay Route transfers before committing COMPLETED state.
  const releasedTransferIds = new Set();
  if (routeEnabled && razorpayClient) {
    for (const ledgerRow of reservedRows) {
      if (ledgerRow.transfer_id) {
        await razorpayClient.transfers.edit(ledgerRow.transfer_id, { on_hold: 0 });
        releasedTransferIds.add(ledgerRow.id);
      }
    }
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE orders
       SET status = 'COMPLETED',
           completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).run(orderId);

    for (const ledgerRow of reservedRows) {
      if (releasedTransferIds.has(ledgerRow.id)) {
        db.prepare(
          `UPDATE payout_ledger
           SET status = 'TRANSFERRED',
               released_at = CURRENT_TIMESTAMP,
               paid_at = CURRENT_TIMESTAMP,
               note = 'Razorpay Route hold released on completion',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(ledgerRow.id);
      } else {
        db.prepare(
          `UPDATE payout_ledger
           SET status = 'RELEASABLE',
               released_at = CURRENT_TIMESTAMP,
               note = 'Order completed — ready for manual artist payout transfer',
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`
        ).run(ledgerRow.id);
      }
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  return mapOrder(db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId));
}

function computeAdminFinancialStats() {
  const artists = db.prepare("SELECT COUNT(*) AS c FROM artist_profiles").get().c;
  const pendingArtists = db
    .prepare("SELECT COUNT(*) AS c FROM artist_profiles WHERE approval_status = 'PENDING'")
    .get().c;
  const ordersCount = db.prepare("SELECT COUNT(*) AS c FROM orders").get().c;
  const collectedPaise = db
    .prepare("SELECT COALESCE(SUM(amount_paise), 0) AS total FROM payments WHERE status = 'PAID'")
    .get().total;

  // Commission earned ONLY from COMPLETED orders (net of any reversals).
  const earnedCommissionPaise = db
    .prepare(
      `SELECT COALESCE(SUM(pl.platform_fee_paise), 0) AS total
       FROM payout_ledger pl
       JOIN orders o ON o.id = pl.order_id
       WHERE o.status = 'COMPLETED'`
    )
    .get().total;

  // Reserved commission from paid active orders not yet COMPLETED.
  const reservedCommissionPaise = db
    .prepare(
      `SELECT COALESCE(SUM(pl.platform_fee_paise), 0) AS total
       FROM payout_ledger pl
       JOIN orders o ON o.id = pl.order_id
       WHERE o.status IN ('PAID', 'ACCEPTED', 'MAKING', 'DRYING/CURING', 'PACKED', 'SHIPPED', 'DELIVERED')`
    )
    .get().total;

  // Completed payouts already paid out to artists (manual transfer or Route released).
  const completedPayoutsPaise = db
    .prepare(
      `SELECT COALESCE(SUM(amount_paise), 0) AS total
       FROM payout_ledger
       WHERE entry_type = 'CREDIT' AND status IN ('PAID_MANUALLY', 'TRANSFERRED')`
    )
    .get().total;

  // Pending payouts = net artist amounts across active + completed orders not yet paid out.
  const pendingPayoutsPaise = db
    .prepare(
      `SELECT COALESCE(SUM(pl.amount_paise), 0) AS total
       FROM payout_ledger pl
       JOIN orders o ON o.id = pl.order_id
       WHERE o.status IN ('PAID', 'ACCEPTED', 'MAKING', 'DRYING/CURING', 'PACKED', 'SHIPPED', 'DELIVERED', 'COMPLETED')
         AND pl.status NOT IN ('PAID_MANUALLY', 'TRANSFERRED')`
    )
    .get().total;

  const releasablePayoutsPaise = db
    .prepare(
      `SELECT COALESCE(SUM(pl.amount_paise), 0) AS total
       FROM payout_ledger pl
       JOIN orders o ON o.id = pl.order_id
       WHERE o.status = 'COMPLETED'
         AND pl.status IN ('RELEASABLE', 'DUE')`
    )
    .get().total;

  return {
    artists,
    pendingArtists,
    orders: ordersCount,
    collectedPaise,
    earnedCommissionPaise,
    reservedCommissionPaise,
    pendingPayoutsPaise,
    releasablePayoutsPaise,
    completedPayoutsPaise,
    // Keep backward-compatible alias equal to earned + reserved or earned? Keep platformFeePaise = earnedCommissionPaise.
    platformFeePaise: earnedCommissionPaise,
  };
}

module.exports = {
  ORDER_STATUSES,
  ACTIVE_WORKFLOW_STATUSES,
  normalizeOrderStatus,
  canTransition,
  markPaymentPaid,
  markPaymentFailed,
  reverseOrderLedgerProportionally,
  completeOrderAndReleasePayouts,
  computeAdminFinancialStats,
};
