import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let current = { index: 0, state: [] };
const effects = [];
const calls = [];
const rightTabs = [];
// 每个用例自己决定 IMA 工具是否就绪；默认模拟「已经有一条可用连接」。
let statusPayload = { state: 'tools-visible', ready: 'ima' };
// 会话标题投影（SessionProjectionMap.title）：默认 null，面板退回短 id。
let sessionTitle = null;
let mountedThread = 'thread-abc';
let mountedListener = null;
// 连接器行：默认没有 IMA 连接；用例里塞一条自己的连接来验证「已配置」摘要。
let connectorServers = [];
// 引导数据：默认模拟浏览器桥已连上（自动模式）；手动模式的用例把 bridge 改成未连接。
let bootstrapPayload = {
  ok: true,
  serverPath: '/tmp/server.mjs',
  clientId: 'client-123',
  bridge: { ok: true, extensionConnected: true },
  manual: { snippet: 'console-snippet', loginUrl: 'https://ima.qq.com/' },
};
// 连接配置草稿：GET 返回已存草稿；POST 记录面板上报的内容。
let draftPayload = { ok: true, draft: null };
const draftSaves = [];
const draftClears = [];
// 保存连接时真正写进连接器行的草稿。
const saves = [];
const removals = [];
let connectorStreamReads = 0;
let removeResults = [];
let draftClearStatus = 200;
const createdSessions = [];
const openedSessions = [];
const queuedSessionPrompts = [];
const browserTabs = [];
const windowOpens = [];
let sidebarBrowserAvailable = true;
// 宿主侧栏内置浏览器在 DOM 里是 <webview>；测试注入假的 webview 来验证读取登录态。
let webviews = [];
const sessionData = new Map();

const json = value => ({ ok: true, status: 200, text: async () => JSON.stringify(value) });

async function loadPlugin() {
  connectorStreamReads = 0;
  removeResults = [];
  draftClearStatus = 200;
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let factory;
  const views = {};
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useSyncExternalStore() {},
    useRef(initial) { const slot = current.refIndex = (current.refIndex || 0) + 1; if (!(slot in (current.refs || (current.refs = {})))) current.refs[slot] = { current: initial }; return current.refs[slot]; },
    useState(initial) {
      // 异步 setState 回来时 current 可能已经指向别的组件，所以把 store 捕获住。
      const store = current;
      const slot = store.index++;
      if (!(slot in store.state)) store.state[slot] = initial;
      return [store.state[slot], value => { store.state[slot] = typeof value === 'function' ? value(store.state[slot]) : value; }];
    },
    useEffect(fn, deps) {
      // 依赖没变就不重跑，否则「读取已选知识库」的 effect 会把刚点选的待选项清掉。
      const store = current;
      const slot = store.effectIndex++;
      if (!store.effectKeys) store.effectKeys = {};
      const key = deps === undefined ? null : JSON.stringify(deps);
      if (deps !== undefined && store.effectKeys[slot] === key) return;
      store.effectKeys[slot] = key;
      effects.push(fn);
    },
    Component: class { constructor(props) { this.props = props; this.state = {}; } },
  };
  const fetchMock = async (url, options) => {
    const path = String(url);
    calls.push({ path, options });
    if (path.includes('/workspace/evidence')) return json({ok:true,items:[{id:'kb-sub',title:'深证信（巨潮）公告库',at:1,question:'测试问题',references_returned:1,original_access:'permission_denied',citation_audit:{cited_ids:['1'],matched_ids:['1']},references:[{citation_id:'1',title:'示例处罚公告.pdf',content:'已命中的原文片段',page_numbers:[3],evidence_status:'excerpt_available',ima_view_url:'https://ima.qq.com/wikis?knowledgeBaseId=1&docId=2'}]}]});
    if (path.includes('/workspace')) {
      const b=JSON.parse(options.body);
      if(b.action==='resolve')return json({ok:true,result:{choices:[{id:'a'.repeat(48),name:'深证信（巨潮）公告库'}],incomplete:false}});
      if(b.action==='list')return json({ok:true,result:{items:[{media_id:'p',title:'示例文件.pdf',ima_view_url:'https://ima.qq.com/wikis?knowledgeBaseId=1&docId=2'}],is_end:true}});
      if(b.action==='search')return json({ok:true,result:{items:[{media_id:'p',title:'示例文件.pdf',excerpt:'关键词片段',evidence_status:'official_search_excerpt'}],is_end:true}});
      if(b.action==='preview')return json({ok:true,result:{status:'permission_denied',permission_code:220030,ima_view_url:'https://ima.qq.com/wikis?knowledgeBaseId=1&docId=2'}});
    }
    if (path.includes('/knowledge-bases')) {
      return json({ ok: true, server: statusPayload.ready || 'ima', maxSelections:200, items: [
        { id: 'kb-own', askId: 'kb-own', title: '示例自建知识库', kind: 'own', docs: 12, updated: '今天', creator: '示例用户' },
        { id: 'kb-sub', askId: 'kb-sub', title: '深证信（巨潮）公告库', kind: 'subscribed', docs: 300, updated: '昨天', creator: '深证信' },
      ] });
    }
    if (path.includes('/selection/set')) {
      const body = options && options.body ? JSON.parse(options.body) : {};
      // 面板现在发 selections 数组；服务端回显同样形状，面板据此回填勾选状态。
      const list = Array.isArray(body.selections) ? body.selections : (body.selection ? [body.selection] : []);
      return json({ ok: true, selections: list, selection: list[0] || null, threadId: body.threadId || '', source: list.length ? 'thread' : 'none' });
    }
    if (path.includes('/selection')) return json({ ok: true, selections: [], selection: null, threadId: 'thread-abc', source: 'none' });
    if (path.includes('/bootstrap')) return json(bootstrapPayload);
    if (path.includes('/draft/clear')) {
      draftClears.push({ options });
      if (draftClearStatus >= 400) return { ok: false, status: draftClearStatus, statusText: 'Not Found', text: async () => 'not found' };
      draftPayload = { ok: true, draft: null };
      return json({ ok: true });
    }
    if (path.includes('/draft/save')) {
      const body = options && options.body ? JSON.parse(options.body) : {};
      draftSaves.push(body);
      return json({ ok: true, draft: body });
    }
    if (path.includes('/draft')) return json(draftPayload);
    if (path.includes('/version')) return json({ ok: true, version: '0.1.0' });
    if (path.includes('/status')) return json({ ok: true, status: statusPayload });
    return json({ ok: true });
  };
  vm.runInNewContext(source, {
    window: {
      __ModuleLoader__: { load(value) { factory = value.factory; } },
      open: (url, target, features) => { windowOpens.push({ url, target, features }); return null; },
    },
    document: { querySelectorAll: selector => (selector === 'webview' ? webviews : []) },
    sessionStorage: {
      getItem: key => (sessionData.has(key) ? sessionData.get(key) : null),
      setItem: (key, value) => { sessionData.set(key, String(value)); },
      removeItem: key => { sessionData.delete(key); },
    },
    fetch: fetchMock, URL, AbortController, clearTimeout, setInterval:()=>0, clearInterval:()=>{},
    setTimeout: (fn, ms) => setTimeout(fn, ms),
  });
  const plugin = factory(() => React);
  const dictionaries = {};
  const locale = {
    subscribe() {},
    getSnapshot() {},
    register(name, dictionary) { dictionaries[name] = dictionary; },
    bind: name => key => (dictionaries[name] && dictionaries[name].zh && dictionaries[name].zh[key]) || key,
  };
  const remote = {
    connectors: {
      watchServers() {},
      saveServer: async draft => { saves.push(draft); return { ok: true }; },
      removeServer: async (id, revision) => { removals.push({ id, revision }); return removeResults.shift() || { ok: true }; },
    },
    $stream() {
      const revision = `revision-${++connectorStreamReads}`;
      return {
        async *[Symbol.asyncIterator]() { yield { value: { available: true, revision, servers: connectorServers }, accept() {} }; },
        async dispose() {},
      };
    },
  };
  const sidebarRight = {
    // 宿主里 sidebarRight.mounted 本身就是一个可订阅的快照，不是方法。
    mounted: { getSnapshot: () => mountedThread, subscribe: callback => { mountedListener = callback; return () => { mountedListener = null; }; } },
    // 宿主内置浏览器：openTab('browser', { params: { url } })，与聊天里点链接同一条路。
    openTab: (kind, options) => { browserTabs.push({ kind, options }); },
  };
  const sidebarRightTabs = { get: kind => (kind === 'browser' && sidebarBrowserAvailable ? { kind } : undefined) };
  const sessions = {
    async create(options) {
      const id = `created-session-${createdSessions.length + 1}`;
      createdSessions.push({ id, options });
      return id;
    },
    async using(id, options, operation) {
      return operation({
        ready: Promise.resolve(),
        binding: { session: { prompt: async (parts, mode) => {
          queuedSessionPrompts.push({ id, parts, mode });
          return { ok: true, value: { accepted: true } };
        } } },
      });
    },
    binding(id) {
      return {
        sessionId: id,
        session: { projections: { faceOf: key => ({ getSnapshot: () => (key === 'title' ? sessionTitle : null), subscribe: () => () => {} }) } },
      };
    },
  };
  const slots = {
    inject(_key, callback) { callback(); },
    register(options, view) { views[options.name] = { options, view }; },
    entries(name) { return Object.entries(views).filter(([key]) => key === name).map(([, value]) => value); },
  };
  const ctx = {
    locale,
    remote,
    sidebarRight,
    sessions,
    get: name => (name === 'remote' ? remote : name === 'sidebarRight' ? sidebarRight : name === 'sidebarRightTabs' ? sidebarRightTabs : name === 'sessions' ? sessions : name === 'uiWorkspace' ? { openSession: id => openedSessions.push(id) } : undefined),
    effect(fn) { fn(); },
    inject(names, fn) {
      if (!names.includes('sidebarRightTabs')) return;
      fn({
        sidebarRightTabs: { register(options) { rightTabs.push(options); } },
        effect(inner) { inner(); },
        slots,
      });
    },
    slots,
  };
  plugin.apply(ctx);
  return { source, views };
}

