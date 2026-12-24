#!/usr/bin/env node
/**
 * ima-mcp-server — IMA 知识库 MCP 服务器
 *
 * 将 ima.qq.com API 封装为标准 MCP 工具，支持两种认证模式：
 *
 * 【OpenAPI 认证】— 基础操作（搜索、浏览、写入）
 *   凭证来源：
 *     1. 环境变量 IMA_CLIENT_ID / IMA_API_KEY
 *     2. 环境变量 IMA_OPENAPI_CLIENTID / IMA_OPENAPI_APIKEY
 *     3. 配置文件 ~/.config/ima/client_id 与 ~/.config/ima/api_key
 *
 * 【Cookie 认证】— 完整 RAG 能力（知识图谱+语义检索+LLM生成回答）
 *   凭证来源：环境变量 IMA_COOKIE（从浏览器开发者工具获取）
 *   可选：IMA_BKN（默认 212004022）
 *
 * 传输方式：stdio
 *
 * v4.0.0 — 删除 search_knowledge_base 工具，list_knowledge_bases_full 统一返回两套 ID
 * v4.2.0 — 删除 get_knowledge_base、get_knowledge_list、search_knowledge 三个工具（功能已被 ask_knowledge_base 完全覆盖）
 * v4.2.1 — 修复 upload_file COS 上传签名：改用自定义 HMAC-SHA1 签名替代 cos-nodejs-sdk-v5 SDK
 */

// Bundled copy: the MCP SDK import was replaced with a tiny local shim
// (./vendor) so the bridge runs inside the plugin without npm dependencies.
import { Server } from "./vendor/mcp-server.js";
import { StdioServerTransport } from "./vendor/mcp-stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "./vendor/mcp-types.js";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

// ──────────────────────────────────────────────────────────────
// 配置
// ──────────────────────────────────────────────────────────────
const BASE_URL = "https://ima.qq.com";
const API_PREFIX = "openapi/wiki/v1"; // 知识库模块
const NOTE_PREFIX = "openapi/note/v1"; // 笔记模块
const SERVER_NAME = "ima-mcp-server";
const SERVER_VERSION = "4.2.1";

