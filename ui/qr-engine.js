/**
 * Offline ISO/IEC 18004 QR Code Matrix Encoder (Versions 1–12, Byte Mode, ECC H/M)
 * Zero external dependencies — works completely offline in-bus on Nioxon Setup UI.
 */
(function (root) {
  'use strict';

  // GF(256) log / antilog tables for primitive polynomial 0x11D
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    EXP[i + 255] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGeneratorPoly(ecCount) {
    let poly = [1];
    for (let i = 0; i < ecCount; i += 1) {
      const factor = [1, EXP[i]];
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j += 1) {
        for (let k = 0; k < factor.length; k += 1) {
          next[j + k] ^= gfMul(poly[j], factor[k]);
        }
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(dataBytes, ecCount) {
    const gen = rsGeneratorPoly(ecCount);
    const res = new Uint8Array(dataBytes.length + ecCount);
    res.set(dataBytes, 0);
    for (let i = 0; i < dataBytes.length; i += 1) {
      const coef = res[i];
      if (coef !== 0) {
        for (let j = 1; j < gen.length; j += 1) {
          res[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return res.slice(dataBytes.length);
  }

  // Versions 1..12 ECC H (level=2) and ECC M (level=0)
  // Format: { dataCap, blocks: [[count, totalCw, dataCw], ...], align: [...], rem }
  const SPECS_H = {
    1:  { blocks: [[1, 26, 9]], align: [], rem: 0 },
    2:  { blocks: [[1, 44, 16]], align: [6, 18], rem: 7 },
    3:  { blocks: [[2, 35, 13]], align: [6, 22], rem: 7 },
    4:  { blocks: [[4, 25, 9]], align: [6, 26], rem: 7 },
    5:  { blocks: [[2, 33, 11], [2, 34, 12]], align: [6, 30], rem: 7 },
    6:  { blocks: [[4, 43, 15]], align: [6, 34], rem: 7 },
    7:  { blocks: [[4, 39, 13], [1, 40, 14]], align: [6, 22, 38], rem: 0 },
    8:  { blocks: [[4, 40, 14], [2, 41, 15]], align: [6, 24, 42], rem: 0 },
    9:  { blocks: [[4, 36, 12], [4, 37, 13]], align: [6, 26, 46], rem: 0 },
    10: { blocks: [[6, 43, 15], [2, 44, 16]], align: [6, 28, 50], rem: 0 },
    11: { blocks: [[3, 36, 12], [8, 37, 13]], align: [6, 30, 54], rem: 0 },
    12: { blocks: [[7, 42, 14], [4, 43, 15]], align: [6, 32, 58], rem: 0 },
  };

  const SPECS_M = {
    1:  { blocks: [[1, 26, 16]], align: [], rem: 0 },
    2:  { blocks: [[1, 44, 28]], align: [6, 18], rem: 7 },
    3:  { blocks: [[1, 70, 44]], align: [6, 22], rem: 7 },
    4:  { blocks: [[2, 50, 32]], align: [6, 26], rem: 7 },
    5:  { blocks: [[2, 67, 43]], align: [6, 30], rem: 7 },
    6:  { blocks: [[4, 43, 27]], align: [6, 34], rem: 7 },
    7:  { blocks: [[4, 49, 31]], align: [6, 22, 38], rem: 0 },
    8:  { blocks: [[2, 60, 38], [2, 61, 39]], align: [6, 24, 42], rem: 0 },
    9:  { blocks: [[3, 58, 36], [2, 59, 37]], align: [6, 26, 46], rem: 0 },
    10: { blocks: [[4, 69, 43], [1, 70, 44]], align: [6, 28, 50], rem: 0 },
    11: { blocks: [[1, 80, 50], [4, 81, 51]], align: [6, 30, 54], rem: 0 },
    12: { blocks: [[6, 58, 36], [2, 59, 37]], align: [6, 32, 58], rem: 0 },
  };

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') {
      return Array.from(new TextEncoder().encode(str));
    }
    const enc = unescape(encodeURIComponent(str));
    const arr = [];
    for (let i = 0; i < enc.length; i += 1) arr.push(enc.charCodeAt(i));
    return arr;
  }

  function totalDataCodewords(spec) {
    return spec.blocks.reduce((sum, b) => sum + b[0] * b[2], 0);
  }

  function chooseVersion(byteLen, specsTable) {
    for (let v = 1; v <= 12; v += 1) {
      const spec = specsTable[v];
      const ccBits = v >= 10 ? 16 : 8;
      const totalBits = totalDataCodewords(spec) * 8;
      if (4 + ccBits + byteLen * 8 <= totalBits) {
        return { version: v, spec };
      }
    }
    return null;
  }

  function encodeDataBits(bytes, version, totalDataCw) {
    const bits = [];
    const pushBits = (val, count) => {
      for (let i = count - 1; i >= 0; i -= 1) {
        bits.push((val >>> i) & 1);
      }
    };

    // Byte mode = 0100
    pushBits(0b0100, 4);
    pushBits(bytes.length, version >= 10 ? 16 : 8);
    for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);

    const capBits = totalDataCw * 8;
    const term = Math.min(4, capBits - bits.length);
    for (let i = 0; i < term; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let cw = 0;
      for (let b = 0; b < 8; b += 1) cw = (cw << 1) | bits[i + b];
      codewords.push(cw);
    }

    const pads = [0xec, 0x11];
    let padIdx = 0;
    while (codewords.length < totalDataCw) {
      codewords.push(pads[padIdx % 2]);
      padIdx += 1;
    }
    return codewords;
  }

  function buildCodewordsWithEc(dataCw, spec) {
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (const [count, totalPerBlock, dataPerBlock] of spec.blocks) {
      const ecCount = totalPerBlock - dataPerBlock;
      for (let i = 0; i < count; i += 1) {
        const blk = dataCw.slice(offset, offset + dataPerBlock);
        offset += dataPerBlock;
        dataBlocks.push(blk);
        ecBlocks.push(Array.from(rsRemainder(blk, ecCount)));
      }
    }

    const out = [];
    const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
    for (let i = 0; i < maxDataLen; i += 1) {
      for (const blk of dataBlocks) {
        if (i < blk.length) out.push(blk[i]);
      }
    }
    const maxEcLen = Math.max(...ecBlocks.map((b) => b.length));
    for (let i = 0; i < maxEcLen; i += 1) {
      for (const blk of ecBlocks) {
        if (i < blk.length) out.push(blk[i]);
      }
    }
    return out;
  }

  function createMatrix(size) {
    return Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  }

  function placeFinder(m, isFunc, row, col) {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = row + r;
        const cc = col + c;
        if (rr < 0 || cc < 0 || rr >= m.length || cc >= m.length) continue;
        isFunc[rr][cc] = 1;
        if (r === -1 || r === 7 || c === -1 || c === 7) {
          m[rr][cc] = 0;
        } else if (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)) {
          m[rr][cc] = 1;
        } else {
          m[rr][cc] = 0;
        }
      }
    }
  }

  function placeAlignment(m, isFunc, row, col) {
    for (let r = -2; r <= 2; r += 1) {
      for (let c = -2; c <= 2; c += 1) {
        const rr = row + r;
        const cc = col + c;
        isFunc[rr][cc] = 1;
        m[rr][cc] = (Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0)) ? 1 : 0;
      }
    }
  }

  function bchFormat(formatBits5) {
    let d = formatBits5 << 10;
    const poly = 0b10100110111;
    for (let i = 4; i >= 0; i -= 1) {
      if ((d >>> (i + 10)) & 1) d ^= poly << i;
    }
    return ((formatBits5 << 10) | d) ^ 0b101010000010010;
  }

  function bchVersion(version) {
    let d = version << 12;
    const poly = 0b1111100100101;
    for (let i = 5; i >= 0; i -= 1) {
      if ((d >>> (i + 12)) & 1) d ^= poly << i;
    }
    return (version << 12) | d;
  }

  function placeFormatBits(m, size, eccIndicatorBits, maskId) {
    const fmt = bchFormat((eccIndicatorBits << 3) | maskId);
    for (let i = 0; i <= 5; i += 1) {
      m[8][i] = (fmt >>> (14 - i)) & 1;
    }
    m[8][7] = (fmt >>> 8) & 1;
    m[8][8] = (fmt >>> 7) & 1;
    m[7][8] = (fmt >>> 6) & 1;
    for (let i = 9; i <= 14; i += 1) {
      m[14 - i][8] = (fmt >>> (14 - i)) & 1;
    }

    for (let i = 0; i <= 7; i += 1) {
      m[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;
    }
    for (let i = 8; i <= 14; i += 1) {
      m[8][size - 15 + i] = (fmt >>> (14 - i)) & 1;
    }
  }

  function maskFn(maskId, r, c) {
    switch (maskId) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function computePenalty(m) {
    const n = m.length;
    let penalty = 0;

    // Rule 1: horizontal & vertical runs >= 5
    for (let r = 0; r < n; r += 1) {
      let runH = 1;
      let runV = 1;
      for (let c = 1; c < n; c += 1) {
        if (m[r][c] === m[r][c - 1]) runH += 1;
        else {
          if (runH >= 5) penalty += 3 + (runH - 5);
          runH = 1;
        }
        if (m[c][r] === m[c - 1][r]) runV += 1;
        else {
          if (runV >= 5) penalty += 3 + (runV - 5);
          runV = 1;
        }
      }
      if (runH >= 5) penalty += 3 + (runH - 5);
      if (runV >= 5) penalty += 3 + (runV - 5);
    }

    // Rule 2: 2x2 blocks
    for (let r = 0; r < n - 1; r += 1) {
      for (let c = 0; c < n - 1; c += 1) {
        const v = m[r][c];
        if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns
    const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c <= n - 11; c += 1) {
        let mh1 = true, mh2 = true, mv1 = true, mv2 = true;
        for (let k = 0; k < 11; k += 1) {
          if (m[r][c + k] !== pat1[k]) mh1 = false;
          if (m[r][c + k] !== pat2[k]) mh2 = false;
          if (m[c + k][r] !== pat1[k]) mv1 = false;
          if (m[c + k][r] !== pat2[k]) mv2 = false;
        }
        if (mh1 || mh2) penalty += 40;
        if (mv1 || mv2) penalty += 40;
      }
    }

    // Rule 4: dark ratio
    let dark = 0;
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) if (m[r][c]) dark += 1;
    }
    const pct = (dark * 100) / (n * n);
    const k = Math.min(Math.floor(Math.abs(pct - 50) / 5), 10);
    penalty += k * 10;

    return penalty;
  }

  function encodeQrMatrix(text, preferLevel = 'H') {
    const bytes = utf8Bytes(String(text || ''));
    let chosen = preferLevel === 'M' ? chooseVersion(bytes.length, SPECS_M) : chooseVersion(bytes.length, SPECS_H);
    let eccLevel = preferLevel === 'M' ? 'M' : 'H';
    if (!chosen && eccLevel === 'H') {
      chosen = chooseVersion(bytes.length, SPECS_M);
      eccLevel = 'M';
    }
    if (!chosen) {
      throw new Error('QR payload too long (max ~290 bytes). Shorten SSID or password.');
    }

    const { version, spec } = chosen;
    const size = version * 4 + 17;
    const totalDataCw = totalDataCodewords(spec);
    const dataCw = encodeDataBits(bytes, version, totalDataCw);
    const streamCw = buildCodewordsWithEc(dataCw, spec);

    const streamBits = [];
    for (const cw of streamCw) {
      for (let b = 7; b >= 0; b -= 1) streamBits.push((cw >>> b) & 1);
    }
    for (let r = 0; r < spec.rem; r += 1) streamBits.push(0);

    const base = createMatrix(size);
    const isFunc = createMatrix(size);
    for (let r = 0; r < size; r += 1) isFunc[r].fill(0);

    placeFinder(base, isFunc, 0, 0);
    placeFinder(base, isFunc, 0, size - 7);
    placeFinder(base, isFunc, size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
      isFunc[6][i] = 1;
      isFunc[i][6] = 1;
      base[6][i] = (i % 2 === 0) ? 1 : 0;
      base[i][6] = (i % 2 === 0) ? 1 : 0;
    }

    // Alignment patterns
    for (const r of spec.align) {
      for (const c of spec.align) {
        if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) continue;
        placeAlignment(base, isFunc, r, c);
      }
    }

    // Reserve format areas + dark module
    for (let i = 0; i <= 8; i += 1) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    for (let i = size - 8; i < size; i += 1) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
    isFunc[size - 8][8] = 1;
    base[size - 8][8] = 1;

    // Version info (>= 7)
    if (version >= 7) {
      const vbits = bchVersion(version);
      for (let i = 0; i < 18; i += 1) {
        const bit = (vbits >>> i) & 1;
        const r = Math.floor(i / 3);
        const c = size - 11 + (i % 3);
        isFunc[r][c] = 1;
        base[r][c] = bit;
        isFunc[c][r] = 1;
        base[c][r] = bit;
      }
    }

    // Place data modules in zig-zag columns
    let bitIdx = 0;
    let upward = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col -= 1;
      for (let i = 0; i < size; i += 1) {
        const row = upward ? (size - 1 - i) : i;
        for (let dc = 0; dc < 2; dc += 1) {
          const cc = col - dc;
          if (!isFunc[row][cc]) {
            base[row][cc] = bitIdx < streamBits.length ? streamBits[bitIdx] : 0;
            bitIdx += 1;
          }
        }
      }
      upward = !upward;
    }

    // ECC format indicator: H = 0b10 (2), M = 0b00 (0)
    const eccBits = eccLevel === 'H' ? 0b10 : 0b00;
    let bestMatrix = null;
    let bestPenalty = Number.POSITIVE_INFINITY;

    for (let maskId = 0; maskId < 8; maskId += 1) {
      const cand = base.map((row) => Int8Array.from(row));
      for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
          if (!isFunc[r][c] && maskFn(maskId, r, c)) {
            cand[r][c] ^= 1;
          }
        }
      }
      placeFormatBits(cand, size, eccBits, maskId);
      const pen = computePenalty(cand);
      if (pen < bestPenalty) {
        bestPenalty = pen;
        bestMatrix = cand;
      }
    }

    return {
      size,
      version,
      eccLevel,
      modules: bestMatrix,
    };
  }

  root.NioxQrEngine = {
    encode: encodeQrMatrix,
  };
})(typeof window !== 'undefined' ? window : globalThis);
