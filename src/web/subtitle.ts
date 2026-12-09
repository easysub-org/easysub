// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 纯 Web 版字幕浮窗宿主。
//
// 与扩展的悬浮字幕窗（floating.ts）共用同一份浮窗外壳 SubtitleShell + overlay.ts，
// 差别只有"消息从哪来"：这里走 window.postMessage 通道（channel.ts），
// 面板页是引擎宿主，浮窗只负责显示 + 工具条（停止/字号/置顶）。
import { SubtitleShell } from '../subtitle-shell';
import { storage } from '../platform';
import { getLang, tSync } from '../i18n';
import {
  initChannel, sendToPeer, setPeerLostHandler, setPeerBackHandler, setChannelPairId, PAIR_PARAM,
} from './channel';

// 配对号从 URL 读（面板开窗时带上）：同源可能同时存在多对"面板 + 浮窗"，
// 都挂在同一个 BroadcastChannel 上，只靠 from 角色过滤挡不住串台。
// 台账 S8：**空串有明确含义** = 用户手写地址/收藏夹直接打开的无配对窗口（没有面板可归属，
// 也没有会话在跑），下面用它决定"要不要装失联看门狗 / 显示哪条说明"。
const pairFromUrl = new URLSearchParams(location.search).get(PAIR_PARAM) || '';
setChannelPairId(pairFromUrl);

// —— 置顶后原窗的收尾（台账 U2）——
// 置顶时 pipRoot 被搬进画中画文档，本窗只剩深色 body 背景。这里记下置顶前的窗口尺寸，
// 把本窗缩成小壳并显示一行"字幕在画中画里"的说明；取消置顶/画中画被关掉时恢复尺寸、撤说明。
const PINNED_HOST_WIDTH = 320;
const PINNED_HOST_HEIGHT = 120;
let hostSizeBeforePin: { w: number; h: number } | null = null;

function showPinnedHint() {
  if (document.getElementById('pipHostHint')) return;
  const el = document.createElement('div');
  el.id = 'pipHostHint';
  el.className = 'pip-host-hint';
  document.body.appendChild(el);
  void getLang().then((lang) => {
    // 取语言期间可能已经取消置顶并移除了节点
    if (el.isConnected) el.textContent = tSync(lang, 'webPinnedHint');
  });
}

function restorePinnedHost() {
  document.getElementById('pipHostHint')?.remove();
  const prev = hostSizeBeforePin;
  hostSizeBeforePin = null;
  if (!prev) return;
  // 同 onPinned：resizeTo 可能被浏览器忽略，失败静默（窗口停在原样即可）
  try { window.resizeTo(prev.w, prev.h); } catch { /* 不允许调整尺寸 */ }
}