// ──────────────────────────────────────────────────────────────
// 文件类型映射
// ──────────────────────────────────────────────────────────────
const FILE_TYPE_MAP = {
  pdf:   { media_type: 1,  content_type: "application/pdf" },
  doc:   { media_type: 3,  content_type: "application/msword" },
  docx:  { media_type: 3,  content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  ppt:   { media_type: 4,  content_type: "application/vnd.ms-powerpoint" },
  pptx:  { media_type: 4,  content_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  xls:   { media_type: 5,  content_type: "application/vnd.ms-excel" },
  xlsx:  { media_type: 5,  content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  csv:   { media_type: 5,  content_type: "text/csv" },
  md:    { media_type: 7,  content_type: "text/markdown" },
  markdown: { media_type: 7, content_type: "text/markdown" },
  png:   { media_type: 9,  content_type: "image/png" },
  jpg:   { media_type: 9,  content_type: "image/jpeg" },
  jpeg:  { media_type: 9,  content_type: "image/jpeg" },
  webp:  { media_type: 9,  content_type: "image/webp" },
  txt:   { media_type: 13, content_type: "text/plain" },
  xmind: { media_type: 14, content_type: "application/x-xmind" },
  mp3:   { media_type: 15, content_type: "audio/mpeg" },
  m4a:   { media_type: 15, content_type: "audio/mp4" },
  wav:   { media_type: 15, content_type: "audio/wav" },
  aac:   { media_type: 15, content_type: "audio/aac" },
};

function getFileInfo(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const info = FILE_TYPE_MAP[ext];
  if (!info) {
    throw new Error(
      `不支持的文件类型：.${ext}。支持的格式：PDF、Word、PPT、Excel、Markdown、图片(PNG/JPG/WebP)、TXT、XMind、音频(MP3/M4A/WAV/AAC)`
    );
  }
  const stat = fs.statSync(filePath);
  return {
    file_name: path.basename(filePath),
    file_ext: ext,
    file_size: stat.size,
    content_type: info.content_type,
    media_type: info.media_type,
  };
}

// ──────────────────────────────────────────────────────────────
// 凭证加载
// ──────────────────────────────────────────────────────────────
function readFileSafe(filePath) {
  try {
    return fs.readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function loadCredentials() {
  const clientId =
    process.env.IMA_CLIENT_ID ||
    process.env.IMA_OPENAPI_CLIENTID ||
    readFileSafe(path.join(os.homedir(), ".config", "ima", "client_id"));
  const apiKey =
    process.env.IMA_API_KEY ||
    process.env.IMA_OPENAPI_APIKEY ||
    readFileSafe(path.join(os.homedir(), ".config", "ima", "api_key"));

  if (!clientId || !apiKey) {
    throw new Error(
      "未找到 IMA 凭证。请通过以下任一方式配置：\n" +
        "  1. 环境变量 IMA_CLIENT_ID 和 IMA_API_KEY\n" +
        "  2. 环境变量 IMA_OPENAPI_CLIENTID 和 IMA_OPENAPI_APIKEY\n" +
        "  3. 配置文件 ~/.config/ima/client_id 和 ~/.config/ima/api_key\n" +
        "凭证获取地址：https://ima.qq.com/agent-interface"
    );
  }
  return { clientId, apiKey };
}

// ──────────────────────────────────────────────────────────────
// IMA Cookie 认证（完整 RAG 能力）
// ──────────────────────────────────────────────────────────────

/** 从 x-ima-cookie 字符串中解析 IMA-BKN */
function parseBknFromCookie(cookieStr) {
  try {
    const match = cookieStr.match(/IMA-BKN=([^;\s]+)/i);
    if (match) return match[1];
  } catch {
    // ignore
  }
  return null;
}

/**
 * RAG 会话需要的完整登录态：本地账号字段（UID/TOKEN）+ 页面请求头里的环境字段。
 * 自动授权或手动快路径曾只保存账号字段，列表接口看似正常，但 init_session 会返回 41。
 */
function checkRagCookieShape(cookieStr) {
  const loginKeys = new Set(["IMA-UID", "IMA-TOKEN", "IMA-REFRESH-TOKEN", "UID-TYPE", "TOKEN-TYPE", "USER_ID"]);
  const parts = String(cookieStr || "").split(";").map((part) => part.trim()).filter(Boolean);
  const hasAccount = /(?:^|;\s*)IMA-TOKEN=[^;\s]+/.test(cookieStr || "") && /(?:^|;\s*)IMA-UID=[^;\s]+/.test(cookieStr || "");
  const hasEnv = parts.some((part) => {
    const eq = part.indexOf("=");
    if (eq <= 0) return false;
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim();
    return value && !/^<redacted>$/i.test(value) && !loginKeys.has(key);
  });
  const missing = [];
  if (!/(?:^|;\s*)IMA-UID=[^;\s]+/.test(cookieStr || "")) missing.push("IMA-UID");
  if (!/(?:^|;\s*)IMA-TOKEN=[^;\s]+/.test(cookieStr || "")) missing.push("IMA-TOKEN");
  if (!hasEnv) missing.push("请求头环境字段（如 IMA-GUID / PLATFORM）");
  return { ok: hasAccount && hasEnv, missing };
}

function loadCookieCredentials() {
  const cookie = process.env.IMA_COOKIE || "";
  if (!cookie) {
    throw new Error(
      "未配置 IMA_COOKIE 环境变量。\n" +
        "获取方式：\n" +
        "  1. 浏览器打开 https://ima.qq.com 并登录\n" +
        "  2. F12 → Network → 发一条消息\n" +
        "  3. 找到 /cgi-bin/assistant/qa 请求\n" +
        "  4. 复制 Request Headers 中的 x-ima-cookie 完整值\n" +
        "  5. 设为环境变量 IMA_COOKIE"
    );
  }
  // 优先从 IMA_COOKIE 中解析 BKN，解析不到再用环境变量兜底（向后兼容）
  let bkn = parseBknFromCookie(cookie);
  if (!bkn) {
    bkn = process.env.IMA_BKN || "";
    if (bkn) {
      console.error("[Cookie] ⚠️ 从 IMA_COOKIE 中未解析到 IMA-BKN，使用 IMA_BKN 环境变量");
    }
  } else {
    console.error("[Cookie] 已从 IMA_COOKIE 解析 BKN");
  }
  return { cookie, bkn };
}

function hasCookieConfig() {
  return !!(process.env.IMA_COOKIE || "").trim();
}

function getCookieHeaders() {
  const { cookie, bkn } = loadCookieCredentials();
  // 如果缓存的 token 有效，注入到 Cookie 中
  let effectiveCookie = cookie;
  const headers = {
    "From_browser_ima": "1",
    "Extension_version": "999.999.999",
    Referer: "https://ima.qq.com/wikis",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  // BKN 从 IMA_COOKIE 中自动解析，有值才发送（避免发错误的默认值）
  if (bkn) {
    headers["x-ima-bkn"] = bkn;
  }

  if (currentToken && !isTokenExpired()) {
    // 替换或追加 IMA-TOKEN
    if (cookie.includes("IMA-TOKEN=")) {
      effectiveCookie = cookie.replace(/IMA-TOKEN=[^;]+/, `IMA-TOKEN=${currentToken}`);
    } else {
      effectiveCookie = cookie + `; IMA-TOKEN=${currentToken}`;
    }
    headers["authorization"] = `Bearer ${currentToken}`;
    console.error("[Cookie] 已注入刷新后的 Token");
  }

  headers["x-ima-cookie"] = effectiveCookie;
  return headers;
}

// ── Token 刷新缓存 ──
let currentToken = null;
let tokenValidUntil = 0;

function generateTempUskey() {
  return crypto.randomBytes(32).toString("base64");
}

function generateClientId() {
  return crypto.randomUUID();
}

function parseGuidFromCookie(cookieStr) {
  try {
    return cookieStr.split("IMA-GUID=")[1].split(";")[0];
  } catch {
    return "default_guid";
  }
}

/** 从 x-ima-cookie 中解析 IMA-UID */
function parseUserIdFromCookie(cookieStr) {
  try {
    const match = cookieStr.match(/IMA-UID=([^;]+)/);
    if (match) return match[1];
    // 降级：匹配 16 位十六进制 user_id
    const uidMatch = cookieStr.match(/user_id=([a-f0-9]{16})/);
    return uidMatch ? uidMatch[1] : null;
  } catch {
    return null;
  }
}

/** 从 x-ima-cookie 中解析 IMA-REFRESH-TOKEN */
function parseRefreshTokenFromCookie(cookieStr) {
  try {
    const match = cookieStr.match(/IMA-REFRESH-TOKEN=([^;]+)/);
    if (match) return decodeURIComponent(match[1]);
    // 降级：使用 IMA-TOKEN 作为 refresh_token
    const tokenMatch = cookieStr.match(/IMA-TOKEN=([^;]+)/);
    return tokenMatch ? decodeURIComponent(tokenMatch[1]) : null;
  } catch {
    return null;
  }
}

/** 用 refresh_token 换取新的访问 token */
async function refreshToken() {
  const cookie = (process.env.IMA_COOKIE || "").trim();
  if (!cookie) return false;

  const userId = parseUserIdFromCookie(cookie);
  const refreshTok = parseRefreshTokenFromCookie(cookie);

  if (!userId || !refreshTok) {
    console.error("[Cookie] 无法从 Cookie 解析 user_id / refresh_token，无法自动刷新");
    return false;
  }

  console.error("[Cookie] 正在刷新 Token…");
  try {
    const bkn = parseBknFromCookie(cookie) || process.env.IMA_BKN || "";
    const refreshHeaders = {
      "x-ima-cookie": cookie,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Referer: "https://ima.qq.com/",
    };
    if (bkn) refreshHeaders["x-ima-bkn"] = bkn;
    const res = await fetch(`${BASE_URL}/cgi-bin/auth_login/refresh`, {
      method: "POST",
      headers: refreshHeaders,
      body: JSON.stringify({ user_id: userId, refresh_token: refreshTok, token_type: 14 }),
    });
    const data = await res.json();

    if (data.code === 0 && data.token) {
      currentToken = data.token;
      tokenValidUntil =
        Date.now() + (parseInt(data.token_valid_time, 10) || 7200) * 1000;
      console.error(
        `[Cookie] Token 刷新成功，有效期至 ${new Date(tokenValidUntil).toLocaleString()}`
      );
      return true;
    }
    console.error(`[Cookie] Token 刷新失败 [${data.code}]：${data.msg}`);
    return false;
  } catch (e) {
    console.error(`[Cookie] Token 刷新异常：${e.message}`);
    return false;
  }
}

/** 检测 Token 是否过期（提前 5 分钟） */
function isTokenExpired() {
  if (!currentToken || tokenValidUntil === 0) return true;
  return Date.now() > tokenValidUntil - 5 * 60 * 1000;
}

/** 检测错误是否为登录过期（600001 / 600002 / 600003 / 401） */
function isLoginExpiredError(body) {
  if (!body) return false;
  const code = body.code;
  const msg = (body.msg || "").toLowerCase();
  if ([600001, 600002, 600003, 41, 110031].includes(code)) return true;
  const patterns = ["登录过期", "登录失败", "请重新登录", "token expired",
    "session expired", "会话已过期", "unauthorized"];
  return patterns.some((p) => msg.includes(p));
}

async function imaCookiePost(cgiPath, body, retryOnAuthError = true) {
  const headers = getCookieHeaders();
  const url = `${BASE_URL}/cgi-bin/${cgiPath}`;
  console.error(`[Cookie] POST ${url} | body_keys=${Object.keys(body || {}).join(",")}`);
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `IMA Cookie API 返回非 JSON 响应（${res.status}）：${text.slice(0, 200)}`
    );
  }

  // 检测登录过期 → 尝试自动刷新 Token 并重试（仅一次）
  if (retryOnAuthError && isLoginExpiredError(parsed)) {
    console.error(`[Cookie] 检测到登录过期 [${parsed.code}]，尝试自动刷新…`);
    const refreshed = await refreshToken();
    if (refreshed) {
      console.error("[Cookie] 刷新成功，重试原请求…");
      const retryHeaders = getCookieHeaders();
      const retryRes = await fetch(url, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify(body),
      });
      const retryText = await retryRes.text();
      let retryParsed;
      try {
        retryParsed = JSON.parse(retryText);
      } catch {
        throw new Error(
          `IMA Cookie API 返回非 JSON 响应（${retryRes.status}）：${retryText.slice(0, 200)}`
        );
      }
      return retryParsed;
    }
    throw new Error(
      `❌ 登录过期 [${parsed.code}]：${parsed.msg || "请重新登录"}。\n` +
        "自动刷新失败，请在浏览器中重新登录 https://ima.qq.com，" +
        "重新获取 x-ima-cookie 后更新环境变量 IMA_COOKIE。"
    );
  }

  return parsed;
}

/**
 * 初始化会话 — 获取 session_id 用于后续 QA 调用
 */
async function initSession(knowledgeBaseId) {
  const reqBody = {
    envInfo: { robotType: 5, interactType: 0 },
    relatedUrl: knowledgeBaseId,
    knowledgeBaseInfoWithFolder: {
      knowledgeBaseId: knowledgeBaseId,
      knowledge_base_id: knowledgeBaseId,   // 冗余：某些服务端可能只认 snake_case
      folderIds: [],
      folder_ids: [],                       // 冗余
    },
    sceneType: 1,
    msgsLimit: 10,
    forbidAutoAddToHistoryList: true,
    extraInfo: {
      knowledgeBaseId: knowledgeBaseId,
      from: "chat",
    },
  };
  const resp = await imaCookiePost("session_logic/init_session", reqBody);
  console.error(`[Cookie] init_session 响应: code=${resp.code}`);

  if (resp.code !== 0 || !resp.session_id) {
    throw new Error(
      `init_session 失败 [${resp.code}]：${resp.msg || resp.message || "未返回 session_id"}。` +
        "请在插件侧栏点「解除全部配置」后重新登录并完成授权（需要同时包含账号字段和请求头环境字段的完整 Cookie）；只刷新 Token 不足以恢复 RAG 会话。"
    );
  }
  return resp.session_id;
}

/**
 * 根据 knowledgeBaseId 和 media_id 构建 IMA 文件查看/下载 URL
 * 格式: https://ima.qq.com/wikis?knowledgeBaseId=<kb_id>&docId=<media_id>
 */
function buildFileViewUrl(knowledgeBaseId, mediaId) {
  if (!knowledgeBaseId || !mediaId) return null;
  // 尝试从 media_id 末尾解析出 kb_id（有些 media_id 包含 kb_id）
  const kbIdStr = String(knowledgeBaseId);
  // 如果 media_id 以 kb_id 结尾，截断后取前面的部分作为 docId
  let docId = mediaId;
  if (mediaId.endsWith(kbIdStr)) {
    docId = mediaId.slice(0, -kbIdStr.length);
    if (docId.endsWith("_")) docId = docId.slice(0, -1);
  }
  return `https://ima.qq.com/wikis?knowledgeBaseId=${encodeURIComponent(knowledgeBaseId)}&docId=${encodeURIComponent(docId)}`;
}

/**
 * 解析 SSE 流式响应，提取文本内容和参考资料
 */
async function parseSSEStream(response, knowledgeBaseId) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let fullText = "";
  let references = [];
  let rawEvents = [];
  let rawEventSummary = []; // 事件结构摘要（不存完整内容，节省日志量）
  let errorHints = []; // 收集错误/提示信息
  let allEventTypes = new Set(); // 收集 SSE 流中所有 Type 值（发现引用事件类型）
  let refCandidateEvents = []; // 疑似引用/来源的事件 dump
  let blockMessageDataKeys = new Set(); // blockMessage 事件中 Data 内部所有 key 组合
  let lastEvents = []; // 流末尾的事件（找出引用通常在最后）
  let referenceIndexesSeen = false; // 是否检测到 referenceIndexes 事件

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() || ""; // 保留不完整行

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      let data = trimmed;
      if (data.startsWith("data: ")) data = data.slice(6);
      else if (data.startsWith("data:")) data = data.slice(5);
      else continue;

      if (data === "[DONE]") continue;

      try {
        const json = JSON.parse(data);
        rawEvents.push(json);

        // ─── 诊断：收集所有事件类型 + 引用候选事件 ───
        if (json.Type) allEventTypes.add(json.Type);
        if (json.type) allEventTypes.add("(lc)" + json.type); // (lc) 前缀表示小写 type
        // 检查是否包含引用相关的 key（顶层 + Data 嵌套）
        const refKeys = ["reference", "citation", "source", "media", "knowledge", "search", "document", "url", "link", "context_refs", "medias", "file", "download", "attachment"];
        const topHasRef = Object.keys(json).some(k => refKeys.some(rk => k.toLowerCase().includes(rk)));
        const dataKeys = (json.Data && typeof json.Data === "object") ? Object.keys(json.Data) : [];
        const dataHasRef = dataKeys.some(k => refKeys.some(rk => k.toLowerCase().includes(rk)));
        if ((topHasRef || dataHasRef) && refCandidateEvents.length < 30) {
          refCandidateEvents.push({
            idx: rawEvents.length,
            keys: Object.keys(json).slice(0, 15),
            data_keys: dataKeys.slice(0, 15),
            Type: json.Type || json.type,
            sample: JSON.stringify(json).slice(0, 600),
          });
        }

        // ─── 诊断：收集 blockMessage 的 Data 内部 key 组合 ───
        if ((json.Type === "blockMessage" || json.type === "blockMessage") && dataKeys.length > 0) {
          blockMessageDataKeys.add(JSON.stringify(dataKeys.sort()));
        }

        // 收集事件摘要（优先展示事件中实际存在的所有 key）
        if (rawEventSummary.length < 10) {
          const allKeys = Object.keys(json);
          const summary = {
            _keys: allKeys.slice(0, 10),  // 事件中有哪些顶层字段
          };
          if (json.type !== undefined) summary.type = json.type;
          if (json.msg_type !== undefined) summary.msg_type = json.msg_type;
          if (json.Type !== undefined) summary.Type = json.Type;  // PascalCase
          if (json.UpdateType !== undefined) summary.UpdateType = json.UpdateType;
          if (json.task_infos && Array.isArray(json.task_infos)) {
            summary.task_types = json.task_infos.map(t => t.type);
            summary.task_count = json.task_infos.length;
          }
          if (json.code !== undefined) summary.code = json.code;
          if (json.msg) summary.msg = json.msg;
          if (json.msgs && Array.isArray(json.msgs)) {
            summary.msgs_count = json.msgs.length;
            summary.msg_types = json.msgs.map(m => m.type);
          }
          if (json.content && typeof json.content === "string") {
            summary.content_preview = json.content.slice(0, 80);
          }
          if (json.data && typeof json.data === "string") {
            summary.data_preview = json.data.slice(0, 80);
          }
          if (json.text && typeof json.text === "string") {
            summary.text_preview = json.text.slice(0, 80);
          }
          if (json.delta) {
            summary.delta_keys = Object.keys(json.delta);
          }
          if (json.choices) {
            summary.choices_count = json.choices.length;
          }
          rawEventSummary.push(summary);
        }

        // ─── 提取文本内容（覆盖 IMA 实际 SSE 格式）───
        let content = null;

        // 格式 A: blockMessage — IMA 流式回答文本块
        // {"Type":"blockMessage","Data":{"text_message":{"Text":"文本片段"}},"Id":"xxx"}
        if ((json.Type === "blockMessage" || json.type === "blockMessage")
            && json.Data?.text_message?.Text) {
          content = json.Data.text_message.Text;
        }

        // 格式 B: task_infos 数组（系统通知/模型切换等）
        if (!content && json.task_infos && Array.isArray(json.task_infos)) {
          const texts = [];
          for (const task of json.task_infos) {
            // toast_task: 仅作为诊断提示，不作为回答内容
            if (task.toast_task?.content && typeof task.toast_task.content === "string") {
              errorHints.push({ type: "toast", text: task.toast_task.content });
            }
            // text_task / answer_task / chat_task: 内容
            const contentTask = task.text_task || task.answer_task || task.chat_task || task.content_task;
            if (contentTask) {
              if (typeof contentTask.content === "string") texts.push(contentTask.content);
              else if (typeof contentTask.text === "string") texts.push(contentTask.text);
            }
          }
          if (texts.length > 0) content = texts.join("");
        }

        // 格式 C: 直接字符串字段
        if (!content && typeof json.content === "string") content = json.content;
        if (!content && typeof json.Text === "string") content = json.Text;
        if (!content && typeof json.answer === "string") content = json.answer;
        if (!content && typeof json.text === "string") content = json.text;

        // 格式 D: OpenAI 标准流式 (choices[0].delta.content)
        if (!content && json.choices && Array.isArray(json.choices) && json.choices[0]) {
          const delta = json.choices[0].delta || json.choices[0].message || json.choices[0];
          if (typeof delta.content === "string") content = delta.content;
          else if (typeof delta.text === "string") content = delta.text;
        }

        // 格式 E: content 是对象（含 msgs 数组）
        if (!content && json.content && typeof json.content === "object") {
          if (Array.isArray(json.content.msgs)) {
            content = json.content.msgs
              .map((m) => (typeof m.content === "string" ? m.content : m.content?.text || m.text || ""))
              .filter(Boolean)
              .join("");
          }
          if (!content && typeof json.content.text === "string") content = json.content.text;
          if (!content && typeof json.content.Text === "string") content = json.content.Text;
        }

        // 格式 F: json.msgs 顶层数组（type 1 = 文本）
        if (!content && json.msgs && Array.isArray(json.msgs)) {
          content = json.msgs
            .filter(m => m.type === 1)
            .map(m => (typeof m.content === "string" ? m.content : m.content?.text || ""))
            .filter(Boolean)
            .join("");
        }

        if (content) {
          fullText += content;
        }

        // ─── 处理 msgs 数组中的各种 type ───
        if (json.msgs && Array.isArray(json.msgs)) {
          for (const msg of json.msgs) {
            // type 1: 纯文本内容（可能包含错误提示）
            if (msg.type === 1 && msg.content) {
              const text = typeof msg.content === "string" ? msg.content : (msg.content?.text || "");
              if (text) {
                fullText += text;
                // 检测是否为错误提示
                if (text.includes("加入知识库") || text.includes("订阅") || text.includes("权限")) {
                  errorHints.push({ type: "hint", text, source: "msg.type1" });
                }
              }
            }
            // type 3: QA 完整响应格式
            if (msg.type === 3 && msg.content) {
              const qaContent = msg.content;
              if (qaContent.answer && typeof qaContent.answer === "string") {
                try {
                  const answerJson = JSON.parse(qaContent.answer);
                  if (answerJson.Text && typeof answerJson.Text === "string") {
                    fullText += answerJson.Text;
                  } else if (typeof answerJson === "string") {
                    fullText += answerJson;
                  }
                } catch {
                  fullText += qaContent.answer;
                }
              }
              if (qaContent.context_refs && typeof qaContent.context_refs === "string") {
                try {
                  const refs = JSON.parse(qaContent.context_refs);
                  if (refs.medias && Array.isArray(refs.medias)) {
                    references = refs.medias;
                  }
                } catch {}
              }
            }
            // type 2 / 其他: 收集可能的错误提示
            if (msg.type !== 1 && msg.type !== 3 && msg.content) {
              const hint = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
              if (hint.includes("加入知识库") || hint.includes("订阅") || hint.includes("权限") || hint.includes("错误")) {
                errorHints.push({ type: "hint", text: hint, msg_type: msg.type, source: "msg.other" });
              }
            }
          }
        }

        // 检测 content 中的错误提示（直接在顶层 content 字段）
        if (content && typeof content === "string" && (content.includes("加入知识库") || content.includes("订阅") || content.includes("权限"))) {
          errorHints.push({ type: "hint", text: content, source: "top.content" });
        }

        // ─── referenceIndexes 引用提取（独立事件，出现在流末尾）───
        // {"Type":"referenceIndexes","Data":{"reference_indexes":{"indexes":{"1":{...},"2":{...}}},"Id":"reference"}
        if (json.Type === "referenceIndexes" || json.type === "referenceIndexes") {
          referenceIndexesSeen = true;
          const d = json.Data;
          if (d) {
            // 路径 1: Data.reference_indexes.indexes (对象)
            let indexes = d?.reference_indexes?.indexes;
            // 路径 2: Data.reference_indexes (可能是数组)
            if (!indexes && Array.isArray(d?.reference_indexes)) indexes = d.reference_indexes;
            // 路径 3: Data.indexes
            if (!indexes) indexes = d?.indexes;
            // 路径 4: Data 本身就是 indexes 对象
            if (!indexes && typeof d === "object" && !Array.isArray(d)) {
              const keys = Object.keys(d).filter(k => k !== "reference_indexes");
              if (keys.length > 0 && keys.every(k => /^\d+$/.test(k) || k === "Id" || k === "Type")) {
                const numKeys = keys.filter(k => /^\d+$/.test(k));
                if (numKeys.length > 0) indexes = numKeys.reduce((acc, k) => { acc[k] = d[k]; return acc; }, {});
              }
            }
            if (typeof indexes === "string") { try { indexes = JSON.parse(indexes); } catch {} }
            if (indexes && typeof indexes === "object") {
              const refList = Array.isArray(indexes) ? indexes : Object.values(indexes);
              if (refList.length > 0) references = refList;
            }
          }
        }

        // ─── blockMessage 引用/文献提取（兜底）───
        if ((json.Type === "blockMessage" || json.type === "blockMessage") && json.Data) {
          if (json.Data.references && Array.isArray(json.Data.references)) {
            references = json.Data.references;
          }
          if (json.Data.citation_message?.references) {
            references = json.Data.citation_message.references;
          }
        }

        // ─── fileList / fileContent 事件 ───
        // 这些事件可能包含文件列表/内容/下载链接，保留供后续分析
        if (json.Type === "fileList" || json.Type === "fileContent") {
          // 轻量记录，供后续开发下载链接功能时参考
          console.error(`[Cookie] ${json.Type} event keys: ${JSON.stringify(Object.keys(json.Data || {}))}`);
        }

        // 通用引用提取（兜底）
        if (json.type === "knowledgeBase" || json.type === "searchResult" || json.Type === "references" || json.Type === "referenceIndexes") {
          if (json.references) references = json.references;
          if (json.knowledge_refs) references = json.knowledge_refs;
          if (json.Data?.references) references = json.Data.references;
          if (json.Data?.reference_indexes?.indexes) {
            references = Object.values(json.Data.reference_indexes.indexes);
          }
        }
      } catch {
        // 跳过无法解析的 SSE 行
      }
    }
  }

  // 处理缓冲区中剩余的完整行
  if (buffer.trim()) {
    const remaining = buffer.trim().split("\n");
    for (const line of remaining) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let data = trimmed;
      if (data.startsWith("data: ")) data = data.slice(6);
      else if (data.startsWith("data:")) data = data.slice(5);
      else continue;
      if (data === "[DONE]") continue;
      try {
        const json = JSON.parse(data);
        if (json.content && typeof json.content === "string") {
          fullText += json.content;
        }
      } catch {}
    }
  }

  // 为每个引用添加 IMA 文件查看链接
  const enrichedReferences = references.map(ref => {
    if (ref.media_id) {
      return { ...ref, ima_view_url: buildFileViewUrl(knowledgeBaseId, ref.media_id) };
    }
    return ref;
  });

  return {
    answer: fullText.trim(),
    references: enrichedReferences,
    rawEventCount: rawEvents.length,
    errorHints, rawEventSummary,
    rawEventSamples: rawEvents.slice(0, 10),
    rawEventTails: rawEvents.slice(-20),  // 流末尾 20 个事件（引用通常在最后）
    allEventTypes: [...allEventTypes],
    refCandidateEvents,
    blockMessageDataKeys: [...blockMessageDataKeys].map(s => JSON.parse(s)),  // Data 内部 key 组合
    referenceIndexesSeen,  // ★ 是否检测到引用事件
  };
}

