// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
import { tSync } from './i18n';
import { storage, sendToHost } from './platform';

// —— 唯一事实源：页内字幕层（content.ts 注入脚本）与系统音频悬浮字幕窗（floating.ts）
// 共用同一份叠层实现，观感与交互由此天然一致，杜绝双份样式漂移。
// 宿主只需：①提供挂载目标 ②把各自消息入口接到 handle() ③决定何时 create()/destroy()。

export type OverlayBgMode = 'glass' | 'solid' | 'outline';

export interface OverlayOptions {
  // 拖拽位置持久化键：内容页与悬浮窗各自独立（避免互相覆盖坐标）
  storageKey?: string;
  // 挂载目标工厂（默认 document.body）：内容页用它做全屏迁移，悬浮窗挂进 pipRoot
  mountTarget?: () => HTMLElement;
  // 内容页需要监听 fullscreenchange 做全屏迁移，悬浮窗不需要
  trackFullscreen?: boolean;
  // 填充模式（悬浮窗/画中画宿主）：叠层铺满宿主窗口，拖边缩放窗口即缩放字幕区域
  // ——"字幕窗口与悬浮窗共同调节大小"的核心语义。页内卡片式的自由拖拽与
  // 位置持久化在此模式下无意义（要挪字幕直接挪窗口），一并关闭。
  fill?: boolean;
  // 填充模式恒为 fixed + 100vw/100vh（宿主 = 整个窗口）。原 absoluteFill 选项是死代码，
  // 全仓无调用方传 true，已删除。
  // 叠层内点了锁定按钮后的上行通道。扩展 = chrome.runtime.sendMessage（默认实现）；
  // 纯 Web 版的字幕浮窗与面板是**两个窗口**，chrome 消息不存在，必须换成跨窗口通道，
  // 否则浮窗里点锁定面板毫无反应（静默失效）。
  onLockChanged?: (locked: boolean) => void;
  /** 常驻提示被用户点掉后的收尾（悬浮窗用它"会话没在跑就关窗"，别留一个空窗）。 */
  onNoticeDismiss?: () => void;
}

const BG_MODES: OverlayBgMode[] = ['glass', 'solid', 'outline'];

const LOCK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 1 1 8 0v4"/></svg>';
const UNLOCK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8.5 11V7a3.5 3.5 0 0 1 6.5-2"/></svg>';
const CHEVRON_UP_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15"/></svg>';
const CHEVRON_DOWN_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';

// —— 延迟指示器 ——
// 颜色阈值（调整入口）：绿=优秀 <LATENCY_LOW_MS；黄=中 LOW–HIGH；红=高 >HIGH。
const LATENCY_LOW_MS = 200;
const LATENCY_HIGH_MS = 1000;
const LATENCY_GREEN = '#34c759';
const LATENCY_YELLOW = '#ffcc00';
const LATENCY_RED = '#ff3b30';
// 近句回看缓冲上限：转写内容可能涉及隐私，刻意只放内存、不写任何 storage，
// 随宿主销毁一并丢弃；跨会话留痕交给 popup 里已有的 tmspeech_transcript。
const RECENT_MAX = 10;

function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

export class Overlay {
  private storageKey: string;
  private mountTarget: () => HTMLElement;
  private trackFullscreen: boolean;
  private fill = false;
  private onLockChanged: ((locked: boolean) => void) | null;
  private onNoticeDismiss: (() => void) | null = null;

  private overlay: HTMLDivElement | null = null;
  /** fill 模式的字幕文字栈：把上一句/当前句/译文包进一个可收缩容器（台账 U4）。
   *  没有它时 flex 居中的裁切会把首行与末行同时切掉；非 fill 模式下它只是普通块包裹。 */
  private stackEl: HTMLDivElement | null = null;
  private stackInner: HTMLDivElement | null = null;
  private prevEl: HTMLDivElement | null = null;
  private textEl: HTMLDivElement | null = null;
  private transEl: HTMLDivElement | null = null; // 实时翻译行（可选，位于当前句下方）
  private prevTransEl: HTMLDivElement | null = null; // 上一句最终译文行（可选）
  private lockBtn: HTMLButtonElement | null = null;
  private _locked = false;
  private _showPrev = true;
  private _prevOpacity = 0.35;
  private _pendingText = '';
  /** fill 模式：上一句按设置"应不应该显示"（与"因空间不足被临时隐藏"分开记）。 */
  private _prevWantedShown = false;
  // 最近一次 SENTENCE_DONE 的句序号（offscreen 下发；0=尚未见到完成句）。
  // 当前句序号 = lastDoneSeq + 1，译文消息按序号路由到当前句行或上一句行。
  private lastDoneSeq = 0;
  private recentSentences: { text: string; tr?: string; seq?: number }[] = []; // 新句在前，环形截断 RECENT_MAX
  private reviewBtn: HTMLButtonElement | null = null;
  private reviewPanel: HTMLDivElement | null = null;
  private reviewOpen = false;
  /** 回看面板是被 hover 自动展开的（台账 O12）：此时第一次点击只"确认打开"、不关闭。 */
  private openedByHover = false;
  private reviewCloseTimer: ReturnType<typeof setTimeout> | null = null;
  private _lang = 'zh_CN';
  /** 是否已收到运行中的 SET_LANG（面板切语言）。收到后 create() 的异步语言读取不能再覆盖它
   *  —— 那次读取是更早发起的，resolve 时可能带回旧语言。 */
  private _langFromMessage = false;
  /** 当前字幕行显示的是哪条状态文案（STATUS_TEXT 的 key）。语言中途切换时用它重译；
   *  一旦有真实字幕/状态被清除就置空，避免把已显示的字幕重新盖成"正在等待音频"。 */
  private _statusKey = '';
  /** 最近一次 STATUS_CHANGED 的状态（浮窗侧用来识别"新会话开始"；内容页收不到该消息）。 */
  private _lastStatus = '';
  /** 收到会话起点信号（STATUS_TEXT 'waiting'）但还不能确定是"新会话"还是"重连自愈"：
   *  内容页同样收不到 STATUS_CHANGED，靠这条标记 + 下一条消息的形态来区分（见 O1 注释）。
   *  重连会紧跟一条带 seq 的 OVERLAY_TEXT（RESEND_CURRENT_TEXT），此时要保留本场数据。 */
  private _sessionStartPending = false;
  /** 常驻提示元素（助手暂停/掉线/采集失败的**原因**）。 */
  private noticeEl: HTMLDivElement | null = null;
  private _lookbackEnabled = true;
  private _latencyEnabled = true;
  private _overlayBgMode: OverlayBgMode = 'glass';
  private _lastLatencyMs: number | null = null;
  private latencyWrap: HTMLDivElement | null = null;
  private latencyDot: HTMLDivElement | null = null;
  private latencyText: HTMLSpanElement | null = null;
  private latencyTip: HTMLDivElement | null = null;
  private dragState: {
    baseLeft: number; baseTop: number;
    startX: number; startY: number;
    // 最近一次经边界 rubberband 钳制后的位移。pointerup 落盘必须用它，
    // 而不是拿 e.clientX 重算——setPointerCapture 下指针可在窗口外释放，
    // 原始坐标不带钳制，松手瞬间叠层会"飞"出屏幕并被持久化（字幕从此找不到）。
    lastDx: number; lastDy: number;
  } | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** 叠层实例的代次（第七轮）：异步偏好读取（storage.get）完成后必须校验它。
   *  create/destroy 快速切换时，迟到回调会把消息写入的新状态覆盖回旧偏好，
   *  也会把样式写进新创建的 prevEl/textEl。0 = 尚未 create。 */
  private createGen = 0;
  /** 位置/尺寸持久化的 ResizeObserver（台账 P2-2）。必须持有引用并在 destroy 里 disconnect：
   *  它强引用被观察的元素，摘掉 DOM 后若不断开，observer 与整棵叠层子树都无法回收。 */
  private ro: ResizeObserver | null = null;

  constructor(options: OverlayOptions = {}) {
    this.storageKey = options.storageKey || 'tmspeech_overlay';
    this.trackFullscreen = options.trackFullscreen !== false;
    this.fill = options.fill === true;
    this.onLockChanged = options.onLockChanged ?? null;
    this.onNoticeDismiss = options.onNoticeDismiss ?? null;
    this.mountTarget = options.mountTarget
      || (() => (this.trackFullscreen ? this.fullscreenMount() : document.body));
    if (this.trackFullscreen) {
      // 进/出全屏时迁移挂载点（重复副本各自注册，appendChild 幂等，仅一层叠层）
      document.addEventListener('fullscreenchange', this.mountOverlay);
    }
  }

