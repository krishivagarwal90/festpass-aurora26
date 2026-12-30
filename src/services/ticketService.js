'use strict';

const { getDb, getEvent, withImmediateTx } = require('../db');
const {
  randomToken,
  generateTicketCode,
  signTicketToken,
  verifyTicketTokenFormatAndSignature,
} = require('../crypto');
const { renderQrSvg } = require('../qr');
const { HttpError } = require('../middleware');
const sse = require('../sse');

/**
 * Issues a cryptographically signed QR ticket inside an already-open transaction.
 * Idempotent: returns existing ticket if one already exists for the reservation.
 */
function issueTicketInTx(tx, { reservation, paymentId = null, now = Date.now() }) {
  const existing = tx.prepare('SELECT * FROM tickets WHERE reservation_id = ?').get(reservation.id);
  if (existing) return existing;

  const ticketCode = generateTicketCode();
  const nonce = randomToken(10).replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'QRPASS26';

  const insert = tx.prepare(`
    INSERT INTO tickets (
      ticket_code, reservation_id, event_id, user_id, payment_id,
      seat_number, qr_nonce, qr_token, status, issued_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
  `).run(
    ticketCode,
    reservation.id,
    reservation.event_id,
    reservation.user_id,
    paymentId,
    reservation.seat_number,
    nonce,
    `PENDING.${ticketCode}.${Date.now()}`,
    now
  );

  const ticketId = Number(insert.lastInsertRowid);
  const qrToken = signTicketToken(ticketId, nonce);
  tx.prepare('UPDATE tickets SET qr_token = ? WHERE id = ?').run(qrToken, ticketId);

  return tx.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
}

function getUserTickets(userId, db = getDb()) {
  return db.prepare(`
    SELECT t.*,
           r.code AS reservation_code, r.amount_paise, r.currency, r.confirmed_at,
           e.title AS event_title, e.subtitle AS event_subtitle, e.venue, e.event_date, e.doors_open,
           u.name AS attendee_name, u.email AS attendee_email, u.college_id,
           p.razorpay_payment_id, p.method AS payment_method
    FROM tickets t
    JOIN reservations r ON r.id = t.reservation_id
    JOIN events e ON e.id = t.event_id
    JOIN users u ON u.id = t.user_id
    LEFT JOIN payments p ON p.id = t.payment_id
    WHERE t.user_id = ?
    ORDER BY t.issued_at DESC
  `).all(userId);
}

function getTicketById(ticketId, db = getDb()) {
  return db.prepare(`
    SELECT t.*,
           r.code AS reservation_code, r.amount_paise, r.currency, r.confirmed_at,
           e.title AS event_title, e.subtitle AS event_subtitle, e.venue, e.event_date, e.doors_open,
           u.name AS attendee_name, u.email AS attendee_email, u.phone AS attendee_phone, u.college_id,
           p.razorpay_payment_id, p.razorpay_order_id, p.method AS payment_method,
           org.name AS checked_in_by_name
    FROM tickets t
    JOIN reservations r ON r.id = t.reservation_id
    JOIN events e ON e.id = t.event_id
    JOIN users u ON u.id = t.user_id
    LEFT JOIN payments p ON p.id = t.payment_id
    LEFT JOIN users org ON org.id = t.checked_in_by
    WHERE t.id = ?
  `).get(ticketId);
}

function getTicketQrSvg(ticketId, user, db = getDb()) {
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  if (!ticket) throw new HttpError(404, 'Ticket not found.', 'NOT_FOUND');
  if (user.role !== 'organizer' && ticket.user_id !== user.id) {
    throw new HttpError(403, 'Access denied.', 'FORBIDDEN');
  }
  return renderQrSvg(ticket.qr_token, {
    margin: 4,
    darkColor: '#0D0E12',
    lightColor: '#FFFFFF',
    title: `QR Pass ${ticket.ticket_code} Seat ${ticket.seat_number}`,
  });
}