/**
 * 向知识库发起 RAG 问答（Cookie 认证，完整语义检索+知识图谱+LLM生成）
 */
async function askKnowledgeBase(question, knowledgeBaseId) {
  const cookieShape = checkRagCookieShape(process.env.IMA_COOKIE || "");
  if (!cookieShape.ok) {
    throw new Error(
      `IMA_COOKIE 不完整，缺少：${cookieShape.missing.join("、")}。` +
        "请在插件侧栏点「解除全部配置」后重新打开登录页，登录后点「从内置浏览器完成授权」并保存连接；不要只复制本地存储里的账号字段。"
    );
  }

  // Step 0: 主动刷新过期 Token（避免首次调用就失败）
  if (hasCookieConfig() && isTokenExpired()) {
    console.error("[Cookie] Token 已过期，先刷新…");
    const refreshed = await refreshToken();
    if (refreshed) {
      console.error("[Cookie] 刷新成功，继续问答");
    } else {
      console.error("[Cookie] 刷新失败，尝试使用原始 Cookie 继续");
    }
  }

  // Step 1: 初始化会话
  const sessionId = await initSession(knowledgeBaseId);

  // Step 2: 构建问答请求（参考 highkay/tencent-ima-copilot-mcp 的精确格式）
  const cookie = process.env.IMA_COOKIE || "";
  const guid = parseGuidFromCookie(cookie);
  const uskey = generateTempUskey();
  const clientId = generateClientId();

  const requestBody = {
    session_id: sessionId,
    robot_type: 5,
    question: question,
    question_type: 2,
    client_id: clientId,
    command_info: {
      type: 14,
      knowledge_qa_info: {
        tags: [],
        knowledge_ids: [], // 知识库关联由 init_session 完成，此处留空
        media_id_infos: [],
      },
    },
    model_info: {
      model_type: 4,  // 与 Python 参考项目默认值一致
      enable_enhancement: false,
    },
    history_info: {},
    device_info: {
      uskey: uskey,
      uskey_bus_infos_input: `${guid}_${Math.floor(Date.now() / 1000)}`,
    },
    client_tools: [],
  };

  // Step 3: 发起 QA 请求
  const headers = getCookieHeaders();
  // 请求体包含用户问题，凭据可能出现在多个请求头中；均不得写入日志。
  console.error(`[Cookie] ===== askKnowledgeBase 请求 =====`);
  console.error(`[Cookie] QA URL: ${BASE_URL}/cgi-bin/assistant/qa`);

  const res = await fetch(`${BASE_URL}/cgi-bin/assistant/qa`, {
    method: "POST",
    headers,
    body: JSON.stringify(requestBody),
  });

  const qaStatus = res.status;
  const qaStatusText = res.statusText || "";
  const qaContentType = res.headers.get("content-type") || "";
  console.error(`[Cookie] QA 响应状态: ${qaStatus} ${qaStatusText}`);
  console.error(`[Cookie] QA 响应头 content-type: ${qaContentType || "未提供"}`);

  if (res.ok === false) {
    let serverError = "";
    try {
      const body = JSON.parse(await res.text());
      if (body && body.code !== undefined) {
        serverError = `，code=${body.code}${body.msg ? `：${String(body.msg).slice(0, 200)}` : ""}`;
      }
    } catch {}
    throw new Error(
      `IMA 问答请求失败（HTTP ${qaStatus}${qaStatusText ? ` ${qaStatusText}` : ""}${serverError}）。` +
        "请稍后重试；若反复失败，请在插件侧栏重新完成授权并保存连接。"
    );
  }

  // 有些失败会以 HTTP 200 + JSON 返回（例如登录态失效 code=41）。不要把它当空 SSE 流静默返回。
  if (qaContentType && !/text\/event-stream/i.test(qaContentType)) {
    let body = null;
    try { body = JSON.parse(await res.text()); } catch {}
    const serverCode = body && body.code !== undefined ? body.code : undefined;
    const serverMsg = body && (body.msg || body.message) ? String(body.msg || body.message).slice(0, 200) : "";
    if (serverCode !== undefined) {
      const loginExpired = isLoginExpiredError({ code: serverCode, msg: serverMsg });
      throw new Error(
        `IMA 问答失败 [${serverCode}]：${serverMsg || "服务端未返回事件流"}。` +
          (loginExpired
            ? "登录态可能已过期或不完整，请在插件侧栏重新完成授权并保存连接。"
            : "请稍后重试；若反复失败，请在插件侧栏重新完成授权并保存连接。")
      );
    }
    throw new Error(
      `IMA 问答未返回事件流（HTTP ${qaStatus}，Content-Type: ${qaContentType}）。` +
        "请稍后重试；若反复失败，请在插件侧栏重新完成授权并保存连接。"
    );
  }

  // Step 4: 解析 SSE 流
  const { answer, references, rawEventCount, errorHints, rawEventSummary, rawEventSamples, rawEventTails, allEventTypes, refCandidateEvents, blockMessageDataKeys, referenceIndexesSeen } = await parseSSEStream(res, knowledgeBaseId);

  console.error(
    `[Cookie] 回答长度=${answer.length}, 引用数=${references.length}, SSE事件数=${rawEventCount}, 错误提示数=${errorHints.length}`
  );
  console.error(`[Cookie] ===== askKnowledgeBase 诊断结束 =====`);

  // Step 5: 为引用补充下载链接和文件内容预览
  const enrichedReferences = await enrichReferences(references);
  if (enrichedReferences.length > 0) {
    const urls = enrichedReferences.filter(r => r.download_url).length;
    const previews = enrichedReferences.filter(r => r.file_content_preview).length;
    console.error(`[Cookie] 引用增强：${enrichedReferences.length} 条引用，${urls} 条已获取下载链接，${previews} 条已提取内容预览`);
  }

  // 如果 answer 为空但有错误提示，把错误提示作为 answer 返回
  const finalAnswer = answer.length === 0 && errorHints.length > 0
    ? errorHints.map(h => h.text).join("\n")
    : answer;

  if (!finalAnswer || !finalAnswer.trim()) {
    const hints = errorHints.map(h => String(h.text || "").trim()).filter(Boolean).join(" | ").slice(0, 500);
    console.error(`[Cookie] 问答没有可用回答：HTTP ${qaStatus}，content-type=${qaContentType || "未提供"}，SSE事件=${rawEventCount}`);
    throw new Error(
      `IMA 问答没有返回可用回答（HTTP ${qaStatus}，Content-Type: ${qaContentType || "未提供"}，SSE 事件数=${rawEventCount}）` +
        (hints ? `；服务端提示：${hints}` : "") +
        "。这通常表示登录态失效或不完整；请在插件侧栏点「解除全部配置」后重新登录、完成授权并保存连接。"
    );
  }

  const result = {
    question,
    knowledge_base_id: knowledgeBaseId,
    answer: finalAnswer,
    references: enrichedReferences.slice(0, 10),
    references_count: enrichedReferences.length,
    sse_event_count: rawEventCount,
    _server_version: SERVER_VERSION,
  };
  return result;
}

