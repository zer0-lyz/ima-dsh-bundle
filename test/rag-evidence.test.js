import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parseSSEStream} from '../bridge/sse.mjs';
import {createReferenceCollector} from '../bridge/references.mjs';
process.env.IMA_BRIDGE_NO_START='1';
process.env.IMA_COOKIE='IMA-GUID=synthetic; PLATFORM=H5; IMA-UID=synthetic; IMA-TOKEN=synthetic; IMA-REFRESH-TOKEN=synthetic';
process.env.IMA_CLIENT_ID='synthetic';process.env.IMA_API_KEY='synthetic';
const bridge=await import('../bridge/server.mjs');
const line=v=>'data: '+JSON.stringify(v)+'\n\n';
const done='data: [DONE]\n\n';
const ref=(id,media,content,page=0)=>({Type:'referenceIndexes',Data:{reference_indexes:{indexes:{[id]:{media_id:media,title:'synthetic source '+media,content,positions:[{position_type:1,pdf_position:{page_index:page}}]}}}}});
const parse=async(events)=>parseSSEStream(new Response(events.map(line).join('')+done),'kb',(kb,id)=>`view:${kb}:${id}`);
function mock(t,f){const prior=fetch;globalThis.fetch=f;t.after(()=>globalThis.fetch=prior)}
const json=x=>new Response(JSON.stringify(x),{headers:{'content-type':'application/json'}});

