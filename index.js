import { getImaToolStatus } from './status.js';
import { LOGIN_URL, bridgeStatus, captureCookie, detectServerPath, manualSnippet, openLogin, readClientId } from './authorize.js';
import { parseKnowledgeBases } from './knowledge.js';
import { getSelection, setSelection } from './selection.js';
import { readDraft, saveDraft } from './draft.js';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';

export const inject = ['tools'];

const PREFIX = '/api/ima-guide';
const HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function reply(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: HEADERS });
}

// 面板顶部显示的版本号只认 package.json，避免在 client.js 里再抄一份导致两边不一致。
let versionPromise = null;
function readVersion() {
  if (!versionPromise) {
    versionPromise = readFile(new URL('./package.json', import.meta.url), 'utf8')
      .then(text => {
        try {
          const parsed = JSON.parse(text);
          return parsed && typeof parsed.version === 'string' ? parsed.version : '';
        } catch { return ''; }
      })
      .catch(() => '');
  }
  return versionPromise;
}

function textOf(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n');
}

// 随包附带的 skill 直接注册成运行时技能，用户装完插件后 /ima-knowledge-rag 就能直接用，
// 不再依赖手动跑 scripts/install-skill.mjs（那个脚本保留给想把它落盘到 ~/.dsh/skills 的人）。
function loadBundledSkill() {
  try {
    const text = readFileSync(new URL('./skills/ima-knowledge-rag/SKILL.md', import.meta.url), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
    if (!match) return null;
    const meta = {};
    for (const line of match[1].split(/\r?\n/)) {
      const item = /^(\w[\w-]*):\s*(.*)$/.exec(line.trim());
      if (!item) continue;
      let value = item[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      meta[item[1]] = value;
    }
    const name = typeof meta.name === 'string' ? meta.name.trim() : '';
    const description = typeof meta.description === 'string' ? meta.description.trim() : '';
    const content = match[2].trim();
    if (!name || !description || !content) return null;
    return { name, description, content };
  } catch { return null; }
}

async function callTool(ctx, name, args, signal) {
  let batch;
  try {
    batch = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: `ima-guide-${Date.now().toString(36)}`, name, arguments: JSON.stringify(args ?? {}) }],
      signal,
    });
  } catch (error) {
    return { ok: false, error: (error && error.message) || 'tool batch failed' };
  }
  const entry = Array.isArray(batch && batch.results) ? batch.results[0] : undefined;
  const result = entry && entry.result;
  if (!result) return { ok: false, error: 'tool returned no result' };
  const text = textOf(result);
  if (result.isError) return { ok: false, error: (result.error && result.error.message) || text || 'tool failed' };
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  return { ok: true, text, data };
}

