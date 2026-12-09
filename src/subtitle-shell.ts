// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 字幕浮窗外壳（扩展悬浮窗 + 纯 Web 版字幕浮窗共用）。
//
// 两个宿主只有三点不同，其余（叠层、工具条、字号、画中画置顶、消息分发）完全一样：
//   ① 消息从哪来/往哪去 —— 扩展走 chrome.runtime Port，Web 走 window.postMessage 通道；
//   ② 窗口是 chrome.windows 弹窗还是 window.open 的浏览器窗口（影响"取消置顶时恢复前台"）；
//   ③ 关窗/关画中画时是"结束会话"还是"仅停止显示"。
// 这三点全部由调用方以回调注入，本文件不出现任何宿主 API。
import { getLang, tSync } from './i18n';
import { Overlay } from './overlay';
import { storage } from './platform';

const FS_MIN = 18;
const FS_MAX = 72;
//: 默认字号。必须与显示端（overlay.ts 的 `prefs.fontSize || 36`）和面板滑块
//: （ui-body.html 的 `<input id="fontSizeSlider" value="36">`）一致 —— 以前这里是隐式的
//: `fontSize = 34`：全新用户屏幕上按 36 渲染、A± 的基线却是 34，于是**第一次点「A+」画面
//: 纹丝不动**（34+2=36），「A−」却从 36 跳到 32（台账 S1）。
export const FS_DEFAULT = 36;

/**
 * 字号归一（纯函数，便于单测）：非有限值（NaN / undefined / null / 空串）→ `null`
 * （由调用方决定兜底），其余夹到 FS_MIN..FS_MAX。
 *
 * 为什么不能继续用 `typeof x === 'number'`：`typeof NaN === 'number'` —— NaN 一旦进基线，
 * A± 永远算出 NaN，并把 `NaNpx` 写进样式、把 NaN 写进偏好（Web 版 JSON 化后又变 null）。
 * 与 panel.ts 的 `syncFontSizeFromHost`（`Number.isFinite` + 夹取）保持同一口径（台账 S4）。
 */
export function clampFontSize(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(FS_MAX, Math.max(FS_MIN, n));
}

/** 置顶失败原因的人话文案（i18n 键，见 applyLang/notifyPinFailed） */
const PIN_FAILED_KEY = 'floatPinFailed';

export interface SubtitleShellOptions {
  // 叠层的位置持久化键：扩展悬浮窗与 Web 浮窗各自独立，避免互相覆盖坐标
  storageKey: string;
  // 工具条按钮 → 宿主的消息出口（停止识别 / 字号同步 / 取消置顶恢复前台等）
  onStop: () => void;
  onFontSize?: (size: number) => void;
  // 画中画窗口被用户直接关掉
  onPipClosed?: () => void;
  // 取消置顶后把原窗口恢复到前台（扩展用 chrome.windows，Web 用 window.focus；可不传）
  onRestoreHostWindow?: () => void;
  // 浮窗被关闭前的收尾（Web 版通知面板）
  onTeardown?: () => void;
  // 置顶成功后的宿主动作：扩展把原窗口最小化进任务栏；Web 版没有最小化权限，
  // 由 web/subtitle.ts 把原窗缩成小窗并显示一行"已置顶"说明（否则只剩一块纯黑空窗）
  onPinned?: () => void;
  // 叠层里点锁定后上行给面板（扩展走 chrome.runtime，Web 走跨窗口通道）
  onLockChanged?: (locked: boolean) => void;
}

export class SubtitleShell {
  private opts: SubtitleShellOptions;
  private pipRoot: HTMLElement;
  private btnPin: HTMLButtonElement | null;
  private btnFontUp: HTMLButtonElement | null;
  private btnFontDown: HTMLButtonElement | null;
  private btnStop: HTMLButtonElement | null;
  private overlay: Overlay;