// 面板由函数组件拼成，测试里做一层浅展开；每个组件有独立的 hook 状态槽。
function expand(node, store) {
  if (Array.isArray(node)) return node.map(item => expand(item, store));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.type === 'function' && !(node.type.prototype && node.type.prototype.render)) {
    if (!store.has(node.type)) store.set(node.type, { index: 0, state: [] });
    current = store.get(node.type);
    current.index = 0;
    current.effectIndex = 0;
    current.refIndex = 0;
    return expand(node.type(node.props || {}), store);
  }
  return { ...node, children: (node.children || []).map(child => expand(child, store)) };
}

const stores = new Map();

function renderOnce(view, props) {
  if (!stores.has(view)) stores.set(view, { index: 0, state: [] });
  current = stores.get(view);
  current.index = 0;
  current.effectIndex = 0;
  current.refIndex = 0;
  return expand(view(props || {}), stores);
}

// 跑完 effect、等异步结果回来再重渲染，直到稳定。
async function render(view, props) {
  let tree = renderOnce(view, props);
  for (let round = 0; round < 4; round += 1) {
    const pending = effects.splice(0, effects.length);
    for (const fn of pending) {
      try { fn(); } catch { /* 面板里的 effect 失败不该让测试崩 */ }
    }
    await new Promise(resolve => setTimeout(resolve, 0));
    tree = renderOnce(view, props);
  }
  return tree;
}

function descendants(node) {
  if (Array.isArray(node)) return node.flatMap(descendants);
  if (!node || typeof node !== 'object') return [];
  return [node, ...(node.children || []).flatMap(descendants)];
}

function texts(tree) {
  return descendants(tree).filter(node => node.type === 'span' || node.type === 'div').map(node => (node.children || []).join(''));
}

function buttonLabels(tree) {
  return descendants(tree).filter(node => node.type === 'button').map(node => (node.children || []).join(''));
}

test('registers the left entry, the main panel and the right sidebar tab', async () => {
  const { views } = await loadPlugin();
  assert.deepEqual(Object.keys(views).sort(), ['main', 'sidebar.panellist', 'sidebar.right.pane.tab']);
  assert.equal(views['sidebar.panellist'].options.id, 'ima-guide');
  assert.equal(views['main'].options.key, 'ima-guide');
  assert.equal(views['sidebar.right.pane.tab'].options.key, 'ima-dsh-bundle/sidebar');
  assert.equal(rightTabs.length, 1);
  assert.equal(rightTabs[0].id, 'ima-dsh-bundle/sidebar');
  assert.ok(Array.isArray(rightTabs[0].guide) && rightTabs[0].guide.length > 0);
});

test('panel fills the available sidebar width instead of stopping at a pixel cap', async () => {
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  const root = descendants(tree).find(node => node.props && node.props.style && node.props.style.overflow === 'auto' && node.props.style.height === '100%');
  assert.ok(root, 'panel root exists');
  assert.equal(root.props.style.width, '100%');
  assert.equal(root.props.style.maxWidth, '100%', 'viewport-relative cap, not a fixed pixel width');
});

test('panel shows the connection card, the knowledge bases and the current conversation', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  const labels = texts(tree);
  assert.ok(labels.includes('连接状态'));
  assert.ok(labels.includes('连接配置'));
  assert.ok(labels.includes('连接配置'));
  const back=descendants(tree).find(n=>n.type==='button'&&(n.children||[]).join('').includes('返回知识库'));
  assert.ok(back);back.props.onClick();
  assert.ok(texts(await render(views['main'].view)).some(label=>label.includes('当前对话：thread-abc')));
});