  // 全屏挂载：页面进 HTML5 全屏后，浏览器只绘制全屏元素及其子树，body 下其他节点不渲染。
  // 其它全屏元素（有普通容器）仍就近挂到全屏元素里：字幕能显示，position:fixed 坐标语义不变。
  // **已知限制**（台账 O3）：全屏元素本身就是媒体元素（video/audio/iframe…）时，把它挂到
  // 祖先容器是无效的——祖先根本不在全屏绘制树里（还会把叠层移出 body）。这种情况只能留在
  // body，表现就是"媒体元素自身全屏时无法叠加字幕"，不再假装修好了。
  private fullscreenMount(): HTMLElement {
    const el = document.fullscreenElement as HTMLElement | null;
    if (el && /^(VIDEO|AUDIO|IFRAME|EMBED|OBJECT)$/.test(el.tagName)) return document.body;
    return el || document.body;
  }

  private mountOverlay = () => {
    if (!this.overlay) return;
    this.mountTarget().appendChild(this.overlay);
  };

  create() {
    // 坑：存活判据必须是 isConnected，不能只判 this.overlay 非空。节点可能已经
    // "被移出 DOM"（宿主页面 SPA 换页重建容器、全屏迁移时挂载点被替换、或更新的
    // 副本在 create() 里摘除同 id 节点），而本实例的引用仍非空——只判非空会让
    // create() 永久早退：既画不出字幕，又让后续 OVERLAY_TOGGLE 的"复活"全部失效，
    // 表现为字幕突然消失且再也回不来（直到刷新）。此处改为发现节点已游离就重建。
    if (this.overlay && this.overlay.isConnected) return;
    // 节点已游离：走 destroy 的完整清理（尤其 latencyWrap/noticeEl 这些子节点引用）。
    // 只把 this.overlay 置空会留下陈旧引用，addLatencyIndicator 以为“已挂载”而永久跳过，
    // 重建后的字幕层再也没有延迟指示灯。
    if (this.overlay) this.destroy();
    // 台账（第七轮）：本次创建的代次。destroy 也会自增（在途回调随之作废）。
    const gen = ++this.createGen;
    const overlay = document.createElement('div');
    overlay.id = 'tmspeech-overlay';
    this.overlay = overlay;
    const s = overlay.style;
    s.position = 'fixed';
    s.zIndex = '2147483647';
    s.padding = '24px 32px';
    s.background = 'rgba(10,10,20,0.75)';
    s.backdropFilter = 'blur(16px) saturate(180%)';
    (s as any).webkitBackdropFilter = 'blur(16px) saturate(180%)';
    s.borderRadius = '16px';
    s.border = '1px solid rgba(255,255,255,0.08)';
    s.minWidth = '200px';
    s.maxWidth = '900px';
    s.overflow = 'hidden';
    s.userSelect = 'none';
    s.fontFamily = 'system-ui,-apple-system,sans-serif';
    s.boxShadow = '0 8px 48px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.04)';
    s.left = '50%';
    s.top = '50%';
    s.transform = 'translate(-50%, -50%)';
    if (this.fill) {
      // 填充模式：叠层 = 宿主窗口本身。字幕区域随窗口缩放（无独立宽高/圆角/居中偏移），
      // 文案用 flex 居中排布成"字幕条"观感；锁定/回看/延迟指示等绝对定位子元素不受影响。
      s.left = '0';
      s.top = '0';
      s.transform = 'none';
      // 填充模式的宿主恒为整个窗口：尺寸按视口取 100vw/100vh。
      s.width = '100vw';
      s.height = '100vh';
      s.minWidth = '0';
      s.maxWidth = 'none';
      s.borderRadius = '0';
      s.display = 'flex';
      s.flexDirection = 'column';
      s.justifyContent = 'center';
      s.alignItems = 'center';
      s.textAlign = 'center';
    }
    // 坑：上面内联样式写死的是 glass 观感，而 paintOverlayChrome 此前只在下方异步
    // storage 回调里才跑——solid/outline 用户每次创建叠层都会先闪一帧旧毛玻璃再切换。
    // 同步体内按当前 _overlayBgMode 立即重涂一次；异步回调读到的 prefs 若不同会再次覆盖。
    this.paintOverlayChrome();

    // 台账 O5：storage.get 可能 reject（扩展被重载后上下文失效、隐私模式等）。
    // 宽松读语义：读不到就当"未锁定"，但不能留下未处理的 rejection。
    storage.get('tmspeech_locked').then(r => {
      if (r.tmspeech_locked) { this._locked = true; this.applyLock(); }
    }).catch(() => {});

    storage.get('tmspeech_prefs').then(r => {
      // 台账（第七轮）：迟到的旧回调不能覆盖新状态/写进新节点
      if (gen !== this.createGen || !this.overlay) return;
      const prefs = (r['tmspeech_prefs'] as any) || {};
      this._showPrev = prefs.showPrev !== false;
      this._prevOpacity = (prefs.prevOpacity ?? 35) / 100;
      this._lookbackEnabled = prefs.lookbackEnabled !== false;
      this._latencyEnabled = prefs.latencyIndicatorEnabled !== false;
      const bgMode = prefs.overlayBgMode as OverlayBgMode;
      if (BG_MODES.includes(bgMode)) this._overlayBgMode = bgMode;
      this.applyFeatureToggles();
      this.paintOverlayChrome();
    }).catch(() => {});   // 台账 O5：读不到偏好就沿用内存默认值，不抛未处理 rejection

    this.prevEl = document.createElement('div');
    this.textEl = document.createElement('div');
    // —— 文字栈（台账 U4）——
    // fill 模式：overlay 是 flex column + 居中，长句/大字号/回看展开时内容会超过窗口高度，
    // 而 overlay 的 overflow:hidden 会**同时**裁掉首行与末行（译文行整行消失）。
    // 这里给四行字幕一个可收缩的容器（min-height:0 + overflow:hidden），并让内容在
    // "放得下时居中、放不下时贴底"（见 syncFillStackAlign），保证当前句/译文优先可见。
    // 非 fill 模式（页内叠层）它只是普通块包裹，宽高随内容，观感与改造前一致。
    this.stackEl = document.createElement('div');
    this.stackInner = document.createElement('div');
    if (this.fill) {
      const st = this.stackEl.style;
      st.display = 'flex';
      st.flexDirection = 'column';
      st.flex = '0 1 auto';
      st.minHeight = '0';
      st.maxHeight = '100%';
      st.overflow = 'hidden';
      st.justifyContent = 'center';
      // 宽度必须拉满，否则 align-items:center 下长句按 max-content 撑开、不在窗口宽度处折行。
      // 非 fill 模式**不能**写 100%：叠层是 shrink-to-fit 卡片，百分比宽度会让卡片按视口宽度铺开。
      st.width = '100%';
      // 内层必须是"不参与收缩"的 flex 子项：否则它会被压到栈的高度、内容从底部溢出，
      // justify-content 就失去意义（贴底也就保不住译文行）。
      this.stackInner.style.flex = '0 0 auto';
      this.stackInner.style.width = '100%';
    }
    this.stackEl.appendChild(this.stackInner);
    overlay.appendChild(this.stackEl);
    storage.get(['tmspeech_prefs', 'tmspeech_lang']).then(r => {
      // 台账（第七轮）：同上，迟到回调不得改写新节点的样式/语言基线
      if (gen !== this.createGen || !this.overlay) return;
      const prefs = (r['tmspeech_prefs'] as any) || {};
      // 若期间已收到 SET_LANG，保留更新的语言（这次 storage 读取可能早于切换发起）。
      if (!this._langFromMessage) this._lang = (r['tmspeech_lang'] as string) || 'zh_CN';
      const fs = prefs.fontSize || 36;
      // 字幕文字阴影随外观模式走：outline 模式靠多向描边阴影保证任意背景可读
      // fill 模式给文案行加成"不参与收缩"的 flex 子项：空间不够时裁掉的是整块上一句，
      // 而不是把当前句/译文各自压扁一半（文字不会跟着 flex 收缩重排）
      const fillChild = this.fill ? 'flex:0 0 auto;min-height:0;' : '';
      const baseStyle = `color:#fff;font-size:${fs}px;font-weight:600;line-height:1.4;text-shadow:${this.subtitleShadow()};word-break:break-word;${fillChild}`;
      if (this.prevEl) {
        // fill 模式下上一句最多 2 行（台账 U4）：它是最先可以被牺牲的内容
        this.prevEl.style.cssText = this.fill
          ? baseStyle + 'display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;'
          : baseStyle;
        this.prevEl.style.display = 'none';
        this.prevEl.style.opacity = String(this._prevOpacity);
      }
      if (this.textEl) {
        this.textEl.style.cssText = baseStyle;
        // 坑：这里**不能**再写"正在加载模型"当占位文案。它是硬编码的、与真实阶段无关：
        // 模型常驻复用后根本没有加载动作，用户却先看到"正在加载模型"、再被真实状态覆盖，
        // 观感上就是提示错乱。状态一律由 offscreen 在真实转换点经 STATUS_TEXT 下发。
        // ponytail: _pendingText 处理 TEXT_CHANGED 先于 overlay 创建（重连时），create 后立即替换
        if (this._pendingText) { this.textEl.textContent = this._pendingText; this._pendingText = ''; }
        // 台账 O1：运行中隐藏再显示时，状态文案（如"正在等待音频"）仍在内存里，补回字幕行，
        // 否则再显示后是一块空白（destroy 不再清 _statusKey，正为此）。
        else if (this._statusKey) this.textEl.textContent = tSync(this._lang, this._statusKey);
      }
      if (this.transEl) {
        this.transEl.style.fontSize = Math.round(fs * 0.6) + 'px';
        this.transEl.style.textShadow = this.subtitleShadow();
      }
      // 台账 O10：上面回填了状态/暂存文本，文字栈的自然高度变了；此处必须重算一次，
      // 否则 create() 同步段那次判定发生在"内容为空"时，fill 模式首帧恒居中。
      this.syncFillStackAlign();
    }).catch(() => {});   // 台账 O5：字号/语言读不到就用默认（36px / 中文）
    this.stackInner.appendChild(this.prevEl);
    this.stackInner.appendChild(this.textEl);

    // 翻译行：跟随字幕字号缩放、随外观模式取描边阴影；无翻译时隐藏不占位
    this.transEl = document.createElement('div');
    this.transEl.style.cssText = [
      'color:#8ec9ff;font-weight:500;line-height:1.4;margin-top:2px;',
      'word-break:break-word;display:none;',
      this.fill ? 'flex:0 0 auto;min-height:0;' : '',
    ].join('');
    this.stackInner.appendChild(this.transEl);

    // 上一句最终译文行：跟随上一句展示区（prevEl）的透明度基调，字号同当前句译文
    this.prevTransEl = document.createElement('div');
    this.prevTransEl.style.cssText = [
      'color:#8ec9ff;font-weight:500;line-height:1.4;margin-top:1px;',
      'word-break:break-word;display:none;',
      // 台账 O11：创建时就带上阴影（锁定态 create 会跳过 paintOverlayChrome，不能只靠重绘）
      `text-shadow:${this.subtitleShadow()};`,
      this.fill ? 'flex:0 0 auto;min-height:0;' : '',
    ].join('');
    this.stackInner.appendChild(this.prevTransEl);

    this.addLockButton();
    // 开关默认开，先按内存偏好挂载；prefs 异步到达后 applyFeatureToggles 会校正
    if (this._lookbackEnabled) this.addReviewHandle();
    if (this._latencyEnabled) this.addLatencyIndicator();
    // 填充模式下叠层铺满窗口，窗口内拖拽无意义（挪字幕=挪窗口），跳过拖拽绑定
    if (!this.fill) this.addDragListeners();
    this.applyLock();
    // 兜底：清掉历史副本可能残留的同 id 节点（如扩展重载前的旧实例），防止视觉上叠加
    document.getElementById('tmspeech-overlay')?.remove();
    this.mountOverlay();
    // 首帧就按当前内容决定居中/贴底（填充模式下窗口尺寸此刻才可测）
    this.syncFillStackAlign();
    // 位置/尺寸持久化只属于页内卡片模式；填充模式尺寸恒等于窗口尺寸，无需恢复与监听
    if (!this.fill) {
      // 坑：默认位置用 left:50% + translate(-50%,-50%) 居中，这是"依赖 transform 补偿"
      // 的中间态——若被 ResizeObserver 的**首帧回调**原样落盘，下次加载读回 left:'50%'
      // 后按恢复逻辑置 transform:'none'，叠层左上角就钉死在屏幕中心，永久偏移半宽/半高
      // （用户零操作就会被写坏）。挂载后立即把视觉位置换算成绝对像素并清除 transform，
      // 让落盘值从第一代起就是 px 坐标。
      const r = overlay.getBoundingClientRect();
      s.left = r.left + 'px';
      s.top = r.top + 'px';
      s.transform = 'none';
      const key = this.storageKey;
      storage.get(key).then(stored => {
        if (!this.overlay) return;
        const d = (stored[key] as any) || {};
        // 坑：只接受 px 值。历史版本可能落盘过 left:'50%' 这类百分比中间态，
        // 恢复它们 + transform:'none' 正是"字幕钉在屏幕中心"的成因，直接弃用走默认位。
        const px = (v: any) => typeof v === 'string' && /^-?\d+(\.\d+)?px$/.test(v.trim());
        if (px(d.left) && px(d.top)) {
          this.overlay.style.left = d.left;
          this.overlay.style.top = d.top;
        }
        if (px(d.width)) this.overlay.style.width = d.width;
        if (px(d.height)) this.overlay.style.height = d.height;
      }).catch(() => {});   // 台账 O5：位置读不到就停在默认位，不抛未处理 rejection

      // 台账 P2-2：先断开可能残留的旧 observer（create 被重复调用时），再持有新引用。
      this.ro?.disconnect();
      this.ro = new ResizeObserver(() => this.scheduleSave());
      this.ro.observe(overlay);
    }
  }