  private lang = 'zh_CN';
  /** 是否已收到运行中的 SET_LANG。loadPrefs 的异步语言读取发起更早，
   *  resolve 时不能覆盖用户刚切的新语言。 */
  private langFromMessage = false;
  private fontSize = FS_DEFAULT;
  /** 是否已经拿到/改过字号（A± 或宿主消息）。loadPrefs 的异步读发起更早，resolve 时
   *  不能把用户刚调的字号覆盖回存储里的旧值 —— 与 langFromMessage 同一套防覆盖。 */
  private fontSizeTouched = false;
  private running = false;
  private pipWin: Window | null = null;
  /** 置顶请求进行中（requestWindow 是异步的，await 之前 pipWin 仍是 null）——台账 S5 */
  private pinBusy = false;
  /** 字号落库的串行链（台账 S3）：A± 连点会并发"读整包 → 写整包"，不串行就会互相覆盖 */
  private fontChain: Promise<void> = Promise.resolve();

  // Document PiP 入口：按规范 [Exposed=Window] 只挂在 window 上
  // （document.documentPictureInPicture 恒为 undefined）；document 仅作兜底兼容。
  private dpi = (window as any).documentPictureInPicture || (document as any).documentPictureInPicture;

  constructor(opts: SubtitleShellOptions) {
    this.opts = opts;
    const $ = (id: string) => document.getElementById(id);
    this.pipRoot = $('pipRoot')!;
    this.btnPin = $('btnPin') as HTMLButtonElement | null;
    this.btnFontUp = $('btnFontUp') as HTMLButtonElement | null;
    this.btnFontDown = $('btnFontDown') as HTMLButtonElement | null;
    this.btnStop = $('btnStop') as HTMLButtonElement | null;

    this.overlay = new Overlay({
      storageKey: opts.storageKey,
      mountTarget: () => this.pipRoot,
      trackFullscreen: false,
      fill: true,
      onLockChanged: opts.onLockChanged,
      // 复核 P1-4：会话已停时窗口是被**刻意保留**下来显示错误原因的 —— 用户点掉那条提示
      // 就说明看完了，而此时窗内没有关闭入口（停止按钮已置灰），必须替他关掉，
      // 否则留下一个空浮窗，只能去点系统标题栏的 ✕。
      onNoticeDismiss: () => {
        if (!this.running) window.close();
      },
    });
  }

  // 消息入口：显示类交给共享叠层（协议与页内 content.ts 完全一致），
  // 状态类由浮窗自用（停止按钮可用态）。
  handle(msg: any) {
    // 字号基线必须与下发值保持同步：A+/A− 是基于 this.fontSize 自增自减的。
    // 面板把字号调到 60 后这里若还停在旧值，点一下 A+ 会先跳回去并把错值写进偏好。
    // 非有限值一律**忽略**（宿主确实会带 `fontSize: undefined`，见 background.ts 的
    // ensureOverlay）：不能让 NaN/undefined 把基线打坏（台账 S4）。
    if (msg?.type === 'SET_FONT_SIZE') {
      const next = clampFontSize(msg.fontSize);
      if (next !== null) { this.fontSize = next; this.fontSizeTouched = true; }
    }
    if (msg?.type === 'STATUS_CHANGED') {
      this.running = msg.status === 'Running';
      if (this.btnStop) this.btnStop.disabled = !this.running;
    }
    if (msg?.type === 'SET_LANG') {
      const lang = String(msg.lang || '');
      if (lang) {
        this.lang = lang;
        this.langFromMessage = true;
        this.applyLang();   // 工具条 title/aria-label/document.title
      }
    }
    // 坑：PREFS_PATCH 的 fontSize 在 overlay 侧**没有消费者**（它的 PREFS_PATCH 分支只认
    // lookbackEnabled / latencyIndicatorEnabled / overlayBgMode），SET_FONT_SIZE 才是唯一
    // 生效通道。Web 浮窗打开时会 shell.handle({type:'PREFS_PATCH', ...prefs}) 推整包偏好，
    // 不在这里转译的话，握手推送的字号到不了显示端，A± 基线也会与屏幕不一致。
    if (msg?.type === 'PREFS_PATCH' && msg.fontSize !== undefined) {
      const fs = clampFontSize(msg.fontSize);
      if (fs !== null) {
        this.fontSize = fs;
        this.fontSizeTouched = true;
        this.overlay.handle({ type: 'SET_FONT_SIZE', fontSize: fs });
      }
    }
    this.overlay.handle(msg); // SET_LANG 继续下发给叠层刷新状态文案/回看/延迟提示
  }

