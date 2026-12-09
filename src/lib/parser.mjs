import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyModelPool,
  DEFAULT_ENUM_MAP,
  formatOrchestratorModelLabel,
  normalizeModelLabel
} from './pricing.mjs';
import { fieldToStr, getAllFields, getField, parsePackedVarints, parseProtoAll } from './proto.mjs';
import { discoverConversationSources, getDbFileSig, withReadOnlyDb } from './sources.mjs';

export const PARSER_SCHEMA_REV = 3;

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const summariesCache = new Map();
const dbParsedCache = new Map();
let diskCacheLoadedForDir = '';
let diskPersistTimer = null;
let diskCacheDirtyForDir = '';

function parseIsoSeconds(val) {
  if (!val) return 0;
  const str = String(val).trim();
  if (!str || str.startsWith('0001-01-01')) return 0;
  const ms = Date.parse(str.includes('T') ? str : str.replace(' ', 'T'));
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.floor(ms / 1000);
}

function normalizeSlashPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    s = s.slice(7);
    try {
      s = decodeURIComponent(s);
    } catch {}
  }
  s = s.replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  if (!s.startsWith('//')) s = s.replace(/\/{2,}/g, '/');
  else s = '//' + s.slice(2).replace(/\/{2,}/g, '/');
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return s || '/';
}

const NORMALIZED_OS_TMP = normalizeSlashPath(os.tmpdir()).toLowerCase();

function isTempPath(p) {
  if (!p) return false;
  const low = p.toLowerCase();
  if (NORMALIZED_OS_TMP && NORMALIZED_OS_TMP.length > 1) {
    if (low === NORMALIZED_OS_TMP || low.startsWith(`${NORMALIZED_OS_TMP}/`)) return true;
  }
  return (
    /^(?:\/private)?\/tmp(?:\/|$)/i.test(low) ||
    /^\/var\/folders(?:\/|$)/i.test(low) ||
    /^[a-z]:\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/i.test(low) ||
    /^[a-z]:\/windows\/temp(?:\/|$)/i.test(low) ||
    /^\/mnt\/[a-z]\/users\/[^/]+\/appdata\/local\/temp(?:\/|$)/i.test(low)
  );
}

function parseWorkspaceUris(workspaceUris) {
  if (!workspaceUris) return [];
  if (Array.isArray(workspaceUris)) return workspaceUris.map(normalizeSlashPath).filter(Boolean);
  const str = String(workspaceUris).trim();
  if (!str) return [];
  if (str.startsWith('[')) {
    try {
      const arr = JSON.parse(str);
      if (Array.isArray(arr)) return arr.map(normalizeSlashPath).filter(Boolean);
    } catch {}
  }
  const single = normalizeSlashPath(str);
  return single ? [single] : [];
}

export function normalizeProjectInfo(workspaceUris, projectId = '') {
  const paths = parseWorkspaceUris(workspaceUris);
  const nonTemp = paths.find((p) => !isTempPath(p));
  const chosen = nonTemp || paths[0] || '';
  const pid = String(projectId || '').trim();
  if (!chosen || (pid === 'outside-of-project' && !nonTemp)) {
    return { key: '__none__', name: '未绑定项目', path: '' };
  }
  if (isTempPath(chosen)) {
    return { key: '__tmp__', name: '临时目录 (/tmp)', path: '/tmp' };
  }
  const parts = chosen.split('/').filter(Boolean);
  const base = parts[parts.length - 1] || chosen;
  const isCaseInsensitive =
    process.platform === 'darwin' ||
    process.platform === 'win32' ||
    /^[a-z]:\//i.test(chosen) ||
    /^\/mnt\/[a-z]\//i.test(chosen);
  return {
    key: isCaseInsensitive ? chosen.toLowerCase() : chosen,
    name: base,
    path: chosen
  };
}

