"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const readline = require("readline");
const dns = require("dns").promises;
const net = require("net");

const PLUGIN_ID = "lianghuan2191-hub.free-media";
const DATA_DIR = process.env.AICODE_DATA_DIR || path.join(os.homedir(), ".aicode", "plugins", "data", PLUGIN_ID);
const WORKSPACE = process.env.AICODE_WORKSPACE || process.cwd();
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const HISTORY_FILE = path.join(DATA_DIR, "history.jsonl");
const SECRET_KEY = "apiKey";
const DEFAULT_BASE_URL = "https://api.agnes-ai.cn";
const IMAGE_MODEL = "agnes-image-2.1-flash";
const VIDEO_MODEL = "agnes-video-2.5-flash";
const VIDEO_SIZES = ["720P"];
const VIDEO_SECONDS_MIN = 4;
const VIDEO_SECONDS_MAX = 12;
const POLL_INTERVAL_MS = 5000;
const uiImageJobs = new Map();
const providerKeyState = new Map();
const providerCursors = new Map();
const PROVIDERS = {
  agnes: { name: "Agnes", image: true, video: true, imageModels: ["agnes-image-2.1-flash", "agnes-image-2.5-flash"], videoModels: ["agnes-video-2.5-flash", "agnes-video-2.5"] },
  sensenova: { name: "商汤 SenseNova", image: true, video: false, imageModels: ["sensenova-u1.5-lite", "sensenova-u1.5-fast", "sensenova-u1-fast"], videoModels: [] },
  doubao: { name: "豆包 Seedream / Seedance", image: true, video: true, imageModels: ["doubao-seedream-5-5-261028", "doubao-seedream-5-0-pro-260628", "doubao-seedream-5-0-flash-260915", "doubao-seedream-4-0-260415"], videoModels: ["doubao-seedance-2-6-261215", "doubao-seedance-2-5-260628", "doubao-seedance-2-5-flash-261115"] },
  custom: { name: "自定义 OpenAI 兼容", image: true, video: true, imageModels: [], videoModels: [] }
};
const PROVIDER_SECRET_PREFIX = "fm-";
const USER_AGENT = "AiCode-AgnesFreeMedia/1.0";

function normalizeBase(url) {
  return String(url || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/, "");
}

/* ---------- 宿主通信 ---------- */

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

let nextRequestId = 1;
const pendingHostCalls = new Map();

function hostCall(method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = nextRequestId++;
    const timer = setTimeout(() => {
      if (!pendingHostCalls.has(id)) return;
      pendingHostCalls.delete(id);
      reject(new Error("宿主接口超时：" + method));
    }, timeoutMs || 15000);
    pendingHostCalls.set(id, { resolve, reject, timer });
    send({ jsonrpc: "2.0", id, method, params: params || {} });
  });
}

function settleHostCall(message) {
  const entry = pendingHostCalls.get(message.id);
  if (!entry) return false;
  pendingHostCalls.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) {
    entry.reject(new Error(message.error.message || "宿主接口失败"));
  } else {
    entry.resolve(message.result);
  }
  return true;
}

/* ---------- 本地数据 ---------- */

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return fallback;
  }
}

function defaultProviderConfig(id, legacyBaseUrl) {
  const spec = PROVIDERS[id];
  return {
    id,
    name: spec.name,
    enabled: id === "agnes",
    baseUrl: id === "agnes" ? normalizeBase(legacyBaseUrl) || DEFAULT_BASE_URL : id === "sensenova" ? "https://token.sensenova.cn/v1" : id === "doubao" ? "https://ark.cn-beijing.volces.com/api/v3" : "",
    imageModels: spec.imageModels.slice(),
    videoModels: spec.videoModels.slice(),
    keyStrategy: "round-robin",
    keys: []
  };
}

function normalizeProviderBase(value) {
  return String(value || "").trim().replace(/\/+$/, "");
}

function normalizeProviderConfig(id, input, legacyBaseUrl) {
  const base = defaultProviderConfig(id, legacyBaseUrl);
  const raw = input && typeof input === "object" ? input : {};
  const baseUrl = typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? normalizeProviderBase(raw.baseUrl) : base.baseUrl;
  const imageModels = Array.isArray(raw.imageModels) ? raw.imageModels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : base.imageModels;
  const videoModels = Array.isArray(raw.videoModels) ? raw.videoModels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : base.videoModels;
  const keys = Array.isArray(raw.keys) ? raw.keys.filter((item) => item && typeof item.id === "string" && typeof item.secretName === "string").map((item) => ({
    id: item.id,
    label: typeof item.label === "string" ? item.label : "",
    secretName: item.secretName,
    enabled: item.enabled !== false
  })) : [];
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : base.name,
    enabled: raw.enabled === undefined ? base.enabled : Boolean(raw.enabled),
    baseUrl,
    imageModels,
    videoModels,
    keyStrategy: raw.keyStrategy === "priority" ? "priority" : "round-robin",
    keys
  };
}

function readConfig() {
  const raw = readJsonFile(CONFIG_FILE, {}) || {};
  const providersRaw = raw.providers && typeof raw.providers === "object" ? raw.providers : {};
  const providers = {};
  Object.keys(PROVIDERS).forEach((id) => {
    providers[id] = normalizeProviderConfig(id, providersRaw[id], raw.baseUrl);
  });
  return {
    baseUrl: normalizeBase(raw.baseUrl) || DEFAULT_BASE_URL,
    outputDir: typeof raw.outputDir === "string" && raw.outputDir.trim() ? raw.outputDir.trim() : "agnes-media",
    providers
  };
}

function writeConfig(config) {
  ensureDataDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
}

function appendHistory(record) {
  try {
    ensureDataDir();
    fs.appendFileSync(HISTORY_FILE, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    /* 历史记录写入失败不影响生成结果 */
  }
}

function readHistory(limit) {
  let lines = [];
  try {
    lines = fs.readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean);
  } catch (error) {
    return [];
  }
  const records = [];
  for (let index = lines.length - 1; index >= 0 && records.length < limit; index -= 1) {
    try {
      records.push(JSON.parse(lines[index]));
    } catch (error) {
      /* 跳过损坏行 */
    }
  }
  return records;
}

async function readSecret(key) {
  let result;
  try {
    result = await hostCall("host.secrets.get", { key });
  } catch (error) {
    throw new Error("宿主密钥库读取失败");
  }
  if (typeof result === "string") return result.trim();
  if (result && typeof result === "object") {
    const value = result.value !== undefined ? result.value : result.secret;
    if (typeof value === "string") return value.trim();
  }
  return "";
}

async function readApiKey() {
  return readSecret(SECRET_KEY);
}

async function readProviderKeyRecords(providerId) {
  const config = readConfig();
  const provider = config.providers[providerId];
  if (!provider) throw new Error("未知供应商：" + providerId);
  const records = provider.keys.slice();
  if (providerId === "agnes" && !records.some((item) => item.secretName === SECRET_KEY)) {
    const legacy = await readApiKey();
    if (legacy) records.unshift({ id: "legacy", label: "旧 Agnes Key", secretName: SECRET_KEY, enabled: true });
  }
  const keys = [];
  for (const record of records) {
    if (record.enabled === false) continue;
    const value = await readSecret(record.secretName);
    if (value) keys.push({ id: record.id, label: record.label, secretName: record.secretName, value });
  }
  return { provider, keys };
}

function requireApiKey(apiKey) {
  if (apiKey) return apiKey;
  throw new Error("该供应商尚未配置 API Key，请到插件的「供应商与密钥」中添加。");
}