test('panel shows the conversation title instead of the raw session id', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima' };
  sessionTitle = '评估报告复核';
  try {
    const { views } = await loadPlugin();
    const labels = texts(await render(views['main'].view));
    assert.ok(labels.some(label => label.includes('当前对话：评估报告复核')));
    assert.equal(labels.some(label => label.includes('thread-abc')), false, 'the raw id is no longer shown in the panel body');
  } finally {
    sessionTitle = null;
  }
});

test('the question box is gone and knowledge bases are grouped like IMA', async () => {
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  assert.equal(descendants(tree).filter(node => node.type === 'textarea').length, 0);
  const labels = texts(tree);
  assert.ok(labels.includes('自建'));
  assert.ok(labels.includes('订阅'));
  assert.ok(labels.includes('示例自建知识库'));
  assert.ok(labels.includes('深证信（巨潮）公告库'));
  // 板块之间有横线，板块内的条目挂在一条竖线下面。
  assert.ok(descendants(tree).some(n=>n.type==='input'&&n.props.type==='search'));
  // 顶部给一句多选用法提示；每行右侧是方框勾，没有按钮也没有底部确认栏。
  assert.ok(labels.some(label => label.includes('未勾选 · 由助手选择')));
  assert.equal(descendants(tree).filter(node => node.props && node.props.role === 'checkbox').length, 2);
  assert.equal(buttonLabels(tree).filter(label => label === '全选').length, 2, 'each group can be ticked as a whole');
  assert.ok(buttonLabels(tree).includes('全选当前'));
  assert.equal(buttonLabels(tree).includes('选择'), false);
  assert.equal(buttonLabels(tree).includes('确认选择'), false);
});

test('selecting a knowledge base from its own row posts the selection for this conversation', async () => {
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  const rows = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
  assert.equal(rows.length, 2);
  rows[1].props.onClick(); // 第二行是订阅库
  await new Promise(resolve => setTimeout(resolve, 0));
  const post = calls.filter(call => call.path.includes('/selection/set') && call.options && call.options.method === 'POST');
  assert.equal(post.length, 1);
  const body = JSON.parse(post[0].options.body);
  assert.equal(body.threadId, 'thread-abc');
  assert.equal(body.selections.length, 1);
  assert.equal(body.selections[0].knowledgeBaseId, 'kb-sub');
  assert.equal(body.selections[0].askId, 'kb-sub');
  assert.equal(body.selections[0].kind, 'subscribed');
});

test('unknown or switched conversation cannot post the previous selection', async () => {
  const { views } = await loadPlugin();
  let tree = await render(views['main'].view);
  descendants(tree).filter(node => node.props && node.props.role === 'checkbox')[0].props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  mountedThread = '';
  try {
    mountedListener();
    tree = renderOnce(views['main'].view);
    const count = calls.filter(call => call.path.includes('/selection/set')).length;
    const rows = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
    assert.ok(rows.every(row => row.props['aria-disabled']));
    rows[1].props.onClick();
    assert.equal(calls.filter(call => call.path.includes('/selection/set')).length, count);
    assert.equal(texts(tree).some(label => label.includes('已选定（1）')), false);
  } finally {
    mountedThread = 'thread-abc';
    if (mountedListener) mountedListener();
  }
});

test('the banner tells the user what to do next, with or without a selection', async () => {
  const { views } = await loadPlugin();
  let tree = await render(views['main'].view);
  let labels = texts(tree);
  assert.ok(labels.includes('未勾选 · 由助手选择'));
  assert.ok(labels.some(label => label.includes('已选 0 / 2')));
  const rows = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
  rows[1].props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = await render(views['main'].view);
  labels = texts(tree);
  assert.ok(labels.some(label => label.includes('已选 1 / 2')));
  assert.ok(labels.some(label => label.includes('本次仅检索所选库')));
  assert.equal(labels.includes('未勾选 · 由助手选择'), false);
  assert.equal(labels.some(label => label.includes('已更新选择')), false, 'no success toast');
});

test('the selected row is highlighted and can be cleared from its own row', async () => {
  const { views } = await loadPlugin();
  const countPosts = () => calls.filter(call => call.path.includes('/selection/set') && call.options && call.options.method === 'POST').length;
  const base = countPosts(); // calls 是文件级累积的，只看本用例新增的
  let tree = await render(views['main'].view);
  const rows = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
  rows[1].props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = await render(views['main'].view);
  const labels = texts(tree);
  assert.equal(labels.includes('已选定'), false, 'the ticked row no longer repeats a badge');
  const checked = descendants(tree).filter(node => node.props && node.props.role === 'checkbox' && node.props['aria-checked'] === true);
  assert.equal(checked.length, 1, 'exactly one row is ticked');
  const mark = descendants(checked[0]).find(node => (node.children || []).join('') === '✓');
  assert.ok(mark, 'the ticked row shows a check mark');
  const highlighted = descendants(tree).find(node => node.props && node.props.style && String(node.props.style.border || '').includes('--dsw-alias-brand-primary'));
  assert.ok(highlighted, 'the ticked row is highlighted');
  checked[0].props.onClick(); // 再点一次取消
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(countPosts(), base + 2);
  const posts = calls.filter(call => call.path.includes('/selection/set') && call.options && call.options.method === 'POST');
  assert.deepEqual(JSON.parse(posts[posts.length - 1].options.body).selections, []);
});

test('ticking several knowledge bases keeps the earlier ones and select-all covers every base', async () => {
  const { views } = await loadPlugin();
  const posts = () => calls.filter(call => call.path.includes('/selection/set') && call.options && call.options.method === 'POST');
  const base = posts().length;
  let tree = await render(views['main'].view);
  const rows = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
  assert.equal(rows.length, 2);
  assert.ok(buttonLabels(tree).includes('全选当前'));
  rows[0].props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  tree = await render(views['main'].view);
  const second = descendants(tree).filter(node => node.props && node.props.role === 'checkbox');
  second[1].props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  const sent = posts();
  assert.equal(sent.length, base + 2);
  const body = JSON.parse(sent[sent.length - 1].options.body);
  assert.deepEqual(body.selections.map(entry => entry.knowledgeBaseId), ['kb-own', 'kb-sub'], 'the second tick keeps the first one');
  tree = await render(views['main'].view);
  const labels = texts(tree);
  assert.ok(labels.some(label => label.includes('已选 2 / 2')));
  assert.equal(descendants(tree).filter(node => node.props && node.props.role === 'checkbox' && node.props['aria-checked'] === true).length, 2);
  // 两个库都勾上以后，「全选所有」变成「取消全选」，点一次清空。
  assert.ok(buttonLabels(tree).includes('取消当前'));
  const clearAll = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '取消当前');
  clearAll.props.onClick();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(JSON.parse(posts()[posts().length - 1].options.body).selections, []);
});

