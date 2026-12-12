// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 识别引擎（宿主无关）：把 WASM 识别、标点恢复、离线翻译、音频采集、延迟/电平测量
// 全部收敛到这一个类里，**不依赖任何 chrome.* API**。
//
// 存在意义：同一套逻辑要同时跑在 MV3 扩展的 offscreen 文档（offscreen.ts，薄适配层）
// 与纯 Web 单页（web/main.ts）中。宿主只需提供两件东西：
//   ① resolveUrl —— 把 'wasm/xxx.js' 这类相对路径解析成该宿主可加载的 URL
//      （扩展=chrome.runtime.getURL，Web=相对于页面路径的原样值）；
//   ② sink —— 接收出站消息。这里的消息体与扩展既有的 FW_CT / FW_POP 协议**逐字段一致**，
//      于是 offscreen.ts 只做端口转发、web/main.ts 直接把同一份 payload 喂给共享叠层。
//
// 代价与纪律：本文件是"宿主无关"的边界，任何新功能若必须碰 chrome.*，请加在宿主侧
// （offscreen.ts / web/main.ts），不要在这里开洞，否则 Web 版会跟着一起烂。
import { Pipeline, JobStatus } from './pipeline';
import { tSync } from './i18n';
import { addPunctuation, normalizeSentenceCase } from './punctuator';
import { resample } from './audio-processor';
import { getModelFile } from './model-db';
import { probeBundledResource } from './platform';
import { translateTokenBudget, type TranslateApiSettings } from './translate-api';

//: 在途翻译的兜底上限（毫秒）：超过就放行队列 —— 见 armTranslateWatchdog。
//: 坑：必须**大于** translation-worker 的 TRANSLATE_JOB_TIMEOUT_MS（60 秒）。
//: 曾经的 25 秒只覆盖了 worker 里 15 秒的单次 HTTP 超时，漏算了内置模型首次加载
//: （216MB，冷盘可达数十秒）与 60 秒的 job 兜底 —— 于是引擎先放弃、递增 transGen 并重入队，
//: 同一句在 worker 串行链里再排一条，而两条回包都因 gen 不匹配被丢弃（其中一条本该被采用）。
//: 现在让 worker 的兜底先响：它能回一条明确的失败，引擎按退避正常重试。
//: 导出是为了让测试能断言这条不变式（tests/translate-api.test.mjs 的 T2），别在别处改值。
export const TRANSLATE_WATCHDOG_MS = 75000;
//: 「实时跟句」**不做固定节流**（用户明确要求）：天然节流来自"一次只有一条在途" ——
//: 上一句译文回来才发下一句。快模型自然快、慢模型自然慢，不堆积也不并发压垮服务。

// ---- wasm 脚本动态注入（nomodel 支持）----
// 宿主页面只静态加载 preload.js（仅定义 Module 不拉资源）。三个 wasm 脚本必须等
// IndexedDB 检查完成后再注入：nomodel 包里没有 .data，需要先把用户导入的模型读成
// blob URL 挂到 window.__asrDataUrl，preload.js 的 locateFile 会在加载器求值瞬间
// 同步取用它；若包内自带 .data（full/lite/开发版）则 __asrDataUrl 为空，locateFile
// 走宿主提供的原路径。
const WASM_SCRIPTS = [
  'wasm/sherpa-onnx-wasm-main-asr.js',
  'wasm/sherpa-onnx-asr.js',
  'wasm/sherpa-onnx-punctuation.js',
];

// 识别模型数据文件名（emscripten 的 .data 文件系统映像，包里自带或用户导入到 IndexedDB）
export const ASR_DATA_PATH = 'wasm/sherpa-onnx-wasm-main-asr.data';
export const ASR_DB_KEY = '__asr_wasm_data';
// 模型缺失时的错误标记：宿主据此弹"导入模型"引导而不是报一句看不懂的加载失败
export const ERR_MODEL_MISSING = 'MODEL_MISSING';

// 'helper' = 本机助手（easysub-helper）：PCM 由桌面进程采集后经 ws://127.0.0.1 送入，
// 走 feedMicChunk 同一条注入通道（无 MediaStream、无选择器、无授权框）。见 src/helper.ts。
// 'page' = 页面媒体直采（内容脚本 src/page-audio.ts）：只用于**移动端/无 tabCapture**的场景，
// 从页面 <video>/<audio> 取音频后同样走 feedMicChunk 的注入通道（无 MediaStream）。
export type EngineSource = 'tab' | 'system' | 'mic' | 'helper' | 'page';

// 出站消息出口。两条通道与扩展既有协议同名：display=字幕显示端（页内叠层/悬浮窗），
// panel=控制面板。Web 宿主里两者通常指向同一个页面上的不同区域。
export interface EngineSink {
  log(message: string): void;
  toDisplay(payload: any): void;
  toPanel(payload: any): void;
  // 采集彻底起不来、会话注定空挂时的收敛请求（对应扩展的 FW_STOP）
  requestStop(): void;
}

export interface EngineOptions {
  resolveUrl: (path: string) => string;
  sink: EngineSink;
  // AudioWorklet 出块模式：>0 表示由音频线程每 N 毫秒主动回吐（push），缺省 0 为
  // 主线程定时 flush（pull）。仅当宿主页面可能在后台/被盖住时才传（见 worklet 文件注释）。
  // 扩展侧**必须保持 pull**：offscreen 文档不受节流影响，而"发 flush → 收回包"的因果
  // 关系正是延迟指示的测量口径，push 会让回包与 flush 不再对应、数值失真。
  pushMs?: number;
}

export interface InitOptions {
  source: EngineSource;
  tabId?: number | null;
  /** 已有的 capture streamId（宿主在 STREAM_READY 后补发；多数情况下不带）。 */
  streamId?: string | null;
  lang?: string;
  usePunct?: boolean;
  endpointRule1?: number;
  endpointRule2?: number;
  endpointRule3?: number;
  hotwords?: string[];
  translationEnabled?: boolean;
  translationDirection?: 'auto' | 'zh-en' | 'en-zh';
  translationTiming?: 'stream' | 'final';
  /** 翻译来源与 OpenAI 兼容 API 配置（'builtin' 时忽略其余字段）。 */
  translationApi?: TranslateApiSettings;
  // 宿主预取的屏幕共享音频流（纯 Web 版专用）。getDisplayMedia 需要瞬时用户激活，
  // 而 Web 版的启动链路里隔着模型检查等异步步骤，等走到引擎这步手势已失效，
  // 所以由面板在点击任务内先取流，engine 直接消费。扩展侧不传（offscreen 文档
  // 自己调 getDisplayMedia 没有这个限制）。
  preStream?: MediaStream | null;
}

export interface ReconnectInfo {
  tabId: number | null;
  streamId: string | null;
  source: EngineSource;
}

declare function createOnlineRecognizer(Module: any, config: any): any;

export class AsrEngine {
  private resolveUrl: (path: string) => string;
  private sink: EngineSink;
  // 0 = 主线程定时 flush（扩展）；>0 = 音频线程主动出块（Web，见 EngineOptions.pushMs）
  private pushMs: number;

  private pipeline: Pipeline | null = null;
  private reconnectTabId: number | null = null;
  private reconnectStreamId: string | null = null;
  private reconnectSource: EngineSource = 'tab';
  /** 页面采音首块日志只打一次（诊断用，避免每块刷屏）。 */
  private pageChunkLogged = false;
  private currentLang = 'zh_CN';
  private lastText = '';
  private prevSentence = '';
  private usePunct = true;
  private punctPending = false;
  private lastPunctText = '';
  // 坑：标点延迟回调的代次令牌。INIT 重启或 STOP 停止时递增，在途的 setTimeout(0) 标点
  // 回调触发时发现代次已变就整体丢弃（不写缓存不发消息），防止上一场字幕串进新会话、
  // 或停止后字幕被迟到的标点结果"复活"。
  private punctEpoch = 0;

  // ---- 实时翻译（离线，worker 内跑 transformers.js）----
  // 模型由用户在面板选目录读入 IndexedDB，worker 内重写 fetch 从 IndexedDB 取文件，
  // 全程零网络零权限；翻译推理在独立 worker 线程，不阻塞本线程的音频泵/ASR。
  //
  // —— 调度模型（单 worker 单线程串行 + 优先级队列）——
  // worker 每次只跑一条翻译且按提交顺序返回；这里维护"在途 + 待办"两个槽，
  // 待办是一个按优先级取任务的队列。优先级（用户指定）：
  //   1. FINAL（上一句定稿）——用户体验上最重要：句子说完就该看到完整译文；
  //   2. STREAM（当前句实时中间态）——次之，只保留最新一版（旧中间态无意义）；
  //   3. BACKLOG（以往句的迟到定稿补译）——最末，但绝不丢弃。
  // 旧实现的两个丢译文根因全部由此消除：
  //   ① translateFinal 绕过队列直接 postMessage → final 与在途 stream 回包乱序，
  //      显示端按 seq 路由时定稿被同一句的旧中间态覆盖（"只有后半句"）；
  //   ② transPending 只有一个槽，句完成时未翻的中间态直接被置 null 丢弃。
  private translateWorker: Worker | null = null;
  private translateEnabled = false;
  private translateDirection: 'auto' | 'zh-en' | 'en-zh' = 'auto';
  // 翻译时机：stream=实时跟句（中间态重译）｜final=仅定稿（句完才翻，最省 CPU）
  private translationTiming: 'stream' | 'final' = 'stream';
  /** 翻译来源与 API 配置（worker 内部据此分流；调度完全不知道它的存在）。 */
  private translateApiCfg: TranslateApiSettings | null = null;
  /** 翻译在途看门狗（见 armTranslateWatchdog 的说明）。 */
  private translateWatchdog: any = null;
  /** 上次翻译**出错**的时间：失败只告警、不关门（30 秒节流），见 onTranslationResult。
   *  A9：配置变好时必须清零（resetTranslateBackoff），否则首条错误日志会被 30 秒节流吞掉。 */
  private lastTranslateErrorAt = 0;
  /** 退避/补泵共用的定时器。 */
  private streamThrottleTimer: any = null;
  /**
   * 翻译**失败重试**的退避（用户要求）：第一次等 500ms 再试，之后每次翻倍，上限 30 秒；
   * 成功一次就回到 500ms。退避期间只**保住队列**、不占在途槽 —— 所以看门狗不会误杀，
   * 也不会因为一个连不上的地址把整条链路卡死（上一条修复：失败不再永久关停翻译）。
   */
  private translateBackoffMs = 500;
  private translateNextAttemptAt = 0;
  /**
   * **已交付过定稿**的句号集合（盲审 S2）：backlog 兜底与重投都按"定稿是否真的交付过"判 ——
   * 不能用"有没有中间态译文"来代替（流式半截不算定稿，否则看门狗放弃 final 之后该句
   * **永远没有定稿译文**：显示与落库都缺）。
   */
  private finalDoneBySeq = new Set<number>();
  /** 已耗尽重试次数的句号：不再自动重投，避免确定性失败永久占用在途槽。 */
  private gaveUpFinalBySeq = new Set<number>();
  /**
   * 每个句号**首次失败**的时间（A7）。为什么按时间而不是按次数放弃：快失败（模型还在起、
   * 连接被拒、4xx、网关抖动）每轮只花几毫秒，旧的"4 次"预算约 500+1000+2000ms ≈ 3.5 秒就耗光
   * → 一次几秒的瞬时故障就把该句定稿**永久判死**（此后 requeue 与 translateBacklog 都直接
   * return，整场再没有补译路径）。现在改成"同一句从首次失败起超过 TRANSLATE_GIVE_UP_MS 才放弃"，
   * 次数只作为"极短间隔反复失败"的死循环兜底（远高于旧值 4）。
   * 清理由交付成功 / 放弃 / 会话复位负责（见 onTranslationResult、requeueTranslateJob、
   *  resetTranslationState）。**不能按句龄清理**：快语速下句龄增长远快于 60s 窗口，删掉时钟
   * 等于每次失败都从 now 重新计时，判据会退化成次数上限（A11）。
   */
  private translateFailSinceBySeq = new Map<number, number>();
  /**
   * 已放弃句子的**原文**（A12）。为什么必须另存：`lastFinalTexts` 只留最近约 10 句，语速快时
   * 被放弃的那句（首次失败 60s 后才判死）早已被挤出去 → `recoverGaveUp` 拿不到原文会静默跳过，
   * 而放弃提示里明说了"测试通过会自动补译该句"。清理：交付成功 / 恢复重投 / 会话复位；
   * 容量上限只保留最近若干句（Map 插入顺序即放弃顺序）。
   */
  private gaveUpTextBySeq = new Map<number, string>();
  private static readonly GAVE_UP_TEXT_MAX = 16;
  /** 同一句自首次失败起允许重试的时长（毫秒）。 */
  private static readonly TRANSLATE_GIVE_UP_MS = 60000;
  /** 次数兜底：防止"失败-重投"在极短间隔内死循环（不是主要的放弃判据）。 */
  private static readonly MAX_TRANSLATE_ATTEMPTS = 12;
  private translateWarned = false;
  /** 「被护栏忽略的请求字段」只提示一次，避免每句翻译都刷日志。 */
  private translateIgnoredWarned = false;

  // 当前识别句的序号（从 1 起）。随 SENTENCE_DONE 递增，随每次 TRANSLATE 消息带给 worker，
  // worker 结果原样回传 → 显示端据此把译文路由到"当前句行"还是"上一句行"。
  private sentenceSeq = 1;

  // —— 优先级队列状态 ——
  private inFlight: {
    /** 交给 worker 的通道（协议语义）：backlog 归一化成 final，见 pumpTranslate。 */
    kind: 'final' | 'stream';
    seq: number;
    text: string;
    attempts?: number;
    /**
     * 任务**原始**语义（A4）。为什么必须另存：backlog 为了复用"定稿通道"被归一化成
     * 'final' 发给 worker，而失败重投以前直接拿这个归一化后的 kind 去 requeue → 一句老话
     * 被塞进 final 通道（优先级 1），反复抢占当前句的定稿。重投只认 origin，回包对账仍只认 kind。
     */
    origin: 'final' | 'stream' | 'backlog';
  } | null = null;
  private lastFinalTexts = new Map<number, string>();
  private transQueue: TransJob[] = [];
  private streamSlot: { text: string; seq: number; attempts?: number } | null = null;
  // backlog 上限：极端慢速下最多积压这些句的补译，防内存无界增长。
  private static readonly BACKLOG_MAX = 8;
  // 会话代次：随请求下发给 worker 并原样回传，对账时校验。
  private transGen = 0;

  // —— 延迟测量 ——
  private latEmaMs = 0;
  private lastFlushSentAt = 0;
  private lastLatencySentAt = 0;
  // —— 电平测量 ——
  private levelEnv = 0;
  private lastLevelSentAt = 0;

  private audioCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private captureStream: MediaStream | null = null;
  private fallbackCleanup: (() => void) | null = null;
  private flushTimer: any = null;

  // —— 预取采集流的提前看护（见 adoptCaptureStream 的注释）——
  // adoptedStream = 已经取到手、但还没接到管道上的那条流；adoptedAudioDead = 它的音频轨
  // 在接线前就结束了（"装完就已死"）。接线时由 consumeAdopted 认领并判定。
  private adoptedStream: MediaStream | null = null;
  private adoptedAudioDead = false;
  // 已挂过 ended 监听的轨道。adoptCaptureStream 与 pipeCaptureStream 会走到同一批轨道，
  // 必须幂等，否则同一轨道挂两个监听 → 一次中断上报两条 ERROR。
  private watchedTracks = new WeakSet<MediaStreamTrack>();
  // 当前正在喂管道的音源（tab/system）。文案要按它选：tab 音源的轨道结束=来源结束，
  // 不能报成"系统音频轨中断"。
  private captureSource: EngineSource = 'tab';
  // 已经上报过"来源结束"的流：同一条流只收敛一次（多轨同时 ended 时不重复报）。
  private endedReported = new WeakSet<MediaStream>();

