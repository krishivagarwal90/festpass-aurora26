'use strict';

const { getDb, getEvent, withImmediateTx } = require('../db');
const { generateReservationCode } = require('../crypto');
const { HttpError } = require('../middleware');
const sse = require('../sse');

/**
 * Lazily expires overdue holds and releases their seats back into the pool.
 * Safe to call frequently (before every capacity read / reservation write AND on a timer).
 */
function expireOverdueReservations(db = getDb(), now = Date.now()) {
  const result = withImmediateTx(db, (tx) => {
    const expired = tx.prepare(`
      SELECT id, code, event_id, user_id, seat_number
      FROM reservations
      WHERE status = 'held' AND expires_at <= ?
    `).all(now);

    if (expired.length === 0) return [];

    const updateStmt = tx.prepare(`
      UPDATE reservations
      SET status = 'expired', released_at = ?, release_reason = 'hold_timeout'
      WHERE id = ? AND status = 'held' AND expires_at <= ?
    `);

    const changed = [];
    for (const r of expired) {
      const info = updateStmt.run(now, r.id, now);
      if (info.changes > 0) changed.push(r);
    }

    // Also prune expired sessions opportunistically
    tx.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
    return changed;
  });

  if (result.length > 0) {
    broadcastAvailability(db);
    sse.broadcast('activity', {
      type: 'reservations_expired',
      count: result.length,
      seats: result.map((r) => r.seat_number),
      at: now,
    }, { organizerOnly: true });
  }
  return result;
}

/**
 * Returns authoritative event metadata + real-time seat breakdown + 100-seat visual map.
 */
function getAvailabilitySnapshot(db = getDb(), viewerUserId = null) {
  const now = Date.now();
  // Always expire overdue holds first so counts are 100% accurate
  expireOverdueReservations(db, now);

  const event = getEvent(db);
  if (!event) throw new HttpError(404, 'Event not found', 'EVENT_NOT_FOUND');

  const activeRows = db.prepare(`
    SELECT id, seat_number, status, user_id, expires_at
    FROM reservations
    WHERE event_id = ? AND status IN ('held', 'confirmed')
  `).all(event.id);

  const seatMap = new Map();
  let confirmed = 0;
  let held = 0;

  for (const row of activeRows) {
    seatMap.set(row.seat_number, row);
    if (row.status === 'confirmed') confirmed++;
    else if (row.status === 'held') held++;
  }

  const available = Math.max(0, event.capacity - confirmed - held);
  const seats = [];
  for (let s = 1; s <= event.capacity; s++) {
    const r = seatMap.get(s);
    if (!r) {
      seats.push({ number: s, status: 'available' });
    } else if (r.status === 'confirmed') {
      seats.push({
        number: s,
        status: viewerUserId && r.user_id === viewerUserId ? 'mine_confirmed' : 'confirmed',
      });
    } else {
      seats.push({
        number: s,
        status: viewerUserId && r.user_id === viewerUserId ? 'mine_held' : 'held',
        expires_at: viewerUserId && r.user_id === viewerUserId ? r.expires_at : undefined,
      });
    }
  }

  const checkedInCount = db.prepare(`
    SELECT COUNT(*) AS count FROM tickets WHERE event_id = ? AND status = 'used'
  `).get(event.id).count;

  return {
    server_now: now,
    event: {
      id: event.id,
      slug: event.slug,
      title: event.title,
      subtitle: event.subtitle,
      description: event.description,
      venue: event.venue,
      event_date: event.event_date,
      doors_open: event.doors_open,
      capacity: event.capacity,
      price_paise: event.price_paise,
      price_inr: Math.round(event.price_paise / 100),
      hold_duration_ms: event.hold_duration_ms,
      hold_duration_seconds: Math.round(event.hold_duration_ms / 1000),
      max_tickets_per_user: event.max_tickets_per_user,
      status: event.status,
    },
    stats: {
      capacity: event.capacity,
      confirmed,
      held,
      available,
      checked_in: checkedInCount,
      sold_out: available === 0,
    },
    seats,
  };
}

function broadcastAvailability(db = getDb()) {
  try {
    // Public broadcast excludes per-user seat ownership flags
    const snapshot = getAvailabilitySnapshotNoSweep(db);
    sse.broadcast('availability', snapshot);
  } catch {
    // Non-fatal
  }
}