  destroy() {
    // 台账（第七轮）：作废在途的异步偏好读取（create 里捕获的 gen 与之比对）
    this.createGen++;
    // 台账 P2-2：observer 强引用被观察元素，必须先断开再摘 DOM —— 否则每次
    // OVERLAY_TOGGLE 的 hide/show 都会泄漏一份 observer + 整棵叠层子树。
    this.ro?.disconnect();
    this.ro = null;
    if (!this.overlay) return;
    this.overlay.remove();
    this.overlay = null; this.prevEl = null; this.textEl = null; this.lockBtn = null;
    this.stackEl = null; this.stackInner = null;
    this.transEl = null; this.prevTransEl = null;
    this.reviewBtn = null; this.reviewPanel = null; this.reviewOpen = false; this.openedByHover = false;
    if (this.reviewCloseTimer) { clearTimeout(this.reviewCloseTimer); this.reviewCloseTimer = null; }
    this.latencyWrap = null; this.latencyDot = null; this.latencyText = null; this.latencyTip = null;
    this.noticeEl = null;
    this._lastLatencyMs = null;
    // 台账 O1：回看缓冲 / lastDoneSeq / _statusKey 是**会话级**数据，不能在这里清 ——
    // 运行中隐藏字幕只是 DOM 开关，再显示后还要接着用（清会话数据在 resetSessionState，
    // 由"新会话起点"触发）。台账 O2：_pendingText 是 DOM 级暂存，随本层一起丢弃。
    this._pendingText = '';
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }

  /** 清掉会话级数据（台账 O1）。只在**新会话起点**调用：
   *   · 浮窗侧：STATUS_CHANGED 从非 Running 跃迁到 Running；
   *   · 内容页（收不到 STATUS_CHANGED）：STATUS_TEXT('waiting') 后第一条字幕消息
   *     （带正 seq 的 OVERLAY_TEXT 除外 —— 那是 RECONNECT 补发，同场会话要保留）；
   *   · 兜底：SENTENCE_DONE 的 seq 重新从 1 开始（且本场已有完成句）。
   *  运行中隐藏/显示字幕（OVERLAY_TOGGLE → destroy/create）绝不能走这里。 */
  private resetSessionState() {
    this.recentSentences.length = 0;
    this.lastDoneSeq = 0;
    this._statusKey = '';
    // 台账 O7：屏上译文槽也是"上一场"的内容 —— 浮窗在错误保留路径下跨会话复用时，
    // 新会话首句 SENTENCE_DONE 会把残留的 transEl 搬进 prevTransEl 显示（错挂）。
    // 只清译文槽：prevEl/textEl 交给新会话消息覆盖（提前清 textEl 会把正在显示的字擦掉）。
    if (this.transEl) { this.transEl.textContent = ''; this.transEl.style.display = 'none'; }
    if (this.prevTransEl) { this.prevTransEl.textContent = ''; this.syncPrevTrans(); }
    // 延迟读数同样属于上一场：清掉并收起指示灯，等新会话的 LATENCY_UPDATE 再填充。
    this._lastLatencyMs = null;
    if (this.latencyWrap) this.latencyWrap.style.display = 'none';
    // 台账 P3-3：回看面板若正展开，清数据后必须重画 —— 否则新会话起点时面板里仍列着
    // 上一场的句子（DOM 只在 openReview/setLanguage 时刷新）。未展开就不动。
    if (this.reviewOpen) this.renderReviewPanel();
  }

  /** 运行时语言切换（面板切语言后经宿主扇出）：刷新叠层内所有静态文案。
   *  以前语言只在 create()/init() 时读一次，会话中途切换会让状态文案、回看空态、
   *  延迟提示、按钮 title 停在旧语言，直到关掉浮窗重开。 */
  setLanguage(lang: string) {
    if (!lang) return;
    // 即使语言值与当前默认值相同也要置标记：create() 的异步语言读取可能还在途，
    // 它读到的是切换前写入的旧值，resolve 后不能把刚收到的新语言覆盖掉。
    this._langFromMessage = true;
    if (lang === this._lang) return;
    this._lang = lang;
    if (this.reviewBtn) this.reviewBtn.setAttribute('aria-label', tSync(lang, 'transcript'));
    if (this.noticeEl) this.noticeEl.title = tSync(lang, 'noticeDismiss');
    // 只在当前显示的是"状态文案"时重译（真实字幕/译文不能被覆盖）
    if (this._statusKey) this.setText(tSync(lang, this._statusKey));
    if (this.reviewOpen) this.renderReviewPanel();
    this.renderLatency();
  }

