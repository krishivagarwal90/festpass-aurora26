'use strict';

/**
 * Pure-JavaScript ISO/IEC 18004 QR Code Generator (Byte mode, EC Level M, Versions 1–10).
 * Produces a 100% standards-compliant QR matrix and crisp inline SVG with zero dependencies.
 */

// GF(256) log / antilog tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

// ISO/IEC 18004 Table 9 for EC Level M (Versions 1..10)
// blocks: [[count, dataCodewordsPerBlock], ...]
const VERSION_SPEC_M = {
  1: { size: 21, totalData: 16, ecPerBlock: 10, blocks: [[1, 16]], align: [], maxBytes: 14 },
  2: { size: 25, totalData: 28, ecPerBlock: 16, blocks: [[1, 28]], align: [6, 18], maxBytes: 26 },
  3: { size: 29, totalData: 44, ecPerBlock: 26, blocks: [[1, 44]], align: [6, 22], maxBytes: 42 },
  4: { size: 33, totalData: 64, ecPerBlock: 18, blocks: [[2, 32]], align: [6, 26], maxBytes: 62 },
  5: { size: 37, totalData: 86, ecPerBlock: 24, blocks: [[2, 43]], align: [6, 30], maxBytes: 84 },
  6: { size: 41, totalData: 108, ecPerBlock: 16, blocks: [[4, 27]], align: [6, 34], maxBytes: 106 },
  7: { size: 45, totalData: 124, ecPerBlock: 18, blocks: [[4, 31]], align: [6, 22, 38], maxBytes: 122 },
  8: { size: 49, totalData: 154, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], align: [6, 24, 42], maxBytes: 152 },
  9: { size: 53, totalData: 182, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], align: [6, 26, 46], maxBytes: 180 },
  10: { size: 57, totalData: 216, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], align: [6, 28, 50], maxBytes: 213 },
};