function getAvailabilitySnapshotNoSweep(db = getDb()) {
  const now = Date.now();
  const event = getEvent(db);
  const activeRows = db.prepare(`
    SELECT seat_number, status
    FROM reservations
    WHERE event_id = ? AND (status = 'confirmed' OR (status = 'held' AND expires_at > ?))
  `).all(event.id, now);

  const seatStatus = new Map();
  let confirmed = 0;
  let held = 0;
  for (const r of activeRows) {
    seatStatus.set(r.seat_number, r.status);
    if (r.status === 'confirmed') confirmed++;
    else held++;
  }
  const seats = [];
  for (let s = 1; s <= event.capacity; s++) {
    seats.push({ number: s, status: seatStatus.get(s) || 'available' });
  }
  const checkedInCount = db.prepare(`
    SELECT COUNT(*) AS count FROM tickets WHERE event_id = ? AND status = 'used'
  `).get(event.id).count;

  return {
    server_now: now,
    stats: {
      capacity: event.capacity,
      confirmed,
      held,
      available: Math.max(0, event.capacity - confirmed - held),
      checked_in: checkedInCount,
      sold_out: event.capacity - confirmed - held <= 0,
    },
    seats,
  };
}

/**
 * Finds the lowest available seat number inside an active transaction.
 */
function findNextAvailableSeat(tx, eventId, capacity, preferredSeat = null) {
  const takenRows = tx.prepare(`
    SELECT seat_number FROM reservations
    WHERE event_id = ? AND status IN ('held', 'confirmed')
  `).all(eventId);
  const taken = new Set(takenRows.map((r) => r.seat_number));

  if (preferredSeat !== null && preferredSeat !== undefined) {
    if (preferredSeat < 1 || preferredSeat > capacity) {
      throw new HttpError(400, `Seat number must be between 1 and ${capacity}.`, 'INVALID_SEAT');
    }
    if (taken.has(preferredSeat)) {
      return { seat: null, takenCount: taken.size, preferredTaken: true };
    }
    return { seat: preferredSeat, takenCount: taken.size, preferredTaken: false };
  }

  for (let s = 1; s <= capacity; s++) {
    if (!taken.has(s)) return { seat: s, takenCount: taken.size, preferredTaken: false };
  }
  return { seat: null, takenCount: taken.size, preferredTaken: false };
}

/**
 * Atomically reserves 1 seat for `userId` with a 5-minute hold.
 * Uses SQLite `BEGIN IMMEDIATE` + unique partial indexes to strictly guarantee zero overbooking.
 */
function reserveSeat({ userId, preferredSeat = null }, db = getDb()) {
  const now = Date.now();
  const reservation = withImmediateTx(db, (tx) => {
    const event = getEvent(tx);
    if (!event) throw new HttpError(404, 'Event not found', 'EVENT_NOT_FOUND');
    if (event.status !== 'open') {
      throw new HttpError(409, 'Booking is currently paused for this event.', 'BOOKING_PAUSED');
    }

    // 1. Reclaim any expired holds inside the exact same write lock
    tx.prepare(`
      UPDATE reservations
      SET status = 'expired', released_at = ?, release_reason = 'hold_timeout'
      WHERE event_id = ? AND status = 'held' AND expires_at <= ?
    `).run(now, event.id, now);

    // 2. Check if user already has an active hold
    const existingHold = tx.prepare(`
      SELECT * FROM reservations
      WHERE event_id = ? AND user_id = ? AND status = 'held'
    `).get(event.id, userId);

    if (existingHold) {
      throw new HttpError(
        409,
        `You already have an active hold on Seat #${existingHold.seat_number}. Complete or release it first.`,
        'ACTIVE_HOLD_EXISTS',
        { reservation_id: existingHold.id, seat_number: existingHold.seat_number, expires_at: existingHold.expires_at }
      );
    }

    // 3. Enforce per-user fair ticket limit
    const userTicketCount = tx.prepare(`
      SELECT COUNT(*) AS count FROM tickets
      WHERE event_id = ? AND user_id = ? AND status IN ('active', 'used')
    `).get(event.id, userId).count;

    if (userTicketCount >= event.max_tickets_per_user) {
      throw new HttpError(
        409,
        `Fair-booking limit reached: max ${event.max_tickets_per_user} ticket${event.max_tickets_per_user === 1 ? '' : 's'} per account.`,
        'TICKET_LIMIT_REACHED'
      );
    }

    // 4. Parse optional preferred seat
    let parsedSeat = null;
    if (preferredSeat !== null && preferredSeat !== undefined && preferredSeat !== '') {
      parsedSeat = Number.parseInt(String(preferredSeat), 10);
      if (!Number.isFinite(parsedSeat) || parsedSeat < 1 || parsedSeat > event.capacity) {
        throw new HttpError(400, `Seat number must be between 1 and ${event.capacity}.`, 'INVALID_SEAT');
      }
    }

    // 5. Find seat atomically inside the lock
    const { seat, takenCount, preferredTaken } = findNextAvailableSeat(tx, event.id, event.capacity, parsedSeat);
    if (takenCount >= event.capacity || (seat === null && !preferredTaken)) {
      throw new HttpError(
        409,
        'All 100 seats are currently reserved or sold out. Check back in a moment in case an unpaid hold expires.',
        'SOLD_OUT'
      );
    }
    if (preferredTaken) {
      throw new HttpError(
        409,
        `Seat #${parsedSeat} was just taken. Please pick another seat or use auto-assign.`,
        'SEAT_UNAVAILABLE'
      );
    }

    // 6. Insert the hold with authoritative server-side price and expiry
    const expiresAt = now + event.hold_duration_ms;
    const code = generateReservationCode();
    const info = tx.prepare(`
      INSERT INTO reservations (
        code, event_id, user_id, seat_number, amount_paise, currency,
        status, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, 'INR', 'held', ?, ?)
    `).run(code, event.id, userId, seat, event.price_paise, now, expiresAt);

    return tx.prepare('SELECT * FROM reservations WHERE id = ?').get(info.lastInsertRowid);
  });

  broadcastAvailability(db);
  sse.broadcast('activity', {
    type: 'seat_held',
    reservation_code: reservation.code,
    seat_number: reservation.seat_number,
    expires_at: reservation.expires_at,
    at: now,
  }, { organizerOnly: true });

  return { reservation, server_now: now };
}

