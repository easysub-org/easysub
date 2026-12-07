// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
/**
 * OpenAI 兼容 API 的翻译后端（纯函数，便于单测；实际 fetch 在 translation-worker 里）。
 *
 * 为什么要单独一个模块：翻译有两条来源（内置离线模型 / 用户自己的 OpenAI 兼容 API），
 * 二者必须**共用同一条调度与显示链路**（队列、跟句重译、定稿、seq/gen 对账、延迟显示）。
 * 所以这里只做"把一次翻译变成一次 HTTP 请求、再把响应变回一段译文"，
 * 调度一律不动。
 *
 * 用户可控性（按用户要求）：可以自己补 Headers 与请求体字段，**同名覆盖**默认值。
 * 格式是一行一条 `key: value`：
 *   x: false          → 布尔
 *   y: 123            → 数字
 *   top_p: 0.9        → 数字
 *   response_format: {"type":"json_object"}   → 对象（值按 JSON 解析，解析不了就当字符串）
 * 两条护栏（会写进 UI 文案）：
 *   · `messages` 不允许覆盖 —— 那是本轮要翻译的正文；
 *   · `stream` 固定 false —— 本页按非流式 JSON 解析，开了 stream 反而收不到译文。
 */

export interface ApiConfig {
  /** 用户填的地址：`host:port`、`…/v1`、完整 `…/v1/chat/completions` 都接受。 */
  base: string;
  model: string;
  /** 可空：本地模型通常不需要。 */
  key: string;
  /** 附加 Headers（多行 `key: value`），同名覆盖默认头。 */
  headersText: string;
  /** 附加请求体字段（多行 `key: value`），同名覆盖默认字段。 */
  bodyText: string;
  /**
   * 推理控制（`reasoning_effort` 的值，例如 none / low / medium / high）。
   * **默认空 = 完全不注入这个字段**——很多模型/网关不认识它，注入了会直接报 400。
   * 填了就注入 `"reasoning_effort": <填的值>`；想控制别的键请用上面的附加请求体字段。
   */
  reasoning: string;
}

/** 两个宿主（扩展 background / Web 宿主）与面板共用的配置对象。 */
export interface TranslateApiSettings extends ApiConfig {
  source: 'builtin' | 'api';
}

/** 从面板偏好里取出翻译来源与 API 配置（三个调用点必须用同一份，别各写一遍）。 */
export function apiSettingsFromPrefs(prefs: any): TranslateApiSettings {
  const p = prefs || {};
  const base = String(p.translateApiBase ?? '').trim() || DEFAULT_API_BASE;
  return {
    source: p.translateSource === 'api' ? 'api' : 'builtin',
    base,
    model: String(p.translateApiModel ?? '').trim(),
    key: String(p.translateApiKey ?? '').trim(),
    headersText: String(p.translateApiHeaders ?? ''),
    bodyText: String(p.translateApiBody ?? ''),
    reasoning: String(p.translateApiReasoning ?? '').trim(),
  };
}

/** 默认地址：Ollama 的 OpenAI 兼容入口（用户指定用它做默认值）。 */
export const DEFAULT_API_BASE = 'http://127.0.0.1:11434/v1';

/** 单次请求的超时（毫秒）。调度不改，但新来源必须自己"有界"：慢模型不能把整条队列堵死。 */
export const API_TIMEOUT_MS = 15000;

/** 非流式解析下不允许用户覆盖的请求体字段（见文件头说明）。 */
export const LOCKED_BODY_KEYS = ['messages', 'stream'];

