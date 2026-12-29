import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSSEStream } from '../bridge/sse.mjs';
import { readBounded, runRequest } from '../bridge/network.mjs';
import { Server } from '../bridge/vendor/mcp-server.js';
import { getSelection, setSelection } from '../selection.js';
import { saveDraft,clearDraft,readDraft } from '../draft.js';
import { isImaUrl } from '../authorize.js';
import { apply } from '../index.js';

process.env.IMA_BRIDGE_NO_START='1';
process.env.IMA_COOKIE='IMA-GUID=synthetic; PLATFORM=H5; IMA-UID=synthetic; IMA-TOKEN=synthetic; IMA-REFRESH-TOKEN=synthetic';
process.env.IMA_CLIENT_ID='synthetic';process.env.IMA_API_KEY='synthetic';
const bridge=await import('../bridge/server.mjs');
const line=data=>'data: '+JSON.stringify(data)+'\n\n';
const done='data: [DONE]\n\n';
const sse=text=>new Response(text,{headers:{'content-type':'text/event-stream'}});
const json=data=>new Response(JSON.stringify(data),{headers:{'content-type':'application/json'}});
const parse=text=>parseSSEStream(sse(text),'kb',(kb,id)=>`view:${kb}:${id}`);
function mock(t,handler) {
  const previous=globalThis.fetch;
  globalThis.fetch=handler;
  t.after(()=>globalThis.fetch=previous);
}