function validateProviderBaseUrl(value) {
  let target;
  try {
    target = new URL(value);
  } catch (error) {
    throw new Error("供应商地址不是有效 URL");
  }
  if (target.username || target.password || target.search || target.hash) throw new Error("供应商地址不能包含用户名、密码、查询参数或片段");
  const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && local)) throw new Error("供应商地址必须使用 HTTPS（本机回环地址可使用 HTTP）");
  return normalizeProviderBase(target.href);
}

function maskProviderKey(value) {
  if (!value) return "";
  return value.length <= 8 ? value.slice(0, 3) + "…" + value.slice(-2) : value.slice(0, 5) + "…" + value.slice(-4);
}

function providerState(providerId, keyId) {
  const id = providerId + ":" + keyId;
  if (!providerKeyState.has(id)) providerKeyState.set(id, { calls: 0, successes: 0, failures: 0, cooldownUntil: 0, lastError: "", lastErrorAt: 0, lastUsedAt: 0 });
  return providerKeyState.get(id);
}

function providerCooldown(status, retryAfterSeconds) {
  if (status === 401 || status === 403) return 5 * 60 * 1000;
  if (status === 402) return 10 * 60 * 1000;
  if (status === 429) {
    const numeric = Number(retryAfterSeconds);
    const parsedDate = Date.parse(String(retryAfterSeconds || ""));
    const dateMs = Number.isFinite(parsedDate) ? Math.max(0, parsedDate - Date.now()) : 0;
    const retryMs = Number.isFinite(numeric) && numeric > 0 ? numeric * 1000 : dateMs;
    return Math.max(60 * 1000, Math.min(30 * 60 * 1000, retryMs));
  }
  if (status >= 500) return 30 * 1000;
  return 10 * 1000;
}

function providerFailureIsTerminal(status, payload) {
  if (status === 400 && payload && payload.code === "invalid_json") return false;
  return [400, 404, 405, 413, 415, 422].includes(status);
}

async function providerRequest(providerId, pathname, options) {
  const settings = readConfig();
  const provider = settings.providers[providerId];
  if (!provider || !PROVIDERS[providerId]) throw new Error("未知供应商：" + providerId);
  if (!provider.enabled && !(options && options.allowDisabled)) throw new Error(provider.name + " 已停用");
  const baseUrl = validateProviderBaseUrl(options && options.baseUrl ? options.baseUrl : provider.baseUrl);
  const temporaryKey = options && typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  if (temporaryKey && /[\r\n]/.test(temporaryKey)) throw new Error("API Key 不能包含换行");
  if (temporaryKey.length > 8192) throw new Error("API Key 过长");
  const pool = temporaryKey ? { keys: [] } : await readProviderKeyRecords(providerId);
  const keys = temporaryKey ? [{ id: "temporary-test", value: temporaryKey }] : pool.keys;
  requireApiKey(keys.length ? keys[0].value : "");
  const available = temporaryKey ? keys : keys.filter((key) => providerState(providerId, key.id).cooldownUntil <= Date.now());
  const preferred = options && options.preferredKeyId ? keys.find((key) => key.id === options.preferredKeyId) : null;
  const preferredAvailable = preferred && providerState(providerId, preferred.id).cooldownUntil <= Date.now();
  const priorityKey = provider.keyStrategy === "priority" && !preferred && !temporaryKey ? keys[0] : null;
  if (priorityKey && providerState(providerId, priorityKey.id).cooldownUntil > Date.now()) throw new Error("优先 Key 正在冷却，请稍后重试或切换为轮询策略");
  let list = priorityKey ? [priorityKey] : available.length ? available.slice() : [];
  if (preferred && keys.some((key) => key.id === preferred.id)) list = preferredAvailable ? (options.exclusiveKey ? [preferred] : [preferred].concat(list.filter((key) => key.id !== preferred.id))) : [];
  if (!list.length) {
    if (!keys.length) throw new Error("没有启用的 API Key，请在供应商设置中添加或启用一个 Key");
    const nextTime = Math.min.apply(null, keys.map((key) => providerState(providerId, key.id).cooldownUntil));
    const seconds = Math.max(1, Math.ceil((nextTime - Date.now()) / 1000));
    throw new Error("该供应商的所有 Key 正在冷却，约 " + seconds + " 秒后可重试");
  }
  const cursor = providerCursors.get(providerId) || 0;
  if (provider.keyStrategy === "round-robin" && !preferred && list.length > 1) {
    const offset = cursor % list.length;
    providerCursors.set(providerId, cursor + 1);
    list.push.apply(list, list.splice(0, offset));
  }
  let lastError = null;
  const canFailoverNetwork = Boolean(options && (options.allowResponseFailover || options.method === "GET"));
  const invalidJsonRetried = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const key = list[index];
    const state = providerState(providerId, key.id);
    state.calls += 1;
    state.lastUsedAt = Date.now();
    let response;
    try {
      const target = new URL(baseUrl);
      const cleanPath = (value) => String(value || "").split("/").filter(Boolean).join("/");
      let endpoint = "/" + cleanPath(pathname);
      const basePath = cleanPath(target.pathname);
      const basePrefix = basePath ? "/" + basePath : "";
      if (basePrefix && (endpoint === basePrefix || endpoint.startsWith(basePrefix + "/"))) endpoint = endpoint.slice(basePrefix.length) || "/";
      target.pathname = basePrefix + endpoint;
      target.search = options.query ? new URLSearchParams(options.query).toString() : "";
      target.hash = "";
      const headers = Object.assign({ "User-Agent": USER_AGENT }, options.headers || {}, { Authorization: "Bearer " + key.value });
      if (options.body !== undefined) headers["Content-Type"] = "application/json";
      response = await requestOnce(target.toString(), {
        method: options.method || "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        timeoutMs: options.timeoutMs || 60000
      });
    } catch (error) {
      state.failures += 1;
      state.cooldownUntil = Date.now() + 15000;
      state.lastError = String(error && error.message ? error.message : error).slice(0, 240);
      state.lastErrorAt = Date.now();
      lastError = new Error(provider.name + " 请求失败：" + state.lastError);
      if (!canFailoverNetwork) break;
      continue;
    }
    if (response.status >= 200 && response.status < 300) {
      state.successes += 1;
      state.failures = 0;
      state.cooldownUntil = 0;
      state.lastError = "";
      return { response, keyId: key.id, provider };
    }
    const text = response.buffer.toString("utf8");
    let payload = null;
    try { payload = text ? JSON.parse(text) : null; } catch (error) { payload = null; }
    if (providerId === "agnes" && response.status === 400 && payload && payload.code === "invalid_json" && !invalidJsonRetried.has(key.id)) {
      invalidJsonRetried.add(key.id);
      index -= 1;
      continue;
    }
    const message = errorMessage(payload, text.slice(0, 240) || "HTTP " + response.status);
    state.failures += 1;
    state.cooldownUntil = Date.now() + providerCooldown(response.status, response.headers["retry-after"]);
    state.lastError = ("HTTP " + response.status + " " + message).slice(0, 280);
    state.lastErrorAt = Date.now();
    lastError = new Error(provider.name + " 请求失败：" + state.lastError);
    const retryableResponse = [401, 402, 403, 429].includes(response.status) || (canFailoverNetwork && response.status >= 500);
    if (providerFailureIsTerminal(response.status, payload) || !retryableResponse) break;
  }
  throw lastError || new Error("该供应商没有可用的 API Key");
}

