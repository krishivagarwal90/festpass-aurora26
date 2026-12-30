'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const { hashPassword } = require('./crypto');

let dbInstance = null;

function ensureDir(filePath) {
  if (filePath === ':memory:') return;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT,
      college_id TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('attendee', 'organizer')) DEFAULT 'attendee',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      user_agent TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      subtitle TEXT,
      description TEXT,
      venue TEXT NOT NULL,
      event_date TEXT NOT NULL,
      doors_open TEXT NOT NULL,
      capacity INTEGER NOT NULL CHECK (capacity > 0),
      price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
      hold_duration_ms INTEGER NOT NULL CHECK (hold_duration_ms > 0),
      max_tickets_per_user INTEGER NOT NULL CHECK (max_tickets_per_user > 0),
      status TEXT NOT NULL CHECK (status IN ('open', 'paused', 'closed')) DEFAULT 'open',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      event_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      seat_number INTEGER NOT NULL CHECK (seat_number >= 1),
      amount_paise INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      status TEXT NOT NULL CHECK (
        status IN ('held', 'confirmed', 'expired', 'cancelled', 'expired_refunded')
      ) DEFAULT 'held',
      razorpay_order_id TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      confirmed_at INTEGER,
      released_at INTEGER,
      release_reason TEXT,
      notes TEXT,
      FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    -- Database-level backstop: a seat cannot simultaneously have two active holds or confirmations
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reservations_active_seat
      ON reservations(event_id, seat_number)
      WHERE status IN ('held', 'confirmed');

    -- Database-level backstop: a user cannot have two active unpaid holds simultaneously
    CREATE UNIQUE INDEX IF NOT EXISTS idx_reservations_one_active_hold_per_user
      ON reservations(event_id, user_id)
      WHERE status = 'held';

    CREATE INDEX IF NOT EXISTS idx_reservations_status_expiry
      ON reservations(status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_reservations_user
      ON reservations(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reservation_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      event_id INTEGER NOT NULL,
      razorpay_order_id TEXT NOT NULL,
      razorpay_payment_id TEXT UNIQUE,
      amount_paise INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      method TEXT,
      source TEXT NOT NULL CHECK (source IN ('client_verify', 'webhook', 'reconcile', 'sandbox')),
      status TEXT NOT NULL CHECK (
        status IN (
          'created',
          'captured',
          'failed',
          'refund_pending',
          'refunded',
          'amount_mismatch',
          'duplicate_captured'
        )
      ),
      refund_id TEXT,
      refund_reason TEXT,
      error_code TEXT,
      error_description TEXT,
      raw_payload TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (reservation_id) REFERENCES reservations(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_payments_order_id ON payments(razorpay_order_id);
    CREATE INDEX IF NOT EXISTS idx_payments_reservation ON payments(reservation_id);
    CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS payment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      event_type TEXT NOT NULL,
      razorpay_order_id TEXT,
      razorpay_payment_id TEXT,
      processed_at INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      payload TEXT
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_code TEXT NOT NULL UNIQUE,
      reservation_id INTEGER NOT NULL UNIQUE,
      event_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      payment_id INTEGER,
      seat_number INTEGER NOT NULL,
      qr_nonce TEXT NOT NULL,
      qr_token TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('active', 'used', 'revoked', 'refunded')) DEFAULT 'active',
      issued_at INTEGER NOT NULL,
      checked_in_at INTEGER,
      checked_in_by INTEGER,
      revoked_at INTEGER,
      revoked_reason TEXT,
      FOREIGN KEY (reservation_id) REFERENCES reservations(id) ON DELETE CASCADE,
      FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE SET NULL,
      FOREIGN KEY (checked_in_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_tickets_active_seat
      ON tickets(event_id, seat_number)
      WHERE status IN ('active', 'used');

    CREATE INDEX IF NOT EXISTS idx_tickets_user ON tickets(user_id, issued_at DESC);

    CREATE TABLE IF NOT EXISTS checkin_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id INTEGER NOT NULL,
      ticket_id INTEGER,
      scanned_token TEXT NOT NULL,
      result TEXT NOT NULL CHECK (
        result IN ('VALID', 'ALREADY_USED', 'INVALID_SIGNATURE', 'MALFORMED_TOKEN', 'NOT_FOUND', 'REVOKED', 'WRONG_EVENT')
      ),
      message TEXT NOT NULL,
      scanned_by INTEGER,
      gate_label TEXT DEFAULT 'Main Gate A',
      scanned_at INTEGER NOT NULL,
      FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
      FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE SET NULL,
      FOREIGN KEY (scanned_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_checkin_logs_time ON checkin_logs(scanned_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
  `);
}

function seedDatabase(db) {
  const now = Date.now();

  // Seed headline event
  const existingEvent = db.prepare('SELECT id FROM events WHERE slug = ?').get(config.eventSlug);
  if (!existingEvent) {
    db.prepare(`
      INSERT INTO events (
        slug, title, subtitle, description, venue, event_date, doors_open,
        capacity, price_paise, hold_duration_ms, max_tickets_per_user, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
    `).run(
      config.eventSlug,
      "AURORA '26 — Headline Night",
      'Annual Cultural Fest • Grand Finale Concert & DJ Set',
      'Experience the biggest night of the year under the open sky at the Main Amphitheatre. Strictly limited to 100 front-block reserved seats with instant QR entry passes, live seat locking, and verified Razorpay checkout.',
      'Central Amphitheatre, North Campus',
      '2027-02-14T18:30:00+05:30',
      '2027-02-14T17:30:00+05:30',
      config.eventCapacity,
      config.ticketPricePaise,
      config.holdDurationMs,
      config.maxTicketsPerUser,
      now
    );
  }

  // Seed organizer account
  const existingOrg = db.prepare('SELECT id FROM users WHERE email = ?').get(config.seedOrganizer.email);
  if (!existingOrg) {
    db.prepare(`
      INSERT INTO users (name, email, phone, college_id, password_hash, role, created_at)
      VALUES (?, ?, ?, ?, ?, 'organizer', ?)
    `).run(
      config.seedOrganizer.name,
      config.seedOrganizer.email,
      '+91 98765 00001',
      'ORG-001',
      hashPassword(config.seedOrganizer.password),
      now
    );
  }

  // Seed one demo attendee account for quick testing
  const demoEmail = 'student@aurora.edu';
  const existingDemo = db.prepare('SELECT id FROM users WHERE email = ?').get(demoEmail);
  if (!existingDemo) {
    db.prepare(`
      INSERT INTO users (name, email, phone, college_id, password_hash, role, created_at)
      VALUES (?, ?, ?, ?, ?, 'attendee', ?)
    `).run(
      'Riya Sharma',
      demoEmail,
      '+91 98765 43210',
      'CS26-1042',
      hashPassword('Student@2026'),
      now
    );
  }
}

function initDb(customPath) {
  const targetPath = customPath || config.dbPath;
  if (dbInstance && !customPath) return dbInstance;

  ensureDir(targetPath);
  const db = new DatabaseSync(targetPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');

  createSchema(db);
  seedDatabase(db);

  if (!customPath) {
    dbInstance = db;
  }
  return db;
}

function getDb() {
  if (!dbInstance) {
    return initDb();
  }
  return dbInstance;
}

/**
 * Executes `fn(db)` inside an atomic SQLite `BEGIN IMMEDIATE` transaction.
 * Acquiring the write lock immediately serializes concurrent seat-capacity checks
 * and prevents overbooking, double check-ins, and duplicate ticket creation.
 */
function withImmediateTx(db, fn) {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (err) {
      if (attempt < maxAttempts && /locked|busy/i.test(err.message)) {
        // Brief busy backoff
        const end = Date.now() + attempt * 15;
        while (Date.now() < end) { /* spin */ }
        continue;
      }
      throw err;
    }
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Already rolled back
      }
      throw err;
    }
  }
}

function getEvent(db = getDb()) {
  return db.prepare('SELECT * FROM events WHERE slug = ?').get(config.eventSlug);
}

function closeDb() {
  if (dbInstance) {
    try { dbInstance.close(); } catch { /* ignore */ }
    dbInstance = null;
  }
}

module.exports = {
  initDb,
  getDb,
  getEvent,
  withImmediateTx,
  closeDb,
};
