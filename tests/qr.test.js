'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeQrMatrix, renderQrSvg } = require('../src/qr');
const { signTicketToken, verifyTicketTokenFormatAndSignature } = require('../src/crypto');

function assertFinderAt(modules, topR, leftC) {
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const expected = isBorder || isCenter ? 1 : 0;
      assert.equal(
        modules[topR + dr][leftC + dc],
        expected,
        `Finder mismatch at (${topR + dr}, ${leftC + dc})`
      );
    }
  }
}

test('QR encoder produces valid ISO/IEC 18004 structural invariants for signed ticket tokens', () => {
  const token = signTicketToken(42, 'AbCd1234EfGh');
  const qr = encodeQrMatrix(token);

  assert.ok(qr.version >= 1 && qr.version <= 10);
  assert.equal(qr.size, 17 + qr.version * 4);
  assert.equal(qr.modules.length, qr.size);

  // 3 Finder patterns
  assertFinderAt(qr.modules, 0, 0);
  assertFinderAt(qr.modules, 0, qr.size - 7);
  assertFinderAt(qr.modules, qr.size - 7, 0);

  // Dark module always at (4*version + 9, 8)
  assert.equal(qr.modules[4 * qr.version + 9][8], 1);

  // Timing patterns alternating dark/light on row 6 and col 6
  for (let i = 8; i < qr.size - 8; i++) {
    assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0);
    assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0);
  }

  // SVG output sanity
  const svg = renderQrSvg(token, { title: 'Test Pass' });
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes(`viewBox="0 0 ${qr.size + 8} ${qr.size + 8}"`));
  assert.ok(svg.includes('</svg>'));
});

test('QR encoder scales across versions (V1 to V10)', () => {
  const shortQr = encodeQrMatrix('HELLO');
  assert.equal(shortQr.version, 1);
  assert.equal(shortQr.size, 21);

  const longQr = encodeQrMatrix('A'.repeat(160));
  assert.ok(longQr.version >= 9);
  assert.equal(longQr.size, 17 + longQr.version * 4);
  assertFinderAt(longQr.modules, 0, 0);
});

test('Ticket token HMAC signing rejects any tampering', () => {
  const token = signTicketToken(7, 'NonceXYZ123');
  const ok = verifyTicketTokenFormatAndSignature(token);
  assert.equal(ok.valid, true);
  assert.equal(ok.ticketId, 7);
  assert.equal(ok.nonce, 'NonceXYZ123');

  // Change ticket ID
  const tamperedId = token.replace('FP1.7.', 'FP1.8.');
  assert.equal(verifyTicketTokenFormatAndSignature(tamperedId).valid, false);
  assert.equal(verifyTicketTokenFormatAndSignature(tamperedId).reason, 'INVALID_SIGNATURE');

  // Change nonce
  const tamperedNonce = token.replace('NonceXYZ123', 'NonceXYZ124');
  assert.equal(verifyTicketTokenFormatAndSignature(tamperedNonce).valid, false);

  // Malformed
  assert.equal(verifyTicketTokenFormatAndSignature('not-a-ticket').reason, 'MALFORMED_TOKEN');
});