test('panel icon renders an svg', async () => {
  const { views } = await loadPlugin();
  const icon = views['sidebar.panellist'].view({ size: 20 });
  assert.equal(icon.type, 'svg');
});

test('the Codex/Claude import flow is gone', async () => {
  const { source } = await loadPlugin();
  assert.doesNotMatch(source, /scanImports/);
  assert.doesNotMatch(source, /importServers/);
  assert.doesNotMatch(source, /Codex|Claude/);
});

test('setup asks only for the API key while path and client id are being detected', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  const inputs = descendants(await render(views['main'].view)).filter(node => node.type === 'input');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].props.type, 'password');
});

test('step 1 opens the IMA open platform in the default browser for client-app handoff', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  const links = descendants(tree).filter(node => node.type === 'a' && node.props.href === 'https://ima.qq.com/agent-interface');
  assert.equal(links.length, 1);
  assert.equal(links[0].props.target, '_blank', 'the system browser opens the page, not the sidebar webview');
  assert.match(links[0].props.rel, /noopener/);
  assert.match(links[0].props.rel, /noreferrer/);
  assert.ok((links[0].children || []).join('').includes('获取 API Key 和 Client ID'));
  assert.equal(descendants(tree).some(node => node.type === 'button' && (node.children || []).join('').includes('获取 API Key 和 Client ID')), false, 'the API-key entry is not routed through the embedded browser');
});

test('one-click setup starts a fresh conversation with a non-secret prompt', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const startIndex = createdSessions.length;
  const promptIndex = queuedSessionPrompts.length;
  const openedIndex = openedSessions.length;
  const { views } = await loadPlugin();
  const tree = await render(views['main'].view);
  const button = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '一键 AI 配置');
  assert.ok(button, 'the one-click setup CTA is visible when not configured');
  await button.props.onClick();
  assert.equal(createdSessions.length, startIndex + 1);
  assert.equal(queuedSessionPrompts.length, promptIndex + 1);
  assert.equal(queuedSessionPrompts[promptIndex].mode, 'queue');
  assert.match(queuedSessionPrompts[promptIndex].parts[0].text, /不要.*凭据.*聊天/);
  assert.doesNotMatch(queuedSessionPrompts[promptIndex].parts[0].text, /sk-test|IMA-TOKEN=/);
  assert.deepEqual(openedSessions.slice(openedIndex), [createdSessions[startIndex].id]);
});

test('per-step AI assist buttons queue a progress-aware non-secret prompt', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const previousBootstrap = bootstrapPayload;
  const previousDraft = draftPayload;
  bootstrapPayload = { ...previousBootstrap, bridge: { ok: false, extensionConnected: false } };
  draftPayload = { ok: true, draft: { key: 'sk-draft', path: '', client: '', cookie: '' } };
  const openedIndex = openedSessions.length;
  try {
    const startIndex = createdSessions.length;
    const promptIndex = queuedSessionPrompts.length;
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    const labels = buttonLabels(tree);
    assert.equal(labels.filter(label => label === 'AI 辅助配置').length, 1, 'step 3 offers AI assist while the bridge is down');
    const assist = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === 'AI 辅助配置');
    await assist.props.onClick();
    const text = queuedSessionPrompts[promptIndex].parts[0].text;
    assert.match(text, /当前配置进度/);
    assert.match(text, /浏览器桥：未连接/);
    assert.match(text, /第 3 步的控制台脚本/);
    assert.match(text, /console-snippet/);
    assert.doesNotMatch(text, /sk-draft|IMA-TOKEN=/);
    assert.equal(createdSessions.length, startIndex + 1);
    assert.deepEqual(openedSessions.slice(openedIndex), [createdSessions[startIndex].id]);
  } finally {
    bootstrapPayload = previousBootstrap;
    draftPayload = previousDraft;
  }
});

test('setup form is prefilled from the saved draft and the draft save posts without validation', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  draftPayload = { ok: true, draft: { key: 'sk-draft', path: '/tmp/draft-server.mjs', client: '', cookie: 'IMA-TOKEN=t; IMA-UID=u; IMA-REFRESH-TOKEN=r' } };
  try {
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    // 草稿里的 API Key 自动填回空表单；路径走自动识别提示
    const inputs = descendants(tree).filter(node => node.type === 'input' || node.type === 'textarea');
    assert.ok(inputs.some(node => node.props.value === 'sk-draft'), 'API key is restored from the draft');
    const advanced=descendants(tree).find(n=>n.type==='button'&&(n.children||[]).join('').includes('高级配置'));
    assert.ok(advanced);advanced.props.onClick();
    assert.ok(descendants(await render(views['main'].view)).some(n=>n.type==='input'&&n.props.value==='/tmp/draft-server.mjs'),'draft path wins over bootstrap detection');
    // 自动抓取模式下 Cookie 区是折叠的；展开后再确认草稿 Cookie 已填回
    const disclosure = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    assert.ok(disclosure, 'the manual cookie disclosure is present');
    await disclosure.props.onClick();
    const expanded = await render(views['main'].view);
    const expandedInputs = descendants(expanded).filter(node => node.type === 'input' || node.type === 'textarea');
    assert.ok(expandedInputs.some(node => typeof node.props.value === 'string' && node.props.value.includes('IMA-TOKEN=')), 'cookie is restored from the draft');
    // 保存草稿不做四步校验，把当前表单原样记到后台
    const saveDraft = descendants(expanded).find(node => node.type === 'button' && (node.children || []).join('') === '保存草稿');
    assert.ok(saveDraft, 'the draft save button is visible');
    await saveDraft.props.onClick();
    assert.equal(draftSaves.length, 1);
    assert.equal(draftSaves[0].key, 'sk-draft');
    assert.match(draftSaves[0].cookie, /IMA-TOKEN=/);
  } finally {
    // 别把这份草稿漏给后面的用例
    draftPayload = { ok: true, draft: null };
  }
});

test('setup does not offer the unverified AI-driven browser import', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  const buttons = buttonLabels(await render(views['main'].view));
  assert.ok(!buttons.includes('在 DSH 浏览器中登录并导入'));
  assert.ok(!buttons.includes('登录授权'), 'the opencli login button is gone');
  assert.ok(!buttons.includes('完成授权'), 'the opencli capture button is gone');
  assert.ok(buttons.includes('保存连接'));
});

