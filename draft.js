/**
 * 连接配置草稿：把「填到一半」的表单记到本地后台，重开面板自动填回。
 *
 * 存储在当前 DSH_HOME 下（默认 ~/.dsh；IMA_GUIDE_STATE_DIR 可显式覆盖），
 * 只服务本机面板回填；不是同步到远端的凭据库。
 */
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { stateDir } from './state-dir.js';

const FILE = 'ima-guide-draft.json';
const LIMITS={key:400,path:1000,client:400,cookie:16000};
let draftQueue=Promise.resolve();
function enqueue(operation){const result=draftQueue.then(operation);draftQueue=result.catch(()=>{});return result;}
const CLEARED_MARK = '__ima_dsh_setup_cleared__';

function stateFile() {
  return path.join(stateDir(), FILE);
}

function str(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** 只认四个已知字段；非法/多余字段直接丢弃，不抛错。 */
export function sanitizeDraft(input) {
  if (!input || typeof input !== 'object') return null;
  const draft = {
    key: str(input.key, 400),
    path: str(input.path, 1000),
    client: str(input.client, 400),
    cookie: str(input.cookie, LIMITS.cookie),
    savedAt: str(input.savedAt, 100),
  };
  if (!draft.key && !draft.path && !draft.client && !draft.cookie) return null;
  return draft;
}

export async function readDraft() {
  try {
    const data = JSON.parse(await readFile(stateFile(), 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const draft = sanitizeDraft(data);
    return draft && draft.path === CLEARED_MARK ? null : draft;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function saveDraft(input) { return enqueue(async()=>{
  for(const [field,max] of Object.entries(LIMITS))if(typeof input?.[field]==="string"&&input[field].trim().length>max)throw new Error("Draft field is too long");
  const draft = sanitizeDraft(input);
  if (!draft) throw new Error('Draft is empty or invalid');
  draft.savedAt = new Date().toISOString();
  // Restrict newly created directories without changing permissions on an
  // existing shared DSH state directory. Windows does not enforce POSIX modes.
  await mkdir(stateDir(), { recursive: true, mode: 0o700 });
  const temp = `${stateFile()}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(draft, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temp, stateFile());
  } finally {
    await unlink(temp).catch(() => {});
  }
  return draft;
});}

/** 清除本地配置草稿；文件本来就不存在时视为已经清除。 */
export async function clearDraft() { return enqueue(async()=>{
  try {
    await unlink(stateFile());
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
});}