async function readProviderJson(providerId, pathname, options) {
  const result = await providerRequest(providerId, pathname, options);
  const text = result.response.buffer.toString("utf8");
  let payload;
  try { payload = text ? JSON.parse(text) : null; }
  catch (error) { throw new Error(result.provider.name + " 返回了无效 JSON"); }
  return { payload, keyId: result.keyId, provider: result.provider, text };
}

/* ---------- HTTP ---------- */

const CONTENT_TYPE_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov"
};

function requestOnce(url, options) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (error) {
      reject(new Error("无效的接口地址：" + url));
      return;
    }
    if (target.protocol !== "https:" && target.protocol !== "http:") {
      reject(new Error("只支持 http/https 地址"));
      return;
    }
    const lib = target.protocol === "https:" ? https : http;
    const headers = Object.assign({ "User-Agent": USER_AGENT }, options.headers || {});
    if (options.body && headers["Content-Length"] === undefined && headers["content-length"] === undefined) {
      headers["Content-Length"] = Buffer.byteLength(options.body);
    }
    let totalBytes = 0;
    let settled = false;
    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: target.pathname + target.search,
        method: options.method,
        headers,
        timeout: options.timeoutMs,
        ...(options.lookup ? { lookup: options.lookup } : {})
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          totalBytes += chunk.length;
          if (options.maxBytes && totalBytes > options.maxBytes) {
            req.destroy(new Error("响应体超过大小限制"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            buffer: Buffer.concat(chunks)
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("请求超时（" + Math.round(options.timeoutMs / 1000) + " 秒）"));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function request(url, options) {
  const settings = options || {};
  let currentUrl = url;
  let redirects = 0;
  for (;;) {
    const response = await requestOnce(currentUrl, {
      method: settings.method || "GET",
      headers: settings.headers || {},
      body: settings.body,
      timeoutMs: settings.timeoutMs || 60000,
      maxBytes: settings.maxBytes,
      lookup: settings.lookup
    });
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].indexOf(response.status) >= 0 && location) {
      if (settings.lookup) throw new Error("媒体下载地址不允许重定向");
      if (redirects >= 3) throw new Error("下载重定向次数超过限制");
      const nextUrl = new URL(location, currentUrl);
      const previousUrl = new URL(currentUrl);
      if (nextUrl.protocol !== previousUrl.protocol || nextUrl.hostname !== previousUrl.hostname || nextUrl.port !== previousUrl.port) {
        throw new Error("下载地址不允许跨主机重定向");
      }
      redirects += 1;
      currentUrl = nextUrl.toString();
      continue;
    }
    return response;
  }
}

function errorMessage(payload, fallback) {
  if (!payload || typeof payload !== "object") return fallback;
  const candidates = [payload.error, payload.message, payload.detail, payload.msg];
  for (let index = 0; index < candidates.length; index += 1) {
    const value = candidates[index];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object" && typeof value.message === "string" && value.message.trim()) {
      return value.message.trim();
    }
  }
  return fallback;
}

async function requestJsonOnce(url, options) {
  const response = await request(url, options);
  const text = response.buffer.toString("utf8");
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch (error) {
    payload = null;
  }
  return { status: response.status, payload, text };
}

async function requestJson(url, options) {
  const attempts = Number.isInteger(options.retries) && options.retries > 0 ? options.retries + 1 : 1;
  let result = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    result = await requestJsonOnce(url, options);
    // 网关会间歇地把正常请求体判成 invalid_json（400，无副作用），重试即可
    const rejected = result.status === 400 && result.payload && result.payload.code === "invalid_json";
    if (!rejected || attempt === attempts) return result;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  return result;
}

function describeHttpFailure(status, payload, text, action) {
  const detail = errorMessage(payload, (text || "").slice(0, 300));
  if (payload && payload.code === "invalid_json") {
    return action + "被网关拒绝（invalid_json）：该网关在免费额度或速率限制触发时也会返回这个错误，请隔几分钟后重试。" + (detail ? " 服务端提示：" + detail : "");
  }
  if (status === 401 || status === 403) {
    return action + "失败：API Key 无效或无权限（HTTP " + status + "）。请在插件配置页更新 Key。" + (detail ? " 服务端提示：" + detail : "");
  }
  if (status === 429) {
    return action + "失败：请求过于频繁或额度受限（HTTP 429）。" + (detail ? " 服务端提示：" + detail : "");
  }
  return action + "失败：HTTP " + status + (detail ? "，服务端提示：" + detail : "");
}

/* ---------- 结果落地 ---------- */

function resolveOutputDir(arg) {
  const config = readConfig();
  let raw = typeof arg === "string" && arg.trim() ? arg.trim() : config.outputDir;
  if (raw === "~" || raw.indexOf("~/") === 0) raw = path.join(os.homedir(), raw.slice(1));
  const dir = path.isAbsolute(raw) ? raw : path.join(WORKSPACE, raw);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function extensionFor(url, contentType, fallback) {
  const mapped = CONTENT_TYPE_EXT[String(contentType || "").split(";")[0].trim().toLowerCase()];
  if (mapped) return mapped;
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch (error) {
    pathname = "";
  }
  const match = /\.([a-z0-9]{2,4})$/i.exec(pathname);
  if (match) return "." + match[1].toLowerCase();
  return fallback;
}

function timestamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return (
    String(now.getFullYear()) +
    pad(now.getMonth() + 1) +
    pad(now.getDate()) +
    "-" +
    pad(now.getHours()) +
    pad(now.getMinutes()) +
    pad(now.getSeconds())
  );
}

function isPrivateAddress(address) {
  const value = String(address || "").toLowerCase().replace(/^\[(.*)\]$/, "$1").split("%")[0];
  if (net.isIPv4(value)) {
    const parts = value.split(".").map(Number);
    return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] >= 224 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && (parts[1] === 0 || parts[1] === 168)) ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) ||
      (parts[0] === 198 && (parts[1] === 18 || parts[1] === 19));
  }
  if (net.isIPv6(value)) {
    if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") || value.startsWith("feb") || value.startsWith("ff")) return true;
    const groups = value.split(":");
    if (groups.length === 8 && groups.slice(0, 5).every((item) => item === "0") && groups[5] && groups[5].toLowerCase() === "ffff") {
      const high = parseInt(groups[6], 16);
      const low = parseInt(groups[7], 16);
      if (Number.isFinite(high) && Number.isFinite(low)) return isPrivateAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    return !value.startsWith("2") && !value.startsWith("3");
  }
  return true;
}

async function getPublicDownloadPolicy(rawUrl) {
  const target = new URL(String(rawUrl || ""));
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("下载地址必须是无认证信息的 HTTP/HTTPS URL");
  if (target.hostname === "localhost" || target.hostname.endsWith(".localhost") || target.hostname.endsWith(".local")) throw new Error("不允许从本机地址下载媒体");
  const records = net.isIP(target.hostname) ? [{ address: target.hostname, family: net.isIP(target.hostname) }] : await dns.lookup(target.hostname, { all: true, verbatim: true });
  if (!records.length || records.some((item) => isPrivateAddress(item.address))) throw new Error("下载地址解析到了非公网地址");
  const pinned = records[0];
  return {
    url: target.toString(),
    lookup: (hostname, options, callback) => {
      if (hostname.toLowerCase() !== target.hostname.toLowerCase()) return callback(new Error("下载重定向主机不一致"));
      if (options && options.all) return callback(null, records);
      return callback(null, pinned.address, pinned.family);
    }
  };
}

