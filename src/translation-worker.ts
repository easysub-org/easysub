// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 离线翻译 worker：被 offscreen 文档创建，专门跑 transformers.js 推理，
// 把耗时的句级翻译从主线程（音频泵/ASR 所在线程）隔离出去，不阻塞识别。
// 模型文件由用户在面板用 <input type=file> 选目录读入 IndexedDB（见 model-db.ts），
// 这里重写 fetch 把 transformers.js 的本地模型请求映射到 IndexedDB，全程零网络零权限。
import { pipeline, env } from '@huggingface/transformers';
import { getModelFile, listModelKeys } from './model-db';
import {
  API_TIMEOUT_MS, DEFAULT_API_BASE, buildApiRequest, describeApiError, extractTranslation,
  isTruncatedByLength, translateTokenBudget, type ApiConfig,
} from './translate-api';

type Pipe = any;

/**
 * 翻译来源（用户可在面板切换）：
 *  · 'builtin'：下面这套 transformers.js 离线模型（默认，现状不变）
 *  · 'api'    ：用户自己的 OpenAI 兼容 API（/v1），支持自定义 Headers 与请求体字段
 * 两条来源**共用同一个 worker、同一套 TRANSLATE/TRANSLATION 协议** —— 队列、跟句重译、
 * 定稿、seq/gen 对账、延迟显示都不需要知道用的是哪一种（调度一行不动）。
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
//: T10：`globalThis.fetch` 是否已被我们包裹过。setup() 失败后 RESET_MODEL_CACHE 会清
//: `setupError` 让它重试；没有这个守卫时，重试会把 fetch 再包一层（tmspeech:// 处理两遍）。
let fetchWrapped = false;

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

    if (fetchWrapped) { setupDone = true; return; }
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
    fetchWrapped = true;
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
/**
 * in-flight 的加载（A2）。为什么必须单独记：`loadCache` 只在 `await pipeline()` **成功之后**
 * 才写入，而单条任务的 `Promise.race` 超时只是"不再等"、并不会终止那次加载 ——
 * 引擎按退避重投后会再次进入 getPipeline → 又起一个 216MB 的 pipeline（内存翻倍，
 * 旧的那个还没人 dispose）。这里把**同一 modelId 的加载 Promise 复用**：
 * 超时**不删**它（删了就等于允许再加载一次），只有成功/失败 settle 时才删。
 */
const loading = new Map<string, Promise<LoadResult>>();
//: 模型缓存代次：RESET_MODEL_CACHE 递增。用来丢弃"重新导入途中才完成"的旧加载结果（见 getPipeline）。
let loadEpoch = 0;
let lastNoModelDebug: any = null;
/**
 * T5：本条任务里被护栏忽略的字段（messages/stream）。**按任务**传递，不再用模块级全局——
 * 60s job 超时只是"不再等"，被放弃的那次 API 调用随后仍会完成并写全局值，把**下一条**任务
 * 回包里的 ignored 换成上一条请求的（引擎会因此误报一次"请求字段被忽略"日志）。
 */
type IgnoreSink = { ignored: string[] };

async function getPipeline(modelId: string): Promise<LoadResult> {
  if (loadCache[modelId]) return loadCache[modelId];
  // 已有同样 modelId 的加载在跑：复用同一个 Promise（超时重投时靠这里避免二次加载）
  const inflight = loading.get(modelId);
  if (inflight) return inflight;
  const task: Promise<LoadResult> = (async (): Promise<LoadResult> => {
    const epochAtStart = loadEpoch;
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
      // RESET_MODEL_CACHE 在加载途中到达：这份结果是按**旧文件**建的，不能进缓存
      // （否则用户刚导入的新模型会被旧 pipeline 挡住），顺手释放，别让两个 session 并存。
      if (epochAtStart !== loadEpoch) {
        try {
          const disposed = pipe?.dispose?.();
          if (disposed && typeof disposed.then === 'function') void disposed.catch(() => {});
        } catch { /* 已释放/版本无 dispose */ }
        return { error: '模型已重新导入，本次加载作废（下一句会重新加载）' };
      }
      console.log('[translation-worker] pipeline loaded', modelId, (Date.now() - t0) + 'ms');
      return (loadCache[modelId] = { pipe });
    } catch (e: any) {
      console.log('[translation-worker] load-fail', modelId, (Date.now() - t0) + 'ms', e?.message || String(e));
      // T1：与成功路径同口径 —— RESET_MODEL_CACHE 之前发起、之后才失败的加载，其错误是
      // **旧文件**的结论，不能写进新缓存（error 是永久记忆化的，只有下一次 RESET 才解除）：
      // 否则"导入新模型后一句都不翻，必须再导入一次/重启"。
      if (epochAtStart !== loadEpoch) {
        return { error: '模型已重新导入，本次加载作废（下一句会重新加载）' };
      }
      // 加载失败（文件在但坏了/不兼容）保持记忆化：不记忆化的话每句都会重跑一遍
      // 216MB 的模型加载，直接拖垮机器。修好模型后由 RESET_MODEL_CACHE 解除。
      return (loadCache[modelId] = { error: e?.message || String(e) });
    }
  })().finally(() => {
    // 只有"settle"才清 in-flight：超时（job 兜底）到来时它必须还在，否则重投会再加载一次。
    // 仅当没被 RESET 换掉时才删，避免误删后一次加载的记录。
    if (loading.get(modelId) === task) loading.delete(modelId);
  });
  loading.set(modelId, task);
  return task;
}

