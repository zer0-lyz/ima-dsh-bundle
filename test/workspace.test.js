import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createWorkspace} from '../workspace.js';
const LIB={id:'741',askId:'741',title:'示例公告库',kind:'subscribed'};
const OPEN='a'.repeat(48);
const fixture=()=>{
 let current='ima-plugin', identity='v1', calls=[],selected=[],ambiguous=false,deny=false;
 const api=createWorkspace({catalog:{load:async({revision}={})=>({server:current,identity,revision,items:[LIB,{id:'other',askId:'other',title:'其他库'}]})},current:()=>current,getSelection:async()=>({selections:selected}),
 callTool:async(name,args)=>{
  calls.push({name,args});
  if(name.endsWith('__search_knowledge_base'))return {ok:true,data:{items:[{openapi_id:OPEN,name:LIB.title},...(ambiguous?[{openapi_id:'b'.repeat(48),name:LIB.title}]:[])],is_end:true}};
  if(name.endsWith('__list_knowledge_files'))return {ok:true,data:{items:[{folder_id:'f',title:'folder'},{media_id:'p',title:'file.pdf'}],is_end:true}};
  if(name.endsWith('__search_knowledge'))return {ok:true,data:{items:[{media_id:'p',title:'file.pdf',excerpt:'实际片段',evidence_status:'official_search_excerpt'}],is_end:true}};
  if(name.endsWith('__preview_knowledge_file'))return {ok:true,data:deny?{permission_code:220030,status:'permission_denied'}:{status:'text_preview',preview:'正文'}};
  if(name.endsWith('__ask_knowledge_base'))return {ok:true,data:{references_count:2,references:[{citation_id:'1',media_id:'p',title:'A',content:'原文1',page_numbers:[3],ima_view_url:'https://ima.qq.com/wikis?docId=p',original_access:'permission_denied',permission_code:220030},{citation_id:'2',media_id:'p',title:'A',content:'原文2',page_numbers:[4]}],citation_audit:{status:'mapped_excerpts_unverified',cited_ids:['1','2'],matched_ids:['1','2']},generated_draft_unverified:'do not display'}};
  throw Error(name);
 }});
 return {api,calls,setIdentity:x=>identity=x,setCurrent:x=>current=x,setSelected:x=>selected=x,setAmbiguous:x=>ambiguous=x,setDeny:x=>deny=x};
};
const body=(action,extra={})=>({action,threadId:'t1',libraryId:'741',server:'ima-plugin',...extra});
test('official directory confirmation, folder navigation and source-only search',async()=>{
 const {api,calls}=fixture();
 await assert.rejects(api.act(body('list',{openapiId:OPEN})),/确认目录/);
 assert.equal(calls.length,0);
 const resolved=await api.act(body('resolve'));assert.equal(resolved.choices[0].id,OPEN);
 const page=await api.act(body('list',{openapiId:OPEN}));assert.equal(page.items.length,2);
 await assert.rejects(api.act(body('list',{openapiId:OPEN,folderId:'foreign'})),/文件夹/);
 await api.act(body('list',{openapiId:OPEN,folderId:'f'}));
 const search=await api.act(body('search',{openapiId:OPEN,query:'关键词'}));assert.equal(search.items[0].excerpt,'实际片段');
 const preview=await api.act(body('preview',{mediaId:'p'}));assert.equal(preview.preview,'正文');
 await assert.rejects(api.act(body('preview',{mediaId:'unknown'})),/未来自/);
});
test('directory conflicts cannot be chosen and account/thread isolation holds',async()=>{
 const {api,setAmbiguous,setIdentity}=fixture();setAmbiguous(true);
 const r=await api.act(body('resolve'));assert.equal(r.choices.length,2);
 await assert.rejects(api.act(body('list',{openapiId:OPEN})),/确认目录/);
 setAmbiguous(false);await api.act(body('resolve'));await api.act(body('list',{openapiId:OPEN}));
 await assert.rejects(api.act(body('preview',{threadId:'t2',mediaId:'p'})),/未来自/);
 setIdentity('v2');await assert.rejects(api.act(body('preview',{mediaId:'p'})),/未来自/);
});
test('native ask results are citation-id precise and chat scope checked; preview denied without second call',async()=>{
 const {api,calls,setSelected}=fixture();
 setSelected([{id:'other',askId:'other',server:'ima-plugin'}]);
 await assert.rejects(api.ask(body('ask',{question:'Q'}),undefined,{fromChat:true}),/勾选/);
 setSelected([{id:'741',askId:'741',server:'ima-plugin'}]);
 const raw=await api.ask(body('ask',{question:'Q'}),undefined,{fromChat:true});assert.equal(raw.references.length,2);assert.equal(raw.generated_draft_unverified,undefined);assert.equal(raw.generated_draft_omitted,true);
 const evidence=await api.evidence('t1');assert.deepEqual(evidence[0].references.map(r=>r.citation_id),['1','2']);
 assert.doesNotMatch(JSON.stringify(evidence),/do not display/);
 assert.deepEqual(await api.evidence('t2'),[]);
 const before=calls.length;const denied=await api.act(body('preview',{mediaId:'p'}));assert.equal(denied.permission_code,220030);assert.equal(calls.length,before);
});
test('explicit denial locks further original previews in same scope',async()=>{
 const {api,calls,setDeny}=fixture();await api.act(body('resolve'));await api.act(body('list',{openapiId:OPEN}));setDeny(true);
 assert.equal((await api.act(body('preview',{mediaId:'p'}))).permission_code,220030);
 const before=calls.length;assert.equal((await api.act(body('preview',{mediaId:'p'}))).permission_code,220030);assert.equal(calls.length,before);
});