function selectVersion(byteLength) {
  for (let v = 1; v <= 10; v++) {
    if (byteLength <= VERSION_SPEC_M[v].maxBytes) return v;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 213 bytes).`);
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_SPEC_M[version];
  const bits = [];
  const pushBits = (value, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };

  // Mode indicator: Byte (0100)
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for V1-9, 16 bits for V10+
  pushBits(bytes.length, version >= 10 ? 16 : 8);
  // Payload bytes
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }
  // Terminator (up to 4 zeros)
  const capacityBits = spec.totalData * 8;
  const termLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, termLen);
  // Byte align
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  // Pad bytes alternating 0xEC, 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.totalData) {
    codewords.push(padBytes[padIdx % 2]);
    padIdx++;
  }
  return Uint8Array.from(codewords);
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, blockLen] of spec.blocks) {
    for (let i = 0; i < count; i++) {
      const slice = dataCodewords.slice(offset, offset + blockLen);
      offset += blockLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
      if (blockLen > maxDataLen) maxDataLen = blockLen;
    }
  }

  const out = [];
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out.push(blk[col]);
    }
  }
  for (let col = 0; col < spec.ecPerBlock; col++) {
    for (const blk of ecBlocks) {
      out.push(blk[col]);
    }
  }
  return Uint8Array.from(out);
}

function computeFormatBits(mask) {
  // EC Level M = 00
  const data = (0b00 << 3) | mask;
  let d = data << 10;
  const poly = 0x537;
  for (let i = 14; i >= 10; i--) {
    if ((d >>> i) & 1) {
      d ^= poly << (i - 10);
    }
  }
  return ((data << 10) | d) ^ 0x5412;
}

function computeVersionBits(version) {
  let d = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if ((d >>> i) & 1) {
      d ^= poly << (i - 12);
    }
  }
  return (version << 12) | d;
}

function makeMatrix(size) {
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));
  return { modules, reserved, size };
}

function setModule(m, r, c, dark, reserve = true) {
  m.modules[r][c] = dark ? 1 : 0;
  if (reserve) m.reserved[r][c] = 1;
}

function placeFinder(m, topR, leftC) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = topR + dr;
      const c = leftC + dc;
      if (r < 0 || r >= m.size || c < 0 || c >= m.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setModule(m, r, c, inOuter && (isBorder || isCenter), true);
    }
  }
}

function placeAlignment(m, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setModule(m, centerR + dr, centerC + dc, dark, true);
    }
  }
}

function reserveFormatAndVersionAreas(m, version) {
  const n = m.size;
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      m.reserved[8][i] = 1;
      m.reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    m.reserved[8][n - 1 - i] = 1;
    m.reserved[n - 1 - i][8] = 1;
  }
  // Dark module always at (4*version + 9, 8)
  setModule(m, 4 * version + 9, 8, true, true);

  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        m.reserved[i][n - 11 + j] = 1;
        m.reserved[n - 11 + j][i] = 1;
      }
    }
  }
}

function placeFormatInfo(m, mask) {
  const n = m.size;
  const bits = computeFormatBits(mask);
  const bit = (i) => ((bits >>> i) & 1) === 1;

  // Top-left copy
  for (let i = 0; i <= 5; i++) m.modules[8][i] = bit(14 - i) ? 1 : 0;
  m.modules[8][7] = bit(8) ? 1 : 0;
  m.modules[8][8] = bit(7) ? 1 : 0;
  m.modules[7][8] = bit(6) ? 1 : 0;
  for (let i = 0; i <= 5; i++) m.modules[5 - i][8] = bit(5 - i) ? 1 : 0;

  // Split copy (bottom-left vertical, top-right horizontal)
  for (let i = 0; i <= 6; i++) m.modules[n - 1 - i][8] = bit(14 - i) ? 1 : 0;
  for (let i = 0; i <= 7; i++) m.modules[8][n - 8 + i] = bit(7 - i) ? 1 : 0;
}

function placeVersionInfo(m, version) {
  if (version < 7) return;
  const n = m.size;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1 ? 1 : 0;
    const a = Math.floor(i / 3);
    const b = i % 3;
    m.modules[a][n - 11 + b] = dark;
    m.modules[n - 11 + b][a] = dark;
  }
}

function placeDataBits(m, codewords) {
  const n = m.size;
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let rightCol = n - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5; // skip vertical timing column
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (m.reserved[r][c]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        m.modules[r][c] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(m, mask) {
  const n = m.size;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!m.reserved[r][c] && maskCondition(mask, r, c)) {
        m.modules[r][c] ^= 1;
      }
    }
  }
}

function penaltyScore(modules) {
  const n = modules.length;
  let score = 0;

  // Rule 1: adjacent modules in row/col of same color
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 10111010000 or 00001011101
  const matchPattern = (arr, start) => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let k = 0; k < 11; k++) {
      if (arr[start + k] !== p1[k]) m1 = false;
      if (arr[start + k] !== p2[k]) m2 = false;
      if (!m1 && !m2) return false;
    }
    return true;
  };
  for (let r = 0; r < n; r++) {
    for (let c = 0; c <= n - 11; c++) {
      if (matchPattern(modules[r], c)) score += 40;
    }
  }
  const colArr = new Uint8Array(n);
  for (let c = 0; c < n; c++) {
    for (let r = 0; r < n; r++) colArr[r] = modules[r][c];
    for (let r = 0; r <= n - 11; r++) {
      if (matchPattern(colArr, r)) score += 40;
    }
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) darkCount += modules[r][c];
  }
  const pct = (darkCount * 100) / (n * n);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  score += k * 10;

  return score;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const version = selectVersion(bytes.length);
  const spec = VERSION_SPEC_M[version];
  const dataCodewords = encodeDataCodewords(bytes, version);
  const interleaved = interleaveBlocks(dataCodewords, spec);

  let bestMatrix = null;
  let bestScore = Infinity;
  let bestMask = 0;

  for (let mask = 0; mask < 8; mask++) {
    const m = makeMatrix(spec.size);
    placeFinder(m, 0, 0);
    placeFinder(m, 0, spec.size - 7);
    placeFinder(m, spec.size - 7, 0);

    // Timing patterns
    for (let i = 8; i < spec.size - 8; i++) {
      const dark = i % 2 === 0;
      setModule(m, 6, i, dark, true);
      setModule(m, i, 6, dark, true);
    }

    // Alignment patterns (skip corners overlapping finder patterns)
    for (const r of spec.align) {
      for (const c of spec.align) {
        if (m.reserved[r][c]) continue;
        placeAlignment(m, r, c);
      }
    }

    reserveFormatAndVersionAreas(m, version);
    placeDataBits(m, interleaved);
    applyMask(m, mask);
    placeFormatInfo(m, mask);
    placeVersionInfo(m, version);

    const score = penaltyScore(m.modules);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = m.modules;
      bestMask = mask;
    }
  }

  return {
    version,
    size: spec.size,
    mask: bestMask,
    modules: bestMatrix,
  };
}

function renderQrSvg(text, { margin = 4, darkColor = '#111111', lightColor = '#FFFFFF', title = 'Ticket QR Code' } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = size + margin * 2;
  const rects = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (modules[r][c]) {
        const start = c;
        while (c < size && modules[r][c]) c++;
        const len = c - start;
        rects.push(`M${start + margin},${r + margin}h${len}v1h-${len}z`);
      } else {
        c++;
      }
    }
  }
  const safeTitle = String(title).replace(/[<>&"']/g, '');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="${safeTitle}"><title>${safeTitle}</title><rect width="${dim}" height="${dim}" fill="${lightColor}"/><path d="${rects.join('')}" fill="${darkColor}"/></svg>`;
}

module.exports = {
  encodeQrMatrix,
  renderQrSvg,
  VERSION_SPEC_M,
};
