import { getImaToolStatus } from './status.js';
import { LOGIN_URL, bridgeStatus, captureCookie, detectServerPath, manualSnippet, openLogin, readClientId } from './authorize.js';
import { managedSkillStatus, syncManagedSkill } from './managed-skill.js';
import { createWorkspace } from './workspace.js';
import { parseKnowledgeBases } from './knowledge.js';
import { getSelection, setSelection, MAX_SELECTIONS } from './selection.js';
import { clearDraft, readDraft, saveDraft } from './draft.js';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const inject = ['tools'];

const PREFIX = '/api/ima-guide';
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function reply(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: HEADERS });
}

// Defense in depth for browser requests. Host authentication remains the
// authority; these checks do not authenticate arbitrary local HTTP clients.
function sameOrigin(request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (!origin) return true;
  try { return origin === new URL(request.url).origin; } catch { return false; }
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
      calls: [{ type: 'tool-call', id: `ima-guide-${randomUUID()}`, name, arguments: JSON.stringify(args ?? {}) }],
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
  if (!data || typeof data !== 'object' || data.ok === false || (data.code !== undefined && Number(data.code)!==0)) return {ok:false,error:'IMA returned an invalid or failed response'};
  return { ok: true, text, data };
}

const CATALOG_TTL = 20_000;
const MAX_BODY = 256 * 1024;
function jsonRequest(request) {
  if (!sameOrigin(request)) return reply({ok:false,error:"Cross-origin request rejected"},403);
  if (!(request.headers.get("content-type")||"").toLowerCase().startsWith("application/json")) return reply({ok:false,error:"JSON required"},415);
  return null;
}
async function boundedJson(request) {
  if (Number(request.headers.get("content-length")) > MAX_BODY) throw new Error("Request too large");
  const reader=request.body?.getReader();
  if(!reader)throw new Error("JSON body required");
  let size=0;const chunks=[];
  try {
    for (;;) {
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;if(size>MAX_BODY)throw new Error("Request too large");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { void reader.cancel().catch(()=>{});reader.releaseLock(); }
}
function createCatalog(ctx) {
  let entry=null, inflight=null;
  const current=()=>getImaToolStatus(ctx.tools).ready;
  async function load({force=false, signal, server=current(), revision=""}={}) {
    if(!server || server!==current()) throw new Error("IMA 知识库工具未就绪或连接已变化");
    const identify=()=>{const tool=ctx.tools.get?.(`mcp__${server}__list_knowledge_bases_full`);return tool?.id||tool?.name||server;};
    const identity=identify();
    revision=revision||((entry?.server===server&&entry?.identity===identity)?entry.revision:"")||"";
    if(!force && entry && entry.server===server && entry.identity===identity && (!revision || entry.revision===revision) && Date.now()-entry.at<CATALOG_TTL)return entry;
    if(inflight && inflight.server===server && inflight.identity===identity && (!revision || inflight.revision===revision))return inflight.promise;
    const task={server,identity,revision,promise:null};
    task.promise=(async()=>{
      const outcome=await callTool(ctx,`mcp__${server}__list_knowledge_bases_full`,{},AbortSignal.timeout(35_000));
      if(!outcome.ok)throw new Error("IMA 知识库列表查询失败，请检查授权、网络或连接状态");
      if(!Array.isArray(outcome.data?.knowledge_bases))throw new Error("IMA 知识库列表格式异常，不能视为无结果");
      if(server!==current()||identify()!==identity)throw new Error("IMA 连接已变化，请刷新知识库列表");
      const items=parseKnowledgeBases(outcome.data);
      if(outcome.data.knowledge_bases.length && !items.length)throw new Error("IMA 返回的知识库无法识别");
      entry={server,identity,revision,items,at:Date.now()};
      return entry;
    })().finally(()=>{if(inflight===task)inflight=null;});
    inflight=task;
    const result=await task.promise;
    signal?.throwIfAborted?.();
    return result;
  }
  return {load,invalidate(){entry=null;}};
}

async function runtimeToolStatus(ctx,signal) {
  const status=getImaToolStatus(ctx.tools);
  if(status.ready==="ima-plugin"&&status.bridge_visible){
    try{
      const probe=await callTool(ctx,"mcp__ima-plugin__get_bridge_status",{},signal||AbortSignal.timeout(5000));
      status.bridge_build=probe.ok?String(probe.data?.bridge_build||"").slice(0,100):null;
      status.bridge_current=Boolean(probe.ok&&probe.data?.reference_schema==="indexed-evidence-v1"&&probe.data?.bridge_build==="0.4.5-workspace.4");
    }catch{status.bridge_current=false;}
  }else if(status.ready==="ima-plugin"){status.bridge_current=false;}
  status.managed_skill=await managedSkillStatus();
  if(status.managed_skill==='managed_outdated')status.recommendation+=' 检测到旧落盘技能；使用面板同步已知旧版后再调用 /ima-knowledge-rag。当前优先使用 ima_ask_with_sources。';
  return status;
}
export function apply(ctx) {
  const catalog = createCatalog(ctx);
  const workspace=createWorkspace({catalog,callTool:(name,args,signal)=>callTool(ctx,name,args,signal),current:()=>getImaToolStatus(ctx.tools).ready,getSelection});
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
    async execute(_args,exec) { return runtimeToolStatus(ctx,exec?.signal); },
  }));

  // 模型在对话框里问「用选中的知识库」时先调这个，拿到 id 再去问 IMA。
  ctx.effect(() => ctx.tools.register({
    name: 'ima_selected_knowledge_base',
    description: 'Return the IMA knowledge bases ticked in the current conversation. When ticked, call ima_ask_with_sources with library_id=entry.id and server; label results by title. If too few distinct cases, use its search_id for at most two targeted follow-ups in the same library; do not query other bases. When none are ticked, choose suitable bases and tell the user. An identity or storage error is not an empty selection.',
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
      let selections = Array.isArray(found.selections) ? found.selections : (found.selection ? [found.selection] : []);
      if(selections.length) {
        const {server,items}=await catalog.load({force:true,signal:exec?.signal});
        const map=new Map(items.map(item=>[item.id,item]));
        selections=selections.map(saved=>{
          const actual=map.get(saved.id);
          // Old records remain visible, but their connection was never
          // recorded. They must be explicitly reselected; do not guess.
          if(!actual || saved.server!==server || !saved.askId || saved.askId!==actual.askId) return {...saved,unverifiedAskId:saved.askId||saved.unverifiedAskId,askId:null,askIdVerified:false};
          return {...saved,...actual,server,askIdVerified:true};
        });
      }
      let note = 'No knowledge base is ticked in the panel; choose suitable knowledge bases yourself from list_knowledge_bases_full and tell the user which ones you used.';
      if (selections.length === 1) note = 'Prefer ima_ask_with_sources with library_id=selection.id and server; it syncs right-sidebar citations. If multiple cases are requested and the first query is insufficient, pass its search_id for up to two different-angle follow-ups in this same library. Do not query other knowledge bases.';
      if (selections.length > 1) note = `The user ticked ${selections.length} knowledge bases: use ima_ask_with_sources with library_id = entry.id and server, then merge evidence-supported findings and label each finding with its knowledge base title. Do not query knowledge bases outside this list.`;
      if (selections.some(entry => !entry.askId)) note = 'Some selected knowledge bases have no verified askId. Do not guess an ID or query those entries; ask the user to reselect them or identify a verified ask ID from the same IMA connection. Do not query unselected bases.';
      return { ok: true, ...found, selections, selection:selections[0]||null, server:selections[0]?.server||null, note };
    },
  }));

  ctx.effect(() => ctx.tools.register({
    name:'ima_ask_with_sources',
    description:'Ask a verified IMA knowledge base in strict evidence mode and publish citation cards to the current conversation sidebar. Use the selected entry.id from ima_selected_knowledge_base or current catalog; no guessed ID. Never treat generated draft as factual. For multi-case recall, first call without search_id, then use the returned search_id for up to two distinct targeted queries within the same library. Use query_id + citation_id for evidence; distinct media is not distinct events.',
    parameters:{type:'object',properties:{library_id:{type:'string'},question:{type:'string'},server:{type:'string'},search_id:{type:'string',description:'Only for a bounded follow-up in the same active query collection; use exact ID returned by the first call'}},required:['library_id','question'],additionalProperties:false},
    output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,exec){return workspace.ask({threadId:exec?.agent?.id,libraryId:args.library_id,question:args.question,server:args.server,searchId:args.search_id},exec?.signal,{fromChat:true});}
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

    add(`${PREFIX}/status`, ['GET'], async request => reply({ok:true,status:await runtimeToolStatus(ctx,request.signal)}));

    add(`${PREFIX}/skill/sync`, ['POST'], async request=>{
      const blocked=jsonRequest(request);if(blocked)return blocked;
      try{await boundedJson(request);const result=await syncManagedSkill();return reply({ok:true,...result});}
      catch{return reply({ok:false,error:'技能同步失败；原有自定义技能未被强制覆盖'},409);}
    });
    add(`${PREFIX}/workspace`, ['POST'], async request => {
      const blocked=jsonRequest(request);if(blocked)return blocked;
      let body;try{body=await boundedJson(request);}catch{return reply({ok:false,error:'Invalid or oversized JSON'},400);}
      try{return reply({ok:true,result:await workspace.act(body,signalOf(request))});}
      catch(error){return reply({ok:false,error:String(error.message||error).slice(0,240)},400);}
    });
    add(`${PREFIX}/workspace/evidence`, ['GET'], async request=>{
      if(!sameOrigin(request))return reply({ok:false,error:'Cross-origin request rejected'},403);
      try{return reply({ok:true,items:await workspace.evidence(new URL(request.url).searchParams.get('threadId'),signalOf(request),new URL(request.url).searchParams.get('revision')||'')});}
      catch(error){return reply({ok:false,error:String(error.message||error).slice(0,240)},400);}
    });
    add(`${PREFIX}/version`, ['GET'], async () => reply({ ok: true, version: await readVersion() }));

    // 连接配置草稿：填到一半可以先存后台，重开面板自动填回。
    // 同一路径只能注册一次（host 按 exact path 判重），所以写入走单独的 /draft/save。
    add(`${PREFIX}/draft`, ['GET'], async request => {
      if (!sameOrigin(request)) return reply({ ok: false, error: 'Cross-origin request rejected' }, 403);
      try { return reply({ ok: true, draft: await readDraft() }); }
      catch { return reply({ ok: false, error: 'Could not read setup draft' }, 500); }
    });
    add(`${PREFIX}/draft/save`, ['POST'], async request => {
      if (!sameOrigin(request)) return reply({ ok: false, error: 'Cross-origin request rejected' }, 403);
      if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) return reply({ ok: false, error: 'JSON required' }, 415);
      let body = null;
      try { body = await boundedJson(request); } catch { return reply({ok:false,error:'Invalid or oversized JSON'},400); }
      try { await saveDraft(body); return reply({ ok: true }); }
      catch (error) { return reply({ ok: false, error: (error && error.message) || 'Could not save setup draft' }, 400); }
    });
    add(`${PREFIX}/draft/clear`, ['POST'], async request => {
      if (!sameOrigin(request)) return reply({ ok: false, error: 'Cross-origin request rejected' }, 403);
      if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) return reply({ ok: false, error: 'JSON required' }, 415);
      try { await clearDraft(); return reply({ ok: true }); }
      catch { return reply({ ok: false, error: 'Could not clear setup draft' }, 500); }
    });

    // 一键配置需要的全部前置信息：server.mjs 路径、Client ID、浏览器桥状态。
    add(`${PREFIX}/bootstrap`, ['GET'], async request => {
      if (!sameOrigin(request)) return reply({ok:false,error:'Cross-origin request rejected'},403);
      const [serverPath, clientId] = await Promise.all([
        detectServerPath().catch(() => ''),
        readClientId().catch(() => ''),
      ]);
      return reply({ ok: true, serverPath, clientId, bridge:null, manual: { snippet: manualSnippet(), loginUrl: LOGIN_URL } });
    });

    add(`${PREFIX}/bridge-status`,['GET'],async request=>{
      if(!sameOrigin(request))return reply({ok:false,error:"Cross-origin request rejected"},403);
      try{return reply({ok:true,bridge:await bridgeStatus()});}catch{return reply({ok:false,error:"Browser bridge check failed"},503);}
    });

    add(`${PREFIX}/authorize/start`, ['POST'], async request => { const blocked=jsonRequest(request); if(blocked)return blocked; return reply(await openLogin()); });

    add(`${PREFIX}/authorize/capture`, ['POST'], async request => { const blocked=jsonRequest(request); if(blocked)return blocked; return reply(await captureCookie()); });

    add(`${PREFIX}/knowledge-bases`, ['GET'], async request => {
      if (!sameOrigin(request)) return reply({ok:false,error:"Cross-origin request rejected"},403);
      const url=new URL(request.url);
      try {
        const {server,items}=await catalog.load({force:url.searchParams.get('refresh')==='1',revision:(url.searchParams.get("revision")||"").slice(0,200),signal:signalOf(request)});
        return reply({ok:true,server,items,maxSelections:MAX_SELECTIONS});
      } catch(error) {return reply({ok:false,error:String(error.message||error).slice(0,240),status:getImaToolStatus(ctx.tools)},503);}
    });

    add(`${PREFIX}/selection`, ['GET'], async request => {
      if (!sameOrigin(request)) return reply({ok:false,error:'Cross-origin request rejected'},403);
      const url = new URL(request.url, 'http://localhost');
      const threadId = url.searchParams.get('threadId') || '';
      if (!threadId.trim()||threadId!==threadId.trim()||threadId.length>200) return reply({ ok: false, error: 'Conversation identity is required or invalid' }, 400);
      try { return reply({ ok: true, ...(await getSelection(threadId)) }); }
      catch { return reply({ ok: false, error: 'Could not read conversation selection' }, 500); }
    });

    // 同一路径只能注册一次（host 按 exact path 判重），所以写入走单独的路径。
    add(`${PREFIX}/selection/set`, ['POST'], async request => {
      const blocked=jsonRequest(request);if(blocked)return blocked;
      let body = null;
      try { body = await boundedJson(request); } catch { return reply({ok:false,error:'Invalid or oversized JSON'},400); }
      const threadId = body && typeof body.threadId === 'string' ? body.threadId : '';
      if (!threadId.trim()||threadId!==threadId.trim()||threadId.length>200) return reply({ ok: false, error: 'Conversation identity is required or invalid' }, 400);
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
      try {
        const entries=Array.isArray(input)?input:input?[input]:[];
        if(entries.length>MAX_SELECTIONS)return reply({ok:false,error:`Maximum ${MAX_SELECTIONS} selected knowledge bases`},400);
        if(!entries.length)return reply({ok:true,...(await setSelection(threadId,[]))});
        const {server,items}=await catalog.load({revision:typeof body.revision==="string"?body.revision.slice(0,200):"",signal:signalOf(request)});
        if(body.server && body.server!==server)return reply({ok:false,error:'IMA connection changed; refresh first'},409);
        const map=new Map(items.map(i=>[i.id,i]));
        const canonical=[];
        for(const saved of entries) {
          const id=saved.knowledgeBaseId??saved.id, actual=map.get(id);
          if(!actual || (saved.askId && saved.askId!==actual.askId))return reply({ok:false,error:'Selection could not be verified against current knowledge-base catalog'},409);
          canonical.push({...actual,server});
        }
        return reply({ok:true,...(await setSelection(threadId,canonical))});
      } catch(error) { return reply({ok:false,error:String(error.message||error).slice(0,240)},503); }

    });

    return async () => {
      for (const dispose of disposers) {
        try { await dispose(); } catch { /* a route that is already gone needs no cleanup */ }
      }
    };
  });
}
