// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
import { t } from './i18n';
import { createLogBuffer } from './logbus';
import { apiSettingsFromPrefs, originPatternFor } from './translate-api';
// 字幕记录的读写全部收敛在 transcript-store（与纯 Web 版共用同一份实现）；
// 这里只需要追加与挂译文两个入口，其余导出留给未来可能用到的地方。
import { appendTranscript, attachTranscriptTranslation } from './transcript-store';
const PENDING_KEY = 'pendingInit';
// offscreen 文档"当前装的是哪套识别配置"的指纹（见 startRecognition 的复用判定）。
// 识别配置（语言/标点/端点阈值/热词）在 createOnlineRecognizer 时一次性烘焙进 WASM，
// 只有配置一致才允许复用残留文档；不一致必须重建，否则用户改了热词/阈值却不生效。
// 正常流程下停止即销毁文档（见 cleanupAll），此指纹只服务于崩溃残留等异常场景的复用判定。
const OFFSCREEN_CFG_KEY = 'offscreenCfgKey';
// 坑：会话核心状态全是下面的 SW 内存全局变量，service worker 空闲约 30 秒即被杀、全部归零。
// 不在 storage.session 里留一份跨重启快照的话，"SW 已死期间用户关掉了被捕获标签页"
// 这一窗口期内触发的事件将无人能识别（onRemoved 冷启动后内存里 tabId 是 null）。
// storage.session 随浏览器关闭自动清空、且对页面内容不可见，正适合放这类敏感运行态。
const SESSION_KEY = 'runningSession';
// 坑：锁态的唯一事实源是 storage.local['tmspeech_locked']；下面的 overlayLocked 只是
// 本 SW 生命周期的内存缓存。SW 空闲约 30s 被杀后缓存归零，若任何路径只读缓存不回源
// storage，就会出现"三端锁态发散"（popup 说没锁 / 字幕层实际锁着 / 新建层按未锁绘制）。
const LOCK_KEY = 'tmspeech_locked';
let captureTabId: number | null = null;
// 音频来源：'tab'=标签页捕获 | 'system'=系统音频（offscreen 内 getDisplayMedia 环回）
// | 'mic'=麦克风。system/mic 模式无目标标签页，captureTabId 恒为 null，
// "关标签页自动停止"/字幕层注入等 tab 逻辑全部天然跳过，字幕显示端为悬浮窗。
let sessionSource: 'tab' | 'system' | 'mic' | 'helper' | 'page' = 'tab';
/** 页面采音（source='page'）的内容脚本端口集合：会话结束/切换时统一断开。 */
const pageAudioPorts = new Set<any>();
/** 页面采音最近一次"重注入"的时间：导航与端口断开会各触发一次，用它在 1.5s 内去重。 */
let lastPageReinjectAt = 0;
// 麦克风采集的宿主是悬浮字幕窗（可见扩展页）：Chrome 不允许 offscreen 文档做
// getUserMedia 音频采集（报 NotAllowedError，权限气泡也无从展示），而系统音频的
// getDisplayMedia 选择器是特批例外——所以 mic 模式的音频轨只能在悬浮窗里拿。
// popup → bg → 悬浮窗开流，PCM 块经 bg 中转喂给 offscreen 的识别管道。
// 设备不在此处指定：交给 Chrome 授权弹窗选择并记住，扩展内不做设备下拉。
// 悬浮字幕窗（独立扩展页弹窗，可置顶画中画）：仅显示端，关窗不影响识别会话。
let floatingWinId: number | null = null;
// 悬浮窗 id 的持久化镜像（storage.session）：SW 被回收后内存值归零，而"关的是不是悬浮窗"
// 与"要不要开新窗"都依赖它。不落库的话，冷启动后用户在关别的窗口时会被误判成关悬浮窗
// （system/mic 会话被无辜停掉）。
const FLOATING_WIN_KEY = 'floatingWindowId';
function persistFloatingWin() {
  if (floatingWinId != null) chrome.storage.session.set({ [FLOATING_WIN_KEY]: floatingWinId }).catch(() => {});
  else chrome.storage.session.remove(FLOATING_WIN_KEY).catch(() => {});
}
let floatingPort: chrome.runtime.Port | null = null;
let pipelineStatus = 'Stopped';
// 会话开始时刻（Date.now()）：START 成功或 FW_POP 首见 Running 时盖章；
// 纳入 persistSession 快照，SW 重启后 GET_STATUS 仍能还原真实计时基准。
// 0 = 无进行中会话（cleanupAll 清零）。
let sessionStartedAt = 0;
let overlayLocked = false;
let offscreenPort: chrome.runtime.Port | null = null;
// 本 SW 生命周期内的配置指纹镜像（与 storage.session 的 OFFSCREEN_CFG_KEY 同步）。
// 用于同步判断"当前 offscreen 文档是不是正在跑的会话文档"，避免"测试翻译"结束时
// 的 closeDocument 把正在识别的文档（连同已加载的模型）误杀。
let offscreenCfgKeyInMem: string | null = null;
let reconnectTimer: any = null;
// 坑：START_RECOGNITION 的异步体里有多个 await 点（closeDocument、轮询等最长可拖 1.5s+），
// 期间用户点 STOP 触发 cleanupAll 后，START 残余代码仍会继续执行：重置 Running、新建
// offscreen 文档、投递 INIT——用户已明确停止，采集却继续（幽灵会话）。
// 解法：会话代次计数器，每次 START 与任何清理路径都自增；START 异步体在每个恢复点核对
// 代次，不匹配立即中止（不再置状态/不发消息/不创建文档）。
// 坑：初值**不能是 0**。这个代次还会随 PAGE_AUDIO_START/STOP 发给内容脚本，而内容脚本的
// state 活在页面里、跨 SW 重启不丢；SW 重启后计数归零会让新 START 的 epoch 永远小于页面
// 残留值，被当成过期启动静默丢弃（page 音源从此无声、且每次 SW 回收后更糟）。
// 用 Date.now() 保证跨 SW 生命周期单调（重启间隔以秒计，毫秒时钟必然更大）。
let sessionEpoch = Date.now();
/**
 * 本 SW 生命周期内**是否已经终结过会话**（cleanupAll 置 true，START 置 false）。
 * 为什么需要它（B6）：RECONNECT 是 offscreen 在端口断开 1s 后补发的自愈消息，会与用户的
 * STOP 交错。冷启动时内存 pipelineStatus 也是 'Stopped'，光看它会误杀正常自愈；
 * 而"本实例跑过 cleanupAll"就等价于"这场会话已经明确结束"，据此丢弃残余 RECONNECT 才准。
 */
let sessionTerminated = false;
/**
 * **我们自己**正在关闭的 offscreen 端口（盲审 S3：用时间戳是错的，两个方向都错 ——
 * ① START 的 !reuseDoc 分支没盖戳，原 bug 仍在；② 2 秒窗口会把"停止后马上重试"的真断开
 * 一起吞掉 → 会话永远停在 Running、无字幕无错误）。改成**按端口身份**精确识别：
 * 自带关闭标记的端口断开 = 我们造成的（不武装重连定时器）；其余断开一律正常武装。
 */
const selfClosingPorts = new WeakSet<any>();

/** 关闭 offscreen 文档的**唯一入口**：先给当前端口盖"自关闭"戳，再关。 */
function selfCloseOffscreen() {
  if (offscreenPort) selfClosingPorts.add(offscreenPort);
  try { chrome.offscreen.closeDocument().catch(() => {}); } catch {}
}
// 电平快照（最近 60 条，~7s）：波形只在 popup 打开时渲染，LEVEL 消息收不到时
// 快照兜底，让"每次打开面板"都能恢复上一段波形而不是从空基线重新填充。
const LEVEL_SNAPSHOT_MAX = 60;
let bgLevels: number[] = [];

// —— 全部日志（用户要的"日志区"）：默认不看，面板底部按钮才展开 ——
// 单一真相源放在 background：面板(popup)、offscreen、浮窗、助手的消息都汇到这里，
// popup 关掉再打开也能看到历史（节流镜像到 storage.session，SW 被回收也还能捞回来）。
const bgLogs = createLogBuffer();
let logFlushTimer: any = null;
//: 出错时不要把唯一显示端（悬浮字幕窗）关掉——用户得看见原因（"闪一下就没了"曾是最差体验）。
let keepFloatingForNotice = false;
// B2：错误收敛时页内叠层被刻意留下显示原因（cleanupAll 的 keepDisplayForNotice），
// 但用户可能根本不点那条提示 —— 定时兜底到点后收掉，否则冻结的字幕框会永久留在页面上
// （页内叠层只能靠刷新页面摘掉）。
let noticeHideTimer: any = null;
// 与 noticeHideTimer 配对：新会话开始时据此判断"上一场留在旧页的那块叠层该收掉还是复用"。
let noticeHideTabId: number | null = null;

/** 记一条并广播。`meta`（id/t）用于**沿用调用方的身份** —— 面板自己记过的那条会带着
 *  同一个 id 回来，去重才命中（否则同一条在日志窗里出现两三遍，独立审查 B1）。 */
function logLine(level: 'info' | 'warn' | 'error', source: string, message: string,
                 meta?: { t?: number; id?: string }) {
  const entry = bgLogs.append(level, source, String(message == null ? '' : message), meta);
  sendToPopup({ type: 'LOG_APPEND', entry });
  if (!logFlushTimer) logFlushTimer = setTimeout(flushLogs, 1000);
  return entry;
}

function flushLogs() {
  logFlushTimer = null;
  try {
    // 只镜像最后 200 条：storage.session 是给"重开面板还能看到刚才发生了什么"，不是长期档案
    chrome.storage.session.set({ tmspeech_logs: bgLogs.list().slice(-200) }).catch(() => {});
  } catch { /* session 存储不可用（老浏览器）：内存里那份仍然能用 */ }
}

async function restoreLogs() {
  try {
    const r = await chrome.storage.session.get('tmspeech_logs');
    const saved = (r && (r as any).tmspeech_logs) || [];
    // 独立审查 B11：恢复的条目要**按时间插回正确位置**，不能无脑追加到末尾 —— SW 冷启动后
    // 可能已经有新日志进来，追加会把顺序弄反，而且超上限时环形裁剪从头部丢的正是这些新日志。
    const known = new Set(bgLogs.list().map((e) => e.id));
    const restored = saved.filter((e: any) => e && !known.has(e.id));
    const merged = [...restored, ...bgLogs.list()].sort((a, b) => (a.t || 0) - (b.t || 0));
    bgLogs.clear();
    for (const e of merged) bgLogs.append(e.level || 'info', e.source || 'app', e.message || '', { t: e.t, id: e.id });
  } catch { /* 读不到就算新会话 */ }
}

void restoreLogs();

// SW 冷启动补装一次 Origin 规则：用户可能早就配好了地址、之后没再改过设置
// （动态规则本身是持久化的，这里只是保证"升级/首次启用"后也一定装上）。
void chrome.storage.local.get('tmspeech_prefs')
  .then((r: any) => syncApiOriginRule(apiSettingsFromPrefs(r?.tmspeech_prefs || {}).base))
  .catch(() => {});

//: 只维护**一条**动态规则（用户改地址就替换它）。
const API_ORIGIN_RULE_ID = 90210;

/**
 * 给"用户配置的翻译 API 地址"去掉 `Origin`/`Referer` 请求头。
 *
 * 为什么需要（用户实测）：Ollama 默认只放行 localhost 页面，扩展发的是
 * `Origin: chrome-extension://<ID>` → **403**，而 Web 版同配置能用。`Origin` 是禁止修改的
 * 头，JS 层面删不掉，只能用 declarativeNetRequest。
 * 范围刻意收得很紧：**只这一个 host**、只删这两个头、只作用于本扩展发起的请求
 * （`initiatorDomains: [chrome.runtime.id]`），对网页与其它域名零影响。
 * 对非 Ollama 的服务同样安全（云端 API 一般不看 Origin；删掉也无副作用）。
 */
async function syncApiOriginRule(base: string) {
  try {
    const dnr: any = (chrome as any).declarativeNetRequest;
    if (!dnr?.updateDynamicRules) return;                 // 老版本/权限缺失：静默跳过，报错文案兜底
    const pattern = originPatternFor(base);
    const existing = await dnr.getDynamicRules();
    const current = existing.find((r: any) => r.id === API_ORIGIN_RULE_ID);
    const same = !!current
      && current.condition?.urlFilter === pattern
      && Array.isArray(current.condition?.initiatorDomains)
      && current.condition.initiatorDomains[0] === chrome.runtime.id;
    // 规则没变化就**什么都不做**：既不重写、也不打日志。
    // 这条同步会被面板每次保存/测试翻译/SW 冷启动各调一次，早先每次都打一行 →
    // 用户日志区被"已为该地址移除 Origin/Referer 请求头…"刷屏（实测反馈）。
    if (same) return;
    const removeRuleIds = existing.filter((r: any) => r.id === API_ORIGIN_RULE_ID).map((r: any) => r.id);
    if (!pattern) {
      if (removeRuleIds.length) await dnr.updateDynamicRules({ removeRuleIds });
      return;
    }
    await dnr.updateDynamicRules({
      removeRuleIds,
      addRules: [{
        id: API_ORIGIN_RULE_ID,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          requestHeaders: [
            { header: 'Origin', operation: 'remove' },
            { header: 'Referer', operation: 'remove' },
          ],
        },
        condition: {
          urlFilter: pattern,
          // **必须收窄到"本扩展发起的请求"** —— 这条是血的教训：先前为了排查扩展 403
          // 把它去掉后，规则开始匹配**整个 profile 里所有发往该地址的请求**，包括 :8000
          // 页面的 CORS 预检：页面预检的 Origin 被删掉 → Ollama 的 CORS 层不接管、落到路由
          // → /v1/chat/completions 只注册 POST → **405 + Allow: POST** → 页面被 CORS 挡死。
          // （用户用逐字节复刻证明了这一点：带 Origin → 204 全套 CORS 头；无 Origin → 405。）
          initiatorDomains: [chrome.runtime.id],
          resourceTypes: ['xmlhttprequest', 'other'],
        },
      }],
    });
    // 只在**真的装/换**规则时记一条（用户能据此确认规则已就位，且不再刷屏）
    logLine('info', 'app', `已为该地址移除 Origin/Referer 请求头：${pattern}`);
  } catch (e) {
    // 规则下发失败不该影响翻译本身（顶多还是 403，报错文案会告诉用户怎么办）
    logLine('warn', 'app', '同步翻译 API 的 Origin 规则失败: ' + e);
  }
}

function sendToPopup(msg: any) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

/** 浮窗还没连上端口时暂存的提示（独立审查 B5：NOTICE 是一次性的，丢了就永远没有原因了）。
 *  B14：暂存必须带上"什么时候排的、哪一场会话"—— 否则下一次 onConnect（可能是几十秒后、
 *  甚至下一场空会话）会把上一场那条早已不成立的错误原样回播，用户对着它无从判断。 */
const PENDING_NOTICE_TTL_MS = 60_000;
let pendingNotice: { payload: any; t: number; epoch: number } | null = null;