  // 会话代次：INIT/STOP 各递增一次，用于作废在途的异步初始化。
  private sessionEpoch = 0;
  private scriptsReady: Promise<void> | null = null;

  // —— 翻译自测 ——
  private translateTestResolver: ((r: TranslateTestResult) => void) | null = null;
  private translateTestTimer: any = null;
  /** 测试期间由**测试自己创建**的 worker 实例。取消测试时只允许 terminate 它，
   *  不能 terminate 已被会话接管的 worker（否则整场会话永久静默丢译）。 */
  private testWorker: Worker | null = null;
  private testOwnedWorker = false;

  constructor(opts: EngineOptions) {
    this.resolveUrl = opts.resolveUrl;
    this.sink = opts.sink;
    this.pushMs = Math.max(0, Number(opts.pushMs) || 0);
  }

  // 预热：把 IndexedDB 模型读成 blob URL 并注入三个 wasm 脚本。
  // 扩展侧在 offscreen 文档加载时立即调用（与旧实现一致：文档一建就开始加载，
  // 等 INIT 到达时 WASM 往往已就绪）；Web 版在面板加载时调用，但**模型没装时会静默跳过**
  // ——那时注入 wasm 会留下半初始化的 pthread 运行时（见 injectWasmScripts 注释）。
  // 幂等：重复调用共用同一个 Promise（失败会复位，允许重试）。
  preload(): Promise<void> {
    return this.ensureScripts().then(
      () => undefined,
      (e) => {
        if (String(e?.message || e) === ERR_MODEL_MISSING) {
          this.log('识别模型尚未安装，跳过 wasm 预热（点「开始」会引导下载或导入）');
          return;
        }
        // 其它注入错误只是"预热失败"：不阻断页面，等用户点开始时再报一次真实错误。
        this.log('wasm 预热失败（点「开始」时会重试）：' + (e?.message || e));
      },
    );
  }

  // ================= 生命周期 =================

  hasPipeline(): boolean { return !!this.pipeline; }
  // wasm 运行时是否已注入就绪（宿主可用于"模型还没装"的前置提示）
  isRuntimeLoaded(): boolean { return !!(window as any).__wasmReady; }
  getReconnectInfo(): ReconnectInfo {
    return { tabId: this.reconnectTabId, streamId: this.reconnectStreamId, source: this.reconnectSource };
  }
  log(msg: string) {
    console.log('[易字幕 引擎]', msg);
    this.sink.log(msg);
  }

  async init(msg: InitOptions): Promise<void> {
    this.log('收到 INIT');
    this.pageChunkLogged = false;   // 每场重置：页面采音的首块日志只在每场会话打一次
    this.sessionEpoch++;
    const epoch = this.sessionEpoch;
    this.reconnectTabId = msg.tabId ?? null;
    // 扩展的 background 目前不在 INIT 里带 streamId（tab 流由 STREAM_READY 后补），
    // 但保持与旧实现同构：带上就记下来，重连上报时一并还原，免得日后 bg 补发该字段时静默失效。
    this.reconnectStreamId = msg.streamId || null;
    this.reconnectSource = msg.source === 'system' ? 'system'
      : msg.source === 'mic' ? 'mic'
      : msg.source === 'helper' ? 'helper'
      : msg.source === 'page' ? 'page' : 'tab';
    if (msg.lang) this.currentLang = msg.lang;
    this.usePunct = msg.usePunct !== false;

    // 坑（A13）：必须**先**清跨会话的文本状态，再停旧 pipeline —— `pipeline.stop()` 会同步回调
    // `onTextChanged('')`，而 handleTextChanged 在 usePunct 分支用 `this.lastPunctText || text`
    // 兜底：上一场的 lastPunctText 还在时，这句空文本会把**上一场最后一句**重新广播给显示端
    // （复用 engine 的 Web 宿主上表现为新会话开头闪一下旧字幕）。
    this.lastText = '';
    this.prevSentence = '';
    this.lastPunctText = '';

    this.stopAudio();
    this.pipeline?.stop();
    this.pipeline = null;

    // 停完之后再作废标点回调：stop() 会同步调度一条 onTextChanged('') 的标点任务，此刻递增代次
    // 能让它（以及上一场遗留的回调）在真正执行时被丢弃 —— 新会话不会因此发出多余的空字幕。
    this.punctPending = false;
    this.punctEpoch++;

    this.translateEnabled = msg.translationEnabled === true;
    this.translateDirection = msg.translationDirection === 'zh-en' || msg.translationDirection === 'en-zh'
      ? msg.translationDirection : 'auto';
    this.translationTiming = msg.translationTiming === 'final' ? 'final' : 'stream';
    // 翻译来源（内置离线模型 / 用户自己的 OpenAI 兼容 API）随会话配置下发；改动它不影响
    // 任何调度逻辑：worker 内部按 source 分流，TRANSLATE/TRANSLATION 协议完全一致。
    this.translateApiCfg = msg.translationApi ?? null;
    if (this.translateEnabled) this.ensureTranslateWorker();
    this.sendTranslateConfig();
    this.resetTranslationState();

    // 测量类指标同样按场清零（文本状态已在上面的 stop 之前清掉，见 A13 的注释）
    this.latEmaMs = 0;
    this.lastFlushSentAt = 0;
    this.lastLatencySentAt = 0;
    this.levelEnv = 0;
    this.lastLevelSentAt = 0;

    this.pipeline = new Pipeline({
      onTextChanged: (text) => this.handleTextChanged(text),
      onSentenceDone: (text) => this.handleSentenceDone(text),
      onStatusChanged: (status) => {
        this.sink.toPanel({ type: 'STATUS_CHANGED', status: JobStatus[status] });
      },
      onError: (err) => {
        this.log('错误: ' + err.message);
        try { this.pipeline?.stop(); } catch (e) { this.log('stop 异常: ' + e); }
        this.sink.toPanel({ type: 'ERROR', message: err.message });
      },
    });

    // A14：preStream 必须在 try 之外声明 —— 异常出口（下面的 catch）要能释放"已经取到、
    // 但还没接上管道"的采集流；否则失败后屏幕共享/麦克风指示灯常亮、页面还在采集。
    let preStream: MediaStream | null = null;
    try {
      // system 模式：先弹选择器拿权限、拿到音频，再加载模型——用户不必对着
      // "已运行却没字幕"干等模型加载完才见弹窗，取消选择时也不会白加载一遍模型。
      // mic 模式音频由宿主采集后 feedMicChunk 送入，无需预拿。
      const needLoadModel = !(window as any).__wasmReady
        || !(window as any).__recognizer
        || (this.usePunct && !(window as any).__punctuator);
      if (this.reconnectSource === 'system') {
        if (msg.preStream) {
          // 宿主已在用户手势内取好流（Web 版）：直接用它，跳过选择器
          preStream = msg.preStream;
        } else {
          this.sendStatus('pickingScreen');
          try {
            preStream = await this.acquireSystemAudioStream();
          } catch (e: any) {
            // A18：这条 INIT 若已被 STOP/新 INIT 作废，就**不能**再发 ERROR / requestStop ——
            // 两个宿主都把 ERROR 收敛成"停止整场会话"，会把刚起来的新会话误杀。
            if (epoch !== this.sessionEpoch) return;
            this.log('系统音频捕获失败或已取消: ' + (e?.message || e));
            const cancelled = e?.name === 'NotAllowedError' || e?.name === 'AbortError';
            this.sink.toPanel({
              type: 'ERROR',
              message: cancelled ? tSync(this.currentLang, 'pickerCancelled') : `系统音频捕获失败: ${e?.message || e}`,
            });
            this.sink.requestStop();
            return;
          }
        }
        if (epoch !== this.sessionEpoch) {
          preStream.getTracks().forEach((t) => t.stop());
          return;
        }
      }
      if (needLoadModel) this.sendStatus('loadingModel');
      await this.waitForWasm(epoch);
      // A15：waitForWasm 可能等几十秒（216MB 模型、冷盘），期间用户可能已经 STOP 或重新 INIT。
      // 不校验代次就去 free/重建**共享**的 `window.__recognizer`，会把新会话正在用的识别器拆掉
      // （表现为新会话"识别中但永远没字幕"）。这里与下面 pipeline.start 前的那处校验同口径。
      if (epoch !== this.sessionEpoch) {
        preStream?.getTracks().forEach((t) => t.stop());
        return;
      }
      // 识别器配置指纹：端点阈值与热词都在 createOnlineRecognizer 时一次性烘焙进 WASM
      // 配置，运行时改不了。扩展侧靠"停止即销毁 offscreen 文档"天然拿到新配置；纯 Web 版
      // 页面常驻不销毁，若只看"有没有 recognizer"，用户第二场会话起改了阈值/热词会**永不生效**
      // （看起来像功能坏了）。这里比对指纹，变了就把旧识别器 free 掉再按新配置重建。
      //
      // 为什么 free+create 是安全的（与文件顶部"WASM 无法二次加载模型"的警告不冲突）：
      // 那条警告针对的是①重新求值 wasm 加载器、②同时存在两个识别器（模型经 .data 常驻
      // MEMFS，两份推理会话会让内存峰值翻倍）。同一 Module 内先销毁再新建走的是
      // SherpaOnnxDestroyOnlineRecognizer → SherpaOnnxCreateOnlineRecognizer 的正常
      // 生命周期，模型映像仍只有一份。此刻上一场的 pipeline 已在 init 开头 stop（流已 free），
      // 本场 pipeline 尚未 start，不存在活着的流引用旧句柄。
      const recCfgKey = JSON.stringify([
        msg.endpointRule1 ?? null, msg.endpointRule2 ?? null, msg.endpointRule3 ?? null,
        Array.isArray(msg.hotwords) && msg.hotwords.length ? msg.hotwords : null,
      ]);
      // 指纹为空（null：页面被别的实例建过、热重载后的旧识别器…）一律视为"配置不可信" →
      // 按需要重建，别拿一个不知道用哪套阈值/热词建的识别器继续跑（A15）。
      if ((window as any).__recognizer && recognizerCfgKey !== recCfgKey) {
        this.log('识别配置已变更，重建识别器');
        try {
          (window as any).__recognizer.free?.();
        } catch (e) {
          this.log('释放旧识别器失败（继续重建）: ' + e);
        }
        (window as any).__recognizer = null;
      }
      if (!(window as any).__recognizer) {
        this.createRecognizer(msg);
        recognizerCfgKey = recCfgKey;
      }
      if (this.usePunct && !(window as any).__punctuator) {
        try {
          (window as any).__punctuator = new (window as any).OfflinePunctuation({
            model: { ctTransformer: 'model.punct.int8.onnx', numThreads: 1, provider: 'cpu' }
          }, (window as any).Module);
        } catch (e) {
          this.log('标点模型初始化失败: ' + e);
        }
      }
      // 注（A22）：这里**不需要**再校验代次 —— 从上面 waitForWasm 之后到 pipeline.start 之间
      // 只有同步的 wasm 调用（createRecognizer / OfflinePunctuation），STOP/INIT 插不进来。
      // 真正的守卫是 waitForWasm 之后那一处，以及下面 system 分支里消费 preStream 之前那一处。
      this.sendStatus(this.reconnectSource === 'system' ? '' : 'waiting');
      await this.pipeline!.start();
      // 坑：capture streamId 有效期很短，必须在消费前一刻才签发。此刻 WASM/模型已就绪，
      // 向宿主要一个全新的 streamId 并立即开流。旧实现"启动时预签发、模型加载完才消费"，
      // 时间窗一长就会报 "Error starting tab capture"。
      if (this.reconnectSource === 'tab') {
        this.sink.toPanel({ type: 'REQUEST_STREAM', tabId: this.reconnectTabId, source: 'tab' });
      } else if (this.reconnectSource === 'system') {
        if (!preStream || epoch !== this.sessionEpoch) {
          preStream?.getTracks().forEach((t) => t.stop());
          return;
        }
        try {
          await this.pipeCaptureStream(preStream, 'system');
          preStream = null;   // A14：所有权已交给管道，异常出口不要再停这条流
        } catch (e: any) {
          this.log('系统音频接入管道失败: ' + (e?.message || e));
          // ?.：preStream 在成功分支会被置空（所有权移交），这里的窄化 TS 拿不到；语义不变
          preStream?.getTracks().forEach((t) => t.stop());
          // A18（同一类遗漏出口）：pipeCaptureStream 内部有 await（AudioWorklet addModule 等），
          // 失败时这条 INIT 可能已被作废 —— 再发 ERROR/requestStop 会把新会话收敛掉。
          if (epoch !== this.sessionEpoch) return;
          this.sink.toPanel({ type: 'ERROR', message: `系统音频接入失败: ${e?.message || e}` });
          this.sink.requestStop();
        }
      }
      // mic：什么都不做——宿主采集的 PCM 会以 feedMicChunk 持续流入
    } catch (e: any) {
      // 坑：模型缺失（MODEL_MISSING）是**预期内的用户态**，不是故障——面板本应先弹引导
      // 拦下，但测试翻译等路径会绕过那道门卫。这里必须换成可读文案，否则用户看到的是
      // 「Pipeline启动失败: MODEL_MISSING」这种内部标记（既不像错误也不给下一步）。
      // A14：失败出口统一释放采集流（成功路径已把 preStream 置空，pipeCaptureStream 的
      // 自身失败分支也已停过一次 —— stop() 幂等，重复调用无害）。
      try { preStream?.getTracks().forEach((t) => t.stop()); } catch { /* 流已结束 */ }
      // A18（与成功路径的三处校验同口径）：被作废的旧 INIT 失败时不得发 ERROR/requestStop，
      // 否则会把新会话收敛掉。只留一行日志，便于排查"异常但没收敛"的原因。
      if (epoch !== this.sessionEpoch) {
        this.log('INIT 异常但会话已换代，忽略（不收敛）: ' + (e?.message || e));
        return;
      }
      const raw = e?.message || String(e);
      const desc = raw === ERR_MODEL_MISSING
        ? tSync(this.currentLang, 'asrModelMissingRuntime')
        : await this.describeWasmException(e);
      this.log('INIT 异常: ' + desc);
      this.sink.toPanel({ type: 'ERROR', message: `Pipeline启动失败: ${desc}` });
      // 会话注定跑不起来：请求宿主收敛，别把界面停在"识别中"（幽灵会话）
      if (raw === ERR_MODEL_MISSING) this.sink.requestStop();
    }
  }

  stop() {
    this.log('收到 STOP');
    this.sessionEpoch++;
    this.reconnectTabId = null;
    this.reconnectStreamId = null;
    // A19：先清文本状态再停 pipeline —— `pipeline.stop()` 会同步回调 `onTextChanged('')`，而
    // handleTextChanged 在 usePunct 分支用 `lastPunctText || text` 兜底：不先清掉，这句空文本
    // 会把旧字幕再广播一遍（与 init 的 A13 同口径）。
    this.lastText = '';
    this.prevSentence = '';
    this.lastPunctText = '';
    this.stopAudio();
    this.destroyTranslateWorker();
    this.translateEnabled = false;
    // 坑（OF1）：stop() 里的 free() 抛错时不能连"清引用"一起跳过 —— 否则 hasPipeline()
    // 仍为 true，offscreen 端口重连时会把已停会话当运行中复活（幽灵会话）。
    // 本次只改 stop() 这一处；init() 里的同型语句不在范围内。
    try { this.pipeline?.stop(); } finally { this.pipeline = null; }
    // 坑：停止同样要作废在途的标点延迟回调，否则迟到的标点结果会把已清空的
    // 字幕重新写回缓存并推给显示端，表现为"点了停止字幕又复活"。
    this.punctPending = false;
    this.punctEpoch++;
    this.levelEnv = 0;
    this.lastLevelSentAt = 0;
  }

