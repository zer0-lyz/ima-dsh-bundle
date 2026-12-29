import { randomUUID } from 'node:crypto';
// Read-only document workspace. All operations resolve the current connection
// and catalog instead of accepting arbitrary media URLs or guessed IDs.
const TTL=30*60_000, MAX_THREADS=12, MAX_REFS=100, MAX_MEDIA=1500, MAX_ROUNDS=3, MAX_RESULTS=12;
const bounded=(v,max=1000)=>typeof v==='string'?v.slice(0,max):'';
const required=(v,max=200)=>{if(typeof v!=='string'||!v.trim()||v!==v.trim()||v.length>max)throw new Error('缺少或无效的查询参数');return v;};
const pages=v=>Array.isArray(v)?v.filter(n=>Number.isInteger(n)&&n>0).slice(0,50):[];
const safeIma=v=>{try{const u=new URL(v);return u.protocol==='https:'&&u.hostname==='ima.qq.com'&&!u.username&&!u.password&&!u.port&&u.pathname==='/wikis'?u.href:null;}catch{return null;}};
const safeFile=v=>{try{const u=new URL(v),h=u.hostname;return u.protocol==='https:'&&!u.username&&!u.password&&(!u.port||u.port==='443')&&(h==='ima.qq.com'||h.endsWith('.myqcloud.com')||h.endsWith('.qcloud.com')||h.endsWith('.qq.com'))?u.href:null;}catch{return null;}};
function viewer(askId,mediaId){
 if(!askId||!mediaId)return null;
 let d=mediaId;if(d.endsWith(askId))d=d.slice(0,-askId.length).replace(/_$/,'');
 if(!d)return null;
 return 'https://ima.qq.com/wikis?knowledgeBaseId='+encodeURIComponent(askId)+'&docId='+encodeURIComponent(d);
}
function reference(r){
 return {citation_id:bounded(r.citation_id,128)||null,title:bounded(r.title)||'未命名',media_id:bounded(r.media_id,512)||null,
  content:bounded(r.content,8000),page_numbers:pages(r.page_numbers),display_labels:Array.isArray(r.display_labels)?r.display_labels.map(v=>bounded(v,40)).slice(0,20):[],
  evidence_status:bounded(r.evidence_status,80),original_access:bounded(r.original_access,80),permission_code:r.permission_code===220030?220030:null,
  ima_view_url:safeIma(r.ima_view_url),snippet_truncated:r.snippet_truncated===true,ambiguous:r.ambiguous===true,
  fragments:Array.isArray(r.fragments)?r.fragments.slice(0,8).map(f=>({content:bounded(f.content,8000),page_numbers:pages(f.page_numbers),truncated:!!f.truncated})):[],
  file_content_preview:bounded(r.file_content_preview,4000),content_preview_note:bounded(r.content_preview_note,300)};
}
function audit(a){
 const ids=k=>Array.isArray(a?.[k])?a[k].map(v=>bounded(v,128)).slice(0,500):[];
 return {status:bounded(a?.status,80)||'unknown',cited_ids:ids('cited_ids'),matched_ids:ids('matched_ids'),missing_ids:ids('missing_ids'),ambiguous_ids:ids('ambiguous_ids'),no_excerpt_ids:ids('no_excerpt_ids'),omitted_ids:ids('omitted_ids'),semantic_verification:'not_performed'};
}
export function createWorkspace({catalog,callTool,current,getSelection}){
 const threads=new Map(), scopes=new Map();
 const prune=map=>{for(const [k,v] of map)if(Date.now()-v.at>TTL)map.delete(k);while(map.size>=MAX_THREADS)map.delete(map.keys().next().value);};
 function scopeKey(threadId,entry){return threadId+'\0'+entry.server+'\0'+entry.identity+'\0'+entry.item.id;}
 function scope(threadId,entry){
  const key=scopeKey(threadId,entry);let s=scopes.get(key);
  if(!s||Date.now()-s.at>TTL){prune(scopes);s={at:Date.now(),ids:new Set(),media:new Map(),denied:false,search:null,busy:false};scopes.set(key,s);}
  s.at=Date.now();return s;
 }
 async function getEntry(id,server,signal,revision){
  const cat=await catalog.load({signal,revision:bounded(revision,200)});
  if(server&&cat.server!==server)throw new Error('IMA 连接已变化，请刷新');
  const item=cat.items.find(x=>x.id===id);if(!item)throw new Error('知识库不在当前连接目录，请刷新');
  return {item,server:cat.server,identity:String(cat.identity||cat.server)+'\0'+(cat.revision||''),titleUnique:cat.items.filter(x=>x.title.trim()===item.title.trim()).length===1};
 }
 async function run(entry,name,args,signal){
  if(current()!==entry.server)throw new Error('IMA 连接已变化，请刷新');
  const result=await callTool('mcp__'+entry.server+'__'+name,args,signal);
  if(!result.ok)throw new Error(result.permissionCode===220030?'IMA 订阅库原文访问受限（220030）': 'IMA 官方工具调用未成功：'+name+'；请检查连接、权限或重载桥接');
  if(current()!==entry.server)throw new Error('IMA 连接已变化，请刷新');
  return result.data;
 }
 function put(threadId,entry,data,question,search,round){
  const key=threadId,refs=(Array.isArray(data.references)?data.references:[]).slice(0,MAX_REFS).map(reference);
  const s=scope(threadId,entry);
  if(refs.some(r=>r.permission_code===220030||r.original_access==='permission_denied'))s.denied=true;
  for(const r of refs)if(r.media_id&&!r.ambiguous&&s.media.size<MAX_MEDIA)s.media.set(r.media_id,r);
  let t=threads.get(key);
  if(!t||Date.now()-t.at>TTL||t.server!==entry.server||t.identity!==entry.identity){prune(threads);t={at:Date.now(),server:entry.server,identity:entry.identity,results:[]};threads.set(key,t);}
  t.at=Date.now();
  const item={id:entry.item.id,title:entry.item.title,question:bounded(question,4000),at:t.at,search_id:search.id,search_round:round,query_id:search.id+":"+round,
   references:refs,citation_audit:audit(data.citation_audit),references_count:Number(data.references_count)||refs.length,
   references_returned:refs.length,references_truncated:!!data.references_truncated,original_access:s.denied?'permission_denied':'unknown'};
  // Keep all completed rounds in the active search, each with its own
  // citation namespace. A new explicit search replaces only this library's old search.
  const previous=t.results.filter(x=>x.id!==item.id||x.search_id===search.id);
  const same=previous.filter(x=>x.search_id===search.id);
  const distinct=new Set([...same,item].flatMap(x=>x.references.map(r=>r.media_id).filter(Boolean)));
  item.distinct_media_count=distinct.size;
  t.results=[item,...previous].slice(0,MAX_RESULTS);
  return item;
 }
 const validateThread=v=>required(v,200);
 async function ask({threadId,libraryId,server,question,revision,searchId},signal,{fromChat=false}={}){
  threadId=validateThread(threadId);question=required(question,4000);
  const entry=await getEntry(required(libraryId,512),server,signal,revision);
  if(!entry.item.askId)throw new Error('当前知识库未提供可核验问答 ID');
  if(fromChat){
   const found=await getSelection(threadId),sel=found.selections|| (found.selection?[found.selection]:[]);
   if(sel.length&&!sel.some(x=>x.id===entry.item.id&&x.askId===entry.item.askId&&x.server===entry.server))throw new Error('指定知识库不属于当前会话已勾选且验证的范围');
  }
  const s=scope(threadId,entry);
  if(s.busy)throw new Error('当前知识库查询正在进行，请等待回执，不要并发补检');
  const normalized=question.replace(/\s+/g,' ').trim().toLocaleLowerCase();
  let search;
  if(searchId!==undefined&&searchId!==null&&searchId!==''){
   search=s.search;
   if(typeof searchId!=='string'||!search||search.id!==searchId)throw new Error('补检 ID 不属于当前会话、连接或知识库；请重新发起明确的新查询');
   if(search.terminated||search.rounds>=MAX_ROUNDS)throw new Error('本次检索已结束或达到 3 轮上限');
   if(search.questions.includes(normalized))throw new Error('禁止重复同一查询；应换检索角度');
  }else{
   search={id:randomUUID(),rounds:0,questions:[],terminated:false};
   s.search=search;
  }
  const round=++search.rounds;search.questions.push(normalized);s.busy=true;
  try{
   const data=await run(entry,'ask_knowledge_base',{knowledge_base_id:entry.item.askId,question,evidence_mode:'strict',...(entry.server==='ima-plugin'&&s.denied?{skip_original_lookup:true}:{})},signal);
   if(!data.citation_audit)throw new Error('桥接缺少引用证据新版协议，请重载 ima-plugin');
   const stored=put(threadId,entry,data,question,search,round);
   const searchInfo={search_id:search.id,search_round:round,query_id:stored.query_id,remaining_rounds:MAX_ROUNDS-round,
    distinct_media_count:stored.distinct_media_count,distinct_media_is_not_distinct_case:true,
    original_access_restricted:s.denied,
    follow_up_rule:'Only if distinct evidence-supported events are fewer than requested: search a different angle in the same library, passing search_id. Do not retry original-file permission errors; at most three total rounds.'};
   if(!fromChat)return {...stored,...searchInfo};
   const {generated_draft_unverified,...evidenceOnly}=data;
   return {...evidenceOnly,...searchInfo,generated_draft_omitted:generated_draft_unverified!==undefined,answer:'仅根据 references 逐项核验证据，未取得对应片段的事实不得输出为已证实。不同轮次引用 ID 不通用，统一使用 query_id + citation_id。'};
  }catch(error){search.terminated=true;throw error;}
  finally{s.busy=false;}
 }
 async function act(body,signal){
  const threadId=validateThread(body.threadId);
  if(body.action==='ask')return ask(body,signal);
  const entry=await getEntry(required(body.libraryId,512),body.server,signal,body.revision),s=scope(threadId,entry);
  if(body.action==='resolve'){
   let cursor='',complete=false;const all=[];
   for(let i=0;i<5;i++){
    const found=await run(entry,'search_knowledge_base',{query:entry.item.title,cursor,limit:20},signal);
    if(!Array.isArray(found.items))throw new Error('知识库检索返回无效');
    all.push(...found.items);
    if(found.is_end===true){complete=true;break;}
    if(!found.next_cursor||found.next_cursor===cursor)break;
    cursor=found.next_cursor;
   }
   const matches=rows=>rows.filter(x=>x.name?.trim()===entry.item.title.trim()&&typeof x.openapi_id==='string'&&x.openapi_id.length>0&&x.openapi_id.length<=512).map(x=>({id:x.openapi_id,name:x.name}));
   let choices=matches(all),source='official_search';
   // Only own/shared libraries may be looked up in the documented list of
   // libraries accessible for additions. A SEARCH success without a name is
   // not a permission denial and this exact title check is not a bypass.
   // Never infer the ID from a blank-name search result, a Cookie ID or an
   // ambiguous title; subscription restrictions are unchanged.
   if(complete&&!choices.length&&entry.titleUnique&&['own','shared'].includes(entry.item.kind)){
    let c='',done=false;const addable=[];
    for(let i=0;i<5;i++){
     const found=await run(entry,'get_addable_knowledge_base_list',{cursor:c,limit:50},signal);
     if(!Array.isArray(found.addable_knowledge_base_list))throw new Error('官方可添加知识库返回格式异常');
     addable.push(...found.addable_knowledge_base_list.map(x=>({name:x.name||x.basic_info?.name,openapi_id:x.id||x.knowledge_base_id})));
     if(found.is_end===true){done=true;break;}
     if(!found.next_cursor||found.next_cursor===c)break;c=found.next_cursor;
    }
    choices=matches(addable);complete=done;source='official_addable_list';
   }
   const unique=[...new Map(choices.map(x=>[x.id,x])).values()];
   const verified=entry.titleUnique&&complete&&unique.length===1;
   s.ids=new Set(verified?unique.map(x=>x.id):[]);
   return {choices:unique,incomplete:!complete||!entry.titleUnique,kind:entry.item.kind,source};
  }
  if(body.action==='list'||body.action==='search'){
   const openapiId=required(body.openapiId,512);
   if(!s.ids.has(openapiId))throw new Error('请先通过官方知识库搜索明确确认目录 ID');
   const cursor=bounded(body.cursor,2000);
   const args={knowledge_base_id:openapiId,cursor};
   if(body.action==='list'){
    args.limit=40;
    if(body.folderId){const id=required(body.folderId,512);if(!s.media.has('folder:'+id))throw new Error('文件夹未来自当前目录');args.folder_id=id;}
   }else args.query=required(body.query,300);
   const out=await run(entry,body.action==='list'?'list_knowledge_files':'search_knowledge',args,signal);
   if(!Array.isArray(out.items))throw new Error('官方目录返回格式异常');
   const items=out.items.slice(0,100).map(x=>({title:bounded(x.title)||'未命名',media_id:bounded(x.media_id,512)||null,folder_id:bounded(x.folder_id,512)||null,
    excerpt:bounded(x.excerpt,8000),evidence_status:bounded(x.evidence_status,80),media_type:x.media_type??null,ima_view_url:viewer(entry.item.askId,x.media_id)}));
   for(const x of items){if(s.media.size>=MAX_MEDIA)s.media.delete(s.media.keys().next().value);if(x.folder_id)s.media.set('folder:'+x.folder_id,x);if(x.media_id)s.media.set(x.media_id,x);}
   return {items,is_end:out.is_end===true,next_cursor:bounded(out.next_cursor,2000),truncated:!!out.truncated};
  }
  if(body.action==='preview'){
   const id=required(body.mediaId,512),known=s.media.get(id);
   if(!known)throw new Error('该文件未来自当前知识库的检索或引用');
   const link=known.ima_view_url||viewer(entry.item.askId,id);
   if(s.denied||known.permission_code===220030)return {status:'permission_denied',permission_code:220030,ima_view_url:link};
   const out=await run(entry,'preview_knowledge_file',{media_id:id},signal);
   if(out.permission_code===220030){s.denied=true;return {status:'permission_denied',permission_code:220030,ima_view_url:link};}
   return {status:bounded(out.status,80),preview:bounded(out.preview,20000),preview_truncated:!!out.preview_truncated,
    direct_url:safeFile(out.direct_url),ima_view_url:link,message:bounded(out.message,300)};
  }
  throw new Error('未知工作区操作');
 }
 async function evidence(threadId,signal,revision){
  threadId=validateThread(threadId);const t=threads.get(threadId);
  if(!t||Date.now()-t.at>TTL||t.server!==current())return [];
  const cat=await catalog.load({signal,revision:bounded(revision,200)});
  if(t.server!==cat.server||t.identity!==String(cat.identity||cat.server)+'\0'+(cat.revision||''))return [];
  return t.results.filter(x=>cat.items.some(i=>i.id===x.id));
 }
 return {act,ask,evidence};
}
