// 登录授权与自动识别：把「粘贴 key + 网页登录授权」压缩成两步。
// 浏览器桥用本机 opencli CLI（守护进程 + Chrome 扩展），插件只负责调用与解析，
// 不接触用户的浏览器登录态存储。

import { execFile } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SESSION = 'ima-auth';
export const LOGIN_URL = 'https://ima.qq.com/';
// 随插件包一起发布的 IMA 桥接服务，装完即用，不需要用户自己找 server.mjs。
export const BUNDLED_SERVER_PATH = fileURLToPath(new URL('./bridge/server.mjs', import.meta.url));

/** opencli 可能不在 Electron 主进程的 PATH 里，按常见安装位置找一遍。 */
export function opencliCandidates(home = os.homedir()) {
  return [
    process.env.OPENCLI_BIN,
    path.join(home, '.local', 'bin', 'opencli'),
    '/opt/homebrew/bin/opencli',
    '/usr/local/bin/opencli',
    'opencli',
  ].filter(Boolean);
}

async function isFile(file) {
  try { return (await stat(file)).isFile(); } catch { return false; }
}

async function runOpencli(args, timeoutMs = 30000) {
  let lastError = 'opencli 未安装';
  for (const bin of opencliCandidates()) {
    if (bin !== 'opencli' && !(await isFile(bin))) continue;
    try {
      const { stdout, stderr } = await new Promise((resolve, reject) => {
        execFile(bin, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: process.env }, (error, out, err) => {
          if (error) reject(Object.assign(error, { stdout: out, stderr: err }));
          else resolve({ stdout: out, stderr: err });
        });
      });
      return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
    } catch (error) {
      const out = String((error && error.stdout) || '');
      const err = String((error && error.stderr) || '');
      if (out || err) return { ok: false, stdout: out, stderr: err, error: (error && error.message) || 'opencli 执行失败' };
      lastError = (error && error.code === 'ENOENT') ? 'opencli 未安装' : ((error && error.message) || lastError);
    }
  }
  return { ok: false, stdout: '', stderr: '', error: lastError };
}

/** 系统命令（open 等），和 opencli 分开，因为它们不在 opencliCandidates 里。 */
async function runSystem(bin, args, timeoutMs = 15000) {
  try {
    const { stdout, stderr } = await new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: process.env }, (error, out, err) => {
        if (error) reject(Object.assign(error, { stdout: out, stderr: err }));
        else resolve({ stdout: out, stderr: err });
      });
    });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (error) {
    return { ok: false, stdout: '', stderr: '', error: (error && error.message) || `${bin} 执行失败` };
  }
}

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/** 不依赖 opencli，直接用系统默认浏览器打开页面（没装 opencli 的用户走这条路）。 */
async function openExternal(url) {
  const attempts = process.platform === 'win32'
    ? [['cmd', ['/c', 'start', '', url]]]
    : process.platform === 'darwin' ? [['open', [url]]] : [['xdg-open', [url]]];
  let lastError = '无法打开浏览器';
  for (const [bin, args] of attempts) {
    const result = await runSystem(bin, args);
    if (result.ok) return { ok: true, via: bin };
    lastError = result.error || lastError;
  }
  return { ok: false, error: lastError };
}

/**
 * 手动模式的控制台代码：没装 opencli 时，用户在 IMA 页面按 F12 → Console 粘贴执行，
 * 它会挂上请求头钩子、点一下「知识库」触发一次请求，再把 x-ima-cookie 与本地存储里的
 * 登录信息拼成服务端能用的完整 Cookie，并复制到剪贴板。
 */