// ──────────────────────────────────────────────────────────────
// IMA OpenAPI 调用
// ──────────────────────────────────────────────────────────────
async function imaPost(apiPath, body, prefix = API_PREFIX) {
  const { clientId, apiKey } = loadCredentials();
  const url = `${BASE_URL}/${prefix}/${apiPath}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "ima-openapi-clientid": clientId,
      "ima-openapi-apikey": apiKey,
      "ima-openapi-ctx": `mcp_server=${SERVER_VERSION}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`IMA API 返回非 JSON 响应（${res.status}）：${text.slice(0, 200)}`);
  }
  // 统一响应结构 { code, msg, data }
  if (parsed.code !== 0) {
    throw new Error(`IMA API 错误 [${parsed.code}]：${parsed.msg || "未知错误"}`);
  }
  return parsed.data ?? parsed;
}

// ──────────────────────────────────────────────────────────────
// 引用内容增强：下载文件 + 内容预览
// ──────────────────────────────────────────────────────────────

/**
 * 为 ask_knowledge_base 的 references 补充下载链接和文件内容预览。
 * 对每个有 media_id 的引用：调 get_media_info → 获取 COS 下载链接 → 下载并解析。
 */
async function enrichReferences(references) {
  if (!references || references.length === 0) return references;

  const enriched = [];
  for (let i = 0; i < references.length; i++) {
    const ref = { ...references[i] };
    const mediaId = ref.media_id;

    if (!mediaId) {
      enriched.push(ref);
      continue;
    }

    try {
      // 1. 获取下载链接（OpenAPI get_media_info）
      const mediaInfo = await imaPost("get_media_info", { media_id: mediaId });
      if (mediaInfo?.url_info?.url) {
        ref.download_url = mediaInfo.url_info.url;
        ref.download_headers = mediaInfo.url_info.headers;
        ref.media_type = mediaInfo.media_type;

        // 2. 仅前 3 个引用做内容下载预览（避免超时/过大）
        if (i < 3) {
          try {
            const content = await downloadAndParse(
              mediaInfo.url_info.url,
              mediaInfo.url_info.headers || {},
              mediaInfo.media_type
            );
            if (content) {
              ref.file_content_preview = content.text;
              if (content.truncated) {
                ref.content_preview_note = content.warning;
              }
            }
          } catch (e) {
            ref.content_preview_error = `文件下载/解析失败：${e.message || e}`;
          }
        }
      }
    } catch (e) {
      ref.media_info_error = `获取文件信息失败：${e.message || e}`;
    }

    enriched.push(ref);
  }

  return enriched;
}

