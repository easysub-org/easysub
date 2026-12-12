// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
//
// 页面媒体采音（**内容脚本**，按需注入；只在扩展端使用，Web 版没有这个音源）。
//
// 为什么需要它：手机/平板的扩展平台没有 `tabCapture`（Edge 官方 API 支持表：仅
// Windows/Linux/Mac），而 `getDisplayMedia` 的音频轨在移动端一律不可用 —— 于是"采集
// 当前标签页的声音"只剩一条路：**直接从页面里的 <video>/<audio> 取音频**。
//
// 成熟做法照抄 vantezzen/skip-silence（MIT，470★，生产环境验证过）：
//   ① 用**捕获阶段**的媒体事件监听 document：媒体事件不冒泡、但能捕获，动态插入的元素
//      也能覆盖，不需要 MutationObserver；
//   ② `createMediaElementSource()` 对每个元素**只能调用一次**（永久改道），所以按元素
//      缓存音频图（WeakMap）；
//   ③ AudioWorklet 从 web_accessible_resources 加载，跑在音频线程 —— 切到别的标签页、
//      计时器被节流时仍按 128 帧稳定回调，不会断流。
//
// 与 skip-silence 的差别：它的 worklet 只回报 RMS（用来跳静音）；我们的 worklet 把 PCM
// 分帧回传，经 background 转投 offscreen 里的识别引擎（16k 重采样在引擎侧做）。
//
// 覆盖边界（会在面板提示里写明）：
//   ✓ 普通 <video>/<audio>、MSE/blob 播放器（B 站/YouTube 网页）、同源 iframe
//   ✗ DRM/EME（静音）、跨域且无 CORS 的媒体（静音）、跨域 iframe、纯 WebAudio 播放器

interface PageAudioGraph { node: AudioWorkletNode; source?: MediaElementAudioSourceNode }

const INSTANCE_KEY = '__easysubPageAudio';
const DIAG_SILENCE_AFTER_CHUNKS = 12;

interface PageAudioState {
  running: boolean;
  port: chrome.runtime.Port | null;
  ctx: AudioContext | null;
  workletReady: boolean;
  graphs: WeakMap<HTMLMediaElement, PageAudioGraph>;
  /** 已接入的 { 元素, 源节点 }（可迭代，用于回收）：元素被页面移除后必须 disconnect 它的
   *  源节点 —— 否则混音总线（state.mix）会一直强引用源节点，媒体元素随之永不回收，
   *  attachedCount 只增不减（SPA 反复换播放器时 CPU/内存缓增）。
   *  可选：跨注入共享下来的旧 state 可能没有这个字段，访问处一律用 `||= new Set()` 迁移。 */
  sourceNodes?: Set<{ el: HTMLMediaElement; source: MediaElementAudioSourceNode }>;
  /** **确认不可重接**的媒体元素：只有 attach 真的抛过 "already connected"（该元素已被别处
   *  createMediaElementSource 改道，每元素只能成功一次）才记进来，attach 据此直接跳过，
   *  避免每次 scan 都白跑一遍并刷 diag。
   *  语义注意（本轮收紧）：它**不再**表示"疑似离场"—— 离场元素由 reclaimDetached 只摘账本、
   *  不断开连接，插回后仍然有声。
   *  WeakSet：不持有元素引用（元素仍可被回收）。
   *  可选：跨注入共享下来的旧 state 可能没有这个字段，访问处用 `||= new WeakSet()` 迁移。 */
  unrevivable?: WeakSet<HTMLMediaElement>;
  /** 已接入元素的**累计**计数（只增，供 diag 对照"当前还挂着几个"——当前数量看
   *  sourceNodes.size；台账 PA2 删掉了只写不读的 `elements: WeakSet` 死字段）。 */
  attachedCount: number;
  /** 混音总线 + 唯一的 worklet 节点（所有媒体元素汇到这里，避免多节点交错/多份 worklet）。 */
  mix: GainNode | null;
  tap: AudioWorkletNode | null;
  chunks: number;
  silentChunks: number;
  silenceReported: boolean;
  suspendedReported: boolean;
  listenersBound: boolean;
  /** 最近一次收到 PAGE_AUDIO_START 的会话代次：用来忽略迟到的旧 STOP
   *  （快速停止→开始时，旧清理消息不能把新会话停掉）。 */
  epoch: number;
  /** 初始化中的 promise（见 ensureContext）：放在共享 state 上，重复注入的脚本副本
   *  才会等同一个初始化，而不是各自再建一个 AudioContext。 */
  ctxInit: Promise<AudioContext | null> | null;
}