export function manualSnippet() {
  return `(() => {
  const t = v => (v === undefined || v === null ? '' : String(v));
  let acct = {};
  try { acct = JSON.parse(localStorage.getItem('ima-universal-local-storage-accountInfo') || '{}'); } catch (e) {}
  const acctParts = a => [
    a && (a.uid || a.userId) ? 'IMA-UID=' + t(a.uid || a.userId) : '',
    a && a.token ? 'IMA-TOKEN=' + t(a.token) : '',
    a && a.refreshToken ? 'IMA-REFRESH-TOKEN=' + encodeURIComponent(t(a.refreshToken)) : '',
    a && a.idType ? 'UID-TYPE=' + t(a.idType) : '',
    a && a.tokenType ? 'TOKEN-TYPE=' + t(a.tokenType) : '',
  ].filter(Boolean).join('; ');
  const loginKeys = ['IMA-UID', 'IMA-TOKEN', 'IMA-REFRESH-TOKEN', 'UID-TYPE', 'TOKEN-TYPE', 'USER_ID'];
  const envParts = header => t(header).split(';').map(x => x.trim()).filter(x => {
    const i = x.indexOf('=');
    if (i <= 0) return false;
    const key = x.slice(0, i).trim().toUpperCase();
    const value = x.slice(i + 1).trim();
    return value && !/^<redacted>$/i.test(value) && !loginKeys.includes(key);
  });
  const merge = header => [envParts(header).join('; '), acctParts(acct)].filter(Boolean).join('; ');
  const accountReady = parts => /(?:^|;\\s*)IMA-TOKEN=[^;\\s]+/.test(parts) && /(?:^|;\\s*)IMA-UID=[^;\\s]+/.test(parts);
  const emit = parts => {
    console.log('%cIMA_COOKIE', 'font-weight:bold');
    try { if (typeof copy === 'function') { copy(parts); console.log('已复制到剪贴板'); } else { console.error('请使用支持安全剪贴板复制的浏览器'); } } catch (e) {}
  };
  // 本地登录态只有 UID/TOKEN，服务端还需要页面真实请求头里的环境字段，不能早退只复制本地部分。
  const lower = k => String(k || '').toLowerCase();
  const cap = { v: '' };
  const orig = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (lower(k) === 'x-ima-cookie' && v) cap.v = String(v);
    return orig.apply(this, arguments);
  };
  const of = window.fetch;
  window.fetch = function (input, init) {
    try {
      const h = init && init.headers;
      if (h) {
        const entries = typeof h.entries === 'function' ? [...h.entries()] : Object.entries(h);
        for (const [k, v] of entries) if (lower(k) === 'x-ima-cookie' && v) cap.v = String(v);
      }
      if (input && typeof input === 'object' && input.headers && typeof input.headers.forEach === 'function') {
        input.headers.forEach((v, k) => { if (lower(k) === 'x-ima-cookie' && v) cap.v = String(v); });
      }
    } catch (e) {}
    return of.apply(this, arguments);
  };
  const el = [...document.querySelectorAll('div,span,a,button')].find(n => (n.textContent || '').trim() === '知识库');
  if (el) el.click();
  let tries = 0;
  const timer = setInterval(() => {
    tries += 1;
    acct = (() => { try { return JSON.parse(localStorage.getItem('ima-universal-local-storage-accountInfo') || '{}') || {}; } catch (e) { return {}; } })();
    const header = envParts(cap.v);
    const merged = merge(cap.v);
    if (header.length && accountReady(acctParts(acct))) {
      clearInterval(timer);
      emit(merged);
      return;
    }
    if (!cap.v && el && tries % 8 === 0) { try { el.click(); } catch (e) {} }
    if (tries >= 32) {
      clearInterval(timer);
      console.error('IMA_COOKIE 抓取失败：没有同时拿到 x-ima-cookie 的环境字段和本地登录态。请在已登录的 IMA 页面保持打开、确认能点开「知识库」后重试；不要使用不完整的 Cookie。');
    }
  }, 250);
  return 'waiting';
})()`;
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* 后面按首个对象兜底 */ }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}

/** opencli 输出统一是 {ok, data}，取 data；没有包一层就原样返回。 */
function dataOf(result) {
  const parsed = parseJson(result && result.stdout) || parseJson(result && result.stderr);
  if (!parsed) return null;
  return parsed && parsed.data !== undefined ? parsed.data : parsed;
}

export const isImaUrl = url => { try { const u=new URL(url); return u.origin==='https://ima.qq.com' && !u.username && !u.password; } catch {return false;} };

async function listSessionTabs() {
  const result = await runOpencli(['browser', 'tab', 'list', '--session', SESSION], 20000);
  const data = dataOf(result);
  return Array.isArray(data) ? data : [];
}