const shell = new SubtitleShell({
  storageKey: 'tmspeech_overlay_web_floating',
  onStop: () => {
    // 工具条停止按钮：面板页是引擎宿主，停会话的消息发给它
    sendToPeer({ type: 'STOP_RECOGNITION' });
  },
  onFontSize: (size) => {
    // 字号同步：写偏好（面板下次启动会带上）+ 通知面板即时生效
    sendToPeer({ type: 'SET_FONT_SIZE', fontSize: size });
  },
  onPipClosed: () => {
    // 用户直接关掉画中画窗口：与扩展语义一致——浮窗是唯一显示端，关闭即停识别，
    // 否则识别继续跑却看不到任何字幕（用户会以为卡死）。
    // 同时把本窗从"置顶小壳"恢复成正常尺寸（pipRoot 已随 onPipHide 搬回本窗）。
    restorePinnedHost();
    sendToPeer({ type: 'STOP_RECOGNITION' });
  },
  // 取消置顶（画中画搬回本窗口）后把本窗口提到前台。扩展侧对应动作是
  // chrome.windows.update({state:'normal', focused:true}) 把悬浮窗拉回来；
  // 网页版没有那个能力，能做的是让本窗获得焦点（否则它仍被压在别的窗口后面，
  // 用户会以为"取消置顶后字幕不见了"）。同时撤销置顶时的小窗与说明。
  onRestoreHostWindow: () => {
    restorePinnedHost();
    try { window.focus(); } catch { /* 浏览器拒绝了聚焦（无用户手势等）：只是少了一次置前 */ }
  },
  // 置顶成功后把本窗缩成小壳（台账 U2）：pipRoot 已被搬进画中画文档，本窗只剩
  // subtitle-shell.css 的深色 body 背景 —— 不处理就是桌面上多一块纯黑空窗。
  // 注意：只能缩小/加说明，**不能关窗**——画中画窗口不能比 opener 活得更久。
  onPinned: () => {
    if (!hostSizeBeforePin) {
      hostSizeBeforePin = { w: window.outerWidth || 0, h: window.outerHeight || 0 };
    }
    // resizeTo 只对脚本打开的窗口生效（本窗是 window.open 出来的，通常可用）；
    // 被浏览器忽略/拒绝时静默——绝不能因此影响已经成功的置顶。
    try {
      if (hostSizeBeforePin.w > 0 && hostSizeBeforePin.h > 0) {
        window.resizeTo(Math.min(PINNED_HOST_WIDTH, hostSizeBeforePin.w), Math.min(PINNED_HOST_HEIGHT, hostSizeBeforePin.h));
      }
    } catch { /* 不允许调整尺寸：保持原样，只是多一块深色背景 */ }
    showPinnedHint();
  },
  // 注：这里**不要**挂 onTeardown 去发 __subtitle_closed。
  // 那条消息必须"一次关闭只发一条"（host 侧靠它区分"用户关窗"与"面板主动关窗"），
  // 发送点唯一化在本文件底部的 pagehide 里——那里还要先把面板窗口几何还原。
  onLockChanged: (locked) => {
    // 浮窗里点了锁定按钮：面板要同步勾选态。
    // 消息名沿用扩展的 LOCK_CHANGED_FROM_CONTENT，面板/宿主两侧因此无需区分宿主。
    sendToPeer({ type: 'LOCK_CHANGED_FROM_CONTENT', locked });
  },
});

// —— 替面板调整窗口几何 ——
// 为什么要绕这一手：resizeTo/moveTo 只对**脚本打开的窗口**生效，用户从地址栏直接
// 打开面板页时那边调了也没用；而本浮窗是 window.open 出来的，具备这个资格，
// 且 opener 指向面板，可以直接代劳。同源窗口才能访问 opener 的这些方法。
//
// 面板还把"挪之前的原尺寸"一起交给我们记住（msg.restore）。用途是：用户直接关掉
// 本浮窗 → 会话结束 → 但那时面板可能已经挪不动自己了（它本来就挪不动才请我们代劳），
// 唯一能替它还原的对端正在消失。所以在 pagehide 里**同步**还原一次，是最可靠的时机。
let hostRestoreRect: { x: number; y: number; w: number; h: number } | null = null;

function applyHostRect(host: Window, r: any) {
  const w = Number(r?.w), h = Number(r?.h), x = Number(r?.x), y = Number(r?.y);
  if (w > 0 && h > 0) { try { host.resizeTo(w, h); } catch { /* 不允许 */ } }
  if (Number.isFinite(x) && Number.isFinite(y)) { try { host.moveTo(x, y); } catch { /* 不允许 */ } }
}

// —— 通道：来自面板的消息（显示类 / 状态类 / 偏好类）——
initChannel('subtitle', (msg) => {
  // 注（台账 S11）：这里以前还有一条 `STOP_RECOGNITION` 分支，但**面板从不给浮窗发这条**
  // —— host.stopSession 发的是 `STATUS_CHANGED Stopped`（web/host.ts:216），同名消息只存在
  // "浮窗 → 面板"方向（本文件 onStop/onPipClosed）。那条分支不可达，已删除；将来若真要做
  // "面板把停止转发给显示端"，协议加在这里并同时改 host。
  if (msg?.type === '__panel_unload') {
    // 面板页关掉/刷新了：引擎随之消失，字幕不可能再来——停止按钮置灰并提示
    shell.handle({ type: 'STATUS_CHANGED', status: 'Stopped' });
    return;
  }
  if (msg?.type === '__park_host') {
    const host = window.opener as Window | null;
    if (host && !host.closed) {
      // 面板请求挪动时顺手记下"原尺寸"，供本窗关闭时兜底还原
      if (msg.restore) hostRestoreRect = msg.restore;
      try { applyHostRect(host, msg.rect); } catch { /* 跨源或已被禁止：面板会如实提示 */ }
      if (!msg.restore) hostRestoreRect = null; // 这是"还原"指令，用完即弃
    }
    return;
  }
  shell.handle(msg);
});