test('connector revision prevents old evidence cards from crossing account configuration changes',async()=>{
 const {api}=fixture();await api.ask(body('ask',{question:'Q',revision:'r1'}));
 assert.equal((await api.evidence('t1',undefined,'r1')).length,1);
 assert.equal((await api.evidence('t1',undefined,'r2')).length,0);
});

test('same-library follow-up preserves separate citation namespaces, avoids denied originals and caps at three rounds',async()=>{
 const {api,calls}=fixture();
 const a=await api.ask(body('ask',{question:'first'}),undefined,{fromChat:true});
 assert.equal(a.search_round,1);assert.equal(a.remaining_rounds,2);assert.equal(a.distinct_media_count,1);
 assert.equal(a.distinct_media_is_not_distinct_case,true);
 const b=await api.ask(body('ask',{question:'second unique angle',searchId:a.search_id}),undefined,{fromChat:true});
 assert.equal(b.search_round,2);assert.equal(b.search_id,a.search_id);assert.notEqual(b.query_id,a.query_id);
 assert.equal(calls.at(-1).args.skip_original_lookup,true);
 assert.equal(b.distinct_media_count,1);
 await assert.rejects(api.ask(body('ask',{question:'second unique angle',searchId:a.search_id}),undefined,{fromChat:true}),/重复/);
 await assert.rejects(api.ask(body('ask',{question:'new',libraryId:'other',searchId:a.search_id}),undefined,{fromChat:true}),/不属于/);
 await assert.rejects(api.ask(body('ask',{question:'new',threadId:'t2',searchId:a.search_id}),undefined,{fromChat:true}),/不属于/);
 const c=await api.ask(body('ask',{question:'third angle',searchId:a.search_id}),undefined,{fromChat:true});assert.equal(c.remaining_rounds,0);
 const groups=await api.evidence('t1');assert.deepEqual(groups.map(g=>g.search_round),[3,2,1]);
 assert.equal(new Set(groups.map(g=>g.query_id)).size,3);assert.ok(groups.every(g=>g.references[0].citation_id==='1'));
 await assert.rejects(api.ask(body('ask',{question:'fourth',searchId:a.search_id}),undefined,{fromChat:true}),/3 轮/);
 const d=await api.ask(body('ask',{question:'explicit new task'}),undefined,{fromChat:true});
 assert.notEqual(d.search_id,a.search_id);assert.equal((await api.evidence('t1')).length,1);
});

test('own-library scope uses exact official addable-list match when official search returns unnamed entry, never for subscriptions',async()=>{
 const short='ABC_DE_1X2345AB';
 let kind='own',mode='success',calls=[];
 const api=createWorkspace({catalog:{load:async()=>({server:'ima-plugin',identity:'id',items:[{...LIB,kind}]})},current:()=> 'ima-plugin',getSelection:async()=>({selections:[]}),
 callTool:async(name,args)=>{
  calls.push(name);
  if(name.endsWith('__search_knowledge_base'))return mode==='deny'?{ok:false,permissionCode:220030}:{ok:true,data:{items:[{openapi_id:short,name:''}],is_end:true}};
  if(name.endsWith('__get_addable_knowledge_base_list'))return {ok:true,data:{addable_knowledge_base_list:[{id:short,name:LIB.title}],is_end:true}};
  if(name.endsWith('__list_knowledge_files'))return {ok:true,data:{items:[{media_id:'m',title:'test'}],is_end:true}};
  throw Error(name);
 }});
 const r=await api.act(body('resolve'));assert.deepEqual(r.choices,[{id:short,name:LIB.title}]);assert.equal(r.source,'official_addable_list');
 assert.equal((await api.act(body('list',{openapiId:short}))).items.length,1);
 kind='subscribed';calls=[];const s=await api.act(body('resolve',{threadId:'t2'}));assert.equal(s.choices.length,0);assert.ok(!calls.some(n=>n.endsWith('__get_addable_knowledge_base_list')));
 kind='own';mode='deny';calls=[];await assert.rejects(api.act(body('resolve',{threadId:'t3'})),/受限/);assert.ok(!calls.some(n=>n.endsWith('__get_addable_knowledge_base_list')));
});