test('SSE does not duplicate msgs; final event without newline is parsed',async()=>{
  const r=await parse(line({msgs:[{type:1,content:'one'}]})+'data: '+JSON.stringify({Type:'blockMessage',Data:{text_message:{Text:'末尾'}}}));
  assert.equal(r.answer,'one末尾');assert.equal(r.rawEventCount,2);assert.equal(r.streamEnd,'eof');
});
test('SSE supports split UTF-8 and multiline event with independent reference',async()=>{
  const bytes=new TextEncoder().encode('data: {"Type":"blockMessage",\ndata: "Data":{"text_message":{"Text":"中文"}}}\n\n'+line({Type:'referenceIndexes',Data:{reference_indexes:{indexes:{1:{media_id:'ref-a',title:'A'}}}}})+done);
  let i=0;
  const body=new ReadableStream({pull(c){if(i>=bytes.length)c.close();else c.enqueue(bytes.slice(i,i+=3));}});
  const r=await parseSSEStream(new Response(body),'kb',(kb,id)=>`view:${kb}:${id}`);
  assert.equal(r.answer,'中文');assert.equal(r.references[0].ima_view_url,'view:kb:ref-a');assert.equal(r.streamEnd,'done');
});
test('typed login hints and malformed events fail, never become answers',async()=>{
  await assert.rejects(parse(line({task_infos:[{toast_task:{content:'登录过期，请重新登录'}}]})+done),/问答失败/);
  await assert.rejects(parse(line({content:'partial'})+'data: {invalid}\n\n'+done),/无法解析/);
  await assert.rejects(parse(line({code:41,msg:'登录已过期'})+done),/问答失败/);
});
test('DONE cancels an open response without waiting for socket EOF',async()=>{
  let cancelled=false;
  const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(line({content:'OK'})+done));},cancel(){cancelled=true;}});
  const r=await runRequest(undefined,()=>parseSSEStream(new Response(body),'kb',()=>''),500);
  assert.equal(r.answer,'OK');assert.equal(r.streamEnd,'done');assert.equal(cancelled,true);
});
test('SSE request cancellation aborts pending stream read',async()=>{
  let cancelled=false;
  const controller=new AbortController();
  const body=new ReadableStream({cancel(){cancelled=true;}});
  const promise=runRequest(controller.signal,()=>parseSSEStream(new Response(body),'kb',()=>''),1000);
  controller.abort(new Error('synthetic cancelled'));
  await assert.rejects(promise,/cancelled/);assert.equal(cancelled,true);
});
test('streamed body cap rejects actual bytes when content-length is missing',async()=>{
  const response=new Response(new Uint8Array(6*1024*1024));
  await assert.rejects(readBounded(response,5*1024*1024),/byte limit/);
});
test('file preview skips binary; rejects untrusted download origins before fetch',async(t)=>{
  let calls=0;mock(t,async()=>{calls++;throw Error('unexpected network')});
  await assert.rejects(bridge.downloadAndParse('https://example.invalid/file',{},13),/仅允许/);
  const r=await bridge.downloadAndParse('https://mock.cos.ap-test.myqcloud.com/file',{},1);
  assert.equal(r.text,'');assert.match(r.warning,/不自动下载/);assert.equal(calls,0);
});
test('five concurrent asks coalesce to one refresh; only first ten refs get metadata with max concurrency 3', async(t)=>{
  const fresh=await import('../bridge/server.mjs?perf-test');
  let refresh=0, metadata=0, downloads=0, running=0, peak=0;
  mock(t,async(url,init)=>{
    assert.ok(init.signal instanceof AbortSignal);
    if(url.endsWith('/auth_login/refresh')){refresh++;await sleep(15);return json({code:0,token:'fresh',token_valid_time:7200});}
    if(url.endsWith('/session_logic/init_session'))return json({code:0,session_id:'session'});
    if(url.endsWith('/assistant/qa')) {
      const q=JSON.parse(init.body).question;
      return sse(line({content:'answer'})+(q==='refs'?line({Type:'references',references:Array.from({length:20},(_,i)=>({media_id:'media-'+i}))}):'')+done);
    }
    if(url.endsWith('/get_media_info')){metadata++;running++;peak=Math.max(peak,running);await sleep(20);running--;return json({code:0,data:{url_info:{url:'https://mock.cos.ap-test.myqcloud.com/preview',headers:{'x-test-authorization':'synthetic'}},media_type:13}});}
    if(url.endsWith('/preview')){downloads++;await sleep(10);return new Response('example');}
    throw Error('unexpected synthetic URL');
  });
  await Promise.all(Array.from({length:5},(_,i)=>fresh.askKnowledgeBase('q'+i,'kb')));
  assert.equal(refresh,1);
  const r=await fresh.askKnowledgeBase('refs','kb');
  assert.equal(metadata,10);assert.equal(downloads,3);assert.equal(peak,3);
  assert.equal(r.references.length,20);assert.equal(r.references_count,20);assert.equal(r.references_truncated,false);
  assert.ok(r.references.every(ref=>!ref.download_headers));
});
test('duplicate reference media share metadata; citation entries remain in order',async(t)=>{
  let metadata=0;
  mock(t,async(url)=>{
    if(url.endsWith('/auth_login/refresh'))return json({code:0,token:'fresh'});
    if(url.endsWith('/session_logic/init_session'))return json({code:0,session_id:'session'});
    if(url.endsWith('/assistant/qa'))return sse(line({content:'[1](@index-ref?id=1) [2](@index-ref?id=2)'})+line({Type:'referenceIndexes',Data:{reference_indexes:{indexes:{1:{media_id:'same',title:'A',content:'A'},2:{media_id:'same',title:'B',content:'B'}}}}})+done);
    if(url.endsWith('/get_media_info')){metadata++;return json({code:0,data:{}});}
    throw Error('unexpected');
  });
  const r=await bridge.askKnowledgeBase('q','kb');
  assert.equal(metadata,1);assert.deepEqual(r.references.map(x=>x.title),['A','B']);
});
test('wrong explicit write target never performs auto-selection or network writes',async(t)=>{
  let calls=0;mock(t,async()=>{calls++;throw Error('unexpected')});
  await assert.rejects(bridge.dispatchTool('import_urls',{knowledge_base_id:'wrong-id',urls:['https://example.invalid']}),/不会自动替换/);
  await assert.rejects(bridge.dispatchTool('upload_file',{file_path:'/synthetic.txt'}),/明确/);
  assert.equal(calls,0);
});
test('upstream catalog failure is not a successful empty library; actual empty is recognized',async(t)=>{
  let fail=true;
  mock(t,async(url)=>{
    if(url.endsWith('/list_knowledge_bases'))return json(fail?{code:990,msg:'temporary'}:{code:0,knowledge_base_list:[]});
    if(url.endsWith('/get_home_page_data'))return json({code:990,msg:'temporary'});
    if(url.endsWith('/search_knowledge_base'))return json({code:0,data:{info_list:[]}});
    throw Error('unexpected');
  });
  await assert.rejects(bridge.dispatchTool('list_knowledge_bases_full',{}),/失败/);
  fail=false;assert.equal((await bridge.dispatchTool('list_knowledge_bases_full',{})).knowledge_base_count,0);
});
test('ambiguous same-title mapping remains unknown; unique exact matches are only candidates',async(t)=>{
  mock(t,async url=>{
    if(url.endsWith('/list_knowledge_bases'))return json({code:0,knowledge_base_list:[{id:'a',name:'Same'},{id:'b',name:'Same'},{id:'c',name:'Unique'},{id:'d',name:'Partial title'}]});
    if(url.endsWith('/search_knowledge_base'))return json({code:0,data:{info_list:[{kb_id:'oa',name:'Same'},{kb_id:'ob',name:'Same'},{kb_id:'oc',name:'Unique'},{kb_id:'od',name:'Partial'}]}});
    throw Error('unexpected');
  });
  const r=await bridge.dispatchTool('list_knowledge_bases_full',{});
  assert.deepEqual(r.knowledge_bases.map(x=>x.openapi_knowledge_base_id),['','','oc','']);
  assert.equal(r.knowledge_bases[2].openapi_id_match,'unique-title-candidate');
});
test('MCP notifications/cancelled propagates AbortSignal and suppresses stale result',async()=>{
  const s=new Server({name:'test',version:'1'}),responses=[];
  let aborted=false;
  s.setRequestHandler({method:'tools/call'},(_req,{signal})=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>{aborted=true;resolve({stale:true});},{once:true});
  }));
  const transport={start:async()=>{},send:async r=>responses.push(r)};
  await s.connect(transport);
  transport.onmessage({jsonrpc:'2.0',id:1,method:'tools/call',params:{}});
  transport.onmessage({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:1}});
  await sleep(5);assert.equal(aborted,true);assert.deepEqual(responses,[]);
});
test('official IMA origin matching is exact, not substring or prefix',()=>{
  assert.equal(isImaUrl('https://ima.qq.com/wikis'),true);
  for(const url of ['https://ima.qq.com.example.invalid/','https://example.invalid/ima.qq.com','http://ima.qq.com/','https://ima.qq.com@other.invalid/','https://ima.qq.com:444/'])assert.equal(isImaUrl(url),false);
});