  // 外部入口：处理来自 background 的显示消息（内容页与悬浮窗共用同一套协议）
  handle(msg: any) {
    switch (msg?.type) {
      case 'PING':
        break;
      case 'SET_LANG':
        this.setLanguage(String(msg.lang || ''));
        break;
      case 'STATUS_CHANGED':
        // 台账 O1：会话级数据只在"新会话真正开始"时清。运行中隐藏/显示字幕是
        // OVERLAY_TOGGLE 的 DOM 开关，不是会话结束。判据：状态从非 Running 跃迁到 Running
        // （同一场会话重复上报 Running 不会清）。内容页收不到这条消息，另有 seq 兜底。
        if (msg.status === 'Running' && this._lastStatus !== 'Running') this.resetSessionState();
        this._lastStatus = String(msg.status || '');
        break;
      case 'OVERLAY_TEXT':
        // 台账 O8：不再用"没有 seq 的 OVERLAY_TEXT"判定新会话 —— 重连自愈时实时文本与
        // resend 会赛跑，实时那条先到就会误清新会话。只有带正 seq 的 RESEND 能说明
        // "本场还在"，用它取消待定即可；真正的判定留给带 seq 的 SENTENCE_DONE/TRANSLATION。
        if (this._sessionStartPending && typeof msg.seq === 'number' && msg.seq > 0) {
          this._sessionStartPending = false;
        }
        this._statusKey = '';
        // RESEND_CURRENT_TEXT 会带 seq：浮窗/叠层重载后用它把 lastDoneSeq 和引擎对齐。
        if (typeof msg.seq === 'number' && msg.seq >= 0) this.lastDoneSeq = msg.seq;
        this.setOverlayText(msg.prev || '', msg.current || '');
        break;
      case 'TEXT_CHANGED':
        // 台账 O8：流式文本不能用来判定会话边界（重连自愈时它常比 resend 先到）。
        // 待定标记留到带 seq 的消息再结算，避免把同场会话的回看/序号误清。
        // 真有字幕了 → 说明"没声音"的那条提示已经过期，撤掉（否则一直挂在顶部是噪音）
        this._statusKey = '';
        if (msg.text) this.clearNotice();
        this.setText(msg.text);
        break;
      case 'NOTICE':
        // 坑（独立审查 ①②）：助手暂停/掉线/采集失败的原因以前只发 popup 的日志行，而点
        // 「开始」后 popup 必然已关闭 —— 用户唯一看得见的浮窗零反馈。这条消息就是那份原因。
        this.setNotice(msg.level === 'error' ? 'error' : 'info', String(msg.message || ''));
        break;
      case 'STATUS_TEXT':
        // 台账 O1/O8 兜底（内容页收不到 STATUS_CHANGED）：引擎 init 就绪时会发一次
        // STATUS_TEXT('waiting')，是**会话起点**信号；但 SW 冷启动自愈（bg RECONNECT）
        // 也会补发同一个 key——那还是同一场会话，不能清回看。所以只记"待定"，
        // 结算点限定为**带 seq 的消息**：带正 seq 的 OVERLAY_TEXT（RESEND）取消待定，
        // SENTENCE_DONE/TRANSLATION 的 seq<=1 才是新会话、seq>1 是继续的同一场。
        if (msg.key === 'waiting') this._sessionStartPending = true;
        // 状态文案（正在加载模型 / 正在等待音频 / 请选择共享屏幕）与字幕文本分流：
        // 只写当前字幕行，会被随后的真实字幕自然覆盖；不进回看缓冲、不参与译文绑定。
        // key 为空表示"清除状态"（例如音频已拿到、接下来就该出字了）。
        this._statusKey = msg.key ? String(msg.key) : '';
        this.setText(this._statusKey ? tSync(this._lang, this._statusKey) : '');
        break;
      case 'SENTENCE_DONE': {
        // 台账 O1 兜底：内容页收不到 STATUS_CHANGED，用"句序号重新从 1 开始"判定新会话——
        // 上一场已有完成句（lastDoneSeq≥1）却又收到 seq=1，只可能是新会话/引擎重启；
        // 不清的话回看会混入上一场字幕，当前句流式译文也会因序号错位被丢弃。
        const seq = Number(msg.seq) || 0;
        if (this._sessionStartPending) {
          this._sessionStartPending = false;
          // seq>1：同场会话的重连自愈（序号只会前进），保留回看；否则是新会话首句。
          if (seq <= 1) this.resetSessionState();
        }
        if (seq === 1 && this.lastDoneSeq >= 1) this.resetSessionState();
        // 坑：只收 SENTENCE_DONE 的终版文本入回看缓冲；流式 TEXT_CHANGED 是中间态，
        // 同一句话会反复到达，入缓冲会导致列表里同一句出现多次半成品。
        if (msg.text && this._lookbackEnabled) {
          this.recentSentences.unshift({ text: String(msg.text), seq: seq || undefined });
          if (this.recentSentences.length > RECENT_MAX) this.recentSentences.length = RECENT_MAX;
        }
        // 句序号推进：刚完成句的序号由 offscreen 随消息带（seq>0 用真值，缺省按本地计数兜底）
        this.lastDoneSeq = seq > 0 ? seq : this.lastDoneSeq + 1;
        // 换句：手头的当前句译文立即移交"上一句"槽，当前行清空。
        // 坑：移交的前提是"当前句已有译文"。若该句的定稿翻译还没轮到（worker 慢），
        // 这里清空后它将以 backlog 补译的形式经 TRANSLATION_FINAL(seq) 归位到
        // prevTransEl/回看缓冲，而不是像旧实现那样永远丢掉。
        if (this.transEl && this.transEl.textContent) {
          if (this.prevTransEl) {
            this.prevTransEl.textContent = this.transEl.textContent;
            this.prevTransEl.style.opacity = String(this._prevOpacity);
            this.syncPrevTrans();
          }
          this.transEl.textContent = '';
        } else if (this.prevTransEl && this.prevTransEl.textContent) {
          // 坑（实测反馈）：当前句没有可移交的译文时（句说得快、流式译文没赶上、
          // 或仅定稿模式），上一句译文槽里挂的还是"上上句"的译文——上一句文本
          // 已换成新句，译文却停在旧句，错位悬挂。这里必须清空，
          // 等本句定稿译文经 TRANSLATION_FINAL 归位后再显示。
          this.prevTransEl.textContent = '';
          this.syncPrevTrans();
        }
        if (this.transEl) this.transEl.style.display = 'none';
        this.syncFillStackAlign();
        break;
      }
      case 'TRANSLATION':
        // 台账 O1：会话起点待定时先来的是新会话首句流式译文（seq=1）——清掉上一场数据，
        // 否则 s===lastDoneSeq+1 不成立，这句译文会被当成"更早句 backlog"丢掉。
        if (this._sessionStartPending) {
          const ps = Number(msg.seq) || 0;
          this._sessionStartPending = false;
          // seq=1 是新会话首句；seq>1 只能是同场会话重连后继续翻译（序号不回退）。
          if (ps === 1) this.resetSessionState();
        }
        // 流式译文按句序号路由：当前句（seq === lastDoneSeq+1）进 transEl；
        // 上一句的迟到流式结果（seq === lastDoneSeq）补进 prevTransEl，不再污染当前行。
        if (msg.text) {
          const s = Number(msg.seq) || 0;
          if (s === this.lastDoneSeq + 1 && this.transEl) {
            this.transEl.textContent = msg.text;
            this.transEl.style.display = '';
            this.syncFillStackAlign();
          } else if (s === this.lastDoneSeq && s > 0 && this.prevTransEl) {
            this.prevTransEl.textContent = msg.text;
            this.prevTransEl.style.opacity = String(this._prevOpacity);
            this.syncPrevTrans();
          }
        }
        break;
      case 'TRANSLATION_FINAL':
        // 定稿译文按句序号归位：
        //   seq === lastDoneSeq → 属于上一句（正常时序：句完→定稿），写上一句译文行；
        //   seq <  lastDoneSeq  → 更早句的 backlog 补译（慢速场景），只进回看缓冲，
        //                         不碰当前显示（上一句行已属于更新的句子）。
        // 无 seq（旧消息）退回"属于上一句"的旧语义。
        // 注：不存在 seq > lastDoneSeq 的定稿——offscreen 恒先发 SENTENCE_DONE 再发
        // final（同线程同端口保序），无需防御性推进序号（审查时确认后移除）。
        if (msg.text) {
          const s = Number(msg.seq) || this.lastDoneSeq;
          if (s === this.lastDoneSeq && this.prevTransEl) {
            this.prevTransEl.textContent = msg.text;
            this.prevTransEl.style.opacity = String(this._prevOpacity);
            this.syncPrevTrans();
            // 坑：不清 transEl——seq 路由保证当前行只装"当前句"（seq=lastDoneSeq+1）
            // 的流式译文，定稿属于上一句，清当前行只会把进行中的实时译文闪没。
          }
          if (this._lookbackEnabled) {
            // 回看缓冲按 seq 精确配对。坑：FW_CT 经 bg 扇出到 tab 与悬浮窗两端，
            // 端上到达顺序不保证（实测悬浮窗可能先收到 TRANSLATION_FINAL 后收到
            // SENTENCE_DONE）——该句还没入缓冲时按 seq 配对必落空，此时退回
            // "最早一条无译文句"兜底（FIFO，最老的缺口最可能就是它）。
            let target: { text: string; tr?: string; seq?: number } | undefined;
            if (s > 0) target = this.recentSentences.find(x => x.seq === s && !x.tr);
            // 只允许挂到**比 s 更早**的无译文句；不能把定稿挂到更晚/无序号条目上
            // （重载后 lastDoneSeq 失配时这是错误归属的主要来源）。
            if (!target) {
              target = this.recentSentences.find((x) =>
                !x.tr && (s <= 0 || (typeof x.seq === 'number' && x.seq < s)));
            }
            if (target) target.tr = String(msg.text);
          }
        }
        break;
      case 'LATENCY_UPDATE':
        // auditor-audio 的测量端约 2s 一条（仅 Running 时发送），经 bg 现有 FW_CT 路由到达。
        if (typeof msg.ms === 'number' && isFinite(msg.ms)) {
          this._lastLatencyMs = Math.max(0, Math.round(msg.ms));
          this.renderLatency();
        }
        break;
      case 'PREFS_PATCH': {
        // popup 开关推来的部分偏好：合并进内存并即时生效。持久化由 popup 侧负责。
        if (typeof msg.lookbackEnabled === 'boolean') this._lookbackEnabled = msg.lookbackEnabled;
        if (typeof msg.latencyIndicatorEnabled === 'boolean') this._latencyEnabled = msg.latencyIndicatorEnabled;
        if (typeof msg.overlayBgMode === 'string') this.applyOverlayStyle(msg.overlayBgMode as OverlayBgMode);
        this.applyFeatureToggles();
        this.syncFillStackAlign();   // 上一句/回看开关会改变文字栈高度
        break;
      }
      case 'OVERLAY_TOGGLE':
        if (msg.visible) this.create();
        else this.destroy();
        break;
      case 'LOCK_TOGGLE':
        this._locked = msg.locked;
        this.applyLock();
        break;
      case 'SET_FONT_SIZE':
        if (this.prevEl) { this.prevEl.style.fontSize = msg.fontSize + 'px'; }
        if (this.textEl) { this.textEl.style.fontSize = msg.fontSize + 'px'; this.scheduleSave(); }
        if (this.transEl) { this.transEl.style.fontSize = Math.round(msg.fontSize * 0.6) + 'px'; }
        if (this.prevTransEl) { this.prevTransEl.style.fontSize = Math.round(msg.fontSize * 0.6) + 'px'; }
        // 字号变了，文字栈的自然高度也变了：重新判断居中/贴底（台账 U4）
        this.syncFillStackAlign();
        break;
      case 'SET_PREV_OPTS':
        this._showPrev = msg.showPrev;
        this._prevOpacity = (msg.prevOpacity ?? 35) / 100;
        if (this.prevEl) this.prevEl.style.opacity = String(this._prevOpacity);
        // 台账 O6：原文行的显隐必须与译文行一样立刻生效。以前只改 _showPrev，紧接着的
        // syncFillStackAlign 又按陈旧的 _prevWantedShown 把原文行重新显示出来 →"半失效"。
        this.applyPrevVisibility();
        if (this.prevTransEl) { this.prevTransEl.style.opacity = String(this._prevOpacity); this.syncPrevTrans(); }
        this.syncFillStackAlign();
        break;
      case 'RESET_OVERLAY_POSITION':
        if (this.fill) break; // 填充模式无独立位置，重置无意义
        // 台账 O9：扩展上下文失效时会 reject，不能留下未处理 rejection
        storage.remove(this.storageKey).catch(() => {});
        if (this.overlay) {
          // 重置为屏幕中心。与 create() 同理：先按 50%+translate 定位，再立即换算成
          // 绝对像素并清 transform——不留"left:50% + translate(-50%)"中间态，
          // 否则会被 ResizeObserver 原样落盘，下次加载就是"字幕钉在屏幕中心"。
          this.overlay.style.left = '50%';
          this.overlay.style.top = '50%';
          this.overlay.style.transform = 'translate(-50%, -50%)';
          this.overlay.style.width = '';
          this.overlay.style.height = '';
          const r = this.overlay.getBoundingClientRect();
          this.overlay.style.left = r.left + 'px';
          this.overlay.style.top = r.top + 'px';
          this.overlay.style.transform = 'none';
        }
        this.scheduleSave();
        break;
    }
  }

  // —— 锁定 ——
  private toggleLock() {
    this._locked = !this._locked;
    storage.set({ tmspeech_locked: this._locked }).catch(() => {});
    this.applyLock();
    // 上行同步给面板与另一宿主（内容页/悬浮窗）。
    // 扩展默认走 chrome.runtime；Web 宿主通过 onLockChanged 换成跨窗口通道。
    if (this.onLockChanged) {
      this.onLockChanged(this._locked);
      return;
    }
    try { sendToHost({ type: 'LOCK_CHANGED_FROM_CONTENT', locked: this._locked }).catch(() => {}); } catch {}
  }

