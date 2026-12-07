// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 跨宿主平台层：把"MV3 扩展"与"普通网页"两种运行环境的差异收在这一处，
// 让 panel / i18n / overlay / model-db 这类共享模块不必各自写 if (chrome) 分支。
//
// 提供四种能力：
//   ① storage       键值持久化（扩展=chrome.storage.local，Web=localStorage）
//   ② resolveUrl    包内相对路径 → 可加载 URL（扩展=chrome.runtime.getURL，Web=相对路径）
//   ③ 消息总线      sendToHost / onHostMessage / emitToPanel，见下方注释
//   ④ 环境探测      getActiveTabId / hasBundledResource
//
// 判定依据是 `chrome?.runtime?.id`：内容脚本、可能被注入页面的脚本都能安全求值，
// 普通网页上 chrome 要么不存在、要么没有 runtime.id。
export const IS_EXTENSION = typeof chrome !== 'undefined'
  && !!(chrome as any)?.runtime?.id;

// ============ ① storage ============
// 形态对齐 chrome.storage.local 的 Promise 版 API：
//   get(keys) -> Promise<Record<string, any>>；set(obj) / remove(keys) -> Promise<void>
// keys 支持 string | string[] | Record<string, any> | null（与 chrome 语义一致）。
type StorageKeys = string | string[] | Record<string, any> | null | undefined;

const LS_PREFIX = 'easysub:';

function lsGet(keys: StorageKeys): Record<string, any> {
  const out: Record<string, any> = {};
  const collect = (k: string, fallback?: any) => {
    const raw = localStorage.getItem(LS_PREFIX + k);
    if (raw == null) {
      if (fallback !== undefined) out[k] = fallback;
      return;
    }
    try { out[k] = JSON.parse(raw); } catch { out[k] = fallback; }
  };
  if (keys == null) {
    for (let i = 0; i < localStorage.length; i++) {
      const full = localStorage.key(i) || '';
      if (full.startsWith(LS_PREFIX)) collect(full.slice(LS_PREFIX.length));
    }
  } else if (typeof keys === 'string') {
    collect(keys);
  } else if (Array.isArray(keys)) {
    keys.forEach(k => collect(k));
  } else {
    for (const k of Object.keys(keys)) collect(k, keys[k]);
  }
  return out;
}

export const storage = {
  get(keys?: StorageKeys): Promise<Record<string, any>> {
    if (IS_EXTENSION) return chrome.storage.local.get(keys as any);
    try { return Promise.resolve(lsGet(keys)); } catch { return Promise.resolve({}); }
  },
  set(items: Record<string, any>): Promise<void> {
    if (IS_EXTENSION) return chrome.storage.local.set(items);
    // 坑：先**全部序列化成功**再落盘，不能边序列化边写。
    //   · `JSON.stringify(undefined/函数/Symbol)` 返回 undefined，setItem 会把字面量 "undefined"
    //     存进去；之后 lsGet 对它 JSON.parse 抛错 → 当键不存在（脏数据白占配额，还看不见）。
    //   · 多键写入时第 N 个键失败，前 N-1 个已经落盘，而 Promise 却 reject —— 调用方
    //     以为整次没生效（"设置没保存"），实际存了一半。
    const pairs: Array<[string, string]> = [];
    try {
      for (const k of Object.keys(items)) {
        const s = JSON.stringify(items[k]);
        if (s === undefined) {
          return Promise.reject(new TypeError(`storage.set: "${k}" 的值不可序列化（${typeof items[k]}）`));
        }
        pairs.push([k, s]);
      }
    } catch (e) {
      // 不可序列化的值（循环引用 / BigInt 等）：同样一个键都不写
      return Promise.reject(e);
    }
    try {
      for (const [k, s] of pairs) localStorage.setItem(LS_PREFIX + k, s);
    } catch (e) {
      // 写入阶段仍可能中途失败（配额在写的过程中被占满）：localStorage 没有事务，只能把真实
      // 错误照实抛给调用方 —— transcript-store 依赖这个 reject 走 onError（"至少留一条日志"）。
      // 读/删仍保持宽松语义（读不到不是故障），只有写收紧。
      return Promise.reject(e);
    }
    return Promise.resolve();
  },
  remove(keys: string | string[]): Promise<void> {
    if (IS_EXTENSION) return chrome.storage.local.remove(keys);
    try {
      (Array.isArray(keys) ? keys : [keys]).forEach(k => localStorage.removeItem(LS_PREFIX + k));
    } catch { /* 同上 */ }
    return Promise.resolve();
  },
};

