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

test('parses trajectory_metadata_blob, inherits multi-hop parent project, deduplicates in-db compaction reqId, and prunes deleted dbs', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-diag-blob-'));
  try {
    const baseDir = path.join(tmpHome, '.gemini', 'antigravity');
    const convDir = path.join(baseDir, 'conversations');
    const dataDir = path.join(tmpHome, 'data');
    fs.mkdirSync(convDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const rootId = 'root-conv-0001';
    const subId = 'sub-conv-0002';
    const leafBtwId = 'btw-sub-0003';
    const tsBase = 1796050000;

    // 1. Root conversation has project in trajectory_metadata_blob (no conversation_summaries.db entry)
    const rootDbPath = path.join(convDir, `${rootId}.db`);
    const rDb = createConvDb(rootDbPath, 4);
    rDb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    rDb.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(
      Buffer.concat([
        encodeStrField(7, 'file:///C:/work/deep-proj'),
        encodeStrField(18, 'deep-proj')
      ])
    );
    rDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 14, encodeStepMeta({ startSec: tsBase }), null);
    rDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      2,
      23,
      encodeStepMeta({
        startSec: tsBase + 30,
        compUsage: { enumId: 0, inTok: 4000, cacheRead: 20000, outTok: 600, reqId: 'shared-comp-req' }
      }),
      null
    );
    // Regular row sharing reqId with compaction step 2 -> should merge label & dedupe
    rDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenRow({
        stepIdx: 1,
        enumId: 1531,
        inTok: 10000,
        cacheRead: 30000,
        outTok: 500,
        usageReqId: 'root-reg-1',
        kv: { cascade_id: rootId }
      })
    );
    rDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      encodeGenRow({
        stepIdx: 2,
        enumId: 1531,
        inTok: 4000,
        cacheRead: 20000,
        outTok: 600,
        usageReqId: 'shared-comp-req',
        kv: { cascade_id: rootId }
      })
    );
    // Standalone compaction with unmapped enumId (should inherit lastMainModel = Gemini 4 Hydrogen (Extra High))
    rDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
      3,
      23,
      encodeStepMeta({
        startSec: tsBase + 60,
        compUsage: { enumId: 999999, inTok: 2000, cacheRead: 10000, outTok: 300, reqId: 'fallback-comp-req' }
      }),
      null
    );
    rDb.close();

    // 2. Subagent pointing to rootId via trajectory_metadata_blob f5 (parent)
    const subDbPath = path.join(convDir, `${subId}.db`);
    const sDb = createConvDb(subDbPath, 5);
    sDb.exec('CREATE TABLE trajectory_metadata_blob (data BLOB);');
    sDb.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(encodeStrField(5, rootId));
    sDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 14, encodeStepMeta({ startSec: tsBase + 80 }), null);
    sDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenRow({
        stepIdx: 1,
        enumId: 1402,
        inTok: 5000,
        cacheRead: 0,
        outTok: 200,
        usageReqId: 'sub-reg-1',
        kv: { cascade_id: subId }
      })
    );
    sDb.close();

    // 3. /btw forked from subId (2 hops from rootId)
    const leafDbPath = path.join(convDir, `${leafBtwId}.db`);
    const lDb = createConvDb(leafDbPath, 22);
    lDb.prepare('INSERT INTO parent_references VALUES (?, ?)').run(
      0,
      Buffer.concat([encodeVarintField(2, 1), encodeStrField(6, subId)])
    );
    lDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(2, 14, encodeStepMeta({ startSec: tsBase + 100 }), null);
    lDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      encodeGenRow({
        stepIdx: 2,
        enumId: 1532,
        inTok: 1000,
        cacheRead: 5000,
        outTok: 100,
        usageReqId: 'leaf-btw-1',
        kv: { cascade_id: leafBtwId }
      })
    );
    lDb.close();

    const first = await collectAllConversations({ dataDir, homeDir: tmpHome, force: 'hard' });
    assert.equal(PARSER_SCHEMA_REV >= 3, true);
    assert.equal(first.conversations.length, 3);

    const rootConv = first.conversations.find((c) => c.cid === rootId);
    assert.equal(rootConv.projectName, 'deep-proj');
    assert.equal(rootConv.resolvedCalls.length, 3); // shared-comp-req deduped
    const fbComp = rootConv.resolvedCalls.find((c) => c.reqId === 'fallback-comp-req');
    assert.equal(fbComp.model, 'Gemini 4 Hydrogen (Extra High)');

    const leafConv = first.conversations.find((c) => c.cid === leafBtwId);
    assert.equal(leafConv.projectName, 'deep-proj'); // 2-hop inheritance from root

    // Delete leaf DB and confirm prune removes it from subsequent collection
    fs.unlinkSync(leafDbPath);
    const second = await collectAllConversations({ dataDir, homeDir: tmpHome, force: false });
    assert.equal(second.conversations.length, 2);
    assert.equal(second.conversations.some((c) => c.cid === leafBtwId), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