  setPunctuation(enabled: boolean) {
    this.usePunct = enabled !== false;
    this.log('标点功能: ' + (this.usePunct ? '开' : '关'));
    // 会话中从关到开：标点模型只在 init 时按当时的开关创建，这里不补建的话会静默退到
    // 规则标点（punctuator.ts 的兜底），效果与"标点已开"的预期不一致且没有任何提示。
    // 补建失败只记日志：规则标点仍可用，不阻断识别。
    if (this.usePunct && !(window as any).__punctuator && (window as any).Module) {
      try {
        (window as any).__punctuator = new (window as any).OfflinePunctuation({
          model: { ctTransformer: 'model.punct.int8.onnx', numThreads: 1, provider: 'cpu' },
        }, (window as any).Module);
        this.log('标点模型已就绪（会话中开启）');
      } catch (e) {
        this.log('标点模型初始化失败，暂时使用规则标点: ' + e);
      }
    }
  }

  // 端点阈值只在建 recognizer 时一次性烘焙，运行时改不了；此处仅记录日志
  logEndpoint(rule1: number, rule2: number, rule3: number) {
    this.log(`端点阈值 saved: ${rule1}/${rule2}/${rule3} (重启生效)`);
  }

  resendCurrentText() {
    if (this.lastText || this.prevSentence) {
      // A20：显示层平时渲染的是**带标点**的文本（lastPunctText），重发也要同口径，
      // 否则浮窗重连后会从"带标点版"退回"无标点版"，看起来像标点突然失效。
      const display = displayCase(this.lastPunctText || this.lastText);
      // 带上当前已完成句号：浮窗因 SW 回收重载后 lastDoneSeq 归零，需要靠这条
      // RESEND 把显示端与引擎的序号重新对齐，否则新句流式译文会被丢弃/错挂。
      this.sink.toDisplay({
        type: 'OVERLAY_TEXT', prev: this.prevSentence, current: display,
        seq: Math.max(0, this.sentenceSeq - 1),
      });
      this.sink.toDisplay({ type: 'TEXT_CHANGED', text: display });
      this.sink.toPanel({ type: 'TEXT_CHANGED', text: display });
    }
  }

  // ================= 识别结果处理 =================

  private handleTextChanged(text: string) {
    this.lastText = text;
    if (this.usePunct) {
      const display = displayCase(this.lastPunctText || text);
      this.sink.toDisplay({ type: 'TEXT_CHANGED', text: display });
      this.sink.toPanel({ type: 'TEXT_CHANGED', text: display });
      this.sink.toDisplay({ type: 'OVERLAY_TEXT', prev: this.prevSentence, current: display });
      if (!this.punctPending) {
        // ponytail: setTimeout(0) 推迟标点推理，避免同步阻塞 audio pump 丢帧
        this.punctPending = true;
        const epoch = this.punctEpoch;
        setTimeout(() => {
          if (epoch !== this.punctEpoch) return;
          this.punctPending = false;
          this.lastPunctText = displayCase(addPunctuation(this.lastText));
          this.sink.toDisplay({ type: 'OVERLAY_TEXT', prev: this.prevSentence, current: this.lastPunctText });
          this.sink.toDisplay({ type: 'TEXT_CHANGED', text: this.lastPunctText });
          this.sink.toPanel({ type: 'TEXT_CHANGED', text: this.lastPunctText });
          // 坑（实测"实时译文反复横跳"根因）：流式翻译必须喂带标点的文本。
          // opus-mt 对无标点的长串中文输出极不稳定——同一句每次前缀增长后重翻，
          // 时而只翻第一分句、时而多翻、措辞漂移，屏幕上来回跳；带标点输入
          // 结构清晰、输出稳定得多（定稿路径一直用带标点文本，效果对比明显）。
          this.translateStream(this.lastPunctText);
        }, 0);
      }
    } else {
      const display = displayCase(text);
      this.sink.toDisplay({ type: 'OVERLAY_TEXT', prev: this.prevSentence, current: display });
      this.sink.toDisplay({ type: 'TEXT_CHANGED', text: display });
      this.sink.toPanel({ type: 'TEXT_CHANGED', text: display });
      this.translateStream(text);
    }
  }

  private handleSentenceDone(text: string) {
    // ponytail: addPunctuation 同步调 CT-Transformer 模型推理，会阻塞主线程；
    // AudioWorklet 在音频线程持续缓冲，解阻塞后 pipeline 处理积压帧
    this.prevSentence = this.usePunct ? displayCase(addPunctuation(text)) : displayCase(text);
    this.lastText = '';
    this.lastPunctText = '';
    const seq = this.sentenceSeq;
    // 坑（丢译文修复）：上一句（seq-1）若已有流式译文但定稿任务还没轮到跑，
    // 旧实现会因"中间态过期"把它整个丢掉，且不再补翻——该句译文永久丢失。
    // 现在把它的"最终文本"以最低优先级（backlog）排队补翻。
    if (seq - 1 >= 1 && !this.finalDoneBySeq.has(seq - 1)) {
      // 判据是**定稿是否交付过**（流式中间态不算定稿，否则会把兜底抑制掉 —— 盲审 S2）
      const prevFinal = this.lastFinalTexts.get(seq - 1);
      // 恢复原样（用户要求"调度完全一致"）：这里就是**先补 backlog**，与加此功能之前逐字相同。
      // （盲审提过"backlog 可能抢占当前句 final"，但那属于原有设计的取舍，不由我改。）
      if (prevFinal) this.translateBacklog(seq - 1, prevFinal);
    }
    this.lastFinalTexts.set(seq, this.prevSentence);
    for (const k of this.lastFinalTexts.keys()) {
      if (k < seq - AsrEngine.BACKLOG_MAX - 2) this.lastFinalTexts.delete(k);
    }
    // C-2：finalDoneBySeq 必须按**同一个窗口**裁剪（以前只增不减，~50B/句无界增长）。
    // 语义核对（为什么不会因此多补出旧句）：被裁掉的 seq 早已超出可补投窗口 ——
    //   · translateBacklog 的两处调用点传的都是窗口内的句子（本函数传 lastFinalTexts 里的
    //     上一句；setTranslateApiSettings 传当前 prevSentence）；
    //   · "待补"账本（gaveUpTextBySeq / gaveUpFinalBySeq）自己有容量上限，且
    //     rememberMissedSentence 只由当前句/队列里的任务触发。
    // 所以 `finalDoneBySeq.has(seq)` 对旧 seq 不再早退，不会改变行为（那句本来就补不到）。
    for (const k of this.finalDoneBySeq) {
      if (k < seq - AsrEngine.BACKLOG_MAX - 2) this.finalDoneBySeq.delete(k);
    }
    this.sink.toDisplay({ type: 'OVERLAY_TEXT', prev: this.prevSentence, current: '' });
    this.sink.toDisplay({ type: 'SENTENCE_DONE', text: this.prevSentence, isFinal: true, seq });
    this.sink.toPanel({ type: 'SENTENCE_DONE', text: this.prevSentence, seq });
    this.translateFinal(this.prevSentence);
    this.sentenceSeq = seq + 1;
  }

  // ================= 翻译 =================

  private createTranslateWorker() {
    this.translateWorker = new Worker(this.resolveUrl('translation-worker.js'));
    // worker 脚本本身加载失败（部署漏文件/MIME 错/模块求值期抛错）时不会有人回包：
    // 在途任务永远挂着、队列持续堆积、用户只看到"开了翻译却永远没译文"且没有任何提示。
    // 这里必须**放弃本场翻译**而不是重试：脚本加载失败时 postMessage 无人接收、也不会
    // 再触发 onerror，重试只会让 inFlight 再次卡住；translateWarned 这个一次性告警门
    // 正好用来止住后续入队（导入翻译模型时会经 notifyTranslationModelImported 复位）。
    this.translateWorker.onerror = (e: any) => {
      this.inFlight = null;
      this.transQueue.length = 0;
      this.streamSlot = null;
      this.finishTranslateTest({ ok: false, error: 'worker-error' });
      if (!this.translateWarned) {
        this.translateWarned = true;
        this.log('翻译不可用：翻译 worker 加载/运行失败（' + (e?.message || e?.filename || '未知错误') +
          '）。请检查 translation-worker.js 是否随构建一起部署。');
      }
    };
    this.translateWorker.onmessageerror = () => this.handleWorkerMessageError();
    this.translateWorker.onmessage = (e) => this.handleWorkerMessage(e.data || {}, e.target);
  }

  /**
   * worker 回包解析失败（onmessageerror）。**这条回包已经丢了，但在途任务不能跟着蒸发**（A21）：
   * 旧实现只把 `inFlight` 清成 null —— 既不重投也不泵，该句的译文就永久丢失（要等 75s 看门狗
   * 才轮到下一条，而且是靠"放弃并重投"的路径）；这里按 **origin** 原样重投并立刻放行队列。
   */
  private handleWorkerMessageError() {
    this.log('翻译 worker 消息解析失败（已跳过该条，任务将重投）');
    const abandoned = this.inFlight;
    this.inFlight = null;
    this.clearTranslateWatchdog();
    if (abandoned) {
      this.requeueTranslateJob(abandoned.origin, abandoned.seq, abandoned.text, abandoned.attempts ?? 0);
    }
    this.pumpTranslate();
  }

  /**
   * 处理一条 worker 回包（从 onmessage 抽出来只为**可测**：用例要验证"这条回包该不该被采用"）。
   * `from` = 事件源（生产里就是 e.target）；不传视为"来自当前 worker"（用例直接调用时的用法）。
   * 三道门顺序不能动：类型 → 测试回包 → 来源→ seq+gen+kind 对账（见下面注释）。
   */
  private handleWorkerMessage(m: any, from?: any) {
    if (m.type !== 'TRANSLATION') return;
    // 来源校验放在**最前面**（A21）：worker 重建/换实例后，旧实例的迟到回包既不能动新实例的
    // 在途记账，也不能结算新实例的「测试翻译」（以前测试回包走在这道门之前，旧 worker 的
    // 迟到测试结果会把正在跑的新测试提前结算掉）。
    if (from !== undefined && from !== this.translateWorker) return;
    if (m.test) {
      this.finishTranslateTest({
        ok: !!m.ok && !!m.text,
        text: m.text || '',
        error: m.reason === 'no-model' ? 'no-model' : (m.error || ''),
        debug: m.debug,
      });
      return;
    }
    // 坑：回包按 seq + 会话代次对账。实测发现 opus-mt 的 tokenizer/生成会对文本做
    // 规范化改写（大小写/标点/空格），按 text 全等比对会让几乎所有回包对不上号而被
    // 整体丢弃（表现为一条译文都出不来）。worker 原样回传 seq/gen：串行单在途下，
    // 同 seq 的回包只可能来自当前请求；gen 挡住跨会话的撞号回包。
    if (this.inFlight && m.seq === this.inFlight.seq && m.gen === this.transGen
        // 盲审 major：只看 seq+gen 时，看门狗放行后新提交的 final 会被**旧的 stream 回包**
        // 撞上（同句同代次）→ 半截流式译文被当定稿交付并永久落库。kind 也要对上。
        && (m.kind ?? 'final') === this.inFlight.kind) {
      const done = this.inFlight;
      this.inFlight = null;
      this.clearTranslateWatchdog();
      this.onTranslationResult(done, m);
    } else if (this.inFlight) {
      this.log(`[译] 回包对不上号：在途 seq=${this.inFlight.seq}/${this.inFlight.kind}，回包 seq=${m.seq}/${m.kind}，丢弃`);
    }
    this.pumpTranslate();
  }

  // 一条翻译请求完成：按优先级语义交付结果。
  //   - FINAL：定稿译文立即下发并记进 finalDoneBySeq（SENTENCE_DONE 之后显示端都在等它）；
  //   - STREAM：中间态译文只在"该句尚未定稿"时下发，且绝不覆盖更优的定稿；
  //   - BACKLOG：以往句的补译定稿，下发 + 记进 finalDoneBySeq，顺序无所谓。
  private onTranslationResult(job: { kind: 'final' | 'stream'; seq: number; text: string; attempts?: number;
                                     origin: 'final' | 'stream' | 'backlog' }, m: any) {
    if (Array.isArray(m.ignored) && m.ignored.length && !this.translateIgnoredWarned) {
      this.translateIgnoredWarned = true;
      this.log(`翻译 API 请求字段被忽略（messages/stream 固定不可覆盖）: ${m.ignored.join(', ')}`);
    }
    if (m.ok && m.text) {
      // 成功一次就把退避复位（用户要求：成功回到 500ms）
      this.translateBackoffMs = 500;
      this.translateNextAttemptAt = 0;
      this.translateFailSinceBySeq.delete(job.seq);   // A7：这句已经有了译文，失败时钟作废
      this.gaveUpTextBySeq.delete(job.seq);           // A12：已经交付，留存的原文也不再需要
      const text = m.text;
      if (job.kind === 'stream') {
        if (job.seq === this.sentenceSeq) this.sink.toDisplay({ type: 'TRANSLATION', text, seq: job.seq });
      } else {
        this.sink.toDisplay({ type: 'TRANSLATION_FINAL', text, seq: job.seq });
        this.sink.toPanel({ type: 'TRANSLATION_FINAL', text, seq: job.seq });
        this.finalDoneBySeq.add(job.seq);   // 只有这里标记"定稿已交付"（见字段说明）
      }
      // 不打印译文内容：跟句模式下每秒数条，既会把 500 条日志环形缓冲冲空（用户真正
      // 要查的"翻译出错/缺模型"被挤掉），也会把用户语音内容镜像进 storage.session。
      // 流式交付完全不打日志；定稿只留序号，排障足够。
      if (job.kind !== 'stream') this.log(`[译] 定稿已交付 seq=${job.seq}`);
    } else if (m.reason === 'no-model') {
      // A23：缺模型是"永久态"，但**不能把句子一起丢掉**：以前这个分支只立告警门（m.error 为 null，
      // 走不到下面的 requeue），而三条入队路径又都带 `|| translateWarned` 早退 —— 用户导入模型后，
      // 缺模型期间说完的句子永远补不回来（面板历史缺行、导出 SRT/TXT 缺行）。
      // 现在按"放弃"同口径记账，`recoverGaveUp()` 会在模型导入/配置变更后把它们重新排队；
      // `translateWarned` 只负责日志去重与"不再往 worker 送"（见 pumpTranslate）。
      this.rememberMissedSentence(job.seq, job.text);
      if (!this.translateWarned) {
        this.translateWarned = true;
        // 保留发布页地址：用户没有其它自助恢复途径，日志是唯一告知渠道（扩展侧原文如此）
        this.log('翻译不可用：未检测到翻译模型。请在面板"实时翻译"中点击"选择模型"安装官方模型包（github.com/easysub-org/easysub/releases）');
      }
    } else if (m.error) {
      // 坑（盲审 blocker，也是用户"用一会就挂了"的元凶之一）：以前**任何一次**失败都把
      // `translateWarned` 永久立起 → 一次 429/超时/CORS/格式错就把**整场会话**的翻译关停，
      // 而唯一线索是一行默认折叠的日志（扩展版点开始后 popup 已关闭，用户看不到）。
      // 现在只有"缺模型"（上面那支，真永久态）才关门；请求类失败**只告警、继续重试**，
      // 并做 30 秒节流防刷屏。
      const now = Date.now();
      // 盲审 S1（major）：**失败的 job 必须重新入队**。以前这里只设退避窗口、把 job 丢掉，
      // 于是"重试"只对**之后新产生**的任务生效 —— 该句最多靠下一句的 backlog 兜一次，
      // 再失败就永久丢失译文（显示少一句、导出 SRT/TXT 少一行，且没有任何提示）。
      // 用 **origin**（原始语义）重投，不能用 job.kind：backlog 为了走定稿通道被归一化成
      // 'final'，拿它重投就等于把一句老话升级成最高优先级的定稿，反复抢占当前句（A4）。
      this.requeueTranslateJob(job.origin, job.seq, job.text, job.attempts ?? 0);
      // 指数退避（用户要求）：500ms → 1s → 2s … 上限 30s；失败期间的新提交都会等到窗口打开。
      this.translateNextAttemptAt = now + this.translateBackoffMs;
      this.translateBackoffMs = Math.min(this.translateBackoffMs * 2, 30000);
      if (!this.streamThrottleTimer) {
        this.streamThrottleTimer = setTimeout(() => {
          this.streamThrottleTimer = null;
          this.pumpTranslate();
        }, Math.max(0, this.translateNextAttemptAt - Date.now()));
      }
      if (now - this.lastTranslateErrorAt > 30000) {
        this.lastTranslateErrorAt = now;
        this.log(`翻译出错（${Math.round((this.translateNextAttemptAt - now) / 100) / 10} 秒后重试）: ` + m.error);
      }
    }
  }