  private applyLock() {
    if (!this.overlay || !this.lockBtn) return;
    // 坑：下面两分支的视觉属性必须成对设置——backdropFilter 与 -webkit-backdropFilter、
    // background/boxShadow/border/pointerEvents 都要同时置 none(或恢复)，单边残留会造成
    // "已锁定但仍见半透明背景/毛玻璃"的错乱观感。
    if (this._locked) {
      this.overlay.style.pointerEvents = 'none';
      this.lockBtn.style.pointerEvents = 'auto';
      this.overlay.style.background = 'transparent';
      this.overlay.style.backdropFilter = 'none';
      (this.overlay.style as any).webkitBackdropFilter = 'none';
      this.overlay.style.boxShadow = 'none';
      this.overlay.style.border = 'none';
      this.overlay.style.cursor = 'default';
      this.lockBtn.style.opacity = '0.25';
    } else {
      this.overlay.style.pointerEvents = 'auto';
      this.lockBtn.style.pointerEvents = '';
      this.paintOverlayChrome();
      // 填充模式不可拖拽（挪字幕=挪窗口），光标不显示 move
      this.overlay.style.cursor = this.fill ? 'default' : 'move';
      this.lockBtn.style.opacity = '';
    }
    this.lockBtn.innerHTML = this._locked ? UNLOCK_SVG : LOCK_SVG;
    (this.reviewBtn as any)?.__syncVisibility?.();
    this.renderLatency();
  }

  private addLockButton() {
    if (!this.overlay) return;
    this.lockBtn = document.createElement('button');
    this.lockBtn.innerHTML = LOCK_SVG;
    this.lockBtn.style.cssText = [
      'position:absolute;top:6px;right:6px;width:36px;height:36px;',
      'border-radius:10px;border:none;background:rgba(255,255,255,0.06);',
      'color:rgba(255,255,255,0.5);cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;padding:0;',
      'z-index:2147483647;opacity:0;',
    ].join('');
    this.overlay.appendChild(this.lockBtn);

    this.overlay.onmouseenter = () => { if (!this._locked) this.lockBtn!.style.opacity = '1'; };
    this.overlay.onmouseleave = () => { if (!this._locked) this.lockBtn!.style.opacity = '0'; };
    if (this._locked) this.lockBtn.style.opacity = '0.25';
    this.lockBtn.onmouseenter = () => { this.lockBtn!.style.background = 'rgba(255,255,255,0.12)'; };
    this.lockBtn.onmouseleave = () => { this.lockBtn!.style.background = 'rgba(255,255,255,0.06)'; };
    this.lockBtn.onclick = (e) => { e.stopPropagation(); this.toggleLock(); };
  }

  // —— 近句回看把手与展开面板 ——
  private renderReviewPanel() {
    if (!this.reviewPanel) return;
    // 只在展开瞬间对缓冲做一次快照渲染，避免流式重绘时列表抖动/跳行。
    this.reviewPanel.textContent = '';
    if (this.recentSentences.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding:2px 0;color:rgba(255,255,255,0.45);font-style:italic;';
      empty.textContent = tSync(this._lang, 'transcriptEmpty');
      this.reviewPanel.appendChild(empty);
      return;
    }
    this.recentSentences.forEach((sentence, i) => {
      const item = document.createElement('div');
      // 全部用 textContent 写入，句子文本来自识别结果，绝不走 innerHTML（防 XSS 注入点）
      item.textContent = sentence.text;
      item.style.cssText = [
        'color:#fff;font-size:13px;font-weight:500;line-height:1.5;',
        'word-break:break-word;padding:6px 2px;',
        i > 0 ? 'border-top:1px solid rgba(255,255,255,0.08);' : '',
      ].join('');
      this.reviewPanel!.appendChild(item);
      if (sentence.tr) {
        const tr = document.createElement('div');
        tr.textContent = sentence.tr;
        tr.style.cssText = [
          'color:#8ec9ff;font-size:12px;font-weight:500;line-height:1.4;',
          'word-break:break-word;padding:0 2px 6px;',
        ].join('');
        this.reviewPanel!.appendChild(tr);
      }
    });
  }

  private openReview() {
    if (!this.reviewPanel || !this.reviewBtn || this.reviewOpen) return;
    if (this.reviewCloseTimer) { clearTimeout(this.reviewCloseTimer); this.reviewCloseTimer = null; }
    this.reviewOpen = true;
    this.renderReviewPanel();
    this.reviewPanel.style.display = 'block';
    this.reviewBtn.innerHTML = CHEVRON_DOWN_SVG;
  }

  private closeReview() {
    if (!this.reviewPanel || !this.reviewBtn || !this.reviewOpen) return;
    this.reviewOpen = false;
    this.openedByHover = false;
    this.reviewPanel.style.display = 'none';
    this.reviewPanel.textContent = '';
    this.reviewBtn.innerHTML = CHEVRON_UP_SVG;
  }

  private addReviewHandle() {
    if (!this.overlay) return;
    this.reviewBtn = document.createElement('button');
    this.reviewBtn.innerHTML = CHEVRON_UP_SVG;
    this.reviewBtn.setAttribute('aria-label', tSync(this._lang, 'transcript'));
    // 坑：锁定态下 overlay 是 pointerEvents:none，把手与面板必须显式自带 pointerEvents:auto。
    this.reviewBtn.style.cssText = [
      'position:absolute;top:6px;left:6px;width:28px;height:28px;',
      'border-radius:8px;border:none;background:rgba(255,255,255,0.06);',
      'color:rgba(255,255,255,0.55);cursor:pointer;',
      'display:flex;align-items:center;justify-content:center;padding:0;',
      'z-index:2147483647;pointer-events:auto;opacity:0;',
      'transition:opacity 150ms ease, background 150ms ease;',
    ].join('');
    this.overlay.appendChild(this.reviewBtn);

    this.reviewPanel = document.createElement('div');
    // fill 模式：回看面板**绝对定位覆盖**在字幕上，不占文字栈的流内高度（台账 U4）——
    // 否则展开 40vh 的列表会把字幕区挤成一条缝，再叠加居中裁切，首末行一起消失。
    this.reviewPanel.style.cssText = this.fill
      ? [
          'display:none;position:absolute;left:8px;right:8px;top:40px;bottom:8px;',
          'padding:8px 14px;background:rgba(10,10,20,0.92);border:1px solid rgba(255,255,255,0.1);',
          'border-radius:12px;overflow-y:auto;user-select:text;pointer-events:auto;',
          'z-index:2147483647;box-shadow:0 4px 24px rgba(0,0,0,0.4);',
        ].join('')
      : [
          'display:none;margin:-10px -16px 14px;padding:8px 14px;',
          'background:rgba(10,10,20,0.85);border:1px solid rgba(255,255,255,0.1);',
          'border-radius:12px;max-height:40vh;overflow-y:auto;user-select:text;',
          'pointer-events:auto;',
          'box-shadow:0 4px 24px rgba(0,0,0,0.4);',
        ].join('');
    this.overlay.insertBefore(this.reviewPanel, this.overlay.firstChild);

    const syncHandleVisibility = () => {
      if (!this.reviewBtn) return;
      this.reviewBtn.style.opacity = this._locked ? '0.45' : '0';
    };
    syncHandleVisibility();
    (this.reviewBtn as any).__syncVisibility = syncHandleVisibility;

    this.reviewBtn.onmouseenter = () => {
      this.reviewBtn!.style.opacity = '1';
      // 台账 O12：记录"这次是 hover 打开的"，让紧随其后的第一次点击不把它关掉
      this.openedByHover = true;
      this.openReview();
    };
    this.reviewBtn.onmouseleave = () => {
      syncHandleVisibility();
      if (this.reviewCloseTimer) clearTimeout(this.reviewCloseTimer);
      this.reviewCloseTimer = setTimeout(() => this.closeReview(), 180);
    };
    this.reviewPanel.onmouseenter = () => { if (this.reviewCloseTimer) { clearTimeout(this.reviewCloseTimer); this.reviewCloseTimer = null; } };
    this.reviewPanel.onmouseleave = () => { this.closeReview(); };
    this.reviewBtn.onclick = (e) => {
      e.stopPropagation();
      // 台账 O12：hover 自动展开后，用户的第一次点击是"确认打开"而不是"关掉"
      //（否则鼠标移到把手上点一下，面板必然闪一下消失，像是按钮坏了）。
      if (this.reviewOpen && this.openedByHover) { this.openedByHover = false; return; }
      if (this.reviewOpen) this.closeReview(); else this.openReview();
    };
  }

