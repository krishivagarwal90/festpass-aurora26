'use strict';

const crypto = require('node:crypto');
const config = require('./config');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64, SCRYPT_PARAMS).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length, SCRYPT_PARAMS);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

function hmacSha256Hex(message, secret) {
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0) return false;
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function generateReservationCode() {
  const c = randomCode(8);
  return `RSV-${c.slice(0, 4)}-${c.slice(4)}`;
}

function generateTicketCode() {
  const c = randomCode(8);
  return `AUR26-${c.slice(0, 4)}-${c.slice(4)}`;
}

/**
 * Generates a compact, tamper-evident QR ticket token:
 *   FP1.<ticketId>.<nonce>.<sig>
 * where <sig> is the first 24 hex chars (96 bits) of HMAC-SHA256(payload, TICKET_SIGNING_SECRET).
 */
function signTicketToken(ticketId, nonce) {
  const payload = `FP1.${ticketId}.${nonce}`;
  const sig = hmacSha256Hex(payload, config.ticketSigningSecret).slice(0, 24);
  return `${payload}.${sig}`;
}

function verifyTicketTokenFormatAndSignature(rawToken) {
  if (typeof rawToken !== 'string') return { valid: false, reason: 'EMPTY_TOKEN' };
  const token = rawToken.trim();
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'FP1') {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const [, ticketIdStr, nonce, providedSig] = parts;
  if (!/^\d+$/.test(ticketIdStr) || !/^[A-Za-z0-9_-]{6,32}$/.test(nonce) || !/^[a-f0-9]{24}$/.test(providedSig)) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  const payload = `FP1.${ticketIdStr}.${nonce}`;
  const expectedSig = hmacSha256Hex(payload, config.ticketSigningSecret).slice(0, 24);
  if (!safeEqualHex(providedSig, expectedSig)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  return {
    valid: true,
    ticketId: Number.parseInt(ticketIdStr, 10),
    nonce,
    token,
  };
}

module.exports = {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256Hex,
  hmacSha256Hex,
  safeEqualHex,
  generateReservationCode,
  generateTicketCode,
  signTicketToken,
  verifyTicketTokenFormatAndSignature,
};