  // —— 队列泵：worker 空闲时按优先级取下一个任务 ——
  private pumpTranslate() {
    if (!this.translateWorker || !this.translateEnabled || this.inFlight) return;
    // A23：缺模型（translateWarned）时队列里的任务再提交也只会逐条回 no-model（白跑 N 个往返）。
    // 这些 seq 已在入队处/回包处记进"待补"账本（rememberMissedSentence），导入模型后
    // notifyTranslationModelImported → recoverGaveUp 会把它们重新排队。
    if (this.translateWarned) {
      // P3-1：清空前**逐条记账**。缺模型时这些任务根本不会提交（也就没有 no-model 回包），
      // 以前直接清空 → 它们永远进不了"待补"账本，导入模型后 recoverGaveUp 补不回来
      // （表现为"缺模型期间说过的句子永久缺译文"）。rememberMissedSentence 内部有
      // finalDoneBySeq 早退与容量修剪，这里不用再判重/钳制（容量由 recoverGaveUp 接管）。
      for (const job of this.transQueue) this.rememberMissedSentence(job.seq, job.text);
      // 当前句的流式中间态不记：translateFinal 会给这句记账（同句重复记也无害，但没必要）。
      if (this.streamSlot && this.streamSlot.seq !== this.sentenceSeq) {
        this.rememberMissedSentence(this.streamSlot.seq, this.streamSlot.text);
      }
      this.transQueue.length = 0;
      this.streamSlot = null;
      return;
    }
    // 失败退避窗口内：不提交，等到点了自动再泵一次（见 translateBackoffMs）
    const wait = this.translateNextAttemptAt - Date.now();
    if (wait > 0) {
      if (!this.streamThrottleTimer) {
        this.streamThrottleTimer = setTimeout(() => {
          this.streamThrottleTimer = null;
          this.pumpTranslate();
        }, wait);
      }
      return;
    }
    let job: TransJob | null = null;
    let idx = -1;
    let fromSlot = false;
    // 优先级 1：定稿（上一句）——最高优先，绝不被流式跟句或积压拖延
    for (let i = 0; i < this.transQueue.length; i++) {
      if (this.transQueue[i].kind === 'final') { job = this.transQueue[i]; idx = i; break; }
    }
    // 优先级 2：实时流式——**一次只放一条在途**（pumpTranslate 开头就挡住并发），
    // 所以"上一句译文回来之后才发下一句"就是天然节流：慢模型自然慢，不会堆积、也不会
    // 并发压垮服务。刻意**不加时间窗**（用户明确要求：500ms 那种固定节流太伤体验）。
    if (!job && this.streamSlot && this.translationTiming === 'stream') {
      job = { kind: 'stream', seq: this.streamSlot.seq, text: this.streamSlot.text, at: Date.now(), attempts: this.streamSlot.attempts };
      fromSlot = true;
    }
    // 优先级 3：以往积压补译（当前句无待翻文本时的空档里跑，worker 不空转）。
    // 坑：同句的 final 可能已交付（finalDoneBySeq 有记录）而 backlog 还排在队列里
    // （入队时它尚无结果）——不在这里拦截就会二次下发同一句定稿，面板的
    // "末条无译文"兜底会把它挂到更新的句子上（审查发现的实际错挂路径）。
    if (!job) {
      for (let i = 0; i < this.transQueue.length; i++) {
        const j = this.transQueue[i];
        if (j.kind !== 'backlog') continue;
        if (this.finalDoneBySeq.has(j.seq)) { this.transQueue.splice(i, 1); i--; continue; }
        job = j; idx = i; break;
      }
    }
    if (!job) return;
    if (fromSlot) this.streamSlot = null;
    else if (idx >= 0) this.transQueue.splice(idx, 1);
    // kind 是给 worker 的通道语义（backlog 归一化成 final，回包对账只看它）；
    // origin 保留原始语义，失败重投时据此回到 backlog 通道（A4）。
    this.inFlight = {
      kind: job.kind === 'backlog' ? 'final' : job.kind,
      seq: job.seq,
      text: job.text,
      attempts: job.attempts,
      origin: job.kind,
    };
    this.armTranslateWatchdog(job.seq);
    // 坑（盲审 minor）：这里以前每次提交都打一行（含原文前 24 字）→ 跟句模式下每秒数条，
    // 500 条环形缓冲约 50 秒就被冲空，用户点开日志窗想查的"翻译出错"早被挤没了；原文进
    // storage.session 还扩大了隐私面。交付那一条保留，提交不再打。
    this.translateWorker.postMessage({
      type: 'TRANSLATE',
      text: job.text,
      seq: job.seq,
      direction: this.translateDirection,
      kind: job.kind === 'backlog' ? 'final' : job.kind,
      gen: this.transGen,
      // A1：按输入长度给 token 预算。以前这里不下发，worker 落到写死的 128 —— 长句译文
      // 撞上限后**从中间断掉**，而 API 路径不看 finish_reason，半句就被当成功交付。
      // 内置模型路径同样吃这个值（translate() 的 max_new_tokens）。
      maxNewTokens: translateTokenBudget(job.text),
      wasmPaths: this.resolveUrl('ort-wasm/'),
    });
  }

  /**
   * 单独下发「翻译来源」配置（不经 init）。
   * 为什么需要它：**没跑会话时引擎从没 init() 过** —— 而「测试翻译」恰恰是"还没开始识别，
   * 先试试模型能不能用"的场景。没有这条通道，测试永远按内置模型跑（用户实测报 no-model）。
   */
  setTranslateApiSettings(cfg: TranslateApiSettings) {
    this.translateApiCfg = cfg;
    // 用户刚改完配置：解开退避窗口并立刻泵一次（A3）。否则新配置要等到 30 秒窗口过期才生效。
    this.resetTranslateBackoff();
    // A8：配置换了，之前"已放弃"的句子必须重新有机会 —— 否则改好配置也补不回那几行。
    this.recoverGaveUp();
    this.sendTranslateConfig();
    this.pumpTranslate();
  }

  /**
   * 翻译在途看门狗。**用户实测"用一会就挂了"**：worker 因任何原因不回包（网络请求永远
   * pending、worker 静默、超时逻辑失效）时，`inFlight` 会永久挂住，整条翻译队列从此停摆，
   * 而音频/识别还在跑 —— 用户只看到"翻译突然不动了、再也不恢复"。
   * 这里给在途请求一个上限：到点就放行队列（并记一条，便于排查），下一次提交即可恢复。
   * 注意：它只是**容错**，不改变调度语义（仍有且仅有一个在途）。
   */
  private armTranslateWatchdog(seq: number) {
    this.clearTranslateWatchdog();
    this.translateWatchdog = setTimeout(() => {
      this.translateWatchdog = null;
      // A26：必须校验"超时的就是当前这条" —— 只判 inFlight 是否存在的话，将来某个提交点漏了
      // arm/clear，就会把**另一条**正在等的任务当超时放弃（连带递增 transGen 作废它的回包）。
      if (!this.inFlight || this.inFlight.seq !== seq) return;
      this.log(`[译] ${Math.round(TRANSLATE_WATCHDOG_MS / 1000)} 秒没有回包（seq=${seq}）：放行队列继续，翻译恢复`);
      // 放弃在途请求时**递增代次**：那条迟到的回包（可能半截）从此一律对不上号，
      // 不会被后续任务误当成自己的结果（盲审 major）。
      this.transGen += 1;
      // 盲审 S2（major）：被放弃的 job 也要**重新入队**，否则该句定稿永远补不回来
      // （只有中间态译文不算交付，backlog 兜底依赖 finalDoneBySeq 判断）。
      const abandoned = this.inFlight;
      this.inFlight = null;
      if (abandoned) this.requeueTranslateJob(abandoned.origin, abandoned.seq, abandoned.text, abandoned.attempts ?? 0);
      this.pumpTranslate();
    }, TRANSLATE_WATCHDOG_MS);
  }

  private clearTranslateWatchdog() {
    if (this.translateWatchdog) {
      clearTimeout(this.translateWatchdog);
      this.translateWatchdog = null;
    }
  }

  /**
   * 把「翻译来源」配置推给 worker。
   * 三处共用：会话配置落地、运行中改设置、点「测试翻译」。**调度完全不知道它的存在** ——
   * worker 内部按 source 分流，TRANSLATE/TRANSLATION 协议与队列语义一行没改。
   */
  private sendTranslateConfig() {
    if (!this.translateWorker) return;
    try {
      this.translateWorker.postMessage({
        type: 'TRANSLATION_CONFIG',
        ...(this.translateApiCfg || { source: 'builtin' }),
      });
    } catch (e) {
      this.log('翻译配置下发失败: ' + e);
    }
  }

  private ensureTranslateWorker() {
    if (!this.translateEnabled) return;
    // 会话一旦启用翻译，就接管当前 worker：哪怕它原本是「测试翻译」临时创建的，此后
    // 也属于会话。清理必须放在这里（init / setTranslationLive / 模型导入都会经过），
    // 只放在 init 的 translateEnabled 分支会漏掉"运行中才打开翻译"的路径——那时取消
    // 测试仍会 terminate 正在服务会话的 worker，整场翻译永久静默。
    this.testOwnedWorker = false;
    this.testWorker = null;
    if (this.translateWorker) return;
    try {
      this.createTranslateWorker();
    } catch (e) {
      this.log('翻译 worker 创建失败: ' + e);
    }
  }

  testTranslate(text: string, direction: string): Promise<TranslateTestResult> {
    return new Promise((resolve) => {
      // P3-7：重入保护 —— 上一次测试还在跑就先结算它（finishTranslateTest 会清掉它的 120s
      // 定时器与 resolver）。否则第二次测试会覆盖 resolver/timer：第一次的 Promise 永远悬着，
      // 而它遗留的 120s 定时器到点后会把**第二次**测试提前结算成 timeout。
      if (this.translateTestResolver) this.finishTranslateTest({ ok: false, error: 'superseded' });
      // 测试不依赖"启用翻译"开关：翻译未启用也创建 worker 实测（模型加载失败会因记忆化只跑一次）
      if (!this.translateWorker) {
        try {
          this.createTranslateWorker();
          this.testOwnedWorker = true;
          this.testWorker = this.translateWorker;
        } catch (e) {
          resolve({ ok: false, error: 'worker-create-fail' });
          return;
        }
      } else {
        // 复用会话自己的 worker：它不属于测试，取消测试时绝不能 terminate 掉
        // （否则正在跑的会话从此静默丢译，且没有任何报错）。
        this.testOwnedWorker = false;
        this.testWorker = null;
      }
      this.translateTestResolver = resolve;
      // 把「翻译来源」配置推给 worker（测试按钮也要测**当前来源**：选 API 就测 API）
      this.sendTranslateConfig();
      // 测试用 24 个 token 上限：短句足够验证模型可用，避免单线程生成跑满 128 token 久久不返回
      try {
        this.translateWorker!.postMessage({
          type: 'TRANSLATE', text, direction, kind: 'final',
          wasmPaths: this.resolveUrl('ort-wasm/'), test: true, maxNewTokens: 24,
        });
      } catch (e) {
        // A25：worker 引用已失效时 postMessage 会抛 —— 本 Promise 的契约是"只 resolve 不 reject"
        // （调用方 offscreen/web 宿主都没接 .catch），抛出去会变成未处理拒绝，面板则空等 70s。
        this.log('测试翻译下发失败: ' + e);
        this.finishTranslateTest({ ok: false, error: 'worker-post-fail' });
        return;
      }
      this.translateTestTimer = setTimeout(() => this.finishTranslateTest({ ok: false, error: 'timeout' }), 120000);
    });
  }

  cancelTranslateTest() {
    // 只 terminate「测试创建、且当前仍是同一实例」的 worker。测试期间会话可能已经开始
    // 并复用了这只 worker（init 会把归属字段清掉），此时杀它不是取消测试，而是把整场
    // 会话的翻译链路打断 —— 后续 translateStream/Final 会因 !translateWorker 永久静默。
    if (this.testOwnedWorker && this.translateWorker && this.translateWorker === this.testWorker) {
      // 只清翻译队列/在途状态；绝不能把共享的 sentenceSeq 归 1 —— 会话还在跑，
      // 句子序号回绕会让面板把所有历史条目的 seq 抹掉、迟到译文错挂/丢失。
      this.resetTranslationState(false);
      this.translateWorker.terminate();
      this.translateWorker = null;
    }
    this.finishTranslateTest({ ok: false, error: 'cancelled' });
  }

  private finishTranslateTest(r: TranslateTestResult) {
    if (this.translateTestTimer) { clearTimeout(this.translateTestTimer); this.translateTestTimer = null; }
    // 测试结束（成功/失败/超时/取消）后，这只 worker 不再带"测试专属"身份：
    // 之后要么被会话复用，要么闲挂着等待下一次测试，取消都不该再杀它。
    this.testOwnedWorker = false;
    this.testWorker = null;
    if (this.translateTestResolver) {
      const cb = this.translateTestResolver;
      this.translateTestResolver = null;
      cb(r);
    }
    // 测试**成功**说明配置/模型现在是通的：把失败退避复位，别让用户带着"刚测通"的配置
    // 再白等最多 30 秒（A3）。失败不动退避（失败仍在持续，保持既有节流）。
    if (r.ok) {
      // 遗留项（终审）：告警门也要复位，与 notifyTranslationModelImported 同口径。
      // 否则本场曾因缺模型置过 translateWarned=true 的会话，即使测试已通过，
      // pumpTranslate 的"缺模型"分支仍会把 recoverGaveUp 刚重排的队列再清空（只记账不提交）
      // → 本场仍不出译文，与"测试通过会自动补译该句"的提示自相矛盾。
      this.translateWarned = false;
      this.resetTranslateBackoff();
      this.recoverGaveUp();   // A8：测试通过说明配置现在能用 → 把已放弃的句子补回来
      this.pumpTranslate();
    }
  }