async function tempState(t) {
  const before=process.env.IMA_GUIDE_STATE_DIR,dir=await mkdtemp(path.join(tmpdir(),'ima-opt-'));
  process.env.IMA_GUIDE_STATE_DIR=dir;t.after(async()=>{if(before===undefined)delete process.env.IMA_GUIDE_STATE_DIR;else process.env.IMA_GUIDE_STATE_DIR=before;await rm(dir,{recursive:true,force:true});});
}
test('state accepts >50 selections but rejects over cap and never conflates prototype or long IDs',async(t)=>{
  await tempState(t);
  assert.equal((await getSelection('constructor')).source,'none');
  await setSelection('constructor',[{id:'one'}]);
  assert.equal((await getSelection('constructor')).selection.id,'one');
  await setSelection('large',Array.from({length:51},(_,i)=>({id:String(i)})));
  assert.equal((await getSelection('large')).selections.length,51);
  await assert.rejects(setSelection('large',Array.from({length:201},(_,i)=>({id:String(i)}))),/maximum 200/);
  await assert.rejects(getSelection('x'.repeat(201)),/Invalid conversation identity/);
});
test('draft clear after concurrent save is ordered, long secrets are not silently truncated',async(t)=>{
  await tempState(t);
  await Promise.all([saveDraft({key:'synthetic'}),clearDraft()]);
  assert.equal(await readDraft(),null);
  await assert.rejects(saveDraft({cookie:'x'.repeat(16001)}),/too long/);
});
test('catalog single-flight, cache, origin guard, canonical selection and stale server fail-closed',async(t)=>{
  await tempState(t);
  const routes=new Map(),tools=new Map();
  let calls=0,server='ima';
  const ctx={tools:{register(t){tools.set(t.name,t);return()=>{};},get(name){return name.startsWith('mcp__'+server+'__')?{name}:undefined;},async execute(){calls++;await sleep(10);return {results:[{result:{content:[{type:'text',text:JSON.stringify({knowledge_bases:[{cookie_knowledge_base_id:server+'-a',basic_info:{name:'A'}}]})}]}}]};}},effect(fn){fn();},get(name){return name==='connection'?{fetch:{register(r){routes.set(r.path,r);return()=>{};}}}:undefined;}};
  apply(ctx);
  const req=(route,options={},query='')=>routes.get('/api/ima-guide/'+route).fetch(new Request('http://localhost/api/ima-guide/'+route+query,options));
  const get=()=>req('knowledge-bases',{},'?revision=r1');
  const two=await Promise.all([get(),get()]);assert.ok(two.every(r=>r.status===200));assert.equal(calls,1);
  await get();assert.equal(calls,1);
  const body=selections=>JSON.stringify({threadId:'thread',server:'ima',revision:'r1',selections});
  let r=await req('selection/set',{method:'POST',headers:{origin:'https://example.invalid','sec-fetch-site':'cross-site','content-type':'application/json'},body:body([{id:'ima-a'}])});assert.equal(r.status,403);
  r=await req('selection/set',{method:'POST',headers:{'content-type':'text/plain'},body:body([{id:'ima-a'}])});assert.equal(r.status,415);
  r=await req('selection/set',{method:'POST',headers:{'content-type':'application/json'},body:body([{id:'ima-a',askId:'forged'}])});assert.equal(r.status,409);
  r=await req('selection/set',{method:'POST',headers:{'content-type':'application/json'},body:body([{id:'ima-a',title:'forged title'}])});assert.equal(r.status,200);
  const saved=await getSelection('thread');assert.equal(saved.selection.title,'A');assert.equal(saved.selection.server,'ima');assert.equal(saved.selection.askId,'ima-a');
  const selectionTool=tools.get('ima_selected_knowledge_base');
  assert.equal((await selectionTool.execute({}, {agent:{id:'thread'}})).selection.askId,'ima-a');
  server='ima-plugin';const stale=await selectionTool.execute({}, {agent:{id:'thread'}});
  assert.equal(stale.selections.length,1);assert.equal(stale.selection.askId,null);assert.match(stale.note,/Do not guess/);
  assert.equal((await selectionTool.execute({}, {agent:{id:'other'}})).selection,null);
});
