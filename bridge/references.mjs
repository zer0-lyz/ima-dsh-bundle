/** Collect IMA citation events without confusing the visible label, index ID,
 * media ID, or result ordering. Never infer an index from title/array position. */
const MAX_RECORDS=500, MAX_FRAGMENT=8_000, MAX_FRAGMENTS=8;
const isRecord=v=>v && typeof v==='object'&&!Array.isArray(v);
function decoded(value){if(typeof value!=='string')return value;try{return JSON.parse(value)}catch{return null}}
function s(v,max=1000){return (typeof v==='string'||typeof v==='number')?String(v).slice(0,max):''}
function first(v,...keys){for(const k of keys){const x=v?.[k];if(typeof x==='string'&&x.trim())return x;if(typeof x==='number'&&Number.isFinite(x))return String(x)}return ''}
function keyOf(v){const id=s(v,128).trim();return /^[\w.-]{1,128}$/u.test(id)?id:''}
function pagesOf(positions){const found=new Set();for(const p of Array.isArray(positions)?positions:[]){const raw=p?.pdf_position?.page_index??p?.pdfPosition?.pageIndex; if(raw===undefined||raw===null||raw==='')continue;const n=Number(raw);if(Number.isInteger(n)&&n>=0&&n<1_000_000)found.add(n+1)}return [...found].sort((a,b)=>a-b)}
function record(raw,indexId,source) {
 if(!isRecord(raw))return null;
 const candidate=first(raw,'media_id','mediaId')||first(raw,'id');
 const mediaId=candidate===indexId&&!raw.media_id&&!raw.mediaId?'':candidate,title=first(raw,'title','media_title','mediaTitle','name','file_name');
 const rawSnippet=first(raw,'content','highlight_content','highlightContent','snippet','text');
 if(!mediaId&&!title&&!rawSnippet)return null;
 const pages=pagesOf(raw.positions);
 return {
  citation_id:indexId||null, media_id:s(mediaId,512)||null, title:s(title,1000)||null,
  kb_name:s(first(raw,'kb_name','kbName','knowledge_base_name','knowledgeBaseName')||first(raw.knowledge_base_info||raw.knowledgeBaseInfo,'name'),300)||null,
  content:s(rawSnippet,MAX_FRAGMENT), page_numbers:pages,
  snippet_truncated:rawSnippet.length>MAX_FRAGMENT,
  sources:[source],
  fragments:rawSnippet?[{content:s(rawSnippet,MAX_FRAGMENT),page_numbers:pages,truncated:rawSnippet.length>MAX_FRAGMENT}]:[],
 };
}
function identityConflict(a,b) {
 if(a.media_id&&b.media_id)return a.media_id!==b.media_id;
 if(a.title&&b.title&&!a.media_id&&!b.media_id)return a.title!==b.title;
 return false;
}
function mergeIndexed(a,b) {
 if(!a)return b;
 if(a.ambiguous||identityConflict(a,b))return {citation_id:a.citation_id,ambiguous:true,media_id:null,title:null,content:'',fragments:[],page_numbers:[],sources:[...new Set([...a.sources,...b.sources])]};
 const fragments=[...a.fragments];let overflow=Boolean(a.snippet_truncated||b.snippet_truncated);
 let budget=MAX_FRAGMENT-fragments.reduce((n,f)=>n+f.content.length,0);
 for(const f of b.fragments){if(fragments.some(x=>x.content===f.content&&JSON.stringify(x.page_numbers)===JSON.stringify(f.page_numbers)))continue;if(fragments.length>=MAX_FRAGMENTS||budget<=0){overflow=true;continue}const part=f.content.slice(0,budget);budget-=part.length;overflow ||= part.length<f.content.length;fragments.push({...f,content:part,truncated:f.truncated||part.length<f.content.length})}
 const combined=fragments.map(f=>f.content).join('\n\n');
 return {
  ...a,media_id:a.media_id||b.media_id,title:a.title||b.title,kb_name:a.kb_name||b.kb_name,
  content:combined.slice(0,MAX_FRAGMENT),fragments,
  page_numbers:[...new Set([...a.page_numbers,...b.page_numbers])].sort((x,y)=>x-y),
  sources:[...new Set([...a.sources,...b.sources])],
  snippet_truncated:overflow||combined.length>MAX_FRAGMENT,
 };
}
export function createReferenceCollector(){
 const indexed=new Map(),unindexed=new Map();let referenceEvents=0, discarded=0;
 function add(raw,id,source){
  const k=keyOf(id),v=record(raw,k,source);if(!v)return;
  const key=k||v.media_id||('title:'+v.title);
  const map=k?indexed:unindexed;
  if(!map.has(key)&&indexed.size+unindexed.size>=MAX_RECORDS){discarded++;return}
  const existing=map.get(key);
  // Unindexed items are only candidates. Never append their excerpts to a
  // numbered citation merely because the media ID matches.
  map.set(key,mergeIndexed(existing,v));
 }
 function addArray(value,source) {
  value=decoded(value);if(!value)return;
  if(Array.isArray(value)){for(const raw of value)add(raw,first(raw,'citation_id','reference_id','referenceId','index_id','indexId','index'),source);}
  else if(isRecord(value)){
   for(const [key,raw] of Object.entries(value)){
    // A numeric-key map is an explicit index mapping. Named properties
    // (such as files/medias) are not citation IDs.
    if(/^\d+$/.test(key))add(raw,key,source);
   }
  }
 }
 function consume(payload){
  const kind=payload.Type||payload.type||'',data=payload.Data??payload.data;
  if(kind==='referenceIndexes'){
   referenceEvents++;
   const block=decoded(data?.reference_indexes??data?.referenceIndexes);
   const indexes=decoded(block?.indexes??(Array.isArray(block)?block:undefined)??data?.indexes);
   if(indexes) {
    if(Array.isArray(indexes))addArray(indexes,'referenceIndexes');
    else if(isRecord(indexes))for(const [key,value] of Object.entries(indexes))add(value,key,'referenceIndexes');
   }else if(isRecord(data))addArray(data,'referenceIndexes');
  }
  if(kind==='blockMessage')addArray(data?.references??data?.citation_message?.references??data?.citationMessage?.references,'blockMessage');
  if(kind==='fileList'){
   const list=data?.file_list??data?.fileList??data;
   addArray(list?.files??list?.medias??(Array.isArray(list)?list:null),'fileList');
  }
  for(const [value,source] of [[payload.references,'references'],[payload.knowledge_refs,'knowledge_refs'],[payload.medias,'medias']])addArray(value,source);
  if(kind!=='referenceIndexes'&&kind!=='blockMessage')addArray(data?.references,'event.references');
  for(const msg of Array.isArray(payload.msgs)?payload.msgs:[]){
   const refs=decoded(msg?.content?.context_refs??msg?.content?.contextRefs);
   if(refs)addArray(refs.medias??refs.references,'context_refs');
  }
 }
 function finalize(answer,kbId,viewUrl) {
  const mentions=[];
  // The number shown to the reader can repeat; the URL's id is authoritative.
  for(const m of String(answer).matchAll(/\[(\d+)\]\(@index-ref\?([^)]*)\)/g)){
   const id=keyOf(new URLSearchParams(m[2]).get('id'));if(id)mentions.push({label:m[1],citation_id:id});
  }
  const citedIds=[...new Set(mentions.map(m=>m.citation_id))];
  const labels=new Map();for(const m of mentions){const set=labels.get(m.citation_id)||new Set();set.add(m.label);labels.set(m.citation_id,set)}
  const ordered=[...citedIds.filter(id=>indexed.has(id)),...indexed.keys()].filter((id,i,a)=>a.indexOf(id)===i);
  const decorate=v=>{
   const meta=v.media_id?unindexed.get(v.media_id):null;
   const r={...v,title:v.title||meta?.title||null,kb_name:v.kb_name||meta?.kb_name||null};
   const labelSet=labels.get(v.citation_id);r.display_labels=labelSet?[...labelSet]:[];
   r.ima_view_url=v.media_id&&!v.ambiguous?viewUrl(kbId,v.media_id):null;
   r.evidence_status=v.ambiguous?'ambiguous':!v.citation_id?'unindexed':v.content.trim()?'excerpt_available':'excerpt_unavailable';
   return r;
  };
  const refs=ordered.map(id=>decorate(indexed.get(id)));
  const candidates=[...unindexed.values()].filter(v=>!v.media_id||!refs.some(r=>r.media_id===v.media_id)).map(decorate);
  const missing=citedIds.filter(id=>!indexed.has(id));
  const ambiguous=citedIds.filter(id=>indexed.get(id)?.ambiguous);
  const noExcerpt=citedIds.filter(id=>indexed.has(id)&&!indexed.get(id).ambiguous&&!indexed.get(id).content.trim());
  return {
   references:refs.length?refs:candidates,
   unindexed_candidates:refs.length?candidates:[],
   referenceCount:refs.length||candidates.length,
   citationAudit:{
    status:citedIds.length===0?'no_indexed_citations':missing.length||ambiguous.length||noExcerpt.length||discarded?'incomplete':'mapped_excerpts_unverified',
    cited_ids:citedIds, mentions, matched_ids:citedIds.filter(id=>indexed.has(id)), missing_ids:missing,
    ambiguous_ids:ambiguous, no_excerpt_ids:noExcerpt, reference_events:referenceEvents,
    indexed_count:indexed.size, unindexed_count:unindexed.size, discarded_count:discarded,
    semantic_verification:'not_performed'
   }
  }
 }
 return {consume,finalize};
}
