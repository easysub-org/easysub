// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 离线翻译 worker：被 offscreen 文档创建，专门跑 transformers.js 推理，
// 把耗时的句级翻译从主线程（音频泵/ASR 所在线程）隔离出去，不阻塞识别。
// 模型文件由用户在面板用 <input type=file> 选目录读入 IndexedDB（见 model-db.ts），
// 这里重写 fetch 把 transformers.js 的本地模型请求映射到 IndexedDB，全程零网络零权限。
import { pipeline, env } from '@huggingface/transformers';
import { getModelFile, listModelKeys } from './model-db';
import {
  API_TIMEOUT_MS, DEFAULT_API_BASE, buildApiRequest, describeApiError, extractTranslation, type ApiConfig,
} from './translate-api';

type Pipe = any;

/**
 * 翻译来源（用户可在面板切换）：
 *  · 'builtin'：下面这套 transformers.js 离线模型（默认，现状不变）
 *  · 'api'    ：用户自己的 OpenAI 兼容 API（/v1），支持自定义 Headers 与请求体字段
 * 两条来源**共用同一个 worker、同一套 TRANSLATE/TRANSLATION 协议** —— 队列、跟句重译、
 * 定稿、seq/epoch 对账、延迟显示都不需要知道用的是哪一种（调度一行不动）。
 */
let source: 'builtin' | 'api' = 'builtin';
let apiConfig: ApiConfig | null = null;

// 方向 → 模型目录名（与发布到 GitHub Releases 的模型包目录一一对应）
const MODEL_PAIRS: Record<string, string> = {
  'en-zh': 'opus-mt-en-zh',
  'zh-en': 'opus-mt-zh-en',
};

let setupDone = false;
let setupError: string | null = null;
let wasmPaths: string | undefined;

function isCJK(text: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff]/.test(text);
}

function modelIdFor(direction: 'auto' | 'zh-en' | 'en-zh', text: string): string {
  const dir = direction === 'auto' ? (isCJK(text) ? 'zh-en' : 'en-zh') : direction;
  return MODEL_PAIRS[dir];
}

// 坑：transformers.js 请求的本地 URL 形如 `tmspeech://opus-mt-en-zh/config.json`，
// 但路径可能带 revision 段（`opus-mt-en-zh/main/config.json`），去掉 revision 再查。
// 兼容旧数据：历史版本可能把 `<选中文件夹>/opus-mt-en-zh/...` 整段存进库，按后缀兜底。
async function resolveFile(key: string): Promise<Blob | null> {
  const exact = await getModelFile(key);
  if (exact) return exact;
  const parts = key.split('/');
  if (parts.length > 2) {
    const short = parts[0] + '/' + parts[parts.length - 1];
    const hit = await getModelFile(short);
    if (hit) return hit;
  }
  const keys = await listModelKeys();
  const suffix = '/' + key;
  for (const k of keys) {
    if (k.endsWith(suffix)) {
      const found = await getModelFile(k);
      if (found) return found;
    }
  }
  return null;
}

function setup() {
  if (setupDone || setupError) return;
  try {
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.useBrowserCache = false;
    env.localModelPath = 'tmspeech://';
    // 只跑 wasm 单线程，避免 onnxruntime-web 起 worker/proxy 撞上 MV3 CSP。
    // 坑：dedicated worker 没有 chrome.* API，wasmPaths 必须由 offscreen（有 chrome）解析后随消息传入。
    const wasmCfg = env.backends.onnx.wasm;
    if (wasmCfg && wasmPaths) {
      wasmCfg.numThreads = 1;
      wasmCfg.proxy = false;
      wasmCfg.wasmPaths = wasmPaths;
    }

    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : (input?.url ?? '');
      if (url.startsWith('tmspeech://')) {
        const key = url.slice('tmspeech://'.length).replace(/^\/+/, '');
        const t0 = Date.now();
        return resolveFile(key).then(blob => {
          if (!blob) throw new Error('翻译模型文件缺失: ' + key);
          // 诊断：观察加载是否在推进（逐文件打印，可判断"真加载"还是"卡死"）
          console.log('[translation-worker] fetch', key, blob.size, (Date.now() - t0) + 'ms');
          return new Response(blob, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
        });
      }
      return origFetch(input, init);
    };
    setupDone = true;
  } catch (e: any) {
    setupError = e?.message || String(e);
  }
}