/** 给浮窗发常驻提示；窗口/端口还没就绪就先存着，等 onConnect 补发。 */
function notifyFloating(level: 'info' | 'error', message: string) {
  const payload = { type: 'NOTICE', level, message };
  // tab/page 音源没有浮窗，页内叠层才是唯一显示端；只发浮窗会把原因排进
  // pendingNotice 后永远没人消费（用户只看到字幕层突然消失）。
  if (captureTabId) sendToTab(captureTabId, payload);
  if (!floatingPort) {
    // 只有没有页内显示端（system/mic/helper）时才排队等浮窗端口连接；tab/page
    // 若发送失败（content 未注入），至少日志里已有原因，不能把旧提示留给下一场。
    if (captureTabId == null) pendingNotice = { payload, t: Date.now(), epoch: sessionEpoch };
    return;
  }
  sendToFloating(payload);
}

/** 撤掉浮窗上的常驻提示（新会话开始、或原因已不成立时）。 */
function clearFloatingNotice() {
  pendingNotice = null;
  // 页内叠层与浮窗都清；否则 error 后下一场开始，页内还挂着上一场的原因。
  sendToDisplays({ type: 'NOTICE', message: '' });
}

function sendToTab(tabId: number, msg: any) {
  chrome.tabs.sendMessage(tabId, msg).catch(() => {});
}

// 悬浮字幕窗显示消息扇出：端口随窗口关闭已自动置空，发送失败（窗口正在关闭）静默忽略
function sendToFloating(payload: any) {
  if (!floatingPort) return;
  try { floatingPort.postMessage(payload); } catch {} // eslint-disable-line no-empty
}

// 字幕显示设置消息双扇出：tab 模式进页内叠层，system 模式进悬浮窗（同一套协议，
// overlay.ts 共用实现）——popup 的锁定/字号/上一句/回看/外观调整实时同步到两个端
function sendToDisplays(payload: any) {
  if (captureTabId) sendToTab(captureTabId, payload);
  sendToFloating(payload);
}

/**
 * 给 offscreen 投递消息的**唯一出口**（B15）。
 * 为什么需要包一层：`offscreenPort` 在"端口已断开、但 onDisconnect 还没来得及置空"的窗口里
 * 仍然非空（cleanupAll 刻意不手动置空，见其注释），此时 postMessage 会抛 —— 以前散落在各处
 * 的裸 `offscreenPort.postMessage(...)` 会变成未捕获的拒绝。热路径上的音频块转发
 * （MIC_CHUNK / PAGE_AUDIO）自带等价 try/catch，其余控制/状态消息一律走这里。
 * 返回是否真的投递成功，供"必须送达"的调用点（STREAM_READY）判断并记日志。
 */
function postOffscreen(msg: any): boolean {
  if (!offscreenPort) return false;
  try { offscreenPort.postMessage(msg); return true; } catch { return false; }
}

// —— 悬浮字幕窗开合（唯一入口：START_RECOGNITION 按音源自动决定，popup 不再手动开关）——
//: openFloating 的 in-flight 串行化（B12）。照 ensureOffscreen 的写法：
//: 去重原本只靠 floatingWinId / storage 镜像，而下面有一次真实 `await storage.get` ——
//: 两个调用落在同一个读窗口里时会各自判定"没开过"、各自 create，后建的覆盖 floatingWinId，
//: 先建的成了没人管的孤儿窗口（后续消息只发给新窗口，用户桌面上却有两个）。
let openFloatingInFlight: Promise<void> | null = null;
async function openFloating(): Promise<void> {
  if (openFloatingInFlight) return openFloatingInFlight;
  const run = openFloatingOnce();
  openFloatingInFlight = run;
  try {
    await run;
  } finally {
    if (openFloatingInFlight === run) openFloatingInFlight = null;
  }
}

async function openFloatingOnce(): Promise<void> {
  // P3：建窗是异步的（windows.create），途中用户可能已经停止 —— 记下入口代次用于收尾判定。
  const epochAtEntry = sessionEpoch;
  // 已开着就聚焦；窗口 id 失效（用户手动关闭后 storage 之外的陈旧引用）则重建
  if (floatingWinId != null) {
    try { await chrome.windows.update(floatingWinId, { focused: true }); return; } catch { floatingWinId = null; }
  }
  // 坑：floatingWinId 是内存值，SW 被回收后重启就归零。同一场会话若再开窗（RECONNECT
  // 自愈等路径），这里会以为"没开过"而新开一个——桌面上出现两个悬浮字幕窗，旧的那个
  // 还成了没人管的孤儿（后续消息只发给新窗口）。回源持久化镜像先复用旧窗。
  try {
    const id = (await chrome.storage.session.get(FLOATING_WIN_KEY))[FLOATING_WIN_KEY];
    if (typeof id === 'number') {
      try { await chrome.windows.update(id, { focused: true }); floatingWinId = id; return; }
      catch { persistFloatingWin(); } // 陈旧 id：清掉镜像，走新建
    }
  } catch { /* storage 异常：按"没开过"处理，与旧行为一致 */ }
  const win = await chrome.windows.create({
    url: 'floating.html', type: 'popup', width: 780, height: 240,
  });
  // P3：建窗途中会话已被停止（cleanupAll 已经做出"该关窗"的结论）→ 新窗口若留下，就是
  // 一个没有任何会话的空浮窗（点停止也只会再走一次 cleanupAll）。与 closeFloating 的
  // "代次变过 + 已停"守卫同口径：**只有确实没在跑**才回收；新会话已接管（Running）时
  // 不动这个窗口 —— 它正是新会话的显示端。
  if (sessionEpoch !== epochAtEntry && pipelineStatus !== 'Running') {
    try { if (win?.id != null) await chrome.windows.remove(win.id); } catch { /* 已被关闭 */ }
    return;
  }
  floatingWinId = win?.id ?? null;
  persistFloatingWin();
}

//: 关窗理由：'session-end' = 会话结束/切换显示端（程序性，但语义上窗口该没了）；
//: 'overlay-hidden' = 用户只是把字幕藏起来（会话必须继续）。
type FloatingCloseReason = 'overlay-hidden' | 'session-end';
/**
 * 我们为了"隐藏字幕"而主动关掉的悬浮窗 id（B1）。
 * 为什么按窗口 id 记账而不是一个布尔标记：closeFloating 现在会回源 storage.session 取 id
 * （见下），异步链路上可能连着关多次；布尔标记会被后一次覆盖、被前一次消费。
 * 标记在 windows.onRemoved 里**消费掉**（delete），绝不能让下一次真正由用户点的 ✕ 命中它 ——
 * 那会把"用户关窗即停"误判成隐藏，会话永不收敛。
 */
const hiddenFloatingWinIds = new Set<number>();

function closeFloating(reason: FloatingCloseReason = 'session-end'): Promise<void> {
  return (async () => {
    // B4：floatingWinId 是内存值，SW 被回收后归零；openFloating/handleFloatingClosed 都会
    // 回源 storage.session 的镜像，唯独关窗不回源 → 冷启动后（system/mic）点停止，
    // 悬浮窗留在桌面上关不掉。统一先回源，取不到再退回内存值。
    const epochAtEntry = sessionEpoch;
    let id = floatingWinId;
    try {
      const stored = (await chrome.storage.session.get(FLOATING_WIN_KEY))[FLOATING_WIN_KEY];
      if (typeof stored === 'number') id = stored;
    } catch { /* storage 异常：退回内存值，与旧行为一致 */ }
    if (id == null) return;
    // 坑：回源多了一次 await。期间用户可能"停止→立刻开始"，新会话的 openFloating 命中的
    // 正是这个旧窗口（只做聚焦复用）—— 此刻再 remove 会把新会话唯一的显示端关掉。
    // 代次变过 + 窗口仍是当前窗口 + 正在跑 = 窗口已被新会话接管，放弃这次关窗。
    if (reason === 'session-end' && sessionEpoch !== epochAtEntry
        && pipelineStatus === 'Running' && floatingWinId === id) return;
    // B1：**先**登记"这次是我们为了隐藏字幕关的"，onRemoved 才能把它与用户关窗区分开。
    // `alreadyMarked` 处理连点两次隐藏的竞态：第一次 remove 已生效、onRemoved 还没派发时，
    // 第二次 remove 会 reject —— 此时**不能**把标记删掉，否则那边的 onRemoved 会按
    // "用户关窗即停"处理，刚好把这场本想继续的会话杀掉。
    if (reason === 'overlay-hidden') {
      const alreadyMarked = hiddenFloatingWinIds.has(id);
      hiddenFloatingWinIds.add(id);
      try {
        await chrome.windows.remove(id);
      } catch {
        // 窗口早就不在了（或移除失败）：没被登记过就顺手撤销，免得这条标记反过来
        // 吞掉一次真正的用户关窗
        if (!alreadyMarked) hiddenFloatingWinIds.delete(id);
      }
    } else {
      try {
        await chrome.windows.remove(id);
      } catch { /* 窗口已经不在了：无事可做 */ }
    }
    // floatingWinId/floatingPort 与镜像由 onRemoved 监听器统一清理。
    // 这里**不要**抢先清空内存值：那样 onRemoved 就认不出关的是哪个窗口，
    // floatingPort 会一直挂着，后续消息继续发给一个已消失的窗口。
  })();
}

function persistSession() {
  // 坑：会话快照的单一出口。所有改写 captureTabId/pipelineStatus 的地方都要同步调它，
  // 否则 SW 冷启动后 onRemoved/RECONNECT 会读到过期快照（把已停会话当活的，或反之）。
  if (pipelineStatus === 'Running' && (captureTabId != null || sessionSource !== 'tab')) {
    // 坑：startedAt 仅在 >0 时写入——SW 冷启动恢复路径（RECONNECT 自愈）内存里是 0，
    // 若无条件覆盖会把重启前已盖章的真实开始时刻冲掉，popup 计时又归零
    const snap: any = { tabId: captureTabId, status: pipelineStatus, source: sessionSource };
    if (sessionStartedAt > 0) snap.startedAt = sessionStartedAt;
    chrome.storage.session.set({ [SESSION_KEY]: snap }).catch(() => {});
  } else {
    chrome.storage.session.remove(SESSION_KEY).catch(() => {});
  }
}

// 坑：hasDocument() 与 createDocument() 之间没有互斥（TOCTOU）。START 与"测试翻译"
// 两条路径几乎同时冷启动时会双发 createDocument，第二个必抛
// "Only a single offscreen document may be created"——START 路径直接变"启动失败"。
// 用模块级 in-flight promise 串行化，catch 后复查文档确实在就视为成功（被对手创建）。
let ensureOffscreenInFlight: Promise<void> | null = null;
async function ensureOffscreen() {
  // 手机/平板的扩展平台没有 offscreen（后台音频引擎的宿主）→ 直接给可执行的解释。
  // 不拦的话 START 会在 `chrome.offscreen.hasDocument()` 上抛 TypeError，
  // 用户只看到"启动失败: Cannot read properties of undefined"（手机版 Edge 实测）。
  if (typeof (chrome as any).offscreen?.createDocument !== 'function') {
    throw new Error(await t('errMobileUnsupported'));
  }
  const exists = await chrome.offscreen.hasDocument();
  if (exists) return;
  if (ensureOffscreenInFlight) {
    await ensureOffscreenInFlight.catch(() => {});
    if (!(await chrome.offscreen.hasDocument().catch(() => false))) {
      throw new Error('offscreen 文档创建失败');
    }
    return;
  }
  ensureOffscreenInFlight = chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      // DISPLAY_MEDIA：system 模式在文档内直接 getDisplayMedia（桌面采集+系统音频）
      reasons: ['USER_MEDIA', 'DISPLAY_MEDIA'] as any,
      justification: 'Speech recognition audio processing',
    })
    .then(
      undefined,
      async (e) => {
        // 并发对手赢下了创建 → 文档在即可视为成功；文档真不在才把原始错误抛出
        if (!(await chrome.offscreen.hasDocument().catch(() => false))) throw e;
      },
    )
    .finally(() => { ensureOffscreenInFlight = null; });
  await ensureOffscreenInFlight;
}

/**
 * offscreen 文档是否**真的活着**（B3）。
 * 为什么不能只信快照：storage.session 里的 Running 快照可能比 offscreen 文档活得久
 * （SW 与文档一起被回收、系统内存压力下文档被丢弃）。不看存活就回填 Running，
 * 面板会长期显示"识别中"，而点停止时内存里没有任何可收尾的东西（captureTabId 还是空）。
 * 两处刻意的宽松：① 手机/平板的扩展平台没有 chrome.offscreen（可选链 + try/catch）；
 * ② 查询本身失败时**不否决**快照 —— 正常冷启动窗口里 offscreen 确实在跑，误判成
 * "已停止"会让用户以为会话丢了。
 */
async function isOffscreenAlive(): Promise<boolean> {
  if (offscreenPort) return true;
  try {
    const off: any = (chrome as any).offscreen;
    if (typeof off?.hasDocument !== 'function') return true; // 无此 API：保持旧行为，不否决
    return (await off.hasDocument()) === true;
  } catch { return true; }
}

