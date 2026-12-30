'use strict';

const crypto = require('node:crypto');
const config = require('./config');
const { hmacSha256Hex, safeEqualHex } = require('./crypto');

function authHeader() {
  const token = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString('base64');
  return `Basic ${token}`;
}

async function razorpayRequest(method, apiPath, body) {
  const url = `${config.razorpay.apiBase}${apiPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const errMsg = json?.error?.description || json?.error?.code || `Razorpay API error (${res.status})`;
    const err = new Error(errMsg);
    err.statusCode = res.status;
    err.details = json;
    throw err;
  }
  return json;
}

/**
 * Creates a Razorpay order (real Test Mode API if configured, otherwise sandbox simulation).
 */
async function createOrder({ amountPaise, currency = 'INR', receipt, notes = {} }) {
  if (config.razorpay.isLive) {
    const order = await razorpayRequest('POST', '/orders', {
      amount: amountPaise,
      currency,
      receipt,
      notes,
    });
    return { ...order, mode: 'razorpay_test' };
  }

  const orderId = `order_sim_${crypto.randomBytes(7).toString('hex')}`;
  return {
    id: orderId,
    entity: 'order',
    amount: amountPaise,
    amount_paid: 0,
    amount_due: amountPaise,
    currency,
    receipt,
    status: 'created',
    notes,
    created_at: Math.floor(Date.now() / 1000),
    mode: 'sandbox_sim',
  };
}

/**
 * Fetches a payment entity from Razorpay to independently verify status, amount, and order binding.
 */
async function fetchPayment(paymentId) {
  if (!config.razorpay.isLive) return null;
  return razorpayRequest('GET', `/payments/${encodeURIComponent(paymentId)}`);
}

/**
 * Fetches all payments associated with a Razorpay order (for organizer reconciliation).
 */
async function fetchOrderPayments(orderId) {
  if (!config.razorpay.isLive) return null;
  return razorpayRequest('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
}

/**
 * Initiates a full refund via Razorpay API (or simulated refund record in sandbox mode).
 */
async function createRefund({ paymentId, amountPaise, notes = {}, speed = 'normal' }) {
  if (config.razorpay.isLive && paymentId && !paymentId.startsWith('pay_sim_')) {
    const refund = await razorpayRequest('POST', `/payments/${encodeURIComponent(paymentId)}/refund`, {
      amount: amountPaise,
      speed,
      notes,
    });
    return { ...refund, simulated: false };
  }

  return {
    id: `rfnd_sim_${crypto.randomBytes(7).toString('hex')}`,
    entity: 'refund',
    amount: amountPaise,
    currency: 'INR',
    payment_id: paymentId,
    status: 'processed',
    notes,
    created_at: Math.floor(Date.now() / 1000),
    simulated: true,
  };
}

/**
 * Secret used for verifying Razorpay Checkout callback HMAC-SHA256 signature.
 * In sandbox mode we still verify a real HMAC using the server's internal secret.
 */
function checkoutSigningSecret() {
  return config.razorpay.isLive
    ? config.razorpay.keySecret
    : `${config.sessionSecret}:sandbox-checkout`;
}

function signCheckoutSignature(orderId, paymentId) {
  return hmacSha256Hex(`${orderId}|${paymentId}`, checkoutSigningSecret());
}

function verifyCheckoutSignature(orderId, paymentId, signature) {
  if (!orderId || !paymentId || !signature) return false;
  const expected = signCheckoutSignature(orderId, paymentId);
  return safeEqualHex(expected, String(signature).trim());
}

function signWebhookBody(rawBodyBuffer) {
  return hmacSha256Hex(rawBodyBuffer, config.razorpay.webhookSecret);
}

function verifyWebhookSignature(rawBodyBuffer, signature) {
  if (!rawBodyBuffer || !signature) return false;
  const expected = signWebhookBody(rawBodyBuffer);
  return safeEqualHex(expected, String(signature).trim());
}

module.exports = {
  createOrder,
  fetchPayment,
  fetchOrderPayments,
  createRefund,
  signCheckoutSignature,
  verifyCheckoutSignature,
  signWebhookBody,
  verifyWebhookSignature,
};