/**
 * OpenAI 兼容 API 的一次翻译。
 * 超时**必须有界**（AbortController）：调度没改，但新来源要自己保证慢模型不把队列堵死。
 */
async function translateViaApi(text: string, direction: 'auto' | 'zh-en' | 'en-zh',
                               maxNewTokens: number, hold: IgnoreSink): Promise<string | null> {
  if (!apiConfig) throw new Error('API 未配置：请在面板「实时翻译 → 翻译来源」里填地址与模型名');
  const { url, headers, body, ignored } = buildApiRequest(apiConfig, text, direction, maxNewTokens);
  hold.ignored = ignored;   // T5：只写给本条任务
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  let raceTimer: any = null;   // T3：竞速用的定时器也要能清（以前成功请求也白留一个 15s 定时器）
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
        raceTimer = setTimeout(() => reject(new Error(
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
    // F1（隐私）：**绝不打印译文/原文内容** —— 用户按 issue 模板贴控制台输出或录屏 DevTools 时，
    // 语音内容会随日志外泄，而产品承诺"识别内容只在本机"。只留耗时与长度（排障足够定位慢/空）。
    // 真要排查内容，显式打开开关：控制台执行 `globalThis.__easysubDebug = true`。默认关闭。
    console.log('[translation-worker] api done', (Date.now() - t0) + 'ms',
      'chars=' + (out ? out.length : 0), contentForDebug(out));
    // A1：撞到 max_tokens 的响应是**看起来正常的半句译文**，绝不能当成功交付（会落库、还会
    // 被当成该句的定稿）。按可重试失败抛错 → 引擎走既有退避重试，日志里能查到原因。
    if (isTruncatedByLength(payload)) {
      throw new Error(`译文被 token 上限截断（finish_reason=length，max_tokens=${maxNewTokens}）：`
        + '本句将按退避重试；仍反复出现请换支持更长输出的模型');
    }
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
    if (raceTimer) clearTimeout(raceTimer);   // T3
  }
}

/**
 * 调试开关（F1）：只有**显式打开**时才把原文/译文片段带进日志，默认返回空串。
 * 为什么默认关：worker 的 console 会出现在用户的面板/DevTools 里，贴到 issue 就等于公开
 * 语音内容；排障通常只看耗时与长度就够。用法：`globalThis.__easysubDebug = true`。
 */
function contentForDebug(text: any, limit = 80): string {
  try {
    const g: any = globalThis as any;
    if (!g.__easysubDebug) return '';
    return JSON.stringify(text ?? '').slice(0, limit);
  } catch {
    return '';
  }
}

async function translate(text: string, direction: 'auto' | 'zh-en' | 'en-zh',
                         maxNewTokens = translateTokenBudget(text),
                         hold: IgnoreSink = { ignored: [] }): Promise<string | null> {
  if (source === 'api') return translateViaApi(text, direction, maxNewTokens, hold);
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
  // F1：只打耗时/预算/输入长度，**不打识别原文**（原文进日志 = 语音内容外泄，见 contentForDebug）。
  console.log('[translation-worker] gen done', (Date.now() - t0) + 'ms', 'max_tokens=' + maxNewTokens,
    'in_chars=' + String(text ?? '').length, contentForDebug(text, 40));
  // A1③：内置模型路径**拿不到截断信号**（transformers.js v3 的结果只有 translation_text，
  // 没有 finish_reason），所以这条路径只能靠调用方给的 token 预算兜底（见 translateTokenBudget）。
  // 若将来输出里带上截断标志，必须在这里同样抛错重试，而不是把半句当成功返回。
  // 坑：v3 TranslationPipeline 输出字段是 `translation_text`（不是 Text2Text 的 `generated_text`），
  // 之前只读 generated_text 恒为 undefined → 译文恒空 → 被误判成"模型不可用"。
  const first = (Array.isArray(out) ? out[0] : out) as any;
  const result = first?.translation_text ?? first?.generated_text ?? '';
  // F1：同样只留长度，不打译文内容。
  console.log('[translation-worker] result', 'chars=' + String(result ?? '').length, contentForDebug(result, 120));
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
//: 导出只为让测试能比对「引擎看门狗必须更晚放弃」这条不变式（tests/translate-api.test.mjs 的 T2）。
export const TRANSLATE_JOB_TIMEOUT_MS = 60000;

self.onmessage = (e: MessageEvent) => {
  const msg = e.data || {};
  // 模型（重新）导入后由宿主转发：清掉失败/缺模的加载缓存，让下一句直接用上新模型，
  // 正在运行的会话无需重启。成功的 pipeline 缓存也可安全清除——下次按需重载。
  if (msg.type === 'RESET_MODEL_CACHE') {
    // 先递增代次：在途的加载完成时会发现自己已作废并自行 dispose（见 getPipeline），
    // 不会把按旧文件建好的 pipeline 写回缓存。
    loadEpoch++;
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
    // in-flight 记录同样清掉：下次翻译要按**新导入的文件**重新加载。旧那条加载自己
    // 会在 settle 时按代次作废并 dispose（见上面 loadEpoch 判断），不会重复进缓存。
    loading.clear();
    setupError = null;
    return;
  }
  if (msg.type === 'TRANSLATION_CONFIG') {
    // 面板里的「翻译来源」+ API 三项（地址/模型/Key）+ 用户自定义 Headers/请求体字段。
    // 会话开始时随 setTranslationLive 一起下发；不改任何队列语义。
    source = msg.source === 'api' ? 'api' : 'builtin';
    // T9：切来源/切配置后，"上一次内置模式"的缺模型诊断（键表快照）已经不代表当前状态，
    // 别让它随下一次回包带给引擎（面板/日志里会看到不相关的模型信息）。
    lastNoModelDebug = null;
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
  // gen：offscreen 会话代次，原样回传供回包对账（挡跨会话撞号回包）。
  const gen = msg.gen;
  workChain = workChain.then(async () => {
    let timeoutTimer: any = null;
    // T5：ignored 按任务独占（内置模型路径不会写它，因此天然是空数组，不会吃上一条 API 的残留）
    const hold: IgnoreSink = { ignored: [] };
    try {
      const reqText = String(msg.text ?? '');
      // T6：`??` 只挡 null/undefined，`maxNewTokens: 0` 会穿透成 `max_new_tokens: 0`（恒空输出，
      // 整句重试到放弃）；与 API 路径的 `Math.max(1, …)` 兜底保持同一口径。
      const requested = Math.floor(Number(msg.maxNewTokens));
      const budget = Number.isFinite(requested) && requested > 0
        ? requested
        : translateTokenBudget(reqText);
      const text = await Promise.race([
        // 引擎（pumpTranslate）总会带 maxNewTokens；这里再按输入长度兜一次，别回落到写死的 128
        // 导致长句译文被截断（A1）。「测试翻译」显式带 24，优先用它。
        translate(reqText, msg.direction || 'auto', budget, hold),
        new Promise<never>((_resolve, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new Error(`翻译处理超时（>${Math.round(TRANSLATE_JOB_TIMEOUT_MS / 1000)} 秒）：模型加载或推理卡住`)),
            TRANSLATE_JOB_TIMEOUT_MS,
          );
        }),
      ]);
      postMessage({
        type: 'TRANSLATION', id, kind, seq, gen,
        text, ok: text != null,
        reason: text == null ? 'no-model' : null,
        error: null,
        test: msg.test,
        debug: text == null ? lastNoModelDebug : null,
        ignored: hold.ignored,
      });
    } catch (err: any) {
      postMessage({ type: 'TRANSLATION', id, kind, seq, gen, text: null, ok: false, reason: 'error', error: err?.message || String(err), test: msg.test, ignored: hold.ignored });
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }).catch(() => { /* 单条失败不能断掉后续队列 */ });
};