function createState(): PageAudioState {
  return {
    running: false,
    port: null,
    ctx: null,
    workletReady: false,
    graphs: new WeakMap(),
    sourceNodes: new Set(),
    unrevivable: new WeakSet(),
    attachedCount: 0,
    mix: null,
    tap: null,
    chunks: 0,
    silentChunks: 0,
    silenceReported: false,
    suspendedReported: false,
    listenersBound: false,
    epoch: 0,
    ctxInit: null,
  };
}

const state: PageAudioState = ((window as any)[INSTANCE_KEY] as PageAudioState | undefined)
  ?? createState();
(window as any)[INSTANCE_KEY] = state;

function diag(text: string): void {
  try { state.port?.postMessage({ type: 'PAGE_AUDIO_DIAG', text }); } catch { /* 端口已断，忽略 */ }
}

/**
 * 本帧值不值得采集：只采**顶层帧**与**同源子帧**。
 * 内容脚本会被注入到所有帧（含广告等跨域 iframe），那些帧里的 <video>/<audio>
 * 与当前页面无关，混进识别管道只会产生噪声。
 */
function frameIsRelevant(): boolean {
  if (window.top === window) return true;
  try {
    // 同源子帧：能读到 top.location.origin；跨域会抛 SecurityError
    return window.top!.location.origin === location.origin;
  } catch {
    return false;
  }
}

// 初始化中的 promise 单例（存在共享 state 上，重复注入的脚本副本也共用）。**不能让并发
// attach 拿到"已赋值但 worklet 未就绪"的半成品 ctx**：scan() 是同步并发 attach 所有元素，
// 第二个调用会在 state.ctx 快路径拿到 ctx、又在 workletReady=false 处早退，于是除了 DOM
// 第一个元素外全部静默漏采（只有等到下一次 play/loadedmetadata 才恢复）。
async function ensureContext(): Promise<AudioContext | null> {
  if (state.ctx && state.workletReady) {
    // 无用户手势创建/被浏览器挂起时可能是 suspended：在 media 事件里尽力恢复一次
    if (state.ctx.state === 'suspended') void state.ctx.resume().catch(() => {});
    return state.ctx;
  }
  // 上一次初始化失败留下的半成品（catch 正常会清掉；这里防御历史状态/异常路径）：
  // 复用坏 ctx 会让 workletReady 永远为 false，本页剩余时间都采不到音。
  if (state.ctx && !state.ctxInit) {
    try { void state.ctx.close().catch(() => {}); } catch { /* 已关闭 */ }
    state.ctx = null;
    state.mix = null;
    state.tap = null;
    state.workletReady = false;
  }
  if (state.ctxInit) return state.ctxInit;
  const init = (async () => {
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext();
      state.ctx = ctx;
      // worklet 走 web_accessible_resources（见 manifest），必须用扩展 URL 加载
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('page-audio-worklet.js'));
      // 自动播放策略：内容脚本创建的 AudioContext 可能以 suspended 启动，渲染图不推进
      // = worklet 永远不回包。尤其"页面已经在播放、用户才点开始"时不会再有 play 事件
      // 来救——这里必须主动 resume（无手势时可能失败，由 media/pointerdown 再兜底）。
      void ctx.resume().catch(() => {});
      // 混音总线 + 唯一 worklet：位置与生命周期与 ctx 绑定（**只建一次**，stop 时不销毁）
      const mix = ctx.createGain();
      const tap = new AudioWorkletNode(ctx, 'page-audio-tap', { processorOptions: { frameSamples: 2048 } });
      mix.connect(tap);
      tap.connect(ctx.destination);   // 旁路：用户照常听见声音
      tap.port.onmessage = onFrame;
      state.mix = mix;
      state.tap = tap;
      state.workletReady = true;
      // 坑（WL1）：AudioWorklet 的 process() 抛错会被规范**永久停用**（节点输出恒静音、不可复活）。
      // 这条 worklet 同时是"旁路"，它一死页面视频/音频会整体变哑，而且没有任何报错。
      // 处理见 installTapErrorHandler / rebuildTap：**只重建 tap，保留 ctx 与 mix**。
      installTapErrorHandler(tap);
      diag(`worklet=ok ctx=${ctx.state} sr=${ctx.sampleRate}`);
      return ctx;
    } catch (e: any) {
      // 失败必须清掉半成品 ctx，否则下一次 ensureContext 会复用它并永久跳过 worklet
      // 初始化——用户表现为"本页从此再也采不到音，只能刷新页面"。
      try { if (ctx) void ctx.close().catch(() => {}); } catch { /* 已关闭 */ }
      if (state.ctx === ctx) state.ctx = null;
      state.mix = null;
      state.tap = null;
      state.workletReady = false;
      diag(`worklet 启动失败: ${e?.message || e}`);
      return null;
    }
  })();
  state.ctxInit = init;
  // 清理必须放在赋值**之后**：若初始化在第一个 await 前就同步失败，IIFE 的 finally
  // 会先于下面的赋值执行（那时清的是旧的 null），随后又把"已完成的 null promise"
  // 装回 state.ctxInit —— 之后每次 ensureContext 都命中它直接返回 null，永不重试。
  void init.finally(() => { if (state.ctxInit === init) state.ctxInit = null; });
  return init;
}