// ============ ①b 凭据/标记类键（与"普通偏好"分开存）============
/**
 * 翻译 API Key 的**独立**存储键（台账 S2）。
 *
 * 为什么不放在 `tmspeech_prefs` 里：Key 是凭据，而 `tmspeech_prefs` 是"普通偏好整包"——
 * 混在一起意味着任何把偏好整包读/导出/打点的代码都会顺手带走它（`web/host.ts` 的
 * `primeSubtitlePrefs` 就曾经把整包推给字幕浮窗，见那里的白名单注释）。
 *
 * **残余风险（本轮不修，别当已解决）**：Web 版仍只能用 `localStorage`，同源任意脚本
 * 依旧读得到这个键；彻底解决要么"不持久化（每次重填）"，要么服务端代理转发 —— 两者都会
 * 改变产品交互，不在本轮范围。这里只是把它从"偏好整包"里摘出来、可单独清除。
 */
export const API_KEY_STORE = 'tmspeech_api_key';

/**
 * 读翻译 API Key。新键为准；旧位置（`tmspeech_prefs.translateApiKey`）**只当迁移来源**：
 * 新键为空而旧位置有值 → 幂等写回新键（重复调用结果相同），调用方随后按宿主清理旧字段
 *（扩展版暂不清理，原因见 `panel.ts` 的 `saveTranslateApiSettings`）。
 */
export async function loadTranslateApiKey(legacyPrefs?: Record<string, any> | null): Promise<string> {
  let fresh = '';
  try {
    const r = await storage.get(API_KEY_STORE);
    fresh = typeof r?.[API_KEY_STORE] === 'string' ? String(r[API_KEY_STORE]) : '';
  } catch { /* 读不到就当没有：与其它偏好的宽松读语义一致 */ }
  if (fresh) return fresh;
  const legacy = legacyPrefs && typeof legacyPrefs.translateApiKey === 'string'
    ? String(legacyPrefs.translateApiKey) : '';
  if (!legacy) return '';
  try { await storage.set({ [API_KEY_STORE]: legacy }); } catch { /* 存不下：本次仍用旧值 */ }
  return legacy;
}

/** 写/清翻译 API Key（空串 = 删除该键）。写失败静默降级，与其它偏好写一致。 */
export async function saveTranslateApiKey(key: string): Promise<void> {
  const v = String(key ?? '');
  try {
    if (v) await storage.set({ [API_KEY_STORE]: v });
    else await storage.remove(API_KEY_STORE);
  } catch { /* 配额满/隐私模式 */ }
}

/**
 * `permission.html` 授权成功后置位的标记（台账 S3）。放在平台层是为了让"写入方"
 *（permission.ts）与"读取方"（panel.ts）用同一个字符串，避免两边各写一份再漂移。
 */
export const MIC_GRANTED_KEY = 'micGranted';

// ============ ② resolveUrl ============
// 扩展：包内资源必须走 chrome.runtime.getURL（否则被页面 CSP / 相对路径规则拦下）。
// Web：解析成**绝对 URL**。为什么不直接返回相对路径：这个值还会传进 Web Worker
// （翻译 worker 的 wasmPaths）与 AudioWorklet，而 worker 里没有 document、
// 相对路径的基准会变成 worker 脚本自身；给绝对 URL 就没有歧义。
// 以 document.baseURI 为基准解析，因此部署在 GitHub Pages 子目录（/easysub/）也对。
// 台账 W2：页面 URL 可能**没有尾斜杠**（静态托管把 /easysub 直接当目录服务）：
// new URL('wasm/', 'https://u.github.io/easysub') → https://u.github.io/wasm/
// —— 整页资源都被解析到父目录，wasm/模型/worker 全 404。下面先修正基准。
export function resolveUrl(path: string): string {
  if (IS_EXTENSION) return chrome.runtime.getURL(path);
  try {
    return new URL(path, resolveBase(location.pathname, document.baseURI)).href;
  } catch {
    return path;
  }
}

// 坑：以前这里用"末段含点即当文件"（`/\.[A-Za-z0-9]+$/`）。静态托管的**目录名允许带点**
// （GitHub Pages 项目站的仓库名可以是 `easysub.v2`、自建站 /app/1.2），那种地址不会被补
// 斜杠，W2 的修复对它无效 —— wasm/模型/浮窗仍解析到父目录、整页 404。所以改成白名单：
// 只有确实像静态文件的末段才当文件，其余一律按目录处理。
const STATIC_FILE_EXT = /\.(html?|js|mjs|css|json|map|png|jpe?g|svg|ico|wasm|data|txt|zip)$/i;