// 模型加载结果全部记忆化：成功/失败/缺失都只尝试一次。
// 否则 pipeline() 一旦抛错，每句/每次流式变化都会重试整包加载
// （反复读 50-100MB + wasm 会话初始化，重 CPU），用户配错模型时直接拖垮电脑。
type LoadResult = { pipe?: Pipe; missing?: boolean; error?: string };
const loadCache: Record<string, LoadResult> = {};
let lastNoModelDebug: any = null;
//: 最近一次 API 请求里被护栏忽略的字段（messages/stream）。随 TRANSLATION 回包带给引擎记日志。
let lastIgnored: string[] = [];

async function getPipeline(modelId: string): Promise<LoadResult> {
  if (loadCache[modelId]) return loadCache[modelId];
  const keys = await listModelKeys();
  // 必须按**当前方向的具体模型目录**判断：发布包允许只装 en-zh 或 zh-en 一个方向。
  // 以前只要库里有任意 opus-mt 键就继续，缺另一个方向时 pipeline() 会抛"文件缺失"，
  // 被记忆化成可重试 error → 引擎无限重试，却永远不会提示用户去装缺失方向。
  if (!keys.some(k => k.split('/').includes(modelId))) {
    lastNoModelDebug = { keyCount: keys.length, sample: keys.slice(0, 6), modelId };
    console.log('[translation-worker] no-model', JSON.stringify({ modelId, ...lastNoModelDebug }));
    // 坑：缺模型**不记忆化**。用户在会话中途导入模型是正常操作，记忆化会让同一个
    // worker 永远报 no-model（只能重启会话）。每次重查一遍 IndexedDB 键表只要几毫秒；
    // 真正昂贵的 pipeline 加载成功后仍然记忆化，不受影响。
    return { missing: true };
  }
  const t0 = Date.now();
  try {
    const pipe: Pipe = await pipeline('translation', modelId, { dtype: 'q8' });
    console.log('[translation-worker] pipeline loaded', modelId, (Date.now() - t0) + 'ms');
    return (loadCache[modelId] = { pipe });
  } catch (e: any) {
    console.log('[translation-worker] load-fail', modelId, (Date.now() - t0) + 'ms', e?.message || String(e));
    // 加载失败（文件在但坏了/不兼容）保持记忆化：不记忆化的话每句都会重跑一遍
    // 216MB 的模型加载，直接拖垮机器。修好模型后由 RESET_MODEL_CACHE 解除。
    return (loadCache[modelId] = { error: e?.message || String(e) });
  }
}

/**
 * OpenAI 兼容 API 的一次翻译。
 * 超时**必须有界**（AbortController）：调度没改，但新来源要自己保证慢模型不把队列堵死。
 */