async function downloadFile(url, dir, prefix, fallbackExt) {
  const policy = await getPublicDownloadPolicy(url);
  const response = await request(policy.url, { method: "GET", timeoutMs: 90000, maxBytes: 100 * 1024 * 1024, lookup: policy.lookup });
  if (response.status < 200 || response.status >= 300) {
    throw new Error("下载失败：HTTP " + response.status);
  }
  const ext = extensionFor(url, response.headers["content-type"], fallbackExt);
  const file = path.join(dir, prefix + timestamp() + "-" + Math.random().toString(36).slice(2, 7) + ext);
  fs.writeFileSync(file, response.buffer);
  return { file, bytes: response.buffer.length };
}

/* ---------- 图片 ---------- */

function extractImageUrls(payload) {
  const urls = [];
  const push = (value) => {
    if (typeof value === "string" && /^https?:\/\//i.test(value) && urls.indexOf(value) < 0) urls.push(value);
  };
  if (!payload || typeof payload !== "object") return urls;
  const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.images) ? payload.images : [];
  list.forEach((item) => {
    if (typeof item === "string") { push(item); return; }
    if (!item || typeof item !== "object") return;
    push(item.url); push(item.image_url); push(item.imageUrl);
  });
  push(payload.url); push(payload.image_url);
  return urls;
}

function resolveProviderForModel(kind, model, requestedId) {
  const config = readConfig();
  if (requestedId) {
    if (!config.providers[requestedId] || !PROVIDERS[requestedId]) throw new Error("未知供应商：" + requestedId);
    const candidate = config.providers[requestedId];
    if (!(kind === "image" ? candidate.imageModels : candidate.videoModels).includes(model)) throw new Error("所选模型不属于该供应商");
    return candidate;
  }
  const matches = Object.keys(config.providers).map((id) => config.providers[id]).filter((provider) => (kind === "image" ? provider.imageModels : provider.videoModels).includes(model));
  if (matches.length) return matches.find((provider) => provider.enabled) || matches[0];
  throw new Error("所选模型没有对应供应商");
}

function providerImagePath(provider, args) {
  if (provider.id === "sensenova") return Array.isArray(args.image_urls) && args.image_urls.length ? "/images/edits" : "/images/generations";
  if (provider.id === "doubao") return "/images/generations";
  if (provider.id === "agnes") return "/v1/images/generations";
  const base = validateProviderBaseUrl(provider.baseUrl);
  return /\/v1$/i.test(base) ? "/images/generations" : "/v1/images/generations";
}

function providerImageBody(provider, args, prompt, model) {
  const body = { model, prompt };
  if (provider.id !== "agnes") body.response_format = "url";
  let size = String(args.size || "").trim();
  if (provider.id === "doubao" && ["1024x768", "1024x1024", "768x1024"].includes(size)) size = "1K";
  if ((provider.id === "agnes" || provider.id === "sensenova") && size === "1K") size = "1024x1024";
  if ((provider.id === "agnes" || provider.id === "sensenova") && size === "2K") size = provider.id === "sensenova" && model === "sensenova-u1-fast" ? "2752x1536" : "2048x2048";
  if (provider.id === "sensenova" && model === "sensenova-u1-fast" && size && !["1664x2496", "2496x1664", "1760x2368", "2368x1760", "1824x2272", "2272x1824", "2048x2048", "2752x1536", "1536x2752", "3072x1376", "1344x3136"].includes(size)) size = "2752x1536";
  if (size) body.size = size;
  if (provider.id === "sensenova") {
    body.n = 1;
    body.watermark = args.watermark === undefined ? false : Boolean(args.watermark);
    body.output_format = "png";
    body.prompt_extend = true;
    const refs = Array.isArray(args.image_urls) ? args.image_urls : [];
    if (refs.length) body.images = refs.map((url) => ({ image_url: url }));
    if (refs.length) body.size = body.size || "auto";
  } else if (provider.id === "doubao") {
    body.watermark = args.watermark === undefined ? false : Boolean(args.watermark);
    body.output_format = "png";
    if (model.includes("4-0")) body.sequential_image_generation = "disabled";
    const refs = Array.isArray(args.image_urls) ? args.image_urls : [];
    if (refs.length) body.image = refs.length === 1 ? refs[0] : refs;
  } else if (provider.id === "agnes") {
    const extra = { response_format: "url" };
    const refs = Array.isArray(args.image_urls) ? args.image_urls : [];
    if (refs.length) extra.image = refs;
    body.extra_body = extra;
  } else {
    const refs = Array.isArray(args.image_urls) ? args.image_urls : [];
    if (refs.length) body.image = refs.length === 1 ? refs[0] : refs;
  }
  return body;
}

async function handleGenerateImage(args, uiJobId) {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) throw new Error("prompt 不能为空");
  const providerSpec = args.provider && PROVIDERS[args.provider] ? PROVIDERS[args.provider] : PROVIDERS.agnes;
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : (providerSpec.imageModels[0] || IMAGE_MODEL);
  const provider = resolveProviderForModel("image", model, args.provider);
  if (!provider.enabled) throw new Error(provider.name + " 已停用，请到供应商设置中启用");
  const body = providerImageBody(provider, args, prompt, model);
  const result = await readProviderJson(provider.id, providerImagePath(provider, args), { method: "POST", body, timeoutMs: 120000 });
  const urls = extractImageUrls(result.payload);
  if (!urls.length) throw new Error(provider.name + " 已响应，但没有返回可用的图片 URL");
  const shouldSave = args.save === undefined ? true : Boolean(args.save);
  const files = [];
  const warnings = [];
  if (shouldSave) {
    const dir = resolveOutputDir(args.output_dir);
    for (let index = 0; index < urls.length; index += 1) {
      try {
        const saved = await downloadFile(urls[index], dir, "free-media-image-" + (index + 1) + "-", ".png");
        files.push(saved.file);
      } catch (error) {
        warnings.push("第 " + (index + 1) + " 张保存失败：" + (error && error.message ? error.message : String(error)));
      }
    }
  }
  const record = { type: "image", at: Date.now(), provider: provider.id, model, prompt, urls, files };
  if (!uiJobId) appendHistory(record);
  const output = { ok: true, provider: provider.id, model, prompt, urls, files };
  if (warnings.length) output.warnings = warnings;
  return output;
}

/* ---------- 视频 ---------- */

function extractTaskId(payload) {
  if (!payload || typeof payload !== "object") return "";
  const candidates = [payload.id, payload.task_id, payload.taskId, payload.video_id, payload.output && payload.output.task_id];
  if (payload.data && typeof payload.data === "object") candidates.push(payload.data.id, payload.data.task_id);
  for (const value of candidates) if (typeof value === "string" && value.trim()) return value.trim();
  return "";
}

function normalizeTask(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const source = data.data && typeof data.data === "object" && !Array.isArray(data.data) ? data.data : data;
  const rawStatus = String(source.status || data.status || source.state || "").toLowerCase();
  let status = rawStatus;
  if (["succeeded", "success", "completed"].includes(rawStatus)) status = "completed";
  else if (["failed", "failure", "error", "expired", "cancelled", "canceled"].includes(rawStatus)) status = "failed";
  else if (["queued", "pending"].includes(rawStatus)) status = "queued";
  else if (["running", "processing", "in_progress"].includes(rawStatus)) status = "in_progress";
  const progressValue = source.progress !== undefined ? source.progress : data.progress;
  const progress = Number.isFinite(Number(progressValue)) ? Math.round(Number(progressValue) <= 1 ? Number(progressValue) * 100 : Number(progressValue)) : null;
  const nested = [source.content, data.content, source.metadata, data.metadata].filter((item) => item && typeof item === "object");
  const candidates = [source.video_url, source.videoUrl, source.url, data.video_url];
  nested.forEach((item) => { candidates.push(item.video_url, item.videoUrl, item.url); });
  if (Array.isArray(source.output) && source.output.length) candidates.push(typeof source.output[0] === "string" ? source.output[0] : source.output[0] && source.output[0].url);
  const videoUrl = candidates.find((value) => typeof value === "string" && /^https?:\/\//i.test(value)) || "";
  return { status, progress, videoUrl, raw: data };
}

function cleanUrlList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()) : [];
}

