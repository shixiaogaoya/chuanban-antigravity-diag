import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldToStr, getAllFields, getField, parsePackedVarints, parseProtoAll } from '../src/lib/proto.mjs';

function encodeVarint(num) {
  const bytes = [];
  let v = BigInt(num);
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeLenField(fieldNum, payload) {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

test('decodes >32-bit timestamps and packed varints without overflow', () => {
  const ts = 1796113296; // > 2^31-1 signed limit? Wait: test > 2^31 e.g. 2500000000 too
  const bigTs = 2500000000;
  const sub = Buffer.concat([encodeVarintField(1, bigTs), encodeVarintField(2, ts)]);
  const strBuf = Buffer.from('req-12345', 'utf8');
  const packed = Buffer.concat([encodeVarint(33), encodeVarint(34), encodeVarint(505)]);
  const msg = Buffer.concat([
    encodeLenField(1, sub),
    encodeLenField(7, strBuf),
    encodeLenField(2, packed),
    encodeLenField(20, Buffer.from('a')),
    encodeLenField(20, Buffer.from('b'))
  ]);

  const parsed = parseProtoAll(msg);
  const f1 = parseProtoAll(getField(parsed, 1).buf);
  assert.equal(getField(f1, 1).v, bigTs);
  assert.equal(getField(f1, 2).v, ts);
  assert.equal(fieldToStr(getField(parsed, 7)), 'req-12345');
  assert.deepEqual(parsePackedVarints(getField(parsed, 2).buf), [33, 34, 505]);
  assert.equal(getAllFields(parsed, 20).length, 2);
});

test('handles empty or truncated buffers safely without throwing', () => {
  assert.deepEqual(parseProtoAll(Buffer.alloc(0)), []);
  const truncated = Buffer.from([0x0a, 0x10, 0x41, 0x42]);
  assert.deepEqual(parseProtoAll(truncated, false), []);
  const partial = parseProtoAll(truncated, true);
  assert.equal(partial.length, 1);
  assert.equal(partial[0].partial, true);
});

test('decodes 10-byte negative two-s complement varints without truncating subsequent fields', () => {
  const negOne10Bytes = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
  const msg = Buffer.concat([
    Buffer.from([0x08]), // field 1, wire type 0
    negOne10Bytes,
    encodeLenField(7, Buffer.from('after-neg', 'utf8')),
    encodeLenField(2, Buffer.concat([negOne10Bytes, encodeVarint(42)]))
  ]);
  const parsed = parseProtoAll(msg);
  assert.equal(fieldToStr(getField(parsed, 7)), 'after-neg');
  const packed = parsePackedVarints(getField(parsed, 2).buf);
  assert.equal(packed.length, 2);
  assert.equal(packed[1], 42);
});