chrome.runtime.onConnect.addListener((port) => {
  // —— 悬浮字幕窗端点：独立显示端，与 offscreen 端点互不相干 ——
  if (port.name === 'floating') {
    floatingPort = port;
    port.onDisconnect.addListener(() => {
      if (floatingPort === port) floatingPort = null;
    });
    // 独立审查 B5：端口就绪时补发暂存的常驻提示 —— 否则"错误发生在窗口创建/连接之前"
    // 的那次提示会被静默丢掉，而 cleanupAll 又刻意留了窗口，用户得到一个没有原因的空白浮窗。
    // B14：补发前先校验"这条提示还成立" —— 60s 内、且会话仍在跑或窗口是被刻意留下看原因的。
    // 否则冷启动/下一场空会话连上端口时，会把上一场那条旧错误原样回播（用户只能看到一个
    // 早已不成立的"助手崩了"）。无论发不发都消费掉：NOTICE 本来就只该投递一次。
    if (pendingNotice) {
      const age = Date.now() - pendingNotice.t;
      const relevant = pipelineStatus === 'Running' || keepFloatingForNotice;
      if (age <= PENDING_NOTICE_TTL_MS && relevant) sendToFloating(pendingNotice.payload);
      else console.log('[TM BG] 丢弃过期/不相关的暂存提示 age=', age, 'epoch=', pendingNotice.epoch, 'mem=', sessionEpoch);
      pendingNotice = null;
    }
    // 悬浮窗回传：mic PCM 块转发给 offscreen 直接喂管道；开流失败则终止会话
    port.onMessage.addListener((m: any) => {
      if (m?.type === 'MIC_CHUNK') {
        if (!m.audio) return;
        // 复核 P0-2：只在**当前会话确实是 mic** 时才转发。保留浮窗的例外路径能让旧 mic 采集
        // 活过会话边界，而 feedMicChunk 不判来源（只判 pipeline 存不存在）→ 会把麦克风
        // 混进下一场系统音频会话。这里按会话音源门控，双保险。
        if (sessionSource !== 'mic') return;
        // audio 是 number[]（Port 的 JSON 克隆所致，见 floating.ts 注释），原样中继即可
        try { offscreenPort?.postMessage({ type: 'MIC_CHUNK', audio: m.audio, sampleRate: m.sampleRate }); } catch { /* offscreen 未就绪，丢弃本块 */ }
        return;
      }
      if (m?.type === 'MIC_RESULT' && m.ok !== true) {
        // 盲审 P1-2/P2-2：mic 失败是**最常见**的错误，但它以前既不进日志缓冲、也没留住浮窗
        // （浮窗正是授权弹框所在窗口）—— 用户只看到权限 UI 一闪，popup 已关，什么都没有。
        logLine('error', 'app', '麦克风采集失败：' + String(m.error || '未知原因'));
        keepFloatingForNotice = true;
        notifyFloating('error', '麦克风采集失败：' + String(m.error || '未知原因'));
        // 文案走 i18n（双语）：权限被拒 / 无设备（系统禁用时 Chrome 不弹授权框直接拒，
        // NotFoundError 单列给排查指引）/ 被占用 / 其它失败分开表述；
        // micFailure 标记让面板把这类启动失败升级为模态（状态栏一行小字不够醒目）
        void (async () => {
          const msg = m.name === 'NotAllowedError'
            ? `${await t('micDenied')} ${await t('micGrantTip')}`
            : m.name === 'NotFoundError'
              ? await t('micNotFound')
              : m.name === 'NotReadableError' || m.name === 'AbortError'
                ? await t('micNotReadable')
                : m.name === 'TrackEnded'
                  ? await t('micTrackEnded')
                  : `${await t('micFailFallback')}: ${m.error || ''}`.trim();
          sendToPopup({ type: 'ERROR', message: msg, micFailure: true });
        })();
        cleanupAll();
      }
    });
    // 刚打开的悬浮窗不知道会话状态：补发当前状态 + 让 offscreen 重发当前句文本
    sendToFloating({ type: 'STATUS_CHANGED', status: pipelineStatus, startedAt: sessionStartedAt });
    postOffscreen({ type: 'RESEND_CURRENT_TEXT' });
    // mic 会话的采集端就在这个窗口里：端口一连上（含冷 SW 复活/窗口重载）就下采集令。
    // 内存态不可信时回源会话快照——SW 被回收再唤醒后 sessionSource 归零是常态。
    (async () => {
      // C-1：本段跨 await（storage.session.get），而冷启动窗口内用户完全可能已经停止
      // （cleanupAll 会把 pipelineStatus 置 Stopped 并自增 sessionEpoch）。入口记代次、
      // await 之后复检 —— 过期快照若照旧发 Running/MIC_CAPTURE_START，浮窗会显示"运行中"、
      // 麦克风灯亮，直到下一个状态事件才纠正（与 B6 的 RECONNECT 守卫同口径）。
      const epochAtEntry = sessionEpoch;
      let src = sessionSource, status = pipelineStatus;
      if (status !== 'Running') {
        try {
          const s = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as
            { source?: 'tab' | 'system' | 'mic' | 'helper'; status?: string } | undefined;
          if (s?.status === 'Running') { src = s.source || src; status = s.status; }
        } catch { /* 读不到快照就按内存态 */ }
      }
      // 期间发生过停止/新会话：快照结论已作废，一条消息都不能再发。
      // （"补停"不需要在这里兜：cleanupAll 尾部已给浮窗发过 STATUS_CHANGED(Stopped)，
      //  浮窗侧据此自行 micHost.stop()，见 floating.ts 的 P2-B2 分支。）
      if (sessionEpoch !== epochAtEntry) return;
      // P2-B2：对账要按**最终** status 分流。以前只补 START —— 而"停止令"在浮窗端口缺失的
      // 窗口里会被 sendToFloating 静默丢弃（没端口就直接 return），于是 SW 回收/浮窗重连
      // 退避期间停止会话后，麦克风一直热着（指示灯常亮、MIC_CHUNK 被丢弃），下一场会话
      // 复用同一窗口时麦克风还是热的。
      if (src === 'mic') {
        sendToFloating({ type: status === 'Running' ? 'MIC_CAPTURE_START' : 'MIC_CAPTURE_STOP' });
      }
      // P3-B3：上面那条 STATUS_CHANGED 发的是**内存态**（冷启动时是初值 'Stopped'）。
      // 回源快照后若结论不同（尤其 Running），必须补发一条纠正 —— 否则冷启动的 mic 会话里
      // 浮窗一直显示"已停止"、停止按钮置灰，用户没法停，也没有任何后续消息会纠正它。
      if (status !== pipelineStatus) {
        sendToFloating({ type: 'STATUS_CHANGED', status, startedAt: sessionStartedAt });
      }
    })();
    return;
  }
  if (port.name !== 'offscreen') return;
  offscreenPort = port;

  port.onMessage.addListener((msg) => {
    if (msg.type === 'TRANSLATE_TEST_RESULT') {
      // 面板"测试翻译"的一次性应答：按 id 回给发起方 sendResponse。
      // 坑：offscreen 经 sendSafe() 发送，实际结构是 {type, payload:{id,...}}，必须从 payload 取值
      const p = msg.payload || {};
      const cb = translateTestResolvers[p.id];
      delete translateTestResolvers[p.id];
      if (cb) cb({ ok: p.ok, text: p.text, error: p.error, debug: p.debug });
      // 测试是临时拉的 offscreen。只有当前没有识别会话、且这个文档不是正在跑会话的文档
      // 时才回收它——会话文档里装着已加载的 WASM/模型，误杀会立刻中断正在进行的识别。
      if (pipelineStatus !== 'Running' && !offscreenCfgKeyInMem) {
        selfCloseOffscreen();
      }
      return;
    }
    if (msg.type === 'FW_STOP') {
      // offscreen 采集被取消/失败：音频注定进不来，走与手动停止完全相同的统一清理，
      // 否则 bg 停在 Running、悬浮窗空挂成幽灵会话（同条 ERROR 已先行扇出，popup 归位）
      cleanupAll();
      return;
    }
    if (msg.type === 'FW_CT') {
      // 字幕显示消息双扇出：tab 模式进页面字幕层；system 模式无 tab，悬浮窗是唯一显示端
      if (captureTabId) sendToTab(captureTabId, msg.payload);
      sendToFloating(msg.payload);
    }
    if (msg.type === 'FW_POP') {
      const p = msg.payload || {};
      // 定稿译文：offscreen 每句完成时经 FW_POP 送来，按 seq 挂到对应历史原句
      // （seq 缺失时退回"末条"旧语义）；同时照常转发 popup
      if (p.type === 'TRANSLATION_FINAL') {
        attachTranscriptTranslation(p.text, p.seq, (e) => console.log('[TM BG] 转写译文持久化失败:', e));
      }
      // 电平快照：popup 关闭时 LEVEL 消息无人消费，这里留着，重开面板时还原最近波形，
      // 避免"每次打开都从空基线重新填充"。钳值防脏；只保留最近 ~7s（60 条 × 120ms）。
      if (p.type === 'LEVEL') {
        bgLevels.push(Math.max(0, Math.min(1, Number(p.v) || 0)));
        if (bgLevels.length > LEVEL_SNAPSHOT_MAX) bgLevels.shift();
      }
      // 悬浮窗只消费这三类 FW_POP 消息（其余显示类已由 FW_CT 扇出覆盖，避免重复）
      // HELPER_SILENT：助手暂停 / 连上后掉线的**静音降级**（连着，只是暂时没声音）。
      // 它不是故障：不惊动悬浮窗、不走 ERROR 的 cleanupAll（那会把模型整场拆掉），
      // 只进面板日志区提醒一句"助手没连上，当前是静音"。
      if (p.type === 'HELPER_SILENT') {
        // 坑（独立审查 ①②）：以前只发给 popup 的日志行 —— 点「开始」后 popup 必然已关闭，
        // 而浮窗又刻意不接这类消息，于是"助手暂停/掉线"这类最高频的静音降级**零反馈**。
        // 现在：进日志 + 给浮窗发一条常驻提示（浮窗是采集时唯一看得见的界面）。
        logLine('warn', 'helper', p.message);
        notifyFloating('info', p.message);
        // B9：**原样**转发 HELPER_SILENT，不要改写成 LOG —— 面板有独立分支（panel.ts 的
        // HELPER_SILENT：不带"错误："前缀、不置 Stopped），而 Web 端（web/host.ts）本来就是
        // 原样发的；改写成 LOG 会让扩展端永远走不到那个分支，两端语义分叉。
        sendToPopup({ type: 'HELPER_SILENT', message: p.message });
      } else if (p.type === 'STATUS_CHANGED' || p.type === 'ERROR' || p.type === 'LEVEL') {
        sendToFloating(p);
      }
      if (p.type === 'STATUS_CHANGED') {
        if (pipelineStatus !== p.status) logLine('info', 'session', p.status);
        pipelineStatus = p.status;
        // 坑：offscreen 不知道会话何时开始（尤其 SW 重启后 RECONNECT 自愈恢复的
        // Running），首次见到 Running 就地盖章；已有戳（正常 START 路径）不覆盖
        if (p.status === 'Running' && !sessionStartedAt) sessionStartedAt = Date.now();
        persistSession();
        // 附带 startedAt 让已打开的 popup 直接校准计时基准（重开面板不再从 00:00 起）
        sendToPopup({ ...p, startedAt: sessionStartedAt });
      } else if (p.type === 'LOG') {
        logLine('info', 'engine', p.message);
        sendToPopup(p);
      } else if (p.type !== 'SENTENCE_DONE' && p.type !== 'HELPER_SILENT') {
        // 坑：SENTENCE_DONE 不能走这里原样转发——下方盖章块会再发一份带 ts 的，
        // 不排除的话 popup 每句收两条（一条无时标一条有），列表重复。
        // HELPER_SILENT 也排除：上面已按 HELPER_SILENT 转发过一次（面板有自己的分支，
        // 不会当故障），原样再发会让面板打出第二条、还带"错误："前缀——它不是故障。
        sendToPopup(p);
      }
      if (p.type === 'ERROR') {
        // 真故障（设备被拔/助手崩了/休眠唤醒）：先让用户看见原因，**再**收敛会话。
        // keepFloatingForNotice 让 cleanupAll 不要关掉浮窗 —— 否则用户只看到"闪一下消失"。
        logLine('error', 'app', p.message);
        keepFloatingForNotice = true;
        notifyFloating('error', p.message);
        cleanupAll();
      }
      if (p.type === 'SENTENCE_DONE') {
        // 坑：offscreen 发的 SENTENCE_DONE 只带 text 不带 ts——原样转发会让 popup
        // 推 {text, ts:0}，新句在面板里永远不显示时间戳（storage 入库反而是对的）。
        // 这里统一盖一次戳：转发与入库共用同一时刻，屏上偏移与存储条目严格一致。
        // seq 原样透传：popup 的 TRANSLATION_FINAL 也按它精确挂译文，两侧索引一致。
        const ts = Date.now();
        sendToPopup({ ...p, ts });
        appendTranscript(p.text, ts, Number(p.seq) || undefined, (e) => console.log('[TM BG] 转写持久化失败:', e));
      }
      if (p.type === 'LOG') console.log('[TM BG]', p.message);
      if (msg.payload?.type === 'REQUEST_STREAM') {
        // 仅 tab 模式会出现（system 模式由 offscreen 直接 getDisplayMedia）
        handleRequestStream(msg.payload.tabId);
      }
      if (msg.payload?.type === 'RECONNECT') {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        // B6：下面的恢复体跨多个 await，而这条消息与用户 STOP 会交错 —— 先记下入口代次，
        // 每个异步恢复点都比对；代次前进（START/STOP 各 +1）即说明本消息已过期。
        const epochAtEntry = sessionEpoch;
        console.log('[TM BG] offscreen 重连, status=', msg.payload.status, 'tabId=', msg.payload.tabId);
        const reviveSource: 'tab' | 'system' | 'mic' | 'helper' | 'page' =
          msg.payload.source === 'system' || msg.payload.source === 'mic'
            || msg.payload.source === 'helper' || msg.payload.source === 'page'
            ? msg.payload.source : 'tab';
        const ignoreReconnect = (why: string) => {
          console.log('[TM BG] 忽略 RECONNECT（' + why + '）: status=', msg.payload.status,
            'terminated=', sessionTerminated, 'mem=', pipelineStatus);
        };
        // B6 入口判据，命中任一即整条忽略（只记一行日志）：
        // ① 非 Running：没有可复活的会话，更不能拿它覆盖用户刚做的停止；
        // ② sessionTerminated：本 SW 生命周期内已跑过 cleanupAll = 会话已明确终结，
        //    这是残余 RECONNECT。**不能**直接用 `pipelineStatus !== 'Running'` 一刀切：
        //    SW 冷启动时内存就是 'Stopped' 初值，那样会把正常自愈杀掉（这正是 sessionTerminated
        //    要区分的"冷启动 vs 已停止"）；
        // ③ 端口已不是当前端口：发消息的文档已被新文档替换，它上报的状态必然过期。
        if (msg.payload.status !== 'Running') { ignoreReconnect('非 Running'); return; }
        if (sessionTerminated) { ignoreReconnect('会话已终结'); return; }
        if (port !== offscreenPort) { ignoreReconnect('旧文档端口'); return; }
        // 内存已认为在跑：只有"上报的就是当前这一场"才继续（幂等刷新 —— 例如 GET_STATUS 刚
        // 从快照复活过，显示端仍需按 ensureOverlay 重注入）；上报的会话与我们记的不一致时，
        // 就是旧文档在"停止→重新开始"后抢发的那条，会把新会话写成旧音源/旧标签页。
        if (pipelineStatus === 'Running') {
          const sameTab = (reviveSource === 'tab' || reviveSource === 'page')
            ? (msg.payload.tabId ?? null) === captureTabId
            : true;
          if (reviveSource !== sessionSource || !sameTab) { ignoreReconnect('与当前会话不一致'); return; }
        }
        pipelineStatus = msg.payload.status;
        sessionSource = reviveSource;
        if (msg.payload.status === 'Running' && reviveSource !== 'tab' && reviveSource !== 'page') {
          // system/mic 模式自愈：无标签页可校验，直接恢复会话状态（悬浮窗/popup 靠扇出消息刷新）
          captureTabId = null;
          const backfill = !sessionStartedAt
            ? chrome.storage.session.get(SESSION_KEY).then((stored) => {
                const sess = stored[SESSION_KEY] as { startedAt?: number; status?: string } | undefined;
                if (sess?.startedAt) sessionStartedAt = sess.startedAt;
                // 冷启动自愈的旁证：persistSession 只在 Running 时写快照，读到就说明 SW 死前
                // 真有一场会话在跑；读不到仍照旧自愈（快照写失败不该剥夺自愈能力），只留日志。
                if (sess?.status !== 'Running') {
                  console.log('[TM BG] RECONNECT 自愈但没有 Running 快照，按上报状态恢复');
                }
              }).catch(() => {})
            : Promise.resolve();
          backfill.then(async () => {
            // B6：await 期间用户可能已停止/开了新会话 —— 过期就绝不能把 Running 写回去
            // （旧实现无条件 sendToPopup + persistSession，面板会跳回"识别中"且快照复活幽灵会话）。
            if (sessionEpoch !== epochAtEntry || sessionTerminated) return;
            // B4 附带：冷启动自愈后 floatingWinId 仍是内存初值 null，而窗口其实还开着，
            // 于是"点停止不退窗"。这里只把**已存在的**窗口 id 读回内存，绝不新建窗口 ——
            // 用户可能是刻意隐藏了字幕（那种情况 storage 里本来就没有 id，见 persistFloatingWin）。
            if (floatingWinId == null) {
              try {
                const storedWin = (await chrome.storage.session.get(FLOATING_WIN_KEY))[FLOATING_WIN_KEY];
                if (typeof storedWin === 'number') floatingWinId = storedWin;
              } catch { /* 读不到就维持 null：closeFloating 自己也会回源 storage */ }
            }
            sendToPopup({ type: 'STATUS_CHANGED', status: 'Running', startedAt: sessionStartedAt });
            // P3-B3：自愈后显示端也要纠正 —— 冷启动时浮窗收到的可能是初值 'Stopped'
            // （见 onConnect 的第一条 STATUS_CHANGED），不补这一条，system/mic 的浮窗会
            // 停在"已停止"外观（停止按钮置灰），而会话其实在跑。
            sendToFloating({ type: 'STATUS_CHANGED', status: 'Running', startedAt: sessionStartedAt });
            persistSession();
          });
        } else if (msg.payload.tabId && msg.payload.status === 'Running') {
          // 坑：RECONNECT 自愈绝不能无条件复活会话——offscreen 文档独立于 SW 存活，
          // 它上报的标签页可能在 SW 死亡期间已被用户关闭；不校验存活的话，
          // "关标签页自动停止"会被这条自愈路径原样绕过（复活后继续解码静音）。
          const reviveTabId = msg.payload.tabId;
          chrome.tabs.get(reviveTabId).then(async () => {
            // B6：chrome.tabs.get 是异步的，期间可能已 STOP 或开了新会话 —— 过期上报不能复活
            if (sessionEpoch !== epochAtEntry || sessionTerminated) return;
            // 坑：冷启动后内存 sessionStartedAt=0，必须先从快照回填真实开始时刻，
            // 否则下面 persistSession 整对象覆写会把重启前盖的章抹掉、popup 计时归零
            // （对齐 onRemoved 路径 :281 的回填做法）
            if (!sessionStartedAt) {
              try {
                const stored = await chrome.storage.session.get(SESSION_KEY);
                const sess = stored[SESSION_KEY] as { startedAt?: number } | undefined;
                if (sess?.startedAt) sessionStartedAt = sess.startedAt;
              } catch { /* 快照读不到就维持无戳，popup 退回本地基线 */ }
            }
            captureTabId = reviveTabId;
            const id = captureTabId!;
            // 页面音源：采集端在内容脚本里，SW 死亡会让 page-audio 端口断开、内容脚本
            // 停工并解绑媒体监听。此刻只把 bg 状态复活成 Running 会留下"面板识别中、
            // 页面永远没声音"的幽灵会话，必须尽快重新注入并补发启动令（失败只记日志）。
            if (reviveSource === 'page') void restartPageAudio(id);
            // 冷启动自愈：SW 死亡期间页面可能已导航，content.js 随旧文档销毁；此时只发
            // 消息会静默失败，字幕层永久缺失。ensureOverlay 会探测→按需重注入→显示，
            // 并补齐权威锁态/字号/回看选项（与 START / onUpdated 同一条路径）。
            await ensureOverlay(id, '后台自愈').catch(() => {});
            // 等它期间用户可能已停止/开了新会话：不要拿过期 id 继续补状态。
            // B6：再加上入口代次比对 —— 残余 RECONNECT 的 async 恢复点同样要作废。
            if (sessionEpoch !== epochAtEntry || pipelineStatus !== 'Running' || captureTabId !== id) return;
            // 状态文案走 STATUS_TEXT 独立通道（见 offscreen.ts sendStatus 注释）：
            // 借 TEXT_CHANGED 会把"正在等待音频"当成一句字幕写进字幕行。
            sendToTab(id, { type: 'STATUS_TEXT', key: 'waiting' });
            // B5：显示端（页内叠层）刚从"随旧文档销毁"里被重新注入回来，让它立刻补出当前句，
            // 与浮窗 onConnect 分支保持一致；否则自愈后要等下一句定稿才重新出字。
            postOffscreen({ type: 'RESEND_CURRENT_TEXT' });
            // B11②：tab 音源的自愈兜底 —— 引擎只请求一次 streamId（无超时无重试），
            // SW 冷启动那一下的 REQUEST_STREAM 可能落在 offscreenPort 为空的窗口里被丢掉；
            // 那种情况下引擎的 reconnectStreamId 是空的（RECONNECT 也就上报不到 streamId），
            // 会话会"识别中但零音频"。这里替它重新签发一次（等价于它再请求一遍）。
            // 只在**没有流**时补：已有 streamId 的正常自愈不该重建音频流（重建会掉一小段音频）。
            if (reviveSource === 'tab' && !msg.payload.streamId) {
              logLine('info', 'app', '[音频流] 自愈时发现引擎没有 capture 流，重新签发一次');
              void handleRequestStream(id);
            }
            // 坑：startedAt 必须带上（可能为 0）——popup 据此校准计时基准；
            // 且这行要放在回填之后，否则转发的还是 0
            sendToPopup({ type: 'STATUS_CHANGED', status: 'Running', startedAt: sessionStartedAt });
            // P3-B3：同 non-tab 分支 —— 显示端（浮窗）也要收到 Running 纠正。
            sendToFloating({ type: 'STATUS_CHANGED', status: 'Running', startedAt: sessionStartedAt });
            persistSession();
          }).catch(() => {
            // B6：已过期的上报不能拆掉当前会话（用户可能刚停止又开了新的）
            if (sessionEpoch !== epochAtEntry) return;
            // 标签页已不存在：offscreen 还在空转解码静音，走统一清理把文档整个关掉。
            // 此时本 SW 的 offscreenPort 多半为 null（冷启动），STOP_OFFSCREEN 发不出去，
            // cleanupAll 里无条件执行的 closeDocument 是最后兜底，足以销毁文档终止一切循环。
            console.log('[TM BG] 重连上报的标签页已关闭，清理残留会话');
            cleanupAll();
          });
        }
      }
    }
  });

  port.onDisconnect.addListener(() => {
    console.log('[TM BG] offscreen 端口断开, pipelineStatus=', pipelineStatus);
    // B8：端口断了 = 文档（以及它里面的翻译引擎）已经没了，所有待决的"测试翻译"应答
    // 都不可能再回来。不在这里结算，面板就会永久停在"翻译测试中"（按钮卡在取消态），
    // 只有超时兜底才能脱身。统一按 engine-closed 收尾，并清空表。
    // 放在最前面：后面的 `offscreenPort !== port` / `Running` 早退与结算无关。
    for (const key of Object.keys(translateTestResolvers)) {
      const id = Number(key);
      const cb = translateTestResolvers[id];
      delete translateTestResolvers[id];
      try { cb({ ok: false, error: 'engine-closed' }); } catch { /* 通道已失效：忽略 */ }
    }
    if (offscreenPort !== port) return;
    offscreenPort = null;
    if (pipelineStatus !== 'Running') return;
    if (selfClosingPorts.has(port)) {
      // 盲审 S3：这次断开是**我们自己**关文档造成的（START 换配置重建 / cleanupAll / 测试回收），
      // 不能武装"重连超时"定时器 —— 否则 3 秒后会把刚起来的新会话整场拆掉。真断开（崩溃/被回收）
      // 不会带这个标记，照旧武装。
      selfClosingPorts.delete(port);
      console.log('[TM BG] 断开来自我们自己的文档关闭，不武装重连定时器');
      return;
    }
    console.log('[TM BG] offscreen 断开，等待重连...');
    // 坑：只判 pipelineStatus==='Running' 不够——"Running 状态下重启会话"（START 里
    // 因配置变化而 closeDocument 重建）会在旧端口断开处武装本定时器，3 秒后把刚起来的
    // 新会话按"后台页面意外关闭"清掉：表现为字幕突然消失 + 弹一条莫名其妙的错误。
    // 用会话代次快照兜住：期间只要发生过 START/STOP（sessionEpoch 前进），本定时器即已过期。
    const epochAtDisconnect = sessionEpoch;
    reconnectTimer = setTimeout(() => {
      if (pipelineStatus !== 'Running') return;
      if (epochAtDisconnect !== sessionEpoch) {
        console.log('[TM BG] 重连超时定时器已过期（期间发生过 Start/Stop），忽略');
        return;
      }
      console.log('[TM BG] 重连超时，清理');
      // 坑（盲审 S2，major）：这条路径以前**手写收尾**，漏了 cleanupAll 的那些步骤 ——
      // 悬浮字幕窗收不到任何终态/提示也没被关（停在"运行中"外观：最后一句字幕 + 可点的停止
      // 按钮，用户以为还在识别），mic 会话更糟：没人发 MIC_CAPTURE_STOP，浮窗继续采集、
      // 系统录音指示灯常亮（MIC_CHUNK 因 offscreenPort 为空被丢弃）。
      // 直接复用 cleanupAll：它已经把这些都做对了（含保留浮窗时的 MIC_CAPTURE_STOP 与终态补发）。
      logLine('error', 'app', '后台页面意外关闭，识别已停止');
      cleanupAll();
      return;
    }, 3000);
  });

  // B15：这里以前是裸调用 —— 存储读失败或端口刚好断开都会变成未捕获拒绝（控制台报红、
  // 而且 PENDING_KEY 的内容没人知道投没投出去）。补上 catch，内部另有针对性处理。
  void checkPendingInit(port).catch(() => {});
});