function getReservationById(id, db = getDb()) {
  expireOverdueReservations(db);
  return db.prepare(`
    SELECT r.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone,
           t.id AS ticket_id, t.ticket_code, t.status AS ticket_status
    FROM reservations r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN tickets t ON t.reservation_id = r.id
    WHERE r.id = ?
  `).get(id);
}

function getUserReservations(userId, db = getDb()) {
  expireOverdueReservations(db);
  return db.prepare(`
    SELECT r.*,
           t.id AS ticket_id, t.ticket_code, t.status AS ticket_status, t.checked_in_at,
           (SELECT p.status FROM payments p WHERE p.reservation_id = r.id ORDER BY p.updated_at DESC LIMIT 1) AS latest_payment_status,
           (SELECT p.refund_id FROM payments p WHERE p.reservation_id = r.id AND p.refund_id IS NOT NULL ORDER BY p.updated_at DESC LIMIT 1) AS refund_id
    FROM reservations r
    LEFT JOIN tickets t ON t.reservation_id = r.id
    WHERE r.user_id = ?
    ORDER BY r.created_at DESC
  `).all(userId);
}

function releaseReservation({ reservationId, user, reason = 'user_cancelled' }, db = getDb()) {
  const now = Date.now();
  const updated = withImmediateTx(db, (tx) => {
    const row = tx.prepare('SELECT * FROM reservations WHERE id = ?').get(reservationId);
    if (!row) throw new HttpError(404, 'Reservation not found.', 'NOT_FOUND');

    if (user.role !== 'organizer' && row.user_id !== user.id) {
      throw new HttpError(403, 'You cannot cancel another user’s reservation.', 'FORBIDDEN');
    }
    if (row.status === 'confirmed') {
      throw new HttpError(409, 'Confirmed bookings cannot be released as holds. Contact organizer for refunds.', 'ALREADY_CONFIRMED');
    }
    if (row.status !== 'held') {
      return row; // Already released/expired (idempotent)
    }

    const nextStatus = reason === 'organizer_released' ? 'cancelled' : 'cancelled';
    tx.prepare(`
      UPDATE reservations
      SET status = ?, released_at = ?, release_reason = ?
      WHERE id = ? AND status = 'held'
    `).run(nextStatus, now, reason, row.id);

    return tx.prepare('SELECT * FROM reservations WHERE id = ?').get(row.id);
  });

  broadcastAvailability(db);
  sse.broadcast('activity', {
    type: 'seat_released',
    reservation_code: updated.code,
    seat_number: updated.seat_number,
    reason,
    at: now,
  }, { organizerOnly: true });

  return updated;
}

module.exports = {
  expireOverdueReservations,
  getAvailabilitySnapshot,
  broadcastAvailability,
  findNextAvailableSeat,
  reserveSeat,
  getReservationById,
  getUserReservations,
  releaseReservation,
};
