'use strict';

const config = require('../config');
const { getDb, getEvent, withImmediateTx } = require('../db');
const razorpay = require('../razorpay');
const { HttpError } = require('../middleware');
const { broadcastAvailability, findNextAvailableSeat, expireOverdueReservations } = require('./bookingService');
const { issueTicketInTx } = require('./ticketService');
const sse = require('../sse');

/**
 * Creates (or returns existing) Razorpay order for an active seat reservation.
 */
async function createPaymentOrder({ reservationId, user }, db = getDb()) {
  expireOverdueReservations(db);

  const row = db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
  if (!row) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
  if (user.role !== 'organizer' && row.user_id !== user.id) {
    throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
  }
  if (row.status === 'confirmed') {
    throw new HttpError(409, 'This reservation is already confirmed.', 'ALREADY_CONFIRMED');
  }
  if (row.status !== 'held') {
    throw new HttpError(
      409,
      `Reservation is ${row.status}. Please reserve an available seat again.`,
      'RESERVATION_NOT_HELD'
    );
  }
  const now = Date.now();
  if (row.expires_at <= now) {
    expireOverdueReservations(db, now);
    throw new HttpError(409, 'Your 5-minute reservation expired. Please reserve a seat again.', 'RESERVATION_EXPIRED');
  }

  // Reuse existing order ID for idempotent retries within the same hold
  if (row.razorpay_order_id) {
    return {
      order_id: row.razorpay_order_id,
      amount_paise: row.amount_paise,
      currency: row.currency,
      key_id: config.razorpay.isLive ? config.razorpay.keyId : 'rzp_test_SANDBOX_SIM',
      mode: config.razorpay.mode,
      expires_at: row.expires_at,
      server_now: now,
      reservation_code: row.code,
      seat_number: row.seat_number,
    };
  }

  const order = await razorpay.createOrder({
    amountPaise: row.amount_paise,
    currency: row.currency,
    receipt: row.code,
    notes: {
      reservation_id: String(row.id),
      reservation_code: row.code,
      user_id: String(row.user_id),
      seat_number: String(row.seat_number),
    },
  });

  withImmediateTx(db, (tx) => {
    const fresh = tx.prepare('SELECT * FROM reservations WHERE id = ?').get(row.id);
    if (!fresh || fresh.status !== 'held') {
      throw new HttpError(409, 'Reservation expired while creating payment order.', 'RESERVATION_EXPIRED');
    }
    if (!fresh.razorpay_order_id) {
      tx.prepare('UPDATE reservations SET razorpay_order_id = ? WHERE id = ?').run(order.id, row.id);
      tx.prepare(`
        INSERT INTO payments (
          reservation_id, user_id, event_id, razorpay_order_id,
          amount_paise, currency, source, status, raw_payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?)
      `).run(
        row.id, row.user_id, row.event_id, order.id,
        row.amount_paise, row.currency,
        config.razorpay.isLive ? 'client_verify' : 'sandbox',
        JSON.stringify(order), now, now
      );
    }
  });

  return {
    order_id: order.id,
    amount_paise: row.amount_paise,
    currency: row.currency,
    key_id: config.razorpay.isLive ? config.razorpay.keyId : 'rzp_test_SANDBOX_SIM',
    mode: config.razorpay.mode,
    expires_at: row.expires_at,
    server_now: Date.now(),
    reservation_code: row.code,
    seat_number: row.seat_number,
  };
}

/**
 * Triggers a refund (real Razorpay API when live, simulated when sandbox) and updates the payment row.
 */