test('each setup step reports its own status', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  let tree = await render(views['main'].view);
  let labels = texts(tree);
  assert.ok(labels.includes('填 API Key'));
  assert.ok(labels.includes('在浏览器里登录 IMA'));
  assert.ok(labels.includes('抓取 Cookie'));
  assert.ok(labels.includes('保存连接'));
  assert.equal(labels.filter(label => label === '未完成').length, 4);
  // 填了 key，第 1 步就变成已完成，其余三步保持未完成。
  const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
  key.props.onChange({ target: { value: 'sk-test' } });
  tree = await render(views['main'].view);
  labels = texts(tree);
  assert.equal(labels.filter(label => label === '已完成').length, 1);
  assert.equal(labels.filter(label => label === '未完成').length, 3);
});

test('saving before the cookie is captured marks the missing step instead of a vague error', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const { views } = await loadPlugin();
  let tree = await render(views['main'].view);
  const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
  key.props.onChange({ target: { value: 'sk-test' } });
  tree = await render(views['main'].view);
  const form = descendants(tree).find(node => node.type === 'form');
  assert.ok(form, 'the setup form should exist');
  form.props.onSubmit({ preventDefault() {} });
  tree = await render(views['main'].view);
  const labels = texts(tree);
  assert.equal(labels.filter(label => label === '还差这一步').length, 1);
  assert.ok(labels.some(label => label.includes('先把上面标成「还差这一步」的步骤做完')));
});

test('a ready IMA connection collapses the card and blocks a duplicate connection', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima' };
  const { views } = await loadPlugin();
  let tree = await render(views['main'].view);
  assert.ok(texts(tree).some(label => label.includes('目录可访问')));
  assert.equal(descendants(tree).filter(node => node.type === 'input' && node.props.type==='password').length, 0);
  const head = descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置');
  assert.ok(head, 'connection card head should be clickable');
  head.props.onClick();
  tree = await render(views['main'].view);
  assert.ok(texts(tree).some(label => label.includes('已有可用的 IMA 连接（ima）')));
  assert.equal(descendants(tree).filter(node => node.type === 'input').length, 0);
  assert.equal(buttonLabels(tree).includes('保存连接'), false);
});

test('panel header shows the plugin version', async () => {
  const { views } = await loadPlugin();
  const labels = texts(await render(views['main'].view));
  assert.ok(labels.includes('v0.1.0'));
});

test('an already saved connection shows one clear reset action instead of editable fields', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima-plugin' };
  connectorServers = [{ id: 'srv-1', name: 'ima-plugin', state: 'on' }];
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const head = descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置');
    assert.ok(head, 'connection card head should be clickable');
    head.props.onClick();
    tree = await render(views['main'].view);
    let labels = texts(tree);
    assert.ok(labels.some(label => label.includes('已保存全部配置')));
    assert.equal(descendants(tree).filter(node => node.type === 'input').length, 0, 'no empty inputs for a saved connection');
    assert.equal(labels.filter(label => label === '未完成').length, 0, 'saved steps are not shown as to-do');
    assert.equal(buttonLabels(tree).includes('重新配置'), false, 'there is no separate in-place reconfigure mode');
    assert.equal(buttonLabels(tree).filter(label => label === '解除全部配置').length, 1);
    assert.ok(labels.some(label => label.includes('已保存的 API Key / Cookie 和本地草稿')));
  } finally {
    connectorServers = [];
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('clear all settings removes the saved connection and draft, then returns to a fresh form', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima-plugin' };
  connectorServers = [{ id: 'srv-1', name: 'ima-plugin', state: 'on' }];
  sessionData.set('ima-guide:login-started', '1');
  try {
    const { views } = await loadPlugin();
    const removalStart = removals.length;
    const clearStart = draftClears.length;
    let tree = await render(views['main'].view);
    const head = descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置');
    head.props.onClick();
    tree = await render(views['main'].view);
    const remove = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '解除全部配置');
    assert.ok(remove, 'the clear-all action is offered');
    await remove.props.onClick();
    assert.deepEqual(removals.slice(removalStart), [{ id: 'srv-1', revision: 'revision-1' }]);
    assert.equal(draftClears.length, clearStart + 1, 'the local setup draft is cleared too');
    assert.equal(sessionData.has('ima-guide:login-started'), false, 'the old login progress marker is cleared');
    tree = await render(views['main'].view);
    assert.ok(texts(tree).some(label => label.includes('已解除 IMA 连接并清除本地草稿')));
    assert.ok(buttonLabels(tree).includes('保存连接'), 'the empty setup form is back immediately');
    assert.equal(descendants(tree).filter(node => node.type === 'input' && node.props.type === 'password').length, 1);
  } finally {
    connectorServers = [];
    statusPayload = { state: 'tools-visible', ready: 'ima' };
    sessionData.delete('ima-guide:login-started');
  }
});

