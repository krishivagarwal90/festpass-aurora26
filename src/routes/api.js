'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const { getDb, getEvent } = require('../db');
const {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256Hex,
} = require('../crypto');
const razorpay = require('../razorpay');
const sse = require('../sse');
const {
  HttpError,
  sendJson,
  buildSessionCookie,
  clearSessionCookie,
  readRawBody,
  readJsonBody,
  rateLimit,
  requireAuth,
  requireOrganizer,
} = require('../middleware');
const {
  expireOverdueReservations,
  getAvailabilitySnapshot,
  broadcastAvailability,
  reserveSeat,
  getReservationById,
  getUserReservations,
  releaseReservation,
} = require('../services/bookingService');
const {
  getUserTickets,
  getTicketById,
  getTicketQrSvg,
  validateAndCheckIn,
  revokeTicket,
} = require('../services/ticketService');
const {
  createPaymentOrder,
  verifyClientPayment,
  recordFailedPayment,
  processWebhookEvent,
  reconcileOrder,
  manualRefundPayment,
} = require('../services/paymentService');

const limitAuth = rateLimit('auth', 25, 60 * 1000);
const limitBooking = rateLimit('booking', 30, 60 * 1000);
const limitScan = rateLimit('scan', 120, 60 * 1000);

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone || null,
    college_id: user.college_id || null,
    role: user.role,
    created_at: user.created_at,
  };
}