/**
 * 给 tap 挂"处理器崩溃"回调（WL1）。AudioWorklet 的 process() 抛错会被规范**永久停用**：
 * 节点输出恒静音且不可复活 —— 而这条 worklet 同时是页面的**旁路**，它一死页面音视频整体
 * 变哑、还不会有任何报错。所以必须有人接手重建。
 * 回调是**任务级**的（可能连发多次）：重建时用 `state.tap === node` 判"我是不是当前那一份"，
 * 避免同一次崩溃触发多次重建、或旧节点的迟到回调把新节点顶掉。
 */
function installTapErrorHandler(node: AudioWorkletNode) {
  node.onprocessorerror = () => {
    if (state.tap !== node) return;   // 已被更新的一次初始化/重建接管
    rebuildTap(node);
  };
}

/**
 * worklet 崩溃后的**只重建 tap**（保留 ctx 与 mix）。
 * 为什么不能像以前那样清掉 mix/tap、让 ensureContext 整条重建：旧路径会 close 旧 ctx，
 * 而已接入元素的源节点全绑在那个 ctx 上 —— 它们**永久失效**，偏偏 `graphs.has(el)` 又让
 * attach 早退，于是整页音频静默到刷新。这里 ctx/mix 原样保留，只把坏掉的 tap 换掉：
 * 已接入元素的连接不受影响，旁路与采集立即恢复。
 * 帧长参数与初始创建保持一致（frameSamples: 2048）。
 */
function rebuildTap(dead: AudioWorkletNode): void {
  const ctx = state.ctx;
  const mix = state.mix;
  if (!ctx || !mix || state.tap !== dead) return;   // 总线已拆 / 已被别的重建接管
  try {
    const t = new AudioWorkletNode(ctx, 'page-audio-tap', { processorOptions: { frameSamples: 2048 } });
    try { mix.disconnect(); } catch { /* 已断开 */ }
    mix.connect(t);
    t.connect(ctx.destination);   // 旁路：用户照常听见声音
    t.port.onmessage = onFrame;
    installTapErrorHandler(t);
    state.tap = t;
    state.workletReady = true;
    try { dead.disconnect(); } catch { /* 已断开 */ }
    diag('worklet processor 异常 → 已重建 tap（旁路与采集恢复）');
  } catch (e: any) {
    // 重建失败：退回旧路径（下次 ensureContext 会重建整条链）。**保留 mix** ——
    // 已接入元素的源节点还连着它，拆掉只会让下次恢复更晚、且没有任何好处。
    state.workletReady = false;
    state.tap = null;
    diag(`worklet 重建失败: ${e?.message || e}`);
  }
}