// 浏览器桥会把 x-ima-cookie 这类请求头脱敏（network 里只会看到 <redacted>），
// 所以在页面里挂一个钩子，直接记录页面自己发请求时带上的真实值。
const HOOK_JS = `(() => {
  if(location.origin!=='https://ima.qq.com')return 'wrong-origin';
  if (window.__imaCap) return 'already';
  const cap = window.__imaCap = { v: '', n: 0 };
  const lower = k => String(k || '').toLowerCase();
  const orig = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (lower(k) === 'x-ima-cookie' && v) { cap.v = String(v); cap.n += 1; }
    return orig.apply(this, arguments);
  };
  const of = window.fetch;
  window.fetch = function (input, init) {
    try {
      const h = init && init.headers;
      if (h) {
        const entries = typeof h.entries === 'function' ? [...h.entries()] : Object.entries(h);
        for (const [k, v] of entries) if (lower(k) === 'x-ima-cookie' && v) { cap.v = String(v); cap.n += 1; }
      }
      if (input && typeof input === 'object' && input.headers && typeof input.headers.forEach === 'function') {
        input.headers.forEach((v, k) => { if (lower(k) === 'x-ima-cookie' && v) { cap.v = String(v); cap.n += 1; } });
      }
    } catch (e) {}
    return of.apply(this, arguments);
  };
  return 'installed';
})()`;

// 装好钩子后替用户点一下侧栏，让页面自己发一条带 x-ima-cookie 的请求。
const TRIGGER_JS = `(() => {
  if(location.origin!=='https://ima.qq.com')return 'wrong-origin';
  try {
    const el = [...document.querySelectorAll('div,span,a,button')].find(node => (node.textContent || '').trim() === '知识库');
    if (el) { el.click(); return 'clicked'; }
    return 'not-found';
  } catch (e) { return 'error'; }
})()`;

// 页面请求头里的 x-ima-cookie 只有 IMA-GUID / PLATFORM 之类的环境字段，
// 真正的登录态（UID / TOKEN / REFRESH-TOKEN）在页面的本地存储里，要一起拼上。
const READ_JS = `(() => {
  if(location.origin!=='https://ima.qq.com')return JSON.stringify({error:'wrong-origin'});
  const cap = window.__imaCap || {};
  let acct = {};
  try { acct = JSON.parse(localStorage.getItem('ima-universal-local-storage-accountInfo') || '{}'); } catch (e) {}
  const text = value => (value === undefined || value === null ? '' : String(value));
  return JSON.stringify({
    cookie: cap && cap.v ? String(cap.v) : '',
    token: text(acct.token),
    refreshToken: text(acct.refreshToken),
    uid: text(acct.uid || acct.userId),
    idType: text(acct.idType),
    tokenType: text(acct.tokenType),
  });
})()`;

/**
 * 把页面请求头里的 x-ima-cookie 和页面本地存储里的登录信息拼成服务端能用的完整 cookie。
 * 服务端只认 IMA_COOKIE，缺 IMA-TOKEN / IMA-UID 时会返回「登录过期 [41]」且无法自动刷新。
 */
export function assembleCookie(parts) {
  const base = String((parts && parts.cookie) || '').trim();
  const extra = [];
  if (parts && parts.uid) extra.push(`IMA-UID=${parts.uid}`);
  if (parts && parts.token) extra.push(`IMA-TOKEN=${parts.token}`);
  if (parts && parts.refreshToken) extra.push(`IMA-REFRESH-TOKEN=${encodeURIComponent(parts.refreshToken)}`);
  if (parts && parts.idType) extra.push(`UID-TYPE=${parts.idType}`);
  if (parts && parts.tokenType) extra.push(`TOKEN-TYPE=${parts.tokenType}`);
  // 登录态以页面本地存储的新值为准；去掉请求头里可能残留的旧登录字段，避免同名 Cookie 取到旧 Token。
  const extraKeys = new Set(extra.map(item => item.slice(0, item.indexOf('=')).toUpperCase()));
  const cleanBase = base.split(';').map(item => item.trim()).filter(item => {
    const eq = item.indexOf('=');
    return eq > 0 && !extraKeys.has(item.slice(0, eq).trim().toUpperCase());
  }).join('; ');
  return [cleanBase, ...extra].filter(Boolean).join('; ');
}