function requirePublicUrl(value, label) {
  let parsed;
  try { parsed = new URL(String(value || "")); } catch (error) { throw new Error(label + "必须是有效的 HTTP/HTTPS URL"); }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error(label + "必须是有效的 HTTP/HTTPS URL");
  return parsed.href;
}

function videoSeconds(providerId, model, value) {
  const requested = value === undefined ? 5 : Number(value);
  const max = providerId === "doubao" ? (String(model).includes("2-0") ? 15 : 30) : VIDEO_SECONDS_MAX;
  if (!Number.isInteger(requested) || requested < 4 || requested > max) throw new Error(`${model} 时长须为 4-${max} 秒整数`);
  return requested;
}

function videoSize(providerId, model, value) {
  if (providerId !== "doubao") return "720P";
  const size = String(value || "720P").toLowerCase();
  const allowed = String(model).includes("2-5-flash") ? ["480p", "720p"] : String(model).includes("2-6-flash") ? ["480p", "720p", "1080p"] : String(model).includes("2-6") ? ["720p", "1080p", "4k"] : String(model).includes("2-5") ? ["480p", "720p", "1080p", "4k"] : ["480p", "720p", "1080p", "4k"];
  if (!allowed.includes(size)) throw new Error(`${model} 不支持 ${size}，可选：${allowed.join("、")}`);
  return size;
}

function providerVideoBody(provider, args, model) {
  const prompt = String(args.prompt || "").trim();
  const mode = String(args.mode || "text").trim();
  if (!prompt) throw new Error("prompt 不能为空");
  if (!["text", "keyframe", "reference"].includes(mode)) throw new Error("mode 只支持 text、keyframe 或 reference");
  if (provider.id === "agnes" && mode === "keyframe" && (!args.first_frame || !args.last_frame)) throw new Error("Agnes 首尾帧模式需要同时提供首帧和尾帧");
  if (provider.id === "agnes" && mode === "reference" && cleanUrlList(args.videos).length > 0) throw new Error("Agnes 当前不接受参考视频，请改用参考图片或音频");
  const images = cleanUrlList(args.images).map((item) => requirePublicUrl(item, "参考图片 URL"));
  const audios = cleanUrlList(args.audios).map((item) => requirePublicUrl(item, "参考音频 URL"));
  const videos = cleanUrlList(args.videos).map((item) => requirePublicUrl(item, "参考视频 URL"));
  const first = args.first_frame ? requirePublicUrl(args.first_frame, "首帧 URL") : "";
  const last = args.last_frame ? requirePublicUrl(args.last_frame, "尾帧 URL") : "";
  const seconds = videoSeconds(provider.id, model, args.seconds);
  if (mode !== "keyframe" && (args.first_frame || args.last_frame)) throw new Error("first_frame / last_frame 只能用于 keyframe 模式");
  if (mode !== "reference" && (images.length || audios.length || videos.length)) throw new Error("参考素材列表只能用于 reference 模式");
  if (provider.id === "doubao") {
    const content = [{ type: "text", text: prompt }];
    if (mode === "keyframe") {
      if (!first || !last) throw new Error("豆包首尾帧模式需要同时提供首帧和尾帧 URL");
      content.push({ type: "image_url", image_url: { url: first }, role: "first_frame" });
      if (last) content.push({ type: "image_url", image_url: { url: last }, role: "last_frame" });
    } else if (mode === "reference") {
      if (!images.length && !audios.length && !videos.length) throw new Error("参考素材模式至少需要一种素材");
      images.forEach((url) => content.push({ type: "image_url", image_url: { url }, role: "reference_image" }));
      videos.forEach((url) => content.push({ type: "video_url", video_url: { url }, role: "reference_video" }));
      audios.forEach((url) => content.push({ type: "audio_url", audio_url: { url }, role: "reference_audio" }));
      if (String(model).includes("2-0") && !images.length && !videos.length) throw new Error("豆包 2.0 参考模式不能只传音频");
      const imageLimit = String(model).includes("2-6") || String(model).includes("2-5") ? (String(model).includes("flash") ? 10 : 30) : 9;
      const mediaLimit = String(model).includes("2-6") || String(model).includes("2-5") ? (String(model).includes("flash") ? 5 : 10) : 3;
      if (images.length > imageLimit || videos.length > mediaLimit || audios.length > mediaLimit) throw new Error("参考素材数量超过所选 Seedance 模型上限");
    }
    return { path: "/contents/generations/tasks", body: { model, content, resolution: videoSize(provider.id, model, args.size), ratio: mode === "text" ? (args.aspect || "16:9") : "adaptive", duration: seconds, generate_audio: args.with_audio !== false, watermark: Boolean(args.watermark) } };
  }
  if (provider.id !== "agnes" && provider.id !== "custom") throw new Error(provider.name + " 当前只支持生图");
  const body = { model, prompt, mode, seconds: provider.id === "agnes" ? String(seconds) : seconds, size: "720P" };
  if (mode === "keyframe") {
    if (first) body.first_frame = first;
    if (last) body.last_frame = last;
    if (!first && !last) throw new Error("首尾帧模式至少需要一张图片 URL");
  } else if (mode === "reference") {
    if (!images.length && !audios.length && !videos.length) throw new Error("参考素材模式至少需要一种素材");
    if (images.length) body.images = images;
    if (audios.length) body.audios = audios;
    if (videos.length) body.videos = videos;
  }
  return { path: provider.id === "custom" ? "/v1/videos" : "/v1/videos", body };
}

const videoTaskRegistry = new Map();

async function createProviderVideoTask(args) {
  const providerSpec = args.provider && PROVIDERS[args.provider] ? PROVIDERS[args.provider] : PROVIDERS.agnes;
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : (providerSpec.videoModels[0] || VIDEO_MODEL);
  const provider = resolveProviderForModel("video", model, args.provider);
  if (!provider.enabled) throw new Error(provider.name + " 已停用");
  const request = providerVideoBody(provider, args, model);
  const result = await readProviderJson(provider.id, request.path, { method: "POST", body: request.body, timeoutMs: 90000 });
  const taskId = extractTaskId(result.payload);
  if (!taskId) throw new Error(provider.name + " 未返回任务 ID");
  const payloadData = result.payload && result.payload.data && typeof result.payload.data === "object" ? result.payload.data : result.payload;
  const videoId = provider.id === "agnes" ? String(payloadData.video_id || "") : "";
  const record = { taskId, videoId, providerId: provider.id, keyId: result.keyId, model, prompt: String(args.prompt || ""), at: Date.now() };
  videoTaskRegistry.set(taskId, record);
  return record;
}

