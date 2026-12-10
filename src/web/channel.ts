// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 面板页 ↔ 字幕浮窗 的跨窗口消息总线（纯 Web 版专用）。
//
// 主通道用 **BroadcastChannel**，而不是 window.postMessage/opener：
//   - opener 关系不可靠：浏览器对 window.open 的 noopener 处理、以及某些环境下浮窗
//     被当作独立标签页打开时，window.opener 为 null，消息直接石沉大海（实测如此）；
//   - BroadcastChannel 与窗口拓扑无关，同源即可通，双方互发互收，窗口关闭自动失效。
// 兜底通道保留 window.postMessage 直投（浮窗→面板走 opener，面板→浮窗走窗口引用）：
// 极老浏览器没有 BroadcastChannel 时仍能工作（此时 window 监听才会启用）。
//
// 消息形态：{ from: 'panel' | 'subtitle', pair: string, msg: any }。
//   from —— 过滤掉自己发的（按角色）；
//   pair —— **实例配对号**：同源下可能同时存在多对"面板 + 浮窗"（用户开了两个面板页），
//           而 BroadcastChannel 是全局广播。没有 pair 的话，B 面板的会话会被 A 浮窗的
//           "停止/关窗"消息停掉，两场会话的字幕也会串进彼此的浮窗，A 的让位请求还会
//           去挪 B 的面板窗口。面板开窗时把 pair 写进浮窗 URL，双方此后只认自己的对号。
//           空 pair（用户手写地址直接打开 subtitle.html）不做过滤，保持旧行为。
// 心跳与握手：浮窗每 2 秒广播一次 hello（保活）；ack 里带 needReady 标志，只有
// "面板刚加载，还没补齐过偏好"或"对端是刚开/刷新的浮窗页"时才会触发一次 ready →
// 面板重推偏好与状态。steady state 下心跳只确认在线，握手循环不会永远转下去。

export type ChannelRole = 'panel' | 'subtitle';

const HELLO_INTERVAL_MS = 2000;
const CHANNEL_NAME = 'easysub-web';
// 对端失联判定：浮窗每 2 秒发心跳、面板收到就回 ack，正常情况每秒都该有入站消息。
// 连续这么久没有任何入站（面板崩溃/被任务管理器杀掉，beforeunload 都没跑到）时，
// 浮窗不能永远停在"运行中"——字幕早就不会再来，按钮却还是可点的。
const PEER_LOST_MS = 8000;
// 台账 W4：浮窗侧判失联必须更宽松。面板加载大模型/首次编译 wasm 时主线程会连续阻塞
// 十几秒，期间 ack 全被卡住 —— 8 秒就判"面板已死"是误报（旧的失联处理会误把停止按钮
// 禁用、把还在跑的字幕行盖成"识别已停止"）。面板侧仍用 8 秒：浮窗被导航走/丢弃时
// 面板要及时收掉会话，这个语义不能在本次修改。
const SUBTITLE_PEER_LOST_MS = 20000;
const PEER_LOST_CHECK_MS = 2000;
// 配对号在浮窗 URL 上的参数名（面板开窗时带上，浮窗打开时读出来）
export const PAIR_PARAM = 'pair';

type MsgHandler = (msg: any) => void;

let role: ChannelRole = 'panel';
let handler: MsgHandler = () => {};
let onPeerReady: (() => void) | null = null;
let bus: BroadcastChannel | null = null;
let peerSeen = false;
let helloTimer: any = null;
let peerWatchTimer: any = null;
//: 台账 S12：stopChannel() 之后通道就作废了。以前只清定时器/关 BC，模块级状态全留着，
//: sendToPeer 也照旧往已关闭的通道投消息 —— 重新 init 前再次发送等于石沉大海。
let stopped = false;
//: 台账 S12：兜底 window 监听必须能被摘掉，所以要具名（以前是匿名函数，永不移除）。
let winMessageListener: ((e: MessageEvent) => void) | null = null;
// 本实例的配对号（见文件头）。面板侧自己生成、写进浮窗 URL；浮窗侧从 URL 读取。
let pairId = '';
export function setChannelPairId(id: string) { pairId = id || ''; }
// 面板侧：是否还在等一次「偏好补齐」握手。初始 true（面板刚加载，浮窗可能比它先开），
// 完成 ready 握手后置 false。没有它，2 秒一次的心跳会让 ack→ready→prime 循环永远转下去。
let awaitingPeerReady = true;
// 浮窗侧：本页是否已经发过 ready。新开/刷新的浮窗页自然为 false，补齐一次后即止。
let readySent = false;