test('clear all settings retries with the refreshed DSH revision after a conflict', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima-plugin' };
  connectorServers = [{ id: 'srv-1', name: 'ima-plugin', state: 'on' }];
  try {
    const { views } = await loadPlugin();
    const removalStart = removals.length;
    let tree = await render(views['main'].view);
    descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置').props.onClick();
    tree = await render(views['main'].view);
    const remove = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '解除全部配置');
    removeResults.push({ ok: false, error: { code: 'connectors/conflict', message: 'connector rows changed' } });
    const clicked = remove.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 0));
    await render(views['main'].view);
    await clicked;
    tree = await render(views['main'].view);
    assert.deepEqual(removals.slice(removalStart), [
      { id: 'srv-1', revision: 'revision-1' },
      { id: 'srv-1', revision: 'revision-2' },
    ]);
    assert.ok(texts(tree).some(label => label.includes('已解除 IMA 连接并清除本地草稿')));
    assert.ok(buttonLabels(tree).includes('保存连接'));
  } finally {
    connectorServers = [];
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('a DSH ok:false removal result is shown as an error and keeps the connection intact', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima-plugin' };
  connectorServers = [{ id: 'srv-1', name: 'ima-plugin', state: 'on' }];
  try {
    const { views } = await loadPlugin();
    const removalStart = removals.length;
    const clearStart = draftClears.length;
    let tree = await render(views['main'].view);
    descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置').props.onClick();
    tree = await render(views['main'].view);
    const remove = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '解除全部配置');
    removeResults.push({ ok: false, error: { code: 'connectors/refused', message: 'the server row is still running' } });
    await remove.props.onClick();
    tree = await render(views['main'].view);
    assert.deepEqual(removals.slice(removalStart), [{ id: 'srv-1', revision: 'revision-1' }]);
    assert.equal(draftClears.length, clearStart, 'a failed removal must not clear the draft');
    const labels = texts(tree);
    assert.ok(labels.some(label => label.includes('解除 IMA 连接失败')), 'the failure is not reported as success');
    assert.ok(labels.some(label => label.includes('the server row is still running')), 'the underlying DSH error is shown');
    assert.equal(labels.some(label => label.includes('已解除 IMA 连接')), false);
    assert.ok(buttonLabels(tree).includes('解除全部配置'));
    assert.equal(buttonLabels(tree).includes('保存连接'), false);
  } finally {
    connectorServers = [];
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('clear all settings also scrubs the draft on a host without /draft/clear', async () => {
  statusPayload = { state: 'tools-visible', ready: 'ima-plugin' };
  connectorServers = [{ id: 'srv-1', name: 'ima-plugin', state: 'on' }];
  try {
    const { views } = await loadPlugin();
    draftClearStatus = 404;
    const saveStart = draftSaves.length;
    let tree = await render(views['main'].view);
    descendants(tree).find(node => node.type === 'button' && node.props['aria-label']==='连接配置').props.onClick();
    tree = await render(views['main'].view);
    const remove = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '解除全部配置');
    await remove.props.onClick();
    tree = await render(views['main'].view);
    assert.deepEqual(draftSaves.slice(saveStart), [{ path: '__ima_dsh_setup_cleared__' }]);
    const labels = texts(tree);
    assert.ok(labels.some(label => label.includes('已解除 IMA 连接并清除本地草稿')));
    assert.ok(buttonLabels(tree).includes('保存连接'));
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    assert.equal(key.props.value, '', 'old input is blank on the fresh form');
  } finally {
    connectorServers = [];
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('a cleared-draft tombstone is ignored when the panel loads', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const previousDraft = draftPayload;
  draftPayload = { ok: true, draft: { path: '__ima_dsh_setup_cleared__' } };
  try {
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    const inputs = descendants(tree).filter(node => node.type === 'input' || node.type === 'textarea');
    assert.equal(inputs.some(node => node.props.value === '__ima_dsh_setup_cleared__'), false);
    assert.equal(inputs.find(node => node.type === 'input' && node.props.type === 'password').props.value, '');
  } finally {
    draftPayload = previousDraft;
  }
});

test('manual steps stay folded until requested, even without the opencli bridge', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const previous = bootstrapPayload;
  bootstrapPayload = { ...previous, bridge: { ok: false, extensionConnected: false } };
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const buttons = buttonLabels(tree);
    assert.ok(!buttons.includes('在 DSH 浏览器中登录并导入'));
    assert.ok(!buttons.includes('完成授权'), 'the opencli capture button is gone');
    assert.ok(!buttons.includes('复制代码'), 'the manual steps do not crowd the default view');
    assert.ok(buttons.some(label => label.includes('手动填入 Cookie')), 'the manual fold is offered as a fallback');
    assert.equal(descendants(tree).filter(node => node.type === 'textarea').length, 0);
    const openManual = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    openManual.props.onClick();
    tree = await render(views['main'].view);
    const expandedButtons = buttonLabels(tree);
    assert.ok(expandedButtons.includes('复制代码'));
    assert.ok(expandedButtons.includes('保存连接'));
    const links = descendants(tree).filter(node => node.type === 'a' && String(node.props.href || '').includes('ima.qq.com'));
    assert.deepEqual(links.map(node => node.props.href), ['https://ima.qq.com/agent-interface'], 'only the API-key help link goes to the system browser; login uses a host button');
    const labels = texts(tree);
    assert.ok(labels.some(label => label.includes('console-snippet')));
    assert.equal(descendants(tree).filter(node => node.type === 'textarea').length, 1, 'the cookie box is visible after expanding manual setup');
  } finally {
    bootstrapPayload = previous;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('login opens IMA in the host sidebar browser without creating an AI conversation', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const startIndex = createdSessions.length;
  try {
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    assert.equal(descendants(tree).some(node => node.type === 'a' && /^https:\/\/ima\.qq\.com\/?$/.test(String(node.props.href || ''))), false, 'the login page is not an external link');
    const button = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '在 DSH 内置浏览器中登录');
    assert.ok(button);
    const tabStart = browserTabs.length;
    const callStart = calls.length;
    const openStart = windowOpens.length;
    await button.props.onClick();
    assert.equal(browserTabs.length, tabStart + 1, 'exactly one sidebar tab is opened');
    assert.equal(browserTabs[tabStart].kind, 'browser');
    const opened = browserTabs[tabStart].options;
    assert.deepEqual(Object.keys(opened), ['params'], 'only params is passed to the host sidebar browser');
    assert.equal(opened.params.url, 'https://ima.qq.com/');
    assert.ok(!calls.slice(callStart).some(item => item.path.includes('/api/bcdp/')), 'the panel never drives the agent CDP browser');
    assert.equal(windowOpens.length, openStart, 'nothing is opened in the system browser');
    assert.equal(createdSessions.length, startIndex);
  } finally {
    draftPayload = { ok: true, draft: null };
  }
});

test('without the host sidebar browser the login page falls back to the system browser', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const previous = sidebarBrowserAvailable;
  sidebarBrowserAvailable = false;
  try {
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    const button = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '在 DSH 内置浏览器中登录');
    const tabStart = browserTabs.length;
    const openStart = windowOpens.length;
    await button.props.onClick();
    assert.equal(browserTabs.length, tabStart, 'no sidebar tab is opened when the browser tab is unavailable');
    assert.equal(windowOpens.length, openStart + 1);
    assert.equal(windowOpens[openStart].url, 'https://ima.qq.com/');
  } finally {
    sidebarBrowserAvailable = previous;
    draftPayload = { ok: true, draft: null };
  }
});