for(const size of [14,19])test(`incremental ${size} index events survive and repeated display labels map by actual ID`,async()=>{
 const answer=Array.from({length:size},(_,i)=>`claim [${Math.floor(i/2)+1}](@index-ref?id=${i+1})`).join(' ')+' 文号[2026]';
 const events=[{content:answer},...Array.from({length:size},(_,i)=>ref(i+1,'m'+i,'excerpt'+i,i)),
  {Type:'fileList',Data:{file_list:{files:[{media_id:'m0',title:'metadata only'},{media_id:'not-cited',title:'irrelevant'}]}}}];
 const r=await parse(events);
 assert.equal(r.referenceCount,size);assert.equal(r.references.length,size);
 assert.deepEqual(r.citationAudit.cited_ids,Array.from({length:size},(_,i)=>String(i+1)));
 assert.deepEqual(r.citationAudit.missing_ids,[]);assert.equal(r.citationAudit.status,'mapped_excerpts_unverified');
 assert.equal(r.references[0].content,'excerpt0');assert.equal(r.references.at(-1).content,'excerpt'+(size-1));
 assert.equal(r.references[1].citation_id,'2');assert.deepEqual(r.references[1].display_labels,['1']);assert.deepEqual(r.references[1].page_numbers,[2]);
 assert.equal(r.unindexed_candidates[0].media_id,'not-cited');
});
test('different citation IDs on same media preserve distinct passages and pages',async()=>{
 const r=await parse([{content:'[1](@index-ref?id=1) [1](@index-ref?id=2)'},ref(1,'same','passage A',0),ref(2,'same','passage B',8)]);
 assert.equal(r.references.length,2);assert.equal(r.references[0].media_id,r.references[1].media_id);
 assert.deepEqual(r.references.map(x=>[x.citation_id,x.content,x.page_numbers]),[['1','passage A',[1]],['2','passage B',[9]]]);
});
test('same index fragment updates accumulate; conflicting media index is ambiguous',async()=>{
 const good=await parse([{content:'[1](@index-ref?id=1)'},ref(1,'same','A',0),ref(1,'same','B',2)]);
 assert.deepEqual(good.references[0].fragments.map(f=>f.content),['A','B']);assert.deepEqual(good.references[0].page_numbers,[1,3]);
 const conflict=await parse([{content:'[1](@index-ref?id=1)'},ref(1,'a','unrelated A'),ref(1,'b','unrelated B')]);
 assert.deepEqual(conflict.citationAudit.ambiguous_ids,['1']);assert.equal(conflict.references[0].evidence_status,'ambiguous');assert.equal(conflict.references[0].content,'');assert.equal(conflict.references[0].ima_view_url,null);
});
test('file list and title-only array never fill missing numbered evidence; year bracket not a citation',async()=>{
 const r=await parse([{content:'[2026] [1](@index-ref?id=14)'},{Type:'fileList',Data:{file_list:{files:[{media_id:'wrong',title:'14.Unrelated'}]}}}]);
 assert.deepEqual(r.citationAudit.cited_ids,['14']);assert.deepEqual(r.citationAudit.missing_ids,['14']);assert.equal(r.citationAudit.status,'incomplete');
 assert.equal(r.references[0].citation_id,null);assert.equal(r.references[0].evidence_status,'unindexed');
});
test('reference collection caps fragment bytes and never invents media ID from citation ID',async()=>{
 const c=createReferenceCollector();for(let i=0;i<8;i++)c.consume(ref(1,'a','x'.repeat(3000)+i));
 c.consume({Type:'referenceIndexes',Data:{reference_indexes:{indexes:{2:{id:'2',title:'no media identity',content:'actual excerpt'}}}}});
 const r=c.finalize('[1](@index-ref?id=1) [2](@index-ref?id=2)','kb',()=>'url');
 assert.ok(r.references[0].fragments.reduce((n,f)=>n+f.content.length,0)<=8000);
 assert.equal(r.references[0].snippet_truncated,true);assert.equal(r.references[1].media_id,null);assert.equal(r.references[1].ima_view_url,null);
});
test('strict production response with incomplete citation map omits unsupported draft',async(t)=>{
 let mediaCalls=0;
 mock(t,async url=>{
  if(url.endsWith('/auth_login/refresh'))return json({code:0,token:'fake',token_valid_time:7200});
  if(url.endsWith('/session_logic/init_session'))return json({code:0,session_id:'synthetic'});
  if(url.endsWith('/assistant/qa'))return new Response(line({content:'unsupported invented amount [1](@index-ref?id=1) [2](@index-ref?id=2)'})+line(ref(2,'unrelated','only unrelated excerpt'))+done,{headers:{'content-type':'text/event-stream'}});
  if(url.endsWith('/get_media_info')){mediaCalls++;return json({code:220030,msg:'没有权限通过skill获取订阅知识库的文件，请前往ima客户端尝试'});}
  throw Error('unexpected URL');
 });
 const r=await bridge.dispatchTool('ask_knowledge_base',{question:'test',knowledge_base_id:'kb'});
 assert.equal(r.upstream_answer_omitted,true);assert.doesNotMatch(JSON.stringify(r),/unsupported invented amount/);
 assert.deepEqual(r.citation_audit.missing_ids,['1']);assert.equal(r.references[0].permission_code,220030);assert.equal(r.references[0].content,'only unrelated excerpt');assert.equal(mediaCalls,1);
});
test('subscription denial stops further automatic original lookup while all 19 snippets survive',async(t)=>{
 let mediaCalls=0;
 const size=19,answer=Array.from({length:size},(_,i)=>`[1](@index-ref?id=${i+1})`).join(' ');
 mock(t,async url=>{
  if(url.endsWith('/auth_login/refresh'))return json({code:0,token:'fake',token_valid_time:7200});
  if(url.endsWith('/session_logic/init_session'))return json({code:0,session_id:'synthetic'});
  if(url.endsWith('/assistant/qa'))return new Response(line({content:answer})+Array.from({length:size},(_,i)=>line(ref(i+1,'media'+i,'excerpt'+i,i))).join('')+done,{headers:{'content-type':'text/event-stream'}});
  if(url.endsWith('/get_media_info')){mediaCalls++;return json({code:220030,msg:'permission denied'});}
  throw Error('unexpected URL');
 });
 const r=await bridge.dispatchTool('ask_knowledge_base',{question:'test',knowledge_base_id:'kb'});
 assert.equal(r.references_count,19);assert.equal(r.references_returned,19);assert.equal(r.references_truncated,false);
 assert.equal(r.citation_audit.status,'mapped_excerpts_unverified');assert.equal(r.answer_verification,'unverified');assert.equal(r.generated_draft_unverified,answer);
 assert.equal(r.references[0].original_access,'permission_denied');assert.equal(r.references[18].original_access,'not_checked_due_to_subscription_restriction');assert.equal(r.references[18].content,'excerpt18');assert.equal(mediaCalls,1);
 assert.equal(r.bridge_build,'0.4.5-workspace.4');
});
test('official OpenAPI keyword search returns actual excerpt or title-only (never fabricates body)',async(t)=>{
 let endpoint='';
 mock(t,async(url,init)=>{endpoint=url;assert.equal(JSON.parse(init.body).knowledge_base_id,'A'.repeat(40)+'=');return json({code:0,data:{info_list:[{media_id:'a',title:'A',highlight_content:'原文<em>关键词</em>'},{media_id:'b',title:'B'}],is_end:true}});});
 const r=await bridge.dispatchTool('search_knowledge',{knowledge_base_id:'A'.repeat(40)+'=',query:'keyword'});
 assert.match(endpoint,/openapi\/wiki\/v1\/search_knowledge$/);assert.equal(r.items[0].excerpt,'原文关键词');assert.equal(r.items[1].evidence_status,'title_only');
 assert.equal(r.is_end,true);
 await assert.rejects(bridge.dispatchTool('search_knowledge',{knowledge_base_id:'1234567890123456',query:'keyword'}),/OpenAPI ID/);
});
test('bridge status verifies running build without credentials and no network',async(t)=>{
 mock(t,()=>{throw Error('unexpected fetch')});
 assert.deepEqual(await bridge.dispatchTool('get_bridge_status',{}),{bridge_build:'0.4.5-workspace.4',upstream_version:'4.2.1',reference_schema:'indexed-evidence-v1'});
});