/** 把用户填的地址归一化成 chat/completions 的完整 URL。 */
export function normalizeChatUrl(base: string): string {
  const raw = String(base || '').trim();
  if (!raw) throw new Error('API 地址为空');
  // 允许用户直接粘完整端点；也允许只填 host:port
  let url = raw.replace(/\/+$/, '');
  // T4：`http:/127.0.0.1:11434`（协议后只有一个斜杠）既不是合法的"已有协议"，也不该被当成
  // 没写协议 —— 否则会被拼成 `https://http:/127.0.0.1:11434/...`，fetch 抛 TypeError，
  // 最后走到"Failed to fetch"分支被误报成 CORS/服务端放行问题（用户越查越偏）。
  // 注意：只匹配"scheme:/"（单斜杠）；`http://`、以及无 scheme 的 `host:port`（冒号后不是斜杠）都不受影响。
  if (/^[a-z][a-z0-9+.-]*:\/(?!\/)/i.test(raw)) {
    throw new Error(`API 地址格式不对（协议后面应该有两个斜杠）：${raw}`);
  }
  // 坑（盲审 major）：文档一直承诺"地址填 host:port 或到 /v1 都行"，但无 scheme 的输入
  // 根本走不通 —— `new URL('127.0.0.1:11434')` 直接失败、`'localhost:11434'` 会被当成
  // scheme `localhost:`。更隐蔽的是 originPatternFor 随之返回 null → **把已装的 Origin 规则
  // 撤掉**（表现成"刚还行、突然又 403"）。这里补默认 scheme，兑现文案。
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    // 无 scheme 时的默认协议（盲审 S1+S4 合并后的定稿）：
    //   · **本机与内网地址 → http**（本地/局域网 Ollama 就是这种写法，界面上也承诺了 host:port）；
    //   · **其余（公网域名）→ https**，否则 `Authorization: Bearer <Key>` 会明文发出去。
    // 用户想强制某种协议，直接写全 `http://` / `https://` 即可（有 scheme 就不动）。
    // 顺序很重要（盲审）：**先剥端口，再剥方括号** —— `[::1]:11434` 若先剥括号，`/^\[|\]$/g`
    // 只会去掉行首的 `[`（`]` 后面还有 `:11434`），得到 `::1]:11434` → 判成公网 → 强制 https
    // → 打在明文 HTTP 服务上整场连不上，报错还指向 CORS（用户无法自查）。
    const authority = (url.split('/')[0] || '').toLowerCase();
    const host = authority.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    const isLocal =
      /^(localhost\.?|.*\.local)$/.test(host) ||                     // 本机名 / mDNS
      /^127(\.\d+){0,3}$/.test(host) ||                              // 127.0.0.0/8（含 127.1）
      /^(0\.0\.0\.0|::1|::ffff:127(\.\d+){0,3})$/.test(host) ||      // 通配 / IPv6 回环
      /^10(\.\d+){3}$/.test(host) ||                                 // RFC1918
      /^192\.168(\.\d+){2}$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])(\.\d+){2}$/.test(host) ||
      // 100.64.0.0/10：运营商级 NAT（CGNAT）与 Tailscale 默认 IPv4 段。
      // 漏掉它会把 `100.x.y.z:11434` 判成公网 → 强制 https → 明文 Ollama 必连不上。
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])(\.\d+){2}$/.test(host) ||
      // 盲审 M2：IPv6 链路本地 fe80::/10 与 ULA fc00::/7（含 Tailscale 的 fd7a:…）
      /^(fe80|fc|fd)[0-9a-f:]*$/.test(host) ||
      // 单标签主机名（`ollama`、`nas`、`myserver`）：公网 API 不可能只有一个标签，按内网处理
      /^[a-z0-9-]+$/.test(host);
    url = (isLocal ? 'http://' : 'https://') + url;
  }
  // 查询串/片段必须从路径判断里剥离后再拼回：Azure OpenAI 的完整端点形如
  // `.../chat/completions?api-version=2024-02-01`，旧正则用 `$` 收尾会把整串判成
  // “不是完整端点”，再追加 /v1/chat/completions，得到 404 的错误 URL。
  const cut = url.search(/[?#]/);
  const pathRaw = cut < 0 ? url : url.slice(0, cut);
  // 查询串存在时，外层 `replace(/\/+$/)` 管不到路径末尾；这里统一去掉尾斜杠。
  const pathPart = pathRaw.replace(/\/+$/, '') || pathRaw;
  const suffix = cut < 0 ? '' : url.slice(cut);
  if (/\/chat\/completions$/i.test(pathPart)) return pathPart + suffix;
  if (/\/completions$/i.test(pathPart)) {
    return pathPart.replace(/\/completions$/i, '/chat/completions') + suffix;
  }
  let p = pathPart;
  if (!/\/v\d+$/i.test(p)) p += '/v1';
  return p + '/chat/completions' + suffix;
}

export interface ParsedLines {
  values: Record<string, any>;
  /** 解析不了的行（原样回报给用户，别静默丢掉）。 */
  problems: string[];
}

function looksLikeJson(value: string): boolean {
  const v = value.trim();
  if (!v) return false;
  return /^(".*"|\[.*\]|\{.*\}|true$|false$|null$|-?\d+(\.\d+)?([eE][-+]?\d+)?)$/s.test(v);
}

/**
 * 解析 `key: value` 多行文本。
 * 值优先按 JSON 解析（`false`/`123`/`{"a":1}`），否则当字符串；
 * 值为空则当空字符串（例如某些服务要 `x-empty:`）。
 */
export function parseKeyValueLines(text: string): ParsedLines {
  const values: Record<string, any> = {};
  const problems: string[] = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // T11：整行是一个 URL（用户把"API 地址"粘进了「附加 Headers / 请求体字段」框）。
    // 按首个冒号切分会得到 key="http"、value="//127.0.0.1:11434/v1" 这种垃圾字段 ——
    // 服务端要么忽略、要么 400，而用户完全看不出是自己粘错了框。直接当坏行回报。
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) {
      problems.push(rawLine);
      continue;
    }
    const at = line.indexOf(':');
    if (at <= 0) {
      // 「删除默认字段」标记 `!key`：**不需要冒号**（写成 `!max_tokens` 即可）。
      // 见 buildApiRequest 里的说明：o 系/gpt-5 拒绝我们默认注入的 max_tokens/temperature。
      if (line.startsWith('!') && line.length > 1) {
        values[line] = true;
        continue;
      }
      problems.push(rawLine);
      continue;
    }
    const key = line.slice(0, at).trim();
    const rest = line.slice(at + 1).trim();
    // T11：一行纯 URL（`http://x`）会按首个冒号切出 key="http" —— 那是"把地址粘错了框"，
    // 应该回报"格式不对"，而不是变成一个服务端看不懂的垃圾字段。字段名按常见写法校验。
    if (!key || !/^[A-Za-z0-9_.-]+$/.test(key)) {
      problems.push(rawLine);
      continue;
    }
    if (!rest) {
      values[key] = '';
      continue;
    }
    if (looksLikeJson(rest)) {
      try {
        values[key] = JSON.parse(rest);
        continue;
      } catch {
        /* 落到字符串分支 */
      }
    }
    values[key] = rest;
  }
  return { values, problems };
}