async function checkPendingInit(port: chrome.runtime.Port) {
  const stored = await chrome.storage.session.get(PENDING_KEY).catch(() => ({} as any));
  if (!stored[PENDING_KEY]) return;
  try {
    port.postMessage(stored[PENDING_KEY]);
  } catch {
    // B15：端口刚断开 → INIT 没投出去。**保留** PENDING_KEY，等下一次端口连接再投；
    // 清掉的话这次启动就永远等不到 INIT（会话停在 Running、无字幕、无报错）。
    return;
  }
  chrome.storage.session.remove(PENDING_KEY).catch(() => {});
}

// offscreen 模型就绪后回调：此刻才签发 capture streamId 并立即投递，把
// "签发→消费"的时间窗压缩到毫秒级，根治 streamId 过期导致的 "Error starting tab capture"。
// 仅 tab 模式有这个往返（system 模式由 offscreen 内 getDisplayMedia 直接开流，无 streamId）。
async function handleRequestStream(tabId: number | null) {
  // 取 streamId 是异步的：期间用户可能停止或开了新会话。旧请求的回包/失败
  // 不能投给新会话，更不能 cleanupAll 把新会话拆掉。
  const sessionAt = sessionEpoch;
  try {
    // 手机/平板的扩展平台没有 tabCapture（桌面扩展 API）→ 给出可执行的解释，
    // 而不是抛 "Cannot read properties of undefined (reading 'getMediaStreamId')"。
    if (typeof (chrome as any).tabCapture?.getMediaStreamId !== 'function') {
      throw new Error(await t('errMobileUnsupported'));
    }
    // 坑：本 SW 可能刚被这条消息唤醒、内存态全空，所以优先用 offscreen 随消息带来的
    // tabId（它记的是 INIT 时的目标页），绝不能依赖 captureTabId/pipelineStatus 做守卫。
    const target = tabId ?? captureTabId;
    if (!target) throw new Error('没有可捕获的目标标签页');
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: target });
    // B11：守卫**只认会话代次**。以前这里还要求 pipelineStatus==='Running'，而本 SW 可能
    // 正是被这条请求唤醒的（内存里是 'Stopped' 初值）—— 上面取 target 前的注释本来就说
    // "绝不能依赖 captureTabId/pipelineStatus 做守卫"。引擎侧只请求一次、没有超时也没有重试，
    // 这里丢一次 streamId 就是"识别中但零音频"且永不恢复，所以代次一致就必须投递。
    if (sessionEpoch !== sessionAt) return;
    if (pipelineStatus !== 'Running') {
      console.log('[TM BG] STREAM_READY 投递时内存状态为', pipelineStatus, '（SW 冷启动窗口，按代次放行）');
    }
    if (!postOffscreen({ type: 'STREAM_READY', streamId, source: 'tab' })) {
      // 端口确实不在：引擎不会再请求第二次，留一条日志让"无声会话"可排查
      logLine('warn', 'app', '音频流已签发但 offscreen 端口不可达，本次未投递（会话会无声）');
    }
  } catch (e: any) {
    console.log('[TM BG] 获取音频流失败:', e?.message || e);
    // 盲审 S1（major）：这三条宿主级 ERROR 以前只 sendToPopup —— 而点开始后 popup 必然已关闭，
    // 于是"所有日志"里恰好没有原因。补齐进日志缓冲。
    logLine('error', 'app', `获取音频流失败: ${e?.message || e}`);
    // 失败属于已经作废的旧会话时，只留日志：不能把用户刚开的新会话 cleanupAll 掉。
    if (sessionEpoch !== sessionAt) return;
    sendToPopup({ type: 'ERROR', message: `获取音频流失败: ${e?.message || e}` });
    cleanupAll();
  }
}

async function isContentScriptInjected(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    return true;
  } catch { return false; }
}

/**
 * 确保字幕层（content.js）存在并处于"显示"状态，同时补齐权威锁态/字号/回看选项。
 *
 * 为什么需要它（用户实测：切换/刷新后"音频还在、字幕层整块消失"）：原来的注入逻辑是
 * `isContentScriptInjected()` 探测一次 + `.catch(() => {})` 静默吞错，而 `sendToTab` 也是
 * fire-and-forget。只要探测/注入在导航竞态里失败一次（页面刚 complete、或注入被拒），
 * 之后所有的 OVERLAY_TOGGLE 全部静默失效 —— 表现为识别在跑、声音也有、但没有任何字幕，
 * 而且**日志里一个字都没有**，完全无法排查。
 *
 * 这里做三件事：① 探测失败就注入，**最多重试 2 次**（间隔 400ms，等页面稳定）；
 * ② 每一步成败都写进日志缓冲，排查时有据可查；③ 注入成功后用 await 发送显示令并**再补一份**，
 * 覆盖"层刚建好还没挂监听"的窗口。
 */