  // —— 延迟指示器（右下角）——
  private latencyLevel(ms: number): number {
    if (ms < LATENCY_LOW_MS) return 0;
    if (ms <= LATENCY_HIGH_MS) return 1;
    return 2;
  }

  private latencyTipText(lvl: number): string {
    // 两语言的阈值描述必须与 latencyLevel 的实际阈值一致
    if (this._lang !== 'zh_CN') {
      return ['Low latency (<200ms)', 'Medium latency (200ms-1s)', 'High latency (>1s) - check device resource usage'][lvl];
    }
    return ['延迟优秀（<200ms）', '延迟中（<1s）', `延迟高（≥1s）建议检查设备资源占用`][lvl];
  }

  private renderLatency() {
    if (!this.latencyWrap || !this._latencyEnabled || this._lastLatencyMs == null) return;
    const lvl = this.latencyLevel(this._lastLatencyMs);
    const color = [LATENCY_GREEN, LATENCY_YELLOW, LATENCY_RED][lvl];
    if (this.latencyDot) this.latencyDot.style.background = color;
    if (this.latencyText) {
      this.latencyText.style.display = this._locked ? 'none' : '';
      this.latencyText.textContent = `${this._lastLatencyMs}ms`;
      this.latencyText.style.color = color;
    }
    if (this.latencyTip) this.latencyTip.textContent = this.latencyTipText(lvl);
    this.latencyWrap.style.display = 'flex';
  }

  private addLatencyIndicator() {
    if (!this.overlay || this.latencyWrap) return;
    this.latencyWrap = document.createElement('div');
    this.latencyWrap.style.cssText = [
      'position:absolute;bottom:6px;right:6px;display:none;',
      'align-items:center;gap:5px;padding:3px 8px;border-radius:999px;',
      'background:rgba(255,255,255,0.07);z-index:2147483647;',
      'pointer-events:auto;cursor:default;',
    ].join('');
    this.latencyDot = document.createElement('div');
    this.latencyDot.style.cssText = 'width:8px;height:8px;border-radius:50%;background:rgba(255,255,255,0.25);flex-shrink:0;';
    this.latencyText = document.createElement('span');
    this.latencyText.style.cssText = 'font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;color:rgba(255,255,255,0.75);';
    this.latencyTip = document.createElement('div');
    this.latencyTip.style.cssText = [
      'display:none;position:absolute;bottom:calc(100% + 6px);right:0;',
      'max-width:240px;padding:6px 10px;border-radius:10px;',
      'background:rgba(10,10,20,0.92);border:1px solid rgba(255,255,255,0.12);',
      'color:#fff;font-size:11px;line-height:1.5;text-align:right;',
      'box-shadow:0 4px 16px rgba(0,0,0,0.4);white-space:normal;',
    ].join('');
    this.latencyWrap.appendChild(this.latencyDot);
    this.latencyWrap.appendChild(this.latencyText);
    this.latencyWrap.appendChild(this.latencyTip);
    this.latencyWrap.onmouseenter = () => { if (this.latencyTip && this._lastLatencyMs != null) this.latencyTip.style.display = 'block'; };
    this.latencyWrap.onmouseleave = () => { if (this.latencyTip) this.latencyTip.style.display = 'none'; };
    this.overlay.appendChild(this.latencyWrap);
    this.renderLatency();
  }

  private teardownReview() {
    this.reviewBtn?.remove(); this.reviewPanel?.remove();
    this.reviewBtn = null; this.reviewPanel = null; this.reviewOpen = false; this.openedByHover = false;
    if (this.reviewCloseTimer) { clearTimeout(this.reviewCloseTimer); this.reviewCloseTimer = null; }
  }

  private teardownLatency() {
    this.latencyWrap?.remove();
    this.latencyWrap = null; this.latencyDot = null; this.latencyText = null; this.latencyTip = null;
  }

  private applyFeatureToggles() {
    if (!this.overlay) return;
    if (this._lookbackEnabled && !this.reviewBtn) this.addReviewHandle();
    if (!this._lookbackEnabled && this.reviewBtn) this.teardownReview();
    if (this._latencyEnabled && !this.latencyWrap) this.addLatencyIndicator();
    if (!this._latencyEnabled && this.latencyWrap) this.teardownLatency();
  }

  // —— 叠层外观三模式（solid / glass / outline）——
  private subtitleShadow(): string {
    if (this._overlayBgMode === 'outline') {
      return [
        '-2px -2px 3px rgba(0,0,0,0.9)', '2px -2px 3px rgba(0,0,0,0.9)',
        '-2px 2px 3px rgba(0,0,0,0.9)', '2px 2px 3px rgba(0,0,0,0.9)',
        '0 2px 8px rgba(0,0,0,0.85)',
      ].join(',');
    }
    return '0 1px 10px rgba(0,0,0,0.8)';
  }

  // 叠层"外壳"视觉的唯一绘制出口。所有相关属性必须成对设置，切换模式时不得残留
  // 上一模式的单边属性。锁定态的外壳由 applyLock 独占，本函数在锁定时必须让位。
  private paintOverlayChrome() {
    if (!this.overlay || this._locked) return;
    const s = this.overlay.style;
    switch (this._overlayBgMode) {
      case 'solid':
        s.background = 'rgba(12,12,18,0.96)';
        s.backdropFilter = 'none';
        (s as any).webkitBackdropFilter = 'none';
        s.boxShadow = '0 8px 48px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.06)';
        s.border = '1px solid rgba(255,255,255,0.1)';
        break;
      case 'outline':
        s.background = 'transparent';
        s.backdropFilter = 'none';
        (s as any).webkitBackdropFilter = 'none';
        s.boxShadow = 'none';
        s.border = 'none';
        break;
      case 'glass':
      default:
        s.background = 'rgba(0,0,0,0.25)';
        s.backdropFilter = 'blur(4px)';
        (s as any).webkitBackdropFilter = 'blur(4px)';
        s.boxShadow = '0 0 0 1px rgba(255,255,255,0.03)';
        s.border = '1px solid rgba(255,255,255,0.06)';
        break;
    }
    // 台账 O11：所有字幕行（含上一句译文行）统一走直接赋值。以前用 cssText.replace 只替换
    // 已存在的 text-shadow，prevTransEl 创建时本来就没有该属性 → 永远补不上；而且循环漏了它。
    const shadow = this.subtitleShadow();
    for (const el of [this.prevEl, this.textEl, this.transEl, this.prevTransEl]) {
      if (el) el.style.textShadow = shadow;
    }
  }

  private applyOverlayStyle(mode: OverlayBgMode) {
    if (!BG_MODES.includes(mode)) return;
    this._overlayBgMode = mode;
    this.paintOverlayChrome();
  }

