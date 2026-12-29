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
import { boundedFetch, boundedText, readBounded, runRequest, independentRequest, waitFor, throwIfAborted, currentSignal } from "./network.mjs";
import { parseSSEStream } from "./sse.mjs";

// ──────────────────────────────────────────────────────────────
// 配置
// ──────────────────────────────────────────────────────────────
const BASE_URL = "https://ima.qq.com";
const API_PREFIX = "openapi/wiki/v1"; // 知识库模块
const NOTE_PREFIX = "openapi/note/v1"; // 笔记模块
const SERVER_NAME = "ima-mcp-server";
const SERVER_VERSION = "4.2.1";
const BRIDGE_BUILD = "0.4.5-workspace.4";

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

async function getFileInfo(filePath) {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const info = FILE_TYPE_MAP[ext];
  if (!info) {
    throw new Error(
      `不支持的文件类型：.${ext}。支持的格式：PDF、Word、PPT、Excel、Markdown、图片(PNG/JPG/WebP)、TXT、XMind、音频(MP3/M4A/WAV/AAC)`
    );
  }
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size<=0) throw new Error("只允许上传非空普通文件");
  if(stat.size>200*1024*1024) throw new Error("文件超过插件 200MB 单次上传保护上限");
  return {
    file_name: path.basename(filePath),
    file_ext: ext,
    file_size: stat.size,
    mtimeMs: stat.mtimeMs,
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
  const hasAccount = /(?:^|;\s*)IMA-TOKEN=[^;\s]+/.test(cookieStr || "") && /(?:^|;\s*)IMA-UID=[^;\s]+/.test(cookieStr || "") && !/<redacted>/i.test(cookieStr||"");
  const hasEnv = parts.some((part) => {
    const eq = part.indexOf("=");
    if (eq <= 0) return false;
    const key = part.slice(0, eq).trim().toUpperCase();
    const value = part.slice(eq + 1).trim();
    return value && !/^<redacted>$/i.test(value) && ["IMA-GUID","PLATFORM","IMA-BKN"].includes(key) && !loginKeys.has(key);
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
let refreshInFlight = null;
function refreshToken() {
  if (!refreshInFlight) {
    refreshInFlight = independentRequest(() => refreshTokenOnce()).finally(() => { refreshInFlight = null; });
  }
  return waitFor(refreshInFlight);
}
async function refreshTokenOnce() {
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
    const res = await boundedFetch(`${BASE_URL}/cgi-bin/auth_login/refresh`, {
      method: "POST",
      headers: refreshHeaders,
      body: JSON.stringify({ user_id: userId, refresh_token: refreshTok, token_type: 14 }),
    });
    const data = JSON.parse(await boundedText(res));

    if (data.code === 0 && data.token) {
      currentToken = data.token;
      tokenValidUntil =
        Date.now() + (parseInt(data.token_valid_time, 10) || 7200) * 1000;
      console.error(
        `[Cookie] Token 刷新成功，有效期至 ${new Date(tokenValidUntil).toLocaleString()}`
      );
      return true;
    }
    console.error(`[Cookie] Token 刷新失败 [${data.code}]`);
    return false;
  } catch (e) {
    console.error("[Cookie] Token 刷新异常");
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
  const code = Number(body.code);
  const msg = String(body.msg || "").toLowerCase();
  if ([600001, 600002, 600003, 41, 110031].includes(code)) return true;
  const patterns = ["登录过期", "登录失败", "请重新登录", "token expired",
    "session expired", "会话已过期", "unauthorized"];
  return patterns.some((p) => msg.includes(p));
}

async function imaCookiePost(cgiPath, body, retryOnAuthError = true) {
  const headers = getCookieHeaders();
  const url = `${BASE_URL}/cgi-bin/${cgiPath}`;
  console.error(`[Cookie] POST ${url} | body_keys=${Object.keys(body || {}).join(",")}`);
  const res = await boundedFetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await boundedText(res);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `IMA Cookie API 返回非 JSON 响应（${res.status}）：响应体已隐藏`
    );
  }

  // 检测登录过期 → 尝试自动刷新 Token 并重试（仅一次）
  if (retryOnAuthError && isLoginExpiredError(parsed)) {
    console.error(`[Cookie] 检测到登录过期 [${parsed.code}]，尝试自动刷新…`);
    const refreshed = await refreshToken();
    if (refreshed) {
      console.error("[Cookie] 刷新成功，重试原请求…");
      const retryHeaders = getCookieHeaders();
      const retryRes = await boundedFetch(url, {
        method: "POST",
        headers: retryHeaders,
        body: JSON.stringify(body),
      });
      const retryText = await boundedText(retryRes);
      let retryParsed;
      try {
        retryParsed = JSON.parse(retryText);
      } catch {
        throw new Error(
          `IMA Cookie API 返回非 JSON 响应（${retryRes.status}）：响应体已隐藏`
        );
      }
      if (!retryRes.ok || (retryParsed.code !== undefined && Number(retryParsed.code) !== 0)) throw new Error(`IMA Cookie API 重试失败（HTTP ${retryRes.status}，code=${retryParsed.code ?? "unknown"}）`);
      return retryParsed;
    }
    throw new Error(
      `❌ 登录过期 [${parsed.code}]：${parsed.msg || "请重新登录"}。\n` +
        "自动刷新失败，请在浏览器中重新登录 https://ima.qq.com，" +
        "重新获取 x-ima-cookie 后更新环境变量 IMA_COOKIE。"
    );
  }

  if (!res.ok || (parsed.code !== undefined && Number(parsed.code) !== 0)) throw new Error(`IMA Cookie API 失败（HTTP ${res.status}，code=${parsed.code ?? "unknown"}）`);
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
/**
 * 向知识库发起 RAG 问答（Cookie 认证，完整语义检索+知识图谱+LLM生成）
 */
async function askKnowledgeBase(question, knowledgeBaseId, {strictEvidence=false,skipOriginalLookup=false}={}) {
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

  const res = await boundedFetch(`${BASE_URL}/cgi-bin/assistant/qa`, {
    method: "POST", headers, body: JSON.stringify(requestBody),
  }, 90_000);

  const qaStatus = res.status;
  const qaStatusText = res.statusText || "";
  const qaContentType = res.headers.get("content-type") || "";
  console.error(`[Cookie] QA 响应状态: ${qaStatus} ${qaStatusText}`);
  console.error(`[Cookie] QA 响应头 content-type: ${qaContentType || "未提供"}`);

  if (res.ok === false) {
    let serverError = "";
    try {
      const body = JSON.parse(await boundedText(res));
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
    try { body = JSON.parse(await boundedText(res)); } catch {}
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
  let parsed;
  try { parsed = await parseSSEStream(res, knowledgeBaseId, buildFileViewUrl); }
  catch (error) {
    if (/没有返回可用回答/.test(error.message)) {
      const count = /事件数=(\d+)/.exec(error.message)?.[1] || '0';
      throw new Error(`IMA 问答没有返回可用回答（HTTP ${qaStatus}，Content-Type: ${qaContentType || "未提供"}，SSE 事件数=${count}）。这通常表示登录态失效或不完整；请在插件侧栏点「解除全部配置」后重新登录、完成授权并保存连接。`);
    }
    throw error;
  }
  const {answer,references,unindexed_candidates,rawEventCount,referenceCount,streamEnd,citationAudit} = parsed;
  // Preserve every numbered citation within a bounded output budget; only a
  // small subset undergoes optional original-file lookup. Same-media citations
  // can refer to different fragments/pages and must never be deduplicated.
  const RETURN_LIMIT=100;
  const returnedRefs=references.slice(0,RETURN_LIMIT);
  const enrichedReferences=skipOriginalLookup?returnedRefs.map(r=>({...r,original_access:"not_checked_due_to_subscription_restriction"})):await enrichReferences(returnedRefs);
  const returnedIds=new Set(enrichedReferences.map(r=>r.citation_id).filter(Boolean));
  const omitted=citationAudit.cited_ids.filter(id=>!returnedIds.has(id)&&!citationAudit.missing_ids.includes(id));
  const coverage={...citationAudit,omitted_ids:omitted,status:omitted.length?'incomplete':citationAudit.status};
  const sufficient=coverage.status==='mapped_excerpts_unverified';
  const result={
    question,knowledge_base_id:knowledgeBaseId,
    answer:strictEvidence?(sufficient?"IMA 已返回与编号匹配的证据片段；请逐项核验 references 后作答。生成草稿单列为未经核实的参考。":"本次未返回足够的可核验引用；不能将 IMA 生成草稿视为已证实事实。请仅依据实际证据片段，未能核实的结论明确标记待核验。"):answer,
    ...(strictEvidence&&sufficient?{generated_draft_unverified:answer}:{}),
    answer_is_generated:true,answer_verification:"unverified",
    upstream_answer_omitted:strictEvidence&&!sufficient,
    evidence_warning:"引用编号匹配仅说明关联，不代表片段支持具体结论。必须逐项核验名称、日期、事由、金额等事实，无法核实不作已证实陈述。",
    references:enrichedReferences,
    references_count:referenceCount,
    references_returned:enrichedReferences.length,
    references_truncated:referenceCount>enrichedReferences.length||citationAudit.discarded_count>0,
    unindexed_candidates:unindexed_candidates.slice(0,20),
    citation_audit:coverage,
    stream_end:streamEnd,sse_event_count:rawEventCount,_server_version:SERVER_VERSION,bridge_build:BRIDGE_BUILD
  };
  return result;
}

// ──────────────────────────────────────────────────────────────
// IMA OpenAPI 调用
// ──────────────────────────────────────────────────────────────
async function imaPost(apiPath, body, prefix = API_PREFIX) {
  const { clientId, apiKey } = loadCredentials();
  const url = `${BASE_URL}/${prefix}/${apiPath}`;
  const res = await boundedFetch(url, {
    method: "POST",
    headers: {
      "ima-openapi-clientid": clientId,
      "ima-openapi-apikey": apiKey,
      "ima-openapi-ctx": `mcp_server=${SERVER_VERSION}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body || {}),
  });
  const text = await boundedText(res);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`IMA API 返回非 JSON 响应（${res.status}）：响应体已隐藏`);
  }
  // 统一响应结构 { code, msg, data }
  if (!res.ok || Number(parsed.code) !== 0) {
    const error=new Error(`IMA API 错误 [${parsed.code}]：${parsed.msg || "未知错误"}`); error.imaCode=Number(parsed.code);throw error;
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
  if(!references?.length)return references||[];
  const results=references.map(r=>({...r,original_access:"not_checked"}));
  const metadata=new Map(),previews=new Map();
  const MAX_LOOKUPS=10;
  const eligible=results.map((r,i)=>[r,i]).filter(([r])=>r.media_id&&!r.ambiguous).slice(0,MAX_LOOKUPS);
  let next=0, subscriptionDenied=false;
  const media=id=>{
    if(!metadata.has(id))metadata.set(id,imaPost("get_media_info",{media_id:id}));
    return metadata.get(id);
  };
  async function inspect(ref,i){
    throwIfAborted();
    if(subscriptionDenied){ref.original_access="not_checked_due_to_subscription_restriction";return;}
    try{
      const info=await media(ref.media_id),url=info?.url_info?.url;
      ref.original_access=url||info?.notebook_ext_info?.notebook_id?"available":"metadata_only";
      if(url){
        ref.media_type=info.media_type;
        if(i<3){
          try{
            if(!previews.has(ref.media_id))previews.set(ref.media_id,downloadAndParse(url,info.url_info.headers||{},info.media_type));
            const preview=await previews.get(ref.media_id);
            if(preview?.text)ref.file_content_preview=preview.text;
            if(preview?.warning)ref.content_preview_note=preview.warning;
          }catch(e){throwIfAborted();ref.content_preview_error="文件预览不可用";}
        }
      }
    }catch(e){
      throwIfAborted();
      if(e.imaCode===220030){
        subscriptionDenied=true;ref.original_access="permission_denied";ref.permission_code=220030;
        ref.media_info_error="IMA 限制通过 Skill 获取订阅知识库原文件，请在 IMA 客户端查看；已返回的原文片段仍独立有效。";
      }else{ref.original_access="unavailable";ref.media_info_error="无法获取文件信息";}
    }
  }
  // Probe once before parallel lookups. An explicit subscription denial stops
  // further automatic original-file requests for this knowledge-base response.
  if(eligible.length){const [r,i]=eligible[next++];await inspect(r,i);}
  async function worker(){while(next<eligible.length){const [r,i]=eligible[next++];await inspect(r,i);}}
  await Promise.all(Array.from({length:Math.min(3,Math.max(eligible.length-1,0))},worker));
  if(subscriptionDenied)for(const ref of results)if(ref.original_access==="not_checked")ref.original_access="not_checked_due_to_subscription_restriction";
  return results;
}

/**
 * 下载文件并解析为可读文本（Excel → Markdown 表格，其他 → 截取前段纯文本）
 */
async function downloadAndParse(url, headers, mediaType) {
  const MAX_SIZE = 5 * 1024 * 1024;   // 5MB
  const MAX_EXCEL_ROWS = 50;
  const MAX_TEXT_CHARS = 2000;

  let parsed;
  try { parsed=new URL(url); } catch { throw new Error("无效文件地址"); }
  const host=parsed.hostname.toLowerCase();
  if(parsed.protocol!=="https:" || parsed.username || parsed.password || (parsed.port && parsed.port!=="443") ||
      !(host==="ima.qq.com" || host.endsWith(".myqcloud.com") || host.endsWith(".qcloud.com") || host.endsWith(".qq.com"))) {
    throw new Error("预览仅允许 IMA 或腾讯授权存储地址；请从 IMA 原文查看");
  }
  // No follow on redirects, so download authorization cannot cross origins.
  // Binary files are not decoded as text. Excel requires optional parser.
  if(![5,7,13].includes(Number(mediaType))) return {text:"",truncated:false,warning:"此文件类型不自动下载预览，请在 IMA 中按权限查看原文"};
  let XLSX;
  if(Number(mediaType)===5) {
    try { XLSX=await import("xlsx"); } catch { return {text:"",truncated:false,warning:"内置桥接未附带 Excel 解析依赖，请在 IMA 中查看原文"}; }
  }
  const res = await boundedFetch(parsed.href,{headers:headers||{},redirect:"error"});
  if(!res.ok)throw new Error(`HTTP ${res.status}`);
  const buf=await readBounded(res,MAX_SIZE);

  // ─── Excel 解析 ───
  if (Number(mediaType) === 5) {
    const workbook = XLSX.read(buf, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    if (!sheetName) return { text: "(空表格)", truncated: false };

    const sheet = workbook.Sheets[sheetName];
    const range = XLSX.utils.decode_range(sheet["!ref"] || "A1");
    range.e.r = Math.min(range.e.r, range.s.r + MAX_EXCEL_ROWS - 1);
    range.e.c = Math.min(range.e.c, range.s.c + 49);
    const data = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", range });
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

async function uploadToCos(cosCredential, filePath, contentType, fileInfo) {
  const crypto = await import("crypto");
  const https = await import("https");
  const fsUpload = await import("fs");
  const {pipeline}=await import("node:stream/promises");

  const secretId = cosCredential.secret_id;
  const secretKey = cosCredential.secret_key;
  const token = cosCredential.token;
  const bucket = cosCredential.bucket || cosCredential.bucket_name;
  const region = cosCredential.region;
  const cosKey = cosCredential.cos_key;

  // 构造 host：{bucket}.cos.{region}.myqcloud.com
  if(!/^[a-z0-9-]+$/i.test(bucket||"")||!/^[a-z0-9-]+$/i.test(region||"")||typeof cosKey!=="string"||!cosKey||/[\r\n]/.test(cosKey))throw new Error("无效的 COS 上传目标");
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

  const stat=await fsUpload.promises.stat(filePath);
  if(!stat.isFile()||stat.size!==fileInfo.file_size||stat.mtimeMs!==fileInfo.mtimeMs)throw new Error("文件在上传前改变");
  const signal=AbortSignal.any([AbortSignal.timeout(90_000),...(currentSignal()?[currentSignal()]:[])]);
  const stream=fsUpload.createReadStream(filePath);
  try {
    await new Promise((resolve,reject)=>{
      const req=https.request({method:"PUT",hostname:host,path:httpUri,signal,headers:{
        Host:host,"Content-Type":contentType,"Content-Length":stat.size,Authorization:authorization,"x-cos-security-token":token,
      }},res=>{
        res.resume();
        res.on("error",reject);
        res.on("end",()=>res.statusCode===200?resolve():reject(new Error(`COS 上传失败（HTTP ${res.statusCode}）`)));
      });
      req.on("error",reject);
      pipeline(stream,req,{signal}).catch(reject);
    });
    const after=await fsUpload.promises.stat(filePath);
    if(after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw new Error("上传期间文件发生改变；未添加到知识库");
  } finally { stream.destroy(); }
}

// ──────────────────────────────────────────────────────────────
// 工具定义
// ──────────────────────────────────────────────────────────────
const TOOLS = [
  {name:"preview_knowledge_file",description:"Read an explicitly selected media through official get_media_info. Returns permission status, bounded note/text preview or a direct authorized Tencent storage URL without headers. No alternate access on refusal.",inputSchema:{type:"object",properties:{media_id:{type:"string"}},required:["media_id"]}},
  {name:"get_bridge_status",description:"Get the active IMA bridge build and upstream protocol version without accessing credentials or knowledge bases.",inputSchema:{type:"object",properties:{},additionalProperties:false}},
  {name:"search_knowledge_base",description:"Official OpenAPI knowledge-base lookup (by title/name). Returns exact OpenAPI IDs to be explicitly selected; never auto-maps from Cookie RAG IDs.",inputSchema:{type:"object",properties:{query:{type:"string"},cursor:{type:"string"},limit:{type:"integer",minimum:1,maximum:20}},required:["query"]}},
  {name:"search_knowledge",description:"Official OpenAPI keyword search in one explicitly identified knowledge base. Returns title plus actual highlight_content if supplied; title-only hits are not source passages. No access through alternate endpoints on permission denial.",inputSchema:{type:"object",properties:{knowledge_base_id:{type:"string",description:"Exact OpenAPI ID from search_knowledge_base"},query:{type:"string"},cursor:{type:"string"}},required:["knowledge_base_id","query"]}},
  {name:"list_knowledge_files",description:"Official OpenAPI paged directory browse in one explicitly identified knowledge base. Folder and file metadata only; original access must be checked separately.",inputSchema:{type:"object",properties:{knowledge_base_id:{type:"string"},cursor:{type:"string"},limit:{type:"integer",minimum:1,maximum:50},folder_id:{type:"string"}},required:["knowledge_base_id"]}},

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
          description: "明确指定的 OpenAPI 知识库 ID；不得自动猜测。",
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
      required: ["knowledge_base_id","urls"],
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
          description: "明确指定的 OpenAPI 知识库 ID；不得自动猜测。",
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
      required: ["knowledge_base_id", "note_id", "title"],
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
          description: "明确指定的 OpenAPI 知识库 ID；不得自动猜测。",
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
      required: ["knowledge_base_id", "files"],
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
          description: "明确指定的 OpenAPI 知识库 ID；不得自动猜测。",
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
      required: ["knowledge_base_id", "file_path"],
    },
  },

  // ═══════════════ Cookie 认证工具（完整 RAG 能力）═══════════════
  {
    name: "ask_knowledge_base",
    description:
      "向知识库提问，使用 IMA 完整的 RAG 搜索引擎（语义检索 + 知识图谱 + LLM 生成回答）。" +
      "返回 IMA 生成的草稿及上游实际提供的编号引用片段。不是客户端完整原文阅读，也不自动证明具体事实。" +
      "需要已授权的 IMA 连接。订阅库原文访问遵循 IMA 权限限制。" +
      "⚠️ knowledge_base_id 请使用 list_knowledge_bases_full 返回的 cookie_knowledge_base_id 字段。" +
      "典型用法：'上周会议的主要结论是什么？'、'总结知识库里关于 X 的所有内容'、'这些文档中的关键数据是什么？'",
    inputSchema: {
      type: "object",
      properties: {
        skip_original_lookup:{type:"boolean",description:"Skip original-file metadata lookup for a known restricted knowledge base; preserves all upstream evidence excerpts. This never grants access."},
        evidence_mode:{type:"string",enum:["strict","diagnostic"],description:"默认 strict：引用缺失时不返回未经支持的生成草稿；diagnostic 仅用于明确要求诊断，草稿仍标记未核验。"},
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
// OpenAPI IDs are opaque. Current official responses include short IDs,
// unlike earlier base64url forms. Never infer an ID from a Cookie RAG ID.
const officialReadIds=new Map(),officialWriteIds=new Map(),OFFICIAL_ID_TTL=30*60_000;
function officialIdOf(item){
 const raw=item?.id??item?.kb_id??item?.knowledge_base_id??item?.basic_info?.id??item?.knowledge_base_info?.id;
 const id=typeof raw==="string"?raw:Number.isSafeInteger(raw)?String(raw):"";
 return id&&id===id.trim()&&id.length<=512&&!/[\u0000-\u001f\u007f]/.test(id)?id:"";
}
function officialNameOf(item){
 return String(item?.name||item?.kb_name||item?.title||item?.knowledge_base_name||item?.basic_info?.name||item?.knowledge_base_info?.name||item?.kb_info?.name||"").trim().slice(0,500);
}
function rememberOfficial(rows,{writable=false}={}){
 if(!Array.isArray(rows))return;
 const now=Date.now();
 for(const map of [officialReadIds,officialWriteIds]){
  for(const [k,v] of map)if(now-v>OFFICIAL_ID_TTL)map.delete(k);
 }
 for(const row of rows){
  const id=officialIdOf(row);if(!id)continue;
  for(const map of writable?[officialReadIds,officialWriteIds]:[officialReadIds]){
   map.delete(id);map.set(id,now);while(map.size>2000)map.delete(map.keys().next().value);
  }
 }
}
const recentOfficial=(map,id)=>typeof id==="string"&&map.has(id)&&Date.now()-map.get(id)<=OFFICIAL_ID_TTL;
const legacyOpaque=id=>typeof id==="string"&&/^[A-Za-z0-9_\-]{40,}={0,2}$/.test(id);
async function resolveKbId(kbId, toolName) {
  if(legacyOpaque(kbId)||recentOfficial(officialWriteIds,kbId))return kbId;
  throw new Error(`${toolName} 需要明确、有效的 OpenAPI knowledge_base_id。请先获取可写入的知识库列表并确认目标；不会自动替换为其他库。`);
}

// ──────────────────────────────────────────────────────────────
// 工具调度
// ──────────────────────────────────────────────────────────────
function explicitReadId(id){
  if(legacyOpaque(id)||recentOfficial(officialReadIds,id))return id;
  throw new Error("必须明确提供官方 search_knowledge_base 或 get_addable_knowledge_base_list 返回的 OpenAPI ID；短标识需在当前桥接重新查询确认，不会用 Cookie 数字 ID 猜测或切换知识库。");
}
function pageInfo(data,key,max){
  if(!Array.isArray(data?.[key]))throw new Error("IMA 官方接口响应格式异常，不可视为无结果");
  return {items:data[key].slice(0,max),returned_count:Math.min(data[key].length,max),total_in_response:data[key].length,
    is_end:data.is_end===true,next_cursor:typeof data.next_cursor==="string"?data.next_cursor:"",truncated:data[key].length>max};
}
function plainHighlight(value){
  return typeof value==="string"?value.replace(/<\/?(?:em|mark|b|strong)(?:\s[^>]*)?>/gi,"").replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g,m=>({"&nbsp;":" ","&amp;":"&","&lt;":"<","&gt;":">","&quot;":'"',"&#39;":"'"}[m])).slice(0,8000):"";
}
function fileMeta(item){
  const mediaId=typeof item?.media_id==="string"?item.media_id:null;
  const mediaType=item?.media_type??null;
  // Official directory results may represent a folder as media_type 99
  // with its complete folder_<id> in media_id, rather than folder_id.
  // Preserve the returned identifier verbatim; don't derive from a title.
  const folderId=typeof item?.folder_id==="string"&&item.folder_id?item.folder_id:
    (mediaId&&(Number(mediaType)===99||mediaId.startsWith("folder_"))?mediaId:null);
  return {media_id:folderId?null:mediaId,title:String(item?.title||item?.name||"").slice(0,1000),
    folder_id:folderId,parent_folder_id:item?.parent_folder_id||null,media_type:mediaType};
}
async function dispatchTool(name, args) {
  args = args || {};
  switch (name) {
    case "get_bridge_status":return {bridge_build:BRIDGE_BUILD,upstream_version:SERVER_VERSION,reference_schema:"indexed-evidence-v1"};
    case "search_knowledge_base":{
      const data=await imaPost("search_knowledge_base",{query:args.query,cursor:args.cursor??"",limit:args.limit??20});
      const result=pageInfo(data,"info_list",20);
      rememberOfficial(result.items);
      return {...result,bridge_build:BRIDGE_BUILD,items:result.items.map(i=>({openapi_id:officialIdOf(i),name:officialNameOf(i)}))};
    }
    case "search_knowledge":{
      const id=explicitReadId(args.knowledge_base_id);
      if(!args.query?.trim())throw new Error("Search query is required");
      const data=await imaPost("search_knowledge",{knowledge_base_id:id,query:args.query,cursor:args.cursor??""});
      const result=pageInfo(data,"info_list",100);
      return {...result,knowledge_base_id:id,bridge_build:BRIDGE_BUILD,items:result.items.map(i=>{
        const excerpt=plainHighlight(i.highlight_content);return {...fileMeta(i),excerpt,excerpt_truncated:typeof i.highlight_content==="string"&&i.highlight_content.length>8000,evidence_status:excerpt?"official_search_excerpt":"title_only"};
      })};
    }
    case "list_knowledge_files":{
      const id=explicitReadId(args.knowledge_base_id);
      const data=await imaPost("get_knowledge_list",{knowledge_base_id:id,cursor:args.cursor??"",limit:args.limit??50,...(args.folder_id?{folder_id:args.folder_id}:{})});
      const page=pageInfo(data,"knowledge_list",50);
      return {...page,knowledge_base_id:id,items:page.items.map(fileMeta),current_path:Array.isArray(data.current_path)?data.current_path.map(fileMeta):[],bridge_build:BRIDGE_BUILD};
    }

    // ─── 读取类 ───
    case "preview_knowledge_file": {
      try {
        const info=await imaPost("get_media_info",{media_id:args.media_id});
        if(info?.notebook_ext_info?.notebook_id){
          const doc=await imaPost("get_doc_content",{note_id:String(info.notebook_ext_info.notebook_id),target_content_format:0},NOTE_PREFIX);
          const text=typeof doc?.content==="string"?doc.content:"";
          return {status:text?"text_preview":"unavailable",preview:text.slice(0,20000),preview_truncated:text.length>20000};
        }
        const url=info?.url_info?.url,headers=info?.url_info?.headers||{};
        if(!url)return {status:"unavailable",message:"官方接口没有返回可访问原文地址，请在 IMA 查看"};
        let parsed;try{parsed=new URL(url);}catch{return {status:"unavailable"};}
        const host=parsed.hostname.toLowerCase();
        if(parsed.protocol!=="https:"||parsed.username||parsed.password||(parsed.port&&parsed.port!=="443")||!(host==="ima.qq.com"||host.endsWith(".myqcloud.com")||host.endsWith(".qcloud.com")||host.endsWith(".qq.com")))return {status:"unavailable",message:"请通过 IMA 官方入口查看"};
        if(!Object.keys(headers).length)return {status:"direct_view",direct_url:parsed.href,message:"已获官方授权地址，点击在 DSH 浏览器中查看；访问是否成功由浏览器确认"};
        const preview=await downloadAndParse(url,headers,info.media_type);
        return {status:preview.text?"text_preview":"unavailable",preview:preview.text||"",preview_truncated:!!preview.truncated,message:preview.warning||""};
      } catch(error){
        if(error.imaCode===220030)return {status:"permission_denied",permission_code:220030,message:"订阅库原文请在 IMA 客户端查看"};
        throw error;
      }
    }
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
      if(info?.url_info && typeof info.url_info === "object") {
        const {headers,...safe}=info.url_info;
        // Signed URL, if present, is an ephemeral access link, not a citation.
        // Preserve the explicit media lookup URL but do not return raw auth headers.
        info.url_info=safe;
        if(headers && Object.keys(headers).length) info.url_info.authorization_required=true;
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

    case "get_addable_knowledge_base_list": {
      const data=await imaPost("get_addable_knowledge_base_list", {
        cursor:args.cursor??"",limit:args.limit??20,
      });
      rememberOfficial(data?.addable_knowledge_base_list,{writable:true});
      return data;
    }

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
      const fileInfo = await getFileInfo(filePath);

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
        console.error("[upload_file] 文件名重复，使用独立名称");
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

      if (!mediaId || !cosCredential) {
        throw new Error("create_media 未返回 COS 上传凭证");
      }

      // Step 4: 上传到 COS
      console.error(`[upload_file] 开始上传到 COS...`);
      try {await uploadToCos(cosCredential, filePath, fileInfo.content_type, fileInfo);}
      catch (err) { throw new Error(`上传阶段失败（media_id=${mediaId}）。可能已经创建媒体；请先核查状态，勿盲目重试。原因：${err.message}`); }
      console.error(`[upload_file] COS 上传完成`);

      // Step 5: 添加到知识库
      let addResp;
      try { addResp = await imaPost("add_knowledge", {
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
      }); } catch (err) { throw new Error(`媒体已上传（media_id=${mediaId}），添加至目标库的结果未知。先核查目标库，勿重复上传。原因：${err.message}`); }

      return {
        success: true,
        media_id: addResp.media_id || mediaId,
        file_name: fileInfo.file_name,
        knowledge_base_id: ufKbId,
        message: `文件「${fileInfo.file_name}」已成功上传到知识库`,
      };
    }

    // ─── Cookie 认证工具（完整 RAG）───
    case "ask_knowledge_base": {
      // 直接使用传入的 knowledge_base_id，不做 base64 解码
      // 调用方应使用 list_knowledge_bases_full 返回的数字格式 ID
      return askKnowledgeBase(args.question,args.knowledge_base_id,{strictEvidence:args.evidence_mode!=="diagnostic",skipOriginalLookup:args.skip_original_lookup===true});
    }

    case "list_knowledge_bases_full": {
      // 优先用 list_knowledge_bases（专用列表接口），
      // 失败则回退到 get_home_page_data（需 knowledge_base_id 参数）
      let resp;
      let usedEndpoint = "";
      const candidatesOf = r => [r?.knowledge_base_list,r?.data?.knowledge_base_list,r?.knowledge_list_rsp,r?.data?.knowledge_list_rsp,r?.knowledge_list,r?.data?.knowledge_list,r?.results,r?.data?.results];
      const recognized = r => candidatesOf(r).some(x => Array.isArray(x) || (x && typeof x==="object" && ["knowledge_list","list","items","knowledge_base_list","results"].some(k=>Array.isArray(x[k]))));
      try {
        resp = await imaCookiePost("knowledge_tab_reader/list_knowledge_bases", {});
        usedEndpoint = "list_knowledge_bases";
      } catch (e) {
        throwIfAborted(); console.error("[Cookie] list_knowledge_bases 失败，回退到 get_home_page_data");
      }
      if (!resp || !recognized(resp)) {
        resp = await imaCookiePost("knowledge_tab_reader/get_home_page_data", {
          knowledge_base_id: "",
          need_folder_number: args.need_folder_number ?? true,
        });
        usedEndpoint = usedEndpoint || "get_home_page_data";
      }
      if (!recognized(resp)) throw new Error("IMA 知识库列表响应格式未知，不能当作空库");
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
        cookie_knowledge_base_id: kb?.cookie_knowledge_base_id || kb?.knowledge_base_id || kb?.id || kb?.kb_id || "",
      }));

      // ── 内部调用 OpenAPI 获取 base64url ID ──
      let openapiKbs = [], mappingComplete=false;
      try {
        let cursor="";
        const seen=new Set();
        for(let page=0;page<10;page++){
          throwIfAborted();
          const op=await imaPost("search_knowledge_base",{query:"",cursor,limit:20});
          const list=op?.info_list||op?.knowledge_base_list;
          if(!Array.isArray(list))break;
          rememberOfficial(list);
          openapiKbs.push(...list);
          const next=op.next_cursor||op.nextCursor||"";
          if(!next){mappingComplete=op.is_end===true || (op.is_end!==false && op.has_more!==true && list.length<20);break;}
          if(seen.has(next))break;
          seen.add(next);cursor=next;
        }
      } catch(e){throwIfAborted();openapiKbs=[];}
      if(!mappingComplete)openapiKbs=[];

      // Only one-to-one EXACT title matches are candidates. Names do not
      // prove account identity; no fuzzy/substring/ambiguous mapping.
      const nameOf = k => officialNameOf(k).toLocaleLowerCase();
      const buckets = list => { const map=new Map(); for(const item of list){const key=nameOf(item);if(!key)continue;const a=map.get(key)||[];a.push(item);map.set(key,a);}return map; };
      const cookieNames=buckets(normalized), openNames=buckets(openapiKbs);
      for (const kb of normalized) {
        const n=nameOf(kb), same=cookieNames.get(n), matches=openNames.get(n);
        const match=same?.length===1&&matches?.length===1 ? matches[0] : null;
        kb.openapi_knowledge_base_id = match?officialIdOf(match):"";
        kb.openapi_id_match = match ? "unique-title-candidate" : "unverified";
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
        openapi_mapping_complete:mappingComplete,
        id_summary: idSummary,
        usage: {
          "调用 ask_knowledge_base 时": "使用 cookie_knowledge_base_id",
          "调用其他所有工具时": "openapi_knowledge_base_id 仅为唯一同名候选，写入前必须通过 get_addable_knowledge_base_list 确认目标",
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
  { name: SERVER_NAME, version: SERVER_VERSION+"+ima-dsh."+BRIDGE_BUILD },
  { capabilities: { tools: {} } }
);

function validateToolInput(value,schema,key="arguments") {
  if(schema.enum&&!schema.enum.includes(value))throw new Error(`${key} has invalid value`);
  if(schema.type==="object") {
    if(!value||typeof value!=="object"||Array.isArray(value))throw new Error(`${key} must be an object`);
    for(const k of schema.required||[])if(value[k]===undefined)throw new Error(`${k} is required`);
    for(const [k,v] of Object.entries(value))if(schema.properties?.[k])validateToolInput(v,schema.properties[k],k);
  } else if(schema.type==="boolean" && typeof value!=="boolean")throw new Error(`${key} must be a boolean`);
  else if(schema.type==="string" && (typeof value!=="string"||value.length>300_000))throw new Error(`${key} must be a bounded string`);
  else if(schema.type==="integer" && (!Number.isInteger(value)||(schema.minimum!==undefined&&value<schema.minimum)||(schema.maximum!==undefined&&value>schema.maximum)))throw new Error(`${key} is outside integer bounds`);
  else if(schema.type==="array") {
    if(!Array.isArray(value)||value.length>(schema.maxItems??1000)||value.length<(schema.minItems??0))throw new Error(`${key} is outside array bounds`);
    if(schema.items)for(const item of value)validateToolInput(item,schema.items,key);
  }
}

// 列出工具
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS.map(tool=>({...tool,annotations:{readOnlyHint:!['import_urls','create_note','add_note_to_knowledge_base','upload_file'].includes(tool.name),destructiveHint:false,idempotentHint:!['import_urls','create_note','add_note_to_knowledge_base','upload_file'].includes(tool.name),openWorldHint:true}})),
}));

// 调用工具
server.setRequestHandler(CallToolRequestSchema, async (request, context) => {
  const { name, arguments: args } = request.params;
  try {
    const input = args ?? {};
    const definition = TOOLS.find(t=>t.name===name);
    if (!definition) throw new Error("未知工具");
    validateToolInput(input, definition.inputSchema);
    const data = await runRequest(context?.signal, () => dispatchTool(name,input));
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

export { checkRagCookieShape, askKnowledgeBase, dispatchTool, resolveKbId, downloadAndParse };