// 兜底：极老环境无 BroadcastChannel 时用 window.postMessage 直投。
// 目标：浮窗角色投 window.opener；面板角色没有 opener，投自己 open 出来的浮窗
// 引用（setFallbackPeerWindow 登记）。两个方向都不依赖广播，点对点送达。
// 台账 C6：以前 targetOrigin 用 '*'，任意源的窗口都能收到这些消息（含字幕文本）；
// 现在先校验目标窗口同源，再用 location.origin 作为 targetOrigin。
// 台账 B-2：file:// 下 origin 序列化是字符串 "null"，它**不是**合法 targetOrigin
// （postMessage 只接受 "*"、"/" 或合法 origin，传 "null" 会抛 SyntaxError → 消息静默丢失）。
// 这种极窄组合下回退 "*"，安全性由前面的同源校验保证。
let fallbackTarget: Window | null = null;
export function setFallbackPeerWindow(w: Window | null) {
  fallbackTarget = w && !w.closed ? w : null;
}

function postViaOpener(msg: any) {
  const w = role === 'subtitle' ? (window.opener as Window | null) : fallbackTarget;
  if (!w) return;
  // 读 location 失败（跨源 SecurityError）或不同源：宁可不发，也不能把消息投给陌生源
  try {
    if (w.location.origin !== location.origin) return;
  } catch { return; }
  // 台账 B-2：file:// 的 "null" 不能直接当 targetOrigin；回退 "*" 时目标已经过同源校验。
  const targetOrigin = location.origin === 'null' ? '*' : location.origin;
  try { w.postMessage({ from: role, pair: pairId, msg }, targetOrigin); } catch { /* 已关闭 */ }
}

/**
 * 投递一条消息给对端。
 *
 * 返回 void（台账 S10）：以前恒返回 `true`（无 bus、无 opener 时照样 true），是"送达"的
 * 假承诺，且全仓没有任何调用方使用这个返回值 —— 在线与否请用 `hasPeer()` /
 * `web/panel.ts` 的 waitForPeer。
 */
export function sendToPeer(msg: any): void {
  if (stopped) return;                       // 台账 S12：通道已停，不再投递
  const payload = { from: role, pair: pairId, msg };
  if (bus) {
    try { bus.postMessage(payload); return; } catch { /* 通道已关闭，退回 opener */ }
  }
  postViaOpener(msg);
}

export function hasPeer(): boolean { return peerSeen; }

// 对端窗口已经确认消失时清掉"在线"标记。不清的话，浮窗关掉之后 hasPeer() 仍为真：
// 面板会立刻通过 waitForPeer 并发 __park_host 给一个不存在的窗口，随后因为挪不动而
// 报出"浏览器不允许挪窗口"这种误导性提示（真实原因是对端已经没了）。
export function resetPeerSeen() { peerSeen = false; }

// 「对端已经没了」的回调。两个角色都可能用：
//   浮窗侧：面板崩溃/被任务管理器杀掉（beforeunload 都没跑到）时收敛显示端；
//   面板侧：浮窗被手动导航到别的网址、或被浏览器丢弃时收敛会话。
// 共同判据只有一条——连续 N 秒收不到任何入站消息（正常时每 2 秒必有一次心跳往返）。
let onPeerLost: (() => void) | null = null;
export function setPeerLostHandler(fn: (() => void) | null) { onPeerLost = fn; }