/** Headers：值一律是字符串（HTTP 头不允许布尔/数字类型）。 */
export function parseHeaders(text: string): { headers: Record<string, string>; problems: string[] } {
  const { values, problems } = parseKeyValueLines(text);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    headers[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return { headers, problems };
}

/** 翻译指令：目标语言由 direction + 文本自身判定（与内置模型同口径）。 */
export function isCJK(text: string): boolean {
  return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(String(text || ''));
}

export function targetLangFor(direction: 'auto' | 'zh-en' | 'en-zh', text: string): 'zh' | 'en' {
  if (direction === 'zh-en') return 'en';
  if (direction === 'en-zh') return 'zh';
  return isCJK(text) ? 'en' : 'zh';
}

/**
 * 系统指令：只输出译文本身。
 * 必须强调"原文是识别结果、可能有错"——用户明确要求：识别文本会有错别字/同音字/缺标点，
 * 模型要按**意思**翻，不要把识别错误照字面翻出来、也不要对错误本身做评论。
 */
export function buildSystemPrompt(direction: 'auto' | 'zh-en' | 'en-zh', text: string): string {
  const target = targetLangFor(direction, text);
  const name = target === 'zh' ? 'Simplified Chinese' : 'English';
  return [
    `You are a translation engine. Translate the user's text into ${name}.`,
    'Output ONLY the translation: no explanations, no quotes, no notes, no extra punctuation.',
    'IMPORTANT: the text comes from live speech recognition and often contains typos, homophones,',
    'misheard words, missing punctuation or broken grammar. Infer what the speaker most likely meant',
    'and translate that meaning naturally - do NOT translate obvious recognition errors literally,',
    'do NOT comment on them, and do NOT "fix" the sentence into a different topic.',
    'Keep numbers, names, units and technical terms accurate. Do not add or omit information.',
    'If the text is already in the target language, return it unchanged.',
  ].join(' ');
}

/** 从用户填的地址算出 DNR urlFilter 用的 origin 匹配串（`https://host:port/*`）。 */
export function originPatternFor(base: string): string | null {
  try {
    const url = new URL(normalizeChatUrl(base));
    if (!/^https?:$/.test(url.protocol)) return null;
    return `${url.origin}/*`;
  } catch {
    return null;
  }
}

export interface ApiRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
  /** 被护栏拦下的用户字段（回报给用户，不静默忽略）。 */
  ignored: string[];
}