/**
 * 下载文件并解析为可读文本（Excel → Markdown 表格，其他 → 截取前段纯文本）
 */
async function downloadAndParse(url, headers, mediaType) {
  const MAX_SIZE = 5 * 1024 * 1024;   // 5MB
  const MAX_EXCEL_ROWS = 50;
  const MAX_TEXT_CHARS = 2000;

  const res = await fetch(url, { headers: headers || {} });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const contentLength = parseInt(res.headers.get("content-length") || "0", 10);
  if (contentLength > MAX_SIZE) {
    throw new Error(`文件过大 (${(contentLength / 1024 / 1024).toFixed(1)}MB)，超过 5MB 预览上限`);
  }

  const arrayBuf = await res.arrayBuffer();
  const buf = Buffer.from(arrayBuf);

  // ─── Excel 解析 ───
  if (mediaType === 5) {
    let XLSX;
    try {
      XLSX = await import("xlsx");
    } catch {
      return {
        text: "(Excel 预览需要可选的 xlsx 依赖；内置桥接未附带，已跳过表格内容)",
        truncated: false,
      };
    }
    const workbook = XLSX.read(buf, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return { text: "(空表格)", truncated: false };

    const sheet = workbook.Sheets[sheetName];
    const data = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
    if (!data || data.length === 0) return { text: "(空表格)", truncated: false };

    const rows = data.slice(0, MAX_EXCEL_ROWS);
    let table = "";
    for (let r = 0; r < rows.length; r++) {
      const cells = rows[r].map(c => String(c ?? "").replace(/\|/g, "\\|").replace(/\n/g, " "));
      table += "| " + cells.join(" | ") + " |\n";
      // 表头分隔线
      if (r === 0) {
        table += "| " + cells.map(() => "---").join(" | ") + " |\n";
      }
    }

    return {
      text: table,
      truncated: data.length > MAX_EXCEL_ROWS,
      warning: data.length > MAX_EXCEL_ROWS
        ? `表格共 ${data.length} 行，仅显示前 ${MAX_EXCEL_ROWS} 行`
        : null,
    };
  }

  // ─── 文本类文件 ───
  const text = buf.toString("utf-8").slice(0, MAX_TEXT_CHARS);
  return {
    text,
    truncated: buf.byteLength > MAX_TEXT_CHARS,
    warning: buf.byteLength > MAX_TEXT_CHARS
      ? `文件共约 ${buf.byteLength} 字符，仅显示前 ${MAX_TEXT_CHARS} 字符`
      : null,
  };
}

// ──────────────────────────────────────────────────────────────
// COS 文件上传（自定义签名，非标准 COS SDK）
// IMA 的 COS 端点要求：
//   1. HttpString 末尾必须带换行符 \n
//   2. 签名中方法名用小写 put，实际 HTTP 用大写 PUT
//   3. 使用 q-sign-algorithm=sha1 授权格式
//   4. STS token 通过 x-cos-security-token 头传递
// ──────────────────────────────────────────────────────────────
function percentEncode(s) {
  // 与 Python urllib.parse.quote(s, safe='-._~') 一致
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

async function uploadToCos(cosCredential, filePath, contentType) {
  const crypto = await import("crypto");
  const https = await import("https");
  const fsUpload = await import("fs");

  const secretId = cosCredential.secret_id;
  const secretKey = cosCredential.secret_key;
  const token = cosCredential.token;
  const bucket = cosCredential.bucket || cosCredential.bucket_name;
  const region = cosCredential.region;
  const cosKey = cosCredential.cos_key;

  // 构造 host：{bucket}.cos.{region}.myqcloud.com
  const host = `${bucket}.cos.${region}.myqcloud.com`;
  const ctEncoded = percentEncode(contentType);

  // KeyTime 窗口：当前时间前60秒 ~ 1小时后
  const start = Math.floor(Date.now() / 1000) - 60;
  const end = start + 3600;
  const keyTime = `${start};${end}`;

  // 签名密钥
  const signKey = crypto.createHmac("sha1", secretKey).update(keyTime).digest("hex");

  // HttpString（末尾必须有换行符 \n）
  const httpMethod = "put"; // 签名中用小写
  const httpUri = "/" + cosKey;
  const queryString = "";
  const headerList = "content-type;host";
  const headerString = `content-type=${ctEncoded}&host=${percentEncode(host)}`;
  const httpString = `${httpMethod}\n${httpUri}\n${queryString}\n${headerString}\n`;

  // 待签名字符串
  const httpSha1 = crypto.createHash("sha1").update(httpString).digest("hex");
  const stringToSign = `sha1\n${keyTime}\n${httpSha1}\n`;
  const signature = crypto.createHmac("sha1", signKey).update(stringToSign).digest("hex");

  // 构造 Authorization 头
  const authorization =
    `q-sign-algorithm=sha1&q-ak=${secretId}&q-sign-time=${keyTime}` +
    `&q-key-time=${keyTime}&q-header-list=${headerList}&q-url-param-list=&q-signature=${signature}`;

  // 读取文件内容
  const fileBuffer = fsUpload.readFileSync(filePath);
  if (fileBuffer.length === 0) {
    throw new Error("COS 上传失败：文件为空");
  }

  // HTTPS PUT 请求
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: "PUT",
        hostname: host,
        path: httpUri,
        headers: {
          Host: host,
          "Content-Type": contentType,
          "Content-Length": fileBuffer.length,
          Authorization: authorization,
          "x-cos-security-token": token,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          if (res.statusCode === 200) {
            resolve({ statusCode: 200 });
          } else {
            reject(new Error(`COS 上传失败（HTTP ${res.statusCode}）：${body}`));
          }
        });
      }
    );
    req.on("error", (err) => {
      reject(new Error(`COS 上传失败：${err.message || err}`));
    });
    req.write(fileBuffer);
    req.end();
  });
}

