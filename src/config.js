'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function loadEnvFile() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnvFile();

const isProd = process.env.NODE_ENV === 'production';

// Use explicit secrets from env; in dev/test generate deterministic-per-process fallback only when unset
const ephemeralSecret = (label) => {
  if (isProd) {
    console.warn(`[WARN] ${label} is not set in production! Generating an ephemeral secret (sessions/QR signatures will reset on restart).`);
  }
  return crypto.createHash('sha256').update(`festpass-dev-default:${label}:${process.cwd()}`).digest('hex');
};

const razorpayKeyId = (process.env.RAZORPAY_KEY_ID || '').trim();
const razorpayKeySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
const razorpayWebhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
const hasRealRazorpay = Boolean(razorpayKeyId && razorpayKeySecret);

const config = {
  port: Number.parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  isProd,
  appUrl: process.env.APP_URL || `http://localhost:${process.env.PORT || '3000'}`,
  dbPath: path.resolve(process.cwd(), process.env.DB_PATH || './data/festpass.sqlite'),

  sessionSecret: process.env.SESSION_SECRET || ephemeralSecret('SESSION_SECRET'),
  ticketSigningSecret: process.env.TICKET_SIGNING_SECRET || ephemeralSecret('TICKET_SIGNING_SECRET'),
  sessionTtlMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  sessionCookieName: 'festpass_sid',

  eventSlug: 'aurora-26-headline',
  eventCapacity: Number.parseInt(process.env.EVENT_CAPACITY || '100', 10),
  ticketPricePaise: Number.parseInt(process.env.TICKET_PRICE_PAISE || '19900', 10),
  holdDurationMs: Number.parseInt(process.env.HOLD_DURATION_SECONDS || '300', 10) * 1000,
  maxTicketsPerUser: Number.parseInt(process.env.MAX_TICKETS_PER_USER || '2', 10),
  sweepIntervalMs: 5000,

  razorpay: {
    keyId: razorpayKeyId,
    keySecret: razorpayKeySecret,
    webhookSecret: razorpayWebhookSecret || razorpayKeySecret || 'sandbox-webhook-secret-change-me',
    isLive: hasRealRazorpay,
    mode: hasRealRazorpay ? 'razorpay_test' : 'sandbox_sim',
    sandboxEnabled:
      process.env.ENABLE_SANDBOX_SIMULATOR !== 'false' && !hasRealRazorpay,
    apiBase: 'https://api.razorpay.com/v1',
  },

  seedOrganizer: {
    email: (process.env.ORGANIZER_EMAIL || 'organizer@aurora.edu').toLowerCase().trim(),
    password: process.env.ORGANIZER_PASSWORD || 'Organizer@2026',
    name: process.env.ORGANIZER_NAME || 'Aurora Fest Organizer',
  },
};

module.exports = config;
