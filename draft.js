/**
 * 连接配置草稿：把「填到一半」的表单记到本地后台，重开面板自动填回。
 *
 * 存储和连接器凭据同在 ~/.dsh 下的本地文件（可用 IMA_GUIDE_STATE_DIR 覆盖，测试用），
 * 只服务本机面板回填；不是同步到远端的凭据库。
 */
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const FILE = 'ima-guide-draft.json';
const CLEARED_MARK = '__ima_dsh_setup_cleared__';

function stateDir() {
  const override = process.env.IMA_GUIDE_STATE_DIR;
  return typeof override === 'string' && override.trim() ? override.trim() : path.join(os.homedir(), '.dsh');
}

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
    cookie: str(input.cookie, 4000),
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

export async function saveDraft(input) {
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
}

/** 清除本地配置草稿；文件本来就不存在时视为已经清除。 */
export async function clearDraft() {
  try {
    await unlink(stateFile());
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}