function onFrame(e: MessageEvent): void {
  const data = e.data as { samples?: Float32Array; rms?: number } | undefined;
  if (!data?.samples || !state.running || !state.port) return;
  state.chunks += 1;
  const rms = typeof data.rms === 'number' ? data.rms : 0;
  if (rms < 1e-4) state.silentChunks += 1;
  // 诊断：静音或 ctx 被挂起时只报一次，避免刷屏（真机排查全靠这几行）
  if (!state.silenceReported && state.chunks >= DIAG_SILENCE_AFTER_CHUNKS && state.silentChunks >= state.chunks - 1) {
    state.silenceReported = true;
    diag(`rms≈0（已收 ${state.chunks} 帧）：可能是 DRM/跨域媒体，浏览器不给音频数据`);
  }
  if (!state.suspendedReported && state.ctx?.state === 'suspended') {
    state.suspendedReported = true;
    diag('ctx=suspended（浏览器暂停了 AudioContext）：请再点一次播放/开始');
    void state.ctx.resume().catch(() => {});
  }
  try {
    state.port.postMessage({
      type: 'PAGE_AUDIO_CHUNK',
      audio: Array.from(data.samples),   // Port/消息都走结构化克隆，转数组最稳（同 MIC_CHUNK）
      sampleRate: state.ctx?.sampleRate || 48000,
      // 采集时刻（墙钟）：引擎侧用它算"从取出这一帧到进识别管道"的真实延迟，
      // 供字幕层右下角的延迟指示灯显示（这条链路没有 MediaStream，算不出 RTT）。
      ts: Date.now(),
    });
  } catch { /* 端口断开（会话结束/扩展重载）→ 下一次 stop 会清理 */ }
}

async function attach(el: HTMLMediaElement): Promise<void> {
  // 已**确认不可重接**的元素（attach 真抛过 already-connected，见下方 catch）：直接跳过，
  // 别每次都白跑一遍 ensureContext + 抛异常 + 打 diag。
  if (!state.running || state.graphs.has(el) || (state.unrevivable ||= new WeakSet()).has(el)) return;
  const ctx = await ensureContext();
  if (!ctx || !state.workletReady || state.graphs.has(el)) return;
  try {
    // P3：**先判总线、再做不可逆操作**。createMediaElementSource 是永久改道（每元素只能成功
    // 一次），而 onprocessorerror 的重建路径可能恰在上面 await 恢复后把 tap 换掉/置空 ——
    // 先改道再抛"总线未就绪"，等于把这个元素永久报废。
    const mix = state.mix;
    const tap = state.tap;
    if (!mix || !tap) throw new Error('音频总线未就绪');
    const source = ctx.createMediaElementSource(el);
    // 所有元素汇入**同一条混音总线** → 唯一的 worklet → destination：
    // ① 多元素不会各自发帧、互相交错；② 只跑一份 worklet；
    // ③ 旁路接回 destination（经 worklet 透传），用户照常听见声音。
    source.connect(mix);
    state.graphs.set(el, { node: tap, source });
    (state.sourceNodes ||= new Set()).add({ el, source });
    state.attachedCount = (state.attachedCount || 0) + 1;
    diag(`已接入媒体元素（累计 ${state.attachedCount}）`);
  } catch (e: any) {
    const m = String(e?.message || e);
    // 只有"该元素已被别处 createMediaElementSource 过"（每元素只能一次）是**不可逆**的，
    // 记进 unrevivable 停止重试；其它失败（总线未就绪、ctx 正在重建…）下次 scan/媒体事件
    // 还能再试，绝不能拉黑。
    if (/already connected|already been connected|different MediaElementSourceNode/i.test(m)) {
      (state.unrevivable ||= new WeakSet()).add(el);
    }
    diag(`接入媒体元素失败: ${m}`);
  }
}

/**
 * 回收"已经从页面移除"的元素**账目**（PA1 + 本轮保守化裁决）。
 * 为什么需要它：createMediaElementSource 是永久改道，混音总线会一直强引用源节点 →
 * 元素与解码器跟着泄漏（SPA 反复换播放器时音频图只增不减）。
 *
 * **本轮裁决：不主动 disconnect 源节点**（比原报告的两阶段更保守）。
 *  · 断开是**不可逆**的（每元素只能 createMediaElementSource 一次），而 SPA 常把同一个
 *    元素"摘下 → 插回"（React 重挂、影院模式切换）。一瞬 `isConnected===false` 就断开，
 *    会把它**永久静音** —— 比泄漏严重得多；
 *  · 保留连接对已离场元素无害：worklet 在 stopped 时不上报，AudioContext 是复用的单例；
 *  · 这里只摘账本（graphs + sourceNodes）：元素若被插回，源节点**仍然连着 mix**，声音与
 *    采集都照旧；attach 会重试一次，若该元素确实已被别处改道（createMediaElementSource 抛
 *    "already connected"），由 attach 的 catch 记进 `unrevivable` —— 黑名单语义是
 *    **确认不可重接**，不再是"疑似离场"。
 * 代价（知情接受）：永久离场的元素仍被 mix 引用、不会被回收；换来的是"绝不把仍在用的元素弄哑"。
 */