async function ensureOverlay(tabId: number, reason: string, forceVisible?: boolean): Promise<boolean> {
  let injected = await isContentScriptInjected(tabId);
  for (let attempt = 0; !injected && attempt < 2; attempt++) {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
      injected = await isContentScriptInjected(tabId);
      logLine('info', 'app', `[字幕层] ${reason}：注入 content.js（第 ${attempt + 1} 次）${injected ? '并探测通过' : '，探测仍未通过'}`);
    } catch (e: any) {
      logLine('warn', 'app', `[字幕层] ${reason}：注入 content.js 失败（第 ${attempt + 1} 次）：${e?.message || e}`);
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (!injected) {
    logLine('error', 'app', `[字幕层] ${reason}：content.js 无法注入（页面可能禁止脚本注入），字幕不会显示`);
    return false;
  }
  // B15：这两处 storage.local.get 以前没有 catch —— 一旦 reject，整个 ensureOverlay 抛错，
  // 调用方（页面导航的 300ms 任务 / START）后续的"重新注入页面采音"和"补发当前句"就全被跳过，
  // 表现为"字幕层回来了但再也不出字"。读不到偏好时按默认值继续，别让显示链路因存储抖动中断。
  const prefsR: any = await chrome.storage.local.get('tmspeech_prefs').catch(() => ({}));
  const prefs = (prefsR?.['tmspeech_prefs'] as any) || {};
  const lockR: any = await chrome.storage.local.get(LOCK_KEY).catch(() => ({}));
  const lock = lockR?.[LOCK_KEY] === true;
  // 显示与否：显式传来（START 时用 popup 的勾选态）优先，否则读偏好——
  // 保持既有语义：用户"隐藏字幕"的选择不会被导航/重启会话静默撤销。
  const wantVisible = forceVisible ?? (prefs.overlayVisible !== false);
  if (!wantVisible) return true;   // 只要层在（供之后手动打开），不主动显示
  const show = () => chrome.tabs.sendMessage(tabId, { type: 'OVERLAY_TOGGLE', visible: true }).catch(() => false);
  const ok = await show();
  if (ok === false) {
    // 层可能刚被移除/还没挂监听：等一拍再补一次（这就是用户那条"字幕消失"的直接兜底）
    await new Promise((r) => setTimeout(r, 250));
    const retry = await show();
    logLine(retry === false ? 'warn' : 'info', 'app',
      `[字幕层] ${reason}：显示令${retry === false ? '重试仍失败' : '经重试已生效'}`);
  }
  await chrome.tabs.sendMessage(tabId, { type: 'LOCK_TOGGLE', locked: lock }).catch(() => {});
  if (prefs.fontSize) {
    await chrome.tabs.sendMessage(tabId, { type: 'SET_FONT_SIZE', fontSize: prefs.fontSize }).catch(() => {});
  }
  await chrome.tabs.sendMessage(tabId, {
    type: 'SET_PREV_OPTS',
    showPrev: prefs.showPrev !== false,
    prevOpacity: prefs.prevOpacity ?? 35,
  }).catch(() => {});
  return true;
}

function hideOverlay(tabId: number | null) {
  if (tabId) sendToTab(tabId, { type: 'OVERLAY_TOGGLE', visible: false });
}

/**
 * 页面音源：注入 page-audio.js 并发启动令。返回是否成功启动采集。
 *
 * 两个刻意的设计（都是踩过坑之后定下来的）：
 *
 * ① **注入优先所有帧、失败回退主帧**：页面音源要覆盖"同源 iframe 里的播放器"（部分门户/CMSS
 *    把 player 放同源 iframe）。脚本内部有 `frameIsRelevant()` 自滤：顶层帧与同源子帧才采集，
 *    跨域 iframe 注入后自己会退出，不会把广告音频混进来。若 `allFrames` 整体失败（受限页面等），
 *    退化为只注主帧，至少主帧还能出声。
 *
 * ② **"注入"与"发启动令"必须分开 try，且发令失败绝不 cleanupAll**：
 *    历史上那次"刷新后彻底没声音"的真正原因就是——注入成功后立刻 sendMessage，而内容脚本的
 *    监听器还没挂上 → reject → catch 里调了 cleanupAll() → **整场会话被拆**。
 *    现在发令失败只重试一次、再失败只记日志：会话本身是好的，用户重新点开始即可恢复。
 */
async function startPageAudioCapture(tabId: number): Promise<boolean> {
  // 入口处快照代次：注入/重试跨 await，期间用户可能已停止（sessionEpoch 前进）。
  // 若重试时现读全局，会把 START 盖上**新**代次，反而复活已停的会话；旧代次 START
  // 会被内容脚本按"过期启动"忽略。
  const epoch = sessionEpoch;
  try {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['page-audio.js'] });
    } catch {
      // 所有帧整体注入失败（跨域帧受限/页面特殊）：退化为只注主帧
      await chrome.scripting.executeScript({ target: { tabId }, files: ['page-audio.js'] });
    }
  } catch (e: any) {
    logLine('error', 'app', `[页面采音] 注入 page-audio.js 失败：${e?.message || e}`);
    return false;
  }
  // 带上会话代次：内容脚本据此忽略迟到的旧 STOP（快速停止→开始竞态）。
  const send = async (): Promise<boolean> => {
    const r: any = await chrome.tabs.sendMessage(tabId, { type: 'PAGE_AUDIO_START', epoch });
    // 内容脚本明确回 ignored = 它认为这是过期启动，本页不会采集；不能当成功。
    if (r && r.ignored === true) {
      logLine('warn', 'app', '[页面采音] 启动令被判为过期代次（本页不会采集，请重试）');
      return false;
    }
    return true;
  };
  try {
    if (!(await send())) return false;
    return true;
  } catch { /* 内容脚本刚注入、监听器未就绪：等一拍重试 */ }
  await new Promise((r) => setTimeout(r, 150));
  try {
    if (!(await send())) return false;
    return true;
  } catch (e: any) {
    logLine('warn', 'app', `[页面采音] 启动令发送失败（内容脚本未就绪）：${e?.message || e}`);
    return false;
  }
}

/**
 * 页面音源：刷新/导航后**重新注入并恢复采集**。
 * 失败只记日志、**绝不** cleanupAll —— 会话本身没问题，只是这一页暂时采不到。
 */
async function restartPageAudio(tabId: number): Promise<void> {
  if (pipelineStatus !== 'Running' || sessionSource !== 'page' || captureTabId !== tabId) return;
  const ok = await startPageAudioCapture(tabId);
  if (!ok) return;   // 失败原因已在 startPageAudioCapture 里记了日志
  logLine('info', 'app', '[页面采音] 页面已刷新/导航 → 已重新注入并恢复采集');
}

function cleanupAll() {
  // 坑：任何清理都必须作废在途的 START 异步体——否则 STOP 后残余启动代码会重建
  // offscreen 文档并恢复采集（幽灵会话）。自增代次后，START 各恢复点的比对全部失配。
  sessionEpoch++;
  // 会话已明确终结：残余的 RECONNECT（offscreen 端口断开 1s 后补发）据此作废（B6）
  sessionTerminated = true;
  sessionStartedAt = 0; // 会话终结即清开始戳（epoch 失配/STOP/错误清理统一走这里）
  bgLevels = []; // 波形快照随之清空：停止后的面板不再显示已结束会话的电平残留
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  // 上一场的"兜底隐藏叠层"定时器同样作废（下面若仍要保留提示会重新武装）。
  // B13：撤定时器前必须先替**欠着收尾的那一页**收掉叠层 —— 场景是「tab A 出错留下冻结
  // 字幕框（定时器欠着 A）→ 用户在 tab B 起新会话又出错」：直接清空 noticeHideTabId 会让
  // A 那块叠层既没有定时器也没人再管，只能刷新页面才消失。与 START 里的 staleTab 收尾同构。
  //
  // P2-B1：**本次收敛要保留提示时，欠账收尾必须整个让路**（连定时器都不许撤）。
  // 时序（nomodel 包/模型缺失时必现）：asr-engine.init 先 toPanel(ERROR)、再 requestStop()
  // → ERROR 分支置 keepFloatingForNotice=true 并跑第一次 cleanupAll（tabId=本页，末尾武装
  // 12s 兜底、随后 captureTabId=null）→ FW_STOP 触发第二次 cleanupAll，此时
  // noticeHideTabId(=本页) !== captureTabId(=null) 恒成立 —— 旧代码会在这里把**刚保留的
  // 提示层立刻藏掉**，而末尾因 tabId=null 又不再重新武装，于是提示"一闪即灭"。
  // 用 keepFloatingForNotice 而不是 `noticeHideTabId === captureTabId` 判断：第二次收敛时
  // captureTabId 已是 null，按页比较根本认不出"这是同一页"。欠账页与保留页不同时也不收 ——
  // 它自己的 12s 兜底（定时器保留）仍会在到点时按 sameTabSession 判据把那一页收掉。
  const keepNoticeDebt = keepFloatingForNotice;
  if (noticeHideTimer && !keepNoticeDebt) { clearTimeout(noticeHideTimer); noticeHideTimer = null; }
  if (noticeHideTabId != null && !keepNoticeDebt) {
    if (noticeHideTabId !== captureTabId) hideOverlay(noticeHideTabId);
    noticeHideTabId = null;
  }
  // mic 的采集端在悬浮窗里：下面"保留浮窗看错误"的分支必须先知道本场是不是 mic ——
  // sessionSource 紧接着就会被重置成 'tab'（复核 P0-2 时正是这里踩了：判断写在重置之后，
  // 于是麦克风永不停止采集，tsc 还会报"两个类型没有交集"）。
  const wasMic = sessionSource === 'mic';
  const wasPage = sessionSource === 'page';
  // 错误提示要留在唯一显示端上：tab/page 的显示端是页内叠层，不能在这里立刻销毁。
  const keepDisplayForNotice = keepFloatingForNotice;
  sessionSource = 'tab';
  const tabId = captureTabId;
  pipelineStatus = 'Stopped';
  if (!keepDisplayForNotice) hideOverlay(tabId);
  // 页面采音：让内容脚本立刻停工并断开端口。不能只依赖"端口自然断开"——会话虽然停了，
  // 内容脚本还在跑音频图（用户会以为还在采）；这里显式收尾。
  if (wasPage) {
    if (tabId != null) {
      try {
        // epoch 用清理后（已自增）的值：晚于本场 START，能停掉它；
        // 若又开了新会话，其 START 会带更大的 epoch，这条旧 STOP 会被内容脚本忽略。
        chrome.tabs.sendMessage(tabId, { type: 'PAGE_AUDIO_STOP', epoch: sessionEpoch }).catch(() => {});
      } catch { /* ignore */ }
    }
    for (const p of pageAudioPorts) { try { p.disconnect(); } catch { /* ignore */ } }
    pageAudioPorts.clear();
  }
  chrome.storage.session.remove(PENDING_KEY).catch(() => {});   // B15：补 catch，避免未捕获拒绝
  // 停止即回收（2026-09-22 用户决策，恢复旧行为）：会话结束**无条件**销毁 offscreen 文档。
  // 模型（__recognizer + WASM 堆，full 版 400MB+）活在文档里，只有销毁文档才能把内存
  // 真正还回去。曾试过"常驻复用"换下次秒开，因停止后内存一直被占，已按用户要求回退。
  // 代价：下次"开始"要重新从 IndexedDB 读模型 + WASM 解析（数秒 CPU/内存峰值，即
  // "启动时主页面卡"的来源）。STOP_OFFSCREEN 仍先发（端口活着的话）：让 offscreen 先
  // 停音频、清 60ms flush 定时器、pipeline.stop()；随后 closeDocument 无条件兜底——
  // 冷启动 SW 场景端口不可达，销毁文档是停止必然生效的唯一硬保证。
  if (offscreenPort) {
    postOffscreen({ type: 'STOP_OFFSCREEN' });
  }
  selfCloseOffscreen();
  chrome.storage.session.remove(OFFSCREEN_CFG_KEY).catch(() => {});
  offscreenCfgKeyInMem = null;
  // offscreenPort 不在这里手动置空：closeDocument 触发的 port.onDisconnect 会负责清它，
  // 手动提前置空反而可能与"STOP 消息还在路上"的窗口竞争。
  captureTabId = null;
  // 重试一次，防止 content script 未就绪。
  // 坑：快速「停止 → 开始」（<300ms）时，这条延时隐藏会在新会话 ensureOverlay 发出
  // 显示令之后才执行，把**同一标签页的新字幕层**重新藏起来（识别在跑却始终没有字幕）。
  // 所以触发时必须确认该标签页当前没有在跑新会话。
  if (tabId && !keepDisplayForNotice) {
    setTimeout(() => {
      // 仅当这个标签页现在**没有**在跑新会话时才补发隐藏：
      // · 新会话仍在同一标签页 → 跳过（否则会把新字幕层藏掉）；
      // · 没有会话 / 新会话换到了别的标签页 → 照常隐藏旧页残留层。
      const sameTabSession = pipelineStatus === 'Running' && captureTabId === tabId;
      if (!sameTabSession) hideOverlay(tabId);
    }, 300);
  }
  // B2 兜底：保留提示时页内叠层被刻意留下（让用户读到"为什么停了"）。正常收尾是用户点掉
  // 那条提示 → content.js 经 OVERLAY_NOTICE_DISMISSED 让 bg 隐藏；但旧页面可能没装新脚本，
  // 用户也可能一直不点 —— 到点无论如何收掉，否则冻结字幕框永久留在页面上。
  // 与上面 300ms 补藏同一判据：该标签页正在跑新会话时绝不能藏（那是新字幕层）。
  if (tabId != null && keepDisplayForNotice) {
    // P3：覆盖前**先撤旧句柄**。keepNoticeDebt 让路时旧定时器仍然挂着（它的闭包 tabId 是
    // 旧页），而旧回调一进函数就无条件 `noticeHideTimer = null` —— 不撤掉的话，它到点会把
    // **新**句柄置 null（新定时器从此不可取消），noticeHideTabId 也会被一起清掉。
    // 两页欠账同时挂单句柄是既有设计（P2-B1 的让路逻辑已接受），这里只修"句柄丢失"不变式。
    if (noticeHideTimer) clearTimeout(noticeHideTimer);
    noticeHideTabId = tabId;
    noticeHideTimer = setTimeout(() => {
      noticeHideTimer = null;
      noticeHideTabId = null;
      const sameTabSession = pipelineStatus === 'Running' && captureTabId === tabId;
      if (!sameTabSession) hideOverlay(tabId);
    }, 12000);
  }
  // 坑：closeDocument 销毁 offscreen 文档的同时会截断它经 port 回传状态的通道，
  // 终态必须由 bg 在这里显式补发，否则已经打开的 popup 会永远停在 Running 界面。
  // （手动停止时 popup 本地已自行置为 Stopped，重复收到同一终态是幂等的。）
  persistSession();
  // 生命周期绑定（悬浮窗随会话）：会话停止即关闭悬浮窗——system 模式下它是唯一显示端，
  // 会话结束没有继续存在的意义。closeFloating 会触发 windows.onRemoved，彼时
  // pipelineStatus 已是 Stopped，onRemoved 里的"关窗即停止"守卫自然跳过，不会二次清理。
  // 例外：刚发了错误提示时留着它，让用户读得到原因（否则"闪一下就消失"）。用户点提示即关窗
  // （见 overlay 的 onNoticeDismiss）。
  if (keepFloatingForNotice) {
    // 坑（盲审 S2，major）：这里**不能**把标志清掉 —— 错误收敛往往不止一次 cleanupAll
    // （引擎先 `toPanel(ERROR)` 再 `requestStop()` 走 FW_STOP），第一次保留浮窗后标志被清，
    // 紧随其后的第二次就走到 else 分支 `closeFloating()`，用户只看到"闪一下消失"，
    // 原因又不可见。现在标志保留到**下一次 START**（见 START_RECOGNITION），
    // 用户点掉提示本身就会关窗（overlay 的 onNoticeDismiss）。
    // 复核 P0-2（真 bug）：留着浮窗时**必须显式停 mic** —— 浮窗就是麦克风的采集端，
    // 会话已经 Stopped 却没人发 MIC_CAPTURE_STOP，麦克风会一直热着（指示灯常亮），
    // 而且下一场 system/helper 会话复用同一窗口时，旧 mic 的 MIC_CHUNK 会被喂进新管道
    // （系统音频里混进麦克风声音）。tab 会话没有浮窗，但 pendingNotice 也要清掉，
    // 否则以后"不走 START 就开浮窗"的路径会把上一条旧错误回播出去（复核 P2-9）。
    // 盲审 M1（major）：**这里不能清 pendingNotice** —— 错误发生在浮窗端口还没连上时，
    // `notifyFloating` 刚把它排进队，同一次收敛的 cleanupAll 就把它清掉 → 窗口留着却
    // **没有任何原因**（只剩"已停止"）。只有真的投递过（onConnect 补发）或下一次 START
    // （clearFloatingNotice）才该清。
    if (wasMic) sendToFloating({ type: 'MIC_CAPTURE_STOP' });
  } else {
    // 会话结束：关窗是语义上的"该没了"，不是"隐藏字幕"（B1 的 reason 区分）
    void closeFloating('session-end');
  }
  // 独立审查 B2-B：保留浮窗时也必须把终态推给它 —— 否则被留下的窗口仍显示"运行中"的
  // 停止按钮与旧加载文案（它会跨会话复用），用户点一下才触发第二次 cleanupAll 关掉。
  sendToFloating({ type: 'STATUS_CHANGED', status: 'Stopped' });
  sendToPopup({ type: 'STATUS_CHANGED', status: 'Stopped' });
}

