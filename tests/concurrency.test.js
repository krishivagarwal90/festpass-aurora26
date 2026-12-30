'use strict';

/**
 * Concurrency Stress Test for FestPass:
 *  1) 50 users simultaneously race for Seat #1 -> strictly 1 wins, 49 rejected.
 *  2) 150 users simultaneously race for 100 total seats -> strictly 100 win, 50 rejected, 0 duplicates.
 *  3) Late payment arriving when all 100 seats are FULL -> auto-refunded, ZERO overbooking!
 *  4) 20 simultaneous gate scans of the same QR pass -> strictly 1 VALID, 19 ALREADY_USED.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDb = path.join(os.tmpdir(), `festpass-stress-${Date.now()}.sqlite`);
process.env.DB_PATH = tmpDb;
process.env.NODE_ENV = 'test';
process.env.EVENT_CAPACITY = '100';
process.env.TICKET_PRICE_PAISE = '19900';
process.env.HOLD_DURATION_SECONDS = '300';
process.env.MAX_TICKETS_PER_USER = '1';
process.env.ENABLE_SANDBOX_SIMULATOR = 'true';

const { initDb, getDb, closeDb } = require('../src/db');
const { hashPassword } = require('../src/crypto');
const { reserveSeat, expireOverdueReservations } = require('../src/services/bookingService');
const { processCapturedPayment } = require('../src/services/paymentService');
const { validateAndCheckIn } = require('../src/services/ticketService');

test.after(() => {
  closeDb();
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(`${tmpDb}${suffix}`); } catch { /* ignore */ }
  }
});

test('Zero overbooking under extreme simultaneous seat contention (150 buyers for 100 seats)', async () => {
  const db = initDb(tmpDb);
  const pwHash = hashPassword('StressTest@123');
  const now = Date.now();

  // Create 150 attendees + 1 organizer
  const insertUser = db.prepare(`
    INSERT INTO users (name, email, password_hash, role, created_at)
    VALUES (?, ?, ?, 'attendee', ?)
  `);
  const userIds = [];
  for (let i = 1; i <= 150; i++) {
    const info = insertUser.run(`User ${i}`, `user${i}@stress.edu`, pwHash, now);
    userIds.push(Number(info.lastInsertRowid));
  }
  const organizer = db.prepare("SELECT * FROM users WHERE role = 'organizer' LIMIT 1").get();

  // Phase 1: 50 users race for Seat #1 simultaneously
  const seat1Attempts = await Promise.allSettled(
    userIds.slice(0, 50).map((uid) => Promise.resolve().then(() => reserveSeat({ userId: uid, preferredSeat: 1 }, db)))
  );
  const seat1Wins = seat1Attempts.filter((r) => r.status === 'fulfilled');
  assert.equal(seat1Wins.length, 1, 'Exactly one user must win Seat #1');

  // Phase 2: All 150 users race for auto-assigned seats (1 already held -> 99 left)
  const remainingAttempts = await Promise.allSettled(
    userIds.map((uid) => Promise.resolve().then(() => reserveSeat({ userId: uid }, db)))
  );
  const newWins = remainingAttempts.filter((r) => r.status === 'fulfilled');
  assert.equal(newWins.length, 99, 'Exactly 99 additional seats must be allocated');

  const activeRows = db.prepare("SELECT seat_number FROM reservations WHERE status IN ('held', 'confirmed')").all();
  assert.equal(activeRows.length, 100, 'Total active seats MUST equal exact capacity of 100');
  assert.equal(new Set(activeRows.map((r) => r.seat_number)).size, 100, 'Every allocated seat must be unique');

  // Confirm all 100 seats with real payment flow
  const allHeld = db.prepare("SELECT * FROM reservations WHERE status = 'held'").all();
  for (let i = 0; i < allHeld.length; i++) {
    db.prepare('UPDATE reservations SET razorpay_order_id = ? WHERE id = ?').run(`order_stress_${i}`, allHeld[i].id);
  }
  const payments = await Promise.all(
    allHeld.map((r, i) =>
      processCapturedPayment({
        orderId: `order_stress_${i}`,
        paymentId: `pay_stress_${i}`,
        amountPaise: 19900,
        currency: 'INR',
        method: 'upi',
        source: 'webhook',
      }, db)
    )
  );
  assert.equal(payments.filter((p) => p.outcome === 'CONFIRMED').length, 100);

  // Phase 3: Late payment arrives for a previously expired reservation when ALL 100 seats are SOLD OUT
  const lateUserId = userIds[149];
  const lateResInfo = db.prepare(`
    INSERT INTO reservations (
      code, event_id, user_id, seat_number, amount_paise, currency, status, razorpay_order_id, created_at, expires_at, released_at, release_reason
    ) VALUES ('RSV-LATE-0001', 1, ?, 1, 19900, 'INR', 'expired', 'order_late_soldout', ?, ?, ?, 'hold_timeout')
  `).run(lateUserId, now - 600000, now - 300000, now - 300000);
  const lateOutcome = await processCapturedPayment({
    orderId: 'order_late_soldout',
    paymentId: 'pay_late_soldout_1',
    amountPaise: 19900,
    currency: 'INR',
    method: 'upi',
    source: 'webhook',
  }, db);
  assert.equal(lateOutcome.outcome, 'SOLD_OUT_AUTO_REFUND');
  assert.equal(lateOutcome.ticket, null);
  assert.equal(lateOutcome.payment.status, 'refunded');
  assert.equal(
    db.prepare("SELECT COUNT(*) AS c FROM tickets WHERE status IN ('active', 'used')").get().c,
    100,
    'Sold-out late payment MUST NOT create ticket #101'
  );

  // Verify reservation ID existed
  assert.ok(lateResInfo.lastInsertRowid);

  // Phase 4: 20 simultaneous gate scans for Ticket #1 -> strictly 1 VALID, 19 ALREADY_USED
  const sampleTicket = db.prepare('SELECT * FROM tickets LIMIT 1').get();
  const scanResults = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      Promise.resolve().then(() =>
        validateAndCheckIn({ token: sampleTicket.qr_token, organizer, gateLabel: `Gate ${i % 3 + 1}` }, db)
      )
    )
  );
  const validScans = scanResults.filter((s) => s.valid);
  const dupScans = scanResults.filter((s) => s.result === 'ALREADY_USED');
  assert.equal(validScans.length, 1, 'Exactly 1 concurrent gate scan must succeed');
  assert.equal(dupScans.length, 19, 'Remaining 19 concurrent gate scans must be rejected as ALREADY_USED');

  // Verify sweeper doesn't touch confirmed reservations
  assert.equal(expireOverdueReservations(db).length, 0);
});