function reclaimDetached(): void {
  const nodes = (state.sourceNodes ||= new Set());
  for (const entry of nodes) {
    if (entry.el.isConnected) continue;
    // 图记录必须摘掉：否则元素插回 DOM 后 attach 会因 has(el) 早退，永远不再跟进
    state.graphs.delete(entry.el);
    nodes.delete(entry);
  }
}

function scan(): void {
  if (!state.running) return;
  if (!frameIsRelevant()) return;   // 跨域子帧不参与（广告 iframe 之类）
  const els = Array.from(document.querySelectorAll('video, audio')) as HTMLMediaElement[];
  if (!els.length) {
    reclaimDetached();   // 页面已没有任何媒体元素：把之前接过的全部回收掉
    diag('页面暂未发现 <video>/<audio>（等待播放）');
    return;
  }
  for (const el of els) void attach(el);
  reclaimDetached();
}

function onMediaEvent(ev: Event): void {
  const t = ev.target as HTMLMediaElement | null;
  if (!t || typeof (t as any).play !== 'function') return;
  if (t.tagName !== 'VIDEO' && t.tagName !== 'AUDIO') return;
  // 媒体开始播放 = 页面已有用户交互（用户点了播放）→ 借机恢复被浏览器挂起的 AudioContext。
  // 无手势创建的 AudioContext 可能是 suspended，不恢复就永远收不到 process() 回调。
  if (state.ctx?.state === 'suspended') void state.ctx.resume().catch(() => {});
  void attach(t);
}

/** 一次性手势兜底：点页面任意位置时再试一次 resume（部分浏览器只认手势）。 */
function resumeOnGesture(): void {
  const resume = () => {
    if (state.ctx?.state === 'suspended') void state.ctx.resume().catch(() => {});
  };
  document.addEventListener('pointerdown', resume, { capture: true, once: true });
}

function bindListeners(): void {
  if (state.listenersBound) return;
  state.listenersBound = true;
  // 捕获阶段：媒体事件不冒泡，但会在捕获阶段经过 document（skip-silence 验证过的做法）
  for (const type of ['play', 'playing', 'loadedmetadata']) {
    document.addEventListener(type, onMediaEvent, true);
  }
}

function unbindListeners(): void {
  if (!state.listenersBound) return;
  state.listenersBound = false;
  for (const type of ['play', 'playing', 'loadedmetadata']) {
    document.removeEventListener(type, onMediaEvent, true);
  }
}

function start(epoch?: number): void {
  // 记录本次启动的会话代次（旧 background 不带 epoch 时保持原值）。
  if (typeof epoch === 'number' && Number.isFinite(epoch)) state.epoch = epoch;
  // 已在运行且有端口：只补一次元素扫描（重复 START 幂等）。
  // 坑：若 running=true 但端口没建立（connect 抛异常的失败态），不能直接 return——
  // 那样之后每次开始都只 scan、永远不再连端口，页面音源静默失效到刷新。
  if (state.running) {
    if (state.port) { scan(); return; }
    state.running = false;
  }
  if (!frameIsRelevant()) return;   // 跨域子帧不参与（广告 iframe 之类）
  state.running = true;
  state.chunks = 0;
  state.silentChunks = 0;
  state.silenceReported = false;
  state.suspendedReported = false;
  try {
    const port = chrome.runtime.connect({ name: 'page-audio' });
    state.port = port;
    port.onDisconnect.addListener(() => {
      // 坑：断开回调是异步的。若用户很快又点了开始（stop→start），旧端口的回调可能在
      // 新端口已建立之后才到；无条件 `state.port = null; stop()` 会把新会话一起停掉。
      // 只处理"当前端口"的断开，旧端口的迟到通知一律忽略。
      if (state.port !== port) return;
      state.port = null;
      stop();
    });
  } catch {
    state.port = null;
  }
  // 页面已经在播放、用户才点开始：不会再触发 play 事件来 resume，这里先试一次。
  if (state.ctx?.state === 'suspended') void state.ctx.resume().catch(() => {});
  diag(`开始：media=${document.querySelectorAll('video, audio').length}`);
  // 上一次 stop() 让 worklet 停止上报了，这里恢复（AudioContext 与元素图是复用的）
  try { state.tap?.port.postMessage({ type: 'start' }); } catch { /* ignore */ }
  resumeOnGesture();
  bindListeners();
  scan();
}