// ================= token 预算（A1：译文被静默截断） =================
// 为什么必须按输入长度算：以前这里固定 128，长句的译文撞到 max_tokens 就**从中间断掉**，
// 而我们只取 content、不看 finish_reason —— 截断的半句被当成成功交付并落库。
// max_tokens 只是上限，估算偏松没有副作用（模型说完就停），给小了才会真截断。
/** 预算下限：任何一句话至少给这么多（短句/测试用，避免模型连开场白都写不下）。 */
export const TRANSLATE_TOKENS_FLOOR = 128;
/** 预算上限：单次翻译的合理天花板（再长的输入按 backlog/分句处理，不该无限放大）。 */
export const TRANSLATE_TOKENS_CAP = 512;

//: 汉字逐字计数用（与 isCJK 同口径，但需要 g 才能全部数到）。
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

/**
 * 按输入长度估一次输出预算：中文约 2.5 token/汉字，英文按词数（译成中文时最占 token）。
 * 调用方（引擎 pumpTranslate / worker 兜底）都不应再直接用 128。
 */
export function translateTokenBudget(text: string): number {
  const s = String(text ?? '');
  const cjk = (s.match(CJK_CHAR_RE) || []).length;
  // 非中文部分按词估：一个英文词译成中文约 1.5 个汉字（≈3.8 token），取 5 覆盖最坏情况。
  const words = s.replace(CJK_CHAR_RE, ' ').split(/\s+/).filter(Boolean).length;
  const est = Math.ceil(cjk * 2.5 + words * 5);
  return Math.max(TRANSLATE_TOKENS_FLOOR, Math.min(TRANSLATE_TOKENS_CAP, est));
}

