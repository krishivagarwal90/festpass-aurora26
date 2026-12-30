'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Isolate test database in OS temp dir before loading app modules
const tmpDb = path.join(os.tmpdir(), `festpass-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`);
process.env.DB_PATH = tmpDb;
process.env.NODE_ENV = 'test';
process.env.EVENT_CAPACITY = '100';
process.env.TICKET_PRICE_PAISE = '19900';
process.env.HOLD_DURATION_SECONDS = '300';
process.env.MAX_TICKETS_PER_USER = '2';
process.env.RAZORPAY_KEY_ID = '';
process.env.RAZORPAY_KEY_SECRET = '';
process.env.ENABLE_SANDBOX_SIMULATOR = 'true';

const { createServer } = require('../src/server');
const { getDb, closeDb } = require('../src/db');
const razorpay = require('../src/razorpay');

let server;
let sweeper;
let baseUrl;

async function req(method, urlPath, { body, cookie, headers = {} } = {}) {
  const hdrs = { ...headers };
  if (cookie) hdrs.Cookie = cookie;
  let payload;
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) {
      payload = body;
    } else {
      hdrs['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers: hdrs, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  const setCookie = res.headers.get('set-cookie');
  const sidCookie = setCookie ? setCookie.split(';')[0] : null;
  return { status: res.status, json, text, cookie: sidCookie, headers: res.headers };
}

test.before(async () => {
  const created = createServer();
  server = created.server;
  sweeper = created.sweeper;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  clearInterval(sweeper);
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${tmpDb}${suffix}`); } catch { /* ignore */ }
  }
});

test('Full lifecycle: Auth, RBAC, booking, hold expiry, Razorpay verify, webhooks, late payment, QR check-in', async () => {
  // 1. Register attendee (attempts privilege escalation with role: 'organizer' -> must be ignored!)
  const regA = await req('POST', '/api/auth/register', {
    body: {
      name: 'Alice Student',
      email: 'alice@test.edu',
      password: 'Password@123',
      college_id: 'CS-101',
      role: 'organizer',
    },
  });
  assert.equal(regA.status, 201);
  assert.equal(regA.json.user.role, 'attendee');
  const aliceCookie = regA.cookie;

  // 2. Organizer routes reject unauthenticated (401) and attendee (403)
  assert.equal((await req('GET', '/api/organizer/overview')).status, 401);
  assert.equal((await req('GET', '/api/organizer/overview', { cookie: aliceCookie })).status, 403);

  // 3. Login as seeded organizer
  const orgLogin = await req('POST', '/api/auth/login', {
    body: { email: 'organizer@aurora.edu', password: 'Organizer@2026' },
  });
  assert.equal(orgLogin.status, 200);
  assert.equal(orgLogin.json.user.role, 'organizer');
  const orgCookie = orgLogin.cookie;

  // 4. Reserve Seat #5 for Alice (ignores client-supplied price!)
  const rsv1 = await req('POST', '/api/reservations', {
    cookie: aliceCookie,
    body: { seat_number: 5, amount_paise: 100 },
  });
  assert.equal(rsv1.status, 201);
  assert.equal(rsv1.json.reservation.seat_number, 5);
  assert.equal(rsv1.json.reservation.amount_paise, 19900);

  // 5. Alice cannot hold a second seat simultaneously
  const dupHold = await req('POST', '/api/reservations', { cookie: aliceCookie, body: {} });
  assert.equal(dupHold.status, 409);
  assert.equal(dupHold.json.code, 'ACTIVE_HOLD_EXISTS');

  // 6. Create Razorpay order and test invalid signature rejection
  const order1 = await req('POST', `/api/reservations/${rsv1.json.reservation.id}/order`, { cookie: aliceCookie });
  assert.equal(order1.status, 200);
  assert.equal(order1.json.amount_paise, 19900);

  const badSig = await req('POST', `/api/reservations/${rsv1.json.reservation.id}/verify-payment`, {
    cookie: aliceCookie,
    body: {
      razorpay_order_id: order1.json.order_id,
      razorpay_payment_id: 'pay_tampered_1',
      razorpay_signature: 'deadbeef'.repeat(8),
    },
  });
  assert.equal(badSig.status, 400);
  assert.equal(badSig.json.code, 'INVALID_SIGNATURE');

  // 7. Complete valid payment via signed checkout verification
  const payId1 = `pay_ok_${crypto.randomBytes(4).toString('hex')}`;
  const validSig = razorpay.signCheckoutSignature(order1.json.order_id, payId1);
  const verified = await req('POST', `/api/reservations/${rsv1.json.reservation.id}/verify-payment`, {
    cookie: aliceCookie,
    body: {
      razorpay_order_id: order1.json.order_id,
      razorpay_payment_id: payId1,
      razorpay_signature: validSig,
      method: 'upi',
    },
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.outcome, 'CONFIRMED');
  const aliceTicket = verified.json.ticket;
  assert.ok(aliceTicket.ticket_code.startsWith('AUR26-'));
  assert.ok(aliceTicket.qr_token.startsWith('FP1.'));

  // 8. QR SVG endpoint works for owner and rejects other users
  const regB = await req('POST', '/api/auth/register', {
    body: { name: 'Bob Student', email: 'bob@test.edu', password: 'Password@123' },
  });
  const bobCookie = regB.cookie;
  const qrOk = await req('GET', `/api/tickets/${aliceTicket.id}/qr.svg`, { cookie: aliceCookie });
  assert.equal(qrOk.status, 200);
  assert.ok(qrOk.text.includes('<svg'));
  const qrForbidden = await req('GET', `/api/tickets/${aliceTicket.id}/qr.svg`, { cookie: bobCookie });
  assert.equal(qrForbidden.status, 403);

  // 9. Duplicate payment webhook for Alice's already-confirmed order -> auto-refunded, no 2nd ticket
  const dupPayBody = Buffer.from(JSON.stringify({
    event: 'payment.captured',
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: {
        entity: {
          id: 'pay_dup_extra_1',
          order_id: order1.json.order_id,
          amount: 19900,
          currency: 'INR',
          method: 'card',
          status: 'captured',
        },
      },
    },
  }));
  const dupWh = await req('POST', '/api/webhooks/razorpay', {
    body: dupPayBody,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': razorpay.signWebhookBody(dupPayBody) },
  });
  assert.equal(dupWh.status, 200);
  assert.equal(dupWh.json.outcome, 'DUPLICATE_PAYMENT_REFUNDED');

  // Replaying exact same webhook event must be ignored idempotently
  const replayWh = await req('POST', '/api/webhooks/razorpay', {
    body: dupPayBody,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': razorpay.signWebhookBody(dupPayBody) },
  });
  assert.equal(replayWh.status, 200);
  assert.equal(replayWh.json.status, 'ignored_duplicate_event');

  // Alice still has ONLY 1 ticket
  const aliceTickets = await req('GET', '/api/tickets/mine', { cookie: aliceCookie });
  assert.equal(aliceTickets.json.tickets.length, 1);

  // 10. Invalid webhook signature rejected
  const badWh = await req('POST', '/api/webhooks/razorpay', {
    body: dupPayBody,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': '0'.repeat(64) },
  });
  assert.equal(badWh.status, 400);

  // 11. Expired hold releases seat automatically
  const bobHold = await req('POST', '/api/reservations', { cookie: bobCookie, body: { seat_number: 10 } });
  assert.equal(bobHold.status, 201);
  const bobOrder = await req('POST', `/api/reservations/${bobHold.json.reservation.id}/order`, { cookie: bobCookie });
  assert.equal(bobOrder.status, 200);
  // Fast-forward expiry in DB
  getDb().prepare('UPDATE reservations SET expires_at = ? WHERE id = ?').run(Date.now() - 5000, bobHold.json.reservation.id);
  const sweep = await req('POST', '/api/organizer/sweep', { cookie: orgCookie });
  assert.equal(sweep.json.expired_count, 1);

  // 12. Late payment arriving after expiry RECOVERS a seat when capacity is available
  const lateBody = Buffer.from(JSON.stringify({
    event: 'payment.captured',
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: {
        entity: {
          id: 'pay_late_bob_1',
          order_id: bobOrder.json.order_id,
          amount: 19900,
          currency: 'INR',
          method: 'upi',
          status: 'captured',
        },
      },
    },
  }));
  const lateWh = await req('POST', '/api/webhooks/razorpay', {
    body: lateBody,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': razorpay.signWebhookBody(lateBody) },
  });
  assert.equal(lateWh.status, 200);
  assert.equal(lateWh.json.outcome, 'LATE_PAYMENT_RECOVERED');

  // 13. Amount mismatch rejected & auto-refunded
  const regC = await req('POST', '/api/auth/register', {
    body: { name: 'Carol Student', email: 'carol@test.edu', password: 'Password@123' },
  });
  const carolHold = await req('POST', '/api/reservations', { cookie: regC.cookie, body: { seat_number: 12 } });
  const carolOrder = await req('POST', `/api/reservations/${carolHold.json.reservation.id}/order`, { cookie: regC.cookie });
  const underpayBody = Buffer.from(JSON.stringify({
    event: 'payment.captured',
    created_at: Math.floor(Date.now() / 1000),
    payload: {
      payment: {
        entity: {
          id: 'pay_underpay_1',
          order_id: carolOrder.json.order_id,
          amount: 1000, // ₹10 instead of ₹199!
          currency: 'INR',
          method: 'upi',
          status: 'captured',
        },
      },
    },
  }));
  const underWh = await req('POST', '/api/webhooks/razorpay', {
    body: underpayBody,
    headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': razorpay.signWebhookBody(underpayBody) },
  });
  assert.equal(underWh.status, 200);
  assert.equal(underWh.json.outcome, 'AMOUNT_MISMATCH');

  // 14. Gate check-in: valid once, duplicate denied, tampered signature denied
  const scan1 = await req('POST', '/api/organizer/checkins/scan', {
    cookie: orgCookie,
    body: { token: aliceTicket.qr_token, gate_label: 'Main Gate A' },
  });
  assert.equal(scan1.status, 200);
  assert.equal(scan1.json.result, 'VALID');

  const scan2 = await req('POST', '/api/organizer/checkins/scan', {
    cookie: orgCookie,
    body: { token: aliceTicket.qr_token, gate_label: 'Main Gate B' },
  });
  assert.equal(scan2.status, 409);
  assert.equal(scan2.json.result, 'ALREADY_USED');

  const scanTampered = await req('POST', '/api/organizer/checkins/scan', {
    cookie: orgCookie,
    body: { token: `${aliceTicket.qr_token.slice(0, -2)}00`, gate_label: 'Main Gate A' },
  });
  assert.equal(scanTampered.status, 409);
  assert.equal(scanTampered.json.result, 'INVALID_SIGNATURE');

  // 15. CSV export works for organizer
  const csv = await req('GET', '/api/organizer/transactions/export.csv', { cookie: orgCookie });
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes('Order ID,Payment ID'));
  assert.ok(csv.text.includes('pay_underpay_1'));
});
