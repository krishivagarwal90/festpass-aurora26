'use strict';

const config = require('./config');
const { getDb } = require('./db');
const { sha256Hex } = require('./crypto');

class HttpError extends Error {
  constructor(statusCode, message, code = 'ERROR', details = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), geolocation=(), microphone=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://checkout.razorpay.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://cdn.razorpay.com",
      "frame-src https://api.razorpay.com https://checkout.razorpay.com",
      "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function buildSessionCookie(token, maxAgeSeconds = Math.floor(config.sessionTtlMs / 1000)) {
  const parts = [
    `${config.sessionCookieName}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (config.isProd) parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie() {
  const parts = [
    `${config.sessionCookieName}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (config.isProd) parts.push('Secure');
  return parts.join('; ');
}

function readRawBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new HttpError(413, 'Request payload too large', 'PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return { json: {}, raw };
  try {
    const json = JSON.parse(raw.toString('utf8'));
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      throw new HttpError(400, 'Expected a JSON object body', 'INVALID_JSON');
    }
    return { json, raw };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Malformed JSON body', 'INVALID_JSON');
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

// Lightweight in-memory sliding-window rate limiter
const rateBuckets = new Map();

function checkRateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start >= windowMs) {
    bucket = { start: now, count: 1 };
    rateBuckets.set(key, bucket);
    return true;
  }
  bucket.count++;
  if (bucket.count > maxRequests) {
    return false;
  }
  return true;
}

const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets.entries()) {
    if (now - v.start > 120000) rateBuckets.delete(k);
  }
}, 60000);
if (typeof cleanupInterval.unref === 'function') cleanupInterval.unref();

function rateLimit(name, maxRequests, windowMs) {
  return (req, user) => {
    const id = user ? `u:${user.id}` : `ip:${getClientIp(req)}`;
    if (!checkRateLimit(`${name}:${id}`, maxRequests, windowMs)) {
      throw new HttpError(429, 'Too many requests. Please slow down and try again.', 'RATE_LIMITED');
    }
  };
}

function resolveSessionUser(req) {
  const cookies = parseCookies(req.headers.cookie);
  let token = cookies[config.sessionCookieName] || '';

  if (!token) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    }
  }
  if (!token) return null;

  const db = getDb();
  const tokenHash = sha256Hex(token);
  const now = Date.now();
  const row = db.prepare(`
    SELECT u.id, u.name, u.email, u.phone, u.college_id, u.role, u.created_at, s.id AS session_id
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?
  `).get(tokenHash, now);

  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    phone: row.phone,
    college_id: row.college_id,
    role: row.role,
    created_at: row.created_at,
    sessionId: row.session_id,
    tokenHash,
  };
}

function requireAuth(user) {
  if (!user) {
    throw new HttpError(401, 'Please sign in to continue.', 'UNAUTHORIZED');
  }
  return user;
}

function requireOrganizer(user) {
  requireAuth(user);
  if (user.role !== 'organizer') {
    throw new HttpError(403, 'Organizer access required.', 'FORBIDDEN');
  }
  return user;
}

module.exports = {
  HttpError,
  setSecurityHeaders,
  sendJson,
  parseCookies,
  buildSessionCookie,
  clearSessionCookie,
  readRawBody,
  readJsonBody,
  getClientIp,
  rateLimit,
  resolveSessionUser,
  requireAuth,
  requireOrganizer,
};