  private addDragListeners() {
    if (!this.overlay) return;

    this.overlay.onpointerdown = (e) => {
      // 坑：必须用 contains 判定——按钮内部是 SVG 图标，点在图标上时 e.target 是 <svg>/<path>
      // 而非 lockBtn 本身；若漏判会启动拖拽并对 overlay setPointerCapture，
      // 指针被捕获后 click 落不到按钮上，锁定切换在"点图标正中"这一最常见操作下失效。
      const t = e.target;
      if (this._locked) return;
      if (this.lockBtn && t instanceof Node && this.lockBtn.contains(t)) return;
      if ((this.reviewBtn && t instanceof Node && this.reviewBtn.contains(t)) ||
          (this.reviewPanel && t instanceof Node && this.reviewPanel.contains(t))) return;
      const rect = this.overlay!.getBoundingClientRect();
      this.dragState = {
        baseLeft: rect.left,
        baseTop: rect.top,
        startX: e.clientX,
        startY: e.clientY,
        lastDx: 0,
        lastDy: 0,
      };
      this.overlay!.setPointerCapture(e.pointerId);
      if (this.lockBtn) this.lockBtn.style.opacity = '1';
    };

    this.overlay.onpointermove = (e) => {
      if (!this.dragState || this._locked) return;
      let dx = e.clientX - this.dragState.startX;
      let dy = e.clientY - this.dragState.startY;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const ow = this.overlay!.offsetWidth;
      const oh = this.overlay!.offsetHeight;
      const newLeft = this.dragState.baseLeft + dx;
      const newTop = this.dragState.baseTop + dy;
      if (newLeft < 0) dx = -rubberband(-newLeft, vw);
      if (newTop < 0) dy = -rubberband(-newTop, vh);
      if (newLeft + ow > vw) dx = (vw - ow - this.dragState.baseLeft) + rubberband(newLeft + ow - vw, vw);
      if (newTop + oh > vh) dy = (vh - oh - this.dragState.baseTop) + rubberband(newTop + oh - vh, vh);
      this.dragState.lastDx = dx;
      this.dragState.lastDy = dy;
      this.overlay!.style.transform = `translate(${dx}px, ${dy}px)`;
    };

    // 台账 O13：拖拽收尾的唯一出口。pointerup 与 pointercancel 都走它：
    // 触屏/笔拖到一半被系统取消时，以前只把 dragState 置空 → transform 残留、位置没落盘，
    // 字幕停在半路且重载后跳回旧位置。取消视为"接受当前位移"，与松手一样提交。
    const commitDrag = () => {
      if (!this.dragState) return;
      // 拖拽途中叠层被隐藏/销毁：节点已摘除，没有可落盘的位置，清状态即收尾
      if (!this.overlay) { this.dragState = null; return; }
      // 坑：位移必须取 move 阶段钳制后的 lastDx/lastDy，不能用 e.clientX 重算——
      // 指针在窗口外松手时原始坐标超界，落盘后字幕就停在屏幕外了。
      // transform 恒为 'none'（create 时已把位置换算成 px），这里无需再换算。
      const dx = this.dragState.lastDx;
      const dy = this.dragState.lastDy;
      this.overlay!.style.left = (this.dragState.baseLeft + dx) + 'px';
      this.overlay!.style.top = (this.dragState.baseTop + dy) + 'px';
      this.overlay!.style.transform = 'none';
      this.scheduleSave();
      this.dragState = null;
    };

    this.overlay.onpointerup = commitDrag;
    this.overlay.onpointercancel = commitDrag;
  }

  private saveState() {
    // 坑：回看面板展开时叠层的 offsetHeight 含面板（max-height 40vh 可变高），
    // 此刻保存的 height 落盘后，下次恢复会把收起态的字幕框撑成一坨空白——
    // 展开期间跳过保存即可（位置 left/top 在拖拽释放时另行保存，不受影响）。
    if (!this.overlay || this.reviewOpen) return;
    storage.set({
      [this.storageKey]: {
        left: this.overlay.style.left,
        top: this.overlay.style.top,
        width: this.overlay.style.width,
        height: this.overlay.style.height,
      },
    }).catch(() => {});   // 写失败（Web 配额/隐私模式）只影响下次位置，不能变成未处理 rejection
  }

  private scheduleSave() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveState(), 200);
  }

  /** 常驻提示：显示"当前为什么没有声音/已经停了"。点一下即关。 */
  setNotice(level: 'info' | 'error', message: string): void {
    if (!this.overlay || !this.overlay.isConnected) {
      // 叠层还没建（浮窗刚打开）：不主动 create——那会画出一个空叠层；
      // 提示随下一次消息再来。
      return;
    }
    if (!message) {
      this.clearNotice();
      return;
    }
    if (!this.noticeEl || !this.noticeEl.isConnected) {
      const el = document.createElement('div');
      el.className = 'overlay-notice';
      el.title = tSync(this._lang, 'noticeDismiss');
      // 页内叠层没有 subtitle-shell.css（.overlay-notice 只内联进浮窗模板），只靠 class
      // 会渲染成裸文本。这里给两端共用的基础样式；浮窗 CSS 与它取值一致。
      el.style.cssText = [
        'position:absolute;left:8px;right:8px;top:6px;z-index:5;',
        'font:400 12px/1.5 system-ui,sans-serif;padding:6px 9px;border-radius:8px;cursor:pointer;',
        'color:#f9fafb;backdrop-filter:blur(6px);box-shadow:0 6px 18px rgba(0,0,0,.28);',
        // 复核 P1-3：锁定态下叠层整体是 pointer-events:none，提示必须自己开回来。
        'pointer-events:auto;',
      ].join('');
      el.addEventListener('click', () => {
        this.clearNotice();
        // 复核 P1-4：会话已经停了、窗口是被刻意留下的 —— 点掉提示后如果什么都不做，
        // 用户会面对一个空浮窗 + 置灰的停止按钮、窗内没有关闭入口。宿主借这个回调收尾
        // （悬浮窗的实现是"会话没在跑就关窗"）。
        this.onNoticeDismiss?.();
      });
      this.overlay.appendChild(el);
      this.noticeEl = el;
    }
    this.noticeEl.className = 'overlay-notice' + (level === 'error' ? ' error' : '');
    // class 在页面里没有样式表，背景色由 level 直接写内联；浮窗两端保持同一观感。
    this.noticeEl.style.background = level === 'error' ? 'rgba(153,27,27,.9)' : 'rgba(17,24,39,.84)';
    this.noticeEl.textContent = message;
  }

  clearNotice(): void {
    if (this.noticeEl) {
      this.noticeEl.remove();
      this.noticeEl = null;
    }
  }

  private setText(text: string) {
    if (!this.textEl) { this._pendingText = text; return; }
    this.textEl.textContent = text;
    this.syncFillStackAlign();
  }

  private syncPrevTrans() {
    if (!this.prevTransEl) return;
    this.prevTransEl.style.display = (this._showPrev && !!this.prevTransEl.textContent) ? '' : 'none';
    this.syncFillStackAlign();
  }

  /** 上一句原文行的显隐单一入口（台账 O6）：由 `_showPrev` + 当前文本重算
   *  `_prevWantedShown` 并立即写 display。`syncFillStackAlign` 只在此基础上做"空间不足时
   *  临时隐藏"，不再各自写一套 display（两套逻辑会让设置改动被陈旧值覆盖）。 */
  private applyPrevVisibility() {
    const want = this._showPrev && !!this.prevEl && !!this.prevEl.textContent;
    this._prevWantedShown = want;
    if (this.prevEl) {
      // fill 模式用 -webkit-box 才能吃 line-clamp；非 fill 用默认块级（display 置空）。
      this.prevEl.style.display = want ? (this.fill ? '-webkit-box' : '') : 'none';
    }
  }

  private setOverlayText(prev: string, current: string) {
    const pe = this.prevEl, te = this.textEl;
    if (!pe || !te) return;
    pe.textContent = prev;
    this.applyPrevVisibility();
    te.textContent = current;
    this.syncPrevTrans();
  }

  /** fill 模式：文字栈"放得下就居中、放不下就贴底 + 先牺牲次要行"（台账 U4）。
   *  空间不够时按优先级让步：上一句（已钳 2 行）→ 上一句译文 → 再不够才贴底裁顶部；
   *  贴底是为了保住最关键的两行（当前句 + 译文），只让上方内容被裁掉。
   *  flex 居中裁切则会首行末行同时被切、译文明明有却整行消失。
   *  用 stackInner 的自然高度与栈的可视高度比：内容轴对齐会改变 scrollHeight 口径，不能拿它判。 */
  private syncFillStackAlign() {
    if (!this.fill || !this.stackEl || !this.stackInner || !this.prevEl) return;
    const over = () => this.stackInner!.offsetHeight > this.stackEl!.clientHeight + 1;
    // 先按"用户设置"恢复两行次要内容的逻辑态（前一次可能因空间不足被临时隐藏）：
    // 上一句原文行走单一入口重算，避免按陈旧 _prevWantedShown 把它显示回来（台账 O6）。
    this.applyPrevVisibility();
    if (this.prevTransEl) {
      this.prevTransEl.style.display = (this._showPrev && this.prevTransEl.textContent) ? '' : 'none';
    }
    // 上一句最先让位：很多场景下隐藏它之后当前句 + 译文就都放得下了
    if (over() && this._prevWantedShown) this.prevEl.style.display = 'none';
    // 上一句译文同样次要，仍不够就让位（它挂在最底部，留着会把当前句顶出去）
    if (over() && this.prevTransEl) this.prevTransEl.style.display = 'none';
    this.stackEl.style.justifyContent = over() ? 'flex-end' : 'center';
  }

  /** 宿主把叠层搬进/搬出画中画后调一次：窗口尺寸变了，居中/贴底要重算。 */
  refreshFillLayout() { this.syncFillStackAlign(); }
}