function createSession(db, userId, req) {
  const token = randomToken(32);
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const expiresAt = now + config.sessionTtlMs;
  const ua = String(req.headers['user-agent'] || '').slice(0, 200);

  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, created_at, expires_at, user_agent)
    VALUES (?, ?, ?, ?, ?)
  `).run(tokenHash, userId, now, expiresAt, ua);

  return token;
}

function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  // Neutralize CSV formula injection (Excel / Google Sheets)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function matchPath(pattern, pathname) {
  const regexParts = pattern.split('/').map((part) => {
    if (part.startsWith(':')) return '([^/]+)';
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  const regex = new RegExp(`^${regexParts.join('/')}$`);
  const match = pathname.match(regex);
  if (!match) return null;
  const params = {};
  const keys = pattern.split('/').filter((p) => p.startsWith(':')).map((p) => p.slice(1));
  keys.forEach((key, idx) => {
    params[key] = decodeURIComponent(match[idx + 1]);
  });
  return params;
}

async function handleApi(req, res, urlObj, user) {
  const { pathname, searchParams } = urlObj;
  const method = req.method.toUpperCase();
  const db = getDb();

  // ---------------- HEALTH & PUBLIC CONFIG ----------------
  if (method === 'GET' && pathname === '/api/health') {
    const event = getEvent(db);
    return sendJson(res, 200, {
      ok: true,
      service: 'festpass',
      timestamp: Date.now(),
      event_open: event?.status === 'open',
      payment_mode: config.razorpay.mode,
    });
  }

  if (method === 'GET' && pathname === '/api/config') {
    return sendJson(res, 200, {
      payment_mode: config.razorpay.mode,
      razorpay_live: config.razorpay.isLive,
      razorpay_key_id: config.razorpay.isLive ? config.razorpay.keyId : null,
      sandbox_enabled: config.razorpay.sandboxEnabled,
      capacity: config.eventCapacity,
      price_paise: config.ticketPricePaise,
      hold_duration_seconds: Math.round(config.holdDurationMs / 1000),
      max_tickets_per_user: config.maxTicketsPerUser,
    });
  }

  // ---------------- AUTH ----------------
  if (method === 'POST' && pathname === '/api/auth/register') {
    limitAuth(req, user);
    const { json } = await readJsonBody(req);
    const name = String(json.name || '').trim();
    const email = String(json.email || '').trim().toLowerCase();
    const password = String(json.password || '');
    const phone = String(json.phone || '').trim() || null;
    const collegeId = String(json.college_id || '').trim() || null;

    if (name.length < 2 || name.length > 80) {
      throw new HttpError(400, 'Please enter your full name (2–80 characters).', 'INVALID_NAME');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HttpError(400, 'Please enter a valid email address.', 'INVALID_EMAIL');
    }
    if (password.length < 8) {
      throw new HttpError(400, 'Password must be at least 8 characters long.', 'WEAK_PASSWORD');
    }
    if (phone && !/^[0-9+\-\s()]{8,20}$/.test(phone)) {
      throw new HttpError(400, 'Please enter a valid phone number.', 'INVALID_PHONE');
    }

    const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
    if (exists) {
      throw new HttpError(409, 'An account with this email already exists. Please sign in.', 'EMAIL_EXISTS');
    }

    // Security: public signup ALWAYS creates an 'attendee' role
    const ins = db.prepare(`
      INSERT INTO users (name, email, phone, college_id, password_hash, role, created_at)
      VALUES (?, ?, ?, ?, ?, 'attendee', ?)
    `).run(name, email, phone, collegeId, hashPassword(password), Date.now());

    const createdUser = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
    const sessionToken = createSession(db, createdUser.id, req);

    return sendJson(
      res,
      201,
      { user: publicUser(createdUser) },
      { 'Set-Cookie': buildSessionCookie(sessionToken) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    limitAuth(req, user);
    const { json } = await readJsonBody(req);
    const email = String(json.email || '').trim().toLowerCase();
    const password = String(json.password || '');

    if (!email || !password) {
      throw new HttpError(400, 'Email and password are required.', 'MISSING_CREDENTIALS');
    }

    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new HttpError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS');
    }

    const sessionToken = createSession(db, row.id, req);
    return sendJson(
      res,
      200,
      { user: publicUser(row) },
      { 'Set-Cookie': buildSessionCookie(sessionToken) }
    );
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    if (user?.tokenHash) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(user.tokenHash);
    }
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    if (!user) return sendJson(res, 200, { user: null });
    return sendJson(res, 200, { user: publicUser(user) });
  }

  // ---------------- EVENT & LIVE STREAM ----------------
  if (method === 'GET' && pathname === '/api/event') {
    const snapshot = getAvailabilitySnapshot(db, user?.id || null);
    return sendJson(res, 200, snapshot);
  }

  if (method === 'GET' && pathname === '/api/events/stream') {
    const isOrganizer = user?.role === 'organizer';
    sse.subscribe(res, { isOrganizer });
    // Send immediate initial snapshot
    const snapshot = getAvailabilitySnapshot(db, null);
    res.write(`event: availability\ndata: ${JSON.stringify(snapshot)}\n\n`);
    return;
  }

  // ---------------- RESERVATIONS ----------------
  if (method === 'POST' && pathname === '/api/reservations') {
    const authUser = requireAuth(user);
    limitBooking(req, authUser);
    const { json } = await readJsonBody(req);
    const { reservation, server_now } = reserveSeat({
      userId: authUser.id,
      preferredSeat: json.seat_number ?? null,
    }, db);
    return sendJson(res, 201, { reservation, server_now });
  }

  if (method === 'GET' && pathname === '/api/reservations/mine') {
    const authUser = requireAuth(user);
    return sendJson(res, 200, {
      server_now: Date.now(),
      reservations: getUserReservations(authUser.id, db),
    });
  }

  let params = matchPath('/api/reservations/:id', pathname);
  if (method === 'GET' && params) {
    const authUser = requireAuth(user);
    const row = getReservationById(Number.parseInt(params.id, 10), db);
    if (!row) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
    if (authUser.role !== 'organizer' && row.user_id !== authUser.id) {
      throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
    }
    const payments = db.prepare(`
      SELECT id, razorpay_order_id, razorpay_payment_id, amount_paise, currency,
             method, source, status, refund_id, refund_reason, error_description, created_at, updated_at
      FROM payments WHERE reservation_id = ? ORDER BY updated_at DESC
    `).all(row.id);
    return sendJson(res, 200, { server_now: Date.now(), reservation: row, payments });
  }

  params = matchPath('/api/reservations/:id/release', pathname);
  if (method === 'POST' && params) {
    const authUser = requireAuth(user);
    const updated = releaseReservation({
      reservationId: Number.parseInt(params.id, 10),
      user: authUser,
      reason: authUser.role === 'organizer' ? 'organizer_released' : 'user_cancelled',
    }, db);
    return sendJson(res, 200, { reservation: updated });
  }

  params = matchPath('/api/reservations/:id/order', pathname);
  if (method === 'POST' && params) {
    const authUser = requireAuth(user);
    limitBooking(req, authUser);
    const order = await createPaymentOrder({
      reservationId: Number.parseInt(params.id, 10),
      user: authUser,
    }, db);
    return sendJson(res, 200, order);
  }

  params = matchPath('/api/reservations/:id/verify-payment', pathname);
  if (method === 'POST' && params) {
    const authUser = requireAuth(user);
    limitBooking(req, authUser);
    const { json } = await readJsonBody(req);
    const result = await verifyClientPayment({
      reservationId: Number.parseInt(params.id, 10),
      user: authUser,
      orderId: json.razorpay_order_id,
      paymentId: json.razorpay_payment_id,
      signature: json.razorpay_signature,
      method: json.method || 'upi',
    }, db);
    return sendJson(res, 200, result);
  }

  params = matchPath('/api/reservations/:id/payment-failed', pathname);
  if (method === 'POST' && params) {
    const authUser = requireAuth(user);
    const { json } = await readJsonBody(req);
    const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(Number.parseInt(params.id, 10));
    if (!reservation) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
    if (authUser.role !== 'organizer' && reservation.user_id !== authUser.id) {
      throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
    }
    const orderId = json.razorpay_order_id || reservation.razorpay_order_id;
    if (orderId) {
      recordFailedPayment({
        orderId,
        paymentId: json.razorpay_payment_id || null,
        errorCode: json.error_code || 'CHECKOUT_FAILED',
        errorDescription: json.error_description || 'Payment failed or cancelled by user.',
        method: json.method || null,
        source: config.razorpay.isLive ? 'client_verify' : 'sandbox',
      }, db);
    }
    return sendJson(res, 200, { ok: true, reservation_status: reservation.status });
  }

  // ---------------- TICKETS ----------------
  if (method === 'GET' && pathname === '/api/tickets/mine') {
    const authUser = requireAuth(user);
    return sendJson(res, 200, { tickets: getUserTickets(authUser.id, db) });
  }

  params = matchPath('/api/tickets/:id/qr.svg', pathname);
  if (method === 'GET' && params) {
    const authUser = requireAuth(user);
    const svg = getTicketQrSvg(Number.parseInt(params.id, 10), authUser, db);
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'private, max-age=3600',
    });
    res.end(svg);
    return;
  }

  params = matchPath('/api/tickets/:id', pathname);
  if (method === 'GET' && params) {
    const authUser = requireAuth(user);
    const ticket = getTicketById(Number.parseInt(params.id, 10), db);
    if (!ticket) throw new HttpError(404, 'Ticket not found.', 'NOT_FOUND');
    if (authUser.role !== 'organizer' && ticket.user_id !== authUser.id) {
      throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
    }
    return sendJson(res, 200, { ticket });
  }

  // ---------------- RAZORPAY WEBHOOK ----------------
  if (method === 'POST' && pathname === '/api/webhooks/razorpay') {
    const rawBody = await readRawBody(req, 2 * 1024 * 1024);
    const signature = req.headers['x-razorpay-signature'];
    const eventIdHeader = req.headers['x-razorpay-event-id'];
    const result = await processWebhookEvent({ rawBody, signature, eventIdHeader }, db);
    return sendJson(res, 200, result);
  }

  // ---------------- SANDBOX SIMULATOR (ONLY WHEN REAL KEYS ARE NOT SET) ----------------
  if (method === 'POST' && pathname === '/api/sandbox/pay') {
    if (!config.razorpay.sandboxEnabled) {
      throw new HttpError(404, 'Sandbox simulator is disabled when live Razorpay Test keys are active.', 'NOT_FOUND');
    }
    const authUser = requireAuth(user);
    const { json } = await readJsonBody(req);
    const reservationId = Number.parseInt(json.reservation_id, 10);
    const scenario = String(json.scenario || 'success');
    const methodUsed = String(json.method || 'upi');

    const reservation = db.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
    if (!reservation) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');
    if (authUser.role !== 'organizer' && reservation.user_id !== authUser.id) {
      throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
    }
    if (!reservation.razorpay_order_id) {
      throw new HttpError(400, 'Create a payment order before simulating payment.', 'ORDER_MISSING');
    }

    const orderId = reservation.razorpay_order_id;
    const paymentId = `pay_sim_${crypto.randomBytes(6).toString('hex')}`;

    if (scenario === 'fail') {
      const failPayload = Buffer.from(JSON.stringify({
        event: 'payment.failed',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: reservation.amount_paise,
              currency: 'INR',
              method: methodUsed,
              status: 'failed',
              error_code: 'BAD_REQUEST_ERROR',
              error_description: 'Simulated bank decline / insufficient funds.',
            },
          },
        },
      }));
      const sig = razorpay.signWebhookBody(failPayload);
      const resFail = await processWebhookEvent({ rawBody: failPayload, signature: sig }, db);
      return sendJson(res, 200, { scenario: 'fail', payment_id: paymentId, webhook: resFail });
    }

    if (scenario === 'webhook_only') {
      const body = Buffer.from(JSON.stringify({
        event: 'payment.captured',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: reservation.amount_paise,
              currency: 'INR',
              method: methodUsed,
              status: 'captured',
            },
          },
        },
      }));
      const sig = razorpay.signWebhookBody(body);
      const webhookRes = await processWebhookEvent({ rawBody: body, signature: sig }, db);
      return sendJson(res, 200, { scenario: 'webhook_only', payment_id: paymentId, webhook: webhookRes });
    }

    if (scenario === 'duplicate_webhook') {
      const body = Buffer.from(JSON.stringify({
        event: 'payment.captured',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: reservation.amount_paise,
              currency: 'INR',
              method: methodUsed,
              status: 'captured',
            },
          },
        },
      }));
      const sig = razorpay.signWebhookBody(body);
      const first = await processWebhookEvent({ rawBody: body, signature: sig }, db);
      const second = await processWebhookEvent({ rawBody: body, signature: sig }, db);
      return sendJson(res, 200, { scenario: 'duplicate_webhook', payment_id: paymentId, first, second });
    }

    if (scenario === 'late_after_expiry') {
      // Force-expire this reservation first to demonstrate late payment recovery/refund!
      db.prepare(`
        UPDATE reservations SET status = 'expired', released_at = ?, release_reason = 'simulated_timeout', expires_at = ?
        WHERE id = ? AND status = 'held'
      `).run(Date.now(), Date.now() - 1000, reservation.id);
      const body = Buffer.from(JSON.stringify({
        event: 'payment.captured',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: reservation.amount_paise,
              currency: 'INR',
              method: methodUsed,
              status: 'captured',
            },
          },
        },
      }));
      const sig = razorpay.signWebhookBody(body);
      const webhookRes = await processWebhookEvent({ rawBody: body, signature: sig }, db);
      return sendJson(res, 200, { scenario: 'late_after_expiry', payment_id: paymentId, webhook: webhookRes });
    }

    if (scenario === 'amount_mismatch') {
      const body = Buffer.from(JSON.stringify({
        event: 'payment.captured',
        created_at: Math.floor(Date.now() / 1000),
        payload: {
          payment: {
            entity: {
              id: paymentId,
              order_id: orderId,
              amount: 1000, // ₹10 instead of ₹199!
              currency: 'INR',
              method: methodUsed,
              status: 'captured',
            },
          },
        },
      }));
      const sig = razorpay.signWebhookBody(body);
      const webhookRes = await processWebhookEvent({ rawBody: body, signature: sig }, db);
      return sendJson(res, 200, { scenario: 'amount_mismatch', payment_id: paymentId, webhook: webhookRes });
    }

    // Default: standard Razorpay checkout success with real HMAC signature returned to client
    const signature = razorpay.signCheckoutSignature(orderId, paymentId);
    return sendJson(res, 200, {
      scenario: 'success',
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      method: methodUsed,
    });
  }

  // ---------------- ORGANIZER ROUTES (RBAC PROTECTED) ----------------
  if (pathname.startsWith('/api/organizer/')) {
    const org = requireOrganizer(user);

    if (method === 'GET' && pathname === '/api/organizer/overview') {
      const snapshot = getAvailabilitySnapshot(db, org.id);
      const revRow = db.prepare(`
        SELECT COALESCE(SUM(amount_paise), 0) AS captured_paise,
               COUNT(*) AS captured_count
        FROM payments WHERE status = 'captured'
      `).get();
      const refundRow = db.prepare(`
        SELECT COALESCE(SUM(amount_paise), 0) AS refunded_paise,
               COUNT(*) AS refunded_count
        FROM payments WHERE status IN ('refunded', 'refund_pending', 'duplicate_captured', 'amount_mismatch')
      `).get();
      const attentionCount = db.prepare(`
        SELECT COUNT(*) AS count FROM payments
        WHERE status IN ('refund_pending', 'amount_mismatch', 'duplicate_captured')
      `).get().count;
      const expiredCount = db.prepare(`
        SELECT COUNT(*) AS count FROM reservations WHERE status IN ('expired', 'expired_refunded')
      `).get().count;
      const failedPayments = db.prepare(`
        SELECT COUNT(*) AS count FROM payments WHERE status = 'failed'
      `).get().count;

      const seatHolders = db.prepare(`
        SELECT r.seat_number, r.status AS reservation_status, r.code AS reservation_code, r.expires_at,
               u.name AS attendee_name, u.email AS attendee_email,
               t.ticket_code, t.status AS ticket_status, t.checked_in_at
        FROM reservations r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN tickets t ON t.reservation_id = r.id
        WHERE r.status IN ('held', 'confirmed')
      `).all();

      const recentActivity = db.prepare(`
        SELECT id, result, message, gate_label, scanned_at FROM checkin_logs ORDER BY scanned_at DESC LIMIT 12
      `).all();

      const alertPayments = db.prepare(`
        SELECT p.*, r.code AS reservation_code, r.seat_number, u.name AS attendee_name, u.email AS attendee_email
        FROM payments p
        JOIN reservations r ON r.id = p.reservation_id
        JOIN users u ON u.id = p.user_id
        WHERE p.status IN ('refund_pending', 'amount_mismatch', 'duplicate_captured', 'refunded')
        ORDER BY p.updated_at DESC LIMIT 20
      `).all();

      return sendJson(res, 200, {
        ...snapshot,
        kpis: {
          ...snapshot.stats,
          revenue_paise: revRow.captured_paise,
          revenue_inr: Math.round(revRow.captured_paise / 100),
          captured_count: revRow.captured_count,
          refunded_paise: refundRow.refunded_paise,
          refunded_count: refundRow.refunded_count,
          attention_count: attentionCount,
          expired_holds: expiredCount,
          failed_payments: failedPayments,
        },
        seat_holders: seatHolders,
        recent_checkins: recentActivity,
        alert_payments: alertPayments,
      });
    }

    if (method === 'GET' && pathname === '/api/organizer/transactions') {
      const statusFilter = (searchParams.get('status') || '').trim();
      const query = (searchParams.get('q') || '').trim().toLowerCase();

      let sql = `
        SELECT p.*, r.code AS reservation_code, r.seat_number, r.status AS reservation_status,
               u.name AS attendee_name, u.email AS attendee_email, u.college_id,
               t.ticket_code, t.status AS ticket_status
        FROM payments p
        JOIN reservations r ON r.id = p.reservation_id
        JOIN users u ON u.id = p.user_id
        LEFT JOIN tickets t ON t.reservation_id = r.id
      `;
      const where = [];
      const args = [];
      if (statusFilter && statusFilter !== 'all') {
        where.push('p.status = ?');
        args.push(statusFilter);
      }
      if (query) {
        where.push(`(
          LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ? OR
          LOWER(r.code) LIKE ? OR LOWER(COALESCE(p.razorpay_order_id, '')) LIKE ? OR
          LOWER(COALESCE(p.razorpay_payment_id, '')) LIKE ? OR LOWER(COALESCE(t.ticket_code, '')) LIKE ?
        )`);
        const like = `%${query}%`;
        args.push(like, like, like, like, like, like);
      }
      if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
      sql += ' ORDER BY p.updated_at DESC LIMIT 250';

      return sendJson(res, 200, { transactions: db.prepare(sql).all(...args) });
    }

    if (method === 'GET' && pathname === '/api/organizer/transactions/export.csv') {
      const rows = db.prepare(`
        SELECT p.razorpay_order_id, p.razorpay_payment_id, r.code AS reservation_code, r.seat_number,
               u.name, u.email, u.college_id, p.amount_paise, p.currency, p.method, p.source,
               p.status, p.refund_id, p.refund_reason, t.ticket_code, t.status AS ticket_status,
               p.created_at, p.updated_at
        FROM payments p
        JOIN reservations r ON r.id = p.reservation_id
        JOIN users u ON u.id = p.user_id
        LEFT JOIN tickets t ON t.reservation_id = r.id
        ORDER BY p.updated_at DESC
      `).all();

      const header = [
        'Order ID', 'Payment ID', 'Reservation Code', 'Seat', 'Attendee', 'Email', 'College ID',
        'Amount (INR)', 'Currency', 'Method', 'Source', 'Status', 'Refund ID', 'Refund Reason',
        'Ticket Code', 'Ticket Status', 'Created At', 'Updated At',
      ].join(',');

      const lines = rows.map((r) => [
        r.razorpay_order_id, r.razorpay_payment_id, r.reservation_code, r.seat_number,
        r.name, r.email, r.college_id, (r.amount_paise / 100).toFixed(2), r.currency, r.method,
        r.source, r.status, r.refund_id, r.refund_reason, r.ticket_code, r.ticket_status,
        new Date(r.created_at).toISOString(), new Date(r.updated_at).toISOString(),
      ].map(csvCell).join(','));

      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="aurora26-transactions.csv"',
        'Cache-Control': 'no-store',
      });
      res.end([header, ...lines].join('\n'));
      return;
    }

    if (method === 'GET' && pathname === '/api/organizer/reservations') {
      expireOverdueReservations(db);
      const statusFilter = (searchParams.get('status') || '').trim();
      let sql = `
        SELECT r.*, u.name AS attendee_name, u.email AS attendee_email, u.phone AS attendee_phone,
               t.id AS ticket_id, t.ticket_code, t.status AS ticket_status, t.checked_in_at
        FROM reservations r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN tickets t ON t.reservation_id = r.id
      `;
      const args = [];
      if (statusFilter && statusFilter !== 'all') {
        sql += ' WHERE r.status = ?';
        args.push(statusFilter);
      }
      sql += ' ORDER BY r.created_at DESC LIMIT 300';
      return sendJson(res, 200, {
        server_now: Date.now(),
        reservations: db.prepare(sql).all(...args),
      });
    }

    if (method === 'GET' && pathname === '/api/organizer/tickets') {
      const q = (searchParams.get('q') || '').trim().toLowerCase();
      let sql = `
        SELECT t.*, u.name AS attendee_name, u.email AS attendee_email, u.college_id,
               r.code AS reservation_code, org.name AS checked_in_by_name
        FROM tickets t
        JOIN users u ON u.id = t.user_id
        JOIN reservations r ON r.id = t.reservation_id
        LEFT JOIN users org ON org.id = t.checked_in_by
      `;
      const args = [];
      if (q) {
        sql += ' WHERE LOWER(t.ticket_code) LIKE ? OR LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ? OR CAST(t.seat_number AS TEXT) = ?';
        const like = `%${q}%`;
        args.push(like, like, like, q);
      }
      sql += ' ORDER BY t.issued_at DESC LIMIT 200';
      return sendJson(res, 200, { tickets: db.prepare(sql).all(...args) });
    }

    if (method === 'GET' && pathname === '/api/organizer/checkins') {
      const logs = db.prepare(`
        SELECT l.*, t.ticket_code, t.seat_number, u.name AS attendee_name, org.name AS scanner_name
        FROM checkin_logs l
        LEFT JOIN tickets t ON t.id = l.ticket_id
        LEFT JOIN users u ON u.id = t.user_id
        LEFT JOIN users org ON org.id = l.scanned_by
        ORDER BY l.scanned_at DESC LIMIT 100
      `).all();
      return sendJson(res, 200, { logs });
    }

    if (method === 'POST' && pathname === '/api/organizer/checkins/scan') {
      limitScan(req, org);
      const { json } = await readJsonBody(req);
      const result = validateAndCheckIn({
        token: json.token,
        organizer: org,
        gateLabel: String(json.gate_label || 'Main Gate A').slice(0, 40),
        dryRun: Boolean(json.dry_run),
      }, db);
      return sendJson(res, result.valid ? 200 : 409, result);
    }

    if (method === 'POST' && pathname === '/api/organizer/sweep') {
      const expired = expireOverdueReservations(db, Date.now());
      return sendJson(res, 200, { expired_count: expired.length, expired });
    }

    params = matchPath('/api/organizer/reservations/:id/release', pathname);
    if (method === 'POST' && params) {
      const updated = releaseReservation({
        reservationId: Number.parseInt(params.id, 10),
        user: org,
        reason: 'organizer_released',
      }, db);
      return sendJson(res, 200, { reservation: updated });
    }

    params = matchPath('/api/organizer/reservations/:id/reconcile', pathname);
    if (method === 'POST' && params) {
      const result = await reconcileOrder({ reservationId: Number.parseInt(params.id, 10) }, db);
      return sendJson(res, 200, result);
    }

    params = matchPath('/api/organizer/payments/:id/refund', pathname);
    if (method === 'POST' && params) {
      const { json } = await readJsonBody(req);
      const result = await manualRefundPayment({
        paymentId: Number.parseInt(params.id, 10),
        reason: String(json.reason || 'organizer_manual_refund').slice(0, 120),
      }, db);
      return sendJson(res, 200, result);
    }

    params = matchPath('/api/organizer/tickets/:id/revoke', pathname);
    if (method === 'POST' && params) {
      const { json } = await readJsonBody(req);
      const ticket = revokeTicket({
        ticketId: Number.parseInt(params.id, 10),
        reason: String(json.reason || 'revoked_by_organizer').slice(0, 120),
        markRefunded: Boolean(json.mark_refunded),
      }, db);
      broadcastAvailability(db);
      return sendJson(res, 200, { ticket });
    }

    if (method === 'POST' && pathname === '/api/organizer/event/status') {
      const { json } = await readJsonBody(req);
      const status = String(json.status || '');
      if (!['open', 'paused', 'closed'].includes(status)) {
        throw new HttpError(400, 'Status must be open, paused, or closed.', 'INVALID_STATUS');
      }
      const event = getEvent(db);
      db.prepare('UPDATE events SET status = ? WHERE id = ?').run(status, event.id);
      broadcastAvailability(db);
      return sendJson(res, 200, { status });
    }
  }

  throw new HttpError(404, `API endpoint not found: ${method} ${pathname}`, 'NOT_FOUND');
}

module.exports = { handleApi };