// ──────────────────────────────────────────────────────────────
// 工具定义
// ──────────────────────────────────────────────────────────────
const TOOLS = [
  // ═══════════════ 读取类工具 ═══════════════
  {
    name: "get_media_info",
    description:
      "获取知识库条目的原文内容或下载链接。传入 media_id（来自 ask_knowledge_base 返回的 references 字段）。" +
      "对微信文章/网页/文件类，返回可访问 URL；对笔记类（media_id 以 note_ 开头），" +
      "会自动拉取并返回笔记正文（note_content 字段，纯文本）。",
    inputSchema: {
      type: "object",
      properties: {
        media_id: {
          type: "string",
          description: "媒体条目 ID。",
        },
      },
      required: ["media_id"],
    },
  },
  {
    name: "get_note_content",
    description:
      "读取笔记正文（纯文本）。传入 note_id（笔记的数字 ID，即 get_media_info 返回的 notebook_id，" +
      "或笔记搜索接口返回的 doc_id）。这是读取 IMA 笔记原文的专用接口。",
    inputSchema: {
      type: "object",
      properties: {
        note_id: {
          type: "string",
          description: "笔记数字 ID。",
        },
        target_content_format: {
          type: "integer",
          description: "内容格式：0=纯文本（推荐），默认 0。",
        },
      },
      required: ["note_id"],
    },
  },
  {
    name: "get_addable_knowledge_base_list",
    description:
      "获取当前用户有权限添加内容的知识库列表。仅在未指定目标知识库时使用。",
    inputSchema: {
      type: "object",
      properties: {
        cursor: {
          type: "string",
          description: "分页游标，首次传空字符串。",
        },
        limit: {
          type: "integer",
          description: "返回数量上限，1-50，默认 20。",
          minimum: 1,
          maximum: 50,
        },
      },
      required: [],
    },
  },

  // ═══════════════ 写入类工具 ═══════════════
  {
    name: "import_urls",
    description:
      "将网页或微信文章 URL 添加到知识库（1-10 个 URL）。添加到根目录时省略 folder_id。",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_base_id: {
          type: "string",
          description: "目标知识库 ID（可省略，自动解析）。",
        },
        urls: {
          type: "array",
          items: { type: "string" },
          description: "URL 列表，1-10 个。",
          minItems: 1,
          maxItems: 10,
        },
        folder_id: {
          type: "string",
          description: "目标文件夹 ID（folder_ 前缀）。省略则添加到根目录。",
        },
      },
      required: ["urls"],
    },
  },
  {
    name: "create_note",
    description:
      "创建一篇 IMA 笔记。content 支持 Markdown 格式（content_format=1）。" +
      "创建后可通过 add_note_to_knowledge_base 将笔记添加到知识库。" +
      "folder_name 用于指定笔记在 IMA 笔记中的存放文件夹（不是知识库文件夹）。",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "笔记正文，支持 Markdown 格式（如 '# 标题\\n\\n正文内容'）。",
        },
        folder_name: {
          type: "string",
          description: "笔记文件夹名称（IMA 笔记侧的文件夹，非知识库文件夹）。省略则放在默认位置。",
        },
      },
      required: ["content"],
    },
  },
  {
    name: "add_note_to_knowledge_base",
    description:
      "将已有的 IMA 笔记添加到知识库。需要先通过 create_note 创建笔记获取 note_id，" +
      "或将 get_media_info 返回的 notebook_id 作为 note_id 传入。",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_base_id: {
          type: "string",
          description: "目标知识库 ID（可省略，自动解析）。",
        },
        note_id: {
          type: "string",
          description: "笔记 ID（create_note 返回的 doc_id，或 notebook_id）。",
        },
        title: {
          type: "string",
          description: "在知识库中显示的标题。",
        },
        folder_id: {
          type: "string",
          description: "目标文件夹 ID（folder_ 前缀）。省略则添加到根目录。",
        },
      },
      required: ["note_id", "title"],
    },
  },
  {
    name: "check_repeated_names",
    description:
      "上传文件前检查知识库中是否已存在同名文件。返回每个文件的重复状态。" +
      "仅适用于文件类型（PDF/Word/PPT/Excel/图片等），不适用于网页和笔记。",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_base_id: {
          type: "string",
          description: "目标知识库 ID（可省略，自动解析）。",
        },
        files: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "文件名（含扩展名）" },
              media_type: { type: "integer", description: "媒体类型，如 1=PDF, 3=Word, 4=PPT, 5=Excel, 7=Markdown, 9=图片, 13=TXT" },
            },
            required: ["name", "media_type"],
          },
          description: "待检查的文件列表，1-2000 个。",
          minItems: 1,
          maxItems: 2000,
        },
        folder_id: {
          type: "string",
          description: "文件夹 ID（folder_ 前缀）。省略则检查根目录。",
        },
      },
      required: ["files"],
    },
  },
  {
    name: "upload_file",
    description:
      "上传本地文件到知识库。支持 PDF、Word(.doc/.docx)、PPT(.ppt/.pptx)、Excel(.xls/.xlsx/.csv)、" +
      "Markdown(.md)、图片(PNG/JPG/WebP)、TXT、XMind、音频(MP3/M4A/WAV/AAC)。" +
      "会自动检查文件名重复、创建媒体、上传到 COS、注册到知识库。",
    inputSchema: {
      type: "object",
      properties: {
        knowledge_base_id: {
          type: "string",
          description: "目标知识库 ID（可省略，自动解析）。",
        },
        file_path: {
          type: "string",
          description: "本地文件的绝对路径（如 C:\\\\Users\\\\xxx\\\\report.pdf）。",
        },
        folder_id: {
          type: "string",
          description: "目标文件夹 ID（folder_ 前缀）。省略则添加到根目录。",
        },
      },
      required: ["file_path"],
    },
  },

  // ═══════════════ Cookie 认证工具（完整 RAG 能力）═══════════════
  {
    name: "ask_knowledge_base",
    description:
      "向知识库提问，使用 IMA 完整的 RAG 搜索引擎（语义检索 + 知识图谱 + LLM 生成回答）。" +
      "这是与 IMA 网页端完全一致的问答能力，能深入检索文档全文内容。" +
      "需要配置 IMA_COOKIE 环境变量（从浏览器开发者工具获取）。" +
      "⚠️ knowledge_base_id 请使用 list_knowledge_bases_full 返回的 cookie_knowledge_base_id 字段。" +
      "典型用法：'上周会议的主要结论是什么？'、'总结知识库里关于 X 的所有内容'、'这些文档中的关键数据是什么？'",
    inputSchema: {
      type: "object",
      properties: {
        question: {
          type: "string",
          description: "要向知识库提问的问题。支持自然语言，越长越具体越好。",
        },
        knowledge_base_id: {
          type: "string",
          description: "知识库 ID，请使用 list_knowledge_bases_full 返回的 cookie_knowledge_base_id 字段值。",
        },
      },
      required: ["question", "knowledge_base_id"],
    },
  },
  {
    name: "list_knowledge_bases_full",
    description:
      "获取完整的知识库列表（含订阅的共享知识库），同时返回两套 ID：" +
      "digit_id（纯数字）供 ask_knowledge_base 使用，" +
      "openapi_knowledge_base_id（base64url 格式）供所有其他知识库工具使用。" +
      "这是获取知识库 ID 的唯一入口，需要配置 IMA_COOKIE。",
    inputSchema: {
      type: "object",
      properties: {
        need_folder_number: {
          type: "boolean",
          description: "是否需要返回文件夹数量统计，默认 true。",
        },
      },
      required: [],
    },
  },
];