  // 初始化：**同步部分（界面 + 按钮绑定）必须先跑完，再去读偏好**。
  // 坑：早先把 wire() 放在 await getLang() 之后，一旦存储读取抛错（file:// 下 localStorage
  // 被禁、隐私模式等），await 直接中断 init，wire 永不执行——置顶/字号/停止按钮全部没反应，
  // 表现为"浮窗打开就是死的、没有置顶模式"。用户可见的界面必须在任何 await 之前可用。
  init() {
    // 浮窗仅在识别会话中存在，落地即建叠层
    this.overlay.create();
    // 叠层与工具条同为最高 z-index、靠 DOM 顺序分胜负——把工具条挪到叠层之后，确保浮于其上
    const toolbar = document.querySelector('.toolbar');
    if (toolbar) this.pipRoot.appendChild(toolbar);
    this.wire();
    this.applyLang();
    void this.loadPrefs();
  }

  // 异步读偏好：失败只影响字号/语言，不影响按钮可用性
  private async loadPrefs() {
    try {
      const storedLang = await getLang();
      if (!this.langFromMessage) this.lang = storedLang;
      const pr = await storage.get('tmspeech_prefs');
      const prefs = (pr['tmspeech_prefs'] as any) || {};
      // 台账 S1/S4：没有偏好 / 值非法（NaN、null）→ 一律用默认 36，并**下发一次**。
      // 以前"没有偏好就什么都不下发"，显示端用自己的默认值、shell 的基线却停在 34，
      // 导致第一次点 A± 的步进对不上屏幕上的字号。已收到过字号（touched）时不覆盖。
      if (!this.fontSizeTouched) {
        this.fontSize = clampFontSize(prefs.fontSize) ?? FS_DEFAULT;
        this.overlay.handle({ type: 'SET_FONT_SIZE', fontSize: this.fontSize });
      }
      this.applyLang();
    } catch { /* 读不到走默认字号与中文 */ }
  }

  private wire() {
    const dpi = this.dpi;
    if (this.btnPin) {
      if (!dpi) {
        // 老浏览器无 Document PiP：隐藏置顶按钮，窗口仍是普通的可缩放浮窗
        this.btnPin.style.display = 'none';
      }
      this.btnPin.onclick = () => {
        if (this.pipWin) { this.exitPip(); return; }
        // 台账 S5：requestWindow 是异步的，await 之前 pipWin 仍是 null —— 连点会发两次
        // 置顶请求（第二次通常被浏览器拒，只有 console 报错，用户以为"按钮没反应"；
        // 两次都成功则留下一个没人管的空画中画窗口）。加闸并让失败可见。
        if (!dpi || this.pinBusy) return;
        this.pinBusy = true;
        this.pinToPip()
          .catch((e) => { this.notifyPinFailed(e); })
          .finally(() => { this.pinBusy = false; });
      };
    }
    if (this.btnFontUp) this.btnFontUp.onclick = () => {
      this.fontSizeTouched = true;
      this.fontSize = Math.min(FS_MAX, this.fontSize + 2);
      this.persistFontSize();
    };
    if (this.btnFontDown) this.btnFontDown.onclick = () => {
      this.fontSizeTouched = true;
      this.fontSize = Math.max(FS_MIN, this.fontSize - 2);
      this.persistFontSize();
    };
    if (this.btnStop) this.btnStop.onclick = () => this.opts.onStop();

    // 注：曾经的"首次点击窗口任意位置自动置顶"已按用户要求移除——任意点击就进画中画
    // 属于意外触发重灾区（拖拽选字/误点都中招）。置顶只走工具条的图钉按钮（本身就在
    // 用户手势内，满足 requestWindow 的手势要求）。

    // 用户直接关掉画中画窗口：浮窗是唯一显示端兼控制器，关闭即结束会话/停止显示
    window.addEventListener('pagehide', () => {
      this.opts.onTeardown?.();
    });
  }