async function executeAutoRefund({ paymentRow, reason }, db = getDb()) {
  try {
    const refund = await razorpay.createRefund({
      paymentId: paymentRow.razorpay_payment_id,
      amountPaise: paymentRow.amount_paise,
      notes: {
        reason,
        reservation_id: String(paymentRow.reservation_id),
      },
    });
    const now = Date.now();
    db.prepare(`
      UPDATE payments
      SET status = 'refunded', refund_id = ?, refund_reason = ?, updated_at = ?
      WHERE id = ?
    `).run(refund.id, reason, now, paymentRow.id);

    sse.broadcast('activity', {
      type: 'payment_refunded',
      payment_id: paymentRow.razorpay_payment_id,
      refund_id: refund.id,
      reason,
      amount_paise: paymentRow.amount_paise,
      simulated: refund.simulated,
      at: now,
    }, { organizerOnly: true });

    return { refunded: true, refund };
  } catch (err) {
    // Keep as refund_pending so organizer can retry from reconciliation panel
    db.prepare(`
      UPDATE payments
      SET refund_reason = ?, error_description = ?, updated_at = ?
      WHERE id = ?
    `).run(reason, `Auto-refund failed: ${err.message}`, Date.now(), paymentRow.id);
    return { refunded: false, error: err.message };
  }
}

/**
 * Core idempotent payment finalization engine shared by:
 *   - Client checkout callback verification
 *   - Razorpay Webhook handler (`payment.captured`, `order.paid`, `payment.failed`)
 *   - Organizer manual reconciliation
 *
 * Guarantees:
 *   - Strictly idempotent per `razorpay_payment_id`
 *   - Server-side amount & currency verification
 *   - Atomic `BEGIN IMMEDIATE` confirmation & QR ticket generation
 *   - Zero overbooking on late payment after expiry (auto-recovers a seat if available; auto-refunds if sold out!)
 *   - Duplicate payment protection (never issues 2 tickets for 1 reservation; auto-refunds extra charge!)
 */