  /**
   * 把失败/被放弃的翻译任务放回队列（盲审 S1/S2）。
   * 守住"一次只有一条在途"：只是入队，泵仍受 inFlight 与退避窗口约束。
   * 定稿任务只在**还没交付过定稿**时才重入队；流式任务只对当前句重投（旧句的中间态没意义）；
   * 补译（backlog）仍回 backlog 通道 —— 参数必须是**原始语义**（A4，见 inFlight.origin）。
   */
  private requeueTranslateJob(kind: 'final' | 'stream' | 'backlog', seq: number, text: string, attempts = 0) {
    if (!text) return;
    const nextAttempts = attempts + 1;
    if (kind === 'stream') {
      // 流式中间态不走"放弃"判据：它每次都会重投 streamSlot，且失败多由模型抖动引起；
      // 也不能让它写 translateFailSinceBySeq，否则会把同句定稿的重试窗口提前用掉。
      if (seq === this.sentenceSeq) this.streamSlot = { text, seq, attempts: nextAttempts };
      return;
    }
    // A7：放弃判据 = 时间窗口（主）+ 次数兜底。首次失败时间在这里登记，交付/放弃/复位时清理。
    const now = Date.now();
    const firstFailAt = this.touchTranslateFail(seq, now);
    if (this.shouldGiveUpTranslate(seq, nextAttempts, now)) {
      if (kind === 'final') {
        this.gaveUpFinalBySeq.add(seq);
        this.translateFailSinceBySeq.delete(seq);
        this.rememberGaveUpText(seq, text);   // A12：留存原文，配置修好后靠它补投
        this.log(`[译] seq=${seq} 失败 ${nextAttempts} 次 / 约 ${Math.round((now - firstFailAt) / 1000)} 秒，放弃本句翻译（避免永久占用在途槽）`);
        this.notifyTranslateGaveUp(seq);   // 可见提示：不能让用户只看到"少了一行译文"
      } else if (kind === 'backlog') {
        // 补译失败到上限就安静丢弃：它只是兜底，不能把该句标进 gaveUpFinalBySeq
        // （那是"定稿已放弃"的判据，会连累之后真正的定稿尝试）。
        this.translateFailSinceBySeq.delete(seq);
        this.log(`[译] seq=${seq} 补译连续失败 ${nextAttempts} 次，丢弃本次补译`);
      }
      return;
    }
    if (kind === 'backlog') {
      // A4：原始是 backlog 的任务重投**仍回 backlog 通道**（优先级 3），不升级成 final。
      if (this.finalDoneBySeq.has(seq) || this.gaveUpFinalBySeq.has(seq)) return;
      const existing = this.transQueue.find(j => j.seq === seq && j.kind === 'backlog');
      if (existing) { existing.attempts = nextAttempts; return; }
      this.transQueue.push({ kind: 'backlog', seq, text, at: Date.now(), attempts: nextAttempts });
      this.clampBacklog();
      return;
    }
    if (this.finalDoneBySeq.has(seq) || this.gaveUpFinalBySeq.has(seq)) return;
    if (this.transQueue.some(j => j.seq === seq && j.kind === 'final')) return;
    this.transQueue.push({ kind: 'final', seq, text, at: Date.now(), attempts: nextAttempts });
  }

  /** backlog 容量钳制：丢最老（seq 最小）的超出部分。抽出来给"补译重投"复用，语义不变。 */
  private clampBacklog() {
    const bl = this.transQueue.filter(j => j.kind === 'backlog').sort((a, b) => a.seq - b.seq);
    if (bl.length <= AsrEngine.BACKLOG_MAX) return;
    const victim = bl[0];
    const vi = this.transQueue.indexOf(victim);
    if (vi >= 0) {
      this.transQueue.splice(vi, 1);
      // A24：被容量钳掉的补译同样不能"无声消失"——记进同一个"待补"账本，配置/模型变化后
      // recoverGaveUp() 会把它重新排回来。不发"已放弃"提示：这里只是容量，不是失败耗尽。
      this.rememberMissedSentence(victim.seq, victim.text);
    }
  }

  /**
   * 留存"已放弃"句子的原文（A12）。容量有上限：真正的补投窗口只有 BACKLOG_MAX 句，
   * 再多也排不进队列，按放弃顺序淘汰最老的即可。
   */
  private rememberGaveUpText(seq: number, text: string) {
    this.gaveUpTextBySeq.delete(seq);   // 重新插入 = 移到最新位置
    this.gaveUpTextBySeq.set(seq, text);
    while (this.gaveUpTextBySeq.size > AsrEngine.GAVE_UP_TEXT_MAX) {
      const oldest = this.gaveUpTextBySeq.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      this.gaveUpTextBySeq.delete(oldest);
    }
  }

  /**
   * 记下"这句话因为外部原因（缺模型 / 补译容量钳制）没翻成"（A23/A24）。统一走既有恢复账本
   * （`gaveUpFinalBySeq` + `gaveUpTextBySeq`），这样 `recoverGaveUp()`（改配置 / 模型导入 /
   * 测试通过）就能把它重新排回 backlog —— 不新增第二套恢复机制。
   * **不发**"已放弃"提示：这不是失败耗尽，只是当次没有可用模型/容量。
   */
  private rememberMissedSentence(seq: number, text: string) {
    if (!text) return;
    if (this.finalDoneBySeq.has(seq)) return;   // 已有定稿译文，别再标成"待补"
    this.gaveUpFinalBySeq.add(seq);
    this.rememberGaveUpText(seq, text);
    // 只保留"还有原文可补投"的记号：文本账本只留最近 GAVE_UP_TEXT_MAX 句，更早的 seq 已无法
    // 补投，留着只会让集合随会话时长无限增长（缺模型跑一整场时每句都会记一次）。
    if (this.gaveUpFinalBySeq.size > AsrEngine.GAVE_UP_TEXT_MAX * 2) {
      for (const marked of this.gaveUpFinalBySeq) {
        if (!this.gaveUpTextBySeq.has(marked)) this.gaveUpFinalBySeq.delete(marked);
      }
    }
  }

  /** 记录并返回该句**首次失败**的时间（A7）。只在 final/backlog 失败时调用。 */
  private touchTranslateFail(seq: number, now: number): number {
    const seen = this.translateFailSinceBySeq.get(seq);
    if (seen !== undefined) return seen;
    this.translateFailSinceBySeq.set(seq, now);
    return now;
  }

  /** 该句是否该放弃：时间窗口（主判据）或次数兜底（防极短间隔死循环）。 */
  private shouldGiveUpTranslate(seq: number, nextAttempts: number, now: number): boolean {
    if (nextAttempts >= AsrEngine.MAX_TRANSLATE_ATTEMPTS) return true;
    const firstFailAt = this.translateFailSinceBySeq.get(seq) ?? now;
    return now - firstFailAt >= AsrEngine.TRANSLATE_GIVE_UP_MS;
  }

  /**
   * 放弃某句时给用户一条**可见**提示（A7）。为什么必须有：以前只写引擎日志，而扩展版点开始后
   * popup 已关闭、面板日志也会被后续句子刷走 —— 用户只看到"这句话没有译文"，无从下手。
   * 为什么用 `LOG` 而不是 `ERROR`：两个宿主的 ERROR 都会被收敛成**停止整场会话**
   * （web/host.ts、panel.ts 的 setStatus('Stopped')），这里绝不能发那种级别。
   * `code`/`seq` 是给面板将来做本地化/去重用的附加字段（当前面板忽略未知字段）。
   */
  private notifyTranslateGaveUp(seq: number) {
    this.sink.toPanel({
      type: 'LOG',
      message: `第 ${seq} 句翻译失败已放弃（约 ${Math.round(AsrEngine.TRANSLATE_GIVE_UP_MS / 1000)} 秒内一直不可用）：`
        + '请检查翻译模型 / API 配置后点「测试翻译」；测试通过会自动补译该句。',
      code: 'translateGaveUp',
      seq,
    });
  }

  /**
   * 恢复"已放弃"的句子（A8）。为什么需要：一旦某句进了 `gaveUpFinalBySeq`，`requeueTranslateJob`
   * 与 `translateBacklog` 都会对它直接 return —— 用户把配置修好（换地址/模型、测试通过、
   * 重新导入模型）之后，那句译文仍然永远回不来（整场缺一行、导出也缺）。
   * 做法：清空放弃集合，把 `lastFinalTexts` 里**还没交付过定稿**的最近几句以 backlog 重投
   * （受 BACKLOG_MAX 钳制），并让它们重新获得完整的重试时间窗；最后立刻泵一次。
   * 在途/已在队列里的 seq 跳过，避免同一句同时占两条通道。
   */
  private recoverGaveUp() {
    if (!this.gaveUpFinalBySeq.size) return;
    const seqs = Array.from(this.gaveUpFinalBySeq).sort((a, b) => a - b);
    let recovered = 0;
    for (const seq of seqs) {
      this.translateFailSinceBySeq.delete(seq);   // 配置已变：给该句一个全新的重试窗口
      // A12：优先用"放弃时留存"的原文 —— lastFinalTexts 只留最近约 10 句，语速快时
      // 被放弃的那句早已被挤掉（放弃发生在首次失败 60s 后），只查它会静默跳过。
      const text = this.gaveUpTextBySeq.get(seq) ?? this.lastFinalTexts.get(seq);
      // E3：**逐条**删除记号，而不是进循环前 clear()。以前先把集合清空、再对超出容量的 seq
      // continue —— 那些句子既没重新排队、也丢了记号（原文还留在内存里却永远查不到），
      // 长缺模型期后导入模型只能补回最近 BACKLOG_MAX 句。
      if (!text) { this.gaveUpFinalBySeq.delete(seq); continue; }
      if (this.finalDoneBySeq.has(seq) || this.inFlight?.seq === seq
          || this.transQueue.some((j) => j.seq === seq)) {
        this.gaveUpFinalBySeq.delete(seq);   // 已有译文 / 在途 / 在队：这个记号不再需要
        continue;
      }
      if (recovered >= AsrEngine.BACKLOG_MAX) break;   // 容量不够：**保留**这条及之后的记号
      this.gaveUpFinalBySeq.delete(seq);
      this.gaveUpTextBySeq.delete(seq);   // 已重新排队：改由交付/再次放弃来决定它的去向
      this.transQueue.push({ kind: 'backlog', seq, text: normalizeForTranslate(text), at: Date.now() });
      recovered += 1;
    }
    this.clampBacklog();
    if (recovered) this.pumpTranslate();
  }

  /**
   * 复位失败退避（A3）。为什么需要：退避会一路翻倍到 30 秒，而只有"成功一次"和
   * `resetTranslationState()` 会复位 —— 用户**改好配置**（换来源/地址/模型、重新导入模型、
   * 测试通过）之后仍然要白等最多 30 秒才出第一条译文，表现成"改了没用/随机故障"。
   * 所有"配置或模型变了"的入口都必须走这里，然后立刻 pumpTranslate()。
   */
  private resetTranslateBackoff() {
    this.translateBackoffMs = 500;
    this.translateNextAttemptAt = 0;
    // A9：不清零的话，"配置刚修好"之后的第一条错误日志会被 30 秒节流吞掉 —— 用户刚好在
    // 排查阶段，最需要的正是这条日志。
    this.lastTranslateErrorAt = 0;
    // 把挂在旧时间点上的补泵定时器也清掉，否则它仍会按旧窗口把一次泵推迟
    if (this.streamThrottleTimer) {
      clearTimeout(this.streamThrottleTimer);
      this.streamThrottleTimer = null;
    }
  }

  // —— 翻译状态整体复位：会话停止 / 测试取消 / worker 重建时调用，防上一场任务串场 ——
  private resetTranslationState(resetSentenceSeq = true) {
    this.inFlight = null;
    this.transQueue.length = 0;
    this.streamSlot = null;
    this.finalDoneBySeq.clear();
    this.gaveUpFinalBySeq.clear();
    this.translateFailSinceBySeq.clear();
    this.gaveUpTextBySeq.clear();
    this.lastFinalTexts.clear();
    if (resetSentenceSeq) this.sentenceSeq = 1;
    this.transGen++;
    // 盲审 S3（major，Web 版）：退避状态必须**跨会话复位**。Web 宿主的 engine 实例跨会话复用
    // （web/host.ts 懒建后不销毁），上一场最后一次失败会把退避推进到最长 30 秒 ——
    // 用户"改好配置、重启会话"，开头半分钟一个字都不翻，极易被判成随机故障。
    this.resetTranslateBackoff();
    this.translateIgnoredWarned = false;
    // A23 配套：`translateWarned` 是**会话级**判断（"这场没检测到翻译模型"），必须跨会话复位。
    // 否则上一场缺模型留下的 true 会让新会话连提交都不提交（队列被 pumpTranslate 直接清空），
    // 而用户此刻可能已经装好模型 —— 表现为"装完模型重开会话还是不翻译"。
    this.translateWarned = false;
  }

  private destroyTranslateWorker() {
    this.resetTranslationState();
    this.translateWorker?.terminate();
    this.translateWorker = null;
    this.translateWarned = false;
    // 测试若还在途（worker 已 terminate，onmessage 永远不会回来），立刻收敛——
    // 否则面板的"测试翻译"按钮要卡满 120s 超时才解开。无在途测试时是空操作。
    this.finishTranslateTest({ ok: false, error: 'cancelled' });
  }

  // 翻译模型（重新）导入后由宿主调用：解除两处"缺模型"的记忆，让正在运行的会话
  // 不重启就能开始出译文。
  //   ① translateWarned —— 一次性告警门，立起后 translateStream 早退、translateFinal/
  //      translateBacklog 改成"记账"（A23），不再往 worker 送；
  //   ② worker 里的加载缓存 —— 缺模/加载失败的结果都被记忆化，转发 RESET_MODEL_CACHE
  //      让下一句重新检查 IndexedDB（模型导入后立即生效）。
  // 若翻译本身没开（worker 不存在），仅复位告警门：下次 INIT 带上翻译开关时自会建 worker。
  // 坑：还要处理"会话开着、翻译 worker 也建好了，但用户此刻才勾上实时翻译开关"的情况——
  // 翻译开关只在 INIT 时定格（translateEnabled=false 就不建 worker），运行中勾选如果什么都不做，
  // 用户会以为"开了没反应"。这里补上：开关打开且尚无 worker 就建一个，本场立即开始出译文。
  notifyTranslationModelImported() {
    this.translateWarned = false;
    // 修好模型也算"配置变了"：必须解开退避窗口，否则要白等最多 30 秒（A3）。
    this.resetTranslateBackoff();
    // A8：模型换了/修好了，之前放弃的句子要**真的补投**（清集合 + 用 lastFinalTexts 重排 backlog）。
    this.recoverGaveUp();
    if (this.translateEnabled) this.ensureTranslateWorker();
    // E6：与 sendTranslateConfig 同口径 —— 宿主直接调用本方法，postMessage 抛异常不该穿出引擎。
    try {
      this.translateWorker?.postMessage({ type: 'RESET_MODEL_CACHE' });
    } catch (e) {
      this.log('翻译缓存重置下发失败: ' + e);
    }
    if (this.translateEnabled) this.pumpTranslate();
  }