  private copyStylesTo(w: Window) {
    // 窗口内所有 <style> 克隆进 PiP 文档（含本页内联样式），保证字幕观感一致
    document.querySelectorAll('style').forEach((s) => {
      w.document.head.appendChild(s.cloneNode(true));
    });
  }

  private updatePinButton() {
    if (!this.btnPin) return;
    this.btnPin.classList.toggle('pinned', !!this.pipWin);
    this.applyLang();
  }

  /**
   * 置顶失败要让用户看见（台账 S5）。用叠层的**状态行**而不是 NOTICE：
   * NOTICE 被点击时会走 onNoticeDismiss —— 在"会话没在跑"的情况下那会直接把浮窗关掉，
   * 而置顶失败恰恰常见于会话空闲时，用 NOTICE 等于"点一下就把窗口关了"。
   * 状态行会在下一句真实字幕（TEXT_CHANGED）时被自然覆盖，且随语言切换重译。
   */
  private notifyPinFailed(e: unknown) {
    console.log('[EasySub] 置顶失败:', e);
    try { this.overlay.handle({ type: 'STATUS_TEXT', key: PIN_FAILED_KEY }); }
    catch { /* 叠层还没建：只留日志 */ }
  }

  private onPipHide = () => {
    this.pipWin = null;
    // 用户直接关掉画中画时，pipRoot（叠层 + 工具条）已随 PiP 文档销毁；必须搬回原
    // 窗口并重建按钮状态，否则宿主若因“保留浮窗读原因”不关窗，会留下一个纯空白窗口，
    // 连提示的“点此关闭”和停止按钮都没有。
    try { document.body.appendChild(this.pipRoot); } catch { /* 文档正在关闭 */ }
    this.overlay.refreshFillLayout();   // 窗口尺寸变了，文字栈居中/贴底要重算
    this.updatePinButton();
    this.opts.onPipClosed?.();
  };

  // 把画中画搬回本窗口并恢复（取消置顶）。仅由工具条「置顶/取消置顶」按钮触发；
  // 用户直接关掉画中画窗口走 onPipHide。
  private exitPip() {
    if (!this.pipWin) return;
    const w = this.pipWin;
    this.pipWin = null;
    w.removeEventListener('pagehide', this.onPipHide);
    try { w.close(); } catch { /* 已在关闭中 */ }
    document.body.appendChild(this.pipRoot);
    this.overlay.refreshFillLayout();   // 搬回原窗口后尺寸不同，重算居中/贴底
    this.updatePinButton();
    // 恢复原窗口到前台（置顶时它被最小化/被压到后面）
    this.opts.onRestoreHostWindow?.();
  }

  private async pinToPip() {
    // requestWindow 必须由用户手势触发：按钮点击满足；无手势会直接 NotAllowedError
    const w: Window = await this.dpi.requestWindow({
      width: Math.max(360, Math.round(window.outerWidth)),
      height: Math.max(120, Math.round(window.outerHeight)),
    });
    // 台账 P3-3：requestWindow 一返回就登记 pipWin + pagehide，**再**做可能抛错的
    // copyStylesTo/append。以前先 copyStylesTo 后登记，中途抛错（用户刚关掉 PiP 窗、
    // 浏览器拒绝访问 document）会留下 pipWin=null 的空白画中画：exitPip() 直接早退、
    // pagehide 没挂上，无法被应用收尾，再点置顶还会再开一个。
    this.pipWin = w;
    w.addEventListener('pagehide', this.onPipHide);
    try {
      this.copyStylesTo(w);
      w.document.body.append(this.pipRoot);
      this.overlay.refreshFillLayout();   // 画中画里的可用高度与主窗不同，重算居中/贴底
      this.updatePinButton();
      // 坑：画中画窗口不能比 opener 活得久——原窗口必须存活，无法"关掉"。
      // 置顶成功后把它藏起来（扩展侧最小化进任务栏），桌面上就只剩置顶的字幕画中画窗口。
      this.opts.onPinned?.();
    } catch (e) {
      // 收尾统一走 exitPip：移除 pagehide 监听、关闭这个 PiP 窗、把 pipRoot 搬回主文档、
      // 清 pipWin 并恢复按钮/宿主窗口。先 exitPip 再提示，避免"已置顶"的按钮态残留。
      try { this.exitPip(); } catch { /* PiP 文档已销毁：exitPip 内部的 try/catch 已兜底 */ }
      this.notifyPinFailed(e);
    }
  }