/** 纯逻辑（便于单测）：把文档 URL 修正成可作相对路径基准的形式。
 *  - pathname 已以 '/' 结尾（根路径或目录）：baseURI 本身就对，不重复补；
 *  - pathname 末段是**已知静态文件后缀**（index.html / app.js / model.data）：
 *    说明这是文件，baseURI 本身就对；
 *  - 其余（如 GitHub Pages 的 /easysub、含点的仓库名 /repo.v2）：视作目录，补一个 '/'。
 *  补斜杠走 URL 对象而不是字符串拼接：baseURI 带 ?query/#hash 时，字符串末尾追加会补到
 *  查询串后面（.../easysub?x/ 仍然解析到父目录）。
 */
export function resolveBase(pathname: string, baseURI: string): string {
  const p = pathname || '/';
  if (/\/$/.test(p) || STATIC_FILE_EXT.test(p)) return baseURI;
  try {
    const u = new URL(baseURI);
    if (!u.pathname.endsWith('/')) u.pathname += '/';
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return baseURI + '/';
  }
}

// ============ ③ 消息总线 ============
// 面板页与后台宿主之间是双向的，两端各注册一个监听器，刻意分成两个列表——
// 否则 Web 版同页收发时，面板会收到自己发出的消息（扩展里由不同上下文天然隔离）：
//   面板侧：sendToHost(msg) 发请求；onMessageFromHost(h) 收状态/字幕/日志
//   宿主侧：onHostMessage(h) 收请求；emitToPanel(msg) 推状态/字幕/日志
// 扩展下两条"收"的路径都落到 chrome.runtime.onMessage，行为与改造前完全一致。
type MsgHandler = (msg: any) => any;

const hostListeners: MsgHandler[] = [];   // Web：后台宿主的消息路由
const panelListeners: MsgHandler[] = [];  // Web：面板页的消息接收器

function dispatch(list: MsgHandler[], msg: any): any {
  for (const h of list.slice()) {
    try {
      const r = h(msg);
      if (r !== undefined) return r;
    } catch (e) { console.error('[EasySub] 消息处理异常', e); }
  }
  return undefined;
}

// 面板 → 宿主。扩展走 chrome.runtime.sendMessage（可拿到应答）；Web 走同页路由，
// 宿主 handler 的返回值即应答（popup 的 GET_STATUS / TRANSLATE_TEST 都依赖它）。
export function sendToHost(msg: any): Promise<any> {
  if (IS_EXTENSION) {
    try { return chrome.runtime.sendMessage(msg); } catch { return Promise.resolve(undefined); }
  }
  return Promise.resolve(dispatch(hostListeners, msg));
}

// 宿主侧注册——**仅 Web 宿主用**：扩展的 background 有自己的 `chrome.runtime.onMessage`
// （见上方注释），根本不走这里。
//
// 为什么不留扩展分支：本函数的唯一调用方是 `web/host.ts`（只打进 dist-web），那条分支是
// 死代码；而且真被扩展侧复用时会和 background 自己的监听器**双重 sendResponse**
// （Chrome 只采纳第一个，第二个被静默丢弃）——应答值取决于注册顺序，极难排查。
// 扩展侧要收消息请直接在 background.ts 里用 chrome.runtime.onMessage。
export function onHostMessage(handler: MsgHandler): void {
  hostListeners.push(handler);
}

// 面板侧注册：接收来自宿主的消息
export function onMessageFromHost(handler: MsgHandler): void {
  if (IS_EXTENSION) {
    chrome.runtime.onMessage.addListener((msg: any) => {
      try { handler(msg); } catch (e) { console.error('[EasySub] 消息处理异常', e); }
    });
    return;
  }
  panelListeners.push(handler);
}

// 宿主 → 面板页（Web 专用；扩展的 background 用 chrome.runtime.sendMessage 推给 popup）
export function emitToPanel(msg: any): void {
  if (IS_EXTENSION) return;
  dispatch(panelListeners, msg);
}

// ============ ④ 环境探测 ============

// 是否有"当前标签页"这个音源。扩展靠 tabCapture 抓标签页音频，Web 版拿不到，
// 面板据此决定下拉里要不要出现该项、以及默认音源是什么。
// 坑（手机版 Edge 实测）：扩展**能装**但 Android 扩展平台没有 tabCapture —— 所以不能再按
// "是不是扩展"来判断，必须按**能力**判断，否则手机上会显示一个永远失败的音源。
const tabCaptureAvailable = IS_EXTENSION
  && typeof (globalThis as any).chrome?.tabCapture?.getMediaStreamId === 'function';
export const HAS_TAB_SOURCE = tabCaptureAvailable;
/**
 * 页面媒体直采（内容脚本 page-audio.ts）：**只在扩展端**提供（Web 版没有这个音源）。
 * 它需要一个能跑识别引擎的宿主（offscreen），Android 上是支持的（Edge 官方 API 表）。
 */