test('manual mode warns about a cookie without login state and refuses to save it', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  saves.length = 0;
  const previous = bootstrapPayload;
  bootstrapPayload = { ...previous, bridge: { ok: false, extensionConnected: false } };
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const openManual = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    assert.ok(openManual);
    openManual.props.onClick();
    tree = await render(views['main'].view);
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    key.props.onChange({ target: { value: 'sk-test' } });
    tree = await render(views['main'].view);
    const textarea = descendants(tree).find(node => node.type === 'textarea');
    textarea.props.onChange({ target: { value: 'x-ima-cookie: IMA-GUID=abc; PLATFORM=web' } });
    tree = await render(views['main'].view);
    assert.ok(texts(tree).some(label => label.includes('IMA-TOKEN')), 'the incomplete cookie is called out');
    const form = descendants(tree).find(node => node.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.length, 0, 'an incomplete cookie is never saved');
  } finally {
    bootstrapPayload = previous;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('manual mode saves a pasted cookie after stripping the header prefix', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  saves.length = 0;
  const previous = bootstrapPayload;
  bootstrapPayload = { ...previous, bridge: { ok: false, extensionConnected: false } };
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const openManual = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    assert.ok(openManual);
    openManual.props.onClick();
    tree = await render(views['main'].view);
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    key.props.onChange({ target: { value: 'sk-test' } });
    tree = await render(views['main'].view);
    const textarea = descendants(tree).find(node => node.type === 'textarea');
    textarea.props.onChange({ target: { value: 'x-ima-cookie: IMA-GUID=abc; IMA-TOKEN=tok; IMA-UID=42' } });
    tree = await render(views['main'].view);
    const form = descendants(tree).find(node => node.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.length, 1);
    const cookie = saves[0].env.find(item => item.key === 'IMA_COOKIE');
    assert.equal(cookie.value, 'IMA-GUID=abc; IMA-TOKEN=tok; IMA-UID=42');
  } finally {
    bootstrapPayload = previous;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('manual mode says so when the console snippet has not been loaded yet', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  const previous = bootstrapPayload;
  bootstrapPayload = { ...previous, bridge: { ok: false, extensionConnected: false }, manual: null };
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const openManual = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    assert.ok(openManual);
    openManual.props.onClick();
    tree = await render(views['main'].view);
    const labels = texts(tree);
    assert.ok(labels.some(label => label.includes('重启一次 DSH')));
    assert.equal(buttonLabels(tree).includes('复制代码'), false);
  } finally {
    bootstrapPayload = previous;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('authorizing from the DSH browser reads the login state, fills the local cookie and saves without an AI prompt', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  saves.length = 0;
  draftSaves.length = 0;
  const promptStart = queuedSessionPrompts.length;
  let executed = null;
  webviews.push({
    getURL: () => 'https://ima.qq.com/',
    executeJavaScript: async (code, userGesture) => {
      executed = { code, userGesture };
      return JSON.stringify({
        ok: true,
        cookie: 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42; IMA-TOKEN=tok; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2',
        source: 'header+localStorage',
      });
    },
  });
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const authorize = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    assert.ok(authorize, 'step 3 offers in-app authorization');
    await authorize.props.onClick();
    assert.ok(executed, 'the host webview is read in place');
    assert.equal(executed.userGesture, true);
    assert.ok(executed.code.includes('ima-universal-local-storage-accountInfo'));
    assert.ok(executed.code.includes('x-ima-cookie'));
    assert.ok(executed.code.includes('Headers.prototype.set'), 'the probe hooks Headers.set to catch auth headers set inside wrappers');
    assert.ok(!executed.code.includes('trigger.click'), 'the probe never clicks a navigation link that would open a duplicate tab');
    // 真正执行一次面板注入页面的探针：只有请求头环境字段和本地账号字段都齐了才拼接返回。
    let probeTick = null;
    let probeCleared = false;
    const probeStorage = new Map([
      ['ima-universal-local-storage-accountInfo', JSON.stringify({ uid: '42', token: 'tok', refreshToken: 'rt', idType: '1', tokenType: '2' })],
    ]);
    class ProbeXHR { setRequestHeader() {} }
    class ProbeHeaders { constructor() {} set() {} append() {} }
    const probeWindow = { fetch: async () => ({}) };
    const probeContext = {
      location:{origin:"https://ima.qq.com"},
      window: probeWindow,
      XMLHttpRequest: ProbeXHR,
      Headers: ProbeHeaders,
      fetch: async () => ({}),
      localStorage: { getItem: key => (probeStorage.has(key) ? probeStorage.get(key) : null) },
      console: { log() {}, error() {} },
      encodeURIComponent,
      setInterval: fn => { probeTick = fn; return 1; },
      clearInterval: () => { probeCleared = true; },
    };
    const probePromise = vm.runInNewContext(executed.code, probeContext);
    assert.ok(probeTick, 'the probe polls for the request header');
    probeTick();
    assert.equal(probeCleared, false, 'localStorage alone never resolves the probe');
    ProbeXHR.prototype.setRequestHeader.call({}, 'x-ima-cookie', 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=9; IMA-TOKEN=stale');
    probeTick();
    assert.equal(probeCleared, true);
    const probeResult = JSON.parse(await probePromise);
    assert.deepEqual(probeResult, {
      ok: true,
      cookie: 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42; IMA-TOKEN=tok; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2',
      source: 'header+localStorage',
    }, 'the in-app probe keeps environment fields and fresh account fields together');
    tree = await render(views['main'].view);
    assert.equal(queuedSessionPrompts.length, promptStart, 'no secret is sent to an AI conversation');
    assert.equal(draftSaves.length, 0, 'the auth click does not write a draft');
    const authorizeAfter = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    assert.equal(authorizeAfter, undefined, 'once captured the button is replaced by a captured badge');
    assert.ok(texts(tree).some(label => label.includes('Cookie 格式已填写')), 'step 2 and step 3 show done');
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    key.props.onChange({ target: { value: 'sk-test' } });
    tree = await render(views['main'].view);
    const form = descendants(tree).find(node => node.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.length, 1);
    const cookie = saves[0].env.find(item => item.key === 'IMA_COOKIE');
    assert.equal(cookie.value, 'IMA-GUID=guid-1; PLATFORM=H5; IMA-UID=42; IMA-TOKEN=tok; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2');
  } finally {
    webviews.length = 0;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('browser authorization refuses an account-only cookie without the request-header environment fields', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  saves.length = 0;
  webviews.push({
    getURL: () => 'https://ima.qq.com/',
    executeJavaScript: async () => JSON.stringify({
      ok: true,
      cookie: 'IMA-UID=42; IMA-TOKEN=tok; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2',
      source: 'localStorage',
    }),
  });
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const authorize = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    await authorize.props.onClick();
    tree = await render(views['main'].view);
    const authorizeAfter = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    assert.ok(authorizeAfter, 'the button stays available for a retry');
    assert.ok(!texts(tree).some(label => label.includes('Cookie 格式已填写')), 'account-only data must not be marked captured');
    assert.ok(texts(tree).some(label => label.includes('还没等到带 x-ima-cookie 的请求')), 'the user is told that the environment fields were missing');
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    key.props.onChange({ target: { value: 'sk-test' } });
    tree = await render(views['main'].view);
    const openManual = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('').includes('手动填入 Cookie'));
    if (openManual) {
      openManual.props.onClick();
      tree = await render(views['main'].view);
    }
    const textarea = descendants(tree).find(node => node.type === 'textarea');
    textarea.props.onChange({ target: { value: 'IMA-UID=42; IMA-TOKEN=tok; IMA-REFRESH-TOKEN=rt; UID-TYPE=1; TOKEN-TYPE=2' } });
    tree = await render(views['main'].view);
    const form = descendants(tree).find(node => node.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.length, 0, 'saving is refused when only account fields are present');
  } finally {
    webviews.length = 0;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('browser authorization reports a missing login instead of saving a partial cookie', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  saves.length = 0;
  webviews.push({
    getURL: () => 'https://ima.qq.com/',
    executeJavaScript: async () => JSON.stringify({ ok: false, error: 'login-missing' }),
  });
  try {
    const { views } = await loadPlugin();
    let tree = await render(views['main'].view);
    const authorize = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    await authorize.props.onClick();
    tree = await render(views['main'].view);
    const authorizeAfter = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    assert.ok(authorizeAfter, 'the button stays available for a retry');
    assert.ok(!texts(tree).some(label => label.includes('Cookie 格式已填写')), 'nothing is marked captured without a complete login state');
    const key = descendants(tree).find(node => node.type === 'input' && node.props.type === 'password');
    key.props.onChange({ target: { value: 'sk-test' } });
    webviews.length = 0;
    tree = await render(views['main'].view);
    const form = descendants(tree).find(node => node.type === 'form');
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(saves.length, 0, 'saving is refused while the cookie is missing');
  } finally {
    webviews.length = 0;
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('opening the host IMA login page is remembered across panel remounts', async () => {
  statusPayload = { state: 'tools-missing', ready: '' };
  sessionData.clear();
  webviews = [];
  try {
    const first = await loadPlugin();
    const firstTree = await render(first.views['main'].view);
    const login = descendants(firstTree).find(node => node.type === 'button' && (node.children || []).join('') === '在 DSH 内置浏览器中登录');
    await login.props.onClick();
    assert.equal(sessionData.get('ima-guide:login-started'), '1');
    const { views } = await loadPlugin();
    const tree = await render(views['main'].view);
    const labels = texts(tree);
    assert.ok(labels.some(label => label.includes('完成 IMA 登录后返回授权')), 'step 2 remains in progress after the panel is reopened');
    const authorize = descendants(tree).find(node => node.type === 'button' && (node.children || []).join('') === '从内置浏览器完成授权');
    assert.ok(authorize, 'step 3 authorization is available without logging in again');
  } finally {
    sessionData.clear();
    statusPayload = { state: 'tools-visible', ready: 'ima' };
  }
});

test('native connector manager is optional: main and sidebar register without remote.connectors root dependency', async()=>{
  const source=await readFile(new URL('../client.js',import.meta.url),'utf8');
  assert.doesNotMatch(source,/return\s*\{\s*inject:\s*\[[^\]]*'remote\.connectors'/);
  assert.match(source,/ctx\.inject\(\["remote\.connectors"\]/);
  const {views}=await loadPlugin();
  assert.ok(views['main']&&views['sidebar.right.pane.tab']);
});


test('catalog count and search icon cannot shrink or wrap in the narrow native sidebar',async()=>{
  statusPayload={state:'tools-visible',ready:'ima'};
  const {views}=await loadPlugin();
  const tree=await render(views['main'].view);
  const search=descendants(tree).find(n=>n.type==='input'&&n.props.type==='search');
  assert.equal(search.props.style.flex,1);assert.equal(search.props.style.minWidth,0);
  const count=descendants(tree).find(n=>n.type==='span'&&n.props.style?.fontVariantNumeric==='tabular-nums');
  assert.ok(count);assert.equal(count.props.style.flexShrink,0);assert.equal(count.props.style.whiteSpace,'nowrap');
});

test('workspace tabs browse confirmed official files, search excerpts, show denial and render citation cards', async()=>{
 statusPayload={state:'tools-visible',ready:'ima-plugin',bridge_current:true};
 const {views}=await loadPlugin();stores.clear();const view=views.main.view;
 let tree=await render(view);
 const button=(label)=>descendants(tree).find(n=>n.type==='button'&&(n.children||[]).join('')===label);
 assert.ok(button('文件'));button('文件').props.onClick();tree=await render(view);
 const select=descendants(tree).find(n=>n.type==='select'&&n.props['aria-label']==='当前浏览知识库');assert.ok(select);
 select.props.onChange({target:{value:'kb-sub'}});tree=await render(view);
 button('定位官方目录').props.onClick();tree=await render(view);
 assert.ok(button('打开'));button('打开').props.onClick();tree=await render(view);
 assert.ok(texts(tree).some(t=>t.includes('示例文件.pdf')));
 const search=descendants(tree).find(n=>n.props['aria-label']==='搜索该库的标题/可检索正文…');assert.ok(search);
 search.props.onChange({target:{value:'关键词'}});tree=await render(view);
 descendants(tree).find(n=>n.type==='form').props.onSubmit({preventDefault(){}});tree=await render(view);
 assert.ok(texts(tree).some(t=>t.includes('关键词片段')));
 // host browser tabs unmount and remount the panel; restored state must
 // retain the exact search results and not cache the authorized preview URL.
 connectorStreamReads=0; // same actual connector revision, new watcher
 for(const key of [...stores.keys()])if(['Panel','Workspace'].includes(key.name))stores.delete(key);
 tree=await render(view);
 assert.ok(texts(tree).some(t=>t.includes('关键词片段')),'directory search survives browser tab round trip');

 button('查看原文').props.onClick();tree=await render(view);
 assert.ok(texts(tree).some(t=>t.includes('220030')));
 button('引用').props.onClick();tree=await render(view);
 assert.ok(texts(tree).some(t=>t.includes('已命中的原文片段')));
 assert.ok(texts(tree).some(t=>t.includes('原文受限')));
 assert.ok(texts(tree).some(t=>t.includes('页 3')));
});

test('narrow sidebar keeps knowledge list inside width and gives checkbox a fixed slot',async()=>{
 statusPayload={state:'tools-visible',ready:'ima-plugin',bridge_current:true};
 const {views}=await loadPlugin();stores.clear();
 const tree=await render(views.main.view);
 const nodes=descendants(tree);
 const row=nodes.find(n=>n.props.role==='checkbox'&&n.props['aria-label']==='深证信（巨潮）公告库');
 assert.ok(row);assert.equal(row.props.style.width,'100%');assert.equal(row.props.style.minWidth,0);assert.equal(row.props.style.maxWidth,'100%');
 const checkbox=row.children.find(n=>n?.props?.['aria-hidden']===true);
 assert.equal(checkbox.props.style.flex,'none');assert.equal(checkbox.props.style.width,16);
 const title=row.children.find(n=>n?.props?.style?.textOverflow==='ellipsis'&&n?.props?.style?.flex===1);
 assert.ok(title);assert.equal(title.props.style.minWidth,0);
 const wrapper=nodes.find(n=>n.props?.style?.display==='flex'&&n.props.style.flexDirection==='column'&&n.props.style.width==='100%'&&n.props.style.overflow==='hidden');
 assert.ok(wrapper);assert.equal(wrapper.props.style.minWidth,0);assert.equal(wrapper.props.style.maxWidth,'100%');
 const list=nodes.find(n=>n.props?.['aria-label']==='知识库');
 assert.ok(list);assert.equal(list.props.style.minWidth,0);assert.equal(list.props.style.maxWidth,'100%');
});
