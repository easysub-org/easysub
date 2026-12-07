// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
import { Overlay } from './overlay';
console.log('[TM Content] loaded');
// 坑：background 可能在同一页面重复注入本脚本（启动重试、导航重注入竞态）。
// 这里刻意不用 window 标记拦截重复副本——扩展重载后旧标记会残留，把新副本误杀，
// 导致该页字幕失效到手动刷新为止。正确策略是"后来者接管"：
// Overlay.create() 会按 DOM id 移除旧节点，消息处理全部幂等，多副本并存也只显示一层字幕。

// 叠层实现与悬浮字幕窗共用 src/overlay.ts（唯一事实源），本文件只负责接线：
// 挂载进页面（含全屏迁移），接收 background 的 tabs.sendMessage 消息。
const overlayHost = new Overlay({
  trackFullscreen: true,
  // 坑：background 在 ERROR 收敛时刻意**不**隐藏页内叠层，好让用户看清"为什么停了"；
  // 而点掉那条提示才是"看完了"的信号。以前页内叠层没接这个回调，于是提示点掉后
  // 冻结的字幕框永久留在页面上（只能刷新页面）—— 这里回告 background 由它统一隐藏。
  onNoticeDismiss: () => {
    // MV3 里 sendMessage 返回 Promise（SW 刚被回收时可能 reject）；老实现返回 undefined，
    // 用 Promise.resolve 包一层统一吞掉两种形态的失败。
    Promise.resolve(chrome.runtime.sendMessage({ type: 'OVERLAY_NOTICE_DISMISSED' })).catch(() => {});
  },
});

// 坑：PING 必须显式应答（sendResponse + return true）。background 用
// chrome.tabs.sendMessage(PING) 的 resolve/reject 判断"页面里是否已有字幕层"，
// 而接收方存在却不响应时该 Promise 必然 reject —— 于是探测恒为 false，
// 每次启动、每次导航 complete 都会再注入一份副本。每份副本各持一套
// onMessage 监听 + runtime 端口 + fullscreenchange 监听 + ResizeObserver，
// 且都会响应每条消息、各自写 storage（写放大），并在特定交错下留下
// "节点已被摘除却拒绝重建"的僵尸实例（字幕消失到刷新为止）。

// B17-R：端口断着时的"懒重连"入口，由文件底部的 monitorExtension 赋值。
// 为什么要有它：**卸载哨兵只在真有叠层要收的时候才值得唤醒 SW**。没有端口就没有"扩展
// 卸载"事件源，而为了拿到它去无条件周期重连，会把 MV3 的 SW 从"空闲 30s 回收"变成
// "每 30s 被唤醒一次"的永驻态（耗电/CPU）。折中：收到任何消息（说明扩展活着、正在跟
// 本页打交道）时才顺手把端口接回来；没有叠层时不接。
let revivePortLazily: (() => void) | null = null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'PING') {
    sendResponse({ ok: true });
    revivePortLazily?.();   // 探测消息也是消息：趁 SW 活着把哨兵接回来
    return true;
  }
  // 坑：background.ensureOverlay 用 sendMessage 的 resolve/reject 判断"显示令是否生效"。
  // 以前这里处理 OVERLAY_TOGGLE 却不应答，MV3 会把 promise 判成 reject（ok===false）——
  // 每次开始/导航都记一条"显示令重试仍失败"的假警告，还白等 250ms。
  if (msg?.type === 'OVERLAY_TOGGLE') {
    overlayHost.handle(msg);
    sendResponse({ ok: true });
    // 放在 handle 之后：visible:false 会就地 destroy 叠层，接在它前面会白连一次；
    // 接在后面才能按"现在还有没有叠层"来决定要不要恢复哨兵。
    revivePortLazily?.();
    return true;
  }
  overlayHost.handle(msg);
  revivePortLazily?.();
});

// 监听扩展断开，自动隐藏字幕
(function monitorExtension() {
  // B17-R：端口必须可重建（否则第一次 SW 回收之后"扩展卸载哨兵"就永远消失了 —— 扩展更新/
  // 卸载时旧叠层会一直冻结到页面刷新），但**只在真有叠层要收的时候**才重连：
  //   · 哨兵的全部价值 = 扩展被卸载/重载时，把还挂在页面上的那块冻结字幕框收掉；
  //   · 叠层已被隐藏（OVERLAY_TOGGLE visible:false → overlay.destroy()，DOM 节点被摘掉）
  //     时页面上没有任何东西需要收，这时重连只会无谓唤醒 SW —— MV3 的 SW 空闲 ~30s 回收，
  //     我们每 30s 唤醒它一次就等于让它永驻（耗电/CPU）。所以：**无叠层 = 不调度重连**。
  //   · 退避 1s→2s→5s→10s→30s（上限），断开越频繁唤醒越稀疏；收到任何消息或叠层重新出现
  //     （onMessage 里的懒重连）即把退避复位，会话进行中能立刻恢复哨兵。
  const OVERLAY_ID = 'tmspeech-overlay';   // overlay.ts create() 里的固定 id
  const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
  let port: chrome.runtime.Port | null = null;
  let retryTimer: any = null;
  let attempt = 0;

  /** 叠层是否真的还在页面上：destroy() 会把节点摘掉，所以这是"还有东西要收"的唯一判据。 */
  const overlayPresent = () => !!document.getElementById(OVERLAY_ID);

  const connect = () => {
    if (port) return;                 // 已经有活端口：不必重复连接
    try {
      port = chrome.runtime.connect({ name: 'content' });
    } catch {
      // 扩展上下文已作废（卸载/重载）：连都连不上，叠层也不会再收到任何消息 —— 直接收掉，
      // 免得页面上只剩一块永远冻结的字幕框（只能刷新页面才消失）。也不再调度重连。
      port = null;
      overlayHost.destroy();
      return;
    }
    const p = port;
    p.onDisconnect.addListener(() => {
      if (port === p) port = null;
      // 坑：MV3 的后台 SW 空闲约 30 秒就被回收，这会让**所有端口**断开——那是常态，
      // 不是扩展卸载。以前这里无条件 destroy()，每个静默超过 30s 的会话都会清空
      // recentSentences/lastDoneSeq/_statusKey，页内先闪回"正在等待音频"。
      // 只有 runtime.id 消失（扩展被卸载/重载，上下文已作废）才真的该销毁叠层。
      if (!chrome.runtime?.id) { overlayHost.destroy(); return; }
      scheduleReconnect();
    });
  };

  const scheduleReconnect = () => {
    // 无叠层：不唤醒 SW（B17-R 的核心取舍，见上方注释）
    if (!overlayPresent()) return;
    if (retryTimer) return;
    const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    attempt++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      // 等待期间叠层可能已被隐藏：再判一次，避免这次唤醒白花
      if (!overlayPresent()) return;
      connect();
    }, delay);
  };

  // 懒重连（onMessage 里调用）：收到消息说明扩展活着 —— 复位退避，端口若已断就顺手接回来。
  revivePortLazily = () => {
    attempt = 0;
    if (!overlayPresent()) {
      // 叠层已被隐藏：没有要收的东西，也撤掉待触发的重连（否则它照样会唤醒 SW）
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      return;
    }
    if (port) return;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    connect();
  };

  // 没有叠层就先不建端口：那只是一条"无物可守"的连接，纯白唤醒 SW。
  // 叠层出现后由 onMessage 的懒重连接回来（叠层只可能由 OVERLAY_TOGGLE visible:true
  // 创建，而那条消息正好会触发懒重连）。
  if (overlayPresent()) connect();
})();