export const HAS_PAGE_SOURCE = IS_EXTENSION
  && typeof (globalThis as any).chrome?.offscreen?.createDocument === 'function';
// 默认音源：有 tabCapture 用 tab（质量最好）；没有就用"页面提取"（安卓的默认）；
// 都没有则退回 tab（面板会因缺引擎宿主而禁用开始并说明原因）。
export const DEFAULT_AUDIO_SOURCE: 'tab' | 'system' | 'mic' | 'page' =
  IS_EXTENSION ? (HAS_TAB_SOURCE ? 'tab' : (HAS_PAGE_SOURCE ? 'page' : 'tab')) : 'system';

// 当前活动标签页 id。Web 版没有"标签页"概念（音源只有系统音频/麦克风），恒为 null。
// 失败也返回 null（契约与 Web 分支一致）：扩展被重载后旧弹窗会成孤儿上下文
// （"Extension context invalidated"），chrome.tabs.query 会抛/拒绝 —— 不接住的话
// panel 的 doStartCore 没有包这一句，表现为未处理 rejection + Hero 永远停在"正在加载模型…"；
// 返回 null 就能走它既有的 `if (!tabId)` 早退（有可见文案、也会清掉加载态）。
export async function getActiveTabId(): Promise<number | null> {
  if (!IS_EXTENSION) return null;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs[0]?.id ?? null;
  } catch {
    return null;
  }
}

// 包内是否自带该资源（用于判定 full/lite 版 vs nomodel 版）。
// 判定失败一律当"没有"——那样会走模型导入引导，用户最多多点一下，不会静默失灵。
// 注意：这个布尔语义只适合"引导用"的宽松场景。识别引擎的注入门卫要区分"明确没有"与
// "探测不了"，见 probeBundledResource。
export async function hasBundledResource(path: string): Promise<boolean> {
  return (await probeBundledResource(path)) === 'present';
}

// 包内资源的三态探测。为什么要三态：识别引擎据此决定"要不要注入 wasm 脚本"——
// 注入是重操作（pthread 运行时 + 412MB 模型），模型确实不在时注入会留下半初始化的
// 运行时。
// 但三态**只对 Web 托管场景有意义**，扩展侧必须保持 master 的布尔语义（见下），
// 否则会把 nomodel 包锁死。
export type ResourceProbe = 'present' | 'absent' | 'unknown';

// 模型 .data 恒为 ~412MB：远小于这个数量级的响应不可能是它，多半是托管方的
// SPA 回退（把 index.html 以 200 返回）或错误页。
const BUNDLED_MIN_BYTES = 100 * 1024 * 1024;

export async function probeBundledResource(path: string): Promise<ResourceProbe> {
  try {
    const res = await fetch(resolveUrl(path), { method: 'HEAD' });
    // 坑：扩展侧**不能**区分"明确没有"与"探测不了"，必须沿用 master 的 `res.ok`
    // 布尔语义——扩展里资源由浏览器自己服务、没有中间层，"200" 就是确定存在，
    // 其余一切（非 200 响应或 fetch 抛错，Chrome 取不存在的打包资源时两者都可能发生）
    // 都当确定不存在。走三态的话，抛错会落进 unknown 被当成"照旧尝试"，于是 nomodel 包
    // （无 .data 且用户未导入）被判成"模型就绪"、跳过下载引导，最后卡在 30 秒 wasm 超时。
    if (IS_EXTENSION) return res.ok ? 'present' : 'absent';
    if (!res.ok) {
      return res.status === 404 || res.status === 403 || res.status === 410 ? 'absent' : 'unknown';
    }
    // 以下是 Web 托管专用判定：要防 SPA 回退（200 + index.html）与错误页中间层，
    // 所以除 200 之外还要看类型与体积。判定不了（异常）才归 unknown，
    // 交给调用方按"照旧尝试"处理——宁可让它去报真实错误，也别把网络抽风当缺模型。
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('text/html')) return 'absent';
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 0 && len < BUNDLED_MIN_BYTES) return 'absent';
    return 'present';
  } catch {
    // 扩展侧抛错 = 文件取不到（见上），与 master 的 catch{return false} 等价
    return IS_EXTENSION ? 'absent' : 'unknown';
  }
}

// 语言读写（i18n 用）。同一个键名两端共用，调用方无需关心宿主。
export async function getLang(): Promise<string> {
  const r = await storage.get('tmspeech_lang');
  return (r['tmspeech_lang'] as string) || 'zh_CN';
}

export async function setLang(lang: string): Promise<void> {
  await storage.set({ tmspeech_lang: lang });
}
