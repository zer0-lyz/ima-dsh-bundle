/**
 * 把 IMA `list_knowledge_bases_full` 的返回整理成面板要用的列表。
 * 真实返回是 `{ knowledge_bases: [{ basic_info, type, member_info, cookie_knowledge_base_id, ... }] }`，
 * 这里按已知结构取值；遇到别的形状时退回「有标题 + 有 id 就收」的宽松扫描。
 */

/** IMA 的 type：1=自建，2=共享，3=订阅。 */
export function kindOf(entry) {
  const type = Number(entry && entry.type);
  if (type === 1) return 'own';
  if (type === 2) return 'shared';
  if (type === 3) return 'subscribed';
  const newType = Number(entry && entry.new_type);
  if (newType === 1005) return 'subscribed';
  if (newType === 1002) return 'own';
  return 'other';
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function count(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function fromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const basic = entry.basic_info && typeof entry.basic_info === 'object' ? entry.basic_info : {};
  const title = text(basic.name) || text(entry.name) || text(entry.title);
  const askId = text(entry.cookie_knowledge_base_id) || text(entry.cookieKnowledgeBaseId);
  const openapiId = text(entry.openapi_knowledge_base_id) || text(entry.openapiKnowledgeBaseId);
  const id = askId || openapiId || text(entry.id);
  if (!title || !id) return null;
  const creator = basic.creator && typeof basic.creator === 'object' ? text(basic.creator.nickname) : '';
  const members = entry.member_info && typeof entry.member_info === 'object' ? count(entry.member_info.member_count) : null;
  return {
    id,
    // Only the cookie ID is documented as an ask_knowledge_base identifier.
    askId: askId || null,
    openapiId,
    title,
    kind: kindOf(entry),
    docs: count(basic.knowledge_total_size),
    updated: text(basic.knowledge_base_status_toast),
    creator,
    description: text(basic.description),
    members,
  };
}

function loose(value, out, seen) {
  if (Array.isArray(value)) { for (const item of value) loose(item, out, seen); return out; }
  if (!value || typeof value !== 'object') return out;
  const title = text(value.name) || text(value.title) || text(value.knowledge_base_name);
  const askId = text(value.cookie_knowledge_base_id) || text(value.cookieKnowledgeBaseId);
  const openapiId = text(value.openapi_knowledge_base_id) || text(value.openapiKnowledgeBaseId);
  const id = askId || openapiId || text(value.knowledge_base_id) || text(value.id);
  if (title && id && !seen.has(id)) {
    seen.add(id);
    out.push({ id, askId: askId || null, openapiId, title, kind: 'other', docs: null, updated: '', creator: '', description: '', members: null });
  }
  for (const nested of Object.values(value)) loose(nested, out, seen);
  return out;
}

export function parseKnowledgeBases(data) {
  const list = data && Array.isArray(data.knowledge_bases) ? data.knowledge_bases : null;
  if (list) {
    const items = [];
    const seen = new Set();
    for (const entry of list) {
      const item = fromEntry(entry);
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); }
    }
    return items;
  }
  return loose(data, [], new Set());
}