export function apply(ctx) {
  ctx.effect(() => {
    const skills = ctx.get ? ctx.get('skills') : undefined;
    if (!skills || typeof skills.register !== 'function') return () => {};
    const skill = loadBundledSkill();
    if (!skill) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn('ima-dsh-guide: bundled skill file missing or invalid; run scripts/install-skill.mjs instead');
      return () => {};
    }
    try {
      return skills.register({ name: skill.name, description: skill.description, content: skill.content, source: 'bundled' });
    } catch (error) {
      // 同层已有同名运行时技能（先到先得）或名称被占用时让位，不阻塞插件其余功能。
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`ima-dsh-guide: could not register bundled skill: ${(error && error.message) || error}`);
      return () => {};
    }
  });

  ctx.effect(() => ctx.tools.register({
    name: 'ima_dsh_status',
    description: 'Check whether the IMA knowledge-base tools are visible in the current session. Visibility does not prove connection, authentication or access.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute() { return getImaToolStatus(ctx.tools); },
  }));

  // 模型在对话框里问「用选中的知识库」时先调这个，拿到 id 再去问 IMA。
  ctx.effect(() => ctx.tools.register({
    name: 'ima_selected_knowledge_base',
    description: 'Return the IMA knowledge bases ticked in the current conversation. When ticked, ask IMA once per entry with knowledge_base_id = entry.askId and label results by title; do not query other bases. When none are ticked, choose suitable bases and tell the user. An identity or storage error is not an empty selection.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args, exec) {
      const threadId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : '';
      if (!threadId.trim()) throw new Error('Cannot determine the calling conversation');
      const found = await getSelection(threadId);
      const selections = Array.isArray(found.selections) ? found.selections : (found.selection ? [found.selection] : []);
      let note = 'No knowledge base is ticked in the panel; choose suitable knowledge bases yourself from list_knowledge_bases_full and tell the user which ones you used.';
      if (selections.length === 1) note = 'Ask IMA with knowledge_base_id = selection.askId. Do not query other knowledge bases.';
      if (selections.length > 1) note = `The user ticked ${selections.length} knowledge bases: ask IMA once per entry with knowledge_base_id = entry.askId, then merge the answers and label each finding with its knowledge base title. Do not query knowledge bases outside this list.`;
      if (selections.some(entry => !entry.askId)) note = 'Some selected knowledge bases have no verified askId. Do not guess an ID or query those entries; ask the user to reselect them or identify a verified ask ID from the same IMA connection. Do not query unselected bases.';
      return { ok: true, ...found, selections, note };
    },
  }));

  ctx.effect(() => {
    const connection = ctx.get ? ctx.get('connection') : undefined;
    const registry = connection && connection.fetch;
    if (!registry || typeof registry.register !== 'function') {
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn('ima-dsh-guide: connection.fetch unavailable; panel API routes are not registered');
      return () => {};
    }
    const disposers = [];
    const add = (path, methods, handler) => {
      disposers.push(registry.register({
        path,
        methods,
        // DSH builds a body stream for every streaming request, and a WHATWG
        // Request refuses a body on GET/HEAD, so read-only routes stay buffered.
        requestBody: methods.some(method => method !== 'GET' && method !== 'HEAD') ? 'streaming' : 'buffered',
        fetch: handler,
      }));
    };
    const readyServer = () => getImaToolStatus(ctx.tools).ready;
    const signalOf = request => (request && request.signal) || new AbortController().signal;

    add(`${PREFIX}/status`, ['GET'], async () => reply({ ok: true, status: getImaToolStatus(ctx.tools) }));

    add(`${PREFIX}/version`, ['GET'], async () => reply({ ok: true, version: await readVersion() }));

    // 连接配置草稿：填到一半可以先存后台，重开面板自动填回。
    // 同一路径只能注册一次（host 按 exact path 判重），所以写入走单独的 /draft/save。
    add(`${PREFIX}/draft`, ['GET'], async () => {
      try { return reply({ ok: true, draft: await readDraft() }); }
      catch { return reply({ ok: false, error: 'Could not read setup draft' }, 500); }
    });
    add(`${PREFIX}/draft/save`, ['POST'], async request => {
      let body = null;
      try { body = await request.json(); } catch { body = null; }
      try { return reply({ ok: true, draft: await saveDraft(body) }); }
      catch (error) { return reply({ ok: false, error: (error && error.message) || 'Could not save setup draft' }, 400); }
    });

    // DSH 浏览器流程的落地口：页面脚本用 sendBeacon 把 Cookie 直接发到本机，
    // 值只在「页面 → 本机面板」之间直达，不经过 AI 或对话上下文。
    // GET 同路径供 AI 轮询确认导入结果（只回 ready 布尔，不回显 Cookie）。
    add(`${PREFIX}/cookie/import`, ['POST', 'GET'], async request => {
      if (request.method === 'GET') {
        try {
          const draft = await readDraft();
          const cookie = (draft && draft.cookie) || '';
          return reply({ ok: true, ready: /IMA-TOKEN=/.test(cookie) && /IMA-UID=/.test(cookie) });
        } catch (error) {
          return reply({ ok: false, ready: false, error: (error && error.message) || 'Could not read setup draft' }, 500);
        }
      }
      let value = '';
      try {
        const raw = await request.text();
        value = String(raw || '').trim();
        if (value.startsWith('{')) {
          try { value = String((JSON.parse(value) || {}).cookie || ''); } catch { value = ''; }
        }
      } catch { value = ''; }
      value = value.replace(/^\s*x-ima-cookie\s*:\s*/i, '').trim();
      if (!/IMA-TOKEN=/.test(value) || !/IMA-UID=/.test(value)) {
        return reply({ ok: false, error: 'Cookie lacks IMA-TOKEN/IMA-UID' }, 400);
      }
      try {
        const previous = (await readDraft()) || { key: '', path: '', client: '', cookie: '' };
        return reply({ ok: true, ready: true, draft: await saveDraft({ ...previous, cookie: value }) });
      } catch (error) {
        return reply({ ok: false, error: (error && error.message) || 'Could not import cookie' }, 500);
      }
    });

    // 一键配置需要的全部前置信息：server.mjs 路径、Client ID、浏览器桥状态。
    add(`${PREFIX}/bootstrap`, ['GET'], async () => {
      const [serverPath, clientId, bridge] = await Promise.all([
        detectServerPath().catch(() => ''),
        readClientId().catch(() => ''),
        bridgeStatus().catch(error => ({ ok: false, error: (error && error.message) || 'bridge check failed' })),
      ]);
      return reply({ ok: true, serverPath, clientId, bridge, manual: { snippet: manualSnippet(), loginUrl: LOGIN_URL } });
    });

    add(`${PREFIX}/authorize/start`, ['POST'], async () => reply(await openLogin()));

    add(`${PREFIX}/authorize/capture`, ['POST'], async () => reply(await captureCookie()));

    add(`${PREFIX}/knowledge-bases`, ['GET'], async request => {
      const server = readyServer();
      if (!server) return reply({ ok: false, error: 'IMA 知识库工具未就绪', status: getImaToolStatus(ctx.tools) });
      const outcome = await callTool(ctx, `mcp__${server}__list_knowledge_bases_full`, {}, signalOf(request));
      if (!outcome.ok) return reply({ ok: false, error: outcome.error, server });
      return reply({ ok: true, server, items: parseKnowledgeBases(outcome.data) });
    });

    add(`${PREFIX}/selection`, ['GET'], async request => {
      const url = new URL(request.url, 'http://localhost');
      const threadId = url.searchParams.get('threadId') || '';
      if (!threadId.trim()) return reply({ ok: false, error: 'Conversation identity is required' }, 400);
      try { return reply({ ok: true, ...(await getSelection(threadId)) }); }
      catch { return reply({ ok: false, error: 'Could not read conversation selection' }, 500); }
    });

    // 同一路径只能注册一次（host 按 exact path 判重），所以写入走单独的路径。
    add(`${PREFIX}/selection/set`, ['POST'], async request => {
      let body = null;
      try { body = await request.json(); } catch { body = null; }
      const threadId = body && typeof body.threadId === 'string' ? body.threadId : '';
      if (!threadId.trim()) return reply({ ok: false, error: 'Conversation identity is required' }, 400);
      let input;
      if (Object.hasOwn(body, 'selections')) {
        if (!Array.isArray(body.selections) || body.selections.some(item => !item || typeof item !== 'object' || typeof (item.knowledgeBaseId ?? item.id) !== 'string' || !(item.knowledgeBaseId ?? item.id).trim())) {
          return reply({ ok: false, error: 'Invalid knowledge base selection' }, 400);
        }
        input = body.selections;
      } else if (Object.hasOwn(body, 'selection')) {
        if (body.selection !== null && (typeof body.selection !== 'object' || Array.isArray(body.selection) || typeof (body.selection.knowledgeBaseId ?? body.selection.id) !== 'string' || !(body.selection.knowledgeBaseId ?? body.selection.id).trim())) {
          return reply({ ok: false, error: 'Invalid knowledge base selection' }, 400);
        }
        input = body.selection;
      } else if (typeof body.knowledgeBaseId === 'string') {
        input = { knowledgeBaseId: body.knowledgeBaseId };
      } else return reply({ ok: false, error: 'Knowledge base selection is required' }, 400);
      try { return reply({ ok: true, ...(await setSelection(threadId, input)) }); }
      catch { return reply({ ok: false, error: 'Could not save conversation selection' }, 500); }
    });

    return async () => {
      for (const dispose of disposers) {
        try { await dispose(); } catch { /* a route that is already gone needs no cleanup */ }
      }
    };
  });
}