// 坑：MV3 的事件监听器必须在模块顶层同步注册，放进异步回调里注册会错过事件。
// 这个监听器是"关标签页自动停止"的唯一触发入口：此前项目没有任何代码感知标签页关闭，
// 而 offscreen 内的 AudioWorklet + 60ms 自递归 flush 定时器是外部信号打不断的永动循环，
// 唯一的打断方式就是这里触发的 cleanupAll()。
chrome.tabs.onRemoved.addListener((closedTabId) => {
  handleCapturedTabClosed(closedTabId);
});

async function handleCapturedTabClosed(closedTabId: number) {
  let tabId = captureTabId;
  let status = pipelineStatus;
  // 坑：若本事件唤醒的是一个冷启动的 SW，内存全局变量全是初始值（null/'Stopped'），
  // 不可信；回退读 storage.session 里持久化的会话快照再判断。
  if (tabId == null || status !== 'Running') {
    try {
      const stored = await chrome.storage.session.get(SESSION_KEY);
      const sess = stored[SESSION_KEY] as { tabId: number; status: string; startedAt?: number } | undefined;
      if (sess) {
        tabId = sess.tabId; status = sess.status;
        // 坑：冷启动内存 sessionStartedAt=0，从快照回填，保证后续 GET_STATUS/快照
        // 续写的计时基准不丢（0 视为无戳，不覆盖语义）
        if (sess.startedAt && !sessionStartedAt) sessionStartedAt = sess.startedAt;
      }
    } catch { /* storage 异常时退化为纯内存判断 */ }
  }
  // 关闭的是非捕获标签页 → no-op。整窗关闭/浏览器退出时每个标签页都会触发本事件，
  // 第一轮清理后状态已是 Stopped，后续触发全部命中这里的早退，天然幂等。
  if (status !== 'Running' || closedTabId !== tabId) return;
  // 把恢复出的会话先同步回内存，再走与手动停止完全相同的统一清理路径。
  captureTabId = tabId!;
  pipelineStatus = status;
  console.log('[TM BG] 被捕获标签页已关闭 (tabId=', closedTabId, ')，自动停止');
  cleanupAll();
}

let translateTestSeq = 0;
const translateTestResolvers: Record<number, (r: any) => void> = {};

// 识别会话启动体：popup 的 START_RECOGNITION 消息进入。respond 统一收口
// sendResponse（异步完成时经闭包回调确认通道）。
async function startRecognition(msg: any, respond: () => void) {
  // 本次启动的会话代次：异步体在每个 await 恢复点核对，期间发生过任何清理
  // （STOP/关标签页/错误清理）代次都会前进，此时必须立即中止后续步骤，
  // 否则就是"用户已停止但采集继续"的幽灵会话。
  // 提到 try 外：外层 catch 也要核对代次（见 catch 内注释）。
  const myEpoch = ++sessionEpoch;
  // B6：新会话开始 = 会话重新"活着"，此后到达的 RECONNECT 不能再被当成残余消息丢弃
  sessionTerminated = false;
  const stale = () => myEpoch !== sessionEpoch;
  try {
    // 坑：上一会话可能刚被"关标签页自动停止"清理，其 closeDocument 是异步生效的；
    // 旧文档还没销毁完就创建新文档、申请新 capture 流会撞上释放竞态，典型表现就是
    // offscreen 里 getUserMedia 报 "Error starting tab capture"。
    // 同时清掉可能遗留的重连超时定时器，防止它把刚启动的新会话误判成断连而清场。
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    // 坑：PENDING_KEY 要在这里就先清掉。下面复用残留文档时会有"等端口重连"的窗口，
    // 期间端口一连上就会触发 checkPendingInit，把上一轮遗留的过期 INIT 投递出去
    // （幽灵启动：参数是旧会话的，pipeline 却为新会话跑起来）。先清后等。
    chrome.storage.session.remove(PENDING_KEY).catch(() => {});   // B15：补 catch

    // 先取本次会话的识别配置。它决定能否复用残留的 offscreen 文档：语言 / 标点 / 端点阈值 /
    // 热词都在 createOnlineRecognizer 时一次性烘焙进 WASM 配置，配置一致才能复用；
    // 不一致必须重建文档，否则用户改了热词或端点阈值会"看起来没生效"。
    const lang = (await chrome.storage.local.get('tmspeech_lang'))['tmspeech_lang'] || 'zh_CN';
    const punctPref = (await chrome.storage.local.get('tmspeech_use_punct'))['tmspeech_use_punct'];
    const prefs = ((await chrome.storage.local.get('tmspeech_prefs'))['tmspeech_prefs'] as any) || {};
    const hotwords = (await chrome.storage.local.get('tmspeech_hotwords'))['tmspeech_hotwords'];
    if (stale()) { respond(); return; }
    const usePunct = punctPref !== false;
    const sessionHotwords = Array.isArray(hotwords) && hotwords.length ? hotwords : null;
    const cfgKey = JSON.stringify([
      lang, usePunct,
      prefs.endpointRule1 ?? null, prefs.endpointRule2 ?? null, prefs.endpointRule3 ?? null,
      sessionHotwords,
    ]);

    // 文档复用判定：文档在 + 配置未变 → 复用。正常流程下停止时文档已销毁（见 cleanupAll），
    // hasDocument() 恒为 false，每次"开始"都会重新载模型（数秒 CPU/内存峰值，用户已接受
    // 该代价换停止后内存归还）；本分支只覆盖崩溃残留等异常场景——文档还活着且配置没变时
    // 直接复用，省一次无意义的重建。
    let reuseDoc = false;
    if (await chrome.offscreen.hasDocument()) {
      const storedKey = (await chrome.storage.session.get(OFFSCREEN_CFG_KEY))[OFFSCREEN_CFG_KEY];
      reuseDoc = storedKey === cfgKey;
    }
    if (stale()) { respond(); return; }
    if (reuseDoc && !offscreenPort) {
      // 端口可能在 SW 冷启动或停机后断开：offscreen 侧有 1s 重连策略，等它连上（上限 1.5s）
      const portDeadline = Date.now() + 1500;
      while (!offscreenPort && Date.now() < portDeadline) {
        await new Promise(r => setTimeout(r, 50));
        if (stale()) { respond(); return; }
      }
      if (!offscreenPort) reuseDoc = false; // 连不上 → 降级为重建，避免 INIT 投递不进去的静默失败
    }
    if (!reuseDoc) {
      // 盲审（major）：这条分支必须也盖"自关闭"戳，否则旧断开会武装 3 秒重连定时器 ——
      // 而本次 START 已自增过 sessionEpoch，代次守卫恒不生效 → 3 秒后把刚起来的会话整场拆掉。
      if (offscreenPort) selfClosingPorts.add(offscreenPort);
      await chrome.offscreen.closeDocument().catch(() => {});
      if (stale()) { respond(); return; }
      // closeDocument 会触发 onDisconnect 置空 offscreenPort
      // 等旧文档真正消失（上限 1.5s）再继续，给 Chrome 时间异步释放旧 capture 流
      const releaseDeadline = Date.now() + 1500;
      while (await chrome.offscreen.hasDocument()) {
        if (Date.now() > releaseDeadline) break; // 极端情况下放行，让后续错误正常暴露
        await new Promise(r => setTimeout(r, 50));
        if (stale()) { respond(); return; }
      }
      // 记住这套配置：下次 START 配置一致就直接复用文档，跳过整段重建
      chrome.storage.session.set({ [OFFSCREEN_CFG_KEY]: cfgKey }).catch(() => {});
    }
    offscreenCfgKeyInMem = cfgKey;
    if (stale()) { respond(); return; }

    pipelineStatus = 'Running';
    // 音频来源：system/mic 模式无目标标签页（captureTabId 恒 null），跳过字幕层注入等 tab 逻辑
    // 'page'（页面媒体直采）需要目标标签页：要往那里注入内容脚本、并按 tabId 过滤音频块
    const source: 'tab' | 'system' | 'mic' | 'helper' | 'page' =
      msg.source === 'system' || msg.source === 'mic' || msg.source === 'helper'
        || msg.source === 'page' ? msg.source : 'tab';
    sessionSource = source;
    captureTabId = (source === 'tab' || source === 'page') ? (msg.tabId || null) : null;
    // B2：上一场 ERROR 时留在旧页的"兜底隐藏"定时器不能带进新会话 —— 这里撤掉它并按同一
    // 判据收尾：新会话恰好要复用同一标签页的叠层（tab/page 且要显示）就保留，
    // 否则立刻收掉旧页那块冻结字幕框（撤掉定时器后它再也没人管，只能刷新页面才消失）。
    if (noticeHideTimer) { clearTimeout(noticeHideTimer); noticeHideTimer = null; }
    if (noticeHideTabId != null) {
      const staleTab = noticeHideTabId;
      noticeHideTabId = null;
      const reuseTabOverlay = captureTabId === staleTab
        && (source === 'tab' || source === 'page') && msg.overlayVisible !== false;
      if (!reuseTabOverlay) hideOverlay(staleTab);
    }
    sessionStartedAt = Date.now(); // START 成功即盖会话开始戳，计时基准唯一事实源
    persistSession();
    // 独立审查 B2-A：新会话开始 → 上一场留下的错误提示必须撤掉。浮窗是跨会话复用的
    // （openFloating 命中已有窗口就复用），否则用户会对着一条已经不成立的错误等到开口说话。
    clearFloatingNotice();
    // 用户确认：音源为系统/麦克风 → 自动开悬浮字幕窗（无标签页可注入，悬浮窗是唯一显示端）；
    // 音源为标签页 → 关闭悬浮窗，字幕回到浏览器内叠层。失败仅记日志，不阻断识别启动。
    // 坑（用户实测 bug）：'page' 是**有目标标签页**的（见上面 captureTabId），必须和 'tab' 一样
    // 走"叠层显示、不开浮窗"分支 —— 落进第一个分支会多开一个悬浮窗（手机上还可能开不出来）。
    if (source !== 'tab' && source !== 'page') {
      // 坑（跨仓审查 P1，回归）：**麦克风的采集端就住在悬浮字幕窗里** —— Chrome 禁止 offscreen
      // 调 getUserMedia，所以 mic 的 PCM 只能由浮窗里的 floating.ts 采集后回传。于是这个窗口
      // 对 mic 是"采集设备"而不仅是"显示端"：如果因为用户取消了「显示字幕」就不开窗，
      // 会话会显示「识别中」却永远没有音频、也没有任何报错（本仓最忌讳的幽灵会话）。
      // system/helper 的音频在 offscreen 里采，浮窗只是显示端，才受这个勾选影响。
      if (source === 'mic' || msg.overlayVisible !== false) {
        openFloating().catch((e) => console.log('[TM BG] 自动打开悬浮字幕窗失败:', e));
      } else {
        // B1：这是"用户没勾显示字幕"导致的程序性关窗，绝不能让它被当成"用户关掉唯一显示端"
        // 而把刚启动的会话（system/helper 音源）当场拆掉。
        void closeFloating('overlay-hidden');
      }
      // mic：悬浮窗已在（二次启动复用旧窗，不会有新的 onConnect）→ 直接下采集令；
      // 新开窗口则等 onConnect 补发。floating 侧对重复指令幂等，双发无害。
      if (source === 'mic' && floatingPort) sendToFloating({ type: 'MIC_CAPTURE_START' });
    } else {
      // tab/page 音源的字幕在页内叠层，浮窗（上一场错误留下的）按会话结束处理；
      // handleFloatingClosed 对 'tab'/'page' 本来就不清理，这里统一 reason 保持语义清晰。
      void closeFloating('session-end');
    }
    if (captureTabId && msg.overlayVisible) {
      // 统一走 ensureOverlay：探测→注入（带重试）→显示→补权威锁态/字号/回看选项，
      // 每一步都有日志。原来这里是一次探测 + 静默 catch，导航竞态下会静默丢掉整个字幕层。
      await ensureOverlay(captureTabId, '开始识别', true);
      if (stale()) { respond(); return; }
    }

    // 坑：不要在这里预先签发 capture streamId！它的有效期很短，而 offscreen 冷启动
    // 加载 WASM 模型可能耗时远超这个窗口，等模型就绪再用早已过期的 id 去
    // getUserMedia，就会报 "Error starting tab capture"。改为由 offscreen 在模型
    // 就绪后发 REQUEST_STREAM，这里即时签发、立即消费。
    await ensureOffscreen();
    if (stale()) { respond(); return; }
    // 坑：文档建了但自身脚本起不来（构建缺文件/初始化即崩）时端口永远连不上，INIT
    // 躺在 PENDING_KEY 里无人投递——会话停在 Running、无字幕、无报错、只有计时在走，
    // 用户完全无从排查。等端口有限时长，超时按启动失败收敛（ERROR + cleanupAll）。
    if (!offscreenPort) {
      const readyDeadline = Date.now() + 10000;
      while (!offscreenPort && Date.now() < readyDeadline) {
        await new Promise(r => setTimeout(r, 100));
        if (stale()) { respond(); return; }
      }
      if (!offscreenPort) throw new Error('offscreen 文档未能就绪（10s 超时），请重载扩展后重试');
    }

    // 配置在上面已读过（复用判定要用），这里只组装消息，不再重复读 storage
    const initMsg: any = { type: 'INIT_OFFSCREEN', tabId: msg.tabId, source, lang, usePunct };
    // 桌面助手音源：面板探测/配对后拿到 {port, token}，随 START 一起上来，这里转交 offscreen
    // （offscreen 没有 storage 访问权，也无法自己探测——探测/配对全在面板（可见页）完成）。
    if (source === 'helper') {
      initMsg.helperPort = msg.helperPort;
      initMsg.helperToken = msg.helperToken;
    }
    if (prefs.endpointRule1) initMsg.endpointRule1 = prefs.endpointRule1;
    if (prefs.endpointRule2) initMsg.endpointRule2 = prefs.endpointRule2;
    if (prefs.endpointRule3) initMsg.endpointRule3 = prefs.endpointRule3;
    // 实时翻译开关/方向随 INIT 下发（offscreen 无 chrome.storage 访问权，由 bg 转发）
    initMsg.translationEnabled = prefs.translationEnabled === true;
    const tdir = prefs.translationDirection;
    initMsg.translationDirection = tdir === 'zh-en' || tdir === 'en-zh' ? tdir : 'auto';
    initMsg.translationTiming = prefs.translationTiming === 'final' ? 'final' : 'stream';
    // 翻译来源 + OpenAI 兼容 API 配置（地址/模型/Key、自定义 Headers 与请求体字段、推理控制）
    // 一起随 INIT 下发；全部来自持久化偏好，缺省走内置离线模型。
    initMsg.translationApi = apiSettingsFromPrefs(prefs);
    // 热词随 INIT 下发：offscreen 建 recognizer 时一次性烘焙进配置
    if (sessionHotwords) initMsg.hotwords = sessionHotwords;
    // B15：判"投递是否成功"而不是判"端口对象是否非空" —— 端口可能在上面几次 await 期间
    // 已断开但 offscreenPort 还没来得及置空，此时 POST 会抛、INIT 就彻底丢了（会话停在
    // Running、无字幕、无报错）。投递失败一律退回落盘队列，由下一个连上的文档取走。
    if (!postOffscreen(initMsg)) {
      await chrome.storage.session.set({ [PENDING_KEY]: initMsg });
      if (stale()) {
        // 坑：pending 快照是给"下一个连上的 offscreen 文档"的投递队列——START 已被
        // 作废时必须删掉它，否则下次无关的端口连接会把过期 INIT 投递出去（幽灵启动）。
        chrome.storage.session.remove(PENDING_KEY).catch(() => {});
        respond();
        return;
      }
    }

    // 页面媒体直采（source='page'）：注入内容脚本并通知开始（注入策略见 startPageAudioCapture：
    // 优先所有帧以覆盖同源 iframe 播放器，失败回退主帧；发令失败只记日志、**不**拆会话）。
    // 但**首次启动**若连内容脚本都注入不进去 / 启动令两次都发不出去 = 本场注定没有音频，
    // 这时仍然要收敛（cleanupAll）并明确报错，不留"识别中却永远没字幕"的幽灵会话。
    if (source === 'page' && captureTabId) {
      const tabId = captureTabId;
      const started = await startPageAudioCapture(tabId);
      if (stale()) { respond(); return; }
      if (!started) {
        sendToPopup({ type: 'ERROR', message: '页面采音启动失败：无法在当前页面注入采集脚本（详见日志）' });
        cleanupAll();
        respond();
        return;
      }
      logLine('info', 'app', '[页面采音] 已注入内容脚本并开始采集');
    } else if (source === 'page') {
      logLine('error', 'app', '[页面采音] 没有可用的目标标签页（msg.tabId 为空）');
      sendToPopup({ type: 'ERROR', message: '页面采音需要当前标签页，但没有拿到标签页 id' });
      cleanupAll();
      respond();
      return;
    }

    respond();
  } catch (e) {
    // 坑：catch 必须先核对代次。异常若来自"已被清理/被新 START 作废"的旧启动体
    // （epoch 已前进），这里的 cleanupAll() 会把**新会话**整个拆掉，再弹一条与用户
    // 操作无关的"启动失败"——旧实现正是 P1-5 双创建异常的放大器。
    if (stale()) { respond(); return; }
    logLine('error', 'app', `启动失败: ${e}`);   // 盲审 S1：popup 已关时这条错误只有日志能留住
    sendToPopup({ type: 'ERROR', message: `启动失败: ${e}` });
    cleanupAll();
    respond();
  }
}