async function processCapturedPayment({
  orderId,
  paymentId,
  amountPaise,
  currency = 'INR',
  method = 'upi',
  source = 'client_verify',
  rawPayload = null,
}, db = getDb()) {
  const now = Date.now();

  const txResult = withImmediateTx(db, (tx) => {
    const reservation = tx.prepare('SELECT * FROM reservations WHERE razorpay_order_id = ?').get(orderId);
    if (!reservation) {
      throw new HttpError(404, `No reservation found for Razorpay order ${orderId}.`, 'ORDER_NOT_FOUND');
    }
    const event = tx.prepare('SELECT * FROM events WHERE id = ?').get(reservation.event_id);

    // 1. Idempotency check on razorpay_payment_id
    const existingByPayment = tx.prepare('SELECT * FROM payments WHERE razorpay_payment_id = ?').get(paymentId);
    if (existingByPayment && existingByPayment.status === 'captured') {
      const existingTicket = tx.prepare('SELECT * FROM tickets WHERE reservation_id = ?').get(reservation.id);
      return {
        outcome: 'ALREADY_PROCESSED',
        idempotent: true,
        reservation,
        payment: existingByPayment,
        ticket: existingTicket,
        needsRefund: false,
      };
    }
    if (existingByPayment && ['refund_pending', 'refunded', 'duplicate_captured', 'amount_mismatch'].includes(existingByPayment.status)) {
      return {
        outcome: existingByPayment.status.toUpperCase(),
        idempotent: true,
        reservation,
        payment: existingByPayment,
        ticket: tx.prepare('SELECT * FROM tickets WHERE reservation_id = ?').get(reservation.id),
        needsRefund: existingByPayment.status === 'refund_pending',
        refundReason: existingByPayment.refund_reason,
      };
    }

    // Helper to record or update payment row cleanly
    const upsertPaymentRow = (status, extra = {}) => {
      if (existingByPayment) {
        tx.prepare(`
          UPDATE payments
          SET status = ?, amount_paise = ?, currency = ?, method = ?, source = ?,
              refund_reason = COALESCE(?, refund_reason),
              error_code = COALESCE(?, error_code),
              error_description = COALESCE(?, error_description),
              raw_payload = ?, updated_at = ?
          WHERE id = ?
        `).run(
          status, amountPaise, currency, method, source,
          extra.refundReason || null, extra.errorCode || null, extra.errorDescription || null,
          rawPayload ? JSON.stringify(rawPayload) : existingByPayment.raw_payload,
          now, existingByPayment.id
        );
        return tx.prepare('SELECT * FROM payments WHERE id = ?').get(existingByPayment.id);
      }

      // Check if there is an initial placeholder 'created' row for this order with NULL payment_id
      const placeholder = tx.prepare(`
        SELECT * FROM payments WHERE razorpay_order_id = ? AND razorpay_payment_id IS NULL ORDER BY id ASC LIMIT 1
      `).get(orderId);

      if (placeholder) {
        tx.prepare(`
          UPDATE payments
          SET razorpay_payment_id = ?, amount_paise = ?, currency = ?, method = ?, source = ?, status = ?,
              refund_reason = ?, error_code = ?, error_description = ?, raw_payload = ?, updated_at = ?
          WHERE id = ?
        `).run(
          paymentId, amountPaise, currency, method, source, status,
          extra.refundReason || null, extra.errorCode || null, extra.errorDescription || null,
          rawPayload ? JSON.stringify(rawPayload) : placeholder.raw_payload,
          now, placeholder.id
        );
        return tx.prepare('SELECT * FROM payments WHERE id = ?').get(placeholder.id);
      }

      const ins = tx.prepare(`
        INSERT INTO payments (
          reservation_id, user_id, event_id, razorpay_order_id, razorpay_payment_id,
          amount_paise, currency, method, source, status, refund_reason, error_code, error_description,
          raw_payload, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reservation.id, reservation.user_id, reservation.event_id, orderId, paymentId,
        amountPaise, currency, method, source, status,
        extra.refundReason || null, extra.errorCode || null, extra.errorDescription || null,
        rawPayload ? JSON.stringify(rawPayload) : null, now, now
      );
      return tx.prepare('SELECT * FROM payments WHERE id = ?').get(ins.lastInsertRowid);
    };

    // 2. Strict server-side amount & currency verification
    if (amountPaise !== reservation.amount_paise || String(currency).toUpperCase() !== reservation.currency) {
      const payment = upsertPaymentRow('amount_mismatch', {
        refundReason: 'amount_or_currency_mismatch',
        errorCode: 'AMOUNT_MISMATCH',
        errorDescription: `Expected ${reservation.amount_paise} ${reservation.currency}, received ${amountPaise} ${currency}.`,
      });
      return {
        outcome: 'AMOUNT_MISMATCH',
        reservation,
        payment,
        ticket: null,
        needsRefund: true,
        refundReason: 'amount_or_currency_mismatch',
      };
    }

    // 3. Duplicate payment check: reservation already confirmed with a DIFFERENT payment_id
    if (reservation.status === 'confirmed') {
      const payment = upsertPaymentRow('duplicate_captured', {
        refundReason: 'duplicate_payment_for_confirmed_booking',
        errorCode: 'DUPLICATE_PAYMENT',
        errorDescription: 'Booking already confirmed with another payment. Automatic refund initiated.',
      });
      const existingTicket = tx.prepare('SELECT * FROM tickets WHERE reservation_id = ?').get(reservation.id);
      return {
        outcome: 'DUPLICATE_PAYMENT_REFUNDED',
        reservation,
        payment,
        ticket: existingTicket,
        needsRefund: true,
        refundReason: 'duplicate_payment_for_confirmed_booking',
      };
    }

    // 4. Happy path: reservation is still actively held
    if (reservation.status === 'held') {
      const payment = upsertPaymentRow('captured');
      tx.prepare(`
        UPDATE reservations
        SET status = 'confirmed', confirmed_at = ?
        WHERE id = ? AND status = 'held'
      `).run(now, reservation.id);
      const updatedRes = tx.prepare('SELECT * FROM reservations WHERE id = ?').get(reservation.id);
      const ticket = issueTicketInTx(tx, { reservation: updatedRes, paymentId: payment.id, now });
      return {
        outcome: 'CONFIRMED',
        reservation: updatedRes,
        payment,
        ticket,
        needsRefund: false,
      };
    }

    // 5. Late payment recovery path (reservation expired or was cancelled before payment captured!)
    // Reclaim any other expired holds first so we check true live capacity
    tx.prepare(`
      UPDATE reservations
      SET status = 'expired', released_at = ?, release_reason = 'hold_timeout'
      WHERE event_id = ? AND status = 'held' AND expires_at <= ?
    `).run(now, event.id, now);

    // Check if the user can still receive a seat: first try original seat, else next free seat
    let recovery = findNextAvailableSeat(tx, event.id, event.capacity, reservation.seat_number);
    let reassigned = false;
    if (!recovery.seat && recovery.preferredTaken && recovery.takenCount < event.capacity) {
      recovery = findNextAvailableSeat(tx, event.id, event.capacity, null);
      reassigned = true;
    }

    if (recovery.seat !== null) {
      // Capacity still exists! Fairly honor the payment without overbooking.
      const payment = upsertPaymentRow('captured');
      const note = reassigned
        ? `Late payment recovered after hold expiry. Original Seat #${reservation.seat_number} was taken; reassigned to Seat #${recovery.seat}.`
        : `Late payment recovered after hold expiry on original Seat #${recovery.seat}.`;

      tx.prepare(`
        UPDATE reservations
        SET seat_number = ?, status = 'confirmed', confirmed_at = ?, notes = ?
        WHERE id = ?
      `).run(recovery.seat, now, note, reservation.id);

      const updatedRes = tx.prepare('SELECT * FROM reservations WHERE id = ?').get(reservation.id);
      const ticket = issueTicketInTx(tx, { reservation: updatedRes, paymentId: payment.id, now });
      return {
        outcome: reassigned ? 'LATE_PAYMENT_RECOVERED_REASSIGNED' : 'LATE_PAYMENT_RECOVERED',
        reservation: updatedRes,
        payment,
        ticket,
        needsRefund: false,
        note,
      };
    }

    // 6. Sold out on late payment -> DO NOT OVERBOOK! Mark for automatic refund.
    const payment = upsertPaymentRow('refund_pending', {
      refundReason: 'late_payment_event_sold_out',
      errorCode: 'SOLD_OUT_AFTER_EXPIRY',
      errorDescription: 'Payment captured after 5-minute hold expired and all 100 seats are now full. Automatic refund initiated.',
    });
    tx.prepare(`
      UPDATE reservations
      SET status = 'expired_refunded', released_at = COALESCE(released_at, ?),
          notes = 'Late payment arrived after all 100 seats filled. Auto-refund queued.'
      WHERE id = ?
    `).run(now, reservation.id);

    const updatedRes = tx.prepare('SELECT * FROM reservations WHERE id = ?').get(reservation.id);
    return {
      outcome: 'SOLD_OUT_AUTO_REFUND',
      reservation: updatedRes,
      payment,
      ticket: null,
      needsRefund: true,
      refundReason: 'late_payment_event_sold_out',
    };
  });

  // Execute Razorpay refund OUTSIDE the SQLite write lock so network latency never blocks bookings!
  let refundInfo = null;
  if (txResult.needsRefund && txResult.payment?.razorpay_payment_id) {
    refundInfo = await executeAutoRefund({
      paymentRow: txResult.payment,
      reason: txResult.refundReason || 'automatic_reversal',
    }, db);
    // Refresh payment row
    txResult.payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(txResult.payment.id);
  }

  broadcastAvailability(db);
  sse.broadcast('activity', {
    type: 'payment_processed',
    outcome: txResult.outcome,
    reservation_code: txResult.reservation.code,
    seat_number: txResult.reservation.seat_number,
    payment_id: paymentId,
    source,
    at: Date.now(),
  }, { organizerOnly: true });

  return {
    ...txResult,
    refund: refundInfo,
  };
}

function recordFailedPayment({ orderId, paymentId, amountPaise = config.ticketPricePaise, currency = 'INR', errorCode, errorDescription, method, source = 'client_verify', rawPayload = null }, db = getDb()) {
  const now = Date.now();
  const result = withImmediateTx(db, (tx) => {
    const reservation = tx.prepare('SELECT * FROM reservations WHERE razorpay_order_id = ?').get(orderId);
    if (!reservation) return null;

    if (paymentId) {
      const existing = tx.prepare('SELECT * FROM payments WHERE razorpay_payment_id = ?').get(paymentId);
      if (existing) {
        if (existing.status === 'captured') return existing;
        tx.prepare(`
          UPDATE payments SET status = 'failed', error_code = ?, error_description = ?, raw_payload = ?, updated_at = ?
          WHERE id = ?
        `).run(errorCode || 'PAYMENT_FAILED', errorDescription || 'Payment failed', rawPayload ? JSON.stringify(rawPayload) : existing.raw_payload, now, existing.id);
        return tx.prepare('SELECT * FROM payments WHERE id = ?').get(existing.id);
      }
    }

    const placeholder = tx.prepare(`
      SELECT * FROM payments WHERE razorpay_order_id = ? AND razorpay_payment_id IS NULL ORDER BY id ASC LIMIT 1
    `).get(orderId);

    if (placeholder && !paymentId) {
      tx.prepare(`
        UPDATE payments SET status = 'failed', error_code = ?, error_description = ?, updated_at = ? WHERE id = ?
      `).run(errorCode || 'PAYMENT_FAILED', errorDescription || 'Payment failed', now, placeholder.id);
      return tx.prepare('SELECT * FROM payments WHERE id = ?').get(placeholder.id);
    }

    const ins = tx.prepare(`
      INSERT INTO payments (
        reservation_id, user_id, event_id, razorpay_order_id, razorpay_payment_id,
        amount_paise, currency, method, source, status, error_code, error_description,
        raw_payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', ?, ?, ?, ?, ?)
    `).run(
      reservation.id, reservation.user_id, reservation.event_id, orderId, paymentId || null,
      amountPaise, currency, method || null, source,
      errorCode || 'PAYMENT_FAILED', errorDescription || 'Payment failed at gateway.',
      rawPayload ? JSON.stringify(rawPayload) : null, now, now
    );
    return tx.prepare('SELECT * FROM payments WHERE id = ?').get(ins.lastInsertRowid);
  });

  if (result) {
    sse.broadcast('activity', {
      type: 'payment_failed',
      order_id: orderId,
      payment_id: paymentId,
      error_description: errorDescription,
      at: now,
    }, { organizerOnly: true });
  }
  return result;
}

/**
 * Verifies Razorpay Checkout client callback signature and finalizes the booking.
 */
async function verifyClientPayment({ reservationId, user, orderId, paymentId, signature, method = 'upi' }, db = getDb()) {
  const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
  if (!reservation) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
  if (user.role !== 'organizer' && reservation.user_id !== user.id) {
    throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
  }
  if (!orderId || !paymentId || !signature) {
    throw new HttpError(400, 'Missing Razorpay payment verification fields.', 'MISSING_FIELDS');
  }
  if (reservation.razorpay_order_id !== orderId) {
    throw new HttpError(400, 'Order ID does not match this reservation.', 'ORDER_MISMATCH');
  }

  // Verify HMAC-SHA256 signature with constant-time compare
  if (!razorpay.verifyCheckoutSignature(orderId, paymentId, signature)) {
    throw new HttpError(400, 'Invalid Razorpay payment signature. Payment not accepted.', 'INVALID_SIGNATURE');
  }

  let amountPaise = reservation.amount_paise;
  let currency = reservation.currency;
  let paymentMethod = method;
  let rawPayload = { order_id: orderId, payment_id: paymentId, verified_via: 'hmac_signature' };

  // When real Razorpay keys are configured, cross-check payment directly with Razorpay REST API
  if (config.razorpay.isLive) {
    const remote = await razorpay.fetchPayment(paymentId);
    if (!remote || remote.order_id !== orderId) {
      throw new HttpError(400, 'Payment does not belong to this Razorpay order.', 'ORDER_MISMATCH');
    }
    if (remote.status !== 'captured' && remote.status !== 'authorized') {
      recordFailedPayment({
        orderId, paymentId, amountPaise: remote.amount, currency: remote.currency,
        errorCode: remote.error_code, errorDescription: remote.error_description,
        method: remote.method, source: 'client_verify', rawPayload: remote,
      }, db);
      throw new HttpError(400, `Payment status is "${remote.status}". Booking not confirmed.`, 'PAYMENT_NOT_CAPTURED');
    }
    amountPaise = remote.amount;
    currency = remote.currency;
    paymentMethod = remote.method || paymentMethod;
    rawPayload = remote;
  }

  return processCapturedPayment({
    orderId,
    paymentId,
    amountPaise,
    currency,
    method: paymentMethod,
    source: config.razorpay.isLive ? 'client_verify' : 'sandbox',
    rawPayload,
  }, db);
}

/**
 * Processes a signed Razorpay webhook event idempotently.
 */
async function processWebhookEvent({ rawBody, signature, eventIdHeader }, db = getDb()) {
  if (!razorpay.verifyWebhookSignature(rawBody, signature)) {
    throw new HttpError(400, 'Invalid X-Razorpay-Signature.', 'INVALID_WEBHOOK_SIGNATURE');
  }

  let payload;
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid webhook JSON payload.', 'INVALID_JSON');
  }

  const eventType = payload.event || 'unknown';
  const paymentEntity = payload?.payload?.payment?.entity || null;
  const orderEntity = payload?.payload?.order?.entity || null;
  const orderId = paymentEntity?.order_id || orderEntity?.id || null;
  const paymentId = paymentEntity?.id || null;

  // Deterministic idempotency key for duplicate webhook deliveries
  const eventKey = eventIdHeader || `${eventType}:${orderId || ''}:${paymentId || ''}:${payload.created_at || ''}`;

  const alreadySeen = db.prepare('SELECT * FROM payment_events WHERE event_key = ?').get(eventKey);
  if (alreadySeen) {
    return { status: 'ignored_duplicate_event', event_key: eventKey, previous_outcome: alreadySeen.outcome };
  }

  let outcome = 'ignored';

  if ((eventType === 'payment.captured' || eventType === 'order.paid') && orderId && paymentId) {
    const result = await processCapturedPayment({
      orderId,
      paymentId,
      amountPaise: paymentEntity?.amount ?? orderEntity?.amount_paid ?? orderEntity?.amount,
      currency: paymentEntity?.currency || orderEntity?.currency || 'INR',
      method: paymentEntity?.method || 'upi',
      source: 'webhook',
      rawPayload: payload,
    }, db);
    outcome = result.outcome;
  } else if (eventType === 'payment.failed' && orderId) {
    recordFailedPayment({
      orderId,
      paymentId,
      amountPaise: paymentEntity?.amount,
      currency: paymentEntity?.currency || 'INR',
      errorCode: paymentEntity?.error_code,
      errorDescription: paymentEntity?.error_description,
      method: paymentEntity?.method,
      source: 'webhook',
      rawPayload: payload,
    }, db);
    outcome = 'PAYMENT_FAILED_RECORDED';
  }

  try {
    db.prepare(`
      INSERT INTO payment_events (
        event_key, event_type, razorpay_order_id, razorpay_payment_id,
        processed_at, outcome, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(eventKey, eventType, orderId, paymentId, Date.now(), outcome, rawBody.toString('utf8'));
  } catch {
    // Race on same eventKey: safe to ignore because payment processing itself is idempotent
  }

  return { status: 'processed', event_key: eventKey, event_type: eventType, outcome };
}

/**
 * Organizer reconciliation tool: queries Razorpay Orders API for any pending/expired order
 * and replays captured payments through the idempotent finalizer.
 */
async function reconcileOrder({ reservationId }, db = getDb()) {
  const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
  if (!reservation) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
  if (!reservation.razorpay_order_id) {
    return { status: 'no_order', message: 'No Razorpay order was created for this reservation.' };
  }

  if (!config.razorpay.isLive) {
    const existing = db.prepare('SELECT * FROM payments WHERE reservation_id = ? ORDER BY updated_at DESC').all(reservation.id);
    return {
      status: 'sandbox_checked',
      message: 'Sandbox mode active: showing local payment ledger state (connect Razorpay Test keys for live API reconciliation).',
      payments: existing,
    };
  }

  const remote = await razorpay.fetchOrderPayments(reservation.razorpay_order_id);
  const items = remote?.items || [];
  const outcomes = [];
  for (const p of items) {
    if (p.status === 'captured') {
      const res = await processCapturedPayment({
        orderId: p.order_id,
        paymentId: p.id,
        amountPaise: p.amount,
        currency: p.currency,
        method: p.method || 'unknown',
        source: 'reconcile',
        rawPayload: p,
      }, db);
      outcomes.push({ payment_id: p.id, outcome: res.outcome });
    } else if (p.status === 'failed') {
      recordFailedPayment({
        orderId: p.order_id,
        paymentId: p.id,
        amountPaise: p.amount,
        currency: p.currency,
        errorCode: p.error_code,
        errorDescription: p.error_description,
        method: p.method,
        source: 'reconcile',
        rawPayload: p,
      }, db);
      outcomes.push({ payment_id: p.id, outcome: 'FAILED_RECORDED' });
    }
  }
  return { status: 'reconciled', checked_count: items.length, outcomes };
}

async function manualRefundPayment({ paymentId, reason = 'organizer_manual_refund' }, db = getDb()) {
  const payment = db.prepare('SELECT * FROM payments WHERE id = ?').get(paymentId);
  if (!payment) throw new HttpError(404, 'Payment record not found.', 'NOT_FOUND');
  if (!payment.razorpay_payment_id) {
    throw new HttpError(400, 'Cannot refund a payment order that was never paid.', 'NO_PAYMENT_ID');
  }
  if (payment.status === 'refunded') {
    return { refunded: true, already_refunded: true, payment };
  }

  const result = await executeAutoRefund({ paymentRow: payment, reason }, db);
  if (!result.refunded) {
    throw new HttpError(502, `Refund failed: ${result.error}`, 'REFUND_FAILED');
  }

  // If this was the primary captured payment for a confirmed ticket, mark ticket as refunded and free the seat
  if (payment.status === 'captured') {
    withImmediateTx(db, (tx) => {
      const ticket = tx.prepare('SELECT * FROM tickets WHERE payment_id = ?').get(payment.id);
      if (ticket) {
        tx.prepare(`
          UPDATE tickets SET status = 'refunded', revoked_at = ?, revoked_reason = ? WHERE id = ?
        `).run(Date.now(), reason, ticket.id);
      }
      tx.prepare(`
        UPDATE reservations SET status = 'expired_refunded', released_at = ?, release_reason = ? WHERE id = ?
      `).run(Date.now(), reason, payment.reservation_id);
    });
    broadcastAvailability(db);
  }

  return {
    refunded: true,
    refund: result.refund,
    payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(payment.id),
  };
}

module.exports = {
  createPaymentOrder,
  verifyClientPayment,
  processCapturedPayment,
  recordFailedPayment,
  processWebhookEvent,
  reconcileOrder,
  manualRefundPayment,
};