/** 从 opencli 输出里取出 x-ima-cookie 请求头的值。 */
export function extractCookie(text) {
  if (typeof text !== 'string' || !text) return '';
  const patterns = [
    /x-ima-cookie["']?\s*[:=]\s*"([^"\r\n]{20,})"/i,
    /x-ima-cookie["']?\s*[:=]\s*'([^'\r\n]{20,})'/i,
    /x-ima-cookie["']?\s*[:=]\s*([^\r\n"',}]{20,})/i,
  ];
  let best = '';
  for (const pattern of patterns) {
    const global = new RegExp(pattern.source, 'gi');
    for (const match of text.matchAll(global)) {
      const value = (match[1] || '').trim();
      if (value.length > best.length) best = value;
    }
  }
  return best;
}

/** 浏览器桥是否可用（守护进程 + Chrome 扩展）。 */
export async function bridgeStatus() {
  const result = await runOpencli(['doctor'], 20000);
  const data = parseJson(result.stdout) || parseJson(result.stderr);
  const payload = data && data.data ? data.data : data;
  if (!payload) return { ok: false, error: result.error || '无法读取浏览器桥状态' };
  const connected = payload.extensionConnected === true;
  const issues = Array.isArray(payload.issues) ? payload.issues : [];
  return {
    ok: connected && payload.connectivity ? payload.connectivity.ok !== false : connected,
    daemonRunning: payload.daemonRunning === true,
    extensionConnected: connected,
    error: connected ? '' : (issues[0] || '浏览器桥扩展未连接'),
  };
}

/** 在用户自己的 Chrome 里打开 IMA 登录页，并尽量把它切到用户眼前。 */
export async function openLogin() {
  const bridge = await bridgeStatus();
  // 没装 opencli 或扩展没连上时不算失败：只要能把登录页打开，就交给手动模式。
  if (!bridge.extensionConnected) {
    const opened = await openExternal(LOGIN_URL);
    if (!opened.ok) return { ok: false, error: bridge.error || opened.error || '无法打开浏览器', bridge };
    return { ok: true, url: LOGIN_URL, page: '', visible: true, via: 'system', manual: true, bridge };
  }
  // 1) 已经有 IMA 标签就把它切到前台。opencli 会话占用这些标签时 chrome call 会被拒绝。
  let visible = false;
  let via = 'bridge';
  const query = await runOpencli(['browser', 'chrome', 'call', 'tabs.query', '[{}]'], 20000);
  const tabs = dataOf(query);
  const existing = Array.isArray(tabs)
    ? tabs.filter(tab => isImaUrl(tab.url)).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0]
    : null;
  if (existing) {
    const activated = await runOpencli(['browser', 'chrome', 'call', 'tabs.update', JSON.stringify([existing.id, { active: true }])], 20000);
    const focused = await runOpencli(['browser', 'chrome', 'call', 'windows.update', JSON.stringify([existing.windowId, { focused: true }])], 20000);
    visible = Boolean(activated.ok && focused.ok);
    if (visible) via = 'activate';
  }
  // 2) 切不动就交给系统 open，保证用户一定看得见页面。
  if (!visible) {
    const opened = await runSystem('open', ['-a', 'Google Chrome', LOGIN_URL]);
    if (!opened.ok) await runSystem('open', [LOGIN_URL]);
    visible = true;
    via = 'open';
  }
  // 3) 抓 cookie 需要一个绑在 IMA 页面上的会话标签。
  let page = '';
  let sessionTabs = await listSessionTabs();
  let tab = sessionTabs.find(item => isImaUrl(item.url));
  if (!tab) {
    const opened = await runOpencli(['browser', 'open', LOGIN_URL, '--session', SESSION, '--window', 'background'], 45000);
    const data = dataOf(opened);
    if (data && data.page) page = String(data.page);
    sessionTabs = await listSessionTabs();
    tab = sessionTabs.find(item => isImaUrl(item.url));
  }
  if (!page && tab && tab.page) page = String(tab.page);
  if (!page) return { ok: false, error: '浏览器桥没有返回 IMA 页面', bridge };
  return { ok: true, url: LOGIN_URL, page, visible, via, bridge };
}

/** 登录后到 IMA 页面里，把页面自己带上的 x-ima-cookie 抓回来。 */
export async function captureCookie() {
  const bridge = await bridgeStatus();
  if (!bridge.extensionConnected) {
    return { ok: false, error: bridge.error || '浏览器桥扩展未连接', bridge };
  }
  let tabs = await listSessionTabs();
  let tab = tabs.find(item => isImaUrl(item.url));
  if (!tab) {
    await runOpencli(['browser', 'open', LOGIN_URL, '--session', SESSION, '--window', 'background'], 45000);
    tabs = await listSessionTabs();
    tab = tabs.find(item => isImaUrl(item.url));
  }
  if (!tab || !tab.page) {
    return { ok: false, error: '没有找到 IMA 页面，请先点「登录授权」。', bridge };
  }
  await runOpencli(['browser', 'tab', 'select', String(tab.page), '--session', SESSION], 20000);
  await runOpencli(['browser', 'eval', HOOK_JS, '--session', SESSION], 20000);
  await runOpencli(['browser', 'eval', TRIGGER_JS, '--session', SESSION], 20000);
  let sawCookie = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await sleep(700);
    const read = await runOpencli(['browser', 'eval', READ_JS, '--session', SESSION], 20000);
    const data = dataOf(read);
    let parts = null;
    if (typeof data === 'string') { try { parts = JSON.parse(data); } catch { parts = null; } }
    if (!parts || typeof parts !== 'object') continue;
    if (String(parts.cookie || '').trim().length >= 20) sawCookie = true;
    if (!parts.token || !parts.uid) continue;
    const cookie = assembleCookie(parts);
    if (cookie.length >= 40 && /(?:^|;\s*)(?:IMA-GUID|PLATFORM|IMA-BKN)=[^;\s]+/i.test(cookie) && !/<redacted>/i.test(cookie)) return { ok: true, cookie, bridge };
  }
  if (sawCookie) {
    return {
      ok: false,
      error: 'IMA 页面里没有读到登录信息',
      hint: '请确认已在 Chrome 的 IMA 页面完成登录，然后重新点一次「完成授权」；也可以展开「手动填入 Cookie」。',
      bridge,
    };
  }
  return {
    ok: false,
    error: '还没有抓到 x-ima-cookie',
    hint: '请到 Chrome 的 IMA 页面里随便点一下（或发一条消息），再回来点一次「完成授权」；也可以展开「手动填入 Cookie」。',
    bridge,
  };
}

async function looksLikeImaServer(file) {
  try {
    if (!(await isFile(file))) return false;
    const head = (await readFile(file, 'utf8')).slice(0, 8192);
    return /IMA_COOKIE|IMA_API_KEY|ima\.qq\.com/.test(head);
  } catch { return false; }
}

/** 定位 IMA MCP server.mjs：环境变量显式指定 > 插件自带的桥接 > 本机已安装的副本。 */
export async function detectServerPath(home = os.homedir()) {
  const candidates = [];
  if (process.env.IMA_SERVER_PATH) candidates.push(process.env.IMA_SERVER_PATH);
  candidates.push(BUNDLED_SERVER_PATH);
  candidates.push(
    path.join(home, 'Projects', 'ima-mcp-server', 'server.mjs'),
    path.join(home, 'ima-mcp-server', 'server.mjs'),
    path.join(home, '.config', 'ima', 'server.mjs'),
  );
  for (const candidate of candidates) { if(await looksLikeImaServer(candidate)) return candidate; }
  candidates.length=0;
  for (const base of ['Projects', 'Documents', 'code', 'dev', 'workspace']) {
    let entries = [];
    try { entries = await readdir(path.join(home, base), { withFileTypes: true }); } catch { entries = []; }
    for (const entry of entries) {
      if (entry.isDirectory()) candidates.push(path.join(home, base, entry.name, 'server.mjs'));
    }
  }
  for (const candidate of candidates) {
    if (await looksLikeImaServer(candidate)) return candidate;
  }
  return '';
}

/** 复用已有的 Client ID，用户只需要粘贴 API Key。 */
export async function readClientId(home = os.homedir()) {
  if (process.env.IMA_CLIENT_ID) return process.env.IMA_CLIENT_ID.trim();
  try {
    const value = (await readFile(path.join(home, '.config', 'ima', 'client_id'), 'utf8')).trim();
    return value;
  } catch { return ''; }
}