// 页面采音：**重新注入内容脚本并恢复采集**（幂等；会话已停/音源已换/标签页已变时直接返回）。
// 远端实现，调用点只剩一个：内容脚本端口断开后的兜底（onDisconnect，延迟 800ms）。
// 导航路径（onUpdated complete）由 restartPageAudio 收口 —— 它走 startPageAudioCapture，
// 守卫/重试/会话代次/ignored 检测更完整；两条路径共用 lastPageReinjectAt 去重，
// 同一次导航不会重复注入。
async function reinjectPageAudio(tabId: number, reason: string): Promise<void> {
  if (pipelineStatus !== 'Running' || sessionSource !== 'page' || captureTabId !== tabId) return;
  // 去重：同一次导航会同时命中"onUpdated complete"与"端口断开"两条路，1.5s 内只做一次。
  // （导航路径走 restartPageAudio，它复用 startPageAudioCapture 的注入段——那边有主帧
  // 回退与 ignored 检测；本函数只服务端口断开兜底。内容脚本自身幂等（共享 state +
  // 监听器去重 + running→scan），所以去重是"防重复求值"的优化，不是正确性依赖。）
  const now = Date.now();
  if (now - lastPageReinjectAt < 1500) return;
  lastPageReinjectAt = now;
  try {
    // 与 startPageAudioCapture 同口径：所有帧整体注入失败（跨域帧受限/页面特殊）→
    // 退化为只注主帧 —— 兜底路径恰恰是"导航路径不可用时的最后手段"，不能因某个
    // 不可注入的子帧整体失败。
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['page-audio.js'] });
    } catch {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['page-audio.js'] });
    }
    if (pipelineStatus !== 'Running' || sessionSource !== 'page' || captureTabId !== tabId) return;
    // 带会话代次（与 startPageAudioCapture 同口径）：不带的 START 不会推进内容脚本的
    // state.epoch —— 迟到的旧 STOP 重试会把它停掉（快速停止→开始竞态）。导航重注入
    // 属于"当前会话的继续"，epoch 语义必须与首次 START 一致。
    await chrome.tabs.sendMessage(tabId, { type: 'PAGE_AUDIO_START', epoch: sessionEpoch });
    logLine('info', 'app', `[页面采音] ${reason} → 已重新注入并恢复采集`);
  } catch (e: any) {
    // 定向审查 P3：失败**不占用**去重窗口 —— 回滚时间戳，让下一次兜底（800ms 后的
    // 端口断开/下一次导航）还能再试；否则一次瞬时失败（页面仍在加载/受限）会吃掉
    // 全部后续恢复机会。
    if (lastPageReinjectAt === now) lastPageReinjectAt = 0;
    // 定向审查 P2：这条失败**不是**致命错误（会话本身是好的，音频这一页暂时采不到），
    // 绝不能走 ERROR 通道 —— 面板对任何 ERROR 都 setStatus('Stopped')，而 bg 仍是
    // Running，面板会"说谎"（显示已停止、停止键禁用），用户点开始还会在运行中重启
    // 会话。只进日志缓冲（popup 关着时它是唯一留痕），与"发令失败不拆会话"同口径。
    logLine('warn', 'app', `[页面采音] ${reason} → 重注入失败（会话继续，音频暂时采不到）: ${e?.message || e}`);
  }
}

// 页面采音端口：内容脚本（每帧一个）→ 只接受**当前采集标签页**的音频块 → 转投 offscreen。
// 为什么用 Port 而不是 sendMessage：每 40–90ms 一块，Port 省去反复序列化消息头，
// 也天然提供"会话结束时断开"的生命周期信号（见 cleanupAll 的 wasPage 分支）。
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'page-audio') return;
  const tabId = (port.sender as any)?.tab?.id ?? null;
  pageAudioPorts.add(port);
  port.onDisconnect.addListener(() => {
    pageAudioPorts.delete(port);
    // 兜底：内容脚本被销毁（整页导航 / 页面崩溃 / 被回退缓存丢掉）会断开端口，而 page 音源
    // 没有 MediaStream track 可以兜底。这里补一次重注入（延迟一点，等新页面稳定；
    // 失败只记日志、不重试 —— 避免在 chrome:// 之类无法注入的页面里刷屏成环）。
    if (sessionSource === 'page' && pipelineStatus === 'Running' && tabId != null && tabId === captureTabId) {
      const targetTab = tabId;
      setTimeout(() => { void reinjectPageAudio(targetTab, '内容脚本已断开'); }, 800);
    }
  });
  port.onMessage.addListener((m: any) => {
    if (m?.type === 'PAGE_AUDIO_CHUNK') {
      // 只收当前会话、当前标签页的块：防止切换音源/换标签页后旧内容脚本继续喂音频
      if (sessionSource !== 'page' || tabId == null || tabId !== captureTabId) return;
      try {
        offscreenPort?.postMessage({ type: 'PAGE_AUDIO', audio: m.audio, sampleRate: m.sampleRate, ts: m.ts });
      } catch { /* offscreen 未就绪：丢弃本块（开始阶段的头几块，影响可忽略） */ }
      return;
    }
    if (m?.type === 'PAGE_AUDIO_DIAG') {
      logLine('info', 'app', `[页面采音] ${m.text}`);
    }
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'SYNC_API_ORIGIN') {
    // 面板每次保存 API 设置都同步一次（改地址就替换规则；清空地址就撤掉规则）
    void syncApiOriginRule(String(msg.base || ''));
    return;
  }
  if (msg.type === 'GET_LOGS') {
    sendResponse({ entries: bgLogs.list() });
    return;
  }
  if (msg.type === 'CLEAR_LOGS') {
    bgLogs.clear();
    flushLogs();
    sendResponse({ ok: true });
    return;
  }
  if (msg.type === 'LOG') {
    // 面板/浮窗把各自那一条日志送来汇合（它们自己没有历史）。**沿用它的 id/t**：
    // 面板本地已经记过一份，回播时带同一个 id 才能在日志窗里去重（独立审查 B1）。
    logLine(msg.level || 'info', msg.source || 'panel', msg.message || '', { t: msg.t, id: msg.id });
    return;
  }
  if (msg.type === 'TRANSLATE_TEST') {
    // 面板"测试翻译"：转发给 offscreen（无 storage 权限，纯中继），用 id 关联应答。
    // 没在识别时 offscreen 文档不存在（offscreenPort 为空），先建文档等端口连上再发。
    (async () => {
      if (!offscreenPort) {
        await ensureOffscreen().catch(() => {});
        const deadline = Date.now() + 8000;
        while (!offscreenPort && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 100));
        }
      }
      if (!offscreenPort) { sendResponse({ ok: false, error: 'offscreen-not-ready' }); return; }
      const id = ++translateTestSeq;
      // 一起把「翻译来源 + API 配置」送过去：测试翻译是"还没开始识别也想试模型"的场景，
      // 那个 offscreen 文档没跑过 INIT，不带配置就只能按内置模型测（用户实测报 no-model）。
      const prefsR = await chrome.storage.local.get('tmspeech_prefs').catch(() => ({} as any));
      const api = msg.api || apiSettingsFromPrefs((prefsR as any)?.tmspeech_prefs || {});
      // 测试前再同步一次规则：用户可能刚改完地址就点测试（避免"先测后生效"的假失败）
      void syncApiOriginRule(api.base);
      // B8：上面 await 过 storage，期间端口可能已被 cleanupAll / START 关掉（closeDocument
      // 会断开端口）—— 必须重判，否则 postMessage 抛 TypeError（未处理的拒绝）且面板永远
      // 等不到应答（"测试翻译"按钮永久卡在取消态）。
      if (!offscreenPort) { sendResponse({ ok: false, error: 'offscreen-not-ready' }); return; }
      translateTestResolvers[id] = sendResponse;
      try {
        offscreenPort.postMessage({ type: 'TRANSLATE_TEST', id, text: msg.text, direction: msg.direction, api });
      } catch {
        // 端口恰好在这条语句上断开：同样要结算，否则这个 resolver 永远挂着
        delete translateTestResolvers[id];
        sendResponse({ ok: false, error: 'offscreen-not-ready' });
      }
    })();
    return true;
  }

  if (msg.type === 'TRANSLATE_TEST_CANCEL') {
    // 面板"测试翻译"的取消：转发给 offscreen 让它 terminate 临时 worker 并结束挂起应答。
    // 坑：此前 bg 没有这个分支，消息被静默丢弃——"取消"按钮是假的，测试 worker 会把
    // 216MB 翻译模型加载完才收尾。端口不活时无事可做（SW 重启后旧应答通道已失效）。
    if (offscreenPort) {
      try { offscreenPort.postMessage({ type: 'TRANSLATE_TEST_CANCEL' }); } catch {}
    }
  }

  if (msg.type === 'START_RECOGNITION') {
    keepFloatingForNotice = false;   // 新会话开始：上一场的"保留浮窗读原因"使命结束（盲审 S2）
    // 启动体已抽成独立函数（startRecognition）：tab/system/mic 三态共用同一套
    // 竞态防护（代次核对、旧文档释放等待、pending 投递队列），此处只做通道收口。
    startRecognition(msg, () => sendResponse({}));
    return true;
  }

  if (msg.type === 'GET_STATUS') {
    // 坑：locked 不能只读内存缓存——SW 重启后 overlayLocked 归零，会向 popup 谎报
    // locked=false 而页面字幕层实际仍锁定。改为异步回源 storage（唯一事实源）。
    // 处理器因此异步化：必须保持 return true，否则 sendResponse 通道在监听器返回后
    // 即关闭，popup 永远收不到响应（其余同步分支不受影响，各自显式 sendResponse）。
    // 坑：locked 与 startedAt 分属 storage.local / storage.session，Promise.all 双读合并
    (async () => {
      const [lockR, snapR] = await Promise.all([
        chrome.storage.local.get(LOCK_KEY),
        chrome.storage.session.get(SESSION_KEY),
      ]);
      const sess = snapR[SESSION_KEY] as
        { tabId: number; status: string; source?: string; startedAt?: number } | undefined;
      // 坑：SW 冷启动后内存 pipelineStatus/sessionStartedAt 都是初值（'Stopped'/0），而
      // offscreen 文档独立于 SW 存活，会话可能仍在跑。快照只在 Running 时写入、停止时删除，
      // 所以"内存说停了但对快照说在跑"只可能是 SW 刚被唤醒——此时以快照为准，
      // 否则 popup 会在冷启动窗口期把正在跑的会话显示成已停止、停止键变灰。
      let status: string = pipelineStatus === 'Running'
        ? pipelineStatus
        : (sess?.status === 'Running' ? 'Running' : pipelineStatus);
      let revivedFromSnapshot = false;
      if (status === 'Running' && pipelineStatus !== 'Running') {
        // B3：采信快照**之前**先校验引擎真的还活着。SW 与 offscreen 文档先后被回收
        // （休眠、系统内存压力）时快照会残留，面板于是长期显示"识别中"、点停止时
        // 内存里却没有任何可收尾的东西。文档不在了就按已停止处理并删掉幽灵快照。
        if (!(await isOffscreenAlive())) {
          console.log('[TM BG] 会话快照指向的 offscreen 文档已不存在，重置为已停止');
          logLine('warn', 'session', '识别引擎已不在，会话已重置为已停止');
          chrome.storage.session.remove(SESSION_KEY).catch(() => {});
          status = 'Stopped';
        } else {
          revivedFromSnapshot = true;   // 正常冷启动窗口：文档真在跑，照旧以快照为准
        }
      }
      const startedAt = (status === 'Running' && sess?.startedAt) || sessionStartedAt || 0;
      // 回填内存，后续同步判断（如 onRemoved 守卫）不必再等一次异步读
      if (status !== pipelineStatus) {
        pipelineStatus = status;
        if (!sessionStartedAt && startedAt) sessionStartedAt = startedAt;
        // B3 附带：从快照复活时把标签页/音源引用一并补回内存 —— 否则用户点停止时
        // cleanupAll 拿到的是空 captureTabId：页内叠层不会被隐藏（冻结字幕框残留），
        // page 音源也不会收到 PAGE_AUDIO_STOP。只在内存确实是空的时补，不覆盖已知状态。
        if (revivedFromSnapshot) {
          if (captureTabId == null && typeof sess?.tabId === 'number') captureTabId = sess.tabId;
          const src = sess?.source;
          if (src === 'system' || src === 'mic' || src === 'helper' || src === 'page') sessionSource = src;
        }
      }
      sendResponse({ status, locked: lockR[LOCK_KEY] === true, startedAt, levels: bgLevels.slice() });
    })().catch(() => {
      // storage 异常时退化为内存缓存值，至少不阻塞 popup 初始化。
      sendResponse({ status: pipelineStatus, locked: overlayLocked, startedAt: sessionStartedAt, levels: bgLevels.slice() });
    });
    return true;
  }

  if (msg.type === 'OVERLAY_NOTICE_DISMISSED') {
    // B2：页内叠层上那条"为什么停了"的提示被用户点掉 = 看完了，此刻才该把冻结的字幕框
    // 收起来。ERROR 收敛时 cleanupAll 刻意跳过了隐藏（keepDisplayForNotice），而以前
    // content.ts 没接 onNoticeDismiss → 谁也不会再隐藏，那个框永久留在页面上。
    // 标签页优先取发送方（收敛后 captureTabId 已是 null，回源不了）；
    // msg.tabId 留给以后可能的显式指定。
    const tabId = sender?.tab?.id ?? (typeof msg.tabId === 'number' ? msg.tabId : null) ?? captureTabId;
    sendResponse({ ok: true });
    void (async () => {
      // **只在会话确实已停时才收整块叠层**：运行中也会有常驻提示（助手静音降级等），
      // 那种情况下点掉提示只需提示本身消失（overlay 内部已 clearNotice），
      // 把正在出字的字幕层整块摘掉就是回归。
      // 内存是初值（SW 刚被唤醒）时回源快照，避免把在跑的会话误判成"已停"。
      let running = pipelineStatus === 'Running';
      if (!running) {
        try {
          const sess = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY] as
            { status?: string } | undefined;
          running = sess?.status === 'Running' && (await isOffscreenAlive());
        } catch { /* 读不到快照：按"已停"处理（那个框本来就再没人收） */ }
      }
      if (running) return;
      hideOverlay(tabId ?? null);
    })();
    return;
  }

  if (msg.type === 'OVERLAY_TOGGLE') {
    if (captureTabId) {
      if (msg.visible && pipelineStatus === 'Running') {
        // 坑：本页可能从一开始就"显示字幕=关"，START 时没走 ensureOverlay → content.js
        // 根本没注入；这里只 sendToTab 会因"没有接收端"被静默吞掉，用户勾上后页面
        // 永远不出字幕。显示时走 ensureOverlay（探测→注入→显示）；隐藏仍可直接发。
        const tabId = captureTabId;
        void ensureOverlay(tabId, '用户打开字幕', true)
          .then((injected) => {
            // B7：隐藏时发的是 OVERLAY_TOGGLE visible:false，页内叠层走 destroy() ——
            // lastDoneSeq/recentSentences 一起清零，重新勾上后是**空实例**：不补发当前句
            // 就是一片空白，且后续译文按 seq 路由全部失配（定稿挂不到对应行）。
            // 与浮窗 onConnect / RECONNECT 自愈 / 页面导航三处同一口径。
            if (!injected) return;                                    // 叠层没建起来：无接收端，发了也白发
            if (pipelineStatus !== 'Running' || captureTabId !== tabId) return; // 期间停止/换页
            postOffscreen({ type: 'RESEND_CURRENT_TEXT' });
          })
          .catch(() => {});
      } else {
        sendToTab(captureTabId, { type: 'OVERLAY_TOGGLE', visible: msg.visible });
      }
    } else {
      // P2-1：**没有会话时不要真的开/关悬浮窗**。面板对这个勾选的承诺是"未启动会话时只是
      // 保存，下次开始识别时生效"（panel.ts 的 overlaySavedOffline 提示），而这里以前在
      // captureTabId == null 时无条件 openFloating() —— 空闲时勾一下就会凭空弹出一个没有任何
      // 内容的空浮窗（取消勾选还会再走一次程序性关窗）。只有会话在跑时，这个勾选才有
      // "立刻显示/隐藏字幕"的语义；非运行态直接返回，什么都不做。
      if (pipelineStatus !== 'Running') return;
      // 非 tab 音源（系统音频/麦克风/桌面助手）没有可注入的叠层，唯一显示端就是悬浮窗：
      // 这个勾选框必须真的能开关它，否则就是"点了没反应"（独立审查 M1）。
      // **例外：mic 会话不能关**（复核 P2-8）—— 浮窗就是麦克风的采集端，关窗会被
      // handleFloatingClosed 当成"用户关窗即停"处理（静默结束整场识别）。mic 想让字幕
      // 消失目前只能停会话，这一点写进面板的音源提示里。
      // B1：system/helper 以前漏了这条例外 —— 用户只是想"把字幕藏起来"，closeFloating 却
      // 触发 onRemoved → handleFloatingClosed 在 Running 下 cleanupAll，整场识别被杀。
      // 现在关窗带上 'overlay-hidden' 理由，onRemoved 只回收窗口引用、会话继续。
      if (msg.visible) openFloating().catch((e) => console.log('[TM BG] 打开悬浮字幕窗失败:', e));
      else if (sessionSource !== 'mic') void closeFloating('overlay-hidden');
    }
  }

  if (msg.type === 'LOCK_TOGGLE') {
    overlayLocked = msg.locked;
    // 坑：popup 发起的锁定此前从不写 storage（只有字幕层按钮的 toggleLock 会写），
    // 三端记账由此发散：popup 锁定后 SW 重启/字幕层重建时读到的仍是旧值。
    // storage.local['tmspeech_locked'] 是唯一事实源，转发的同时必须持久化。
    chrome.storage.local.set({ [LOCK_KEY]: msg.locked === true }).catch(() => {});
    sendToDisplays({ type: 'LOCK_TOGGLE', locked: msg.locked });
  }

  if (msg.type === 'SET_FONT_SIZE') {
    sendToDisplays({ type: 'SET_FONT_SIZE', fontSize: msg.fontSize });
    // B9：浮窗 A+/A− 的字号回流只发给了**显示端**，面板自己的滑块因此滞后（用户会看到
    // "字幕变大了、面板还停在旧字号"，下次拖滑块又从旧值起跳）。面板有对应分支
    // （panel.ts 的 SET_FONT_SIZE → syncFontSizeFromHost），补推一份；显示端不要重复发。
    sendToPopup(msg);
  }

  if (msg.type === 'SET_PREV_OPTS') {
    sendToDisplays({ type: 'SET_PREV_OPTS', showPrev: msg.showPrev, prevOpacity: msg.prevOpacity });
  }

  if (msg.type === 'SET_ENDPOINT') {
    postOffscreen({ type: 'SET_ENDPOINT', rule1: msg.rule1, rule2: msg.rule2, rule3: msg.rule3 });
  }

  if (msg.type === 'LOCK_CHANGED_FROM_CONTENT') {
    overlayLocked = msg.locked;
    sendToPopup({ type: 'LOCK_CHANGED', locked: msg.locked });
  }

  if (msg.type === 'STOP_RECOGNITION') {
    cleanupAll();
  }

  if (msg.type === 'SET_PUNCT') {
    postOffscreen({ type: 'SET_PUNCT', enabled: msg.enabled });
  }

  if (msg.type === 'TRANSLATION_MODEL_IMPORTED') {
    // 面板刚导入/更新翻译模型：转发给 offscreen 解除"缺模型"记忆，
    // 运行中的会话无需重启即可开始出译文（offscreen 未建时无需转发——下次 INIT 自会生效）。
    postOffscreen({ type: 'TRANSLATION_MODEL_IMPORTED' });
  }

  if (msg.type === 'TRANSLATION_SETTINGS_LIVE') {
    // 会话运行中改了实时翻译开关/方向/时机：转发给 offscreen 当场生效。
    // 不转发的话，运行中改这些设置是完全静默无效的（只有下次开始才生效），
    // 用户会以为"翻译开关坏了"。
    postOffscreen({
      type: 'TRANSLATION_SETTINGS_LIVE',
      enabled: msg.enabled,
      direction: msg.direction,
      timing: msg.timing,
      api: msg.api,
    });
  }

  if (msg.type === 'RESET_OVERLAY_POSITION') {
    sendToDisplays({ type: 'RESET_OVERLAY_POSITION' });
  }

  if (msg.type === 'FORWARD_TO_CONTENT') {
    // popup 的偏好修改（PREFS_PATCH 等）实时同步到页内叠层与悬浮窗
    sendToDisplays(msg.payload);
  }
});