async function translateViaApi(text: string, direction: 'auto' | 'zh-en' | 'en-zh',
                               maxNewTokens: number): Promise<string | null> {
  if (!apiConfig) throw new Error('API 未配置：请在面板「实时翻译 → 翻译来源」里填地址与模型名');
  const { url, headers, body, ignored } = buildApiRequest(apiConfig, text, direction, maxNewTokens);
  lastIgnored = ignored;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  const t0 = Date.now();
  try {
    // 坑（用户实测"用一会就挂了"）：只靠 AbortController 不够 —— Web 版中间有
    // coi-serviceworker 转发 fetch，abort 信号不一定送达，请求会**永远 pending**，
    // 于是引擎的 inFlight 永久挂住、整条翻译队列停摆。
    // 这里再加一层**超时竞速**：到点就抛错并回包，保证队列一定能推进。
    const res = await Promise.race([
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
      new Promise<Response>((_resolve, reject) => {
        setTimeout(() => reject(new Error(
          `翻译超时（>${Math.round(API_TIMEOUT_MS / 1000)} 秒未返回）：模型太慢或服务卡住了 —— 换更小的模型，或检查服务是否还在响应`)),
          API_TIMEOUT_MS);
      }),
    ]);
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      // 自诊断（用户实测：Web 能过、扩展报 403）：403/401 最常见的原因就是"Key 没带上"
      // 或"被自定义头覆盖掉了"。这里只列出**头名**（绝不打印值），一眼即可判断。
      const names = Object.keys(headers);
      const authNames = names.filter((k) => /authorization|api-key|x-api-key/i.test(k));
      const diag = `[本次请求头: ${names.join(', ') || '无'}｜鉴权头: ${authNames.join(', ') || '无'}]`;
      // 本地服务（Ollama 等）会用 **403** 拒绝不认识的来源：Ollama 默认只放行 localhost 页面，
      // 而扩展发的是 `Origin: chrome-extension://<ID>` —— 于是"Web 版一模一样配置能用、扩展 403"
      // （用户实测）。这里直接把**实际 Origin 与解法**写进报错，别让用户去猜鉴权。
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url);
      const hint = (res.status === 403 && isLocal && !authNames.length)
        ? ` —— 本地服务拒绝了本扩展的来源（不是 Key 问题）。请用允许扩展来源的方式重启它，`
          + `例如 Ollama：OLLAMA_ORIGINS=* ollama serve（或把 ${self.location?.origin || 'chrome-extension://<ID>'} 加进 OLLAMA_ORIGINS 列表）`
        : '';
      throw new Error(describeApiError(res.status, detail) + ' ' + diag + hint);
    }
    const payload = await res.json().catch(() => null);
    const out = extractTranslation(payload);
    console.log('[translation-worker] api done', (Date.now() - t0) + 'ms', JSON.stringify(out).slice(0, 80));
    if (out == null) throw new Error('响应里没有译文（模型可能拒答或返回了别的格式）');
    return out;
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error(`翻译超时（>${Math.round(API_TIMEOUT_MS / 1000)} 秒）：换更小的模型，或把超时留长一点的服务`);
    }
    // 浏览器因 CORS/预检失败时，fetch 抛的是 `TypeError: Failed to fetch` —— 对用户毫无信息量。
    // 换成"谁拦的 + 该怎么放行"，并把**当前来源**打出来（Web 版与扩展版的放行方式完全不同：
    // 扩展有 host_permissions 且我们删了 Origin；页面受 CORS 全约束、只能服务端放行）。
    if (/Failed to fetch|NetworkError|Load failed/i.test(String(err?.message || err))) {
      const origin = (self as any).location?.origin || '';
      const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url);
      const hint = isLocal
        ? ` —— 本地服务需要允许这个来源跨源：${origin}（Ollama 例：OLLAMA_ORIGINS='*' ollama serve，或把它加进列表；`
          + `注意设了 OLLAMA_ORIGINS 会覆盖默认白名单，别再漏掉页面来源）`
        : ` —— 服务端可能没有允许浏览器跨源（CORS）。云端 API 常如此：请改用扩展版，或让服务端允许来源 ${origin}`;
      throw new Error(describeApiError(null, String(err?.message || err)) + hint);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function translate(text: string, direction: 'auto' | 'zh-en' | 'en-zh', maxNewTokens = 128): Promise<string | null> {
  if (source === 'api') return translateViaApi(text, direction, maxNewTokens);
  setup();
  if (setupError) throw new Error(setupError);
  const modelId = modelIdFor(direction, text);
  const res = await getPipeline(modelId);
  if (res.missing) return null;
  if (res.error) throw new Error(res.error);
  // num_beams:1 明确走 GreedySampler。transformers.js 的 beam search 并未实现
  // （生成循环每步只取第一个候选，候选间不分支），num_beams>1 不会改变输出，
  // 只会让每步多付一次 topk 计算——保持 1 即可。
  const t0 = Date.now();
  const out = await res.pipe!(text, { num_beams: 1, max_new_tokens: maxNewTokens });
  console.log('[translation-worker] gen done', (Date.now() - t0) + 'ms', 'max_tokens=' + maxNewTokens, JSON.stringify(text).slice(0, 40));
  // 坑：v3 TranslationPipeline 输出字段是 `translation_text`（不是 Text2Text 的 `generated_text`），
  // 之前只读 generated_text 恒为 undefined → 译文恒空 → 被误判成"模型不可用"。
  const first = (Array.isArray(out) ? out[0] : out) as any;
  const result = first?.translation_text ?? first?.generated_text ?? '';
  console.log('[translation-worker] result', JSON.stringify(result).slice(0, 120));
  const trimmed = String(result).trim();
  // 坑：空输出不是"缺模型"。以前这里返回 null，worker 把它标成 reason:'no-model'，
  // 引擎据此永久关闭整场翻译并提示"去安装模型"（模型明明装着）。空生成通常是模型/输入
  // 退化，应该按普通失败重试，而不是变成永久态。
  if (!trimmed) throw new Error('翻译模型返回空译文（模型或输入异常），本句将重试');
  return trimmed;
}

