/**
 * 面板里的知识库选择按对话隔离；绝不回退到其他对话的选择。
 *
 * 选择可以是多个：面板支持多选与全选，所以一条记录里存的是数组。
 * 旧版本写的单条记录仍然能读出来（读的时候包成单元素数组）。
 */
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './state-dir.js';

const FILE = 'ima-guide-selection.json';
const KINDS = new Set(['own', 'shared', 'subscribed', 'other']);
export const MAX_SELECTIONS = 200;

function stateFile() {
  return path.join(stateDir(), FILE);
}

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function sanitizeSelection(input) {
  if (!input || typeof input !== 'object') return null;
  const id = str(input.knowledgeBaseId !== undefined ? input.knowledgeBaseId : input.id, 200);
  if (!id) return null;
  const docs = Number(input.docs);
  return {
    id,
    askId: str(input.askId, 200) || null,
    askIdVerified: Boolean(str(input.askId, 200)),
    server: str(input.server, 80) || null,
    unverifiedAskId: str(input.unverifiedAskId, 200) || null,
    openapiId: str(input.openapiId, 200),
    title: str(input.title, 200) || id,
    kind: KINDS.has(input.kind) ? input.kind : 'other',
    docs: Number.isFinite(docs) && docs >= 0 ? docs : null,
    updated: str(input.updated, 100),
    creator: str(input.creator, 100),
  };
}

/** 接受单条、数组或 { selections: [...] }；按 id 去重，超限时拒绝而非静默截断。 */
export function sanitizeSelectionList(input) {
  const raw = Array.isArray(input)
    ? input
    : (input && Array.isArray(input.selections) ? input.selections : [input]);
  const seen = new Set();
  const list = [];
  for (const item of raw) {
    const clean = sanitizeSelection(item);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    list.push(clean);
    if (list.length > MAX_SELECTIONS) throw new Error(`Too many selected knowledge bases (maximum ${MAX_SELECTIONS})`);
  }
  return list;
}

/** 把磁盘上的记录归一成 { selections, threadId, selectedAt }；旧单条记录也认。 */
function recordOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (Array.isArray(entry.selections)) {
    const selections = sanitizeSelectionList(entry.selections.map(item => item && item.askIdVerified === true ? item : { ...item, unverifiedAskId: item?.unverifiedAskId || item?.askId, askId: null }));
    if (selections.length === 0) return null;
    return { selections, threadId: str(entry.threadId, 200), selectedAt: str(entry.selectedAt, 100) };
  }
  const single = sanitizeSelection(entry.askIdVerified === true ? entry : { ...entry, unverifiedAskId: entry.unverifiedAskId || entry.askId, askId: null });
  if (!single) return null;
  return { selections: [single], threadId: str(entry.threadId, 200), selectedAt: str(entry.selectedAt, 100) };
}

function emptyState() {
  return { version: 2, last: null, byThread: Object.create(null) };
}

export async function readState() {
  try {
    const data = JSON.parse(await readFile(stateFile(), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid selection state');
    if (data.byThread !== undefined && (!data.byThread || typeof data.byThread !== 'object' || Array.isArray(data.byThread))) throw new Error('Invalid selection state: byThread');
    const raw = data.byThread || {};
    const byThread = Object.create(null);
    for (const [key, value] of Object.entries(raw)) {
      const record = recordOf(value);
      if (!record) throw new Error('Invalid selection state: conversation record');
      byThread[key] = record;
    }
    return { version: 2, last: recordOf(data.last), byThread };
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState();
    throw error;
  }
}

async function writeState(state) {
  await mkdir(stateDir(), { recursive: true, mode: 0o700 });
  const temp = `${stateFile()}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, stateFile());
  } finally {
    await unlink(temp).catch(() => {});
  }
}

let writes = Promise.resolve();
function serializeWrite(operation) {
  const result = writes.then(operation);
  writes = result.catch(() => {});
  return result;
}

function identity(value) {
  if(typeof value!=="string"||!value.trim())throw new Error("Conversation identity is required");
  if(value!==value.trim()||value.length>200)throw new Error("Invalid conversation identity");
  return value;
}

function reply(record, threadId, source) {
  const selections = record ? record.selections : [];
  return { selections, selection: selections[0] || null, threadId, source };
}

/** 只读取明确指定的对话，不回退最近选择。 */
export async function getSelection(threadId) {
  const wanted = identity(threadId);
  if (!wanted) throw new Error('Conversation identity is required');
  const state = await readState();
  if (Object.hasOwn(state.byThread, wanted)) return reply(state.byThread[wanted], wanted, 'thread');
  return reply(null, wanted, 'none');
}

/** 空数组或没有 knowledgeBaseId 视为取消这个对话的选择。 */
export async function setSelection(threadId, input) {
  const key = identity(threadId);
  if (!key) throw new Error('Conversation identity is required');
  return serializeWrite(async () => {
  const state = await readState();
  const selections = sanitizeSelectionList(input);
  if (selections.length === 0) {
    delete state.byThread[key];
    if (state.last && str(state.last.threadId, 200) === key) state.last = null;
    await writeState(state);
    return reply(null, key, 'none');
  }
  const record = { selections, threadId: key, selectedAt: new Date().toISOString() };
  state.byThread[key] = record;
  state.last = record;
  await writeState(state);
  return reply(record, key, 'thread');
  });
}