function readSummariesIndex(summariesDbPath) {
  const map = new Map();
  if (!summariesDbPath || !fs.existsSync(summariesDbPath)) return map;
  try {
    withReadOnlyDb(summariesDbPath, 150, (db) => {
      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, project_id, source, agent_name,
                  parent_conversation_id, nesting_depth, last_modified_time
           FROM conversation_summaries`
        )
        .all();
      for (const r of rows) {
        if (!r?.conversation_id) continue;
        map.set(r.conversation_id, {
          id: r.conversation_id,
          title: String(r.title || '').trim(),
          workspaceUris: String(r.workspace_uris || ''),
          projectId: String(r.project_id || ''),
          source: String(r.source || '') === 'CORTEX_TRAJECTORY_SOURCE_CLI' ? 'cli' : 'desktop',
          agentName: String(r.agent_name || '').trim(),
          parentId: String(r.parent_conversation_id || '').trim(),
          nestingDepth: Number(r.nesting_depth || 0) || 0,
          lastModifiedSec: parseIsoSeconds(r.last_modified_time)
        });
      }
    });
    return map;
  } catch {
    return null;
  }
}

function loadSummariesCached(summariesDbPath, force) {
  if (!summariesDbPath) return new Map();
  const sigInfo = getDbFileSig(summariesDbPath);
  if (!sigInfo) return new Map();
  const cached = summariesCache.get(summariesDbPath);
  if (force !== 'hard' && cached && cached.sig === sigInfo.sig) {
    return cached.map;
  }
  const fresh = readSummariesIndex(summariesDbPath);
  if (fresh) {
    summariesCache.set(summariesDbPath, { sig: sigInfo.sig, map: fresh });
    return fresh;
  }
  return cached ? cached.map : new Map();
}

function inspectStepMeta(metaBuf, isToolStep) {
  let startSec = 0;
  let endSec = 0;
  let isExitPlan = false;
  let compUsageFields = null;

  if (!metaBuf || !metaBuf.length) {
    return { startSec, endSec, isExitPlan, compUsageFields };
  }

  const fields = parseProtoAll(metaBuf, true);
  const f1 = getField(fields, 1);
  if (f1?.buf) {
    const s = getField(parseProtoAll(f1.buf), 1)?.v;
    if (s && s > 1700000000 && s < 2000000000) startSec = s;
  }
  const f8 = getField(fields, 8);
  if (f8?.buf) {
    const s = getField(parseProtoAll(f8.buf), 1)?.v;
    if (s && s > 1700000000 && s < 2000000000) endSec = s;
  }
  if (!startSec) {
    for (const fld of fields) {
      if (fld.w === 2 && fld.buf && fld.buf.length >= 2 && fld.buf.length <= 24) {
        const s = getField(parseProtoAll(fld.buf), 1)?.v;
        if (s && s > 1700000000 && s < 2000000000) {
          startSec = s;
          break;
        }
      }
    }
  }
  if (isToolStep) {
    const f4 = getField(fields, 4);
    if (f4?.buf && f4.buf.length >= 8) {
      for (const tcFld of parseProtoAll(f4.buf, true)) {
        if (tcFld.f === 2 && tcFld.w === 2 && !tcFld.partial) {
          if (textDecoder.decode(tcFld.buf) === 'exit_plan_mode') {
            isExitPlan = true;
          }
          break;
        }
      }
    }
  }

  const f9 = getField(fields, 9);
  if (f9?.buf) {
    compUsageFields = parseProtoAll(f9.buf);
  } else {
    const f28 = getField(fields, 28);
    if (f28?.buf) {
      const f28f2 = getField(parseProtoAll(f28.buf), 2);
      if (f28f2?.buf) compUsageFields = parseProtoAll(f28f2.buf);
    }
  }

  return { startSec, endSec, isExitPlan, compUsageFields };
}

function extractUserStepPromptSnippet(payloadBuf, maxChars = 40) {
  if (!payloadBuf || !payloadBuf.length) return '';
  try {
    const top = parseProtoAll(payloadBuf);
    for (const f19 of getAllFields(top, 19)) {
      if (!f19?.buf) continue;
      const sub = parseProtoAll(f19.buf);
      const txt = fieldToStr(getField(sub, 2)).replace(/\s+/g, ' ').trim();
      if (txt) {
        return txt.length > maxChars ? `${txt.slice(0, maxChars - 1)}…` : txt;
      }
    }
  } catch {}
  return '';
}

function extractUserStepPlanConfig(payloadBuf) {
  if (!payloadBuf || !payloadBuf.length) return null;
  const top = parseProtoAll(payloadBuf);
  const u19 = getField(top, 19);
  if (!u19?.buf) return null;
  const u19Fields = parseProtoAll(u19.buf);
  let plannerEnum = 0;
  let execEnum = 0;
  let planFlag = false;
  const mc12 = getField(u19Fields, 12);
  if (mc12?.buf) {
    const mc1 = getField(parseProtoAll(mc12.buf), 1);
    if (mc1?.buf) {
      const mcFields = parseProtoAll(mc1.buf);
      plannerEnum = getField(mcFields, 1)?.v || 0;
      const f60 = getField(mcFields, 60);
      if (f60?.buf) execEnum = getField(parseProtoAll(f60.buf), 1)?.v || 0;
    }
  }
  const u18 = getField(u19Fields, 18);
  if (u18?.buf) {
    const f3 = getField(parseProtoAll(u18.buf), 3);
    if (f3?.buf) {
      const f1 = getField(parseProtoAll(f3.buf), 1);
      if (f1?.buf) {
        planFlag = parseProtoAll(f1.buf).some((x) => x.f === 6 && x.v === 1);
      }
    }
  }
  return {
    orchestrator: Boolean(execEnum > 0 || planFlag),
    plannerEnum,
    execEnum
  };
}

function resolveStepTsLookup(stepTsMap, fallbackSec) {
  const sorted = [...stepTsMap.keys()].sort((a, b) => a - b);
  return (stepIdx) => {
    if (stepTsMap.has(stepIdx)) return stepTsMap.get(stepIdx);
    let lo = 0;
    let hi = sorted.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] <= stepIdx) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best >= 0) return stepTsMap.get(sorted[best]);
    return sorted.length > 0 ? stepTsMap.get(sorted[0]) : fallbackSec;
  };
}

function resolvePlanStateLookup(planTimeline) {
  if (!Array.isArray(planTimeline) || planTimeline.length === 0) return () => null;
  return (stepIdx) => {
    let lo = 0;
    let hi = planTimeline.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (planTimeline[mid].idx <= stepIdx) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? planTimeline[best] : null;
  };
}

export function parseConversationDetailDb(dbPath, statInfo) {
  const dbId = path.basename(dbPath, '.db');
  try {
    return withReadOnlyDb(dbPath, 150, (db) => {
      const tables = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all()
          .map((r) => r.name)
      );
      if (!tables.has('gen_metadata') && !tables.has('steps')) {
        return { ok: false, dbId, error: 'missing core tables' };
      }

      let trajectoryType = 0;
      let trajParentId = '';
      let trajRootId = '';
      let trajWorkspaceUri = '';
      let trajProjectId = '';
      if (tables.has('trajectory_meta')) {
        try {
          const tmRow = db.prepare('SELECT trajectory_type FROM trajectory_meta LIMIT 1').get();
          if (tmRow && tmRow.trajectory_type != null) {
            trajectoryType = Number(tmRow.trajectory_type) || 0;
          }
        } catch {}
      }

      if (tables.has('trajectory_metadata_blob')) {
        try {
          const mrow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
          if (mrow?.data) {
            const mf = parseProtoAll(mrow.data);
            trajParentId = fieldToStr(getField(mf, 5)).trim();
            trajRootId = fieldToStr(getField(mf, 6)).trim();
            trajWorkspaceUri = fieldToStr(getField(mf, 7)).trim();
            trajProjectId = fieldToStr(getField(mf, 18)).trim();
            if (!trajWorkspaceUri) {
              const wsField = getField(mf, 1);
              if (wsField?.buf) {
                const wsSub = parseProtoAll(wsField.buf);
                trajWorkspaceUri = fieldToStr(getField(wsSub, 1)).trim() || fieldToStr(getField(wsSub, 2)).trim();
              }
            }
          }
        } catch {}
      }

      let forkParentId = '';
      let forkStepIdx = -1;
      if (tables.has('parent_references')) {
        try {
          const prefRows = db.prepare('SELECT idx, data FROM parent_references ORDER BY idx DESC').all();
          for (const pr of prefRows) {
            if (!pr?.data) continue;
            const pf = parseProtoAll(pr.data);
            const pCid = fieldToStr(getField(pf, 6)).trim();
            if (pCid && pCid !== dbId) {
              forkParentId = pCid;
              forkStepIdx = Number(getField(pf, 2)?.v ?? -1);
              break;
            }
          }
        } catch {}
      }
      const isSideQuestion = trajectoryType === 22;
      let sideQuestionTitle = '';

      const fallbackSec = Math.floor((statInfo?.mtimeMs || Date.now()) / 1000);
      const stepTs = new Map();
      const stepByIdx = new Map();
      const compactionMarkers = [];
      const compactionCalls = [];
      const planTimeline = [];
      let planCursor = { orchestrator: false, plannerEnum: 0, execEnum: 0, inPlanPhase: false };

      if (tables.has('steps')) {
        const stepRows = db
          .prepare(
            `SELECT idx, step_type, metadata,
                    CASE WHEN step_type IN (14, 101) THEN step_payload ELSE NULL END AS step_payload
             FROM steps ORDER BY idx ASC`
          )
          .all();

        for (const r of stepRows) {
          const { startSec, endSec, isExitPlan, compUsageFields } = inspectStepMeta(r.metadata, r.step_type === 132);
          const ts = startSec || endSec || 0;
          if (ts > 0) stepTs.set(r.idx, ts);

          if (r.step_type === 14 && r.step_payload) {
            const cfg = extractUserStepPlanConfig(r.step_payload);
            if (cfg) {
              planCursor = { ...cfg, inPlanPhase: cfg.orchestrator };
              planTimeline.push({ ...planCursor, idx: r.idx });
            }
            if (isSideQuestion && !sideQuestionTitle && forkStepIdx >= 0 && r.idx > forkStepIdx) {
              sideQuestionTitle = extractUserStepPromptSnippet(r.step_payload);
            }
          } else if (r.step_type === 101 && r.step_payload && planCursor.orchestrator) {
            const headStr = textDecoder.decode(r.step_payload);
            if (headStr.includes('Plan mode is off:') && planCursor.inPlanPhase) {
              planCursor = { ...planCursor, inPlanPhase: false };
              planTimeline.push({ ...planCursor, idx: r.idx });
            } else if (headStr.includes('[plan review]') && !planCursor.inPlanPhase) {
              planCursor = { ...planCursor, inPlanPhase: true };
              planTimeline.push({ ...planCursor, idx: r.idx });
            }
          }

          stepByIdx.set(r.idx, { stepType: r.step_type, isExitPlan });

          if (r.step_type === 23) {
            if (isSideQuestion && forkStepIdx >= 0 && r.idx <= forkStepIdx) {
              continue;
            }
            const cTs = endSec || startSec || fallbackSec;
            const durSec = startSec > 0 && endSec >= startSec ? endSec - startSec : 0;
            let emitted = false;
            if (compUsageFields) {
              const enumId = getField(compUsageFields, 1)?.v || 0;
              const inTok = getField(compUsageFields, 2)?.v || 0;
              const outTok = getField(compUsageFields, 3)?.v || 0;
              const cacheRead = getField(compUsageFields, 5)?.v || 0;
              const apiProvider = getField(compUsageFields, 6)?.v || 0;
              const reqId = fieldToStr(getField(compUsageFields, 7));
              const thinkTok = getField(compUsageFields, 9)?.v || 0;
              const respTok = getField(compUsageFields, 10)?.v || 0;
              if (inTok + cacheRead + outTok > 0) {
                emitted = true;
                compactionCalls.push({
                  kind: 'compaction',
                  stepIdx: r.idx,
                  gIdx: -1,
                  ts: cTs,
                  durSec,
                  enumId,
                  rawLabel: '',
                  slug: '',
                  modelEnum: '',
                  usedClaude: '',
                  apiProvider,
                  reqId,
                  inTok,
                  cacheRead,
                  outTok,
                  thinkTok,
                  respTok,
                  isOrchestratorPlanning: false,
                  subagentType: ''
                });
              }
            }
            if (!emitted) {
              compactionMarkers.push({ stepIdx: r.idx, ts: cTs });
            }
          }
        }
      }

      const lookupTs = resolveStepTsLookup(stepTs, fallbackSec);
      const lookupPlanState = resolvePlanStateLookup(planTimeline);
      const localEnumMap = {};
      const regularCalls = [];
      let firstParentId = '';
      let firstRootId = '';
      let firstSubagentType = '';
      let firstForeignCascadeId = '';

      if (tables.has('gen_metadata')) {
        const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
        for (const row of genRows) {
          const top = parseProtoAll(row.data);
          const chatField = getField(top, 1);
          if (!chatField?.buf) continue;
          const chat = parseProtoAll(chatField.buf);
          const usageField = getField(chat, 4);
          if (!usageField?.buf) continue;
          const usage = parseProtoAll(usageField.buf);

          const kv = {};
          for (const entry of getAllFields(chat, 20)) {
            const pair = parseProtoAll(entry.buf);
            const k = fieldToStr(getField(pair, 1));
            if (k) kv[k] = fieldToStr(getField(pair, 2));
          }

          const cascadeId = String(kv.cascade_id || '').trim();
          if (cascadeId && dbId && cascadeId !== dbId) {
            if (!firstForeignCascadeId) firstForeignCascadeId = cascadeId;
            continue;
          }

          const stepIndicesField = getField(top, 2);
          const stepIndices = stepIndicesField?.buf ? parsePackedVarints(stepIndicesField.buf) : [];
          const refStep = stepIndices.length > 0 ? stepIndices[0] : Number(kv.last_step_index) || 0;
          const ts = lookupTs(refStep);

          let hasExitPlanStep = false;
          for (const sIdx of stepIndices) {
            if (stepByIdx.get(sIdx)?.isExitPlan) {
              hasExitPlanStep = true;
              break;
            }
          }

          const slug = fieldToStr(getField(chat, 19));
          const rawLabel = fieldToStr(getField(chat, 21));
          const enumId = getField(usage, 1)?.v || getField(chat, 3)?.v || 0;
          const apiProvider = getField(usage, 6)?.v || 0;
          const reqId = fieldToStr(getField(usage, 7)) || String(kv.request_id || '').trim();
          if (enumId && (rawLabel || slug)) {
            localEnumMap[enumId] = { label: rawLabel, slug };
          }

          const inTok = getField(usage, 2)?.v || 0;
          const outTok = getField(usage, 3)?.v || 0;
          const cacheRead = getField(usage, 5)?.v || 0;
          const thinkTok = getField(usage, 9)?.v || 0;
          const respTok = getField(usage, 10)?.v || 0;

          const subagentType = String(kv.subagent_type || '').trim();
          const pId = String(kv.parent_cascade_id || '').trim();
          const rId = String(kv.root_cascade_id || '').trim();
          if (!firstParentId && pId) firstParentId = pId;
          if (!firstRootId && rId) firstRootId = rId;
          if (!firstSubagentType && subagentType) firstSubagentType = subagentType;

          if (inTok === 0 && cacheRead === 0 && outTok === 0) continue;

          const slugLower = slug.toLowerCase();
          const planSt = lookupPlanState(refStep);
          let isOrchestratorPlanning = false;
          if (slugLower.includes('worker')) {
            isOrchestratorPlanning = false;
          } else if (slugLower.includes('orchestrator') || /^orchestrator\b/i.test(rawLabel)) {
            isOrchestratorPlanning = true;
          } else if (hasExitPlanStep) {
            isOrchestratorPlanning = true;
          } else if (planSt?.orchestrator) {
            if (planSt.plannerEnum > 0 && planSt.execEnum > 0 && planSt.plannerEnum !== planSt.execEnum) {
              isOrchestratorPlanning = enumId === planSt.plannerEnum;
            } else {
              isOrchestratorPlanning = Boolean(planSt.inPlanPhase);
            }
          }

          regularCalls.push({
            kind: 'regular',
            stepIdx: refStep,
            gIdx: row.idx,
            ts,
            durSec: 0,
            enumId,
            rawLabel,
            slug,
            modelEnum: kv.model_enum || '',
            usedClaude: kv.used_claude || '',
            apiProvider,
            reqId,
            inTok,
            cacheRead,
            outTok,
            thinkTok,
            respTok,
            isOrchestratorPlanning,
            subagentType
          });
        }
      }

      const compactionByReqId = new Map();
      for (const cc of compactionCalls) {
        if (cc.reqId) compactionByReqId.set(cc.reqId, cc);
      }
      const mergedRegularCalls = [];
      for (const rc of regularCalls) {
        if (rc.reqId && compactionByReqId.has(rc.reqId)) {
          const cc = compactionByReqId.get(rc.reqId);
          if (!cc.rawLabel && rc.rawLabel) cc.rawLabel = rc.rawLabel;
          if (!cc.slug && rc.slug) cc.slug = rc.slug;
          if (!cc.modelEnum && rc.modelEnum) cc.modelEnum = rc.modelEnum;
          if (!cc.usedClaude && rc.usedClaude) cc.usedClaude = rc.usedClaude;
          if (!cc.enumId && rc.enumId) cc.enumId = rc.enumId;
          continue;
        }
        mergedRegularCalls.push(rc);
      }

      return {
        ok: true,
        dbId,
        mtimeSec: fallbackSec,
        meta: {
          trajectoryType,
          isSideQuestion,
          forkParentId,
          forkStepIdx,
          firstForeignCascadeId,
          sideQuestionTitle,
          parentId: trajParentId || firstParentId,
          rootId: trajRootId || firstRootId,
          subagentType: firstSubagentType,
          workspaceUri: trajWorkspaceUri,
          projectId: trajProjectId
        },
        localEnumMap,
        rawCalls: [...mergedRegularCalls, ...compactionCalls],
        compactionMarkers
      };
    });
  } catch (err) {
    return {
      ok: false,
      dbId,
      error: err?.message || String(err)
    };
  }
}

function loadDiskCacheIfNeeded(dataDir, force = false) {
  if (!dataDir) return;
  if (force === 'hard') {
    dbParsedCache.clear();
    diskCacheLoadedForDir = dataDir;
    return;
  }
  if (diskCacheLoadedForDir === dataDir) return;
  diskCacheLoadedForDir = dataDir;
  const cachePath = path.join(dataDir, 'diag-index-v1.json');
  try {
    if (!fs.existsSync(cachePath)) return;
    const json = JSON.parse(fs.readFileSync(cachePath, 'utf8').replace(/^\uFEFF/, ''));
    if (json?.rev !== PARSER_SCHEMA_REV || !json.entries || typeof json.entries !== 'object') return;
    for (const [k, v] of Object.entries(json.entries)) {
      if (v && v.sig && v.parsed?.ok) {
        dbParsedCache.set(k, v);
      }
    }
  } catch {}
}

function buildDiskCachePayload() {
  const entries = {};
  for (const [k, v] of dbParsedCache.entries()) {
    entries[k] = v;
  }
  return JSON.stringify({
    rev: PARSER_SCHEMA_REV,
    savedAt: Date.now(),
    entries
  });
}

async function compactWriteJsonAsync(filePath, jsonText) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
  try {
    await fs.promises.writeFile(tmpPath, jsonText, 'utf8');
    await fs.promises.rename(tmpPath, filePath);
  } finally {
    try {
      await fs.promises.unlink(tmpPath);
    } catch {}
  }
}

export function flushDiskCacheSync(dataDir) {
  const targetDir = dataDir || diskCacheDirtyForDir;
  if (!targetDir || !diskCacheDirtyForDir) return;
  if (diskPersistTimer) {
    clearTimeout(diskPersistTimer);
    diskPersistTimer = null;
  }
  try {
    const filePath = path.join(targetDir, 'diag-index-v1.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${crypto.randomUUID()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, buildDiskCachePayload(), 'utf8');
      fs.renameSync(tmpPath, filePath);
      diskCacheDirtyForDir = '';
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
    }
  } catch {}
}

function scheduleDiskCacheSave(dataDir) {
  if (!dataDir) return;
  diskCacheDirtyForDir = dataDir;
  if (diskPersistTimer) clearTimeout(diskPersistTimer);
  diskPersistTimer = setTimeout(() => {
    diskPersistTimer = null;
    const dir = diskCacheDirtyForDir;
    if (!dir) return;
    diskCacheDirtyForDir = '';
    const jsonText = buildDiskCachePayload();
    void compactWriteJsonAsync(path.join(dir, 'diag-index-v1.json'), jsonText).catch(() => {});
  }, 2000);
  if (typeof diskPersistTimer.unref === 'function') {
    diskPersistTimer.unref();
  }
}

export async function collectAllConversations({ dataDir = '', homeDir = os.homedir(), force = false } = {}) {
  loadDiskCacheIfNeeded(dataDir, force);
  const sources = await discoverConversationSources(homeDir);
  const globalEnumMap = new Map();
  for (const [k, v] of Object.entries(DEFAULT_ENUM_MAP)) {
    globalEnumMap.set(Number(k), v);
  }

  const parsedEntries = [];
  const seenDbPaths = new Set();
  let cacheDirty = false;
  let scannedDbs = 0;
  let failedDbs = 0;
  let uncachedParsedCount = 0;

  for (const src of sources) {
    const sumMap = loadSummariesCached(src.summariesDbPath, force);
    let files = [];
    try {
      files = fs.readdirSync(src.conversationsDir).filter((f) => f.endsWith('.db'));
    } catch {
      continue;
    }

    for (const file of files) {
      const dbPath = path.join(src.conversationsDir, file);
      const sigInfo = getDbFileSig(dbPath);
      if (!sigInfo) continue;
      seenDbPaths.add(dbPath);

      let parsed = null;
      const cached = force !== 'hard' ? dbParsedCache.get(dbPath) : null;
      if (cached && cached.sig === sigInfo.sig && cached.parsed?.ok) {
        parsed = cached.parsed;
      } else {
        const res = parseConversationDetailDb(dbPath, sigInfo);
        uncachedParsedCount += 1;
        if (uncachedParsedCount % 25 === 0) {
          await new Promise((r) => setImmediate(r));
        }
        if (res.ok) {
          parsed = res;
          dbParsedCache.set(dbPath, { sig: sigInfo.sig, parsed: res });
          cacheDirty = true;
        } else if (cached?.parsed?.ok) {
          parsed = cached.parsed;
        } else {
          failedDbs += 1;
          continue;
        }
      }

      scannedDbs += 1;
      for (const [eid, info] of Object.entries(parsed.localEnumMap || {})) {
        const numId = Number(eid);
        if (numId && !globalEnumMap.has(numId) && (info?.label || info?.slug)) {
          globalEnumMap.set(numId, info);
        }
      }

      const sumInfo = sumMap.get(parsed.dbId);
      const isSideQuestion = Boolean(parsed.meta?.isSideQuestion || Number(parsed.meta?.trajectoryType) === 22);
      const forkParentId = parsed.meta?.forkParentId || parsed.meta?.firstForeignCascadeId || '';
      const baseParentId = sumInfo?.parentId || parsed.meta?.parentId || '';
      const parentId = baseParentId || (isSideQuestion ? forkParentId : '');
      const parentSum = parentId ? sumMap.get(parentId) : null;
      const workspaceUris = sumInfo?.workspaceUris || parsed.meta?.workspaceUri || parentSum?.workspaceUris || '';
      const projectId = sumInfo?.projectId || parsed.meta?.projectId || parentSum?.projectId || '';
      const proj = normalizeProjectInfo(workspaceUris, projectId);
      const isSubagent =
        !isSideQuestion && Boolean((sumInfo && sumInfo.nestingDepth > 0) || baseParentId || parsed.meta?.subagentType);

      let title = sumInfo?.title || '';
      if (!title) {
        if (isSideQuestion) {
          const sq = parsed.meta?.sideQuestionTitle || '';
          if (sq) title = `[/btw] ${sq}`;
          else if (parentSum?.title) title = `[/btw] ${parentSum.title}`;
          else title = `[/btw] 支线提问 (${parsed.dbId.slice(0, 8)})`;
        } else if (parsed.meta?.subagentType) {
          title = `${parsed.meta.subagentType} (${parsed.dbId.slice(0, 8)})`;
        } else {
          title = `会话 ${parsed.dbId.slice(0, 8)}`;
        }
      }

      parsedEntries.push({
        cid: parsed.dbId,
        dbPath,
        dbSig: sigInfo.sig,
        source: src.source,
        sourceLabel: src.label,
        title,
        projectKey: proj.key,
        projectName: proj.name,
        isSubagent,
        isSideQuestion,
        parentId,
        rootId: parsed.meta?.rootId || '',
        mtimeSec: parsed.mtimeSec,
        rawCalls: parsed.rawCalls || [],
        compactionMarkers: parsed.compactionMarkers || []
      });
    }
  }

  if (sources.length > 0 && dbParsedCache.size > seenDbPaths.size) {
    for (const k of dbParsedCache.keys()) {
      if (!seenDbPaths.has(k)) {
        dbParsedCache.delete(k);
        cacheDirty = true;
      }
    }
  }

  if (parsedEntries.length > 0) {
    const byCid = new Map();
    for (const e of parsedEntries) {
      if (!byCid.has(e.cid)) byCid.set(e.cid, e);
    }
    for (const entry of parsedEntries) {
      if (!entry.parentId && !entry.rootId) continue;
      const visited = new Set([entry.cid]);
      let curId = entry.parentId || entry.rootId;
      for (let hop = 0; hop < 8 && curId; hop += 1) {
        if (visited.has(curId)) break;
        visited.add(curId);
        const anc = byCid.get(curId);
        if (!anc) {
          if (entry.rootId && curId !== entry.rootId) {
            curId = entry.rootId;
            continue;
          }
          break;
        }
        if (entry.projectKey === '__none__' && anc.projectKey && anc.projectKey !== '__none__') {
          entry.projectKey = anc.projectKey;
          entry.projectName = anc.projectName;
        }
        if (
          entry.isSideQuestion &&
          entry.title.startsWith('[/btw] 支线提问 (') &&
          anc.title &&
          !anc.title.startsWith('会话 ') &&
          !anc.title.startsWith('[/btw] 支线提问 (')
        ) {
          entry.title = `[/btw] ${anc.title}`;
        }
        curId = anc.parentId || (hop === 0 && entry.rootId && curId !== entry.rootId ? entry.rootId : '');
      }
    }
  }

  if (cacheDirty && dataDir) {
    scheduleDiskCacheSave(dataDir);
  }

  // Resolve model labels & pools using unified globalEnumMap (chronological order for compaction fallback)
  for (const conv of parsedEntries) {
    const orderedCalls = [...conv.rawCalls].sort(
      (a, b) => (a.stepIdx - b.stepIdx) || (a.ts - b.ts) || ((a.gIdx ?? -1) - (b.gIdx ?? -1))
    );
    let lastMainLabel = '';
    let lastMainPool = '';
    conv.resolvedCalls = orderedCalls.map((c) => {
      let baseLabel = normalizeModelLabel(
        { label: c.rawLabel, slug: c.slug, modelEnum: c.modelEnum, enumId: c.enumId },
        globalEnumMap
      );
      let pool = classifyModelPool({
        label: baseLabel,
        slug: c.slug,
        modelEnum: c.modelEnum,
        usedClaude: c.usedClaude,
        apiProvider: c.apiProvider
      });
      if (c.kind === 'compaction') {
        if ((!baseLabel || /^model-/i.test(baseLabel)) && lastMainLabel) {
          baseLabel = lastMainLabel;
          pool = lastMainPool;
        }
      } else if (baseLabel && !/^model-/i.test(baseLabel)) {
        lastMainLabel = baseLabel;
        lastMainPool = pool;
      }
      const finalLabel =
        c.isOrchestratorPlanning && !conv.isSubagent && !c.subagentType
          ? formatOrchestratorModelLabel(baseLabel)
          : baseLabel;
      return {
        ...c,
        model: finalLabel,
        pool
      };
    });
  }

  return {
    conversations: parsedEntries,
    stats: {
      sourceDirs: sources.map((s) => ({ source: s.source, label: s.label })),
      scannedDbs,
      failedDbs
    }
  };
}