// ──────────────────────────────────────────────────────────────
// 知识库 ID 自动解析
// 如果 AI 传入的 knowledge_base_id 缺失或为纯数字（Cookie 格式），
// 自动调用 OpenAPI search_knowledge_base 获取 base64url 格式 ID
// ──────────────────────────────────────────────────────────────
async function resolveKbId(kbId, toolName) {
  // 合法 IMA base64url ID：40+ 字符，仅含 A-Za-z0-9_-，以 = 结尾（如 YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3ODkwYWJjZGVmZ2hpams9=）
  const B64URL_RE = /^[A-Za-z0-9_\-]{40,}=$/;
  if (kbId && B64URL_RE.test(kbId)) {
    return kbId;
  }

  if (kbId) {
    console.error(`[${toolName}] knowledge_base_id "${kbId}" 不是有效的 base64url 格式，自动解析...`);
  } else {
    console.error(`[${toolName}] knowledge_base_id 缺失，自动调用 search_knowledge_base 解析...`);
  }

  const resp = await imaPost("search_knowledge_base", {
    query: "",
    cursor: "",
    limit: 20,
  });

  const kbList = resp?.knowledge_base_list || resp?.data?.knowledge_base_list || [];
  console.error(`[${toolName}] search_knowledge_base 返回 ${kbList.length} 个知识库`);

  if (kbList.length === 0) {
    throw new Error("当前账号下没有可用的知识库。请先在 IMA 中创建知识库。");
  }

  if (kbList.length === 1) {
    const autoId = kbList[0].knowledge_base_id || kbList[0].id || "";
    console.error(`[${toolName}] 仅 1 个知识库，自动使用: ${kbList[0].name || kbList[0].title || "未命名"} (${autoId.slice(0, 20)}...)`);
    return autoId;
  }

  // 多个知识库 → 返回列表让 AI 选择
  const list = kbList.map((kb, i) => {
    const id = kb.knowledge_base_id || kb.id || "";
    const name = kb.name || kb.title || kb.description || "未命名";
    return `  ${i + 1}. ${name} → knowledge_base_id: "${id}"`;
  }).join("\n");

  throw new Error(
    `检测到 ${kbList.length} 个知识库，请指定目标知识库的 knowledge_base_id（base64url 格式）后重试：\n${list}\n\n` +
    `提示：将上述 knowledge_base_id 传入 ${toolName} 的 knowledge_base_id 参数即可。`
  );
}