/** 组装一次请求：默认值 → 用户附加字段覆盖 → 核心字段（messages/stream）固定。 */
export function buildApiRequest(cfg: ApiConfig, text: string,
                                direction: 'auto' | 'zh-en' | 'en-zh',
                                maxTokens = translateTokenBudget(text)): ApiRequest {
  const url = normalizeChatUrl(cfg.base);
  const model = String(cfg.model || '').trim();
  if (!model) throw new Error('模型名为空');

  const { headers: extraHeaders, problems: headerProblems } = parseHeaders(cfg.headersText);
  const { values: extraBody, problems: bodyProblems } = parseKeyValueLines(cfg.bodyText);
  if (headerProblems.length || bodyProblems.length) {
    const bad = [...headerProblems, ...bodyProblems].join(' / ');
    throw new Error(`附加字段格式不对（应为「key: value」）：${bad}`);
  }

  // 「删除默认字段」语法（盲审 S4，major）：`!max_tokens` 表示把这个键**从请求体里去掉**。
  // 为什么必须有：我们默认注入 `temperature: 0` 与 `max_tokens`，而 OpenAI 的 o 系 / gpt-5 类
  // 模型拒绝这两个（要求 `max_completion_tokens`、temperature 只接受默认值）→ 每次请求 400，
  // 用户只靠"覆盖"救不回来（`max_tokens` 没法"覆盖成不存在"）。附加字段仍是同名覆盖语义。
  const deletions: string[] = [];
  for (const k of Object.keys(extraBody)) {
    if (k.startsWith('!') && k.length > 1) {
      deletions.push(k.slice(1));
      delete extraBody[k];
    }
  }
  const ignored = Object.keys(extraBody).filter((k) => LOCKED_BODY_KEYS.includes(k));
  // 坑：删除语法写的 `!messages` / `!stream` 同样被护栏拒绝，但 `!` 开头的键已在上面
  // 的循环里从 extraBody 删掉了，永远进不了 ignored —— 用户以为删掉了、实际没生效，
  // 而且没有任何提示。这里把被拦下的删除项补进去，兑现"不静默忽略"的承诺。
  for (const k of deletions) {
    if (LOCKED_BODY_KEYS.includes(k) && !ignored.includes(k)) ignored.push(k);
  }
  const reasoning = String(cfg.reasoning || '').trim();
  // T8：`Math.floor(Infinity) === Infinity` → JSON.stringify 会写成 `null` → 服务端 400。
  // 非法/非有限值回落到按输入长度算的预算；超大值夹到硬上限（与调度实际会传的量级一致）。
  const maxTokensSanitized = (() => {
    const n = Math.floor(Number(maxTokens));
    if (!Number.isFinite(n) || n <= 0) return translateTokenBudget(text);
    return Math.min(n, TRANSLATE_TOKENS_CAP * 8);
  })();
  const body: Record<string, any> = {
    model,
    temperature: 0,
    max_tokens: maxTokensSanitized,
    // 推理控制：**空就不注入**（不认识该字段的服务会 400）；填了才注入。
    // 放在附加字段之前 = 它只是"默认值"，用户仍可在附加字段里写 reasoning_effort 覆盖它，
    // 与"附加字段覆盖默认值"的整体语义保持一致。
    ...(reasoning ? { reasoning_effort: reasoning } : {}),
    ...extraBody,                        // 用户字段**覆盖**上面的默认值
  };
  // 护栏：正文与解析方式固定，用户即使写了也不生效（但会在 ignored 里告诉他）
  delete body.messages;
  delete body.stream;
  // 删除语法最后生效（`!key`）：默认字段与用户附加字段都能删，但 messages/stream 仍被钉死
  for (const k of deletions) {
    if (!LOCKED_BODY_KEYS.includes(k)) delete body[k];
  }
  body.messages = [
    { role: 'system', content: buildSystemPrompt(direction, text) },
    { role: 'user', content: String(text ?? '') },
  ];
  body.stream = false;

  // HTTP 头名大小写不敏感：这里按小写归一化后再合并，否则「Key 走默认 Authorization」
  // + 「用户写小写 authorization: …」会同时存在两个键 → fetch 按规范**追加**成
  // `Authorization: Bearer sk-…, Api-Key …` → 401/403（盲审 minor，且与下面 Content-Type
  // 的大小写不敏感判断自相矛盾）。
  const headers: Record<string, string> = {};
  const setHeader = (name: string, value: string) => {
    const lower = name.toLowerCase();
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === lower) delete headers[existing];
    }
    headers[name] = value;
  };
  if (String(cfg.key || '').trim()) setHeader('Authorization', `Bearer ${String(cfg.key).trim()}`);
  for (const [k, v] of Object.entries(extraHeaders)) setHeader(k, v);
  // —— Content-Type 的取值直接决定"会不会发 CORS 预检" ——
  // 坑（用户实测：Chrome 下 Web 版报 `Failed to fetch`，DevTools 里是 OPTIONS → 405）：
  // 本地服务（Ollama 实测）**不处理 OPTIONS**，而 `Content-Type: application/json` **不在
  // CORS 安全名单里** → 浏览器必发预检 → 405 → 真正的 POST 都发不出去。
  // 只要请求是"简单请求"就**不发预检**：Content-Type 用安全值 text/plain（服务端按 handler
  // 绑定 JSON，不依赖这个头；Ollama / LM Studio / llama.cpp 都如此）。
  // 若用户提供了非安全头（Authorization / 自定义头），预检无法避免 —— 那时只能靠扩展版
  // （host_permissions 绕过 CORS）或助手转发。
  const CORS_SAFELISTED = new Set(['accept', 'accept-language', 'content-language']);
  const extraNames = Object.keys(extraHeaders).map((k) => k.toLowerCase());
  const needsPreflight = !!String(cfg.key || '').trim()
    || extraNames.some((k) => k !== 'content-type' && !CORS_SAFELISTED.has(k));
  const contentType = needsPreflight ? 'application/json' : 'text/plain;charset=UTF-8';
  // 用户显式写了 Content-Type 就尊重用户（覆盖语义），否则用我们算出来的那个
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
    headers['Content-Type'] = contentType;
  }
  return { url, headers, body, ignored };
}

