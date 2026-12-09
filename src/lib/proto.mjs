const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Decode a 64-bit unsigned/two's-complement Protobuf varint starting at `pos`.
 * Supports full 10-byte negative int32/int64 encodings without premature loop exit.
 */
function readVarint(buf, pos) {
  let lo = 0;
  let hi = 0;
  let shift = 0;
  let i = pos;
  const len = buf.length;
  while (i < len && shift < 64) {
    const b = buf[i++];
    if (shift < 28) {
      lo |= (b & 0x7f) << shift;
    } else if (shift === 28) {
      lo |= (b & 0x0f) << 28;
      hi |= (b & 0x70) >>> 4;
    } else {
      hi |= (b & 0x7f) << (shift - 32);
    }
    if ((b & 0x80) === 0) {
      const val = hi === 0 ? lo >>> 0 : (hi >>> 0) * 4294967296 + (lo >>> 0);
      return { val, next: i };
    }
    shift += 7;
  }
  return null;
}

/**
 * Decode a Protocol Buffers wire payload without schema dependency.
 */
export function parseProtoAll(buf, allowTruncated = false) {
  const out = [];
  if (!buf || typeof buf.length !== 'number') return out;
  const len = buf.length;
  let i = 0;
  while (i < len) {
    const tagRes = readVarint(buf, i);
    if (!tagRes || tagRes.val === 0) break;
    i = tagRes.next;
    const f = Math.floor(tagRes.val / 8);
    const w = tagRes.val & 7;
    if (f <= 0) break;
    if (w === 0) {
      const vRes = readVarint(buf, i);
      if (!vRes) break;
      out.push({ f, w, v: vRes.val });
      i = vRes.next;
    } else if (w === 1) {
      if (i + 8 > len) break;
      i += 8;
      out.push({ f, w });
    } else if (w === 2) {
      const lenRes = readVarint(buf, i);
      if (!lenRes || lenRes.val < 0 || !Number.isSafeInteger(lenRes.val)) break;
      i = lenRes.next;
      const l = lenRes.val;
      if (i + l > len) {
        if (allowTruncated && i < len) {
          out.push({ f, w, buf: buf.subarray(i, len), partial: true });
        }
        break;
      }
      out.push({ f, w, buf: buf.subarray(i, i + l), partial: false });
      i += l;
    } else if (w === 5) {
      if (i + 4 > len) break;
      i += 4;
      out.push({ f, w });
    } else {
      break;
    }
  }
  return out;
}

export function getField(fields, num) {
  if (!Array.isArray(fields)) return undefined;
  return fields.find((x) => x.f === num);
}

export function getAllFields(fields, num) {
  if (!Array.isArray(fields)) return [];
  return fields.filter((x) => x.f === num);
}

export function fieldToStr(field) {
  if (!field?.buf) return '';
  return textDecoder.decode(field.buf);
}

export function parsePackedVarints(buf) {
  const out = [];
  if (!buf || typeof buf.length !== 'number') return out;
  let i = 0;
  const len = buf.length;
  while (i < len) {
    const r = readVarint(buf, i);
    if (!r) break;
    out.push(r.val);
    i = r.next;
  }
  return out;
}