  // 运行中改实时翻译设置（面板在会话进行中切换开关/方向/时机时调用）。
  // 为什么需要它：翻译开关/方向/时机原本只在 INIT 时定格，运行中改了不生效、也没有任何
  // 反馈，用户会以为"开了没反应、改了没用"。这里把三个字段更新到当前会话并补齐 worker，
  // 当场生效（扩展侧同一份实现，两端行为一致）。
  // 注意方向/时机只影响后续请求：在途那条仍按发出时的方向返回，回包按 seq+gen 对账，
  // 不会错位；切到 final 只是不再入队中间态。
  setTranslationLive(enabled: boolean, direction: 'auto' | 'zh-en' | 'en-zh', timing: 'stream' | 'final',
                     api?: TranslateApiSettings) {
    this.translateEnabled = enabled;
    this.translateDirection = direction;
    this.translationTiming = timing;
    // 运行中改「翻译来源」/API 配置也要当场生效（否则用户改了地址、模型名却仍用旧的，
    // 只能重启会话——那正是"改了没反应"的经典体验）。
    if (api) this.translateApiCfg = api;
    this.log(`实时翻译（本场生效）: ${enabled ? '开' : '关'} 方向=${direction} 时机=${timing}`
      + (api ? ` 来源=${api.source}${api.source === 'api' ? '(' + (api.model || '未填模型') + ')' : ''}` : ''));
    if (!enabled) {
      // 关掉就停掉在途与积压，不再占用 CPU；worker 留着下次秒开
      this.inFlight = null;
      this.transQueue.length = 0;
      this.streamSlot = null;
      // E7：在途槽清空了，看门狗与"测试翻译"也必须一起收尾 —— 否则 75s 定时器白挂着，
      // 而进行中的测试没人结算，面板只能等自己的 70s 超时才把按钮解开。
      this.clearTranslateWatchdog();
      this.finishTranslateTest({ ok: false, error: 'cancelled' });
      return;
    }
    this.translateWarned = false;
    // 重新打开翻译/换配置：清掉放弃集合并**真的补投**（A8/A23）。这里不能只 clear()——
    // 缺模型期间/被容量钳掉的句子都记在这个集合里，只清不投等于把它们彻底丢掉。
    this.recoverGaveUp();
    this.translateFailSinceBySeq.clear();   // A7：失败时钟一并重来，别让旧时间窗立刻再次放弃
    // 换来源/地址/模型都是"用户已经改好配置"：退避必须立刻复位（A3），
    // 否则改完还要空等最多 30 秒才出译文，看起来就是"改了没用"。
    this.resetTranslateBackoff();
    this.ensureTranslateWorker();
    this.sendTranslateConfig();
    // 刚打开时把"当前这一句"补进去：否则要等到下一句才有译文，用户以为没生效
    if (this.prevSentence) this.translateBacklog(this.sentenceSeq - 1, this.prevSentence);
    this.pumpTranslate();
  }

  private translateStream(text: string) {
    // 仅定稿模式：中间态不翻译，译文只随 SENTENCE_DONE 出
    if (this.translationTiming === 'final') return;
    if (!this.translateEnabled || !this.translateWorker || this.translateWarned || !text) return;
    text = normalizeForTranslate(text);
    if (this.inFlight?.kind === 'stream' && this.inFlight.seq === this.sentenceSeq && this.inFlight.text === text) return;
    if (this.streamSlot && this.streamSlot.seq === this.sentenceSeq && this.streamSlot.text === text) return;
    this.streamSlot = { text, seq: this.sentenceSeq };
    this.pumpTranslate();
  }

  // 定稿：句子结束翻一次并记录。定稿只是"最高优先级入队"：在途的中间态跑完后，
  // worker 下一条立即翻本定稿；同时该句积压的流式任务全部作废。
  private translateFinal(text: string) {
    if (!this.translateEnabled || !this.translateWorker || !text) return;
    // A23：缺模型期间不能把整句丢掉（以前这里直接 return，整场都补不回来）——记账等恢复。
    // P2-1：这段必须排在 `gaveUpFinalBySeq` 早退**之前**。缺模型时，句中先回来的 stream 回包
    // 已经用**半截文本**给该 seq 记过账（并立起 gaveUp 标记）；若这里先被 gaveUp 早退挡掉，
    // 全句原文就永远覆盖不了那半截 —— recoverGaveUp 补投的是前缀，还按"定稿"交付。
    // rememberGaveUpText 是 delete+set，天然覆盖旧文本。
    if (this.translateWarned) {
      this.rememberMissedSentence(this.sentenceSeq, normalizeForTranslate(text));
      return;
    }
    if (this.gaveUpFinalBySeq.has(this.sentenceSeq)) return;
    const seq = this.sentenceSeq;
    // 坑：不能清 inFlight！worker 里那条 stream 请求还在跑，清了之后泵会把 final
    // 提交上去，stream 回包先到时按 seq 会撞上 final 的在途记账——半截译文被误当
    // 定稿交付，真正的 final 回包反而对不上号被丢。
    for (let i = this.transQueue.length - 1; i >= 0; i--) {
      if (this.transQueue[i].kind === 'stream' && this.transQueue[i].seq === seq) this.transQueue.splice(i, 1);
    }
    if (this.streamSlot && this.streamSlot.seq === seq) this.streamSlot = null;
    this.transQueue.push({ kind: 'final', seq, text: normalizeForTranslate(text), at: Date.now() });
    this.pumpTranslate();
    this.log(`[译] final 入队 seq=${seq} 队列=${this.transQueue.length} 在途=${this.inFlight ? this.inFlight.kind + '#' + this.inFlight.seq : '无'}`);
  }

  private translateBacklog(seq: number, text: string) {
    if (!this.translateEnabled || !this.translateWorker || !text) return;
    // A23：缺模型期间的补译请求同样记账（幂等：同句通常已被 translateFinal 记过一次）
    if (this.translateWarned) {
      this.rememberMissedSentence(seq, normalizeForTranslate(text));
      return;
    }
    if (this.gaveUpFinalBySeq.has(seq)) return;
    // A6：这句的定稿已经交付过、或者已放弃 → 不必再补译。
    // 以前这里比的是"存下来的译文 === 规范化后的原文"—— 译文与原文除"模型原样回显"外永不
    // 相等，守卫恒不成立，同一句会反复塞进 backlog。判据改成"定稿是否已经有着落"。
    if (this.finalDoneBySeq.has(seq)) return;
    // 队列里已有同 seq 的 final：它一定先跑完并交付定稿，不必再加一条补译
    if (this.transQueue.some(j => j.seq === seq && j.kind === 'final')) return;
    const existing = this.transQueue.find(j => j.seq === seq && j.kind === 'backlog');
    if (existing) {
      existing.text = normalizeForTranslate(text);
      // E9：文本换新了 → 重试预算也要重来，否则这句会带着上一版文本的失败次数很快撞上
      // 次数兜底（12），而它其实还有完整的 60s 时间窗没用上。
      existing.attempts = undefined;
      return;
    }
    this.transQueue.push({ kind: 'backlog', seq, text: normalizeForTranslate(text), at: Date.now() });
    this.clampBacklog();   // backlog 容量钳制：丢最老（seq 最小）的超出部分
    this.pumpTranslate();
  }

  // ================= 延迟 / 电平测量 =================

  // 指标口径：latEmaMs = 「flush 往返延迟 RTT + 本块同步处理耗时」的指数滑动平均（α=0.2）。
  // RTT 主要反映主线程被标点推理等任务阻塞造成的音频消费滞后；处理耗时反映识别器积压。
  // 局限：不含识别器内部流式缓冲与端点检测的固有等待（如尾静音 0.8s 停顿），所以这是
  // "处理链路延迟"的近似，不是严格的音频→字幕端到端时延。
  private recordLatency(rttMs: number, procMs: number) {
    const sample = rttMs + procMs;
    this.latEmaMs = this.latEmaMs === 0 ? sample : this.latEmaMs * 0.8 + sample * 0.2;
    // 节流坑：≥2 秒最多一条。先查节流窗口再决定是否发，避免每 60ms 都做消息序列化。
    if (Date.now() - this.lastLatencySentAt < 2000) return;
    if (!this.pipeline || this.pipeline.getStatus() !== JobStatus.Running) return;
    this.lastLatencySentAt = Date.now();
    this.sink.toDisplay({ type: 'LATENCY_UPDATE', ms: Math.round(this.latEmaMs) });
  }

  // 电平口径：复用 60ms flush 回包路径的音频帧算 RMS，"慢攻击快释放"包络平滑后
  // 归一化到 [0,1]；rms×4 后截断（正常语音块 RMS 约 0.05~0.25）。纯固定增益无 AGC。
  private recordLevel(buf: Float32Array) {
    let sumSq = 0;
    for (let i = 0; i < buf.length; i++) sumSq += buf[i] * buf[i];
    const rms = Math.sqrt(sumSq / Math.max(1, buf.length));
    const target = Math.min(1, rms * 4);
    // 坑：攻击/释放不对称是刻意的——对称平滑会在语音起音时明显滞后、静音时又拖尾。
    this.levelEnv = target > this.levelEnv ? this.levelEnv * 0.8 + target * 0.2 : this.levelEnv * 0.4 + target * 0.6;
    // 节流坑：≥120ms 一条（约 8 条/秒足够指示器流畅）
    if (Date.now() - this.lastLevelSentAt < 120) return;
    if (!this.pipeline || this.pipeline.getStatus() !== JobStatus.Running) return;
    this.lastLevelSentAt = Date.now();
    this.sink.toPanel({ type: 'LEVEL', v: Math.round(this.levelEnv * 100) / 100 });
  }

  // ================= 音频采集 =================

  // —— 采集流的提前看护 ——
  // 登记一条"已经拿到手、但还没接到管道上"的采集流，**取到流的那一刻**就挂 ended 监听。
  //
  // 坑（Web 版系统音频"启动有概率静默失败 / 莫名其妙收到 STOP"的根因）：
  // Web 版的屏幕共享流是在用户手势里先取好的（web/panel.ts → web/host.ts 的 preAcquireAudio），
  // 之后还要穿过「读会话配置 → 建识别器（实测数秒）→ pipeline.start」才在 pipeCaptureStream
  // 里接线。而 MediaStreamTrack 的 ended **只发一次**：
  //   ① 音频轨若在这段间隙里就结束了（Chromium 的系统音频环回有"共享仍在、音频轨先 ended"
  //      的已知缺陷，蓝牙耳机 / 音频设备切换下概率触发），等接线时才挂监听就永远收不到——
  //      会话以"运行中却永远没有声音"的幽灵态一直挂着，正是用户看到的"静默失败"；
  //   ② 事件若恰好赶在挂上监听之后才到，又会被当成"用户停止了共享"上报 ERROR，宿主
  //      （web/host.ts 的 toPanel 对任何 ERROR 都 stopSession）据此收敛整场会话——
  //      用户什么都没动却"莫名其妙收到 STOP"。
  // 两种表现同一个根因：轨道生命周期没有从"拿到流"那一刻开始看护。
  // 这里登记并挂监听，把"音频轨已死"的事实记在 adoptedAudioDead 上，接线时核对它，
  // 就能把静默失败变成一条说得清的错误。**未接线期间不上报**：那时会话可能还没被受理
  // （用户正停在模型引导卡上），报错只会打扰人；事实照记，接线时自然会判定。
  // E10：只由本类的 acquireSystemAudioStream 调用（宿主取流也是经它），改成 private ——
  // 公开一个没人会调用的入口，容易被误当成宿主契约。
  private adoptCaptureStream(stream: MediaStream) {
    if (this.captureStream === stream) return;
    if (this.adoptedStream !== stream) {
      this.adoptedStream = stream;
      this.adoptedAudioDead = false;
      // 坑："装完就已死"：登记时轨道可能**已经** ended（事件早就发过了，监听挂得再早也
      // 收不到）。判死活只认音频轨——画面轨是我们主动 stop 的（见 acquireSystemAudioStream），
      // 它的 readyState 恒为 ended，拿它判会把每一场都误判成死流。
      const audio = stream.getAudioTracks()[0] ?? null;
      if (audio && audio.readyState === 'ended') this.adoptedAudioDead = true;
    }
    this.watchCaptureTracks(stream);
  }

  // 给一条采集流的轨道挂 ended 监听（幂等：同一轨道只挂一次；adopt 与接线两条路都会调到）。
  // 监听体只做三件事：① 记账（音频轨死了，供接线时核对）；② 这条流已经在喂管道时上报
  // "来源结束"，由宿主收敛会话（原行为）；③ 同一条流只收敛一次（多轨同时 ended 不发两条）。
  private watchCaptureTracks(stream: MediaStream) {
    stream.getTracks().forEach((track) => {
      if (this.watchedTracks.has(track)) return;
      this.watchedTracks.add(track);
      // 注意：自己调 track.stop() **不会**触发本事件，所以 stopAudio() 的清理不会误报。
      track.addEventListener('ended', () => {
        if (track.kind === 'audio') {
          if (this.adoptedStream === stream) this.adoptedAudioDead = true;
          if (this.captureStream !== stream) return; // 还没接线：只记账（见 adoptCaptureStream）
          this.reportSourceEnded(stream, 'sourceAudioTrackLost', '音频轨已结束，上报停止');
          return;
        }
        // 画面轨：system 模式下它由我们主动 stop（主动 stop 不触发本事件）；tab 音源没有
        // 画面轨。真走到这里只可能是被捕获的屏幕/窗口被关闭 —— 沿用"来源已结束"文案。
        if (this.captureStream !== stream) return;
        this.reportSourceEnded(stream, 'sourceEnded', '画面轨已结束，上报停止');
      });
    });
  }

  // "来源结束"的统一上报口：同一条流只发一次（音+画同时 ended 时不重复报），
  // 文案按音源选——tab 音源的轨道结束就是"标签页/共享结束"，别报成"系统音频轨中断"。
  private reportSourceEnded(stream: MediaStream, key: 'sourceEnded' | 'sourceAudioTrackLost', logMsg: string) {
    if (this.endedReported.has(stream)) return;
    this.endedReported.add(stream);
    const useKey = key === 'sourceAudioTrackLost' && this.captureSource !== 'system' ? 'sourceEnded' : key;
    this.log(logMsg);
    this.sink.toPanel({ type: 'ERROR', message: tSync(this.currentLang, useKey) });
  }

  // 接线时认领提前看护的记账，返回"这条流的音频轨在接入管道前是否已经死了"。
  private consumeAdopted(stream: MediaStream): boolean {
    const dead = (this.adoptedStream === stream && this.adoptedAudioDead)
      || stream.getAudioTracks()[0]?.readyState === 'ended';
    if (this.adoptedStream === stream) { this.adoptedStream = null; this.adoptedAudioDead = false; }
    return dead;
  }

