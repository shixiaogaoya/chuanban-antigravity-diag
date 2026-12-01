import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PARSER_SCHEMA_REV, collectAllConversations, parseConversationDetailDb } from '../src/lib/parser.mjs';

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
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(payload.length), payload]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function encodeStrField(fieldNum, str) {
  return encodeLenField(fieldNum, Buffer.from(String(str), 'utf8'));
}

function encodeStepMeta({ startSec, compUsage = null }) {
  const parts = [encodeLenField(1, encodeVarintField(1, startSec))];
  if (compUsage) {
    const uParts = [
      encodeVarintField(1, compUsage.enumId ?? 1532),
      encodeVarintField(2, compUsage.inTok ?? 0),
      encodeVarintField(3, compUsage.outTok ?? 0),
      encodeVarintField(5, compUsage.cacheRead ?? 0)
    ];
    if (compUsage.reqId) uParts.push(encodeStrField(7, compUsage.reqId));
    parts.push(encodeLenField(9, Buffer.concat(uParts)));
  }
  return Buffer.concat(parts);
}

function encodeGenRow({ stepIdx, enumId = 1532, inTok, cacheRead, outTok, usageReqId = '', kv = {} }) {
  const usageParts = [
    encodeVarintField(1, enumId),
    encodeVarintField(2, inTok),
    encodeVarintField(3, outTok),
    encodeVarintField(5, cacheRead)
  ];
  if (usageReqId) usageParts.push(encodeStrField(7, usageReqId));
  const chatParts = [encodeLenField(4, Buffer.concat(usageParts))];
  for (const [k, v] of Object.entries(kv)) {
    chatParts.push(encodeLenField(20, Buffer.concat([encodeStrField(1, k), encodeStrField(2, v)])));
  }
  return Buffer.concat([
    encodeLenField(1, Buffer.concat(chatParts)),
    encodeLenField(2, encodeVarint(stepIdx))
  ]);
}

function createConvDb(dbPath, trajectoryType) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  const id = path.basename(dbPath, '.db');
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(`traj-${id}`, id, trajectoryType, 1);
  return db;
}

test('filters /btw (trajectory_type=22) cloned parent history and inherits parent title & project', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-diag-btw-'));
  try {
    const baseDir = path.join(tmpHome, '.gemini', 'antigravity');
    const convDir = path.join(baseDir, 'conversations');
    const dataDir = path.join(tmpHome, 'data');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const parentId = 'parent-uuid-0001';
    const btwId = 'btw-uuid-0002';
    const tsBase = 1796000000;

    // 1. Conversation summaries DB with parent record only (mirrors Antigravity behavior where type=22 has no summary row)
    const sumDb = new DatabaseSync(path.join(baseDir, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT,
        project_id TEXT,
        source TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        last_modified_time TEXT
      );
    `);
    sumDb
      .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(parentId, 'Refactor Auth Service', 'file:///C:/work/my-app', 'my-app', '', '', '', 0, '2026-12-01T12:00:00Z');
    sumDb.close();

    // 2. Parent main conversation (trajectory_type = 4)
    const parentDbPath = path.join(convDir, `${parentId}.db`);
    const pDb = createConvDb(parentDbPath, 4);
    pDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 14, encodeStepMeta({ startSec: tsBase }), null);
    pDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenRow({
        stepIdx: 1,
        inTok: 12000,
        cacheRead: 80000,
        outTok: 400,
        usageReqId: 'req-parent-1',
        kv: { cascade_id: parentId, request_id: 'req-parent-1' }
      })
    );
    pDb.close();

    // 3. /btw fork snapshot conversation (trajectory_type = 22)
    const btwDbPath = path.join(convDir, `${btwId}.db`);
    const bDb = createConvDb(btwDbPath, 22);
    const parentRefBlob = Buffer.concat([encodeVarintField(2, 10), encodeStrField(6, parentId)]);
    bDb.prepare('INSERT INTO parent_references VALUES (?, ?)').run(0, parentRefBlob);

    // Pre-fork cloned compaction step (idx=8 <= forkStepIdx=10) -> MUST be skipped
    bDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      8,
      23,
      encodeStepMeta({
        startSec: tsBase - 50,
        compUsage: { inTok: 99999, cacheRead: 0, outTok: 999, reqId: 'req-cloned-comp' }
      }),
      null
    );
    // Post-fork user step prompt (idx=12 > forkStepIdx=10) -> provides [/btw] snippet
    const userPayload = encodeLenField(19, encodeStrField(2, 'Explain cache drop behavior'));
    bDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      12,
      14,
      encodeStepMeta({ startSec: tsBase + 60 }),
      userPayload
    );
    // Post-fork compaction inside /btw (idx=14 > forkStepIdx=10) -> MUST be kept
    bDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      14,
      23,
      encodeStepMeta({
        startSec: tsBase + 90,
        compUsage: { inTok: 3000, cacheRead: 12000, outTok: 500, reqId: 'req-btw-comp' }
      }),
      null
    );

    // Cloned parent call (cascade_id === parentId) -> MUST be dropped at parse time
    bDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenRow({
        stepIdx: 1,
        inTok: 12000,
        cacheRead: 80000,
        outTok: 400,
        usageReqId: 'req-parent-1',
        kv: { cascade_id: parentId, request_id: 'req-parent-1' }
      })
    );
    // Real /btw call omitting usage.f7 to verify kv.request_id fallback
    bDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      encodeGenRow({
        stepIdx: 12,
        inTok: 2000,
        cacheRead: 50000,
        outTok: 300,
        usageReqId: '',
        kv: { cascade_id: btwId, request_id: 'req-btw-kv-only' }
      })
    );
    bDb.close();

    // Direct detail parse verification
    const parsedBtw = parseConversationDetailDb(btwDbPath, { mtimeMs: tsBase * 1000 });
    assert.equal(PARSER_SCHEMA_REV >= 2, true);
    assert.equal(parsedBtw.ok, true);
    assert.equal(parsedBtw.meta.isSideQuestion, true);
    assert.equal(parsedBtw.meta.forkParentId, parentId);
    assert.equal(parsedBtw.rawCalls.length, 2);
    assert.equal(parsedBtw.rawCalls[0].reqId, 'req-btw-kv-only');
    assert.equal(parsedBtw.rawCalls[0].inTok, 2000);
    assert.equal(parsedBtw.rawCalls[1].kind, 'compaction');
    assert.equal(parsedBtw.rawCalls[1].reqId, 'req-btw-comp');

    // Full collectAllConversations verification
    const collected = await collectAllConversations({ dataDir, homeDir: tmpHome, force: 'hard' });
    assert.equal(collected.conversations.length, 2);
    const btwConv = collected.conversations.find((c) => c.cid === btwId);
    assert.ok(btwConv);
    assert.equal(btwConv.isSideQuestion, true);
    assert.equal(btwConv.isSubagent, false);
    assert.equal(btwConv.parentId, parentId);
    assert.equal(btwConv.title, '[/btw] Explain cache drop behavior');
    assert.equal(btwConv.projectName, 'my-app');
    assert.equal(btwConv.rawCalls.length, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