test('preview preserves official subscription denial without alternate request',async(t)=>{
 let calls=0;mock(t,async(url)=>{calls++;assert.match(url,/get_media_info$/);return json({code:220030,msg:'permission denied'});});
 const r=await bridge.dispatchTool('preview_knowledge_file',{media_id:'m'});assert.equal(r.permission_code,220030);assert.equal(r.status,'permission_denied');assert.equal(calls,1);
});
test('preview returns only permitted direct link, no auth headers; denies arbitrary destination',async(t)=>{
 let result={media_type:3,url_info:{url:'https://sample.cos.ap-beijing.myqcloud.com/test.pdf'}};
 mock(t,async()=>json({code:0,data:result}));
 const r=await bridge.dispatchTool('preview_knowledge_file',{media_id:'m'});assert.equal(r.status,'direct_view');assert.match(r.direct_url,/myqcloud/);
 result={media_type:3,url_info:{url:'https://evil.example/test.pdf'}};
 const rejected=await bridge.dispatchTool('preview_knowledge_file',{media_id:'m'});assert.equal(rejected.status,'unavailable');assert.equal(rejected.direct_url,undefined);
});

test('known restricted original lookup is skipped on further RAG searches without losing snippets',async(t)=>{
 let mediaCalls=0;
 mock(t,async url=>{
  if(url.endsWith('/auth_login/refresh'))return json({code:0,token:'fake',token_valid_time:7200});
  if(url.endsWith('/session_logic/init_session'))return json({code:0,session_id:'synthetic'});
  if(url.endsWith('/assistant/qa'))return new Response(line({content:'[1](@index-ref?id=1)'})+line(ref(1,'m','excerpt',0))+done,{headers:{'content-type':'text/event-stream'}});
  if(url.endsWith('/get_media_info')){mediaCalls++;throw Error('unexpected original lookup');}
  throw Error('unexpected endpoint');
 });
 const r=await bridge.dispatchTool('ask_knowledge_base',{question:'refinement',knowledge_base_id:'kb',skip_original_lookup:true});
 assert.equal(mediaCalls,0);assert.equal(r.references_count,1);assert.equal(r.references[0].content,'excerpt');
 assert.equal(r.references[0].original_access,'not_checked_due_to_subscription_restriction');assert.equal(r.citation_audit.status,'mapped_excerpts_unverified');
});

test('documents support exact short opaque official ID only after official discovery',async(t)=>{
 const short='ABC_DE_1X2345AB';
 const unknown='ABC_DE_8Y9999ZZ';
 mock(t,async(url,init)=>{
  if(url.endsWith('/search_knowledge_base'))return json({code:0,data:{info_list:[{id:short,basic_info:{name:'Own library'}}],is_end:true}});
  if(url.endsWith('/get_addable_knowledge_base_list'))return json({code:0,data:{addable_knowledge_base_list:[{id:short,name:'Own library'}],is_end:true}});
  if(url.endsWith('/get_knowledge_list')){assert.equal(JSON.parse(init.body).knowledge_base_id,short);return json({code:0,data:{knowledge_list:[{media_id:'sample',title:'Sample',media_type:1}],is_end:true}});}
  throw Error('unexpected endpoint');
 });
 await assert.rejects(bridge.dispatchTool('list_knowledge_files',{knowledge_base_id:short}),/OpenAPI ID/);
 const found=await bridge.dispatchTool('search_knowledge_base',{query:'Own library'});
 assert.equal(found.items[0].name,'Own library');assert.equal(found.items[0].openapi_id,short);
 const page=await bridge.dispatchTool('list_knowledge_files',{knowledge_base_id:short});assert.equal(page.items.length,1);
 await assert.rejects(bridge.dispatchTool('list_knowledge_files',{knowledge_base_id:unknown}),/OpenAPI ID/);
 await assert.rejects(bridge.resolveKbId(short,'upload_file'),/可写入/);
 await bridge.dispatchTool('get_addable_knowledge_base_list',{});
 assert.equal(await bridge.resolveKbId(short,'upload_file'),short);
});

test('folder entries from real IMA directory media_type 99 preserve full folder ID rather than previewing as documents',async(t)=>{
 const short='ABC_DE_1X2345ZZ';
 mock(t,async(url,init)=>{
  if(url.endsWith('/search_knowledge_base'))return json({code:0,data:{info_list:[{id:short,basic_info:{name:'example'}}],is_end:true}});
  if(url.endsWith('/get_knowledge_list')){
   const p=JSON.parse(init.body);
   if(p.folder_id){assert.equal(p.folder_id,'folder_123456789');return json({code:0,data:{knowledge_list:[{media_id:'pdf_1',title:'doc',media_type:1}],is_end:true}});}
   return json({code:0,data:{knowledge_list:[{media_id:'folder_123456789',title:'industry',media_type:99}],is_end:true}});
  }
  throw Error('unexpected endpoint');
 });
 await bridge.dispatchTool('search_knowledge_base',{query:'example'});
 const root=await bridge.dispatchTool('list_knowledge_files',{knowledge_base_id:short});assert.equal(root.items[0].folder_id,'folder_123456789');assert.equal(root.items[0].media_id,null);
 const child=await bridge.dispatchTool('list_knowledge_files',{knowledge_base_id:short,folder_id:root.items[0].folder_id});assert.equal(child.items[0].media_id,'pdf_1');assert.equal(child.items[0].folder_id,null);
});