// 悬浮窗被用户关闭：system/mic 模式下它是唯一显示端（mic 模式还兼任采集端）——
// 关闭即视为结束会话，触发统一清理（关 offscreen、停采集）；tab 模式走不到这里。
chrome.windows.onRemoved.addListener((closedWinId) => {
  void handleFloatingClosed(closedWinId);
});

async function handleFloatingClosed(closedWinId: number) {
  // B1：**先**消费"这次关窗是不是我们自己为了隐藏字幕做的"标记，再谈别的判断 ——
  // 标记必须在这里就摘掉（delete），绝不能留到下一次真正由用户点的 ✕ 上，
  // 否则那次"关窗即停"会被误判成隐藏，会话永远不收敛。
  const hiddenByUs = hiddenFloatingWinIds.delete(closedWinId);
  // 坑：本事件也会唤醒冷启动的 SW，那时 floatingWinId/sessionSource/pipelineStatus
  // 全是初值（null/'tab'/'Stopped'），直接比对会把"关悬浮窗"当成无关窗口而漏掉清理，
  // 于是 offscreen 继续空转采集（system/mic 会话已没有显示端）。与 handleCapturedTabClosed
  // 同构：内存值不可信时回源 storage.session 的会话快照再判断。
  let winId = floatingWinId;
  let source = sessionSource;
  let status = pipelineStatus;
  // 内存值可能不可信（SW 冷启动后全是初值）：除了会话快照，窗口 id 本身也从
  // storage.session 回源，否则"用户关的到底是不是悬浮窗"根本判不出来。
  // 内存已经明确知道有浮窗且在跑会话时才是快路径，可以不读。
  if (winId == null || status !== 'Running') {
    try {
      const stored = await chrome.storage.session.get([SESSION_KEY, FLOATING_WIN_KEY]);
      const storedWinId = stored[FLOATING_WIN_KEY];
      if (typeof storedWinId === 'number') winId = storedWinId;
      const sess = stored[SESSION_KEY] as { source?: string; status?: string } | undefined;
      if (sess) {
        source = (sess.source as any) || source;
        status = sess.status || status;
      }
    } catch { /* storage 异常时退化为纯内存判断 */ }
  }
  if (hiddenByUs && (winId == null || winId === closedWinId)) {
    // 只是"把字幕藏起来"：回收窗口引用/镜像，会话（offscreen 采集与识别）必须继续跑。
    // 不再看 source/status —— 那套判据的语义是"用户关掉了唯一显示端"，与这里无关。
    floatingWinId = null;
    floatingPort = null;
    // B14：窗口没了，暂存的提示再没有显示端可投递 —— 直接清掉，别让它落到下一个窗口/下一场
    pendingNotice = null;
    persistFloatingWin();
    console.log('[TM BG] 悬浮字幕窗因隐藏字幕而关闭，会话继续');
    return;
  }
  if (closedWinId !== winId) return;
  floatingWinId = null;
  floatingPort = null;
  // B14：真正关窗（用户点 ✕ / 会话结束）时同样清掉暂存提示：窗口都没了，它的唯一去处
  // 已经不存在；留着只会在下一次开窗时变成一条来路不明的旧错误。
  pendingNotice = null;
  persistFloatingWin();
  // 坑：'page'（页面媒体直采）和 'tab' 一样把字幕显示在页内叠层，浮窗不是它的显示端。
  // START 时若上一场错误留下了浮窗（keepFloatingForNotice），page 分支会 closeFloating()；
  // 若不排除 'page'，这次**程序性关窗**会被当成"用户关掉唯一显示端"→ 立刻 cleanupAll，
  // 把刚启动的 page 会话当场拆掉（面板跳回已停止、无字幕、日志无原因）。
  if (source !== 'tab' && source !== 'page' && status === 'Running') {
    console.log('[TM BG] 悬浮字幕窗已关闭，自动停止识别');
    cleanupAll();
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (tabId !== captureTabId || changeInfo.status !== 'complete' || pipelineStatus !== 'Running') return;
  setTimeout(async () => {
    // 坑：这条延时任务排队时会话还在跑，300ms 后用户可能已经停止/换了标签页。
    // 不复查状态的话，ensureOverlay 会把已经隐藏的字幕层重新显示出来。
    if (tabId !== captureTabId || pipelineStatus !== 'Running') return;
    // 坑：executeScript 每次都会注入一份全新的 content.js 副本，而每份副本都会创建
    // 自己的字幕层——不加探测就直接注入，导航几次就叠几层悬浮字幕。先 PING 再注入。
    // 另外（用户实测：切换/刷新后"音频还在、字幕层整块消失"）：这里必须走 ensureOverlay ——
    // 它会重试注入、把每一步成败写进日志，并用 await 发送显示令 + 补一次。
    // 原来这里是"探测一次 + 静默 catch + fire-and-forget 发送"，导航竞态下会静默丢掉整个字幕层。
    // B15：ensureOverlay 自身已给 storage 读取加了兜底，这里再包一层 —— 它将来若抛出别的
    // 异常，下面的"重新注入页面采音"和"补发当前句"仍必须按需执行（否则字幕层回来了也不出字）。
    try {
      await ensureOverlay(tabId, '页面已导航');
    } catch (e: any) {
      logLine('warn', 'app', `[字幕层] 页面已导航：ensureOverlay 异常 ${e?.message || e}`);
    }
    // ensureOverlay 内部有 PING/注入重试，跨多个 await；期间用户仍可能停止或切走。
    // 若已停止/切走，它可能刚把叠层显示出来；补一条隐藏，避免留下孤儿字幕层。
    if (tabId !== captureTabId || pipelineStatus !== 'Running') {
      hideOverlay(tabId);
      return;
    }
    // 页面音源：整页刷新/导航会销毁 page-audio.js（音频图随之消失），必须**重新注入**才继续出字，
    // 否则表现为"字幕层回来了、但再也不出字幕"（用户实测）。
    // 注入策略由 restartPageAudio/startPageAudioCapture 统一决定（优先所有帧以覆盖同源 iframe，
    // 失败回退主帧）；这里不再写死"只主帧"。
    // 坑（远端审查 #1 抓到的幽灵会话）：整页导航会销毁旧内容脚本——音频图随之消失、Port
    // 断开，而 page 音源没有 MediaStream track 可 watch（tab/system 有 track ended 兜底）。
    // 一次调用同时覆盖"重新注入音频脚本"与"确保字幕层回来"（restartPageAudio 内部走
    // startPageAudioCapture 的守卫/重试/epoch 语义，是两版实现里更完整的一份）。
    // 注意：restartPageAudio 路径**不写** lastPageReinjectAt —— 内容脚本自身幂等（共享
    // state + 监听器去重 + running→scan），800ms 后的端口断开兜底即使再注入一次也无害；
    // 去重只用于限制同一函数连发的重复求值。
    void restartPageAudio(tabId);
    // 坑（独立审查 m3）：以前无条件 visible:true —— 用户"隐藏字幕"的选择会在页面导航后
    // 被静默撤销，而 storage 里的 overlayVisible 仍是 false（勾选态与实际显示分叉）。
    // 现在显示与否由 ensureOverlay 读 prefs 决定（overlayVisible !== false），与 START 同一口径。
    postOffscreen({ type: 'RESEND_CURRENT_TEXT' });
  }, 300);
});