function writeCheckinLog(tx, { eventId, ticketId = null, scannedToken, result, message, scannedBy, gateLabel, now }) {
  const safeToken = String(scannedToken || '').slice(0, 120);
  tx.prepare(`
    INSERT INTO checkin_logs (
      event_id, ticket_id, scanned_token, result, message, scanned_by, gate_label, scanned_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, ticketId, safeToken, result, message, scannedBy || null, gateLabel || 'Main Gate A', now);
}

/**
 * Validates a scanned QR token (or manual ticket code) and atomically marks it checked in.
 * Handles:
 *  - Tampered/forged signatures (HMAC-SHA256 mismatch)
 *  - Unknown / malformed payloads
 *  - Revoked / refunded tickets
 *  - Duplicate scans & simultaneous two-gate race conditions (atomic conditional UPDATE)
 */
function validateAndCheckIn({ token, organizer, gateLabel = 'Main Gate A', dryRun = false }, db = getDb()) {
  const rawInput = String(token || '').trim();
  const now = Date.now();
  const event = getEvent(db);

  if (!rawInput) {
    throw new HttpError(400, 'Please scan or enter a QR token or ticket code.', 'EMPTY_TOKEN');
  }

  // Allow organizer manual lookup by human-readable ticket code (e.g., AUR26-XXXX-YYYY)
  const isHumanCode = /^AUR26-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(rawInput);

  const outcome = withImmediateTx(db, (tx) => {
    let ticketRow = null;

    if (isHumanCode) {
      ticketRow = tx.prepare(`
        SELECT t.*, u.name AS attendee_name, u.email AS attendee_email, u.college_id,
               org.name AS checked_in_by_name
        FROM tickets t
        JOIN users u ON u.id = t.user_id
        LEFT JOIN users org ON org.id = t.checked_in_by
        WHERE UPPER(t.ticket_code) = UPPER(?)
      `).get(rawInput);

      if (!ticketRow) {
        const msg = `No ticket found matching code ${rawInput.toUpperCase()}.`;
        writeCheckinLog(tx, {
          eventId: event.id, scannedToken: rawInput, result: 'NOT_FOUND',
          message: msg, scannedBy: organizer.id, gateLabel, now,
        });
        return { valid: false, result: 'NOT_FOUND', message: msg };
      }
    } else {
      // Cryptographic verification first
      const sigCheck = verifyTicketTokenFormatAndSignature(rawInput);
      if (!sigCheck.valid) {
        const resultCode = sigCheck.reason === 'INVALID_SIGNATURE' ? 'INVALID_SIGNATURE' : 'MALFORMED_TOKEN';
        const msg = resultCode === 'INVALID_SIGNATURE'
          ? 'SECURITY ALERT: QR signature mismatch — ticket appears tampered or forged.'
          : 'Unrecognized QR format. Not a valid Aurora \'26 pass.';
        writeCheckinLog(tx, {
          eventId: event.id, scannedToken: rawInput, result: resultCode,
          message: msg, scannedBy: organizer.id, gateLabel, now,
        });
        return { valid: false, result: resultCode, message: msg };
      }

      ticketRow = tx.prepare(`
        SELECT t.*, u.name AS attendee_name, u.email AS attendee_email, u.college_id,
               org.name AS checked_in_by_name
        FROM tickets t
        JOIN users u ON u.id = t.user_id
        LEFT JOIN users org ON org.id = t.checked_in_by
        WHERE t.id = ?
      `).get(sigCheck.ticketId);

      if (!ticketRow || ticketRow.qr_nonce !== sigCheck.nonce) {
        const msg = 'Signed ticket record not found or nonce mismatch.';
        writeCheckinLog(tx, {
          eventId: event.id, scannedToken: rawInput, result: 'NOT_FOUND',
          message: msg, scannedBy: organizer.id, gateLabel, now,
        });
        return { valid: false, result: 'NOT_FOUND', message: msg };
      }
    }

    if (ticketRow.event_id !== event.id) {
      const msg = 'This pass belongs to a different event.';
      writeCheckinLog(tx, {
        eventId: event.id, ticketId: ticketRow.id, scannedToken: rawInput,
        result: 'WRONG_EVENT', message: msg, scannedBy: organizer.id, gateLabel, now,
      });
      return { valid: false, result: 'WRONG_EVENT', message: msg, ticket: sanitizeTicketForOrganizer(ticketRow) };
    }

    if (ticketRow.status === 'revoked' || ticketRow.status === 'refunded') {
      const msg = `Entry denied: ticket ${ticketRow.ticket_code} has been ${ticketRow.status}${ticketRow.revoked_reason ? ` (${ticketRow.revoked_reason})` : ''}.`;
      writeCheckinLog(tx, {
        eventId: event.id, ticketId: ticketRow.id, scannedToken: rawInput,
        result: 'REVOKED', message: msg, scannedBy: organizer.id, gateLabel, now,
      });
      return { valid: false, result: 'REVOKED', message: msg, ticket: sanitizeTicketForOrganizer(ticketRow) };
    }

    if (ticketRow.status === 'used' || ticketRow.checked_in_at) {
      const msg = `DUPLICATE SCAN: Already checked in at ${new Date(ticketRow.checked_in_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}${ticketRow.checked_in_by_name ? ` by ${ticketRow.checked_in_by_name}` : ''}.`;
      writeCheckinLog(tx, {
        eventId: event.id, ticketId: ticketRow.id, scannedToken: rawInput,
        result: 'ALREADY_USED', message: msg, scannedBy: organizer.id, gateLabel, now,
      });
      return { valid: false, result: 'ALREADY_USED', message: msg, ticket: sanitizeTicketForOrganizer(ticketRow) };
    }

    if (dryRun) {
      return {
        valid: true,
        result: 'VALID',
        dry_run: true,
        message: `Valid pass for ${ticketRow.attendee_name} (Seat #${ticketRow.seat_number}). Not yet checked in.`,
        ticket: sanitizeTicketForOrganizer(ticketRow),
      };
    }

    // Atomic conditional transition: prevents concurrent gate double-entry
    const info = tx.prepare(`
      UPDATE tickets
      SET status = 'used', checked_in_at = ?, checked_in_by = ?
      WHERE id = ? AND status = 'active' AND checked_in_at IS NULL
    `).run(now, organizer.id, ticketRow.id);

    if (info.changes === 0) {
      const fresh = tx.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketRow.id);
      const msg = 'DUPLICATE SCAN: Ticket was just checked in at another gate.';
      writeCheckinLog(tx, {
        eventId: event.id, ticketId: ticketRow.id, scannedToken: rawInput,
        result: 'ALREADY_USED', message: msg, scannedBy: organizer.id, gateLabel, now,
      });
      return { valid: false, result: 'ALREADY_USED', message: msg, ticket: sanitizeTicketForOrganizer({ ...ticketRow, ...fresh }) };
    }

    const updated = { ...ticketRow, status: 'used', checked_in_at: now, checked_in_by: organizer.id, checked_in_by_name: organizer.name };
    const msg = `ENTRY APPROVED — ${ticketRow.attendee_name} • Seat #${ticketRow.seat_number}`;
    writeCheckinLog(tx, {
      eventId: event.id, ticketId: ticketRow.id, scannedToken: rawInput,
      result: 'VALID', message: msg, scannedBy: organizer.id, gateLabel, now,
    });

    return {
      valid: true,
      result: 'VALID',
      message: msg,
      ticket: sanitizeTicketForOrganizer(updated),
      checked_in_at: now,
    };
  });

  sse.broadcast('activity', {
    type: 'checkin_scan',
    result: outcome.result,
    ticket_code: outcome.ticket?.ticket_code,
    seat_number: outcome.ticket?.seat_number,
    attendee_name: outcome.ticket?.attendee_name,
    message: outcome.message,
    at: now,
  }, { organizerOnly: true });

  return outcome;
}

function sanitizeTicketForOrganizer(t) {
  return {
    id: t.id,
    ticket_code: t.ticket_code,
    seat_number: t.seat_number,
    status: t.status,
    attendee_name: t.attendee_name,
    attendee_email: t.attendee_email,
    college_id: t.college_id,
    issued_at: t.issued_at,
    checked_in_at: t.checked_in_at,
    checked_in_by_name: t.checked_in_by_name,
  };
}

function revokeTicket({ ticketId, reason = 'revoked_by_organizer', markRefunded = false }, db = getDb()) {
  const now = Date.now();
  const nextStatus = markRefunded ? 'refunded' : 'revoked';
  return withImmediateTx(db, (tx) => {
    const ticket = tx.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
    if (!ticket) throw new HttpError(404, 'Ticket not found.', 'NOT_FOUND');
    tx.prepare(`
      UPDATE tickets SET status = ?, revoked_at = ?, revoked_reason = ? WHERE id = ?
    `).run(nextStatus, now, reason, ticketId);
    return tx.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
  });
}

module.exports = {
  issueTicketInTx,
  getUserTickets,
  getTicketById,
  getTicketQrSvg,
  validateAndCheckIn,
  revokeTicket,
};