async function fetchProviderVideoTask(record) {
  const isAgnes25 = record.providerId === "agnes" && /^agnes-video-2\.5(?:-flash)?$/.test(record.model);
  const pathName = record.providerId === "doubao" ? "/contents/generations/tasks/" + encodeURIComponent(record.taskId) : isAgnes25 ? "/agnesapi" : "/v1/videos/" + encodeURIComponent(record.taskId);
  const query = isAgnes25 ? { video_id: record.videoId || record.taskId, model_name: record.model } : undefined;
  const result = await readProviderJson(record.providerId, pathName, { method: "GET", query, preferredKeyId: record.keyId, allowDisabled: true, timeoutMs: 30000 });
  if (result.keyId && result.keyId !== record.keyId) record.keyId = result.keyId;
  return normalizeTask(result.payload);
}

async function pollProviderVideoTask(record, waitSeconds) {
  const deadline = Date.now() + Math.max(0, Number(waitSeconds) || 0) * 1000;
  let task = await fetchProviderVideoTask(record);
  while (!['completed', 'failed'].includes(task.status) && Date.now() + POLL_INTERVAL_MS <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    task = await fetchProviderVideoTask(record);
  }
  return task;
}

function videoResult(taskId, task, files, warnings) {
  const result = { ok: task.status !== "failed", task_id: taskId, status: task.status || "unknown" };
  if (task.progress !== null) result.progress = task.progress;
  if (task.videoUrl) result.video_url = task.videoUrl;
  if (files && files.length) result.files = files;
  if (warnings && warnings.length) result.warnings = warnings;
  if (task.status === "failed") result.error = errorMessage(task.raw, "视频任务执行失败");
  else if (task.status !== "completed") result.hint = "任务仍在处理中，稍后继续查询。";
  return result;
}

async function saveVideo(args, taskId, task) {
  const files = [];
  const warnings = [];
  if (task.status !== "completed" || !task.videoUrl || args.save === false) return { files, warnings };
  try {
    const saved = await downloadFile(task.videoUrl, resolveOutputDir(args.output_dir), "free-media-video-", ".mp4");
    files.push(saved.file);
  } catch (error) {
    warnings.push("视频保存失败：" + (error && error.message ? error.message : String(error)));
  }
  return { files, warnings };
}

async function handleGenerateVideo(args) {
  const record = await createProviderVideoTask(args);
  const task = await pollProviderVideoTask(record, args.wait_seconds === undefined ? 90 : Math.min(Math.max(Number(args.wait_seconds) || 0, 0), 100));
  const saved = await saveVideo(args, record.taskId, task);
  upsertVideoHistory({ type: "video", at: record.at, provider: record.providerId, keyId: record.keyId, videoId: record.videoId, model: record.model, prompt: record.prompt, taskId: record.taskId, status: task.status, urls: task.videoUrl ? [task.videoUrl] : [], files: saved.files, error: task.status === "failed" ? errorMessage(task.raw, "视频任务执行失败") : "" });
  if (["completed", "failed"].includes(task.status)) videoTaskRegistry.delete(record.taskId);
  return videoResult(record.taskId, task, saved.files, saved.warnings);
}

function historyVideoRecord(taskId) {
  const saved = readHistory(Number.MAX_SAFE_INTEGER).find((item) => item && item.taskId === taskId);
  if (saved && saved.provider) return { taskId, videoId: saved.videoId || "", providerId: saved.provider, keyId: saved.keyId, model: saved.model || VIDEO_MODEL, prompt: saved.prompt || "", at: saved.at || Date.now() };
  const model = saved && saved.model ? saved.model : VIDEO_MODEL;
  const provider = resolveProviderForModel("video", model, saved && saved.provider).id;
  return { taskId, videoId: saved && saved.videoId || "", providerId: provider, keyId: saved && saved.keyId, model, prompt: saved && saved.prompt || "", at: saved && saved.at || Date.now() };
}

async function handleVideoStatus(args) {
  const taskId = String(args.task_id || "").trim();
  if (!taskId) throw new Error("task_id 不能为空");
  const record = videoTaskRegistry.get(taskId) || historyVideoRecord(taskId);
  videoTaskRegistry.set(taskId, record);
  const task = await pollProviderVideoTask(record, args.wait_seconds === undefined ? 30 : Math.min(Math.max(Number(args.wait_seconds) || 0, 0), 100));
  const saved = await saveVideo(args, taskId, task);
  upsertVideoHistory({ type: "video", at: record.at, provider: record.providerId, keyId: record.keyId, videoId: record.videoId, model: record.model, prompt: record.prompt, taskId, status: task.status, urls: task.videoUrl ? [task.videoUrl] : [], files: saved.files, error: task.status === "failed" ? errorMessage(task.raw, "视频任务执行失败") : "" });
  if (["completed", "failed"].includes(task.status)) videoTaskRegistry.delete(taskId);
  return videoResult(taskId, task, saved.files, saved.warnings);
}