  stopAudio() {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.workletNode) { this.workletNode.port.postMessage('stop'); this.workletNode.disconnect(); this.workletNode = null; }
    if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; }
    this.fallbackCleanup?.();
    this.fallbackCleanup = null;
    if (this.audioEl) { this.audioEl.pause(); this.audioEl.srcObject = null; this.audioEl = null; }
    if (this.captureStream) { this.captureStream.getTracks().forEach(t => t.stop()); this.captureStream = null; }
  }

  // tab 模式：tabCapture 在 SW 侧签发 streamId，这里消费。system/mic 模式不走此函数。
  async startTabCapture(streamId: string) {
    // 记下 streamId：端口断开重连时随 RECONNECT 上报，bg 据此自愈会话
    this.reconnectStreamId = streamId || null;
    const constraints: any = {
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    };
    // E2：本函数要跨两次 getUserMedia（含 400ms 重试），期间用户可能已经 STOP 或重新 INIT。
    // 迟到的采集流必须丢弃 —— 否则它会被接进一个已停止的会话，而 tabCapture 会**静音被捕获
    // 标签页**（表现为"点了停止之后标签页一直没声音/共享指示器残留"），直到下次开始才恢复。
    const epoch = this.sessionEpoch;
    // 坑："Error starting tab capture" 常见于上一次捕获刚被销毁就立刻开新流——
    // Chrome 侧旧流的释放是异步的，立即申请会被拒绝。失败后稍等重试一次。
    let stream: MediaStream;
    try {
      stream = await (navigator.mediaDevices.getUserMedia as any)(constraints);
    } catch (e) {
      this.log('tab capture 启动失败，400ms 后重试一次: ' + e);
      await new Promise(r => setTimeout(r, 400));
      stream = await (navigator.mediaDevices.getUserMedia as any)(constraints);
    }
    // 两条路径都在这里汇合：统一校验一次（代次或管道已不在就丢弃这条流）
    if (epoch !== this.sessionEpoch || !this.pipeline) {
      stream.getTracks().forEach((t) => t.stop());
      this.log('采集已过时会话（STOP/重新 INIT），丢弃这条 tab 流');
      return;
    }
    await this.pipeCaptureStream(stream, 'tab');
  }

  // 系统音频（整机环回）：MV3 的 desktopCapture 两条路都被 Chrome 堵死，唯一可行组合
  // 是在文档内直接 getDisplayMedia——选择器本身即授权，无 OS 级权限弹窗。
  // 只取音频轨返回，不接管道——调用方决定何时开始喂音频。Web 版同样是这条路。
  async acquireSystemAudioStream(): Promise<MediaStream> {
    const media = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    media.getVideoTracks().forEach((t) => t.stop());
    const audio = media.getAudioTracks()[0];
    if (!audio) throw new Error('未获取到系统音频轨道');
    const out = new MediaStream([audio]);
    // 坑：取到流的那一刻就交给引擎看护（见 adoptCaptureStream）。Web 版这条流要跨过
    // 模型加载/建识别器才接线（数秒），这期间音频轨的 ended 事件必须有人接着，否则
    // 事件一丢就是"运行中却永远没声音"，等接线时才挂监听已经晚了。
    this.adoptCaptureStream(out);
    return out;
  }

  // 麦克风：Chrome 禁止扩展 offscreen 文档做 getUserMedia 音频采集，扩展侧由可见页采集后
  // 经 feedMicChunk 送入；Web 版宿主可直接 getUserMedia 后同样走 feedMicChunk。
  feedMicChunk(audio: ArrayBuffer | ArrayBufferView | number[], sampleRate?: number) {
    if (!audio || !this.pipeline) return;
    const buf = Array.isArray(audio)
      ? Float32Array.from(audio as number[])
      : new Float32Array(audio as any);
    if (!buf.length) return;
    this.recordLevel(buf);
    const sr = pickInputRate(sampleRate);
    this.pipeline.feedAudio(sr === 16000 ? buf : resample(buf, sr, 16000));
  }

  /**
   * 页面媒体直采（source='page'）的音频入口：内容脚本从页面 <video>/<audio> 取 PCM，
   * 经 background 逐块转发到这里。与 mic 共用同一条注入通道（电平测量、16k 重采样、
   * 端点/标点逻辑全部一致）—— 不是新的采集管线，只是"音频从哪来"不同。
   */
  feedPageChunk(audio: ArrayBuffer | ArrayBufferView | number[], sampleRate?: number, chunkTs?: number) {
    if (!audio || !this.pipeline) return;
    if (!this.pageChunkLogged) {
      this.pageChunkLogged = true;
      // E8：与 feedMicChunk 用同一个判定函数，别在这里再内联一份「|| 16000」。
      this.log(`[页面采音] 收到首块音频（${pickInputRate(sampleRate)}Hz）`);
    }
    const t0 = performance.now();
    this.feedMicChunk(audio, sampleRate);
    // 延迟指示灯：这条链路没有 MediaStream，算不出 AudioWorklet↔主线程的 RTT；
    // 改用**内容脚本采集时刻 → 进识别管道**的真实年龄（含 Port/SW/offscreen 转发耗时）
    // + 本块同步处理耗时。与 tab/system 的口径一致（都是"处理链路延迟"的近似）。
    const age = typeof chunkTs === 'number' && chunkTs > 0
      ? Math.max(0, Date.now() - chunkTs)
      : 0;
    this.recordLatency(age, performance.now() - t0);
  }

  async pipeCaptureStream(stream: MediaStream, source: EngineSource) {
    // 坑：同一条流被重复投递时直接早退。否则下面的 stopAudio() 会把"上一份采集"——也就是
    // 它自己的轨道——主动 stop 掉（主动 stop 不触发 ended，全程没有任何报错），随后又照常
    // 建 worklet，留下"运行中却永远没声音"的幽灵会话。adoptCaptureStream 开头有同样的守卫。
    if (this.captureStream === stream) return;
    // 先认领提前看护（见 adoptCaptureStream）：从"取到流"到"接上管道"之间隔着读会话配置、
    // 建识别器（实测数秒）等步骤，音频轨可能早就结束了；不核对就会挂成一场没有声音的
    // 幽灵会话（界面运行中、永远不出字幕）。
    const audioDeadBeforePipe = this.consumeAdopted(stream);
    // 坑：换流前必须先释放上一份采集。INIT 有两条投递路径（bg 的 checkPendingInit 与直投），
    // 同一次启动可能触发两次，两条 async 链会各自走到这里 —— 不先停机就会出现两个
    // AudioContext 并存：旧的从不 close（Chrome 单文档 AudioContext 有数量上限），
    // 旧 worklet 的缓冲只进不出，约 192KB/s 无上限增长，长会话必 OOM。
    this.stopAudio();
    this.captureStream = stream;
    this.captureSource = source;
    // 坑：此前完全没有 track ended 检测。system 模式用户点"停止共享"、被捕获标签页被关闭、
    // 音频设备拔出时，MediaStreamAudioSourceNode 只会输出静音 —— worklet 照常送全零帧，
    // pipeline 保持 Running，界面"正常"但永远不会再出字幕，且没有任何错误提示。
    // 现在统一由 watchCaptureTracks 挂监听（与 adoptCaptureStream 共用、幂等），并把
    // "音频轨丢失"与"画面轨/来源被关"分成两条文案上报。
    this.watchCaptureTracks(stream);
    // 坑：监听挂得再早也救不回"事件已经发过"的情况（ended 只发一次）。接线前就已经死掉的
    // 流必须在这里就地判掉：否则 worklet 会开出一条只送全零帧的采集，界面停在"识别中"、
    // 一个字都不出，用户只能靠刷新页面自救 —— 这正是"系统音频启动有概率静默失败"。
    // 判掉时给的是"轨道中断"的文案（而不是旧的"停止共享/标签页被关闭"），并把用户能做的
    // 下一步（重新点开始，此时模型已常驻预热，重开很快）说清楚。
    if (audioDeadBeforePipe) {
      this.reportSourceEnded(stream, 'sourceAudioTrackLost', '音频轨在接入管道前已结束（浏览器/音频设备层面的中断），不再挂一场没有声音的会话');
      this.sink.requestStop();
      return;
    }
    // 坑：tab 模式必须建 <audio> 回放——被捕获标签页的声音经捕获流转发，不回放就是静音；
    // system 模式是系统环回（loopback），原声照常出扬声器，回放反而造成回声，绝不能开；
    // mic 模式同理——回放麦克风=外放回声啸叫，也绝不能开。
    if (source === 'tab') {
      this.audioEl = document.createElement('audio');
      this.audioEl.srcObject = stream;
      this.audioEl.play().catch(() => {});
    }

    if ((self as any).AudioWorklet) {
      try {
        await this.startWorkletCapture(stream);
        return;
      } catch (e) {
        this.log('AudioWorklet 启动失败，降级: ' + e);
      }
    }
    this.startFallbackCapture(stream);
  }

  private async startWorkletCapture(stream: MediaStream) {
    // ponytail: AudioWorklet 在独立音频线程持续读帧，主线程标点阻塞时照常缓冲
    const ctx = new AudioContext();
    this.audioCtx = ctx;
    // E1：建 ctx 之后整段包 try —— 失败时（addModule 被 CSP 拦、worklet 文件缺失、
    // 建节点抛错）必须**在这里**就把 ctx 关掉：调用方随后会降级到 ScriptProcessor 并用
    // 新 ctx 覆盖 this.audioCtx，旧 ctx（连同它的 MediaStreamSource）就再没人能 close ——
    // Chrome 单文档约 6 个硬件音频上下文上限，几次降级后 new AudioContext() 直接抛错，
    // 表现为"用几次之后彻底没声音"。
    try {
      const source = ctx.createMediaStreamSource(stream);
      await ctx.audioWorklet.addModule(this.resolveUrl('audio-worklet-processor.js'));
      // 坑：await 之后必须核对 audioCtx 是否仍是自己。await 期间可能已有更新的一次初始化
      // 接管；继续往下就会在"已不是当前"的 ctx 上建节点，而旧 ctx 无人 close。
      if (this.audioCtx !== ctx) { ctx.close().catch(() => {}); return; }

      const node = new AudioWorkletNode(ctx, 'audio-buffer', {
        processorOptions: { pushMs: this.pushMs },
      });
      this.workletNode = node;
      source.connect(node);
      // 坑：AudioWorkletNode 在"只有上游连接、自身不接下游"时 process() 是否仍被渲染图拉取，
      // 依赖实现与版本细节。用 gain=0 桥接到 destination：链路保持活跃且完全静音。
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;
      node.connect(muteGain);
      muteGain.connect(ctx.destination);
      // 坑（WL1）：process() 抛错后 worklet 会被规范**永久停用**（节点输出恒静音、不可复活），
      // 而它是本场唯一的出块口 —— 不接这个事件就变成"界面在跑、永远没字幕、也不报错"的
      // 幽灵会话。与上面"挂起/未启动"同一收敛口径：上报 ERROR，由宿主 cleanupAll/stopSession 收敛。
      node.onprocessorerror = () => {
        if (this.audioCtx !== ctx || this.workletNode !== node) return;
        this.log('AudioWorklet 处理线程异常，采集已停止');
        this.sink.toPanel({ type: 'ERROR', message: '音频处理线程异常（worklet 已停止），请重新开始识别' });
      };

      // 坑：文档冷启动时可能没有用户激活，AudioContext 会以 suspended 启动；此时渲染图不推进、
      // worklet 永不回包 —— "无音频、无字幕、无报错，界面停在运行中"。运行中被系统挂起
      // （休眠、音频设备切换）是同一类故障，所以 statechange 一并监听。
      let everRunning = false;
      ctx.onstatechange = () => {
        if (this.audioCtx !== ctx) return;
        this.log('AudioContext 状态: ' + ctx.state);
        if (ctx.state === 'running') { everRunning = true; return; }
        if (everRunning) {
          everRunning = false;
          this.sink.toPanel({ type: 'ERROR', message: `音频输出被系统挂起（${ctx.state}），识别已停止` });
        }
      };
      if (ctx.state !== 'running') {
        try { await ctx.resume(); } catch (e) { this.log('AudioContext resume 失败: ' + e); }
      }
      if (this.audioCtx !== ctx) { ctx.close().catch(() => {}); return; }
      if (ctx.state !== 'running') {
        this.log('AudioContext 未能进入 running: ' + ctx.state);
        this.sink.toPanel({ type: 'ERROR', message: `音频输出未启动（AudioContext ${ctx.state}），请重新开始识别` });
        return;
      }

      node.port.onmessage = (e: MessageEvent) => {
        // 坑：旧采集链的迟到回包必须丢弃，否则被接管后旧 worklet 仍会把音频喂给当前
        // pipeline（两份音频交错），表现为识别结果抖动/串音。
        if (this.audioCtx !== ctx) return;
        if (e.data && e.data.audio) {
          const buf = new Float32Array(e.data.audio);
          if (buf.length > 0) {
            this.recordLevel(buf);
            // 坑：采样率取本地 ctx 而不是类字段!——后者在停机/接管后为 null，
            // 会在迟到回包里抛未捕获 TypeError。
            const sr = e.data.sampleRate || ctx.sampleRate;
            const t0 = performance.now();
            this.pipeline?.feedAudio(sr === 16000 ? buf : resample(buf, sr, 16000));
            // 口径随出块模式切换（见 scheduleFlush 的注释）：
            //   pull：回包由我们发的 flush 触发，RTT 有意义（t0 - lastFlushSentAt）。
            //   push：回包由音频线程自己发出，与任何一次 flush 都没有因果关系，
            //         那个差值只会是"距上次 flush 的陈旧时间"，数值系统性失真——
            //         所以 push 下只统计本块的同步处理耗时。
            const rtt = this.pushMs > 0 || this.lastFlushSentAt <= 0
              ? 0
              : Math.max(0, t0 - this.lastFlushSentAt);
            this.recordLatency(rtt, performance.now() - t0);
          }
        }
      };

      // 只在 pull 模式下跑 flush 定时器链。push 模式下 worklet 自己出块，这条链纯属多余，
      // 而且它写下的 lastFlushSentAt 会让延迟指示显示出虚假的 RTT（见上面的口径说明）。
      if (this.pushMs > 0) return;

      const scheduleFlush = () => {
        this.flushTimer = setTimeout(() => {
          // 坑：本定时器链必须能自杀。stopAudio() 会 clearTimeout 停掉当前链，但若期间已有
          // 更新的一次初始化接管（audioCtx 换人），这条旧链会被自己重新续上，导致两个 60ms
          // 循环向同一节点重复发 flush（音频被切成碎片块）。每轮先核对代次再续。
          if (this.audioCtx !== ctx) return;
          this.lastFlushSentAt = performance.now();
          node.port.postMessage('flush');
          scheduleFlush();
        }, 60);
      };
      scheduleFlush();
    } catch (e) {
      ctx.close().catch(() => {});
      if (this.audioCtx === ctx) this.audioCtx = null;
      throw e;   // 让调用方按既有逻辑降级到 ScriptProcessor
    }
  }

  private startFallbackCapture(stream: MediaStream) {
    // 坑（同 mic-capture 的去 16k 改动）：不能强制 `new AudioContext({ sampleRate: 16000 })`。
    // Firefox 在 createMediaStreamSource 发现上下文采样率与轨道原生采样率不一致时直接抛
    // NotSupportedError（"Connecting AudioNodes from AudioContexts with different sample-rate
    // is currently not supported."），系统音频一旦降级到这条路径就必挂；Chrome 只告警，
    // 但源节点是否真的重采样没有保证（静默无声）。下面本来就按 ctx.sampleRate 重采样到 16k。
    const ctx = new AudioContext();
    this.audioCtx = ctx;
    // E11：与 E1 同源 —— 建图阶段（createMediaStreamSource / createScriptProcessor）抛错时
    // 这个 ctx 也没人关，而它已挂在 this.audioCtx 上；泄漏几个就会撞上 Chrome 的上下文上限。
    try {
      const source = ctx.createMediaStreamSource(stream);
      const node = ctx.createScriptProcessor(16384, 1, 1);
      node.onaudioprocess = (e) => {
        const buf = new Float32Array(e.inputBuffer.getChannelData(0));
        this.recordLevel(buf);
        const t0 = performance.now();
        this.pipeline?.feedAudio(ctx.sampleRate === 16000 ? buf : resample(buf, ctx.sampleRate, 16000));
        this.recordLatency(0, performance.now() - t0);
      };
      source.connect(node);
      // 坑：ScriptProcessorNode 只有被下游拉取时才会驱动；但绝不能直连 destination——
      // 宿主页/回放端已在播放该流，直连会造成声音双重播放。经 gain=0 桥接：活跃且静音。
      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;
      node.connect(muteGain);
      muteGain.connect(ctx.destination);
      ctx.resume().catch(() => {});
      this.fallbackCleanup = () => {
        node.disconnect();
        muteGain.disconnect();
        source.disconnect();
        ctx.close().catch(() => {});
      };
    } catch (e) {
      ctx.close().catch(() => {});
      if (this.audioCtx === ctx) this.audioCtx = null;
      throw e;
    }
  }

  // ================= 消息 / wasm =================

  // 状态文案（"正在加载模型" / "正在等待音频" / "请选择要共享的屏幕"）走**独立通道**，
  // 不借用 TEXT_CHANGED。各音源的真实阶段顺序并不统一（tab：先加载模型后取权限；
  // system：先取权限后加载模型），所以由每个分支在自己的真实转换点调用。
  // key 为空表示清除状态文案。
  private sendStatus(key: string) {
    const payload = { type: 'STATUS_TEXT', key };
    this.sink.toDisplay(payload);
    this.sink.toPanel(payload);
  }

  private createRecognizer(msg: InitOptions) {
    const r1 = msg.endpointRule1 ?? 0.8;
    const r2 = msg.endpointRule2 ?? 0.6;
    const r3 = msg.endpointRule3 ?? 15;
    const recCfg: any = {
      rule1MinTrailingSilence: r1,
      rule2MinTrailingSilence: r2,
      rule3MinUtteranceLength: Math.round(r3),
    };
    // 热词：仅当非空才切 modified_beam_search 并烘焙 hotwordsBuf（wasm 一次性嵌入配置，
    // 无 per-stream 热更新；空列表完全不改默认 greedy 行为）。
    // 坑：: # @ 是 sherpa 热词保留语法前缀，@ 会 std::stof 抛异常导致 recognizer 创建崩溃
    // （C++ std::invalid_argument 以裸指针形式透出），这里直接丢弃这类 token。
    if (Array.isArray(msg.hotwords) && msg.hotwords.length) {
      // E4：元素类型不能信任（偏好被手工编辑/旧版本写入/宿主 bug 都可能塞进数字或 null，
      // 直接 .trim() 会抛 TypeError → 整场启动失败并报"Pipeline启动失败"，用户根本猜不到
      // 是热词里的一个坏值）。统一 String(...) 后再过滤。
      const buf = msg.hotwords
        .map((w: unknown) => String(w ?? '').trim())
        .filter((w: string) => !!w && !/^[:#@]/.test(w))
        .join(' ');
      if (buf) {
        recCfg.decodingMethod = 'modified_beam_search';
        recCfg.hotwordsBuf = buf;
        recCfg.hotwordsBufSize = new TextEncoder().encode(buf).length;
        recCfg.hotwordsScore = 1.5;
      }
    }
    // 坑：模型是逐字词表（cjkchar），英文整词查不到 ID 时 wasm 会为每个失败词刷屏打日志
    // （"Cannot find ID for token"）——大表里几个英文词就能灌爆 console 卡死页面。
    const origErr = console.error;
    const origLog = console.log;
    const swallow = (...a: unknown[]) => {
      const s = String(a[0] ?? '');
      if (s.includes('Cannot find ID for token') || s.includes('Failed to encode some hotwords')) return;
      origErr(...a);
    };
    console.error = swallow as typeof console.error;
    console.log = swallow as typeof console.log;
    try {
      (window as any).__recognizer = createOnlineRecognizer((window as any).Module, recCfg);
    } finally {
      console.error = origErr;
      console.log = origLog;
    }
  }

  // 脚本注入只做一次（INIT 重启不重复注入，WASM 无法二次加载模型）。
  // 坑：失败必须复位实例字段，否则会永久缓存一个 rejected promise——纯 Web 版首次点
  // 「开始」时模型还没装（注入被门卫拦下），用户按引导导入模型后再点开始时，
  // ensureScripts 会直接返回那个旧的 rejected promise，永远加载不起来。
  // 模块级 wasmScriptsReady 同样会复位（见 injectWasmScripts），两处都要清。
  private ensureScripts(): Promise<void> {
    if (!this.scriptsReady) {
      this.scriptsReady = injectWasmScripts(this.resolveUrl).catch((e) => {
        this.scriptsReady = null;
        throw e;
      });
    }
    return this.scriptsReady;
  }

  // 坑：preload.js 只在 onRuntimeInitialized 成功时置 __wasmReady，失败时没有任何信号，
  // 所以这里只能靠超时兜底。超时即认定 WASM 初始化失败，抛错走 INIT 的异常通道；
  // 否则轮询永不退出，会话永远停在"等待识别"且无任何错误上报。
  private async waitForWasm(epoch: number): Promise<void> {
    await this.ensureScripts();
    if ((window as any).__wasmReady) return;
    this.log('等待 WASM 加载...');
    const deadline = Date.now() + 30_000;
    while (!(window as any).__wasmReady) {
      // E5：会话已被 STOP/新 INIT 作废就立刻返回（调用方紧接着就有代次校验会安全收尾），
      // 别再空转最多 30 秒、白占定时器与 CPU。
      if (epoch !== this.sessionEpoch) return;
      if (Date.now() > deadline) {
        throw new Error('WASM 初始化超时（30s），模型可能加载失败');
      }
      await new Promise(r => setTimeout(r, 200));
    }
    this.log('WASM 已就绪');
  }

  // 坑：该 wasm 构建没编 getExceptionMessage，C++ throw 会变成 emscripten 抛出的裸指针
  // （__cxa_exception 对象地址，就是个数字）。按 libc++/emscripten 布局手动解码：
  //   excPtr 指向异常对象的开头；-20 处是 typeinfo*；对象体是 { vptr, std::string }，
  //   with 字段是 libc++ long-mode std::string（首 4 字节即字符串堆指针）。
  async describeWasmException(e: any): Promise<string> {
    if (typeof e !== 'number') return String(e?.message || e);
    try {
      const M = (window as any).Module;
      const read32 = (p: number) => M.HEAPU32[p >> 2];
      const typeinfo = read32(e - 20);
      const type = typeinfo ? M.UTF8ToString(read32(typeinfo + 4)) : '(no typeinfo)';
      let msg = '';
      for (const off of [4, 8, 12, 16]) {
        const w = read32(e + off);
        if (w > 0 && w < M.HEAPU8.length) {
          const s = M.UTF8ToString(w);
          if (s) { msg = s; break; }
        }
      }
      if (!msg) {
        const b: number[] = [];
        let i = 0;
        while (i < 128) {
          const c = M.HEAPU8[e + 4 + i];
          if (!c) break;
          b.push(c); i++;
        }
        msg = String.fromCharCode(...b);
      }
      return `WASM C++ 异常: ${type} | ${msg || '(无消息)'}`;
    } catch (err) {
      return `WASM 异常指针 ${e}（解码失败: ${err}）`;
    }
  }
}

// ================= 宿主无关的纯函数 =================

// —— wasm 脚本注入：**文档级一次性** ——
// 坑：必须放在模块作用域而不是实例字段里。注入状态若挂在实例上，出现第二个实例
// （未来的重连/多会话策略）就会把 sherpa-onnx-wasm-main-asr.js 再求值一遍——
// 那个加载器用 `var Module = typeof Module != "undefined" ? Module : {}` 复用已有
// Module，二次求值会重新注册运行时、撞上"模型二次加载导致 WASM 堆崩溃"。
// 如今扩展 offscreen 与 Web 面板页都持有模块级单例引擎，这条防线是按最坏情况设防的。
let wasmScriptsReady: Promise<void> | null = null;

//: 已**成功求值**过的 wasm 脚本（键是 WASM_SCRIPTS 里的原始 src）。
//: 为什么必须记：注入失败时 wasmScriptsReady 会被复位以允许重试（网络/路径问题修好后
//: 重开会话应能恢复），但重试不能把已经求值成功的脚本再注入一遍 —— 那些加载器都用
//: `var Module = typeof Module != "undefined" ? Module : {}` 复用已有 Module，二次求值会
//: 重新注册 emscripten 运行时并撞上"模型二次加载导致 WASM 堆崩溃"（只能 F5）。
const injectedWasmScripts = new Set<string>();

// 当前 window.__recognizer 是按哪套配置（端点阈值 + 热词）建出来的。null = 尚未建过。
// 配置在 createOnlineRecognizer 时一次性烘焙，配置变了必须 free 重建（见 init 里的比对）；
// 没有它的话，Web 版页面常驻时第二场会话起改阈值/热词永不生效。
let recognizerCfgKey: string | null = null;

function injectWasmScripts(resolveUrl: (p: string) => string): Promise<void> {
  if (wasmScriptsReady) return wasmScriptsReady;
  wasmScriptsReady = (async () => {
    // 坑：wasm 目录基址必须在 preload.js **求值前**挂好。preload.js 的 locateFile
    // 依赖它拼 .wasm/.data 的 URL；抽成宿主无关后由这里显式提供
    // （扩展=chrome-extension://…/wasm/，Web=同目录绝对 URL）。
    (window as any).__easysubWasmBase = resolveUrl('wasm/');
    let imported = false;
    try {
      const blob = await getModelFile(ASR_DB_KEY);
      if (blob && blob.size > 0) {
        (window as any).__asrDataUrl = URL.createObjectURL(blob);
        imported = true;
      }
    } catch { /* IndexedDB 不可用：按"没有导入过"处理，下面还有包内探测兜底 */ }

    // 门卫（纯 Web 版必需）：既没有包内 .data、也没有用户导入的模型时**不要注入 wasm 脚本**。
    // 坑：这个 wasm 是 pthreads 构建，main loader 一求值就会 new WebAssembly.Memory({shared:true})
    // 并拉起 4 个 em-pthread worker；模型缺失时它先 fetch 一个 404 的 .data，再在
    // worker 池初始化上抛 DataCloneError（要 crossOriginIsolated）——运行时会落在半初始化
    // 状态，用户随后即使导入模型也难恢复。宁可不加载，直接抛一条宿主能识别的错误，
    // 由面板弹"下载/导入模型"引导（扩展 full/lite 版包内自带，走不到这里）。
    // 坑：必须用三态探测，只有明确 absent 才算缺模型；unknown 一律照旧注入，
    // 让加载器去给出真实错误。三态只在 Web 托管场景生效——扩展侧 probeBundledResource
    // 保持 master 的布尔语义（chrome-extension:// 取不存在的资源是 fetch 抛错而非 404），
    // 所以 full/lite 版恒为 present，nomodel 版缺模型时在这里干净地抛 ERR_MODEL_MISSING
    // （由宿主弹下载/导入引导），不会像旧实现那样先起 pthread 运行时再炸在半路。
    if (!imported && (await probeBundledResource(ASR_DATA_PATH)) === 'absent') {
      throw new Error(ERR_MODEL_MISSING);
    }
    // preload.js 只在宿主没自带时注入（扩展的 offscreen.html 静态加载了它，
    // 重复注入会把已初始化的 Module 整个换掉）
    // 注入幂等：成功过的 src 记进 injectedWasmScripts，重试（wasmScriptsReady 被复位后）
    // 一律跳过 —— 这是 A5：以前无条件重注入会把已求值的加载器再求值一遍 → WASM 堆崩溃。
    const inject = async (src: string): Promise<void> => {
      if (injectedWasmScripts.has(src)) return;
      await new Promise<void>((resolve, reject) => {
        const el = document.createElement('script');
        el.src = resolveUrl(src);
        el.onload = () => { injectedWasmScripts.add(src); resolve(); };
        el.onerror = () => reject(new Error(`加载 ${src} 失败`));
        document.body.appendChild(el);
      });
    };
    if (typeof (window as any).Module === 'undefined') await inject('wasm/preload.js');
    for (const src of WASM_SCRIPTS) await inject(src);
  })().catch((e) => {
    // 注入失败必须允许重试（网络/路径问题修好后重开会话应能恢复），
    // 否则一次失败会被永久记忆化，用户只能刷新页面。
    wasmScriptsReady = null;
    throw e;
  });
  return wasmScriptsReady;
}


interface TransJob {
  kind: 'final' | 'stream' | 'backlog';
  seq: number;
  text: string;
  at: number;
  attempts?: number;
}

export interface TranslateTestResult {
  ok: boolean;
  text?: string;
  error?: string;
  debug?: any;
}

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

// 坑：ASR 输出全大写，标点模型对英文句也常给中文全角标点——这种"全大写+中文标点"
// 形态远超出翻译模型的训练分布，质量掉得厉害。翻译前规范化：全角标点→半角，英文
// 按句转"句首大写其余小写"（中文句子无大小写概念，原样放行）。
// 句子边界：半角/全角句号问号叹号后跟空白（标点归属前一句，保留原样不断章取义）
export function sentenceCase(text: string): string {
  return text.split(/(?<=[.!?。！？])\s+/).map((sentence) => {
    if (CJK_RE.test(sentence)) return sentence;
    const mi = sentence.search(/[A-Za-z]/);
    if (mi === -1) return sentence;
    // 逐词规范化**复用 punctuator 那一份**（缩写白名单 US/API/GPT、含数字 token、连字符
    // 复合词都原样保留）。这里以前是"句中一律小写"，会把 punctuator 刚保留好的缩写再写坏
    // （F2：显示 "US officials use the API" 变成 "Us officials use the api"）。
    const norm = normalizeSentenceCase(sentence);
    // 句首那个字母仍要显式大写：normalizeSentenceCase 认的"句首"是串首或句末标点之后，
    // 而这里每句是独立切出来的、可能以引号/括号开头（如 `"HELLO`），否则句首会留在小写。
    const at = norm.search(/[A-Za-z]/);
    const head = norm.slice(0, at);
    const rest = norm.slice(at);
    // 独立的 "i" → "I"：用**前瞻**而不是把尾随空白一起吃掉 —— 后者在连续出现时
    //（"i i think"）只能改到第一个（前一个匹配把分隔空白消费掉了）。
    return head + rest.charAt(0).toUpperCase() + rest.slice(1).replace(/(^|\s)i(?=\s|$)/g, '$1I');
  }).join(' ');
}

// 显示用：只去全大写，保留标点模型打的中文标点断句
export function displayCase(text: string): string {
  return sentenceCase(text);
}

/**
 * 宿主送来的 PCM 采样率 → 引擎实际使用的输入采样率（缺省 16 kHz）。
 * 为什么单独抽出来：`feedMicChunk` 里原来写的是 `sampleRate || 16000`，它决定"要不要重采样" ——
 * 48 kHz 的块如果漏带 sampleRate，会被当成 16 kHz **原样喂进识别器**，结果是 3 倍速/乱码，
 * 而且**没有任何报错**（最难归因的一类故障）。抽成纯函数才能把这条判定钉进测试
 * （tests/resample.test.mjs 的"生产侧采样率判定"）。
 * 语义与原表达式完全一致：undefined / 0 / NaN 都按 fallback 处理。
 */
export function pickInputRate(sampleRate?: number, fallback = 16000): number {
  return sampleRate || fallback;
}

export function normalizeForTranslate(text: string): string {
  // 坑：这组正则**必须带 g** —— 漏掉时 String.replace 只替换第一个全角标点，
  // 长句里后面所有「，。？！」都原样送进翻译模型，等于这条规范化基本没生效。
  // （字符类无捕获组、回调只收单个参数，所以 g 不会带来 lastIndex 状态问题。）
  const full = /[\uFF0C\u3001\u3002\uFF1F\uFF01\uFF1B\uFF1A\u201C\u201D\u2018\u2019\uFF08\uFF09\u3010\u3011]/g;
  const half = {
    '\uFF0C': ',', '\u3001': ',', '\u3002': '.', '\uFF1F': '?', '\uFF01': '!', '\uFF1B': ';', '\uFF1A': ':',
    '\u201C': '"', '\u201D': '"', '\u2018': "'", '\u2019': "'", '\uFF08': '(', '\uFF09': ')',
    '\u3010': '[', '\u3011': ']',
  } as Record<string, string>;
  const t = text.replace(full, (ch) => half[ch] ?? ch);
  return sentenceCase(t);
}