// 「失联之后又收到消息」的回调（台账 S6）。
// 注意它与 initChannel 的 onPeerReconnected **不是一回事**：后者只在"握手完成"（收到
// __ready）时触发，而 __ready 只由浮窗发给面板 —— 浮窗自己永远收不到，所以浮窗侧的
// "恢复"必须靠这里。浮窗用它撤掉失联降级提示（那提示是常驻的，不撤就一直挂着）。
let onPeerBack: (() => void) | null = null;
export function setPeerBackHandler(fn: (() => void) | null) { onPeerBack = fn; }

export function initChannel(r: ChannelRole, onMessage: MsgHandler, onPeerReconnected?: () => void) {
  role = r;
  stopped = false;                          // 台账 S12：允许 stopChannel 之后重新 init
  handler = onMessage;
  onPeerReady = onPeerReconnected ?? null;
  // 两个角色对"多久没入站算失联"的容忍度不同（见 SUBTITLE_PEER_LOST_MS 注释）
  const lostMs = r === 'subtitle' ? SUBTITLE_PEER_LOST_MS : PEER_LOST_MS;

  // 最后一次收到对端消息的时刻。心跳/ack/业务消息都算——只要通道还活着就一定有入站。
  let lastPeerMsgAt = Date.now();
  let lostNotified = false;

  const dispatch = (msg: any) => {
    if (!msg || typeof msg !== 'object') return;
    // 台账 S6：上一刻还判着"对端失联"、现在收到任何消息 = 通道恢复了。
    // 通知宿主撤销失联降级提示（浮窗侧唯一能拿到这个信号的地方；见 setPeerBackHandler）。
    const wasLost = lostNotified;
    lastPeerMsgAt = Date.now();
    lostNotified = false;
    if (wasLost) {
      peerSeen = true;
      try { onPeerBack?.(); } catch (err) { console.error('[EasySub] 对端恢复回调异常', err); }
    }

    if (msg.type === '__hello') {
      peerSeen = true;
      // 收到心跳即确认对端在。needReady 告诉对端"我这边还欠一次偏好补齐"
      // （面板刚加载、还没完成过 ready 握手），否则只确认在线、不触发重推。
      sendToPeer({ type: '__ack', needReady: awaitingPeerReady });
      return;
    }
    if (msg.type === '__ack') {
      peerSeen = true;
      // ready 只在两种情况下发：本浮窗页还没发过（新开/刷新的浮窗要一次补齐），
      // 或对端明说它在等（面板刚加载，对面是旧浮窗）。其余心跳只确认在线。
      if (!readySent || msg.needReady) {
        readySent = true;
        sendToPeer({ type: '__ready' });
      }
      return;
    }
    if (msg.type === '__ready') {
      peerSeen = true;
      awaitingPeerReady = false;
      onPeerReady?.();
      return;
    }
    try { handler(msg); } catch (err) { console.error('[EasySub] 跨窗口消息处理异常', err); }
  };

  // 配对号过滤：只处理属于本对（本面板 + 它的浮窗）的消息。同源下第二个面板页、
  // 或用户手写地址打开的另一份 subtitle.html，都会在同一频道里广播——不过滤的话
  // 别人的"停止/关窗"会停掉本场会话，两边字幕也会互串。
  // 本端没有配对号（旧版页面/手工打开的浮窗）时不隔离，保持宽松兼容。
  // 注意：**不要**放宽成"对端 pair 为空也接受"——那样手写打开的空 pair 浮窗会满足
  // hasPeer()，让位请求会被发给一个 window.opener 为 null、改不动面板的窗口，最终误报
  // "浏览器不允许挪窗口"；它的 STOP/LOCK/__subtitle_closed 还会打到同源每一个面板。
  // 手写打开 subtitle.html 属于无配对孤儿窗口（无面板可归属），维持原严格判定更安全。
  const pairedWithUs = (p: unknown) => !pairId || p === pairId;

  if (typeof BroadcastChannel !== 'undefined') {
    // 构造也可能抛（隐私模式/被策略禁用）：抛出去会让整个入口脚本夭折，
    // 连下面的 window 兜底通道都注册不上。失败就退回兜底通道。
    try {
      bus = new BroadcastChannel(CHANNEL_NAME);
      bus.addEventListener('message', (e: MessageEvent) => {
        const d = e.data;
        // 过滤自己发的消息与别人的配对号（BroadcastChannel 本身不回送发送方，统一过滤无害）
        if (!d || d.from === role || !pairedWithUs(d.pair)) return;
        dispatch(d.msg);
      });
    } catch (e) {
      bus = null;
      console.warn('[EasySub] BroadcastChannel 不可用，退回 window 消息通道', e);
    }
  }

  // window 兜底通道仅在无 BroadcastChannel 时启用：BC 可用时它是纯冗余（双向
  // 都走广播），而 window 通道谁都能投递，没必要常驻一个伪造消息的入口。
  if (!bus) {
    // 具名保存：stopChannel 要能摘掉它（台账 S12；匿名函数永远移不掉）。
    winMessageListener = (e: MessageEvent) => {
      // 同源校验：window 通道谁都能投递，不校验 origin 的话，任意同浏览器页面都能
      // 伪造 {from:'subtitle', msg:{type:'STOP_RECOGNITION'}} 之类的控制消息。
      // file:// 下两侧 origin 都是字符串 "null"，等值比较依然成立。
      if (e.origin !== location.origin) return;
      const d = e.data;
      if (!d || d.from === role || !('msg' in d) || !pairedWithUs(d.pair)) return;
      dispatch(d.msg);
    };
    window.addEventListener('message', winMessageListener);
  }

  // 心跳与失联看门狗，两个角色都要：
  //   - 浮窗发 hello（保活）；面板收到后回 ack。正常时每 2 秒必有一次入站往返。
  //   - 连续 lostMs 没有任何入站 → 对端已不在（浮窗被导航走/被浏览器丢弃、
  //     或面板崩溃被强杀导致 beforeunload 没跑到）→ 上报，由宿主如实收敛。
  //   lostMs 按角色取值：浮窗侧 20s（见 SUBTITLE_PEER_LOST_MS），面板侧仍是 8s。
  // 面板侧的 onPeerLost 只在"本该有浮窗"时才会被宿主采取动作（见 web/panel.ts），
  // 所以这里无条件安装不会误伤"用户主动关掉字幕显示"的正常情形。
  if (role === 'subtitle') {
    // 注：__subtitle_closed 不在这里发——那条消息每次关窗只能发一条（host 侧据此区分
    // "用户关窗"与"面板主动关窗"）。发送点在 web/subtitle.ts 的 pagehide，
    // 那里还要赶在页面销毁前把面板窗口几何还原。
    const beat = () => sendToPeer({ type: '__hello' });
    beat();
    helloTimer = setInterval(beat, HELLO_INTERVAL_MS);
  }
  peerWatchTimer = setInterval(() => {
    if (lostNotified || Date.now() - lastPeerMsgAt < lostMs) return;
    lostNotified = true;
    peerSeen = false;
    onPeerLost?.();
  }, PEER_LOST_CHECK_MS);
}

export function stopChannel() {
  // 台账 S12：停 = 真的停。除了定时器与通道，还要摘掉 window 监听、清掉模块级状态，
  // 并置 stopped 让 sendToPeer 之后直接 return（否则"已停止"的通道仍会投递）。
  stopped = true;
  if (helloTimer) { clearInterval(helloTimer); helloTimer = null; }
  if (peerWatchTimer) { clearInterval(peerWatchTimer); peerWatchTimer = null; }
  if (winMessageListener) {
    window.removeEventListener('message', winMessageListener);
    winMessageListener = null;
  }
  try { bus?.close(); } catch { /* 已关闭 */ }
  bus = null;
  // 只复位"通道/握手"的记忆：handler 与两个回调保留（重新 init 会覆盖），
  // 但这三个不清的话，stop 之后 hasPeer() 仍为真、下一次 init 也不会重新走握手。
  peerSeen = false;
  readySent = false;
  awaitingPeerReady = true;
}