let msgId = 0;
// 串行链：worker 里每条 TRANSLATE 都起独立 async，会并发跑两次生成（共用同一
// onnx session → 输出错乱）或并发加载两次 216MB 模型（内存翻倍）。引擎侧虽有
// "一次一条在途"，但 25s 看门狗放弃后重投、以及「测试翻译」与在途任务并存都会打破它。
// worker 自己兜底：严格按到达顺序一条一条跑。
let workChain: Promise<void> = Promise.resolve();
// 单条任务上限：串行链最怕"一条永不 settle"——IDB open 被 blocked、模型加载挂死时
// 后续所有翻译会永久排队且没有报错。到点按失败回包，让引擎按既有退避继续排队。
// 已知折衷：transformers.js / IndexedDB 没有取消接口，超时只能"不再等"而不能终止在途
// 推理；若它之后仍完成，可能与下一条并发（60s 已覆盖正常模型加载，超时基本等于真卡死）。
const TRANSLATE_JOB_TIMEOUT_MS = 60000;

self.onmessage = (e: MessageEvent) => {
  const msg = e.data || {};
  // 模型（重新）导入后由宿主转发：清掉失败/缺模的加载缓存，让下一句直接用上新模型，
  // 正在运行的会话无需重启。成功的 pipeline 缓存也可安全清除——下次按需重载。
  if (msg.type === 'RESET_MODEL_CACHE') {
    for (const k of Object.keys(loadCache)) {
      // 直接删缓存会把旧 pipeline 持有的 onnxruntime session 留在 wasm 堆里；
      // 反复导入/切换模型时内存只增不减。transformers.js 的 Pipeline 有 dispose()，
      // 调用它释放；老版本没有该方法时静默跳过。
      try {
        const disposed = (loadCache[k] as any)?.pipe?.dispose?.();
        if (disposed && typeof disposed.then === 'function') void disposed.catch(() => {});
      } catch { /* 已释放/版本无 dispose */ }
      delete loadCache[k];
    }
    setupError = null;
    return;
  }
  if (msg.type === 'TRANSLATION_CONFIG') {
    // 面板里的「翻译来源」+ API 三项（地址/模型/Key）+ 用户自定义 Headers/请求体字段。
    // 会话开始时随 setTranslationLive 一起下发；不改任何队列语义。
    source = msg.source === 'api' ? 'api' : 'builtin';
    apiConfig = source === 'api'
      ? {
          base: String(msg.base || DEFAULT_API_BASE),
          model: String(msg.model || ''),
          key: String(msg.key || ''),
          headersText: String(msg.headersText || ''),
          bodyText: String(msg.bodyText || ''),
          reasoning: String(msg.reasoning || ''),
        }
      : null;
    return;
  }
  if (msg.type !== 'TRANSLATE') return;
  if (msg.wasmPaths) wasmPaths = msg.wasmPaths;
  const id = ++msgId;
  const kind = msg.kind === 'final' ? 'final' : 'stream';
  // seq：所属句序号，原样回传让 offscreen/content 按句路由译文显示位置
  const seq = msg.seq;
  // epoch：发出时所属的流式代次，原样回传。offscreen 侧用它判断这份中间态译文
  // 是否已被"定稿/重启"作废（作废的译文继续显示会覆盖刚到的定稿译文）。
  const epoch = msg.epoch;
  // gen：offscreen 会话代次，原样回传供回包对账（挡跨会话撞号回包）。
  const gen = msg.gen;
  workChain = workChain.then(async () => {
    let timeoutTimer: any = null;
    lastIgnored = [];   // 每个任务独立；内置模型路径不会设置它，避免吃上一条 API 的残留
    try {
      const text = await Promise.race([
        translate(String(msg.text ?? ''), msg.direction || 'auto', msg.maxNewTokens ?? 128),
        new Promise<never>((_resolve, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new Error(`翻译处理超时（>${Math.round(TRANSLATE_JOB_TIMEOUT_MS / 1000)} 秒）：模型加载或推理卡住`)),
            TRANSLATE_JOB_TIMEOUT_MS,
          );
        }),
      ]);
      postMessage({
        type: 'TRANSLATION', id, kind, seq, epoch, gen,
        text, ok: text != null,
        reason: text == null ? 'no-model' : null,
        error: null,
        test: msg.test,
        debug: text == null ? lastNoModelDebug : null,
        ignored: lastIgnored,
      });
    } catch (err: any) {
      postMessage({ type: 'TRANSLATION', id, kind, seq, epoch, gen, text: null, ok: false, reason: 'error', error: err?.message || String(err), test: msg.test, ignored: lastIgnored });
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }).catch(() => { /* 单条失败不能断掉后续队列 */ });
};