function stop(): void {
  state.running = false;
  unbindListeners();
  // **不销毁 AudioContext / 不断开元素**：createMediaElementSource 对每个元素只能调用一次，
  // 关掉 ctx 或删掉映射后，本页第二次开始就再也接不回来了（会永久静音）。
  // 这里只让 worklet 停止上报（旁路照旧，用户仍能听见声音），端口断开即可。
  try { state.tap?.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
  try { state.port?.disconnect(); } catch { /* ignore */ }
  state.port = null;
}

// 同一文档里 background 每次「开始」都会 executeScript 注入一份本脚本（页面没刷新时
// 是同一个隔离世界）：裸注册会让 onMessage 监听器随启动次数线性累积，每条 START/STOP
// 被处理 N 次、scan() 也跑 N 次。先摘掉上一份监听器，保证每个文档只有一份。
const MSG_HANDLER_KEY = '__easysubPageAudioMsgHandler';
const msgHandler = (msg: any, _sender: any, sendResponse: any) => {
  if (msg?.type === 'PAGE_AUDIO_START') {
    const epoch = Number(msg.epoch);
    // 迟到的旧 START（停止/重启竞态里 150ms 后的重试）不能复活已停/新代次的会话。
    if (Number.isFinite(epoch) && epoch < state.epoch) {
      sendResponse({ ok: true, ignored: true });
      return;
    }
    start(epoch);
    sendResponse({ ok: true });
    return;
  }
  if (msg?.type === 'PAGE_AUDIO_STOP') {
    // 迟到的旧 STOP 不能停掉已经用更新代次启动的新会话（快速停止→开始时消息顺序
    // 不保证：cleanupAll 与下一次 START 来自两条独立异步链）。
    const epoch = Number(msg.epoch);
    if (Number.isFinite(epoch) && epoch < state.epoch) {
      sendResponse({ ok: true, ignored: true });
      return;
    }
    // 记住这条 STOP 的代次：之后若还有更旧的 START 重试到达，必须被忽略
    //（否则"停止→旧 START 重试"会复活一场已停的会话）。
    if (Number.isFinite(epoch)) state.epoch = Math.max(state.epoch, epoch);
    stop();
    sendResponse({ ok: true });
    return;
  }
  // 台账 PA3：这条**没有任何自动发送方** —— 端口方向是 page-audio → background（diag() 就是
  // 走端口上行），background 只收不转。保留它是**人工调试入口**：在扩展页控制台对目标 tab
  // 执行 `chrome.tabs.sendMessage(tabId, { type: 'PAGE_AUDIO_DIAG' })` 即可拿到页面音频的
  // 现场状态（排查"没字幕/没声音"时唯一能从外部看到 state 的手段），别为它加自动调用。
  // 摘要同时放进应答：会话没在跑时端口为空，diag() 什么也发不出去，只有返回值看得到。
  if (msg?.type === 'PAGE_AUDIO_DIAG') {
    const nodes = (state.sourceNodes ||= new Set());
    const summary = `media=${document.querySelectorAll('video, audio').length}`
      + ` attached=${nodes.size}/${state.attachedCount}`
      + ` worklet=${state.workletReady ? 'ok' : 'no'} ctx=${state.ctx?.state || 'none'}`
      + ` running=${state.running ? 'yes' : 'no'} chunks=${state.chunks}`;
    diag(`manual diag: ${summary}`);
    sendResponse({ ok: true, summary });
  }
};
const prevMsgHandler = (window as any)[MSG_HANDLER_KEY];
if (typeof prevMsgHandler === 'function') {
  try { chrome.runtime.onMessage.removeListener(prevMsgHandler); } catch { /* 旧上下文已失效 */ }
}
(window as any)[MSG_HANDLER_KEY] = msgHandler;
chrome.runtime.onMessage.addListener(msgHandler);

// 防重复注入：模块顶层不自动启动 —— 由 background 在会话开始时发 PAGE_AUDIO_START。
// 但若这条注入发生在"已经开始采集之后"（多帧/慢加载），主动对齐一次：
if (state.running) scan();