  private persistFontSize() {
    const size = this.fontSize;
    this.overlay.handle({ type: 'SET_FONT_SIZE', fontSize: size });
    this.opts.onFontSize?.(size);
    // 台账 S2：**get 与 set 一起**放进 catch（97e2d97 只补了 set；扩展上下文失效时
    // chrome.storage.get 同样会 reject，会留下一条未处理 rejection）。
    // 台账 S3：同一实例内串行化 —— A± 连点并发"读整包 → 写整包"时，后写者会用自己读到的
    // 旧快照覆盖前一次；串行链保证每次都基于上一次写完的最新整包，且值没变就不写。
    // 注：面板与浮窗是两个文档，跨文档的丢更新窗口在本文件内无法彻底消除（面板的
    // prefsChain 只管本文件内），这一点在报告里如实列出；这里消掉的是浮窗自身的自相覆盖。
    this.fontChain = this.fontChain.then(async () => {
      const r = await storage.get('tmspeech_prefs');
      const prefs = (r['tmspeech_prefs'] as any) || {};
      if (prefs.fontSize === size) return;            // 值没变：不写（多数重复触发落这里）
      await storage.set({ tmspeech_prefs: { ...prefs, fontSize: size } });
    }).catch(() => { /* 写失败只影响"下次记住字号"：保持宽松，但绝不抛未处理 rejection */ });
  }

  // 供宿主/调试查询当前置顶状态（画中画窗口是否打开）
  isPinned(): boolean { return !!this.pipWin; }

  // 面板改了字号/上一句等偏好时同步进来（宿主把消息透传给本方法即可）
  private applyLang() {
    const tr = (key: string) => tSync(this.lang, key);
    if (this.btnPin) {
      this.btnPin.title = this.pipWin ? tr('floatUnpin') : tr('floatPin');
      this.btnPin.setAttribute('aria-label', this.btnPin.title);
    }
    if (this.btnFontUp) this.btnFontUp.title = tr('floatFontUp');
    if (this.btnFontDown) this.btnFontDown.title = tr('floatFontDown');
    if (this.btnStop) {
      this.btnStop.title = tr('btnStop');
      this.btnStop.setAttribute('aria-label', tr('btnStop'));
    }
    // 台账 S9：浮窗的窗口身份是"字幕浮窗"，不是面板。以前复用 appTitle
    //（"易字幕 开发版本"），任务栏里与主面板同名、还带"开发版本"字样，用户分不清。
    document.title = tr('floatTitle');
    // 台账 C5：<html lang> 静态是 zh-CN，面板切英文后浮窗/画中画文档仍是中文语言标记
    //（读屏、浏览器翻译、断词都按它）。lang 目前只有 zh_CN / en 两种。
    document.documentElement.lang = this.lang === 'zh_CN' ? 'zh-CN' : 'en';
    // 画中画是**另一个文档**，它的 <html lang> 不会跟着 opener 变；不补这一步，
    // 置顶后读屏仍把字幕当"无语言"处理。
    try {
      if (this.pipWin) this.pipWin.document.documentElement.lang = document.documentElement.lang;
    } catch { /* 画中画正在关闭 */ }
  }
}