function upsertImageHistory(record) {
  const records = readHistory(Number.MAX_SAFE_INTEGER);
  const previous = records.find((item) => item && item.jobId === record.jobId) || {};
  const updated = Object.assign({}, previous, record);
  const next = records.filter((item) => !item || item.jobId !== record.jobId);
  next.unshift(updated);
  try {
    ensureDataDir();
    fs.writeFileSync(HISTORY_FILE, next.slice().reverse().map((item) => JSON.stringify(item)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    /* 历史记录写入失败不影响图片结果 */
  }
  return updated;
}

function upsertVideoHistory(record) {
  const records = readHistory(Number.MAX_SAFE_INTEGER);
  const previous = records.find((item) => item && item.taskId === record.taskId) || {};
  const updated = Object.assign({}, previous, record);
  const next = records.filter((item) => !item || item.taskId !== record.taskId);
  next.unshift(updated);
  try {
    ensureDataDir();
    fs.writeFileSync(HISTORY_FILE, next.slice().reverse().map((item) => JSON.stringify(item)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    /* 历史记录写入失败不影响任务查询结果 */
  }
  return updated;
}

function handleUiStartImage(args) {
  const jobId = "image-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const job = { status: "processing", startedAt: Date.now(), prompt: String(args.prompt || ""), provider: args.provider || "agnes", model: args.model || IMAGE_MODEL };
  uiImageJobs.set(jobId, job);
  upsertImageHistory({ type: "image", at: job.startedAt, jobId, status: "processing", provider: job.provider, model: job.model, prompt: job.prompt, urls: [], files: [] });
  Promise.resolve().then(() => handleGenerateImage(args, jobId)).then(
    (result) => {
      job.status = "completed";
      job.result = result;
      job.finishedAt = Date.now();
      upsertImageHistory({ type: "image", at: job.startedAt, jobId, status: "completed", provider: result.provider || job.provider, model: result.model || job.model, prompt: result.prompt || job.prompt, urls: result.urls || [], files: result.files || [] });
    },
    (error) => {
      job.status = "failed";
      job.error = error && error.message ? error.message : String(error);
      job.finishedAt = Date.now();
      upsertImageHistory({ type: "image", at: job.startedAt, jobId, status: "failed", provider: job.provider, model: job.model, prompt: job.prompt, urls: [], files: [], error: job.error });
    }
  );
  return { ok: true, job_id: jobId, status: job.status };
}

function handleUiImageStatus(args) {
  const jobId = String(args.job_id || "").trim();
  if (!jobId) throw new Error("job_id 不能为空");
  const job = uiImageJobs.get(jobId);
  if (!job) {
    const previous = readHistory(Number.MAX_SAFE_INTEGER).find((item) => item && item.jobId === jobId);
    if (!previous) throw new Error("找不到图片任务；请重新提交生成请求");
    if (previous.status === "processing") {
      const error = "插件进程已重启，图片任务不能从服务端恢复；请重新提交生成请求。";
      upsertImageHistory(Object.assign({}, previous, { status: "failed", error }));
      return { status: "failed", job_id: jobId, urls: [], files: [], error, prompt: previous.prompt || "", model: previous.model || "" };
    }
    return { status: previous.status, job_id: jobId, urls: previous.urls || [], files: previous.files || [], error: previous.error || "", prompt: previous.prompt || "", model: previous.model || "" };
  }
  if (job.status === "completed") {
    const result = Object.assign({ status: job.status, job_id: jobId }, job.result);
    uiImageJobs.delete(jobId);
    return result;
  }
  if (job.status === "failed") {
    const result = { status: job.status, job_id: jobId, error: job.error || "", started_at: job.startedAt, finished_at: job.finishedAt || null };
    uiImageJobs.delete(jobId);
    return result;
  }
  return { status: job.status, job_id: jobId, error: job.error || "", started_at: job.startedAt, finished_at: job.finishedAt || null };
}

/* ---------- 页面接口 ---------- */

async function providerModelsPath(provider) {
  const base = normalizeProviderBase(provider.baseUrl);
  if (provider.id === "agnes" || provider.id === "custom") return /\/v1$/i.test(base) ? "/models" : "/v1/models";
  return "/models";
}

async function getProviderUiStatus(providerId) {
  const config = readConfig();
  const provider = config.providers[providerId];
  const records = provider.keys.slice();
  if (providerId === "agnes" && !records.some((item) => item.secretName === SECRET_KEY)) records.unshift({ id: "legacy", label: "旧 Agnes Key", secretName: SECRET_KEY, enabled: true });
  const keys = [];
  for (const record of records) {
    const value = await readSecret(record.secretName);
    const runtime = providerState(providerId, record.id);
    keys.push({ id: record.id, label: record.label || "", enabled: record.enabled !== false, configured: Boolean(value), masked: maskProviderKey(value), cooling: runtime.cooldownUntil > Date.now(), cooldownSeconds: runtime.cooldownUntil > Date.now() ? Math.ceil((runtime.cooldownUntil - Date.now()) / 1000) : 0, calls: runtime.calls, successes: runtime.successes, failures: runtime.failures, lastError: runtime.lastError });
  }
  return { id: provider.id, name: provider.name, enabled: provider.enabled, baseUrl: provider.baseUrl, keyStrategy: provider.keyStrategy, imageModels: provider.imageModels, videoModels: provider.videoModels, supportsImage: PROVIDERS[providerId].image, supportsVideo: PROVIDERS[providerId].video, keys };
}

async function saveProviderSettings(args) {
  const providerId = String(args.provider || "").trim();
  if (!PROVIDERS[providerId]) throw new Error("未知供应商：" + providerId);
  const config = readConfig();
  const provider = config.providers[providerId];
  if (args.baseUrl !== undefined) {
    const baseUrl = String(args.baseUrl || "").trim();
    if (!baseUrl) throw new Error("供应商地址不能为空");
    provider.baseUrl = validateProviderBaseUrl(baseUrl);
  }
  if (args.enabled !== undefined) provider.enabled = Boolean(args.enabled);
  if (args.keyStrategy !== undefined) provider.keyStrategy = args.keyStrategy === "priority" ? "priority" : "round-robin";
  if (Array.isArray(args.imageModels)) provider.imageModels = args.imageModels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
  if (Array.isArray(args.videoModels)) provider.videoModels = args.videoModels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
  writeConfig(config);
  return getProviderUiStatus(providerId);
}

async function addProviderKey(args) {
  const providerId = String(args.provider || "").trim();
  const value = typeof args.key === "string" ? args.key.trim() : "";
  if (!PROVIDERS[providerId]) throw new Error("未知供应商：" + providerId);
  if (!value || /[\r\n]/.test(value)) throw new Error("API Key 不能为空且不能包含换行");
  if (value.length > 8192) throw new Error("API Key 过长");
  const config = readConfig();
  const provider = config.providers[providerId];
  const duplicateRecords = provider.keys.slice();
  if (providerId === "agnes" && !duplicateRecords.some((item) => item.secretName === SECRET_KEY)) duplicateRecords.push({ secretName: SECRET_KEY });
  for (const record of duplicateRecords) {
    if (await readSecret(record.secretName) === value) throw new Error("这个 API Key 已添加");
  }
  const secretName = PROVIDER_SECRET_PREFIX + providerId + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 14);
  if (secretName.length > 63 || !/^[A-Za-z0-9._-]+$/.test(secretName)) throw new Error("生成的加密密钥名称无效");
  const id = secretName.slice(PROVIDER_SECRET_PREFIX.length);
  await hostCall("host.secrets.set", { key: secretName, value });
  provider.keys.push({ id, label: typeof args.label === "string" ? args.label.trim().slice(0, 80) : "", secretName, enabled: true });
  provider.enabled = true;
  try {
    writeConfig(config);
  } catch (error) {
    try { await hostCall("host.secrets.delete", { key: secretName }); } catch (cleanupError) {}
    throw error;
  }
  return getProviderUiStatus(providerId);
}

async function updateProviderKey(args) {
  const providerId = String(args.provider || "").trim();
  const keyId = String(args.keyId || "").trim();
  if (!PROVIDERS[providerId] || !keyId) throw new Error("供应商或 Key 不正确");
  const config = readConfig();
  const provider = config.providers[providerId];
  let record = provider.keys.find((item) => item.id === keyId);
  if (!record && providerId === "agnes" && keyId === "legacy") {
    record = { id: "legacy", label: "旧 Agnes Key", secretName: SECRET_KEY, enabled: true };
    provider.keys.push(record);
    writeConfig(config);
  }
  if (!record) throw new Error("找不到该 Key");
  if (!["remove", "toggle", "clearCooldown"].includes(args.action)) throw new Error("未知 Key 操作");
  if (args.action === "remove") {
    const previousKeys = provider.keys.slice();
    provider.keys = provider.keys.filter((item) => item.id !== keyId);
    writeConfig(config);
    try {
      await hostCall("host.secrets.delete", { key: record.secretName });
    } catch (error) {
      provider.keys = previousKeys;
      writeConfig(config);
      throw error;
    }
  } else if (args.action === "toggle") {
    record.enabled = args.enabled !== false;
  } else if (args.action === "clearCooldown") {
    const state = providerState(providerId, keyId);
    state.cooldownUntil = 0;
    state.lastError = "";
  }
  writeConfig(config);
  return getProviderUiStatus(providerId);
}

async function testProviderConnection(args) {
  const providerId = String(args.provider || "").trim();
  const config = readConfig();
  const provider = config.providers[providerId];
  if (!provider || !PROVIDERS[providerId]) throw new Error("未知供应商");
  const baseUrl = args.baseUrl === undefined ? provider.baseUrl : validateProviderBaseUrl(args.baseUrl);
  const testProvider = Object.assign({}, provider, { baseUrl });
  const result = await readProviderJson(providerId, await providerModelsPath(testProvider), { method: "GET", timeoutMs: 20000, baseUrl, apiKey: args.apiKey, allowDisabled: true });
  const list = result.payload && Array.isArray(result.payload.data) ? result.payload.data : [];
  return { ok: true, provider: providerId, keyId: result.keyId, models: list.length };
}

function classifyProviderModels(payload, kind) {
  const list = payload && Array.isArray(payload.data) ? payload.data : payload && Array.isArray(payload.models) ? payload.models : [];
  const imagePattern = /image|images|picture|photo|seedream|dall[-_.]?e|flux|stable[-_.]?diffusion|sdxl|imagen|midjourney|(?:^|[-_.])u1(?:[.-][0-9])?(?:[-_.]|$)/i;
  const videoPattern = /video|videos|seedance|sora|veo|kling|runway|hailuo|luma|pika|vidu|hunyuan|cogvideo|ltx[-_.]?video|(?:^|[-_.])wan(?:[-_.][0-9]|$)/i;
  const pattern = kind === "image" ? imagePattern : videoPattern;
  const mediaPattern = kind === "image" ? /image|images|picture|photo/i : /video|videos/i;
  const ids = [];
  for (const item of list) {
    const id = typeof item === "string" ? item.trim() : item && typeof item === "object" ? String(item.id || item.model || item.name || "").trim() : "";
    if (!id) continue;
    const metadata = typeof item === "string" ? "" : JSON.stringify(item);
    const hasMediaMetadata = /capabilit|modalit|output|task|type/i.test(metadata) && mediaPattern.test(metadata);
    if (pattern.test(id) || hasMediaMetadata) {
      if (!ids.includes(id)) ids.push(id);
    }
  }
  return { models: ids, total: list.length };
}

async function fetchProviderModels(args) {
  const providerId = String(args.provider || "").trim();
  const kind = String(args.kind || "").trim();
  const config = readConfig();
  const provider = config.providers[providerId];
  if (!provider || !PROVIDERS[providerId]) throw new Error("未知供应商");
  if (!["image", "video"].includes(kind)) throw new Error("模型类型只支持 image 或 video");
  if (!PROVIDERS[providerId][kind]) throw new Error(provider.name + (kind === "image" ? " 当前不支持图片模型" : " 当前不支持视频模型"));
  const baseUrl = args.baseUrl === undefined ? provider.baseUrl : validateProviderBaseUrl(args.baseUrl);
  const fetchProvider = Object.assign({}, provider, { baseUrl });
  const result = await readProviderJson(providerId, await providerModelsPath(fetchProvider), { method: "GET", timeoutMs: 20000, baseUrl, apiKey: args.apiKey, allowDisabled: true });
  const classified = classifyProviderModels(result.payload, kind);
  return { ok: true, provider: providerId, kind, models: classified.models, total: classified.total };
}

async function handleUiStartVideo(args) {
  const record = await createProviderVideoTask(args);
  upsertVideoHistory({ type: "video", at: record.at, provider: record.providerId, keyId: record.keyId, model: record.model, prompt: record.prompt, taskId: record.taskId, status: "queued", urls: [], files: [] });
  return { ok: true, task_id: record.taskId, status: "queued", model: record.model, provider: record.providerId };
}

async function handleUiVideoStatus(args) {
  const taskId = String(args.task_id || "").trim();
  if (!taskId) throw new Error("task_id 不能为空");
  const record = videoTaskRegistry.get(taskId) || historyVideoRecord(taskId);
  videoTaskRegistry.set(taskId, record);
  const task = await fetchProviderVideoTask(record);
  const previous = readHistory(Number.MAX_SAFE_INTEGER).find((item) => item && item.taskId === taskId) || {};
  const saved = task.status === "completed" && !(previous.files || []).length ? await saveVideo(args, taskId, task) : { files: previous.files || [], warnings: [] };
  upsertVideoHistory({ type: "video", at: previous.at || record.at, provider: record.providerId, keyId: record.keyId, model: record.model, prompt: previous.prompt || record.prompt, taskId, status: task.status, urls: task.videoUrl ? [task.videoUrl] : previous.urls || [], files: saved.files, error: task.status === "failed" ? errorMessage(task.raw, "视频任务执行失败") : "" });
  return videoResult(taskId, task, saved.files, saved.warnings);
}

const uiHandlers = {
  "ui.getConfig": async () => {
    const config = readConfig();
    const providers = await Promise.all(Object.keys(config.providers).map(getProviderUiStatus));
    const agnes = providers.find((item) => item.id === "agnes");
    return { baseUrl: config.baseUrl, outputDir: config.outputDir, hasKey: Boolean(agnes && agnes.keys.some((item) => item.configured)), providers, history: readHistory(50) };
  },
  "ui.saveConfig": async (args) => {
    const config = readConfig();
    const baseUrl = typeof args.baseUrl === "string" && args.baseUrl.trim() ? validateProviderBaseUrl(args.baseUrl) : config.baseUrl;
    const outputDir = typeof args.outputDir === "string" && args.outputDir.trim() ? args.outputDir.trim() : config.outputDir;
    config.baseUrl = baseUrl;
    config.outputDir = outputDir;
    config.providers.agnes.baseUrl = baseUrl;
    if (args.apiKey) {
      const apiKey = String(args.apiKey).trim();
      if (!apiKey || /[\r\n]/.test(apiKey)) throw new Error("API Key 格式无效");
      await hostCall("host.secrets.set", { key: SECRET_KEY, value: apiKey });
      config.providers.agnes.enabled = true;
    }
    writeConfig(config);
    return { saved: true, baseUrl, outputDir, hasKey: Boolean(await readApiKey()) };
  },
  "ui.saveProvider": saveProviderSettings,
  "ui.addProviderKey": addProviderKey,
  "ui.updateProviderKey": updateProviderKey,
  "ui.testProvider": testProviderConnection,
  "ui.fetchProviderModels": fetchProviderModels,
  "ui.clearKey": async () => {
    await hostCall("host.secrets.delete", { key: SECRET_KEY });
    return { cleared: true };
  },
  "ui.testConnection": async (args) => testProviderConnection({ provider: args && args.provider ? args.provider : "agnes" }),
  "ui.startImage": handleUiStartImage,
  "ui.imageStatus": handleUiImageStatus,
  "ui.startVideo": handleUiStartVideo,
  "ui.videoStatus": handleUiVideoStatus,
  "ui.getHistory": async (args) => {
    const limit = Number(args && args.limit);
    return { history: readHistory(Number.isFinite(limit) && limit > 0 ? Math.min(limit, 50) : 20) };
  }
};

/* ---------- 分发 ---------- */

const toolHandlers = {
  "tools.generateImage": handleGenerateImage,
  "tools.generateVideo": handleGenerateVideo,
  "tools.videoStatus": handleVideoStatus
};

async function dispatch(method, params) {
  const name = typeof params.handler === "string" ? params.handler : "";
  const args = params.args && typeof params.args === "object" ? params.args : {};
  if (method === "hook.invoke") return { handled: true };
  if (method === "tool.invoke") {
    const handler = toolHandlers[name];
    if (!handler) throw new Error("未知工具 handler：" + name);
    return handler(args);
  }
  if (method === "ui.invoke") {
    const handler = uiHandlers[name];
    if (!handler) throw new Error("未知页面 handler：" + name);
    return handler(args);
  }
  throw new Error("不支持的方法：" + method);
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch (error) {
    return;
  }
  if (!message || typeof message !== "object") return;

  if (typeof message.method !== "string") {
    if (message.id !== undefined) settleHostCall(message);
    return;
  }
  if (message.id === undefined) return;

  Promise.resolve(dispatch(message.method, message.params || {})).then(
    (result) => send({ jsonrpc: "2.0", id: message.id, result }),
    (error) =>
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: "PLUGIN_ERROR", message: error && error.message ? error.message : String(error) }
      })
  );
});