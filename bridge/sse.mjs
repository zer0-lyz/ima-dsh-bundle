import { waitFor, throwIfAborted } from './network.mjs';
import {createReferenceCollector} from './references.mjs';

const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EVENT_BYTES = 1024 * 1024;
const MAX_EVENTS = 20_000;
const MAX_ANSWER = 300_000;
const authOrPermission = /登录过期|登录失败|请重新登录|未登录|无权限|没有权限|权限不足|加入知识库|需要订阅|token expired|session expired|unauthorized|forbidden/i;
function asObject(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}
function textOf(value) { return typeof value === 'string' ? value : typeof value?.text === 'string' ? value.text : ''; }
function boundedHint(text) { return String(text || '').replace(/[\r\n]+/g,' ').slice(0,160); }

/** SSE and legacy single-data-line responses. Never manufacture an answer from a
 * toast or status event. Keep counts only, not full diagnostic copies of events. */
export async function parseSSEStream(response, knowledgeBaseId, viewUrl) {
  if (!response.body) throw new Error('IMA 问答没有返回可用的事件流');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '', pending = [], answer = '', totalBytes = 0;
  const collector=createReferenceCollector();
  let rawEventCount = 0, malformed = 0, doneMarker = false, eof = false;
  const errorHints = [];
  let fatal = '';
  const append = (text, snapshot = false) => {
    if (typeof text !== 'string' || !text) return;
    if (snapshot && answer && text.startsWith(answer)) answer = text;
    else if (!(snapshot && (answer===text||answer.endsWith(text)))) answer += text;
    if (answer.length > MAX_ANSWER) throw new Error('IMA 问答超过文本上限');
  };
  function hint(text, hard = false) {
    if (!text) return;
    if (errorHints.length < 10) errorHints.push({type: hard ? 'error' : 'hint', text: boundedHint(text)});
    if (hard || authOrPermission.test(String(text))) fatal = boundedHint(text);
  }
  function event(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) { malformed++; return; }
    if (++rawEventCount > MAX_EVENTS) throw new Error('IMA 问答事件数超过上限');
    const kind = json.Type || json.type || '';
    collector.consume(json);
    if ((json.code !== undefined && Number(json.code) !== 0) || /^(error|failed|failure)$/i.test(String(kind))) {
      hint(json.msg || json.message || json.error || 'IMA 上游返回错误', true); return;
    }
    let content = kind === 'blockMessage' ? (json.Data??json.data)?.text_message?.Text ?? (json.Data??json.data)?.textMessage?.text : '';
    if (!content && Array.isArray(json.task_infos)) {
      content = json.task_infos.map(task => {
        if (task?.toast_task?.content) hint(task.toast_task.content);
        const t = task?.text_task || task?.answer_task || task?.chat_task || task?.content_task;
        return textOf(t?.content) || textOf(t?.text);
      }).join('');
    } else if (Array.isArray(json.task_infos)) {
      for (const task of json.task_infos) if (task?.toast_task?.content) hint(task.toast_task.content);
    }
    content ||= textOf(json.content) || textOf(json.Text) || textOf(json.answer) || textOf(json.text);
    if (!content && Array.isArray(json.choices)) {
      const delta = json.choices[0]?.delta || json.choices[0]?.message || json.choices[0];
      content = textOf(delta?.content) || textOf(delta?.text);
    }
    if (!content && Array.isArray(json.content?.msgs)) content = json.content.msgs.map(m=>textOf(m?.content)||textOf(m?.text)).join('');
    if (!content) content = textOf(json.content?.Text);
    // Pick one representation of each event, rather than appending the same msgs twice.
    const msgs = Array.isArray(json.msgs) ? json.msgs : [];
    if (!content) content = msgs.filter(m=>m?.type===1).map(m=>textOf(m.content)).join('');
    append(content);
    for (const msg of msgs) {
      if (msg?.type === 3 && msg.content) {
        const value = msg.content.answer, decoded = asObject(value);
        const snapshot = textOf(decoded?.Text) || (typeof decoded==='string'?decoded:textOf(value));
        if (snapshot && snapshot !== content) append(snapshot,true);

      } else if (msg?.type!==1 && msg?.content) {
        const value=textOf(msg.content);
        if (value && authOrPermission.test(value)) hint(value,true);
      }
    }

  }
  function flushPending() {
    if (!pending.length) return;
    const data = pending.join('\n'); pending=[];
    if (data.trim()==='[DONE]') { doneMarker=true; return; }
    try { event(JSON.parse(data)); }
    catch (err) { if (err instanceof SyntaxError) malformed++; else throw err; }
  }
  function line(raw) {
    const l=raw.replace(/\r$/,'');
    if (!l.trim()) { flushPending(); return; }
    if (!l.startsWith('data:')) return;
    const data=l.slice(5).replace(/^ /,'');
    if(data.trim()==='[DONE]') { flushPending(); doneMarker=true; return; }
    pending.push(data);
    if(pending.reduce((n,x)=>n+x.length,0)>MAX_EVENT_BYTES)throw new Error('IMA SSE 单事件超过上限');
    // Some IMA servers deliver newline-delimited JSON without blank SSE separators.
    // Process complete JSON immediately; otherwise accumulate multi-line data.
    let parsed, valid=false;
    try { parsed=JSON.parse(pending.join('\n')); valid=true; } catch {}
    if(valid) { pending=[]; event(parsed); }
  }
  try {
    while(!doneMarker) {
      throwIfAborted();
      const {done,value}=await waitFor(reader.read());
      if(done){eof=true;buffer+=decoder.decode();break;}
      totalBytes += value.byteLength;
      if(totalBytes>MAX_STREAM_BYTES) throw new Error('IMA 问答事件流超过大小上限');
      buffer += decoder.decode(value,{stream:true});
      const lines=buffer.split('\n');buffer=lines.pop()||'';
      if(buffer.length>MAX_EVENT_BYTES)throw new Error('IMA SSE 单行超过上限');
      for(const l of lines){line(l);if(doneMarker)break;}
    }
    if(!doneMarker && buffer) line(buffer);
    flushPending();
    if(fatal) throw new Error('IMA 问答失败：' + fatal);
    if(malformed) throw new Error('IMA 问答事件流包含无法解析的事件，结果可能不完整，请重试');
    if(!answer.trim()) throw new Error(`IMA 问答没有返回可用回答（SSE 事件数=${rawEventCount}）`);
    return {answer:answer.trim(),...collector.finalize(answer,knowledgeBaseId,viewUrl),rawEventCount,errorHints,streamEnd:doneMarker?'done':'eof'};
  } finally {
    if(!eof) void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