// ──────────────────────────────────────────────────────────────
// 工具调度
// ──────────────────────────────────────────────────────────────
async function dispatchTool(name, args) {
  args = args || {};
  switch (name) {
    // ─── 读取类 ───
    case "get_media_info": {
      const info = await imaPost("get_media_info", { media_id: args.media_id });
      // 笔记类：自动拉取正文（OpenAPI 的 get_media_info 只回内部 chrome://note 链接）
      const noteId = info?.notebook_ext_info?.notebook_id;
      if (noteId) {
        try {
          const doc = await imaPost(
            "get_doc_content",
            { note_id: String(noteId), target_content_format: 0 },
            NOTE_PREFIX
          );
          info.note_content = doc?.content ?? "";
        } catch (e) {
          info.note_content_error = `笔记正文读取失败：${e.message || e}`;
        }
      }
      return info;
    }

    case "get_note_content":
      return imaPost(
        "get_doc_content",
        {
          note_id: String(args.note_id),
          target_content_format: args.target_content_format ?? 0,
        },
        NOTE_PREFIX
      );

    case "get_addable_knowledge_base_list":
      return imaPost("get_addable_knowledge_base_list", {
        cursor: args.cursor ?? "",
        limit: args.limit ?? 20,
      });

    // ─── 写入类 ───
    case "import_urls": {
      const iuKbId = await resolveKbId(args.knowledge_base_id, "import_urls");
      const body = {
        knowledge_base_id: iuKbId,
        urls: args.urls,
      };
      if (args.folder_id) body.folder_id = args.folder_id;
      return imaPost("import_urls", body);
    }

    case "create_note": {
      const body = {
        content_format: 1, // Markdown
        content: args.content,
      };
      if (args.folder_name) body.folder_name = args.folder_name;
      return imaPost("import_doc", body, NOTE_PREFIX);
    }

    case "add_note_to_knowledge_base": {
      const anKbId = await resolveKbId(args.knowledge_base_id, "add_note_to_knowledge_base");
      const body = {
        media_type: 11,
        note_info: { content_id: String(args.note_id) },
        title: args.title,
        knowledge_base_id: anKbId,
      };
      if (args.folder_id) body.folder_id = args.folder_id;
      return imaPost("add_knowledge", body);
    }

    case "check_repeated_names": {
      const crKbId = await resolveKbId(args.knowledge_base_id, "check_repeated_names");
      const body = {
        params: args.files,
        knowledge_base_id: crKbId,
      };
      if (args.folder_id) body.folder_id = args.folder_id;
      return imaPost("check_repeated_names", body);
    }

    case "upload_file": {
      const ufKbId = await resolveKbId(args.knowledge_base_id, "upload_file");
      const filePath = args.file_path;
      if (!fs.existsSync(filePath)) {
        throw new Error(`文件不存在：${filePath}`);
      }

      // Step 1: 获取文件信息
      const fileInfo = getFileInfo(filePath);
      console.error(`[upload_file] 文件信息：${JSON.stringify(fileInfo)}`);

      // Step 2: 检查重名
      const checkResp = await imaPost("check_repeated_names", {
        params: [{ name: fileInfo.file_name, media_type: fileInfo.media_type }],
        knowledge_base_id: ufKbId,
        ...(args.folder_id ? { folder_id: args.folder_id } : {}),
      });

      const isRepeated = checkResp?.results?.[0]?.is_repeated;
      if (isRepeated) {
        // 自动追加时间戳
        const ext = fileInfo.file_ext;
        const baseName = path.basename(fileInfo.file_name, "." + ext);
        const ts = new Date()
          .toISOString()
          .replace(/[-:T]/g, "")
          .slice(0, 14);
        fileInfo.file_name = `${baseName}_${ts}.${ext}`;
        console.error(`[upload_file] 文件名重复，重命名为：${fileInfo.file_name}`);
      }

      // Step 3: 创建媒体，获取 COS 上传凭证
      const createResp = await imaPost("create_media", {
        file_name: fileInfo.file_name,
        file_size: fileInfo.file_size,
        content_type: fileInfo.content_type,
        knowledge_base_id: ufKbId,
        file_ext: fileInfo.file_ext,
      });

      const mediaId = createResp.media_id;
      const cosCredential = createResp.cos_credential;

      if (!cosCredential) {
        throw new Error("create_media 未返回 COS 上传凭证");
      }

      // Step 4: 上传到 COS
      console.error(`[upload_file] 开始上传到 COS...`);
      await uploadToCos(cosCredential, filePath, fileInfo.content_type);
      console.error(`[upload_file] COS 上传完成`);

      // Step 5: 添加到知识库
      const addResp = await imaPost("add_knowledge", {
        media_type: fileInfo.media_type,
        media_id: mediaId,
        title: fileInfo.file_name,
        knowledge_base_id: ufKbId,
        file_info: {
          cos_key: cosCredential.cos_key,
          file_size: fileInfo.file_size,
          file_name: fileInfo.file_name,
        },
        ...(args.folder_id ? { folder_id: args.folder_id } : {}),
      });

      return {
        success: true,
        media_id: addResp.media_id || mediaId,
        file_name: fileInfo.file_name,
        knowledge_base_id: args.knowledge_base_id,
        message: `文件「${fileInfo.file_name}」已成功上传到知识库`,
      };
    }

    // ─── Cookie 认证工具（完整 RAG）───
    case "ask_knowledge_base": {
      // 直接使用传入的 knowledge_base_id，不做 base64 解码
      // 调用方应使用 list_knowledge_bases_full 返回的数字格式 ID
      return askKnowledgeBase(args.question, args.knowledge_base_id);
    }

    case "list_knowledge_bases_full": {
      // 优先用 list_knowledge_bases（专用列表接口），
      // 失败则回退到 get_home_page_data（需 knowledge_base_id 参数）
      let resp;
      let usedEndpoint = "";
      try {
        resp = await imaCookiePost("knowledge_tab_reader/list_knowledge_bases", {});
        usedEndpoint = "list_knowledge_bases";
      } catch (e) {
        console.error(`[Cookie] list_knowledge_bases 失败：${e.message}，回退到 get_home_page_data`);
      }
      if (!resp || (!resp.knowledge_base_list && !resp.knowledge_list_rsp)) {
        resp = await imaCookiePost("knowledge_tab_reader/get_home_page_data", {
          knowledge_base_id: "",
          need_folder_number: args.need_folder_number ?? true,
        });
        usedEndpoint = usedEndpoint || "get_home_page_data";
      }
      // 尝试多种响应结构提取知识库列表
      let kbList = [];
      const candidates = [
        { src: resp?.knowledge_base_list, label: "knowledge_base_list" },
        { src: resp?.data?.knowledge_base_list, label: "data.knowledge_base_list" },
        { src: resp?.knowledge_list_rsp, label: "knowledge_list_rsp" },
        { src: resp?.data?.knowledge_list_rsp, label: "data.knowledge_list_rsp" },
        { src: resp?.knowledge_list, label: "knowledge_list" },
        { src: resp?.data?.knowledge_list, label: "data.knowledge_list" },
        { src: resp?.results, label: "results" },
        { src: resp?.data?.results, label: "data.results" },
      ];
      for (const c of candidates) {
        if (Array.isArray(c.src) && c.src.length > 0) {
          kbList = c.src;
          console.error(`[Cookie] 从 ${c.label} 提取到 ${c.src.length} 个知识库`);
          break;
        }
        // 如果候选是对象，尝试从中提取列表字段
        if (c.src && typeof c.src === "object" && !Array.isArray(c.src)) {
          for (const listKey of ["knowledge_list", "list", "items", "knowledge_base_list", "results"]) {
            if (Array.isArray(c.src[listKey]) && c.src[listKey].length > 0) {
              kbList = c.src[listKey];
              console.error(`[Cookie] 从 ${c.label}.${listKey} 提取到 ${c.src[listKey].length} 个知识库`);
              break;
            }
          }
          if (kbList.length > 0) break;
        }
      }

      // 如果 kbList 元素是分类包装（如 {type, knowledge_base_list_name, knowledge_base_list: [...]}），展开
      if (kbList.length > 0 && Array.isArray(kbList[0]?.knowledge_base_list)) {
        const flatList = [];
        for (const category of kbList) {
          if (Array.isArray(category.knowledge_base_list)) {
            flatList.push(...category.knowledge_base_list);
          }
        }
        kbList = flatList;
      }

      const count = kbList.length;

      // 保留原始字段展开，确保 ask_knowledge_base 能拿到正确 ID
      const normalized = kbList.map((kb) => ({
        ...kb,
        cookie_knowledge_base_id: kb?.knowledge_base_id || kb?.id || kb?.kb_id || "",
      }));

      // ── 内部调用 OpenAPI 获取 base64url ID ──
      let openapiKbs = [];
      try {
        const opResp = await imaPost("search_knowledge_base", { query: "", cursor: "", limit: 20 });
        openapiKbs = opResp?.info_list || [];
        if (!Array.isArray(openapiKbs)) openapiKbs = [];
      } catch (e) {
        // OpenAPI 调用失败不影响 Cookie 数据，openapi_knowledge_base_id 留空
      }

      // ── 按名称匹配，合并 base64url ID ──
      for (const kb of normalized) {
        const basicInfo = kb.basic_info || {};
        const cookieName = (
          kb.name || kb.title || kb.knowledge_base_name ||
          basicInfo.name || basicInfo.title || basicInfo.knowledge_base_name ||
          ""
        ).toLowerCase().trim();
        let match = null;
        if (cookieName && openapiKbs.length > 0) {
          match = openapiKbs.find(opKb => {
            const opName = (opKb.name || opKb.kb_name || opKb.title || opKb.knowledge_base_name || "").toLowerCase().trim();
            return opName === cookieName;
          });
          if (!match) {
            match = openapiKbs.find(opKb => {
              const opName = (opKb.name || opKb.kb_name || opKb.title || opKb.knowledge_base_name || "").toLowerCase().trim();
              const cn = cookieName.replace(/[\s\-_]+/g, "");
              const on = opName.replace(/[\s\-_]+/g, "");
              return cn === on || cn.includes(on) || on.includes(cn);
            });
          }
        }
        kb.openapi_knowledge_base_id = match?.kb_id || match?.knowledge_base_id || "";
      }

      // ── 生成 ID 摘要 ──
      const idSummary = normalized.map((kb, i) => {
        const basicInfo = kb.basic_info || {};
        const name = kb.name || kb.title || basicInfo.name || basicInfo.title || "未命名";
        const ckId = kb.cookie_knowledge_base_id || "(无)";
        const b64Id = kb.openapi_knowledge_base_id || "(无)";
        return `${i + 1}. "${name}" → cookie_knowledge_base_id: "${ckId}" | openapi_knowledge_base_id: "${b64Id}"`;
      });

      return {
        knowledge_bases: normalized,
        knowledge_base_count: count,
        openapi_id_count: normalized.filter(kb => kb.openapi_knowledge_base_id).length,
        id_summary: idSummary,
        usage: {
          "调用 ask_knowledge_base 时": "使用 cookie_knowledge_base_id",
          "调用其他所有工具时": "使用 openapi_knowledge_base_id",
        },
      };
    }

    default:
      throw new Error(`未知工具：${name}`);
  }
}

// ──────────────────────────────────────────────────────────────
// MCP Server
// ──────────────────────────────────────────────────────────────
const server = new Server(
  { name: SERVER_NAME, version: SERVER_VERSION },
  { capabilities: { tools: {} } }
);

// 列出工具
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

// 调用工具
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  try {
    const data = await dispatchTool(name, args);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(data, null, 2),
        },
      ],
    };
  } catch (err) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `❌ ${err.message || err}`,
        },
      ],
    };
  }
});

// ──────────────────────────────────────────────────────────────
// 启动
// ──────────────────────────────────────────────────────────────
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const modes = [];
  if (hasCookieConfig()) {
    modes.push("Cookie (完整 RAG)");
    // 启动时尝试刷新 Token
    if (isTokenExpired()) {
      console.error("[Cookie] 启动时检测到 Token 过期，尝试刷新…");
      const refreshed = await refreshToken();
      if (!refreshed) {
        console.error("[Cookie] ⚠️ 自动刷新失败，遇到 600001 时会再次尝试");
      }
    } else {
      console.error("[Cookie] Token 缓存有效，跳过刷新");
    }
  }
  try {
    loadCredentials();
    modes.push("OpenAPI (基础读写)");
  } catch {
    // OpenAPI 未配置，仅 Cookie 模式
  }
  console.error(
    `[${SERVER_NAME} v${SERVER_VERSION}] 已启动，${TOOLS.length} 个工具 | 认证模式：${modes.join(" + ")}`
  );
}

if (process.env.IMA_BRIDGE_NO_START !== "1") {
  main().catch((err) => {
    console.error(`启动失败：${err.message || err}`);
    process.exit(1);
  });
}

export { checkRagCookieShape, askKnowledgeBase };