/** 从 OpenAI 兼容响应里取译文；取不到返回 null（由调用方报可读错误）。 */
export function extractTranslation(payload: any): string | null {
  const choice = payload?.choices?.[0];
  const raw = choice?.message?.content ?? choice?.text ?? null;
  // T2：OpenAI 兼容网关在多模态/部分实现里会把 content 返回成**分段数组**
  // （`[{type:'text',text:'…'}]`）。以前 `typeof !== 'string'` 一刀切成 null → worker 报
  // "响应里没有译文"，引擎重试到放弃，用户看到的却是"模型可能拒答"（模型其实返回了译文）。
  // 这里把数组里的文本段拼起来；其它非字符串形态（对象/null）仍返回 null。
  const content = Array.isArray(raw)
    ? raw.map((part: any) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : ''))).join('')
    : raw;
  if (typeof content !== 'string') return null;
  const text = content.trim();
  return text || null;
}

/**
 * 这次响应是不是因为「撞到 token 上限」被截断的。
 * 为什么必须判：截断出来的 content 是**看起来正常**的半句译文（没有报错、格式也对），
 * 不判就会被当成功交付并落库 —— 用户只看到"译文少了后半句"，重跑同样复现。
 * 各家字段名/取值不一样，这里把常见变体都认上：OpenAI `choices[0].finish_reason: "length"`、
 * Anthropic `stop_reason: "max_tokens"`、Ollama `done_reason: "length"`、
 * Gemini `candidates[0].finishReason: "MAX_TOKENS"`。
 * 判定为真时调用方应当**抛错**（走既有退避重试），绝不能当成功返回。
 */
export function isTruncatedByLength(payload: any): boolean {
  const choice = payload?.choices?.[0];
  const raw = choice?.finish_reason ?? choice?.finishReason ?? choice?.stop_reason
    ?? payload?.stop_reason ?? payload?.finish_reason ?? payload?.done_reason
    ?? payload?.candidates?.[0]?.finishReason ?? payload?.candidates?.[0]?.finish_reason;
  if (typeof raw !== 'string') return false;
  // 大小写/下划线/空格各种写法归一（max_tokens / max-tokens / MAX_TOKENS 都算）
  const norm = raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return norm === 'length' || norm === 'maxtokens' || norm === 'maxoutputtokens' || norm === 'tokenlimit';
}

/** 把 HTTP/网络失败整理成人看得懂的一句话（含常见原因与本地服务提示）。 */
export function describeApiError(status: number | null, detail: string): string {
  if (status === 401 || status === 403) return `认证失败（HTTP ${status}）：检查 API Key / 附加 Headers${detail ? ' — ' + detail : ''}`;
  if (status === 404) return `地址或模型不存在（HTTP 404）：检查 API 地址是否以 /v1 结尾、模型名是否正确${detail ? ' — ' + detail : ''}`;
  if (status === 429) return `被限流（HTTP 429）：稍后再试或换更小的模型${detail ? ' — ' + detail : ''}`;
  if (status != null && status >= 500) return `服务端错误（HTTP ${status}）${detail ? '：' + detail : ''}`;
  if (status != null) return `请求失败（HTTP ${status}）${detail ? '：' + detail : ''}`;
  return `连不上（${detail || '网络错误'}）：确认服务在跑、地址/端口对，且服务允许跨源（本地模型需开启 CORS）`;
}