// 面板失联看门狗：面板页崩溃/被强杀时 beforeunload 跑不到，__panel_unload 永远不来。
// 台账 W4：但"静默"不等于"面板已死"——面板加载大模型/首次编译 wasm 时主线程会连续阻塞
// 十几秒，心跳 ack 全被卡住（旧的 8 秒判定会在这里误报）。因此失联只做**降级提示**：
//   · 不把状态置 Stopped（否则停止按钮被禁用，明明还在跑的会话看起来结束了）；
//   · 不覆盖主字幕行（误报时会把用户正在读的字幕擦成"识别已停止"）；
//   · 只挂一条常驻提示（点一下可关；真实字幕再次到达时 overlay 也会自动清掉它）。
// 真正的"面板已经没了"由面板侧自己的生命周期收尾，不在这里替它下结论。
if (pairFromUrl) {
  setPeerLostHandler(() => {
    void getLang().then((lang) => {
      // 文案必须与"只降级、不断言停止"的语义一致（N2）：webPanelLost 写的是"识别已停止"，
      // 那属于"确定面板没了"的场景；这里的静默可能只是模型加载阻塞主线程。
      shell.handle({ type: 'NOTICE', level: 'info', message: tSync(lang, 'webPanelUnresponsive') });
    });
  });
  // 台账 S6：失联提示是**常驻**的，但失联是**瞬时**的 —— 对端一恢复就必须撤掉它，否则
  // 它会一直挂在字幕上方直到下一句真实字幕到达（长时间静音就一直挂着）。
  // 用 setPeerBackHandler 而不是 initChannel 的第三参：那个回调只在收到 `__ready` 时触发，
  // 而 `__ready` 只由浮窗发给面板，浮窗自己永远收不到。
  setPeerBackHandler(() => { shell.handle({ type: 'NOTICE', level: 'info', message: '' }); });
} else {
  // 台账 S8：手写打开的孤儿窗口。以前这里照样装 8s/20s 看门狗，20 秒后必然弹出
  // "面板暂时无响应…识别仍在运行"——而实际上根本没有面板、没有会话，提示与事实相反。
  // 现在改成一次性说明（STATUS_TEXT 随语言切换重译，也不会自己消失误导用户）。
  shell.handle({ type: 'STATUS_TEXT', key: 'webSubtitleOrphan' });
}

// 本窗关闭：先把面板几何恢复原样（页面还在时才能动 opener），再通知面板。
// 顺序不能反——先发消息的话，面板收到时本窗的关闭流程可能已经走完，
// 那条"帮我还原"的回复就没人执行了。
window.addEventListener('pagehide', () => {
  // 台账 P3-2：先把本窗从"置顶小壳"恢复成正常尺寸。刷新时新文档拿不到内存里的
  // hostSizeBeforePin（=null），不在这里交还尺寸的话，置顶后按 F5 会整场停在 320×120；
  // 关窗时 resize 无害，restorePinnedHost 对 null 自身有早退。顺序保持：本窗尺寸 →
  // opener 几何 → __subtitle_closed。
  restorePinnedHost();
  const host = window.opener as Window | null;
  if (hostRestoreRect && host && !host.closed) {
    try { applyHostRect(host, hostRestoreRect); } catch { /* 跨源/已禁止 */ }
  }
  sendToPeer({ type: '__subtitle_closed' });
});

shell.init();
// 调试入口：控制台可查置顶状态
(window as any).__easysubSubtitle = { shell, isPinned: () => shell.isPinned() };
// 偏好由面板在握手后推来；这里先按 storage 里已有的值渲染一遍，避免开窗瞬间空白
void storage.get('tmspeech_prefs').then((r) => {
  const prefs = (r['tmspeech_prefs'] as any) || {};
  shell.handle({ type: 'PREFS_PATCH', ...prefs });
});
