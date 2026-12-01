const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Decode a Protocol Buffers wire payload without schema dependency.
 * Uses arithmetic power-of-2 accumulation so >32-bit varints (e.g. timestamps) never overflow.
 */
export function parseProtoAll(buf, allowTruncated = false) {
  const out = [];
  if (!buf || typeof buf.length !== 'number') return out;
  const len = buf.length;
  let i = 0;
  while (i < len) {
    let tag = 0;
    let s = 0;
    let validTag = true;
    while (i < len) {
      const b = buf[i++];
      tag += (b & 0x7f) * (2 ** s);
      if (!(b & 0x80)) break;
      s += 7;
      if (s > 35) {
        validTag = false;
        break;
      }
    }
    if (!validTag || tag === 0) break;
    const f = Math.floor(tag / 8);
    const w = tag & 7;
    if (f <= 0) break;
    if (w === 0) {
      let v = 0;
      let s2 = 0;
      let ok = true;
      while (i < len) {
        const b = buf[i++];
        v += (b & 0x7f) * (2 ** s2);
        if (!(b & 0x80)) break;
        s2 += 7;
        if (s2 > 56) {
          ok = false;
          break;
        }
      }
      if (!ok) break;
      out.push({ f, w, v });
    } else if (w === 1) {
      if (i + 8 > len) break;
      i += 8;
      out.push({ f, w });
    } else if (w === 2) {
      let l = 0;
      let s2 = 0;
      let ok = true;
      while (i < len) {
        const b = buf[i++];
        l += (b & 0x7f) * (2 ** s2);
        if (!(b & 0x80)) break;
        s2 += 7;
        if (s2 > 35) {
          ok = false;
          break;
        }
      }
      if (!ok || l < 0) break;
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
    let v = 0;
    let s = 0;
    let ok = true;
    while (i < len) {
      const b = buf[i++];
      v += (b & 0x7f) * (2 ** s);
      if (!(b & 0x80)) break;
      s += 7;
      if (s > 35) {
        ok = false;
        break;
      }
    }
    if (!ok) break;
    out.push(v);
  }
  return out;
}
