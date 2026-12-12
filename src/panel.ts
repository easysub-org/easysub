// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 共享控制面板（扩展弹窗 + 纯 Web 版共用）。
//
// 本模块的**全部** DOM 引用都来自 src/ui-body.html 里的 id（两端同一份模板），
// 与宿主的差异只通过 platform.ts 的宿主判定体现：
//   - 音源三态里 'tab' 只有扩展有（HAS_TAB_SOURCE）；
//   - 'overlayVisible' 在 Web 版等价于"是否显示字幕浮窗"，语义一致故沿用同一条链路；
//   - 窄屏（<560px，扩展弹窗恒命中）走单列窄布局，其余走宽屏栅格（web.css 里定义）。
//
// 纪律：新增功能优先加在本文件 + ui-body.html 里，两端自动共享；
// 只有真的需要 chrome.* 才按 IS_EXTENSION 分支，并且分支必须在 platform.ts 有对应封装。
import { apiSettingsFromPrefs } from './translate-api';
import type { TranslateApiSettings } from './translate-api';
import { dedupeLogs, formatEntry, nextLogId, normalizeMessage } from './logbus';
import { getLang, setLang, tSync } from './i18n';
import {
  storage, sendToHost, onMessageFromHost, getActiveTabId,
  hasBundledResource, probeBundledResource, IS_EXTENSION, HAS_TAB_SOURCE, HAS_PAGE_SOURCE, DEFAULT_AUDIO_SOURCE,
  loadTranslateApiKey, saveTranslateApiKey, MIC_GRANTED_KEY,
} from './platform';
import { listModelKeys, saveModelFilesAtomic, saveModelBlob, getModelFile } from './model-db';
import { TRANSCRIPT_MAX, clearTranscript } from './transcript-store';
import { initCompatCheck, openCompatCheck } from './compat';
// 本机助手（桌面端）：探测 → 配对 → 从桌面端取 16k PCM。产品纪律见 src/helper.ts 文件头。
import {
  HelperInfo, HelperSession, helperErrorMessage, loadHelperSession, pairHelper, probeHelper, saveHelperSession,
  HELPER_RELEASES_URL, loadHelperPreferredPort, saveHelperPreferredPort,
} from './helper';
import { evaluateHelperGate } from './helper-gate';

const $ = (id: string) => document.getElementById(id)!;
// 可选元素（Web 版外壳独有）：扩展 popup 模板里没有这些 id，取值一律走这里，
// 拿到 null 就跳过相关接线——这样同一份面板逻辑能安全跑在两种模板上。
const $opt = (id: string) => document.getElementById(id);

/** 模型存入 IndexedDB 后申请持久化存储：Web 托管下 best-effort 存储可能被浏览器回收。 */
function requestPersistentStorage(): void {
  try {
    const p = navigator.storage?.persist?.();
    if (p && typeof p.catch === 'function') void p.catch(() => {});
  } catch { /* 隐私模式/不支持 */ }
}

// —— 宿主钩子 ——
// 面板逻辑两端共用，但有两个动作只有纯 Web 版需要，且必须发生在**用户手势内**：
//   ① 预取屏幕共享流（getDisplayMedia 要求瞬时激活，而启动链路里隔着一串 await）
//   ② 打开字幕浮窗（window.open 同样要求手势）
// 与其在面板里写 if (!IS_EXTENSION) 到处分支，不如留一个钩子让 Web 入口注册。
// 扩展入口不注册，两个钩子都是 undefined，行为与改造前逐字节一致。
export interface PanelHostHooks {
  // 「开始」按钮的第一件事（任何 await 之前）。返回对象会合并进 START_RECOGNITION 消息。
  // 抛错视为"用户取消了本次启动"，不再继续。
  prepareStart?(source: AudioSourceId): Promise<Record<string, any> | void>;
  // 本次启动半路夭折（用户取消屏幕选择、环境不合格、模型没装、没有可用音源……）。
  // 宿主用它回收 prepareStart 里已经做掉的副作用——否则"预开的字幕浮窗"会孤零零留在
  // 屏幕上（用户以为已经开始识别了，实际什么都没跑）。扩展侧不注册（它没有预开窗口）。
  startAborted?(): void;
  // 音源下拉的宿主定制（Web 版要把"当前标签页"选项摘掉）
  customizeSources?(sel: HTMLSelectElement): void;
  // 模板文案的宿主定制：Web 版没有"浏览器之外的软件"这种话术，也没有标签页概念，
  // 需要换一批提示。在每次 applyLang 之后调用（语言切换要跟着刷），lang 为当前语言。
  customizeText?(lang: string): void;
  // 音源提示语覆盖：拿到 source 返回自定义文案，返回 undefined 走模板默认的 i18n 文案。
  // Web 版的系统音频走"共享标签页音频"也能用，提示语与扩展侧不是一回事。
  sourceHint?(source: AudioSourceId, lang: string): string | undefined;
  // 模型刚就绪（一键下载完成 / 手动导入成功）后的宿主动作。
  // 纯 Web 版用它在此时才注入 wasm 脚本（此前模型缺失，注入会留下半初始化的运行时），
  // 这样用户点「开始」时 wasm 往往已就绪，出字更快。扩展包内自带模型，无需此回调。
  onModelReady?(): void;
  // 刚导入的识别模型**本页换不掉**（纯 Web 版专用）：识别模型是在 wasm 运行时初始化
  // 那一刻读进文件系统的，之后整页范围内无法替换——扩展侧靠"停止即销毁 offscreen 文档"
  // 天然规避，Web 页面常驻。宿主据此返回 true，面板就不再让用户满怀期待地点「开始识别」
  // （那会静默用旧模型跑），改为明确提示刷新页面。
  modelNeedsReload?(): boolean;
  // 模型引导面板的呈现方式。扩展弹窗只有 380px 宽，内置 subpanel 浮层已占满整窗，
  // 足够醒目；纯 Web 版是整页，同一个小卡片缩在角落用户根本注意不到（实测反馈），
  // 所以 Web 侧返回 'modal' 把它变成带遮罩的居中大卡。
  modelGuideStyle?: 'panel' | 'modal';
  // 模型装好后是否要求用户**手动**再点一次才开始识别（纯 Web 版为 true）。
  // 根因是浏览器的瞬时用户激活：Web 版首次安装模型要下载 412MB（分钟级），
  // 等它结束时当初那次点击的手势早已过期，此时再调 getDisplayMedia 必被拒绝——
  // 于是用户看到的现象就是"模型下载好了却卡在那里、必须重开一次"。
  // 正确做法不是假装自动续跑，而是把"再点一次"变成卡片上一个显眼的主按钮：
  // 用户点它的那一刻才是新鲜手势，采集与开窗都能正常完成。
  // 扩展侧不传（下载/导入成功即自动续跑，与改造前一致）。
  manualRestartAfterModel?: boolean;
}
let hooks: PanelHostHooks | null = null;
// 经函数取值：直接读模块级变量会被 TS 的流程分析在"首次赋值前"窄化成 null，
// 属性访问报 never（本模块的接线代码散落在顶层，读点早于任何赋值）。
function hostHooks(): PanelHostHooks | null { return hooks; }

// 「是否要求跨源隔离」：纯 Web 版 true（宿主入口调用一次），扩展 false。
// 面板在点「开始」时据此拦下必然失败的启动，并说明补隔离的两条路。
let needIsolation = false;
export function requireCrossOriginIsolation(on: boolean) { needIsolation = on; }
function preloadNeedIsolation() { return needIsolation; }

// 面板挂载入口：宿主入口模块 import 本模块后立即调用一次。
// 顶层的 DOM 接线与偏好加载在 import 时已跑完（那是初始化，与宿主无关）；
// 这里只做"宿主定制"，必须在用户可能交互之后、且晚于模块体。
export function mountPanel(h: PanelHostHooks = {}) {
  hooks = h;
  h.customizeSources?.(selSource);
  // 宿主定制可能改了选项/文案，提示与语言表都要跟着重算一次
  updateSourceHint();
  refreshHostText();
  // 浏览器兼容性自检（两端共用）：内部按 UA 记忆，同一浏览器只在首次启动弹一次
  void initCompatCheck();
}

const statusDot = $('statusDot');
const btnStart = $('btnStart') as HTMLButtonElement;
const btnStop = $('btnStop') as HTMLButtonElement;
/**
 * 手机/平板的扩展平台缺少核心采集能力（`tabCapture` 与 `offscreen`），点开始注定失败。
 * 用户实测反馈：手机版 Edge 能装扩展，但拿不到标签页音频。这里在 init 阶段就判定并禁用开始键，
 * 让用户在点之前就知道原因（详见 doStart 的守卫与 i18n `errMobileUnsupported`）。
 * 注意：Web 版不拦（它可以用麦克风跑），所以只在扩展宿主里判。
 */
const unsupportedExtensionHost = typeof chrome !== 'undefined' && !!(chrome as any).runtime?.id
  // 真正的硬阻塞只有一条：**没有 offscreen**（后台音频引擎的宿主）——任何音源都跑不起来。
  // 手机/平板缺 tabCapture 不再阻塞：改用「当前标签页提取」（page，见 platform.ts 默认音源）。
  && typeof (chrome as any).offscreen?.createDocument !== 'function';
if (unsupportedExtensionHost) btnStart.disabled = true;
// —— 音频来源（tab=当前标签页 / system=系统音频 / mic=麦克风）——
const selSource = $('selSource') as HTMLSelectElement;
const sourceHintEl = $('sourceHint');
// —— 系统音频不支持·模态提示 ——
const unsupModal = $('unsupModal') as HTMLDivElement;
const unsupTitle = $('unsupTitle');
const unsupBody = $('unsupBody');
const unsupSwitch = $('unsupSwitch') as HTMLButtonElement;
const unsupClose = $('unsupClose') as HTMLButtonElement;
// —— 麦克风启动失败·模态（两端共用）——
// getUserMedia 被浏览器直接拒绝时（设备不存在/系统隐私禁用/曾被拒绝）授权框根本
// 不会出现，会话随即收敛——只给状态栏一行小字，用户看到的就是"没弹框就闪退"。
// 模态把具体原因（DOMException 名映射的排查指引，见 mic-capture.ts micErrorText）顶到眼前。
const micErrModal = $('micErrModal') as HTMLDivElement;
const micErrBodyEl = $('micErrBody');
const micErrOk = $('micErrOk') as HTMLButtonElement;
const micErrGrant = $opt('micErrGrant') as HTMLButtonElement | null;
const micErrGrantLabel = $opt('micErrGrantLabel');
let micErrBody = '';
//: 本次失败是否值得引导去授权页（只有"权限被拒"才有意义；无设备/被占用时去了也没用）
let micErrGrantable = false;
//: `micGranted` 从没为 true → 授权页是首选动作（按钮置为主按钮并抢焦点）。
//: 已经成功授权过（后来又被撤销/系统层面禁用）→ 按钮仍给，但不抢主位。
let micErrGrantPrimary = false;
function fillMicErrorModalText() {
  $('micErrTitleEl').textContent = tSync(currentLang, 'micErrTitle');
  micErrBodyEl.textContent = micErrBody;
  micErrOk.textContent = tSync(currentLang, 'unsupGotIt');
  // 台账 S3：permission.html 之前没有任何入口，「打开授权页」就在这里接上。
  // Web 版没有这个页面（它的授权入口是浏览器地址栏图标），所以恒隐藏。
  if (micErrGrantLabel) micErrGrantLabel.textContent = tSync(currentLang, 'micGrantOpen');
  if (micErrGrant) {
    micErrGrant.hidden = !(IS_EXTENSION && micErrGrantable);
    micErrGrant.classList.toggle('primary', micErrGrantPrimary);
  }
  micErrOk.classList.toggle('primary', !(IS_EXTENSION && micErrGrantable && micErrGrantPrimary));
}
function showMicErrorModal(body: string, opts?: { grantable?: boolean; grantPrimary?: boolean }) {
  micErrBody = body;
  micErrGrantable = opts?.grantable === true;
  micErrGrantPrimary = opts?.grantPrimary === true;
  fillMicErrorModalText();
  micErrModal.hidden = false;
  // 引导授权是首选动作时把焦点给它：用户按回车就能去授权（读屏也会先读到它）
  if (IS_EXTENSION && micErrGrantable && micErrGrantPrimary && micErrGrant) micErrGrant.focus();
  else micErrOk.focus();
}
/**
 * 麦克风失败的统一入口（台账 S3）：按"消息是不是权限被拒"决定要不要给「打开授权页」，
 * 并按 `micGranted` 决定它是不是首选动作。
 * 为什么要靠文案判断而不是 DOMException 名：扩展侧的 ERROR 只带合成后的文案
 * （background.ts 的 MIC_RESULT 分支），名没有随消息上来；Web 版则走 micErrorText，
 * 两种来源都以 `micDenied` 这句开头，比对前缀即可，不需要改宿主协议。
 */
async function showMicErrorModalFor(body: string) {
  const denied = ['zh_CN', 'en'].some((lang) => {
    const head = tSync(lang, 'micDenied');
    return !!head && body.startsWith(head);
  });
  let granted = false;
  if (IS_EXTENSION && denied) {
    try {
      const r = await storage.get(MIC_GRANTED_KEY);
      granted = r?.[MIC_GRANTED_KEY] === true;
    } catch { /* 读不到按"没授权过"处理（更倾向于给出去授权这条出路） */ }
  }
  showMicErrorModal(body, { grantable: denied, grantPrimary: !granted });
}
micErrOk.onclick = () => { micErrModal.hidden = true; };
micErrGrant?.addEventListener('click', () => {
  micErrModal.hidden = true;
  // 扩展页才有 runtime.getURL；点了就新开一个标签页（报告里已注明 Web 版无此入口）。
  // 两个 try/catch：Web 版 chrome 整个不存在（ReferenceError），扩展版 tabs.create 可能 reject。
  try {
    void chrome.tabs.create({ url: chrome.runtime.getURL('permission.html') }).catch(() => {});
  } catch { /* 权限/API 不可用：保持模态已关闭，用户仍可手动重试 */ }
});
micErrModal.onclick = (e) => { if (e.target === micErrModal) micErrModal.hidden = true; };

// —— 桌面助手·配对（两端共用）——
// 产品决定（2026-10-05，**用户澄清后修正**）：音源**常驻显示**、介绍固定一句常态文案；
// **没连上就不许开始** —— 裁决只有三态（见 src/helper-gate.ts，规则原文与回归测试都在那）：
//   · 探测不到助手（没运行/没装/端口不在范围）→ 弹「助手没在运行」说明框 + 下载链接；
//   · 探测到但没配对 → 弹配对框（「取消」= 放弃这次启动）；
//   · 探测到且已配对 → **放行** —— 不管助手是不是处于「暂停」（暂停只是"连着但没在采音频"，
//     页面收静音帧、识别照常；用户在助手窗口点「启动」就直接出声）。
// 助手会把本机音频交给任何连上来的页面，所以配对码只显示在用户自己启动的助手窗口里，
// 它就是"用户在场"的证明；配对成功后换长期设备令牌，之后不再打扰用户。
let helperInfo: HelperInfo | null = null;
let helperSession: HelperSession | null = null;
let helperContinuation: (() => void) | null = null;

const helperPairModal = $opt('helperPairModal') as HTMLDivElement | null;
const helperPairCodeEl = $opt('helperPairCode') as HTMLInputElement | null;
const helperPairErrEl = $opt('helperPairErrEl') as HTMLParagraphElement | null;

function fillHelperPairText() {
  if (!helperPairModal) return;
  const set = (id: string, key: string) => { const el = $opt(id); if (el) el.textContent = tSync(currentLang, key); };
  set('helperPairTitleEl', 'helperPairTitle');
  set('helperPairBodyEl', 'helperPairBody');
  set('helperPairCodeLabel', 'helperPairCodeLabel');
  set('helperPairSubmit', 'helperPairSubmit');
  set('helperPairCancel', 'helperPairCancel');
}
function showHelperPairModal() {
  if (!helperPairModal) return;
  fillHelperPairText();
  if (helperPairErrEl) { helperPairErrEl.hidden = true; helperPairErrEl.textContent = ''; }
  helperPairModal.hidden = false;
  helperPairCodeEl?.focus();
}
function hideHelperPairModal() {
  if (helperPairModal) helperPairModal.hidden = true;
  if (helperPairCodeEl) helperPairCodeEl.value = '';
}

// —— 桌面助手没连上（**不许开始**）——
// 用户原话：助手软件都没打开、根本没连接，点开始还能启动？那就是一场纯静音会话。
// 所以这里的规则是：**连不上就不启动**，并把原因和出路讲清楚。
// （与之相对：助手在跑但处于「暂停」= 连着，只是没在采音频 —— 那种情况允许开始，静音帧照推。
//  区别就在"有没有连上"，不是"有没有声音"。）
const helperOfflineModal = $opt('helperOfflineModal') as HTMLDivElement | null;
/**
 * 给消息套一次「错误：」前缀，但**已经套过就不再套**。
 *
 * 两个坑（复审指出）：
 *  1. 助手运行期错误在宿主里是用**会话语言**预先套好前缀的（offscreen/host 的 helperLang/msgLang），
 *     而这里只有 currentLang —— 会话中途切语言就会变成「错误：Error: …」。所以判断要**语言无关**：
 *     把两种语言的前缀都试一遍。
 *  2. 万一某语言的模板不含 `{m}`，`split('{m}')[0]` 会等于整串 → 判断落空 → replace 空操作 →
 *     整条消息被丢掉。所以模板里没有 `{m}` 时退回"前缀 + 原文"。
 */
function withErrorPrefix(raw: string): string {
  const heads = ['zh_CN', 'en']
    .map((lang) => tSync(lang, 'errorPrefix').split('{m}')[0])
    .filter((head) => head.length > 0 && head !== 'errorPrefix');
  if (heads.some((head) => raw.startsWith(head))) return raw;
  const template = tSync(currentLang, 'errorPrefix');
  return template.includes('{m}') ? template.replace('{m}', raw) : template + raw;
}

function showHelperOfflineModal(reason: 'offline' | 'too_old' = 'offline') {
  if (!helperOfflineModal) return;
  const t = (k: string) => tSync(currentLang, k);
  const titleEl = $opt('helperOfflineTitleEl');
  const bodyEl = $opt('helperOfflineBodyEl');
  const linkEl = $opt('helperOfflineLinkEl');
  const okBtn = $opt('helperOfflineOk');
  const portRow = $opt('helperPortRow');
  const portLabel = $opt('helperPortLabelEl');
  const portRetry = $opt('helperPortRetry');
  const portHint = $opt('helperPortHintEl');
  const portInput = $opt('helperPortInput') as HTMLInputElement | null;
  const portMsg = $opt('helperPortMsgEl');
  // 手动端口**只在"探不到"时**给：版本过旧是另一回事，填端口没用（反倒会让人以为要填端口）
  // 端口行与它的说明是**两个**节点，必须一起藏：只藏输入框会留下一句"填端口"，
  // 正好把用户引向一个不存在的控件（复审指出）。
  if (portRow) portRow.hidden = reason !== 'offline';
  if (portHint) portHint.hidden = reason !== 'offline';
  if (portLabel) portLabel.textContent = t('helperPortLabel');
  if (portRetry) portRetry.textContent = t('helperPortRetry');
  if (portHint) portHint.textContent = t('helperPortHint');
  if (portMsg) { portMsg.hidden = true; portMsg.textContent = ''; }
  if (portInput && reason === 'offline') {
    // 预填上次成功用过的端口：失败一次就得重敲是很烦的（复审指出）
    void loadHelperPreferredPort().then((port) => {
      if (port && portInput && !portInput.value) portInput.value = String(port);
    });
  }
  if (titleEl) titleEl.textContent = t(reason === 'too_old' ? 'helperTooOldTitle' : 'helperOfflineTitle');
  if (bodyEl) {
    // 只讲"没连上"这一件事（原因由 title/body 区分：没运行 vs 版本过旧）。
    // 以前这里还会在非回环页面上追加"让助手放行这个站点（--allow-cors-all）"的指引 ——
    // 那条已经过时且会误导：助手**默认 CORS 全放行**（产品要求，不做手动设置），
    // 部署在任何域名的 Web 版开箱即用，没有"要用户自己去放行"这回事。
    bodyEl.textContent = t(reason === 'too_old' ? 'helperTooOldBody' : 'helperOfflineBody');
  }
  if (linkEl) {
    linkEl.innerHTML = `${escapeHtml(t('helperReleases'))} <a href="${HELPER_RELEASES_URL}" target="_blank" rel="noopener noreferrer">${HELPER_RELEASES_URL}</a>`;
  }
  if (okBtn) okBtn.textContent = t('helperOfflineOk');
  helperOfflineModal.hidden = false;
}
function hideHelperOfflineModal() {
  if (helperOfflineModal) helperOfflineModal.hidden = true;
}
$opt('helperOfflineOk')?.addEventListener('click', () => hideHelperOfflineModal());
$opt('helperPortRetry')?.addEventListener('click', () => { void retryHelperPort(); });
$opt('helperPortInput')?.addEventListener('keydown', (e) => {
  if ((e as KeyboardEvent).key === 'Enter') void retryHelperPort();
});

/**
 * 「用这个端口再试一次」——助手跑在 8790–8810 之外时，这是**页面内唯一的自救入口**
 * （可用性审查 S1：以前页面只说"助手没在运行"，而助手窗口明明写着"正在监听 …:9000"）。
 */
async function retryHelperPort(): Promise<void> {
  const input = $opt('helperPortInput') as HTMLInputElement | null;
  const raw = (input?.value || '').trim();
  const msg = $opt('helperPortMsgEl');
  const say = (text: string) => {
    if (!msg) return;
    msg.textContent = text;
    msg.hidden = false;         // 样式见 .unsup-error（ui.css），别用不存在的类名
  };
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    say(tSync(currentLang, 'helperPortInvalid'));
    return;
  }
  const found = await probeHelper({ ports: [port] });
  if (!found) {
    say(tSync(currentLang, 'helperPortNotFound').split('{port}').join(String(port)));
    return;
  }
  await saveHelperPreferredPort(port);
  const foundMsg = tSync(currentLang, 'helperPortFound').split('{port}').join(String(port));
  hideHelperOfflineModal();
  helperInfo = null;              // 让 doStart 用刚记住的端口重新探测
  // 关键：这条成功文案要**在 doStart 之后**写 —— doStart 里的 setHeroLoading 会用
  // "正在加载模型…"覆盖状态行，先写就等于用户根本看不到（复审 minor-2）。
  void doStart().then(() => log(foundMsg));
}
function showHelperPairError(text: string) {
  if (!helperPairErrEl) return;
  helperPairErrEl.textContent = text;
  helperPairErrEl.hidden = false;
}
//: 台账 P3：配对提交期的重入闸。整段是"重探 → POST /api/pair → 写令牌 → 关模态"，
//: 全程数百毫秒起步且没有任何进行中状态 —— 双击会发出两次配对请求；第二次通常拿不到成功，
//: 而 showHelperPairError 会把错误写进**已经关掉**的模态，用户只看到"按钮点了没反应"。
let helperPairing = false;
async function submitHelperPair() {
  if (helperPairing) return;
  const submitBtn = $opt('helperPairSubmit') as HTMLButtonElement | null;
  helperPairing = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = tSync(currentLang, 'helperPairSubmitting');
  }
  try {
    // **提交前无条件重探**：配对框打开后助手可能重启/漂移端口，拿缓存的 helperInfo.port 去提交
    // 会连到死端口，用户看到的是"没探测到助手"这种误导性错误、而且失败后不重探、只能取消重来
    // （独立审查抓的）。重探一次 ~几百毫秒，换来端口与"是否已配对"都是新的。
    await detectHelper(true);
    const port = helperInfo?.port;
    const code = (helperPairCodeEl?.value || '').trim();
    if (!port) { showHelperPairError(tSync(currentLang, 'helperNotFound')); return; }
    if (!code) {
      // 坑（全盲审查指出）：空码以前是静默 return——按钮像坏了。给一行错误 + 把焦点放回输入框。
      showHelperPairError(tSync(currentLang, 'helperPairEmptyCode'));
      helperPairCodeEl?.focus();
      return;
    }
    if (helperPairErrEl) helperPairErrEl.hidden = true;
    const res = await pairHelper(port, code);
    if (!res.ok) {
      // 前端按助手的稳定 code 渲染自己的文案（message 只是桌面端语言的兜底）
      showHelperPairError(helperErrorMessage(res.code, res.message, currentLang));
      return;
    }
    helperSession = { port, token: res.token, label: res.label, pairedAt: Date.now() };
    await saveHelperSession(helperSession);
    hideHelperPairModal();
    log(tSync(currentLang, 'helperPairSuccess'));
    const cont = helperContinuation;
    helperContinuation = null;
    if (cont) cont();
  } finally {
    helperPairing = false;
    if (submitBtn) submitBtn.disabled = false;
    // 恢复「配对并开始」（成功时模态已隐藏，这步无害；失败时按钮必须回到可点状态）；
    // fillHelperPairText 不碰错误行，所以失败原因仍然留在卡片上。
    fillHelperPairText();
  }
}
if (helperPairModal) {
  $opt('helperPairSubmit')?.addEventListener('click', () => { void submitHelperPair(); });
  $opt('helperPairCancel')?.addEventListener('click', () => {
    // 取消 = 放弃这次启动。**不是**"先不配对、照样开始"：没有令牌就连不上助手，而按用户原意
    // 「没连上就不该开始」，取消后必须停在停止态（否则又是一场纯静音会话，正是用户抱怨的坑）。
    helperContinuation = null;
    hideHelperPairModal();
    updateSourceHint();
    setStatus('Stopped');
  });
  helperPairCodeEl?.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Enter') void submitHelperPair();
  });
}

//: detectHelper 的代次（见函数内的守卫注释）
let detectGeneration = 0;
// 探测本机助手：**音源常驻显示**，介绍固定一句常态文案（不再随启动/配对状态切换）。
// 产品决定（2026-10-05 修正）：不再"探测不到就藏起来"——用户实测在 dist-web 里根本找不到这个
// 音源（CORS/端口一变探测就失败），于是连"该怎么配对"都无从下手。现在改成：
// 音源一直在列表里（介绍不随状态变化）；**没连上就不许开始**（见 doStart 的门卫），
// 只有"检测到但未配对"才在点开始时弹配对模态（没有令牌，助手的 /ws 反正会拒，先问清楚）。
// 探测结果仍有两个用处：配对框要用端口；端口语/助手重启后回写漂移的端口。
async function detectHelper(full = false) {
  // 代次守卫（独立审查指出）：面板打开时的 quick 探测与"点开始/选音源"的 full 探测可能并发，
  // 谁先发起不一定谁先返回 —— 没有这层守卫时，先发起、后返回的那次会把新结果覆盖回旧状态
  // （helperInfo/helperSession 抖回上一轮的样子，进而误弹/误不弹配对框）。
  const gen = ++detectGeneration;
  const saved = await loadHelperSession();
  let info: HelperInfo | null = null;
  // full=false：面板打开时只探开头几个端口（别在控制台刷 20 条失败请求）；
  // 用户选了「桌面助手」或点了「开始」时用 full=true 全扫一遍（助手可能漂移到后面的端口）。
  try { info = await probeHelper({ full, token: saved?.token }); } catch { info = null; }
  if (gen !== detectGeneration) return;      // 已有更新的一次探测：本次结果作废，别覆盖它
  helperInfo = info;
  // 带上已存令牌探测：助手回 paired=true 才说明这个浏览器配过（B1：以前不带令牌，
  // 于是 paired 恒为 false，"只需配对一次"直接失效）。
  // 端口以**探测到的**为准：助手重启可能漂移端口，令牌与端口无关，不该因此把有效令牌丢掉；
  // 顺手写回 storage，让存储端口跟上（storedPort() 下次直接命中）。
  // 坑（独立审查抓的）：`tokenChecked === false` 表示第二步复探**没问出来**（助手重启中、
  // 端口抖动），这时 paired 只能退回第一步的 false —— 不能据此把已配好的浏览器打成"未配对"
  // （会弹出配对框要求重配）。保留已存会话，真令牌无效时下一次 WS 握手自然会拒绝并降级成静音。
  helperSession = null;
  const keepSaved = !!saved && !!helperInfo && (helperInfo.paired || helperInfo.tokenChecked === false);
  if (keepSaved && saved && helperInfo) {
    helperSession = { ...saved, port: helperInfo.port };
    void saveHelperSession(helperSession);
  }
  updateSourceHint();
  // 日志窗里最有价值的一条（用户想调试"为什么连不上"时先看它）：
  // 探到没探到、端口、有没有配对、助手是否暂停、版本与协议版本。
  if (helperInfo) {
    recordLog('info', 'helper', tSync(currentLang, 'logHelperProbe')
      .replace('{port}', String(helperInfo.port))
      .replace('{paired}', String(helperInfo.paired))
      .replace('{paused}', String(helperInfo.paused))
      .replace('{version}', String(helperInfo.version || '?'))
      .replace('{api}', String(helperInfo.api ?? '?')));
  } else {
    recordLog('warn', 'helper', tSync(currentLang, 'logHelperProbeNone'));
  }
}

// —— 系统音频·选择器前置确认框（两端共用）——
const sysPickModal = $('sysPickModal') as HTMLDivElement;
const sysPickTitle = $('sysPickTitle');
const sysPickBody = $('sysPickBody');
const sysPickConfirmBtn = $('sysPickConfirm') as HTMLButtonElement;
const sysPickCancelBtn = $('sysPickCancel') as HTMLButtonElement;
// 坑：系统音频捕获的支持范围随平台差异很大——getDisplayMedia 选择器的「分享系统音频」
// 勾选项：Windows/ChromeOS 全版本支持；macOS 自 Chrome 141（且 macOS 14.2+）起支持；
// Linux/安卓一律不支持（Linux 的 Chromium 明确拒绝采集系统音频）。
// 设计取舍：不支持平台上【不禁用】该选项——置灰会让用户以为插件坏了却无从得知原因。
// 改为始终可选，选中后在提示区说明「当前设备不支持」并给出替代建议（改用麦克风）。
//
// 扩展与 Web 版的判定**刻意不同**（用户要求）：
//   - 扩展：off32 文档里只有"共享整个屏幕并勾系统音频"一条路，平台不支持就是真的没戏，
//     必须在校验点硬拦并弹模态说明，否则用户对着"识别中却没字幕"无从排查。
//   - Web：页面里 getDisplayMedia 还能选"共享某个标签页 + 共享标签页音频"，
//     这条路在 Linux 上照样能拿到声音，所以不做平台限制，交给选择器自己决定。
const UA = navigator.userAgent;
const PLATFORM_HAS_SYSTEM_AUDIO =
  /Windows|CrOS|Chromium OS/i.test(UA) ||
  (/Mac OS X|Macintosh/i.test(UA) && Number(UA.match(/Chrome\/(\d+)/)?.[1] ?? 0) >= 141);
// 台账 W1：Web 版**按能力**判定，而不是恒 true。
// 安卓 Chrome / Firefox 等根本没有 navigator.mediaDevices.getDisplayMedia，恒 true 会让
// 点「开始」直接抛一个未翻译的 TypeError（用户完全不知道发生了什么）。能力存在时仍保持
// "不按平台限制"（Linux/桌面 Chrome 可通过"共享标签页 + 标签页音频"拿到声音）；
// 能力不存在则落进既有的 sysAudioUnsupported 模态 + 一键改用麦克风路径。
const SYSTEM_AUDIO_SUPPORTED = IS_EXTENSION
  ? PLATFORM_HAS_SYSTEM_AUDIO
  : typeof navigator.mediaDevices?.getDisplayMedia === 'function';
// 麦克风音源不做设备下拉：首次启动时 Chrome 的授权弹窗自带设备选择，
// 且浏览器会记住所选设备，后续不指定 deviceId 即沿用——无需在扩展里重复这套 UI。
const chkOverlay = $('chkOverlay') as HTMLInputElement;
const chkPunct = $('chkPunct') as HTMLInputElement;
const chkShowPrev = $('chkShowPrev') as HTMLInputElement;
const prevOpacitySlider = $('prevOpacitySlider') as HTMLInputElement;
const prevOpacityLabel = $('prevOpacityLabel');
const endpointRule1 = $('endpointRule1') as HTMLInputElement;
const endpointRule2 = $('endpointRule2') as HTMLInputElement;
const endpointRule3 = $('endpointRule3') as HTMLInputElement;
const endpointVal1 = $('endpointVal1');
const endpointVal2 = $('endpointVal2');
const endpointVal3 = $('endpointVal3');
const textPreview = $('textPreview');
const modelStatus = $('modelStatus');
const btnLock = $('btnLock') as HTMLButtonElement;
const lockLabel = $('lockLabel');
const fontSizeSlider = $('fontSizeSlider') as HTMLInputElement;
const fontSizeLabel = $('fontSizeLabel');
const btnLang = $('btnLang') as HTMLButtonElement;
const btnResetOverlay = $('btnResetOverlay') as HTMLButtonElement;
const btnCopy = $('btnCopy') as HTMLButtonElement;
const btnClear = $('btnClear') as HTMLButtonElement;
const transcriptBox = $('transcriptBox');
// —— 历史检索 ——
const searchInput = $('searchInput') as HTMLInputElement;
const searchCount = $('searchCount');
const btnSearchClear = $('btnSearchClear') as HTMLButtonElement;
// —— 新功能开关 ——
const chkLookback = $('chkLookback') as HTMLInputElement;
const chkLatency = $('chkLatency') as HTMLInputElement;
// —— Hero 状态卡 / 主题系统 ——
const hero = $('heroCard');
const statusWordEl = $('statusWord');
const timerEl = $('sessionTimer');
// —— 波形 / 叠层外观 ——
const waveCanvas = $('waveCanvas') as HTMLCanvasElement;
const chkWaveform = $('chkWaveform') as HTMLInputElement;
// —— 时间戳显示开关 ——
const chkShowTs = $('chkShowTs') as HTMLInputElement;
// —— 实时翻译（离线自带模型）——
const chkTranslate = $('chkTranslate') as HTMLInputElement;
// —— 历史字幕显示译文开关 ——
const chkTranscriptTr = $('chkTranscriptTr') as HTMLInputElement;
const btnPickModel = $('btnPickModel') as HTMLButtonElement;
const btnTestTranslate = $('btnTestTranslate') as HTMLButtonElement;
const modelFolderPicker = $('modelFolderPicker') as HTMLInputElement;
const translateNotice = $('translateNotice');
const translateStatus = $('translateStatus');
const translateDirRow = $('translateDirRow');
const translateTimingRow = $('translateTimingRow');
//: 当前翻译来源。**必须声明在这里（元素声明区）**：预加载偏好那段在文件中部就会调用
//: applyTranslateSource()，声明放晚了会踩 TDZ —— 用户实测表现是
//: `can't access lexical declaration before initialization` + 面板所有按钮点不动。
//: 它是**状态变量**、不从 DOM class 反推：见 applyBgMode 注释里那个"全局 .seg 选择器"真 bug。
let translateSource: 'builtin' | 'api' = 'builtin';
// 内置翻译模型是否已导入（IndexedDB 中是否有 opus-mt* 文件）。提示语与下方状态行共用，
// 否则已装模型的用户仍会看到"需要下载翻译模型"（与"已就绪"自相矛盾、诱导重复下载）。
let hasTranslateModel = false;
const TRANSLATE_RELEASES_URL = 'https://github.com/easysub-org/easysub/releases';
// —— ASR 模型缺失引导（nomodel 版安装包）——
const ASR_DATA_PATH = 'wasm/sherpa-onnx-wasm-main-asr.data';
const ASR_DB_KEY = '__asr_wasm_data';

let locked = false;
let lastStatus = 'Stopped';
let hasStarted = false; // 是否启动过识别：区分 Hero 卡「待命」与「已停止」两种静止态
//: 本面板已提交/恢复了会话（含模型加载期）。翻译设置实时推送用它判断，
//: 不能只看 lastStatus='Running'：加载期乐观状态可能还没到 Running，但设置需要立即送达引擎。
let sessionRequested = false;
let currentLang = 'zh_CN';
// 「显示字幕」的用户偏好（mic 音源下勾选框会被临时锁定为开：浮窗同时是采集端，
// 隐藏它 = 麦克风采集也没了；切回其它音源时恢复用户原来的选择，不篡改偏好）。
let savedOverlayVisible = true;
// 预览区当前句文本的镜像：语言切换时 applyLang 会把 #readyText 重置成"就绪"，
// 会话运行中这会闪掉正在说的那句；TEXT_CHANGED 时更新它，Running 时按它恢复。
let lastPreviewText = '';
// 坑：t19 起存储契约升级为 {text, ts}（ts=Date.now()，0=legacy 无时标哨兵）——
// 读取必须做 string→{text,ts:0} 懒归一化（bg 同款逻辑），否则 .text/.ts 是 undefined 直接炸 UI
// seq：本会话内句序号（1 起）。仅用于实时消息流中 SENTENCE_DONE ↔ TRANSLATION_FINAL 的
// 精确配对；不持久化（storage 侧历史由 bg 按"尾部偏移"归位，见 background.ts 注释）
interface TranscriptEntry { text: string; ts: number; tr?: string; seq?: number }
let transcriptEntries: TranscriptEntry[] = [];
// 台账 P2：历史字幕的"装载"(loadTranscript) 与"宿主推送"(SENTENCE_DONE) 是两条并行路径。
// 装载是整体赋值，所以装载完成前到达的句子必须单独留一份、装载时合并回来 —— 否则运行中
// 打开面板时 `storage.get` 落地会把刚到的那句抹掉（列表"少一句"，导出/复制跟着少）。
let transcriptLoaded = false;
const pendingTranscript: TranscriptEntry[] = [];
//: 装载代次：用户点「清空」时 +1，作废在途装载（否则清空后旧快照又被读回列表）。
let transcriptLoadGen = 0;
// 本 popup 生命周期内见过的最大句序号：SENTENCE_DONE 的 seq 回绕（小于等于它）
// 即"用户重启了会话"，旧条目的 seq 全部作废（见 SENTENCE_DONE 分支注释）
let maxSeqSeen = 0;
// 本次识别会话的起点（bg 下发的 startedAt，毫秒）。时间戳显示与 SRT/TXT 导出的零点
// 必须用它，而不是"跨会话全量历史里最早一句"（台账：旧实现重启会话后会出现 [980:12]
// 这种巨大偏移）。0 = 尚未收到有效 startedAt，回退旧逻辑（兼容旧会话/无戳场景）。
let sessionTsOrigin = 0;
// 引导卡停在"需要刷新页面"的就绪态（刚导入的识别模型本页换不掉）
let asrReloadPending = false;
const PREFS_KEY = 'tmspeech_prefs';
const TRANSCRIPT_KEY = 'tmspeech_transcript';

requestAnimationFrame(() => {
  document.querySelector('.container')?.classList.add('loaded');
});

async function applyLang() {
  currentLang = await getLang();
  // 台账 C5：<html lang> 静态写的是 zh-CN，切到英文后读屏/浏览器翻译仍按中文处理。
  // 文档语言必须跟着实际语言走（只支持 zh_CN / en 两种）。
  document.documentElement.lang = currentLang === 'zh_CN' ? 'zh-CN' : 'en';
  // 语言切换要实时扇出到显示端（页内叠层 / 悬浮字幕窗）：它们只在创建时读一次语言，
  // 不通知的话状态文案、回看空态、延迟提示、按钮 title 会一直停在旧语言。
  sendToHost({ type: 'FORWARD_TO_CONTENT', payload: { type: 'SET_LANG', lang: currentLang } }).catch(() => {});
  applyLogsLang();
  applyTranslateApiLang();
  const tr = (key: string) => tSync(currentLang, key);
  $('appTitle').textContent = tr('appTitle');
  $('btnStartText').textContent = tr('btnStart');
  if (unsupportedExtensionHost) btnStart.title = tr('errMobileUnsupported');
  $('btnStopText').textContent = tr('btnStop');
  $('audioSource').textContent = tr('audioSource');
  // 台账 X5：音源/导出格式两个下拉**没有关联的 <label>**（#audioSource 是 span），
  // 可访问名只能来自 aria-label；它们却写死成英文（"audio source" / "export"），
  // 中文界面下读屏把这两处念成英文。这里按语言刷新（与 searchInput 的既有做法一致）。
  selSource.setAttribute('aria-label', tr('audioSource'));
  $('exportFormat').setAttribute('aria-label', tr('exportLabel'));
  // 台账 X7：页面标题也要跟着语言走 —— Web 版的浏览器标签页会一直显示"易字幕 Web"。
  // 台账 F9：扩展 popup 没有可见标题栏，且写 document.title 会改写宿主标签页标题的语义，
  // 因此只在 Web 版设置。
  if (!IS_EXTENSION) document.title = tr('webPageTitle');
  // 坑：sourceDesc 静态块已被音源下拉替换（#sourceDesc 元素不存在），
  // 此处必须同步删除旧赋值，否则 null.textContent 抛错会中断整个 applyLang
  // 坑：这三项必须走可选访问。纯 Web 版会把"当前标签页"选项从下拉里摘掉，
  // $('optSourceTab') 返回 null，直接 .textContent 抛 TypeError —— 而 applyLang
  // 是一整条链，抛错会让后面所有文案刷新与 renderTranscript 全部中断。
  const optTab = $opt('optSourceTab');
  if (optTab) optTab.textContent = tr('sourceTab');
  const optPage = $opt('optSourcePage');
  if (optPage) optPage.textContent = tr('sourcePage');
  const optSys = $opt('optSourceSystem');
  if (optSys) optSys.textContent = tr('sourceSystem');
  const optMic = $opt('optSourceMic');
  if (optMic) optMic.textContent = tr('sourceMic');
  const optHelper = $opt('optSourceHelper');
  if (optHelper) optHelper.textContent = tr('sourceHelper');
  $('sourceTip').textContent = tr('sourceOutsideTip');
  updateSourceHint();
  // 模态开着时切语言：卡片文案同步刷新（见 fillUnsupportedModalText 注释）
  if (!unsupModal.hidden) fillUnsupportedModalText();
  // 选择器前置确认框同理：开着时切语言不能停在旧语言
  if (!sysPickModal.hidden) fillSysPickModalText();
  // 麦克风失败模态同理
  if (!micErrModal.hidden) fillMicErrorModalText();
  // 配对模态的语言也要跟着切换刷新（与 mic 错误模态同一处理）
  if (helperPairModal && !helperPairModal.hidden) fillHelperPairText();
  $('showSubtitles').textContent = tr('showSubtitles');
  $('fontLabel').textContent = tr('font');
  $('modelInfo').textContent = tr('modelInfo');
  const rt = document.getElementById('readyText');
  if (rt) rt.textContent = lastStatus === 'Running' && lastPreviewText ? lastPreviewText : tr('ready');
  $('transcriptLabel').textContent = tr('transcript');
  $('copyLabel').textContent = tr('copy');
  $('clearLabel').textContent = tr('clearTranscript');
  $('disclaimer').textContent = tr('disclaimer');
  $('resetOverlayLabel').textContent = tr('resetPosition');
  $('showPunct').textContent = tr('showPunct');
  // 坑：punctNote 小字注释已升级为 ? 帮助气泡，原元素与赋值一并移除；
  // 帮助文案必须在 applyLang 内刷新，否则语言切换后气泡仍显示旧语言
  $('helpTipPunct').textContent = tr('helpPunct');
  $('helpTipPrev').textContent = tr('helpPrev');
  $('helpTipEndpoint1').textContent = tr('helpEndpoint1');
  $('helpTipEndpoint2').textContent = tr('helpEndpoint2');
  $('helpTipEndpoint3').textContent = tr('helpEndpoint3');
  document.querySelectorAll<HTMLElement>('.help-btn').forEach(b => b.setAttribute('aria-label', tr('helpHint')));
  $('showPrev').textContent = tr('showPrev');
  $('prevOpacity').textContent = tr('prevOpacity');
  $('endpointLabel1').textContent = tr('endpointRule1');
  $('endpointLabel2').textContent = tr('endpointRule2');
  $('endpointLabel3').textContent = tr('endpointRule3');
  $('secDisplay').textContent = tr('secDisplay');
  $('secPrev').textContent = tr('secPrev');
  $('secPunct').textContent = tr('secPunct');
  $('resetEndpointLabel').textContent = tr('resetEndpoint');
  // —— 历史检索 + 新功能开关（文案随语言切换实时刷新）——
  searchInput.setAttribute('placeholder', tr('searchPlaceholder'));
  // 台账 C5：搜索框此前只有 placeholder、没有可读标签；placeholder 不是无障碍名称，
  // 读屏只报"编辑框"。aria-label 必须随语言刷新。
  searchInput.setAttribute('aria-label', tr('searchPlaceholder'));
  // 坑（t32）：清除按钮的 aria-label 此前是 HTML 静态中文，英文界面读屏仍报中文——补刷新
  $('btnSearchClear').setAttribute('aria-label', tr('clearSearch'));
  $('showLookback').textContent = tr('showLookback');
  $('helpTipLookback').textContent = tr('helpLookback');
  $('showLatency').textContent = tr('showLatency');
  $('helpTipLatency').textContent = tr('helpLatency');
  // —— 外观主题（色板名/分段控件名随语言切换，统一走 data-key 委托）——
  $('appearanceLabel').textContent = tr('appearanceLabel');
  $('overlayBgLabel').textContent = tr('overlayBgLabel');
  document.querySelectorAll<HTMLElement>('[data-key]').forEach(el => {
    if (el.dataset.key) el.textContent = tr(el.dataset.key);
  });
  $('showWaveform').textContent = tr('showWaveform');
  $('helpTipWaveform').textContent = tr('helpWaveform');
  $('showTimestamps').textContent = tr('showTimestamps');
  $('showTrInHistory').textContent = tr('showTrInHistory');
  $('helpTipTimestamps').textContent = tr('helpTimestamps');
  $('helpTipAppearance').textContent = tr('helpAppearance');
  $('helpTipOverlayBg').textContent = tr('helpOverlayBg');
  $('bgSchemeLabel').textContent = tr('bgSchemeLabel');
  $('helpTipBgScheme').textContent = tr('helpBgScheme');
  $('showAnimations').textContent = tr('showAnimations');
  $('helpTipAnimations').textContent = tr('helpAnimations');
  $('colorModeLabel').textContent = tr('colorModeLabel');
  // 坑（t33 根因）：深色/浅色两个按钮名是 data-key 委托的 span（HTML 无 id）——
  // 此前这里多写了两行 $('modeDark').textContent，$() 返回 null 抛 TypeError，
  // applyLang 从该行起整体中断：helpTipColorMode 气泡/btnLang/状态词/renderTranscript
 // 全部停止刷新，表现为「英文界面下深浅模式 ? 气泡仍是中文」。两行已删，
  // 文案由上方 [data-key] 通用循环正确覆盖；新增 $() 引用时务必复跑 id 存在性比对。
  $('helpTipColorMode').textContent = tr('helpColorMode');
  // —— 实时翻译文案随语言切换（方向选项走上方 [data-key] 通用循环）——
  $('secTranslate').textContent = tr('secTranslate');
  $('showTranslate').textContent = tr('showTranslate');
  $('experimentalLabel').textContent = tr('experimentalBadge');
  $('pickModelLabel').textContent = tr('pickModel');
  $('testTranslateLabel').textContent = tr('testTranslate');
  $('helpTipTranslate').textContent = tr('helpTranslate');
  $('helpTipTranslateTiming').textContent = tr('helpTranslateTiming');
  // —— 热词（窗中窗）+ 导出文案 ——
  $('hotwordsOpenLabel').textContent = tr('hotwordsOpen');
  $('hotwordsTitle').textContent = tr('hotwordsTitle');
  $('hotwordsHint').textContent = tr('hotwordsHint');
  $('hotwordsNextRun').textContent = tr('hotwordsNextRun');
  $('hotwordsSaveLabel').textContent = tr('hotwordsSave');
  $('btnHotwordsClose').setAttribute('aria-label', tr('close'));
  // —— ASR 模型缺失引导（窗中窗）——
  // 坑：卡片处于"模型已就绪"态时标题已被换成 asrModelReadyTitle，这里不能无条件写回
  // 缺失态标题（否则在就绪页面上切语言，标题会变回"缺少语音识别模型"）。
  const asrReadyRow = $opt('asrReadyRow');
  const asrReadyVisible = !!asrReadyRow && !asrReadyRow.hidden;
  $('asrModelTitle').textContent = asrReadyVisible
    ? tr(asrReloadPending ? 'asrModelReloadTitle' : 'asrModelReadyTitle')
    : tr('asrModelTitle');
  // 就绪态下缺模型态的 hint 是自相矛盾的文案（标题已说"模型已就绪"），一并切换可见性
  $('asrModelHint').hidden = asrReadyVisible;
  $('asrModelHint').textContent = tr('asrModelHint');
  $('asrModelLinkGithub').textContent = tr('asrModelGithub');
  $('asrModelLinkGitee').textContent = tr('asrModelGitee');
  $('asrModelLinkModelScope').textContent = tr('asrModelModelScope');
  $('asrModelImportLabel').textContent = tr('asrModelImportBtn');
  $('btnAsrModelClose').setAttribute('aria-label', tr('close'));
  // 坑：下载进行中 applyLang 不能覆盖按钮标签（会把「正在下载…」冲掉）
  if (!($('btnAsrModelDownload') as HTMLButtonElement).disabled) {
    $('asrModelDownloadLabel').textContent = tr('asrModelDownloadBtn');
  }
  $('asrAltToggle').textContent =
    ($('asrAltLinks').classList.contains('open') ? '▲ ' : '▼ ') + tr('asrModelAltToggle');
  // 「模型已就绪 → 再点一次开始」区（仅 Web）：文案随语言切换
  const readyRow = $opt('asrReadyRow');
  if (readyRow && !readyRow.hidden) {
    const readyKey = selSource.value === 'mic' ? 'asrModelReadyHintMic' : 'asrModelReadyHint';
    $opt('asrReadyHint')!.textContent = tr(asrReloadPending ? 'asrModelReloadHint' : readyKey);
    $opt('asrModelStartNowLabel')!.textContent = tr(asrReloadPending ? 'asrModelReloadBtn' : 'asrModelStartNow');
  }
  $('reselectModelLabel').textContent = tr('reselectModel');
  $('exportLabel').textContent = tr('exportLabel');
  $('helpTipExport').textContent = tr('exportHelp');
  refreshHotwordsStatus();
  buildTranslateNotice();
  refreshTranslateStatus();
  updateBgSchemeNames(); // 背景方案名按当前模式+语言刷新（t31，见函数内坑注）
  // Hero 大状态词也要跟随语言刷新（依据最近一次状态与是否启动过；
  // 模型加载中则刷新加载文案本身——见 setHeroLoading）
  statusWordEl.textContent = heroLoadingKey ? tSync(currentLang, heroLoadingKey)
    : tSync(currentLang,
      lastStatus === 'Running' ? 'stateRunning' : (hasStarted ? 'stateStopped' : 'stateReady'));
  btnLang.textContent = tr('langSwitch');
  // 兼容性检测按钮是纯图标：名称走 aria-label + title 随语言刷新
  $('btnCompat').setAttribute('aria-label', tr('compatTitle'));
  $('btnCompat').title = tr('compatTitle');
  updateLockUI();
  renderTranscript();
  refreshHostText();
  // 兼容性检测弹窗跟随语言（compat.ts 注册）：弹窗遮罩挡住了本面板的 btnLang，
  // 用户只能用弹窗内自己的语言按钮——那也是委托到这里切换的，切完由本钩子回填弹窗文案
  (window as any).__easysubCompatRefresh?.(currentLang);
}

// 宿主文案定制的转发（定义在 applyLang 之后避免 TDZ；applyLang 里直接调用本函数）
function refreshHostText() { hostHooks()?.customizeText?.(currentLang); }

async function loadPrefs() {
  const r = await storage.get(PREFS_KEY);
  const prefs: Record<string, any> = r[PREFS_KEY] || {};
  // 音源恢复：三态直读，不做平台相关的静默回退。若在不支持平台上恢复出 system，
  // 用户会立刻看到 updateSourceHint 给出的「当前设备不支持」原因——比偷偷改成 tab
  // 更可理解（用户上次明确选过 system，回退会让他以为选项丢失）。
  // 四态直读（含 helper）：与下面 updateSourceHint 的"选中后当面告知"策略一致
  const savedSource: AudioSourceId = prefs.audioSource === 'mic' ? 'mic'
    : prefs.audioSource === 'system' ? 'system'
    : prefs.audioSource === 'helper' ? 'helper'
    : prefs.audioSource === 'page' ? 'page'
    : (HAS_TAB_SOURCE ? 'tab' : DEFAULT_AUDIO_SOURCE);
  selSource.value = savedSource;
  // 字幕开关必须先于 updateSourceHint 恢复：后者会按音源同步勾选态/禁用态
  //（mic 音源下浮窗同时是采集端，不能隐藏）。键名 overlayVisible 与 START 的
  // msg.overlayVisible 对齐；默认开（!== false）。
  savedOverlayVisible = prefs.overlayVisible !== false;
  chkOverlay.checked = savedOverlayVisible;
  // 坑（用户实测 bug）：这里**绝不能禁用/静默改写**不支持的音源 —— 本文件既有原则是
  // "不静默改写用户的显式选择，支持与否由 updateSourceHint 当面告知"（与 system 的处理一致）。
  // 禁用会让用户不知道发生了什么；而且 Linux 上「系统音频」本来就是可选但会给出解释的。
  updateSourceHint();
  if (prefs.fontSize) {
    // 台账 P6：`<input type=range min=18 max=72>` 会把越界 value **静默夹取**，而 label 照抄
    // 原值 → 读数（如 12/96）与滑块位置（18/72）不一致，用户下次拖动会从被夹取的位置起跳。
    // 统一走 syncFontSizeFromHost（夹取 + 读数字号 + 重画滑杆填充，与浮窗 A± 回流同一份实现）。
    syncFontSizeFromHost(Number(prefs.fontSize));
  }
  chkShowPrev.checked = prefs.showPrev !== false;
  // 新功能开关默认开（!== false），与 savePrefs 的合并语义配合：
  // 老用户 storage 里没有这两个键，首次打开即为默认开启
  chkLookback.checked = prefs.lookbackEnabled !== false;
  chkLatency.checked = prefs.latencyIndicatorEnabled !== false;
  // （字幕开关已在上面的 updateSourceHint 之前恢复，见 savedOverlayVisible。）
  // 主题：白名单校验，storage 被手改成未知值时回退 cyan（body 无匹配 data-theme
  // 时 CSS 变量自然落到 :root 默认组，不会出现无色控件）
  const theme = THEMES.includes(prefs.accentTheme) ? prefs.accentTheme : DEFAULT_THEME;
  applyTheme(theme);
  // 叠层外观三模式（契约与 content.ts t18 对齐：glass 默认/solid/outline）
  const bm = BG_MODES.includes(prefs.overlayBgMode) ? prefs.overlayBgMode : 'glass';
  applyBgMode(bm);
  // 背景风格四选一（白名单校验回退 obsidian）
  const bs = BG_SCHEMES.includes(prefs.bgScheme) ? prefs.bgScheme : 'obsidian';
  applyBgScheme(bs);
  // 深浅模式（默认 auto=跟随系统；浅色为独立调色非反色，白名单回退 auto。
  // 老用户存过 'dark'/'light' 的保持原样，不受默认值变更影响）
  const cm = COLOR_MODES.includes(prefs.colorMode) ? prefs.colorMode : 'auto';
  applyColorMode(cm);
  // 动效开关默认关（=== true 才开，与"用户要求默认关闭"对齐）；恢复即挂/摘 .anim
  chkAnim.checked = prefs.animationsEnabled === true;
  applyAnim();
  chkWaveform.checked = prefs.waveformEnabled !== false;
  updateWaveVisibility();
  // 时间戳显示默认开；切换只影响 popup 渲染，不进 FORWARD 链路
  chkShowTs.checked = prefs.showTimestamps !== false;
  // 实时翻译：开关默认关（=== true 才开）；方向白名单校验，非法值回退 auto
  chkTranslate.checked = prefs.translationEnabled === true;
  const tdir = prefs.translationDirection;
  applyTranslateDir(TRANSLATE_DIRS.includes(tdir) ? tdir : 'auto');
  // 翻译时机：白名单校验，非法值回退 stream（实时跟句，与旧行为一致）
  applyTranslateTiming(prefs.translationTiming === 'final' ? 'final' : 'stream');
  // 翻译来源 + OpenAI 兼容 API 设置（全部持久化；缺省 = 内置离线模型、地址留空用默认值）
  applyTranslateSource(prefs.translateSource === 'api' ? 'api' : 'builtin');
  ($opt('inpApiBase') as HTMLInputElement | null)!.value = String(prefs.translateApiBase ?? '');
  ($opt('inpApiModel') as HTMLInputElement | null)!.value = String(prefs.translateApiModel ?? '');
  // 台账 S2：Key 已迁到独立存储键（平台层统一读写）—— 这里必须 await，因为首次升级要把
  // 旧位置（prefs.translateApiKey）的值搬过去；不等的话输入框会空一格，看着像"Key 丢了"。
  ($opt('inpApiKey') as HTMLInputElement | null)!.value = await loadTranslateApiKey(prefs);
  updateClearKeyButton();
  // 迁移收尾：Web 版把旧位置的字段从偏好包里摘掉（扩展版保留镜像，见 dropLegacyApiKey）
  dropLegacyApiKey();
  ($opt('inpApiReasoning') as HTMLInputElement | null)!.value = String(prefs.translateApiReasoning ?? '');
  ($opt('inpApiHeaders') as HTMLTextAreaElement | null)!.value = String(prefs.translateApiHeaders ?? '');
  ($opt('inpApiBody') as HTMLTextAreaElement | null)!.value = String(prefs.translateApiBody ?? '');
  syncApiOriginRule();
  updateTranslateUi();
  // 历史字幕显示译文：默认开（!== false）
  chkTranscriptTr.checked = prefs.transcriptTrEnabled !== false;
  const po = prefs.prevOpacity ?? 35;
  prevOpacitySlider.value = String(po);
  prevOpacityLabel.textContent = String(po);
  const r1 = prefs.endpointRule1 ?? 0.8;
  const r2 = prefs.endpointRule2 ?? 0.6;
  const r3 = prefs.endpointRule3 ?? 15;
  endpointRule1.value = String(Math.round(r1 * 10));
  endpointVal1.textContent = r1.toFixed(1) + 's';
  endpointRule2.value = String(Math.round(r2 * 10));
  endpointVal2.textContent = r2.toFixed(1) + 's';
  endpointRule3.value = String(r3);
  endpointVal3.textContent = r3 + 's';
}

// 坑：读-合并-写三段式的经典 lost-update——两个 savePrefs 并发时各自读到同一份旧
// prefs，后写者把自己的合并结果整个覆盖上去，先写者的键无声蒸发（例如选音源的同时
// 另一个回调补写自己的键，audioSource 就是这样被盖丢的，表现为"设置不持久化"）。
// 全部走 Promise 链串行：每个合并都基于上一次写完的最新状态。
let prefsChain: Promise<void> = Promise.resolve();
function savePrefs(partial: Record<string, any>) {
  prefsChain = prefsChain.then(async () => {
    const r = await storage.get(PREFS_KEY);
    const merged = { ...((r[PREFS_KEY] as any) || {}), ...partial };
    await storage.set({ [PREFS_KEY]: merged });
  }).catch(() => {});
}

/**
 * 迁移收尾（台账 S2）：把 API Key 从偏好整包里摘掉（savePrefs 只能合并、删不掉字段，
 * 所以这里单独走同一条串行链改写整包，避免与并发合并互相覆盖）。
 *
 * `force=false`（默认）时**只在 Web 版做**：扩展版的 background.ts:1238
 *（`initMsg.translationApi = apiSettingsFromPrefs(prefs)`）与 translate-api.ts 的
 * `apiSettingsFromPrefs` 仍只从偏好包读 Key，那两处不在本次改动范围；真删掉会让
 * "扩展版 + 自定义 API"静默失效（Key 变空 → 401）。等它们改成读 `loadTranslateApiKey()`
 * 之后，`saveTranslateApiSettings` 里的镜像也可以一起去掉。
 *
 * `force=true`（用户点「清除密钥」）时扩展版也删：既然用户要求清掉，就不能留一份镜像
 * 让 background 在下一场会话把旧 Key 再发出去。
 */
function dropLegacyApiKey(force = false) {
  if (IS_EXTENSION && !force) return;
  prefsChain = prefsChain.then(async () => {
    const r = await storage.get(PREFS_KEY);
    const prev = { ...((r[PREFS_KEY] as any) || {}) };
    if (!('translateApiKey' in prev)) return;       // 没有就什么都不写（幂等）
    delete prev.translateApiKey;
    await storage.set({ [PREFS_KEY]: prev });
  }).catch(() => {});
}

/** 「清除密钥」按钮只在输入框有值时出现（空值没什么可清的）。 */
function updateClearKeyButton(): void {
  const btn = $opt('btnClearApiKey');
  if (!btn) return;
  const input = $opt('inpApiKey') as HTMLInputElement | null;
  (btn as HTMLButtonElement).hidden = !(input && input.value.trim());
}

// mic 音源（仅扩展端）：浮窗同时是麦克风采集端，隐藏浮窗=采集端也消失，所以
// 「显示字幕」在 mic 下必须锁定为开，并明确告知用户；切回其它音源时恢复用户原选择，
// 不篡改 tmspeech_prefs.overlayVisible。Web 版麦克风在面板页采集，不受此限制。
function syncOverlayToggleForSource() {
  const micLocked = IS_EXTENSION && selSource.value === 'mic';
  chkOverlay.disabled = micLocked;
  // title 同时挂到 label：用户视线落在「显示字幕」文字上，只挂 44×24 的开关
  // 等于没给原因（键盘/读屏也读不到）。
  const label = document.getElementById('showSubtitles');
  if (micLocked) {
    chkOverlay.checked = true;
    chkOverlay.title = tSync(currentLang, 'micOverlayForced');
    if (label) label.title = chkOverlay.title;
  } else {
    chkOverlay.checked = savedOverlayVisible;
    chkOverlay.title = '';
    if (label) label.title = '';
  }
}

// 音源提示与当前选择一一对应：mic 给设备指引；system 在支持的平台给选择器操作指引、
// 在不支持的平台给「当前设备不支持」原因与替代建议。三态提示都挂在选中项上，
// 用户选了才会看到原因——这就是「允许切换 + 选中后告知为何不行」的实现点。
function updateSourceHint() {
  syncOverlayToggleForSource();
  // 宿主覆盖优先（Web 版系统音频的说明与扩展不同）
  const src = selSource.value as AudioSourceId;
  // 台账 W1：Web 宿主的 system 文案是按"有 getDisplayMedia"写的；真缺这个 API 时必须让位
  // 给下面按能力判定的"当前设备不支持"提示，否则用户看到的是"点开始后会弹选择器"。
  const overridden = src === 'system' && !SYSTEM_AUDIO_SUPPORTED
    ? undefined
    : hostHooks()?.sourceHint?.(src, currentLang);
  if (overridden !== undefined) {
    sourceHintEl.textContent = overridden;
    sourceHintEl.hidden = !overridden;
    return;
  }
  if (selSource.value === 'tab' && !HAS_TAB_SOURCE) {
    // 与 system 一致：**仍然可选**，选中后当面告知为什么不行 + 该改用哪个
    sourceHintEl.textContent = tSync(currentLang, 'sourceHintNoTab');
    sourceHintEl.hidden = false;
    return;
  }
  if (selSource.value === 'mic') {
    sourceHintEl.textContent = tSync(currentLang, 'sourceHintMic');    sourceHintEl.hidden = false;
    return;
  }
  if (selSource.value === 'system') {
    sourceHintEl.textContent = tSync(currentLang, SYSTEM_AUDIO_SUPPORTED ? 'sourceHintSystem' : 'sourceHintNoSysAudio');
    sourceHintEl.hidden = false;
    return;
  }
  if (selSource.value === 'page') {
    // 页面媒体直采：只在扩展端存在；手机上（无 tabCapture）是默认音源
    sourceHintEl.textContent = tSync(currentLang, 'sourceHintPage');
    sourceHintEl.hidden = false;
    return;
  }
  if (selSource.value === 'helper') {
    // 产品决定（2026-10-05）：**不再区分"启没启动/配没配对"**——一句常态介绍固定显示。
    // 助手是否在跑只影响"有没有声音"（连上了但助手暂停 = 静音帧，识别照常），
    // 不影响这个音源的说明。（原先是四种状态各一句，介绍跟着探测结果变来变去。）
    // 助手音源是**实验性**的：提示里附上助手仓库的 Releases 地址（还没装 / 想升级的人
    // 直接点过去）。用 DOM 拼 <a> 而不是 innerHTML —— 文案来自 i18n，不该被当 HTML 解析。
    sourceHintEl.textContent = tSync(currentLang, 'sourceHintHelper') + ' ' + tSync(currentLang, 'helperReleases') + ' ';
    const helperLink = document.createElement('a');
    helperLink.href = HELPER_RELEASES_URL;
    helperLink.target = '_blank';
    helperLink.rel = 'noopener';
    helperLink.textContent = HELPER_RELEASES_URL;
    sourceHintEl.appendChild(helperLink);
    sourceHintEl.hidden = false;
    return;
  }
  sourceHintEl.hidden = true;
  sourceHintEl.textContent = '';
}

// —— C. 主题系统：切 body[data-theme] 换 CSS 变量组，纯属性切换零重排成本 ——
const DEFAULT_THEME = 'cyan';
// 坑：与 popup.html 中五个 .swatch 的 data-theme 一一对应；新增色板要两处同步
const THEMES = ['cyan', 'emerald', 'violet', 'amber', 'rose'];
// 波形当前柱颜色缓存：rAF 每帧读 getComputedStyle 太贵，主题切换时才刷新一次
let accentCache = '#5e9eff';
// 波形静柱色缓存：随深浅模式二态（暗底白柱 / 浅底黑柱），模式切换时刷新
let waveDimCache = 'rgba(255, 255, 255, 0.22)';

function applyTheme(theme: string) {
  document.body.dataset.theme = theme;
  document.querySelectorAll<HTMLButtonElement>('.swatch').forEach(b => {
    const on = b.dataset.theme === theme;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
  accentCache = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#5e9eff';
}

document.querySelectorAll<HTMLButtonElement>('.swatch').forEach(b => {
  b.onclick = () => {
    const t = b.dataset.theme!;
    applyTheme(t);
    savePrefs({ accentTheme: t });
  };
});

// —— 叠层外观三模式（契约：overlayBgMode ∈ 'glass'|'solid'|'outline'，字段名勿改）——
// 坑：与 content.ts t18 的 BG_MODES 白名单保持一致，新增模式要两处同步
const BG_MODES = ['glass', 'solid', 'outline'];

// —— 背景风格四选一（t28）：纯 popup 视觉，不进 FORWARD/PREFS_PATCH 链路 ——
const BG_SCHEMES = ['obsidian', 'pitch', 'graphite', 'ember'];

function applyBgScheme(scheme: string) {
  document.body.dataset.bg = scheme;
  document.querySelectorAll<HTMLButtonElement>('.bsg').forEach(b => {
    const on = b.dataset.scheme === scheme;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll<HTMLButtonElement>('.bsg').forEach(b => {
  b.onclick = () => {
    const s = b.dataset.scheme!;
    applyBgScheme(s);
    savePrefs({ bgScheme: s });
  };
});

// —— 动效开关（t28，animationsEnabled 默认关=false）：body.anim 门控呼吸+交错入场 ——
const chkAnim = $('chkAnim') as HTMLInputElement;

function applyAnim() {
  // 坑：系统 prefers-reduced-motion 在 CSS 层用 !important 压过 .anim（层级最高），
  // 这里无需读 matchMedia 双重判断，挂类即可
  document.body.classList.toggle('anim', chkAnim.checked);
}

chkAnim.onchange = () => {
  savePrefs({ animationsEnabled: chkAnim.checked });
  applyAnim();
};

// —— 深浅模式（t29+）：'auto'（默认，跟随系统 prefers-color-scheme）| 'dark' | 'light' ——
// 纯 popup 视觉不进 FORWARD/PREFS_PATCH 链路（同 bgScheme）。
// auto 的实现：body[data-mode] 始终写**解析后的实际值**（dark/light），CSS 无需感知 auto；
// 系统深浅切换时 matchMedia 的 change 事件再解析一次。prefs.colorMode 存的是用户选择
// （auto/dark/light），弹窗高亮也按用户选择走，实际生效模式由这里解析。
const COLOR_MODES = ['auto', 'dark', 'light'];
const darkSchemeMQ = window.matchMedia('(prefers-color-scheme: dark)');
let colorModePref = 'auto';

function applyColorMode(mode: string) {
  colorModePref = mode;
  const eff = mode === 'auto' ? (darkSchemeMQ.matches ? 'dark' : 'light') : mode;
  document.body.dataset.mode = eff;
  document.querySelectorAll<HTMLButtonElement>('.cmode').forEach(b => {
    const on = b.dataset.cmode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
  // 波形静柱色随深浅模式二态刷新（canvas 无 CSS 继承，只能 JS 给色）
  waveDimCache = eff === 'light' ? 'rgba(0, 0, 0, 0.20)' : 'rgba(255, 255, 255, 0.22)';
  // 波形当前柱的 accent 缓存跟着实际模式刷（浅色主题是加深变体，与深色不同值）；
  // loadPrefs 里 applyTheme 先于 applyColorMode 执行，不刷的话 auto→浅色时波形仍是深色 accent
  accentCache = getComputedStyle(document.body).getPropertyValue('--accent').trim() || accentCache;
  updateBgSchemeNames();
}

// 跟随系统：仅当用户选了 auto 才响应系统深浅切换（手动模式下系统变化不影响面板）
darkSchemeMQ.addEventListener('change', () => {
  if (colorModePref === 'auto') applyColorMode('auto');
});

// —— 背景方案名随深浅模式联动（t31）：dark=曜石黑/纯黑/石墨蓝灰/暖碳，light=暖灰白/纯白/冷灰蓝/米暖 ——
// 坑：两个维度都要覆盖——语言切换（applyLang）用当前模式的文案，模式切换（applyColorMode）
// 用当前语言的文案；故不能走静态 [data-key] 委托（那只会按深色 key 刷），统一由此函数按
// body.dataset.mode + currentLang 取词。HTML 里这四个 span 已摘除 data-key 防通用循环回写。
function updateBgSchemeNames() {
  const light = document.body.dataset.mode === 'light';
  const names: Record<string, string> = {
    obsidian: tSync(currentLang, light ? 'bgObsidianLight' : 'bgObsidian'),
    pitch: tSync(currentLang, light ? 'bgPitchLight' : 'bgPitch'),
    graphite: tSync(currentLang, light ? 'bgGraphiteLight' : 'bgGraphite'),
    ember: tSync(currentLang, light ? 'bgEmberLight' : 'bgEmber'),
  };
  document.querySelectorAll<HTMLElement>('.bsg .seg-name').forEach(el => {
    const scheme = el.closest<HTMLButtonElement>('.bsg')?.dataset.scheme;
    if (scheme && names[scheme]) el.textContent = names[scheme];
  });
}

document.querySelectorAll<HTMLButtonElement>('.cmode').forEach(b => {
  b.onclick = () => {
    const m = b.dataset.cmode!;
    applyColorMode(m);
    savePrefs({ colorMode: m });
  };
});

function applyBgMode(mode: string) {
  // 坑（用户实测的真 bug）：这里以前用**全局 `.seg`** 选择器。于是：
  //   ① 它给每一个 `.seg` 按钮（含翻译的方向/时机/来源三排）都挂了 onclick；
  //   ② 点任意一个 → applyBgMode(undefined) → `undefined === undefined` 为真 →
  //      **把所有没有 data-bgmode 的按钮全设成 active**（截图里七颗按钮全蓝）；
  //   ③ 而"当前翻译来源"是读 `.active` 判断的 → 永远命中第一个（内置模型）→
  //      用户选了 OpenAI 也永远走内置模型，测试翻译必然失败。
  // 修法：只认自己那一排（[data-bgmode]）。新增分段控件时**不要再**用全局 `.seg` 选择器。
  document.querySelectorAll<HTMLButtonElement>('[data-bgmode]').forEach(b => {
    const on = b.dataset.bgmode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll<HTMLButtonElement>('[data-bgmode]').forEach(b => {
  b.onclick = () => {
    const m = b.dataset.bgmode!;
    applyBgMode(m);
    savePrefs({ overlayBgMode: m });
    // 运行中即时生效走既有 PREFS_PATCH 转发链路（bg 只转发 payload）
    sendToHost({
      type: 'FORWARD_TO_CONTENT',
      payload: { type: 'PREFS_PATCH', overlayBgMode: m },
    }).catch(() => {});
  };
});

// —— A. 实时波形条：LEVEL 消息入环形采样，rAF 仅在打开+Running 时重绘 ——
const LEVEL_BARS = 60; // 保留最近 60 个采样（~120ms/条 ≈ 7 秒历史）
let levels: number[] = [];
let waveRaf = 0;
//: 减弱动效模式下的低频重绘定时器（没它波形会在没数据时冻住，见 startWave）
let waveTimer = 0;
//: 最近一次收到 LEVEL 的时刻。用来判断"到底还有没有电平数据在来"——见 decayLevelsIfStale。
let lastLevelAt = 0;
let lastDecayAt = 0;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// 无 LEVEL 时的兜底采样（用户实测「波形不动」）：助手没连上、助手处于暂停、采集彻底停掉
// 时，一条 LEVEL 都不会来，波形会**冻结在最后一个形状**上——看着像卡死，其实是没数据。
// 这里按 ~120ms 补一个 0，让它自己落回基线："没声音"就该看起来是空的。
// 只在 Running 时补：停止后本来就画静止基线。
function decayLevelsIfStale() {
  if (lastStatus !== 'Running') return;
  const now = Date.now();
  if (now - lastLevelAt < 300 || now - lastDecayAt < 120) return;
  lastDecayAt = now;
  levels.push(0);
  if (levels.length > LEVEL_BARS) levels.shift();
}

function drawWave() {
  const dpr = window.devicePixelRatio || 1;
  const cssW = waveCanvas.clientWidth || 300;
  const cssH = 28;
  // 坑：canvas 位图尺寸必须含 dpr，否则高分屏上波形模糊；容器宽变化（罕见）时重设
  if (waveCanvas.width !== Math.round(cssW * dpr)) {
    waveCanvas.width = Math.round(cssW * dpr);
    waveCanvas.height = Math.round(cssH * dpr);
  }
  const ctx = waveCanvas.getContext('2d');
  if (!ctx) return;
  decayLevelsIfStale();     // 没数据时自己落回基线，别冻结在上一帧
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);
  const gap = 2;
  const barW = (cssW - gap * (LEVEL_BARS - 1)) / LEVEL_BARS;
  const mid = cssH / 2;
  for (let i = 0; i < LEVEL_BARS; i++) {
    const v = levels[i] ?? 0;
    // 静止基线：无数据时也画 2px 小柱，避免空白块突兀
    const barH = Math.max(2, v * (cssH - 2));
    // 坑：当前柱取"最新推入的那根"（i === levels.length-1）而非固定最后一格——
    // 打开面板/新会话初始几秒数据不满 60 根时，固定末端柱永远轮到空体位，亮色不出现
    ctx.fillStyle = i === levels.length - 1 ? accentCache : waveDimCache;
    ctx.fillRect(i * (barW + gap), mid - barH / 2, barW, barH);
  }
}

function startWave() {
  // 坑：先 cancel 再启——Running 抖动会连发 startWave，不清旧 rAF 会叠多个循环越画越快
  stopWaveLoop();
  if (!chkWaveform.checked || lastStatus !== 'Running') { drawWave(); return; }
  if (reduceMotion.matches) {
    // 减弱动效：不跑 rAF，但**不能只等 LEVEL 事件**——助手掉线/处于暂停时一条 LEVEL 都不会来，
    // 只靠消息驱动会让波形冻结在最后一帧（独立审查抓的）。改用低频定时器驱动重绘：
    // 既保持"不播放动画"的初衷，又让"没数据 → 落回基线"（decayLevelsIfStale）真的生效。
    drawWave();
    waveTimer = window.setInterval(() => drawWave(), 150);
    return;
  }
  const loop = () => { drawWave(); waveRaf = requestAnimationFrame(loop); };
  waveRaf = requestAnimationFrame(loop);
}

function stopWaveLoop() {
  if (waveRaf) { cancelAnimationFrame(waveRaf); waveRaf = 0; }
  if (waveTimer) { clearInterval(waveTimer); waveTimer = 0; }
}

function updateWaveVisibility() {
  waveCanvas.style.display = chkWaveform.checked ? '' : 'none';
  levels = []; // 关闭再开从空基线起步，不残留旧形状
  if (lastStatus === 'Running' && chkWaveform.checked) startWave();
  else { stopWaveLoop(); if (chkWaveform.checked) drawWave(); }
}

chkWaveform.onchange = () => {
  savePrefs({ waveformEnabled: chkWaveform.checked });
  updateWaveVisibility();
};

chkShowTs.onchange = () => {
  // 只影响 popup 渲染层，storage 权威数据不动；即时重渲染无需 FORWARD
  savePrefs({ showTimestamps: chkShowTs.checked });
  renderTranscript();
};

chkTranscriptTr.onchange = () => {
  // 同上：只影响 popup 渲染层，译文已在 background 落库，切换即时重渲染
  savePrefs({ transcriptTrEnabled: chkTranscriptTr.checked });
  renderTranscript();
};

// —— 术语/热词：窗中窗子面板（浮层盖在弹出窗内容上，避免二级 HTML 页面）——
const HOTWORDS_KEY = 'tmspeech_hotwords';
const hotwordsPanel = $('hotwordsPanel') as HTMLDivElement;
const hotwordsInput = $('hotwordsInput') as HTMLTextAreaElement;
const hotwordsCountEl = $('hotwordsCount');
const hotwordsStatus = $('hotwordsStatus');
const hotwordsSaveLabel = $('hotwordsSaveLabel');
const btnOpenHotwords = $('btnOpenHotwords') as HTMLButtonElement;
const btnHotwordsClose = $('btnHotwordsClose') as HTMLButtonElement;
const btnHotwordsSave = $('btnHotwordsSave') as HTMLButtonElement;

// 解析 textarea：每行一条 → trim → 去空 → 去重（保序）
function parseHotwords(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of hotwordsInput.value.split('\n')) {
    const s = line.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function updateHotwordsCount() {
  const n = parseHotwords().length;
  hotwordsCountEl.textContent = tSync(currentLang, 'hotwordsCount').replace('{n}', String(n));
}

async function refreshHotwordsStatus() {
  const r = await storage.get(HOTWORDS_KEY);
  const arr = Array.isArray(r[HOTWORDS_KEY]) ? r[HOTWORDS_KEY] : [];
  const n = arr.filter((s: unknown) => typeof s === 'string' && s.trim()).length;
  hotwordsStatus.textContent = n
    ? tSync(currentLang, 'hotwordsCount').replace('{n}', String(n))
    : tSync(currentLang, 'hotwordsStatusNone');
}

function saveHotwords() {
  // 台账 P7：以前是"先显示已保存"的乐观提示 —— 存储写失败（Web 配额满/隐私模式，
  // platform.storage.set 现在会 reject）时用户看到"已保存"、下次打开却全没了，
  // 而 hotwordsNextRun 还承诺"下次启动生效"。改成按**写入结果**给提示。
  const label = hotwordsSaveLabel;
  const restore = () => { label.textContent = tSync(currentLang, 'hotwordsSave'); };
  storage.set({ [HOTWORDS_KEY]: parseHotwords() }).then(() => {
    label.textContent = tSync(currentLang, 'hotwordsSaved');
    setTimeout(restore, 1600);
  }).catch(() => {
    label.textContent = tSync(currentLang, 'hotwordsSaveFailed');
    // 失败提示留久一点（用户需要时间读到并去清空配额/换浏览器模式）
    setTimeout(restore, 2600);
  });
  refreshHotwordsStatus();
}

function openHotwords() {
  setSubpanelBackdrop(true);
  storage.get(HOTWORDS_KEY).then(r => {
    const arr = Array.isArray(r[HOTWORDS_KEY]) ? r[HOTWORDS_KEY].filter((s: unknown) => typeof s === 'string') : [];
    hotwordsInput.value = arr.join('\n');
    updateHotwordsCount();
    hotwordsPanel.hidden = false;
    hotwordsInput.focus();
  }).catch(() => { hotwordsPanel.hidden = false; });
}

function closeHotwords() {
  saveHotwords(); // 关闭即保存：编辑内容不丢
  hotwordsPanel.hidden = true;
  setSubpanelBackdrop(false);
}

// —— 子面板遮罩（#subpanelBackdrop，仅 Web 整页显示）——
// Web 里热词等 .subpanel 是居中小卡，页面其余内容原样亮着没有焦点感，垫一层灰底压暗；
// 扩展弹窗里 .subpanel inset:0 铺满整窗、遮罩会被完全盖住，因此扩展侧恒不显示（零视觉变化）。
const subpanelBackdrop = $opt('subpanelBackdrop') as HTMLDivElement | null;
function setSubpanelBackdrop(visible: boolean) {
  if (subpanelBackdrop) subpanelBackdrop.hidden = !(visible && !IS_EXTENSION);
}

btnOpenHotwords.onclick = openHotwords;
btnHotwordsSave.onclick = saveHotwords;
btnHotwordsClose.onclick = closeHotwords;
hotwordsInput.oninput = updateHotwordsCount;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!hotwordsPanel.hidden) closeHotwords();
    // Esc 关 ASR 引导面板 = 取消本次启动（settleAsrPanel 为函数声明，模块内可前向引用）
    else if (!asrModelPanel.hidden) { asrDlAbort?.abort(); settleAsrPanel(false); }
  }
});

// —— 字幕记录导出：TXT / SRT / JSON（含译文）——
const btnExport = $('btnExport') as HTMLButtonElement;
const exportFormat = $('exportFormat') as HTMLSelectElement;

function fmtClock(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function fmtClockMmm(sec: number): string {
  const r = Math.max(0, Math.floor(sec * 1000));
  const ms = r % 1000;
  return `${fmtClock(r - ms)},${String(ms).padStart(3, '0')}`;
}

function buildExport(): { name: string; content: string; mime: string } {
  const fmt = exportFormat.value;
  // 坑：译文是否导出跟随"历史字幕显示翻译"开关——用户没勾就只导出原文
  const withTr = chkTranscriptTr.checked;
  const entries = transcriptEntries.filter(e => e && e.text);
  // 台账：零点优先用本会话 startedAt；没有时回退"历史里首条有效 ts"（兼容旧会话/无戳）。
  const baseTs = sessionTsOrigin > 0 ? sessionTsOrigin : (entries.find(e => e.ts > 0)?.ts || 0);
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  };
  if (fmt === 'json') {
    return {
      name: `easysub-${stamp()}.json`,
      mime: 'application/json',
      content: JSON.stringify(entries.map(e => ({ ts: e.ts || 0, text: e.text, ...(withTr && e.tr ? { tr: e.tr } : {}) })), null, 2),
    };
  }
  if (fmt === 'srt') {
    // 时标按首条有效 ts 为原点偏移；legacy ts=0 条目无真实时刻，顺延上一条结束 +0.5s
    // 台账 P4：结束时刻**不能恒为 +2s** —— 识别句间隔经常小于 2 秒，写死就会出现
    // cue 重叠（播放器里两条字幕互相顶掉）。分两遍：先算每条起点，再按"下一条起点"截断。
    // 台账：会话零点生效时，SRT 只导出本会话的条目 —— 旧会话条目没有相对本会话的合法位置，
    // 塞进同一条时间轴只会得到负时间/互相重叠；原文仍完整保留在 TXT/JSON 里。
    const srtEntries = baseTs && sessionTsOrigin > 0
      ? entries.filter(e => e.ts >= sessionTsOrigin)
      : entries;
    const starts: number[] = [];
    let prevEnd = 0;
    for (const e of srtEntries) {
      // 台账：会话零点之前的条目（旧会话/legacy ts=0）没有本会话时标，顺延上一条起点，
      // 避免 SRT 出现负时间；本会话条目才按真实偏移。
      const start = baseTs && e.ts >= baseTs ? (e.ts - baseTs) / 1000 : prevEnd + (prevEnd ? 0.5 : 0);
      starts.push(start);
      prevEnd = start + 2;
    }
    const blocks: string[] = [];
    srtEntries.forEach((e, i) => {
      const start = starts[i];
      const next = starts[i + 1];
      // 台账 P3-5a：同一起点（next === start）也要用 next 收尾 —— 旧判据 `next > start`
      // 会退回 start+2，与下一条完全重叠。0 时长 cue 部分播放器会丢弃，故抬到 start+0.1；
      // 下一条起点更远时仍按最长 +2s 截断；起点不递增（next < start）才退回 +2s。
      const end = next !== undefined && next >= start
        ? Math.min(start + 2, Math.max(next, start + 0.1))
        : start + 2;
      blocks.push(`${i + 1}\n${fmtClockMmm(start)} --> ${fmtClockMmm(end)}\n${e.text}${withTr && e.tr ? '\n' + e.tr : ''}\n`);
    });
    return { name: `easysub-${stamp()}.srt`, mime: 'text/plain', content: blocks.join('\n') };
  }
  // txt
  const lines = entries.map(e => {
    // 台账：与列表显示口径一致 —— 会话零点之前的条目不给时标；
    // 台账 F3：偏移超过 60 分钟且处于纯历史浏览回退路径时不给时标（真实会话时长照常显示）
    const offsetSec = baseTs && e.ts >= baseTs ? (e.ts - baseTs) / 1000 : null;
    // null = 该条没有本会话时标（legacy ts=0 / 会话零点之前的旧记录）：不给时标
    const t = offsetSec !== null && (offsetSec <= MAX_TS_OFFSET_SEC || sessionTsOrigin > 0)
      ? `[${fmtClock(offsetSec * 1000)}] `
      : '';
    return t + e.text + (withTr && e.tr ? '\n' + e.tr : '');
  });
  return { name: `easysub-${stamp()}.txt`, mime: 'text/plain', content: lines.join('\n\n') };
}

btnExport.onclick = () => {
  const { name, content, mime } = buildExport();
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

// —— 会话计时：全面板仅此一个 interval ——
let timerId: number | undefined = undefined;
let runStartTs = 0;

function fmtDuration(totalSec: number): string {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// 坑：必须先清后启——Running/Stopped 短时间抖动会连发 setStatus，
// 不清旧 interval 会叠加出多个每秒回调，计时越走越快且停止后仍在跑
function startTimer(baseTs?: number) {
  stopTimer(false);
  // 坑：计时基准优先用 bg 下发的 startedAt（会话真实开始时刻，纳入 storage.session
  // 快照、SW 重启可恢复）——否则 popup 每次打开都从 00:00 重计，与"已进行时长"不符；
  // 无戳（旧版本 bg/异常路径）才退回本地时刻，行为与旧版一致
  runStartTs = baseTs && baseTs > 0 ? baseTs : Date.now();
  timerEl.textContent = fmtDuration(Math.floor((Date.now() - runStartTs) / 1000));
  timerId = window.setInterval(() => {
    timerEl.textContent = fmtDuration(Math.floor((Date.now() - runStartTs) / 1000));
  }, 1000);
}

function stopTimer(resetDisplay: boolean) {
  if (timerId !== undefined) { clearInterval(timerId); timerId = undefined; }
  if (resetDisplay) timerEl.textContent = '00:00';
}

function setStatus(status: string, startedAt?: number) {
  // 任何会话状态推进（Running/Stopped）都终结"模型加载中"的临时态（见 setHeroLoading）
  heroLoadingKey = null;
  statusDot.className = 'status-dot ' + status;
  // 不支持扩展宿主（手机/平板无 offscreen）时，START 必须保持禁用——否则 init 里那次
  // 禁用会被随后的 GET_STATUS('Stopped') 复位，用户点了才发现不能用。
  btnStart.disabled = status === 'Running' || unsupportedExtensionHost;
  btnStop.disabled = status === 'Stopped';
  // 新会话开始：清掉上一场的预览句子。TEXT_CHANGED 现在只更新当前句、不再重建容器，
  // 不在这里清的话旧场的 `.sentence` 会残留到新会话（最多 10 条）。
  if (status === 'Running' && lastStatus !== 'Running') {
    textPreview.querySelectorAll('.sentence').forEach((el) => el.remove());
    // 当前句节点也要回到初始态：否则上一场最后一句会在新会话加载期冒充"当前句"。
    const rt = document.getElementById('readyText');
    if (rt) rt.textContent = tSync(currentLang, 'ready');
    lastPreviewText = '';
  }
  // 记录当前会话态，供 chkOverlay 切换时判断"是否处于运行中"以给出对应反馈
  lastStatus = status;
  sessionRequested = status === 'Running';
  // Hero 卡联动：光晕描边 + 大状态词（待命→聆听中→已停止）+ 计时启停
  hero.classList.toggle('Running', status === 'Running');
  if (status === 'Running') {
    hasStarted = true;
    // 台账：会话零点只认 bg 下发的 startedAt。注意 doStart 里的乐观 setStatus('Running')
    // 不带戳，不能拿"现在"冒充（否则零点会漂移）；没有有效戳时保留旧值/0，走回退逻辑。
    if (typeof startedAt === 'number' && startedAt > 0) sessionTsOrigin = startedAt;
    statusWordEl.textContent = tSync(currentLang, 'stateRunning');
    // 坑：必须把 bg 下发的 startedAt 传给计时器——写死 startTimer() 会以"收到这条
    // 消息的时刻"为基线，重开面板计时归零、跨面板不连续
    startTimer(startedAt);
    startWave();
  } else {
    // 停止即冻结并清零计时；波形停循环并画静止基线（ERROR 也走这里，同样停表）
    stopTimer(true);
    stopWaveLoop();
    levels = [];
    if (chkWaveform.checked) drawWave();
    statusWordEl.textContent = tSync(currentLang, hasStarted ? 'stateStopped' : 'stateReady');
  }
}

// —— 模型加载中的可见反馈（用户实测反馈「点了开始毫无反应，页面还是已停止」）——
// 引擎的 STATUS_TEXT 'loadingModel' 此前只落状态栏一行小字，Hero 大状态词仍是
// 「待命/已停止」、状态灯仍是红点，模型加载的几十秒看起来就像卡死。
// 这里把加载态顶到大状态词：琥珀点 + 加载文案（Web 版附"勿切出页面"——切出后主线程
// 被浏览器节流，加载明显变慢）。任何 STATUS_CHANGED 都经 setStatus 复位回常规两态。
let heroLoadingKey: string | null = null;
function setHeroLoading(key: string | null) {
  heroLoadingKey = key;
  if (!key) return;
  // 加载 ≠ 运行：摘掉 setStatus('Running') 刚盖上的绿色描边（乐观盖章），
  // 否则边框说"运行中"、大状态词说"加载中"，视觉自相矛盾
  hero.classList.remove('Running');
  statusDot.className = 'status-dot Loading';
  statusWordEl.textContent = tSync(currentLang, key);
  log(tSync(currentLang, key));
}

// —— 日志窗（用户要的"窗中窗"：默认关闭，点底部按钮才展开）——
type PanelLog = { id: string; t: number; level: string; source: string; message: string };
let panelLogs: PanelLog[] = [];
let logsOpen = false;
//: "清空"的序号：作废在途的 GET_LOGS 响应（否则清空后老日志会被它的回调合并回来）。
let logsClearedAt = 0;
//: 日志保留上限：内存数组、计数与 DOM 节点共用同一个值（台账：DOM 曾用 520、内存 500，
//: 两条路径行数/计数不一致）。renderLogs 按 visibleLogs() 全量重建，天然 ≤ 此值。
const LOG_KEEP = 500;
//: 台账 F3：时标偏移超过 60 分钟的条目不显示时标。纯历史浏览（没有本次会话 startedAt）
//: 时零点回退到"历史首条"，最新句会出现 [980:12] 这类巨大偏移——没有信息量、还很难看；
//: 隐藏比显示误导性的巨大偏移更诚实（本次会话内不会触发：偏移就是会话时长）。
const MAX_TS_OFFSET_SEC = 60 * 60;

/** 面板本地记录（**始终**记，与日志窗是否打开无关）。 */
function pushLocalLog(level: string, source: string, message: string,
                      meta?: { t?: number; id?: string }): PanelLog {
  const entry: PanelLog = {
    id: (meta && meta.id) || nextLogId(),
    t: meta && typeof meta.t === 'number' ? meta.t : Date.now(),
    level,
    source,
    // 与 logbus 同一套归一化（换行压平）——否则同一条多行日志在合并前后文本都不同，去重也会失败
    message: normalizeMessage(message),
  };
  // 按 id 幂等：宿主可能把同一条回播两次（或我们自己先记了、宿主再广播），
  // 同一个 id 就地替换而不是又 push 一条。
  const seen = panelLogs.findIndex((e) => e.id === entry.id);
  const isNew = seen < 0;
  if (isNew) panelLogs.push(entry);
  else panelLogs[seen] = entry;
  if (panelLogs.length > LOG_KEEP) panelLogs = panelLogs.slice(-LOG_KEEP);
  // 打开时**增量追加**，但**只在真的是新条目时**：命中已存在的 id（我们自己记过、宿主又回播）
  // 时数组去重了、DOM 却会多出一行 —— 盲审 P1-1：计数 N 条、屏幕 2N 行，直接打脸这个 feature。
  if (logsOpen && isNew) queueLogAppend(entry);
  return entry;
}

//: 待追加的日志行 + 每帧只刷一次（日志密集时（跟句翻译）避免每条都触发一次重排）。
let logPending: PanelLog[] = [];
let logRaf = 0;
//: 台账 F7：取消函数必须与排程时用的 API 配套。以前取消时按"cancelAnimationFrame 是否
//: 存在"选 API，但排程可能已走了 setTimeout 兜底 —— id 空间不同，取消会无效（清不掉旧行，
//: 重建后重复追加）。现在排程时同时记录用哪种取消。
let logRafCancel: ((id: number) => void) | null = null;

function queueLogAppend(entry: PanelLog) {
  logPending.push(entry);
  if (logRaf) return;
  const flush = () => {
    logRaf = 0;
    logRafCancel = null;
    const batch = logPending;
    logPending = [];
    appendLogRows(batch);
  };
  // 只有 rAF 与 cancelAnimationFrame 同时可用才走 rAF（否则取消不了）
  const useRaf = typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function';
  logRaf = useRaf
    ? requestAnimationFrame(flush)
    : (setTimeout(flush, 16) as unknown as number);
  logRafCancel = useRaf ? cancelAnimationFrame : clearTimeout;
}

/** 增量追加若干行（比整表重建便宜得多）。返回是否真的插入了。 */
function appendLogRows(entries: PanelLog[]): void {
  const list = $opt('logList');
  if (!list || !entries.length) return;
  const onlyErrors = ($opt('logOnlyErrors') as HTMLInputElement | null)?.checked === true;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const pending = entries.filter((e) => !onlyErrors || e.level === 'warn' || e.level === 'error');
  // 盲审 P2-1：**没有真的要加行时不要摘占位** —— 勾着"只看错误/警告"且无匹配时，
  // 一条 info 日志到达会把"没有符合条件的日志"抹掉，留下空白框 + "共 0 条"。
  if (!pending.length) return;
  const emptyEl = list.querySelector('.log-empty');
  if (emptyEl) emptyEl.remove();
  for (const entry of pending) {
    const line = document.createElement('span');
    line.className = 'log-line ' + (entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : '');
    line.textContent = formatEntry(entry as any);
    list.appendChild(line);
  }
  // DOM 也要有上限：内存留 500 条，但屏幕上的节点同样不能无限长
  while (list.childElementCount > LOG_KEEP) list.removeChild(list.firstElementChild!);
  if (atBottom) list.scrollTop = list.scrollHeight;
  const count = $opt('logCount');
  if (count) count.textContent = tSync(currentLang, 'logsCount').replace('{n}', String(visibleLogs().length));
}
/**
 * 合并宿主那份与面板本地那份：**按稳定 id 去重**（原来用"时间+来源+内容"，而时间戳每一跳
 * 都会被重新盖章 → 同一条日志永远去不掉，日志窗里每行出现两三遍。独立审查 B1）。
 * 去重实现放在 logbus 里（纯函数、有单测守门），这里只负责"面板本地优先"的顺序。
 */
function mergeLogs(hostEntries: PanelLog[]) {
  panelLogs = dedupeLogs([hostEntries, panelLogs] as any) as unknown as PanelLog[];
}

/** 记录一条日志但**不碰状态栏**（状态栏是"当前状态"，日志是历史，两者别混）。 */
function recordLog(level: 'info' | 'warn' | 'error', source: string, message: string) {
  if (!message) return;                     // 空消息不该在日志窗里留空行（独立审查 B12）
  // **先生成身份再记**：同一个 id/t 送给宿主，它回播时带着同一个 id，去重才成立。
  const meta = { t: Date.now(), id: nextLogId() };
  pushLocalLog(level, source, message, meta);
  void sendToHost({ type: 'LOG', level, source, message, t: meta.t, id: meta.id }).catch(() => {});
}

function visibleLogs(): PanelLog[] {
  const onlyErrors = ($opt('logOnlyErrors') as HTMLInputElement | null)?.checked === true;
  return onlyErrors ? panelLogs.filter((e) => e.level === 'warn' || e.level === 'error') : panelLogs;
}

function renderLogs(): void {
  const list = $opt('logList');
  if (!list) return;
  // 台账 P3-1：整表重建必须作废"本帧待追加"队列（与 clearLogs 同一写法）。否则同帧已入队、
  // 还没被 rAF 刷出的条目会在重建后被 appendLogRows 再追加一遍 —— 同一行出现两次、
  // logCount 与可见行数不一致。切筛选/切语言/GET_LOGS 回包重渲都会走到这里。
  logPending = [];
  if (logRaf) {
    // 台账 F7：用排程时记录的取消函数（rAF/setTimeout 的 id 空间不同，不能猜）
    if (logRafCancel) logRafCancel(logRaf);
    logRaf = 0;
    logRafCancel = null;
  }
  const rows = visibleLogs();
  // 独立审查 B7：以前每次渲染都重建全部节点并无条件滚到底 —— 用户想往上翻历史会被每条新
  // 日志拽回底部（新的还在实时追加），刚做的文本选择也被清掉。现在：本来就贴着底部才跟随，
  // 否则保持用户的滚动位置。
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
  const prevScroll = list.scrollTop;      // textContent='' 会把 scrollTop 夹到 0，先记下来
  list.textContent = '';
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    // 过滤后为空 ≠ 没有日志（独立审查 N3：用同一句"暂无日志"会让用户以为日志全丢了）
    const onlyErrors = ($opt('logOnlyErrors') as HTMLInputElement | null)?.checked === true;
    empty.textContent = tSync(currentLang, onlyErrors ? 'logsNoMatch' : 'logsEmpty');
    list.appendChild(empty);
  } else {
    for (const entry of rows) {
      const line = document.createElement('span');
      line.className = 'log-line ' + (entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warn' : '');
      // 与 logbus.formatEntry 同格式（复制出去的内容和屏幕上看到的一致）
      line.textContent = formatEntry(entry as any);
      list.appendChild(line);
    }
  }
  const count = $opt('logCount');
  if (count) count.textContent = tSync(currentLang, 'logsCount').replace('{n}', String(rows.length));
  // 复核 P1-6：`textContent=''` 会把 scrollTop 夹到 0，所以"不贴底"时必须把原位置**写回去**，
  // 否则用户每来一条新日志就被拽到最顶部（比原来的"总被拽到底部"还糟）。
  list.scrollTop = atBottom ? list.scrollHeight : prevScroll;
}

function openLogs(): void {
  logsOpen = true;
  const modal = $opt('logModal');
  if (modal) modal.hidden = false;
  renderLogs();
  // 复核 P1-5：把焦点移进模态，否则 Esc 只是挂在模态上的监听、永远收不到事件
  // （打开后焦点还在触发按钮上，它是模态的兄弟节点）。
  (modal as HTMLElement | null)?.focus?.();
  // 宿主那份才是全量（含 background/offscreen/助手消息），拉过来合并一次。
  // 记下发起时的"清空序号"：期间用户点了清空就丢弃这份响应（独立审查 B9）。
  const gen = logsClearedAt;
  void sendToHost({ type: 'GET_LOGS' }).then((resp: any) => {
    if (gen !== logsClearedAt) return;
    const entries = Array.isArray(resp?.entries) ? resp.entries : [];
    if (entries.length) {
      mergeLogs(entries.slice(-LOG_KEEP));
      renderLogs();
    }
  }).catch(() => {});
}

function closeLogs(): void {
  logsOpen = false;
  const modal = $opt('logModal');
  if (modal) modal.hidden = true;
}

function clearLogs(): void {
  panelLogs = [];
  // 盲审 P1-3：清空必须**原子** —— 当帧已入队、还没被 rAF 刷出去的行也要丢掉，
  // 否则点完"清空"旧行又会冒出来（计数 0 与可见行数矛盾）。
  logPending = [];
  if (logRaf) {
    // 台账 F7：用排程时记录的取消函数（rAF/setTimeout 的 id 空间不同，不能猜）
    if (logRafCancel) logRafCancel(logRaf);
    logRaf = 0;
    logRafCancel = null;
  }
  // 作废在途的 GET_LOGS 响应：否则"打开后立刻清空"时，已经发出、稍后才 resolve 的那份
  // 会把它 mergeLogs 回来（看起来清空没生效、老日志又活了）。独立审查 B9。
  logsClearedAt = Date.now();
  void sendToHost({ type: 'CLEAR_LOGS' }).catch(() => {});
  renderLogs();
}

function copyLogs(): void {
  const rows = visibleLogs();
  const btn = $opt('logCopy');
  if (!rows.length) return;                  // 空列表不该把用户的剪贴板清成空串（独立审查 B6）
  const text = rows.map((e) => formatEntry(e as any)).join('\n');
  const done = () => {
    if (!btn) return;
    const old = btn.textContent;
    btn.textContent = tSync(currentLang, 'logsCopied');
    setTimeout(() => { btn.textContent = old; }, 1200);
  };
  // 退路：选中列表文本让用户自己按 Ctrl+C。**失败也要走这里**——以前 writeText 被拒时
  // 只 `.catch(()=>{})`，用户点「复制全部」毫无反应（注释假设的"file:// 没有 clipboard API"
  // 不成立：file:// 是安全上下文，API 在、但常因权限/焦点 reject）。独立审查 B6。
  const fallback = () => {
    const list = $opt('logList');
    if (list) {
      const range = document.createRange();
      range.selectNodeContents(list);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    }
    done();
  };
  const nav: any = navigator;
  if (nav?.clipboard?.writeText) {
    nav.clipboard.writeText(text).then(done).catch(fallback);
  } else {
    fallback();
  }
}

function wireLogs(): void {
  $opt('btnLogs')?.addEventListener('click', () => (logsOpen ? closeLogs() : openLogs()));
  $opt('logClose')?.addEventListener('click', closeLogs);
  $opt('logClear')?.addEventListener('click', clearLogs);
  $opt('logCopy')?.addEventListener('click', copyLogs);
  $opt('logOnlyErrors')?.addEventListener('change', renderLogs);
  // 点遮罩也能关（与其它模态一致的手感）
  $opt('logModal')?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement)?.id === 'logModal') closeLogs();
  });
  // 独立审查 B8 + 复核 P1-5：Esc 必须挂到 **document** —— 挂在模态元素上时，没有 tabindex
  // 又不 focus 的话事件根本进不来（其它模态都走 document/window 级）。
  document.addEventListener('keydown', (e) => {
    if (logsOpen && (e as KeyboardEvent).key === 'Escape') closeLogs();
  });
  applyLogsLang();
}

function applyLogsLang(): void {
  const set = (id: string, key: string) => {
    const el = $opt(id);
    if (el) el.textContent = tSync(currentLang, key);
  };
  set('btnLogs', 'logsButton');
  const openBtn = $opt('btnLogs');
  if (openBtn) openBtn.setAttribute('title', tSync(currentLang, 'logsButton'));
  set('logTitle', 'logsTitle');
  set('logCopy', 'logsCopy');
  set('logClear', 'logsClear');
  set('logOnlyErrorsLabel', 'logsOnlyErrors');
  const close = $opt('logClose');
  if (close) close.setAttribute('aria-label', tSync(currentLang, 'logsClose'));
  // 复核 P2-10：计数/空态文案是 renderLogs 写进去的，切语言后必须重渲染一次，
  // 否则日志窗停在旧语言直到下一条日志或用户点了筛选。
  if (logsOpen) renderLogs();
}

function log(msg: string, record = true) {
  modelStatus.textContent = msg;
  // 用户要的"所有日志"：状态栏只有一行、下一秒就被覆盖，这里同步送进全局缓冲（background/host），
  // 面板底部那个按钮展开时才看得到全部。
  // record=false 用于**来自宿主**的消息（宿主已经记过一遍）：否则同一条会记两次。
  if (record) recordLog('info', 'panel', msg);
}

// —— 系统音频不支持·模态提示 ——
// 为什么要模态而不是行内小字：点「开始」后 popup 会立刻关闭，行内提示用户根本
// 来不及看（早期版本就是这么写，等于没有反馈）。模态层需要用户动手关掉，能把
// 原因和下一步顶到眼前，且不引入 notifications 权限。
// 「改用麦克风」按钮直接把音源切过去并存盘，用户读到原因的同时就能完成修正。
// 文案填充单独成函数：模态开着时用户切语言（applyLang 重跑）也要跟着刷新，
// 否则卡片停在旧语言，与周围刚变过的界面不一致。
function fillUnsupportedModalText() {
  unsupTitle.textContent = tSync(currentLang, 'notifUnsupportedTitle');
  unsupBody.textContent = tSync(currentLang, 'notifUnsupportedBody');
  unsupSwitch.textContent = tSync(currentLang, 'unsupSwitchMic');
  unsupClose.textContent = tSync(currentLang, 'unsupGotIt');
}

function showUnsupportedModal() {
  fillUnsupportedModalText();
  unsupModal.hidden = false;
  // 焦点给主操作：键盘用户 Tab 一次即可确认，不被遮罩层吞掉焦点
  unsupSwitch.focus();
}

function hideUnsupportedModal() {
  unsupModal.hidden = true;
}

unsupSwitch.onclick = () => {
  // 切到麦克风并落库：与手动改下拉完全等价（走同一条 savePrefs 串行链）
  selSource.value = 'mic';
  savePrefs({ audioSource: 'mic' });
  updateSourceHint();
  hideUnsupportedModal();
};

unsupClose.onclick = hideUnsupportedModal;

// —— 系统音频·选择器前置确认框 ——
// 为什么要有它：浏览器限制 getDisplayMedia 不能只授权音频，必须画面+音频一起勾，
// 很多用户到这一步会因为"要共享我的屏幕？"担心隐私而直接放弃。在弹选择器之前用
// 模态框把三件事讲清楚：①这是浏览器硬性限制；②画面流授权后立刻销毁（只有音频
// 被使用，见 acquireSystemAudioStream）；③选择时必须勾上"同时分享音频"。
// 时序：模态的「打开选择器」按钮本身就是用户手势，选择器从它的 click 链里弹出
// （两端各自的取流路径见 sysPickContinue 的调用方）。
function fillSysPickModalText() {
  sysPickTitle.textContent = tSync(currentLang, 'sysPickTitle');
  sysPickBody.textContent = tSync(currentLang, 'sysPickBody');
  sysPickConfirmBtn.textContent = tSync(currentLang, 'sysPickConfirm');
  sysPickCancelBtn.textContent = tSync(currentLang, 'sysPickCancel');
}

function showSysPickModal() {
  fillSysPickModalText();
  sysPickModal.hidden = false;
  sysPickConfirmBtn.focus();
}

function hideSysPickModal() {
  sysPickModal.hidden = true;
}

// 用户点「打开选择器」：收掉模态、续跑启动流程。继续的动作由调用方注册
// （扩展=重新触发 doStart 走 preAcquireAudio；Web=从本手势内预取屏幕共享流），
// 本模块不知道宿主差异。
let sysPickContinuation: (() => void) | null = null;
sysPickConfirmBtn.onclick = () => {
  hideSysPickModal();
  const go = sysPickContinuation;
  sysPickContinuation = null;
  go?.();
};
sysPickCancelBtn.onclick = () => {
  hideSysPickModal();
  sysPickContinuation = null;
  setStatus('Stopped');
};
// 点遮罩空白处 = 取消（与「不支持」模态同一交互习惯）
sysPickModal.onclick = (e) => {
  if (e.target === sysPickModal) { hideSysPickModal(); sysPickContinuation = null; setStatus('Stopped'); }
};

// 点遮罩空白处关闭（卡片内部点击不冒泡到此：见下方 stopPropagation 处理）
unsupModal.onclick = (e) => {
  if (e.target === unsupModal) hideUnsupportedModal();
};

/**
 * 台账 P8：Esc 关闭**当前最上层**的模态。
 *
 * 以前只有「不支持系统音频」「选择器确认」两处接了 Esc —— 麦克风错误框、助手配对框、
 * 助手离线框打开后，键盘/读屏用户按 Esc 毫无反应，只能 Tab 逐个找按钮（助手离线框的
 * 关闭按钮还在卡片底部，遮罩又把焦点挡在外面）。这里统一按"后打开的在上层"倒序处理：
 * 配对框可能叠在离线框之上（配对提交失败后回到离线框），所以它排前面。
 * 返回 true 表示"这次 Esc 已被某个模态消费"。
 */
function closeTopModal(): boolean {
  if (helperPairModal && !helperPairModal.hidden) {
    // 与「取消」按钮同语义：放弃本次启动，停在停止态（不能静默继续跑一场静音会话）
    helperContinuation = null;
    hideHelperPairModal();
    updateSourceHint();
    setStatus('Stopped');
    return true;
  }
  if (helperOfflineModal && !helperOfflineModal.hidden) { hideHelperOfflineModal(); return true; }
  if (!micErrModal.hidden) { micErrModal.hidden = true; return true; }
  if (!unsupModal.hidden) { hideUnsupportedModal(); return true; }
  if (!sysPickModal.hidden) {
    // Esc 关确认框 = 取消本次启动（与点「取消」按钮同语义）
    hideSysPickModal();
    sysPickContinuation = null;
    setStatus('Stopped');
    return true;
  }
  return false;
}
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeTopModal();
});

const LOCK_SVG_UNLOCKED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8.5 11V7a3.5 3.5 0 0 1 6.5-2"/></svg>';
const LOCK_SVG_LOCKED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 1 1 8 0v4"/></svg>';

// 坑：**不能用 innerHTML 重建子节点**。btnLock 里那个 `<span id="lockLabel">` 被模块顶层的
// `const lockLabel = $('lockLabel')` 持有引用；innerHTML 每次赋值都会把旧的 span 从 DOM 摘掉
// 并造一个新的，于是 lockLabel 变成一个**游离节点**——之后所有 `lockLabel.textContent = ...`
// 都写在看不见的节点上，按钮里的文字永远停在首次渲染的那一版（跟语言切换也会一起失效）。
// 正确做法：SVG 用 innerHTML 换（它没有外部引用），文字只改那个 span 的 textContent。
function updateLockUI() {
  const tr = (key: string) => tSync(currentLang, key);
  const isLocked = locked;
  // 只换图标：先把按钮内容清空，再放进新图标 + **同一个** lockLabel 节点。
  // 这样 lockLabel 的引用始终有效，文字更新与语言切换都落在真实节点上。
  btnLock.replaceChildren();
  btnLock.insertAdjacentHTML('beforeend', isLocked ? LOCK_SVG_UNLOCKED : LOCK_SVG_LOCKED);
  btnLock.appendChild(lockLabel);
  lockLabel.textContent = isLocked ? tr('unlock') : tr('lock');
}


// 音源下拉 → 音源 id。四态统一在这里读，避免各处 if/else 漏掉新音源
// （历史上就踩过：新增音源后某处回退逻辑把它静默降级成了 tab）。
type AudioSourceId = 'tab' | 'system' | 'mic' | 'helper' | 'page';
function readSelectedSource(): AudioSourceId {
  const v = selSource.value;
  if (v === 'mic') return 'mic';
  if (v === 'system') return 'system';
  if (v === 'helper') return 'helper';
  // 坑（用户实测 bug）：漏了 'page' → 选它会被映射成 tab/DEFAULT，既**不持久化**，
  // START 时也按旧音源走。以后新增音源时这里必须同步。
  if (v === 'page') return 'page';
  return HAS_TAB_SOURCE ? 'tab' : DEFAULT_AUDIO_SOURCE;
}

selSource.onchange = () => {
  // 三态原样落库（含不支持平台上的 system）：不静默改写用户的显式选择，
  // 不支持一事由 updateSourceHint 在选中后当面告知。
  const v: AudioSourceId = readSelectedSource();
  // 换了音源就作废"已确认过系统音频说明"：否则用户确认后切走再切回来，
  // 会被当成已确认而直接弹选择器（少了一道说明，也违背"每次重新开始都讲一遍"）。
  pickConfirmPassed = false;
  savePrefs({ audioSource: v });
  // 用户主动选了「桌面助手」：这时候值得全端口扫一遍（助手可能不在默认端口上）
  if (v === 'helper') void detectHelper(true);
  updateSourceHint();
};

// 启动流程本体。抽成函数是为了两处复用：
//   ① 「开始」按钮；
//   ② 模型刚装好后的续跑（扩展自动续跑；Web 版由引导卡上的主按钮调用，那次点击
//      才是浏览器认可的新鲜手势，见 manualRestartAfterModel 的注释）。
//
// —— 系统音频·选择器前置确认：必须排在**任何取流动作之前** ——
// 坑（实测"选择器弹两次、选好的流被打断"的根因）：确认框原先挂在 prepareStart
// **之后**，而 Web 版正是 prepareStart 在用户手势内直接调 getDisplayMedia。于是实际
// 顺序成了：点开始 → 真选择器弹出（用户选好、preStream 到手）→ 走到确认框分支 →
// releasePreStream() 把刚选好的流停掉 → 弹确认框 → 点「打开选择器」→ 又弹一次选择器。
// 现在把确认框提到最前面：弹模态不需要用户手势，用户点「打开选择器」的那一刻才是
// 真正进入启动流程的手势，选择器全程只弹一次。
//
// 标志语义：一旦为 true，后续 doStart 不再重复弹说明，直接进入取流链路。
// 置 true 的唯一来源是确认框的「打开选择器」；在"用户取消/本次启动已受理"两处清掉。
// 中途的 modelPending 早退**刻意保留**它：用户已确认过，下完模型点引导卡上的
// 「开始识别」应当直接弹屏幕选择器，而不是再被问一遍。
let pickConfirmPassed = false;

// 重入保护（台账 U3）：从点「开始」到 setStatus('Running') 之间隔着多个 await
// （宿主 prepareStart、ensureAsrModel、getActiveTabId…），这段时间 btnStart 仍可点。
// 连点会跑出两条并发的启动链路（重复预取音频、重复 START、偶发状态互相覆盖），
// 所以入口处就立一道闸，并用 finally 保证每条早退/异常路径都撤闸。
let starting = false;
async function doStart(): Promise<void> {
  if (starting) return;
  starting = true;
  btnStart.disabled = true;   // 受理期间先置灰；Running/Stopped 的最终态由 setStatus 决定
  try {
    await doStartCore();
  } finally {
    starting = false;
    // 坑：早退路径未必走到 setStatus（如 system 音源的选择器确认框、不支持平台），
    // 只复位开关会让按钮永远禁用。这里按与 setStatus 相同的判据恢复可用态，
    // 绝不在 Running 态把按钮错误启用。
    btnStart.disabled = unsupportedExtensionHost || lastStatus === 'Running';
  }
}

async function doStartCore(): Promise<void> {
  // 手机/平板扩展平台：没有 tabCapture/offscreen，点开始必然失败（且报错看不懂）。
  // 直接给一句可执行的说明（状态栏 + 日志），不再往下走。
  if (unsupportedExtensionHost) {
    log(tSync(currentLang, 'errMobileUnsupported'));
    return;
  }
  const pendingSource: AudioSourceId = readSelectedSource();
  // 桌面助手音源：**没连上就不许开始**（助手没运行/没配对 → 拦在门口，不启动）。
  // 只有「探测到了但未配对」才弹配对模态（配对码换来的设备令牌是助手认这个页面的唯一凭据；
  // 没有令牌，助手的 /ws 反正会拒，不如先问清楚）。用户提交成功后由 continuation 重走 doStart。
  // 位置刻意排在"系统音频·选择器说明"之前：两者互不相干，别让用户先读一遍无关说明。
  if (pendingSource === 'helper') {
    // **无条件重探一次**：助手的状态在面板打开之后可能已经变了（用户刚去窗口点了「启动」或
    // 「暂停」）。用缓存的 helperInfo 判断会形成死循环 —— 提示"请在助手窗口点启动"，用户去点了、
    // 回来再点「开始」，仍然读到旧的 paused=true。Web 版页面常驻，必然复现。
    await detectHelper(true);
    // 坑（独立审查 m6）：探测有代次守卫 —— 若这次探测被"更新的那次探测"取代，它会直接
    // return 且**不回写 helperInfo**，于是明明助手在运行也会弹「没探测到助手」。
    // 这里再给一次机会，仍为空才报错。
    if (!helperInfo) {
      await detectHelper(true);
    }
    // 产品决定（2026-10-05，**用户澄清后修正**）：能不能开始，看的是"**有没有连上助手**"，
    // 不是"有没有声音"。裁决抽成了纯函数 `evaluateHelperGate`（src/helper-gate.ts），
    // 规则原文与回归测试都在那里 —— 改门卫先改它、再跑 `npm test`。
    const action = evaluateHelperGate(helperInfo, !!helperSession);
    if (action === 'offline' || action === 'too_old') {
      // 助手没运行 / 没安装 / 探测不到：不启动，弹说明框 + 下载链接。这条音源完全依赖
      // 助手进程，没连上就点开始只会得到一场纯静音会话 —— 用户实测反馈的原话就是
      // "助手软件都没打开、根本没连接，点开始还能给我启动？"。
      // too_old（协议对不上）必须与"没运行"分开说：老助手的窗口就摆在用户眼前，
      // 说"没运行"是误导（可用性审查 S4）
      showHelperOfflineModal(action);
      setStatus('Stopped');
      log(tSync(currentLang, action === 'too_old' ? 'helperTooOldTitle' : 'helperOfflineLog'));
      return;
    }
    if (action === 'pair') {
      // 连得上但没配对：弹配对框（没有令牌连不上）；配对成功后由 continuation 重走 doStart。
      helperContinuation = () => { void doStart(); };
      showHelperPairModal();
      setStatus('Stopped');
      return;
    }
    hideHelperOfflineModal();   // start：连得上且已配对（暂停与否都不拦，静音降级在后面兜着）
  }
  // 系统音频：先把"浏览器不能单独授权音频、画面流授权后立刻销毁、记得勾上分享音频"
  // 三件事讲清楚，用户点确认后才进入下面的取流链路。
  // 平台不支持系统音频时不弹它——那种情况由下方 SYSTEM_AUDIO_SUPPORTED 门卫弹
  // "无法使用系统音频"，先弹确认框只会让用户白读一遍。
  if (pendingSource === 'system' && SYSTEM_AUDIO_SUPPORTED && !pickConfirmPassed) {
    sysPickContinuation = () => { pickConfirmPassed = true; void doStart(); };
    showSysPickModal();
    return;
  }
  // 台账 W1：Web 版真缺 getDisplayMedia 时，必须在宿主预取音频（prepareStart）**之前**拦下。
  // prepareStart 里会直接调 getDisplayMedia 抛未翻译的 TypeError；而下方按能力判定的
  // "不支持系统音频"模态排在 prepareStart 之后，用户只会先看到一句英文异常。
  // 扩展侧仍走原有时序（先把模型/选择器等问题讲完，再由下方门卫拦），行为不变。
  if (!IS_EXTENSION && pendingSource === 'system' && !SYSTEM_AUDIO_SUPPORTED) {
    pickConfirmPassed = false;
    setStatus('Stopped');
    log(tSync(currentLang, 'sysAudioUnsupported'));
    updateSourceHint();
    showUnsupportedModal();
    return;
  }
  // 加载反馈**从这里就亮起**，早于任何加载/探测动作（用户实测「卡住直到启动、没有任何提示」）。
  // 原因：点「开始」到引擎发 STATUS_TEXT('loadingModel') 之间隔着一段完全静默的窗口——
  // Web 版 prepareStart 里先 HEAD 探测包内模型 + 查 IndexedDB，然后才弹屏幕选择器
  // （弱网下光探测就要数秒）；扩展侧 START 之后还要建 offscreen 文档、等端口握手。
  // 这一整段此前 Hero 停在「已停止/识别中」纹丝不动。引擎稍后的 STATUS_TEXT 只是再确认；
  // 下方每条早退路径都必须经 setStatus('Stopped') 把它清掉（现状已满足，见各路径）。
  setHeroLoading(!IS_EXTENSION ? 'loadingModelWeb' : 'loadingModel');
  // 坑（纯 Web 版）：宿主前置动作必须在**本函数最前面**、任何 await 之前发起。
  // getDisplayMedia / window.open 都要求瞬时用户激活，而下面的 ensureAsrModel()
  // 至少要跨一个 fetch，等它返回时手势早已失效，浏览器会直接拒绝采集。
  let hostExtras: Record<string, any> | void;
  try {
    hostExtras = await hostHooks()?.prepareStart?.(pendingSource);
  } catch (e: any) {
    // 用户在选择器里点了取消：按取消处理，不进识别流程，也不报错
    const cancelled = e?.name === 'NotAllowedError' || e?.name === 'AbortError';
    if (!cancelled) log(`${tSync(currentLang, 'errorPrefix')}`.replace('{m}', String(e?.message || e)));
    setStatus('Stopped');
    // 用户取消了本次启动：清掉确认态，下次点「开始」重新走一遍说明
    pickConfirmPassed = false;
    // 宿主在 prepareStart 里可能已经预开了字幕浮窗：本次启动已夭折，必须让它收回去，
    // 否则屏幕上留着一个空浮窗（用户以为已经在识别了，其实什么都没跑）。
    hostHooks()?.startAborted?.();
    return;
  }
  // 坑：宿主预取的屏幕共享流（hostExtras.preStream）一旦到手就必须有人负责回收。
  // 下面每一条早退路径都得先把它停掉，否则"用户共享了屏幕 → 又取消了模型引导"
  // 会在屏幕上留下一个永不关闭的共享（录制指示灯常亮，用户只能手动点停止共享）。
  // 同一处收口也回收宿主预开/预置的其它副作用（Web 的字幕浮窗），早退路径一律调用它。
  const releasePreStream = () => {
    const s = (hostExtras as any)?.preStream as MediaStream | undefined;
    if (s) s.getTracks().forEach((t) => t.stop());
    hostHooks()?.startAborted?.();
  };
  // 跨源隔离门卫（纯 Web 版）：sherpa 的 wasm 是 pthreads 构建，需要 SharedArrayBuffer，
  // 而 SAB 只在 crossOriginIsolated 下可用。没隔离就点开始，只会得到一句
  // DataCloneError，用户完全无从排查——这里提前拦下并说明补隔离的两条路。
  // 扩展侧恒 false，不受影响（chrome-extension:// 页面豁免该限制）。
  if (preloadNeedIsolation() && !window.crossOriginIsolated) {
    releasePreStream();
    // 本次启动中止：清掉确认态，下次点「开始」重新走一遍说明
    pickConfirmPassed = false;
    setStatus('Stopped');
    log(tSync(currentLang, 'webNoIsolation'));
    return;
  }
  // 宿主明说"显示端开不出来"（纯 Web 版被浏览器的弹窗拦截挡住）：这时起来也是无声会话，
  // 宿主已在说明区写清原因，本次启动就此收尾。要排在模型引导之前——否则用户先被引导去
  // 下载 412MB 模型，下完才发现显示端依然开不出来。
  if ((hostExtras as any)?.displayUnavailable) {
    releasePreStream();
    pickConfirmPassed = false;
    setStatus('Stopped');
    return;
  }
  // nomodel 版门卫：包内无 .data 且未导入过 → 弹窗中窗引导，导入成功自动继续本次启动。
  // 走到 false（用户关掉引导卡）说明本次启动夭折：清掉 doStart 开头亮起的加载态
  if (!(await ensureAsrModel())) { releasePreStream(); pickConfirmPassed = false; setStatus('Stopped'); return; }
  // 坑：宿主明确告知"这次手势已被模型流程吃掉"（纯 Web 版首次安装模型时必然如此：
  // 下载 412MB 耗时以分钟计，用户激活早已过期，此时再去 getDisplayMedia 必被拒绝）。
  // 不装模作样地继续启动，而是走"装好后请用户再点一次"的显式流程：
  // Web 侧会在引导卡上亮出「开始识别」主按钮（那一次点击才是新鲜激活）。
  if ((hostExtras as any)?.modelPending) {
    releasePreStream();
    setStatus('Stopped');
    // 模型引导卡已经在屏幕上，用户看得到下一步做什么，这里不必再写一行会被冲掉的日志
    return;
  }
  const source: AudioSourceId = readSelectedSource();
  // 坑（独立审查指出的极窄窗口）：门卫用的是**点击时**的 pendingSource，而这里重新读了一次
  // 选择器 —— 用户在门卫探测的亚秒级窗口内把下拉切走，就会发出一条**门卫没检过**的
  // helper START（有旧令牌时甚至能连上）。音源变了就中止本次启动，让用户带着新选择
  // 重新点「开始」——门卫会按新音源重跑。
  if (source !== pendingSource) {
    releasePreStream();
    setStatus('Stopped');
    // 与同级中止路径（system 不支持/模型失败等）一致：清掉"已确认过选择器说明"的标志，
    // 否则用户切回 system 再点开始会跳过说明框直接弹选择器。
    pickConfirmPassed = false;
    return;
  }
  // 坑：不支持平台选了 system 时【必须明确拦下并说明】，不能静默降级成 tab——
  // 降级会让用户以为系统音频能用、只是没声音，排查方向完全错。
  if (source === 'system' && !SYSTEM_AUDIO_SUPPORTED) {
    releasePreStream();
    setStatus('Stopped');
    log(tSync(currentLang, 'sysAudioUnsupported'));
    updateSourceHint();
    // 行内提示会随 popup 关闭一起消失，模态层才是用户真正看得见的那一次反馈
    showUnsupportedModal();
    return;
  }
  // 系统音频·选择器前置确认框已在 doStart 最前面处理完（见那里的注释），
  // 走到这里说明用户已确认过，可以直接进入取流/启动。
  // 本次启动已正式受理：清掉确认态，下次点「开始」重新走一遍说明。
  pickConfirmPassed = false;
  // 系统音频/麦克风模式不依赖活动标签页（captureTabId 恒 null，字幕走悬浮窗），跳过 noActiveTab 检查。
  // 坑（用户实测）：'page'（页面媒体直采）**需要目标标签页** —— 落进这个分支 START 就不带
  // tabId，background 必然报「没有可用的目标标签页」（日志实锤）。必须与 'tab' 同路取 tabId。
  if (source !== 'tab' && source !== 'page') {
    // 麦克风授权与采集都发生在悬浮字幕窗（可见页面）：popup 不再碰 getUserMedia——
    // offscreen 文档禁采麦克风、popup 内气泡又不可靠（挂死/被抑制），只有真窗口能弹框。
    // 不传 deviceId：由 Chrome 授权弹窗让用户选设备，浏览器记住所选，后续自动沿用。
    sendToHost({
      type: 'START_RECOGNITION',
      source,
      lang: currentLang, // 会话语言：宿主用它取 i18n 错误文案（扩展侧由 bg 再读 storage）
      overlayVisible: chkOverlay.checked,
      // 桌面助手：把探测/配对得到的 {port, token} 交给宿主
      // （扩展：popup→bg→offscreen 转交；Web：宿主自己也读 storage，这里带上只是同一条协议）
      ...(source === 'helper' && helperSession
        ? { helperPort: helperSession.port, helperToken: helperSession.token }
        : {}),
      ...(hostExtras || {}),
    }).catch(() => {});
    setStatus('Running');
    // 坑（用户实测「加载提示卡住显示不出来」）：模型加载真正开始于宿主侧——扩展是
    // offscreen 文档一建就预热，Web 是引擎收到 START 就开等 wasm；而引擎的
    // STATUS_TEXT('loadingModel') 要等 INIT 穿过"建文档/端口握手"才发得出来，那段窗口里
    // Hero 停在乐观盖章的「识别中」。加载态必须在发送 START 的此刻就地亮出（必须排在
    // setStatus('Running') 之后——setStatus 会清掉加载态），引擎稍后的同名 STATUS_TEXT 只是再确认。
    setHeroLoading(!IS_EXTENSION ? 'loadingModelWeb' : 'loadingModel');
    return;
  }
  const tabId = await getActiveTabId();
  // 没有活动标签页 = 本次启动夭折：清掉 doStart 开头亮起的加载态
  if (!tabId) { releasePreStream(); setStatus('Stopped'); log(tSync(currentLang, 'noActiveTab')); return; }

  sendToHost({
    type: 'START_RECOGNITION',
    tabId,
    source,
    lang: currentLang,
    overlayVisible: chkOverlay.checked,
    ...(hostExtras || {}),
  }).catch(() => {});
  setStatus('Running');
  // 同上：tab 音源的加载态也在发送 START 的此刻亮出，不等引擎的 STATUS_TEXT
  setHeroLoading(!IS_EXTENSION ? 'loadingModelWeb' : 'loadingModel');
}

/**
 * 台账 X11：`role="radiogroup"` + `role="radio"` 的分段控件（翻译方向/时机/来源、
 * 深浅模式、主题色板、叠层外观、面板底色，共 7 组 21 项）只绑了 onclick。
 * ARIA 单选组的约定是**方向键在同组内移动并选中**；不实现的话读屏用户听到
 * "单选按钮组 1/3"，按方向键却毫无反应（只能逐个 Tab + Enter）。
 *
 * 实现要点：
 *   · 方向键/Home/End → 移动焦点并 `click()`：直接复用各组既有的 onclick
 *     （切状态 + savePrefs + 实时推送），不重写任何业务逻辑；
 *   · roving tabindex：初始把 aria-checked="true" 的那项设为 0、其余 -1；
 *     焦点进组时再校正一次。**组里一个都没选中时保持全部默认可 Tab** ——
 *     否则整组会失去 Tab 入口，比不实现更糟。
 */
function wireRadioGroups(): void {
  document.querySelectorAll<HTMLElement>('[role="radiogroup"]').forEach((group) => {
    const items = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
    if (!items.length) return;
    const syncTabIndex = (active: HTMLElement) => {
      for (const el of items) el.tabIndex = el === active ? 0 : -1;
    };
    const checked = items.find((el) => el.getAttribute('aria-checked') === 'true');
    if (checked) syncTabIndex(checked);
    group.addEventListener('focusin', (ev) => {
      const el = ev.target as HTMLElement | null;
      if (el && el.getAttribute('role') === 'radio') syncTabIndex(el);
    });
    group.addEventListener('keydown', (ev) => {
      const idx = items.indexOf(ev.target as HTMLElement);
      if (idx < 0) return;
      let next = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = (idx + 1) % items.length;
      else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = items.length - 1;
      if (next < 0) return;
      ev.preventDefault();          // 方向键不再滚动画布
      const target = items[next];
      target.focus();
      target.click();               // 走各组既有的 onclick（选中 + 落库 + 推送）
    });
  });
}

wireLogs();   // 日志窗（默认关闭；点底部按钮展开）的接线
wireTranslateApi();  // 翻译来源 + OpenAI 兼容 API 表单的接线
wireRadioGroups();   // 分段控件的方向键/roving tabindex（台账 X11）

export function triggerStart(): void { void doStart(); }
btnStart.onclick = () => { void doStart(); };

// 兼容性检测·手动入口（Hero 顶栏盾牌按钮）：随时重开检测弹窗，不受"已读"记忆限制。
// 每次点击都重跑一轮完整检测，给用户当前环境的最新结果。
$('btnCompat').onclick = () => { void openCompatCheck(); };

btnStop.onclick = () => {
  sendToHost({ type: 'STOP_RECOGNITION' }).catch(() => {});
  setStatus('Stopped');
};

// —— ASR 模型缺失引导（nomodel 版安装包）——
// 检测顺序：HEAD 探测包内 .data（full/lite/开发版恒存在）→ IndexedDB 已导入（上传一次
// 后永不再问）→ 都没有才弹窗中窗。Promise 在「导入成功(true)」或「手动关闭(false)」时落定。
const ASR_MODEL_URL = 'https://modelscope.cn/models/hcz1017/easysub-model/resolve/master/sherpa-onnx-wasm-main-asr.data';
const asrModelPanel = $('asrModelPanel') as HTMLDivElement;
const asrModelStatus = $('asrModelStatus');
const btnAsrModelImport = $('btnAsrModelImport') as HTMLButtonElement;
const asrModelPicker = $('asrModelPicker') as HTMLInputElement;
const btnReselectModel = $('btnReselectModel') as HTMLButtonElement;
const btnAsrModelDownload = $('btnAsrModelDownload') as HTMLButtonElement;
const asrProgressWrap = $('asrProgressWrap') as HTMLDivElement;
const asrProgressFill = $('asrProgressFill') as HTMLDivElement;
const asrProgressText = $('asrProgressText');
const asrAltToggle = $('asrAltToggle') as HTMLButtonElement;
const asrAltLinks = $('asrAltLinks') as HTMLDivElement;
let asrPanelResolve: ((ok: boolean) => void) | null = null;
// 与 asrPanelResolve 配套：并发的 ensureAsrModel 复用同一个等待中的 Promise（见那里注释）
let asrPanelPending: Promise<boolean> | null = null;
let asrDlAbort: AbortController | null = null;

function refreshAsrPanelLang() {
  // 打开前按当前语言刷新文案（直链 href 在 HTML 写死，文案走 i18n）
  $('asrModelTitle').textContent = tSync(currentLang, 'asrModelTitle');
  $('asrModelHint').textContent = tSync(currentLang, 'asrModelHint');
  $('asrModelLinkGithub').textContent = tSync(currentLang, 'asrModelGithub');
  $('asrModelLinkGitee').textContent = tSync(currentLang, 'asrModelGitee');
  $('asrModelLinkModelScope').textContent = tSync(currentLang, 'asrModelModelScope');
  $('asrModelImportLabel').textContent = tSync(currentLang, 'asrModelImportBtn');
  $('asrAltToggle').textContent =
    (asrAltLinks.classList.contains('open') ? '▲ ' : '▼ ') + tSync(currentLang, 'asrModelAltToggle');
  if (!btnAsrModelDownload.disabled) {
    $('asrModelDownloadLabel').textContent = tSync(currentLang, 'asrModelDownloadBtn');
  }
  const readyRow = $opt('asrReadyRow');
  if (readyRow) {
    $opt('asrReadyHint')!.textContent = tSync(currentLang, 'asrModelReadyHint');
    $opt('asrModelStartNowLabel')!.textContent = tSync(currentLang, 'asrModelStartNow');
  }
}

// 遮罩的显隐只跟着引导卡的可见性走。扩展侧没有 #asrBackdrop（模板里是 Web 也不载入？
// 不——它在共享 ui-body 里，扩展也有该节点），所以这里按 modelGuideStyle 判定，
// 扩展恒为 panel 风格，遮罩永不显示。
function setAsrBackdrop(visible: boolean) {
  const bd = $opt('asrBackdrop');
  if (!bd) return;
  bd.hidden = !(visible && hostHooks()?.modelGuideStyle === 'modal');
}

// 模型就绪态的卡片内容：隐藏下载/导入区，露出"再点一次开始"的主按钮。
// 只有声明了 manualRestartAfterModel 的宿主（Web）需要这一步；扩展走 settleAsrPanel(true)
// 直接关面板并自动续跑，看不到这个状态。
// reload=true 是另一种结局：刚导入的模型本页换不掉（wasm 运行时已把旧的读进文件系统），
// 此时**不能**给「开始识别」按钮——点了只会静默用旧模型跑，比不给按钮更糟。
function showAsrReadyState(reload = false) {
  const readyRow = $opt('asrReadyRow');
  if (!readyRow) return;
  asrReloadPending = reload;
  // 就绪提示要跟音源走：系统音频那句说的是"在屏幕选择器里勾选分享音频"，麦克风用户
  // 看到的就是完全无关的指引。按用户当时选的音源给对应的下一步。
  const readyKey = selSource.value === 'mic' ? 'asrModelReadyHintMic' : 'asrModelReadyHint';
  $opt('asrReadyHint')!.textContent = tSync(currentLang, reload ? 'asrModelReloadHint' : readyKey);
  $opt('asrModelStartNowLabel')!.textContent = tSync(currentLang, reload ? 'asrModelReloadBtn' : 'asrModelStartNow');
  $('asrModelTitle').textContent = tSync(currentLang, reload ? 'asrModelReloadTitle' : 'asrModelReadyTitle');
  // 坑：缺模型态的 hint（"当前安装包未内置模型，点击下方按钮下载…"）在就绪态下
  // 与标题自相矛盾——用户会以为下载没成功。就绪态只保留 readyRow 里的说明。
  $('asrModelHint').hidden = true;
  btnAsrModelDownload.hidden = true;
  asrProgressWrap.hidden = true;
  ($('asrDlWarn') as HTMLElement).hidden = true;
  asrAltToggle.hidden = true;
  asrAltLinks.classList.remove('open');
  asrAltLinks.hidden = true;
  asrModelStatus.textContent = '';
  readyRow.hidden = false;
}

function openAsrModelPanel() {
  refreshAsrPanelLang();
  asrModelStatus.textContent = '';
  resetAsrDownloadUi();
  // 复位"就绪态"的隐藏项：重新选择模型时下载/导入区必须回来（上次走到 ready 态时被藏了）
  asrReloadPending = false;
  const readyRow = $opt('asrReadyRow');
  if (readyRow) readyRow.hidden = true;
  const startNow = $opt('btnAsrModelStartNow') as HTMLElement | null;
  if (startNow) startNow.hidden = false;
  $('asrModelHint').hidden = false;
  btnAsrModelDownload.hidden = false;
  asrAltToggle.hidden = false;
  asrAltLinks.hidden = false;
  // 呈现方式由宿主定：扩展=面板内浮层（窗口太小，浮层已足够），Web=带遮罩的模态大卡。
  // 只切一个 class，DOM 与逻辑两端完全共用。
  const modal = hostHooks()?.modelGuideStyle === 'modal';
  asrModelPanel.classList.toggle('guide-modal', modal);
  asrModelPanel.hidden = false;
  setAsrBackdrop(true);
}

function resetAsrDownloadUi() {
  btnAsrModelDownload.disabled = false;
  $('asrModelDownloadLabel').textContent = tSync(currentLang, 'asrModelDownloadBtn');
  asrProgressWrap.hidden = true;
  asrProgressFill.style.width = '0%';
  asrProgressText.textContent = '';
  ($('asrDlWarn') as HTMLElement).hidden = true;
}

// 只探测不弹窗：宿主在"取音频前"要先知道模型在不在（见 web/panel.ts 的 prepareStart）。
// 放在 ensureAsrModel 之前是为了让两条路径共用同一套判定，避免"探测说有一处、
// 引导说没有"这种自相矛盾。
// 判定与引擎的注入门卫同口径（`'absent'` 才算缺）。扩展侧该探测恒为 present/absent
// （等价于 master 的 `res.ok`），不会因探测异常把包内自带模型的 full/lite 版判成缺模型；
// Web 托管侧才可能出现 unknown，那按"有"处理（宁可让它去报真实错误，也比把能跑的包锁死强）。
export async function isAsrModelReady(): Promise<boolean> {
  if ((await probeBundledResource(ASR_DATA_PATH)) !== 'absent') return true;
  try {
    const blob = await getModelFile(ASR_DB_KEY);
    return !!(blob && blob.size > 0);
  } catch { return false; } // 库损坏视为未导入
}

async function ensureAsrModel(): Promise<boolean> {
  if (await isAsrModelReady()) return true;
  // 坑：并发的两次 doStart（用户连点「开始」）会先后走到这里，若各自 new 一个 Promise
  // 覆盖 asrPanelResolve，先来的那个 await 永远不落定——它的 prepareStart 已经预取了
  // 屏幕共享流，于是那次的流永远没人回收（共享指示灯常亮）。复用同一个 pending Promise。
  // 卡片也只在首次打开：重复 openAsrModelPanel 会把下载 UI 复位（清进度、重新启用按钮），
  // 用户在下载途中再点一次「开始」就会把正在跑的下载界面清掉。
  if (!asrPanelPending) {
    openAsrModelPanel();
    asrPanelPending = new Promise<boolean>(resolve => { asrPanelResolve = resolve; });
  }
  return asrPanelPending;
}

function settleAsrPanel(ok: boolean) {
  // 纯 Web 版的"就绪态"：模型已装好，但**不能自动续跑**——首次下载 412MB 耗以分钟计，
  // 点「开始」时那次手势早已过期，此时再去 getDisplayMedia 必被浏览器拒绝，用户看到的
  // 就是"下好了却卡住、必须重来一次"。改成把"再点一次"做成卡片上的主按钮：
  // 用户点它的那一刻才是有效手势，采集与开窗都能正常完成。
  if (ok && hostHooks()?.manualRestartAfterModel) {
    btnReselectModel.hidden = false;
    // 本次导入的模型本页换不掉（wasm 运行时已定型）→ 明说需要刷新，且不给开始按钮
    showAsrReadyState(!!hostHooks()?.modelNeedsReload?.());
    // 让被拦下的那次 doStart 就此收尾（它已把预取的流回收掉），不要再自动启动。
    if (asrPanelResolve) { asrPanelResolve(false); asrPanelResolve = null; }
    asrPanelPending = null;
    return;
  }
  asrModelPanel.hidden = true;
  setAsrBackdrop(false);
  if (ok) btnReselectModel.hidden = false; // 导入成功 → 显示重新选择按钮
  if (asrPanelResolve) { asrPanelResolve(ok); asrPanelResolve = null; }
  asrPanelPending = null;
}

// 就绪态里的主按钮：正常情况下是「开始识别」（那一次点击才是浏览器认可的新鲜手势）；
// 需要刷新页面时（本页换不掉刚导入的识别模型）同一位置变成「刷新页面」——
// 与其不给按钮、让用户自己找刷新，不如把这个动作直接放在他正在看的地方。
$opt('btnAsrModelStartNow')?.addEventListener('click', () => {
  if (asrReloadPending) { location.reload(); return; }
  asrModelPanel.hidden = true;
  setAsrBackdrop(false);
  const readyRow = $opt('asrReadyRow');
  if (readyRow) readyRow.hidden = true;
  triggerStart();
});
$('btnAsrModelClose').onclick = () => { asrDlAbort?.abort(); settleAsrPanel(false); };

// —— 一键下载：popup 直连 ModelScope 流式下载 → IndexedDB ——
// host_permissions 已含 <all_urls>，不新增权限；扩展页 fetch 不受目标站 CORS 限制。
asrAltToggle.onclick = () => {
  const open = asrAltLinks.classList.toggle('open');
  asrAltToggle.textContent = (open ? '▲ ' : '▼ ') + tSync(currentLang, 'asrModelAltToggle');
};

function fmtMB(bytes: number) { return (bytes / 1024 / 1024).toFixed(1) + ' MB'; }

btnAsrModelDownload.onclick = async () => {
  btnAsrModelDownload.disabled = true;
  $('asrModelDownloadLabel').textContent = tSync(currentLang, 'asrModelDownloading');
  asrProgressWrap.hidden = false;
  asrProgressFill.style.width = '0%';
  // 下载全程跑在 popup 里：窗口一关 fetch 即断且无断点续传，先亮出保窗提醒
  $('asrDlWarn').textContent = tSync(currentLang, 'asrModelDlKeepOpen');
  ($('asrDlWarn') as HTMLElement).hidden = false;
  asrModelStatus.textContent = '';
  asrDlAbort = new AbortController();
  try {
    const res = await fetch(ASR_MODEL_URL, { signal: asrDlAbort.signal });
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const total = Number(res.headers.get('Content-Length')) || 0;
    const reader = res.body.getReader();
    const chunks: BlobPart[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.byteLength;
      // 进度：有 Content-Length 走百分比，没有退化为已下载 MB 数
      if (total > 0) {
        const pct = Math.min(100, Math.round((received / total) * 100));
        asrProgressFill.style.width = pct + '%';
        asrProgressText.textContent = pct + '% · ' + fmtMB(received) + ' / ' + fmtMB(total);
      } else {
        asrProgressFill.style.width = '50%';
        asrProgressText.textContent = fmtMB(received);
      }
    }
    // 坑：完整性校验必须在落库前做。旧实现只看 res.ok——截断的响应（中途断连）或
    // 代理错误页会被存成几百 MB 垃圾条目，之后每次启动在 offscreen 撞 30s 超时，
    // 且坏条目不会自愈（导入路径的 100MB 下限校验这里原本是缺的）。
    if (total > 0 && received < total) {
      throw new Error(`下载不完整 ${fmtMB(received)} / ${fmtMB(total)}`);
    }
    if (received < 100 * 1024 * 1024) {
      throw new Error(`文件过小（${fmtMB(received)}），不是有效的模型文件`);
    }
    asrModelStatus.textContent = tSync(currentLang, 'asrModelDownloadDone');
    // 直接存 Blob（IndexedDB 原生支持），避免再拷贝一份 412MB
    await saveModelBlob(ASR_DB_KEY, new Blob(chunks));
    requestPersistentStorage();
    asrModelStatus.textContent = tSync(currentLang, 'asrModelImported');
    hostHooks()?.onModelReady?.();
    settleAsrPanel(true); // 自动继续被拦下的启动
  } catch (e: any) {
    if (e?.name === 'AbortError') return; // 关闭面板触发的取消：静默复位即可
    asrProgressWrap.hidden = true;
    asrModelStatus.textContent = tSync(currentLang, 'asrModelDownloadErr');
  } finally {
    asrDlAbort = null;
    if (!asrModelPanel.hidden) resetAsrDownloadUi();
  }
};

btnAsrModelImport.onclick = () => asrModelPicker.click();

asrModelPicker.onchange = async () => {
  const f = asrModelPicker.files?.[0];
  asrModelPicker.value = '';
  if (!f) return;
  // 宽松校验：emscripten 加载器按 .data 提取文件系统映像，只能接受同格式单文件
  if (!f.name.endsWith('.data') || f.size < 100 * 1024 * 1024) {
    asrModelStatus.textContent = tSync(currentLang, 'asrModelError');
    return;
  }
  asrModelStatus.textContent = tSync(currentLang, 'asrModelImporting');
  try {
    // 直接存 File（IndexedDB 原生支持 Blob），避免 412MB arrayBuffer 拷贝
    await saveModelBlob(ASR_DB_KEY, f);
    requestPersistentStorage();
    asrModelStatus.textContent = tSync(currentLang, 'asrModelImported');
    hostHooks()?.onModelReady?.();
    settleAsrPanel(true); // 导入成功：关面板并自动继续被拦下的启动
  } catch (e: any) {
    log(tSync(currentLang, 'errorPrefix').replace('{m}', String(e?.message || e)));
  }
};

chkOverlay.onchange = () => {
  const visible = chkOverlay.checked;
  // 坑：无论会话是否运行都要持久化——此前只在 bg 有 captureTabId 时才转发生效，
  // 未启动会话时切换是静默无效的，且重开 popup 后勾选态丢失。
  // 写入 tmspeech_prefs.overlayVisible 后，下次 START 时随 msg.overlayVisible 生效。
  savedOverlayVisible = visible;
  savePrefs({ overlayVisible: visible });
  sendToHost({ type: 'OVERLAY_TOGGLE', visible }).catch(() => {});
  // 可见反馈：运行中切换由 OVERLAY_TOGGLE 链路即时生效，无需提示；
  // 未启动会话时明确告知"已保存、下次开始识别时生效"，不再静默。
  if (lastStatus !== 'Running') {
    log(tSync(currentLang, 'overlaySavedOffline'));
  }
};

chkPunct.onchange = () => {
  const val = chkPunct.checked;
  // Web 版 localStorage 写失败现在会 reject（见 platform.ts U8）：这里只影响"记住开关"，
  // 不能变成未处理的 rejection 打断后续 SET_PUNCT
  storage.set({ tmspeech_use_punct: val }).catch(() => {});
  sendToHost({ type: 'SET_PUNCT', enabled: val }).catch(() => {});
};

btnResetOverlay.onclick = () => {
  sendToHost({ type: 'RESET_OVERLAY_POSITION' }).catch(() => {});
};

btnLock.onclick = () => {
  locked = !locked;
  sendToHost({ type: 'LOCK_TOGGLE', locked }).catch(() => {});
  updateLockUI();
};

btnLang.onclick = async () => {
  const newLang = currentLang === 'zh_CN' ? 'en' : 'zh_CN';
  // 语言记忆写失败（Web 隐私模式/配额）不该让界面停在旧语言：切换本身仍要生效
  await setLang(newLang).catch(() => {});
  await applyLang();
};

async function loadTranscript() {
  const gen = ++transcriptLoadGen;
  const r = await storage.get(TRANSCRIPT_KEY);
  // 台账 P2：装载期间用户点了「清空」—— 这份快照已作废，丢弃（否则清空后旧内容又被读回）
  if (gen !== transcriptLoadGen) return;
  // 坑：legacy 纯字符串与新版 {text,ts} 可能混存，读取必须懒归一化（同 bg 逻辑），
  // 否则老用户升级后首次打开 popup 就在渲染层炸 undefined
  const loaded: TranscriptEntry[] = ((r[TRANSCRIPT_KEY] as unknown[]) || []).map(e => {
    if (typeof e === 'string') return { text: e, ts: 0 };
    const o = e as any;
    return {
      text: String(o?.text ?? ''),
      ts: Number(o?.ts) || 0,
      tr: typeof o?.tr === 'string' && o.tr ? o.tr : undefined,
      seq: Number(o?.seq) > 0 ? Number(o.seq) : undefined,
    };
  });
  // 坑：从存储装载的都是**历史会话**的条目，它们带的 seq 对新会话毫无意义（seq 是会话内
  // 从 1 起的句号，两场会话必然撞号）。装载时一律抹掉，让"按 seq 精确配对"只在本场条目里
  // 生效——否则本场第一句的译文可能挂到上一场同号的句子上。
  // maxSeqSeen 保持 0（不是回填历史最大值）：回填的话，本场前几句会满足 seq <= maxSeqSeen
  // 而被误判成"会话重启回绕"，把本场条目的 seq 一起抹掉，反而造成译文错位。
  loaded.forEach(e => { delete e.seq; });
  // 台账 P2：把装载期间宿主推来的句子合并回来 —— 宿主也在并行落库，同一句可能"既在快照里、
  // 又在 pending 里"，所以有时标按 ts 去重、无时标按文本去重。pending 的条目**保留 seq**
  //（本场译文要按它配对；只有历史条目才抹 seq，见上）。
  const keyOf = (e: TranscriptEntry) => (e.ts > 0 ? 'ts:' + e.ts : 'text:' + e.text);
  const seen = new Set(loaded.map(keyOf));
  for (const e of pendingTranscript) {
    const key = keyOf(e);
    if (seen.has(key)) {
      // 这句已经落库了：装载时按"历史条目"抹掉了 seq，但它其实是本场的句子 ——
      // 把 pending 里的 seq 补回去，否则它的定稿译文会走"末条无译文"兜底而可能挂错句。
      const hit = loaded.find(x => keyOf(x) === key);
      if (hit && e.seq) hit.seq = e.seq;
      continue;
    }
    seen.add(key);
    loaded.push(e);
  }
  pendingTranscript.length = 0;
  if (loaded.length > TRANSCRIPT_MAX) loaded.splice(0, loaded.length - TRANSCRIPT_MAX);
  transcriptEntries = loaded;
  transcriptLoaded = true;
  renderTranscript();
}


function renderTranscript() {
  const q = searchInput.value.trim().toLowerCase();
  // 坑：整表重建后无条件 scrollTop=scrollHeight 会把正在向上回看历史的用户每来一句
  // 就拽回底部。与日志窗（renderLogs）对齐：只有原本就在底部时才跟随新内容。
  const atBottom = transcriptBox.scrollHeight - transcriptBox.scrollTop - transcriptBox.clientHeight < 24;
  const prevScrollTop = transcriptBox.scrollTop;
  if (transcriptEntries.length === 0) {
    searchCount.textContent = '';
    // 空态：内联 SVG 图标 + 主句 + 双语提示语，垂直居中（样式见 .transcript-empty）
    transcriptBox.innerHTML = `<div class="transcript-empty" id="transcriptEmpty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      <span>${tSync(currentLang, 'transcriptEmpty')}</span>
      <small>${tSync(currentLang, 'transcriptHint')}</small></div>`;
    return;
  }
  if (!q) {
    // 无搜索词：原样全量渲染（清空搜索框后 DOM 完全复原走这里）
    searchCount.textContent = '';
    transcriptBox.innerHTML = transcriptEntries.map(t =>
      `<div class="transcript-entry">${renderEntryHtml(t)}</div>`
    ).join('');
    // innerHTML 重建会把 scrollTop 归零：贴底时跟随新句，否则恢复用户刚才的阅读位置
    // （只判断"是否贴底"而不恢复位置，会把正在回看历史的用户从底部直接弹到顶部）。
    transcriptBox.scrollTop = atBottom ? transcriptBox.scrollHeight : prevScrollTop;
    return;
  }
  // 搜索态：纯内存过滤（数组 ≤1000 条），input 直接重渲，无防抖/无新常驻开销
  const hits = transcriptEntries.filter(t => t.text.toLowerCase().includes(q));
  // 命中计数必须与列表同源：以前只在 input 事件里算，运行中新句到达后列表变了、
  // 计数却停在旧值（"命中数"这条卖点在会话进行中不可信）。统一在这里算。
  searchCount.textContent = tSync(currentLang, 'searchHits').replace('{n}', String(hits.length));
  if (hits.length === 0) {
    transcriptBox.innerHTML = `<div class="transcript-empty">${tSync(currentLang, 'searchNoMatch')}</div>`;
    return;
  }
  transcriptBox.innerHTML = hits.map(t =>
    `<div class="transcript-entry">${renderEntryHtml(t, q)}</div>`
  ).join('');
}

// 单条渲染：时间戳（相对本会话第一条带时标条目的 [mm:ss] 偏移）+ 正文 +（开关开启时的）译文
function renderEntryHtml(entry: TranscriptEntry, q?: string): string {
  // 台账：零点优先用本会话 startedAt（旧实现取"跨会话全量历史最早 ts"，重启会话后
  // 新句子会出现 [980:12] 这类巨大偏移）。没有 startedAt 时回退旧逻辑。
  // 选择方案 a：会话零点生效时，零点之前的旧会话条目**不显示时标**（视觉更干净，
  // 也不会出现负偏移）——文案已同步更新。
  const origin = sessionTsOrigin > 0
    ? sessionTsOrigin
    : (transcriptEntries.find(t => t.ts > 0)?.ts || 0);
  let html = '';
  if (chkShowTs.checked && entry.ts > 0 && origin > 0 && entry.ts >= origin) {
    const sec = Math.max(0, Math.round((entry.ts - origin) / 1000));
    // 台账 F3：纯历史浏览的回退零点下会出现巨大偏移，超过 60 分钟就不显示时标。
    // 本次会话有 startedAt 时，大偏移就是真实会话时长（如 1 小时以上），有信息量，照常显示。
    if (sec <= MAX_TS_OFFSET_SEC || sessionTsOrigin > 0) {
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = String(sec % 60).padStart(2, '0');
      html += `<span class="entry-ts">[${mm}:${ss}]</span> `;
    }
  }
  html += (q ? highlightEntry(entry.text, q) : escapeHtml(entry.text));
  // 译文：独立一行小字（蓝灰），由历史设置开关控制显隐
  if (chkTranscriptTr.checked && entry.tr) {
    html += `<div class="entry-tr">${escapeHtml(entry.tr)}</div>`;
  }
  return html;
}

// 坑：高亮必须"按原文切分、逐段转义后再拼 <mark>"——若先整体 escapeHtml 再替换
// 原始查询词，查询含 &/</> 时会与已转义实体错位，产生错误高亮甚至注入点
function highlightEntry(text: string, q: string): string {
  const lower = text.toLowerCase();
  // 坑：某些字符（İ 等）转小写后长度会变，lower 的下标与原文不再一一对应，
  // 按它切分会切错位置甚至拆开代理对。长度不一致就放弃高亮，只做转义（显示正确优先）。
  if (lower.length !== text.length) return escapeHtml(text);
  let out = '';
  let last = 0;
  while (true) {
    const i = lower.indexOf(q, last);
    if (i < 0) break;
    out += escapeHtml(text.slice(last, i)) + '<mark>' + escapeHtml(text.slice(i, i + q.length)) + '</mark>';
    last = i + q.length;
  }
  return out + escapeHtml(text.slice(last));
}

// —— 搜索框交互：仅 input 事件触发重渲；命中计数由 renderTranscript 统一维护 ——
searchInput.oninput = () => {
  btnSearchClear.style.display = searchInput.value ? 'flex' : 'none';
  renderTranscript();
};

btnSearchClear.onclick = () => {
  searchInput.value = '';
  searchCount.textContent = '';
  btnSearchClear.style.display = 'none';
  renderTranscript();
  searchInput.focus();
};

btnCopy.onclick = async () => {
  // 复制只拼纯文本，不带时间戳（时标仅用于屏上回看）；
  // 勾选"历史字幕显示翻译"时顺带把译文跟在其原句后一行
  const lines = transcriptEntries.map(t => chkTranscriptTr.checked && t.tr ? `${t.text}\n${t.tr}` : t.text);
  const text = lines.join('\n');
  if (!text) return;
  const label = $('copyLabel');
  const orig = label.textContent!;
  try {
    await navigator.clipboard.writeText(text);
    label.textContent = tSync(currentLang, 'copied');
  } catch {
    // 剪贴板不可用（非安全上下文/权限被拒）：按钮文字不动即"没复制成"，不弹错
  }
  setTimeout(() => { label.textContent = orig; }, 1200);
};

btnClear.onclick = () => {
  // 台账 P2：作废在途的 loadTranscript（否则清空后那份旧快照会把内容读回来），并丢掉
  // 还没合并的 pending 推送 —— 与日志窗"清空即原子"同一套处理。
  transcriptLoadGen++;
  transcriptLoaded = true;
  pendingTranscript.length = 0;
  transcriptEntries = [];
  // 台账：清空历史 = 没有任何时间轴，零点一并归零（下次会话 / 新的历史首条重新建立）
  sessionTsOrigin = 0;
  // 走 transcript-store 的串行队列：直接 storage.remove 会与 bg/宿主正在排队的
  // appendTranscript（get→push→set）交错——remove 落在读之后写之前，那一句就被写回来了，
  // 表现为"清空后凭空冒出一句"。入队消除这个竞态。
  clearTranscript();
  // 清空记录时一并复位搜索框——否则残留的搜索词让空态显示成"没有匹配的字幕"，误导用户
  searchInput.value = '';
  searchCount.textContent = '';
  btnSearchClear.style.display = 'none';
  renderTranscript();
};

function sendEndpoint() {
  const r1 = parseInt(endpointRule1.value) / 10;
  const r2 = parseInt(endpointRule2.value) / 10;
  const r3 = parseInt(endpointRule3.value);
  savePrefs({ endpointRule1: r1, endpointRule2: r2, endpointRule3: r3 });
  sendToHost({ type: 'SET_ENDPOINT', rule1: r1, rule2: r2, rule3: r3 }).catch(() => {});
}

endpointRule1.oninput = () => { endpointVal1.textContent = (parseInt(endpointRule1.value) / 10).toFixed(1) + 's'; sendEndpoint(); };
endpointRule2.oninput = () => { endpointVal2.textContent = (parseInt(endpointRule2.value) / 10).toFixed(1) + 's'; sendEndpoint(); };
endpointRule3.oninput = () => { endpointVal3.textContent = endpointRule3.value + 's'; sendEndpoint(); };

const ENDPOINT_DEFAULTS = { endpointRule1: 0.8, endpointRule2: 0.6, endpointRule3: 15 };
$('btnResetEndpoint').onclick = () => {
  endpointRule1.value = String(Math.round(ENDPOINT_DEFAULTS.endpointRule1 * 10));
  endpointVal1.textContent = ENDPOINT_DEFAULTS.endpointRule1.toFixed(1) + 's';
  endpointRule2.value = String(Math.round(ENDPOINT_DEFAULTS.endpointRule2 * 10));
  endpointVal2.textContent = ENDPOINT_DEFAULTS.endpointRule2.toFixed(1) + 's';
  endpointRule3.value = String(ENDPOINT_DEFAULTS.endpointRule3);
  endpointVal3.textContent = ENDPOINT_DEFAULTS.endpointRule3 + 's';
  initRangeFills(); // 程序化赋值不触发 input 事件，填充色需手动刷新
  sendEndpoint();
};

chkShowPrev.onchange = () => {
  savePrefs({ showPrev: chkShowPrev.checked });
  sendToHost({ type: 'SET_PREV_OPTS', showPrev: chkShowPrev.checked, prevOpacity: parseInt(prevOpacitySlider.value) }).catch(() => {});
};

prevOpacitySlider.oninput = () => {
  const v = parseInt(prevOpacitySlider.value);
  prevOpacityLabel.textContent = String(v);
  savePrefs({ prevOpacity: v });
  sendToHost({ type: 'SET_PREV_OPTS', showPrev: chkShowPrev.checked, prevOpacity: v }).catch(() => {});
};

fontSizeSlider.oninput = () => {
  fontSizeLabel.textContent = fontSizeSlider.value;
  const size = parseInt(fontSizeSlider.value);
  sendToHost({ type: 'SET_FONT_SIZE', fontSize: size }).catch(() => {});
  savePrefs({ fontSize: size });
};

/** 悬浮字幕窗的 A+/A− 改了字号后，把面板滑块与读数对齐（台账 U1）。
 *  更新逻辑只此一份：Web 版由 web/panel.ts 的跨窗口通道回调直接调用；
 *  扩展版由本页 onMessageFromHost 的 SET_FONT_SIZE 分支处理。
 *  注意：扩展侧要生效还依赖 bg 把 SET_FONT_SIZE 也转给 popup（当前 bg 只发显示端，
 *  不在本任务可改范围内），否则面板重开后由 loadPrefs 读回、打开期间滑块仍会滞后。 */
export function syncFontSizeFromHost(size: number): void {
  if (!Number.isFinite(size)) return;
  const v = Math.round(Math.min(72, Math.max(18, size)));
  // 用户正在拖这根滑块时不抢：它自己会写回偏好，外部值只会让滑块倒跳
  if (document.activeElement === fontSizeSlider) return;
  fontSizeSlider.value = String(v);
  fontSizeLabel.textContent = String(v);
  updateRangeFill(fontSizeSlider);
}

// —— 滑杆填充：已选区间染 accent 色，仅 init/input 时重算，无定时器/无轮询 ——
function updateRangeFill(el: HTMLInputElement) {
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const p = ((parseFloat(el.value) - min) / (max - min)) * 100;
  // 坑：Webkit 无法按 value 动态给 range 轨道着色（-webkit-slider-runnable-track
  // 不接受动态进度），只能内联 linear-gradient 双色硬断点模拟填充；
  // 百分比 toFixed(2) 消浮点尾巴，避免断点处出现 1px 锯齿
  el.style.background = `linear-gradient(to right, var(--accent) ${p.toFixed(2)}%, var(--border) ${p.toFixed(2)}%)`;
}
function initRangeFills() {
  document.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(updateRangeFill);
}
// addEventListener 与上方 .oninput 赋值互不覆盖，两个监听都会触发
document.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach(el => {
  el.addEventListener('input', () => updateRangeFill(el));
});
initRangeFills(); // 先按 HTML 默认值兜底；storage 异步读回后再刷一次真实值

// 坑：bg 的 FORWARD_TO_CONTENT 处理器只转发 msg.payload 给 content，
// PREFS_PATCH 必须整体放进 payload；字段名是 popup↔content 的显示契约
// （content 端由 auditor-ui 并行实现），勿改键名，否则运行中切换静默失效
chkLookback.onchange = () => {
  savePrefs({ lookbackEnabled: chkLookback.checked });
  sendToHost({
    type: 'FORWARD_TO_CONTENT',
    payload: { type: 'PREFS_PATCH', lookbackEnabled: chkLookback.checked },
  }).catch(() => {});
};

chkLatency.onchange = () => {
  savePrefs({ latencyIndicatorEnabled: chkLatency.checked });
  sendToHost({
    type: 'FORWARD_TO_CONTENT',
    payload: { type: 'PREFS_PATCH', latencyIndicatorEnabled: chkLatency.checked },
  }).catch(() => {});
};

// —— 实时翻译（离线自带模型）：方向选择 / 模型选择 / 下载指引 ——
const TRANSLATE_DIRS = ['auto', 'zh-en', 'en-zh'];

function applyTranslateDir(dir: string) {
  document.querySelectorAll<HTMLButtonElement>('#translateDirRow .seg').forEach(b => {
    const on = b.dataset.dir === dir;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll<HTMLButtonElement>('#translateDirRow .seg').forEach(b => {
  b.onclick = () => {
    const d = b.dataset.dir!;
    applyTranslateDir(d);
    savePrefs({ translationDirection: d });
    pushTranslateLive();
  };
});

// —— 翻译时机：stream=实时跟句（中间态重译；**上一句回来才发下一句**，不做固定节流）｜final=仅定稿（句完才翻） ——
function applyTranslateTiming(timing: string) {
  document.querySelectorAll<HTMLButtonElement>('#translateTimingRow .seg').forEach(b => {
    const on = b.dataset.timing === timing;
    b.classList.toggle('active', on);
    b.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll<HTMLButtonElement>('#translateTimingRow .seg').forEach(b => {
  b.onclick = () => {
    const t = b.dataset.timing!;
    applyTranslateTiming(t);
    savePrefs({ translationTiming: t });
    pushTranslateLive();
  };
});

// 运行中改实时翻译设置：只有会话在跑时才需要通知宿主（空闲时改的就是"下次生效"，
// 由 START 时的配置回源读取）。不通知的话运行中改开关/方向/时机是完全静默无效的
// ——用户会以为功能坏了（实测反馈过"网页版翻译用不了"）。
//: 当前翻译来源的声明在**文件顶部元素声明区**（必须早于预加载偏好那段的使用点，否则 TDZ）。
//: 它是状态变量、不从 DOM class 反推 —— 见 applyBgMode 注释里那个"全局 .seg 选择器"真 bug。

/** 当前选中的翻译来源。**读状态变量而不是 DOM class** —— 上面那个全局 `.seg` bug 正是
 *  因为"按 class 判断"才让选 API 永远失效；状态量不会再被别的控件污染。 */
function activeTranslateSource(): 'builtin' | 'api' {
  return translateSource === 'api' ? 'api' : 'builtin';
}

/** 切来源：写状态 + 显示/隐藏 API 表单，并同步内置模型相关的入口（选 API 时它们没有意义）。 */
function applyTranslateSource(src: 'builtin' | 'api') {
  translateSource = src === 'api' ? 'api' : 'builtin';
  for (const btn of Array.from(document.querySelectorAll('#translateSourceRow .seg'))) {
    const el = btn as HTMLElement;
    const on = el.dataset.source === translateSource;
    el.classList.toggle('active', on);
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  // 注意：**不要在这里动 tapiBlock 的显隐** —— 它的唯一主人是 `updateTranslateUi()`。
  // 这里以前写 `block.hidden = src !== 'api'`，而本函数会在每次打开面板/切语言时被调用
  // （经 applyTranslateApiLang）→ 用户"关掉翻译后表单隐藏、重开面板又冒出来"（用户实测）。
  const pick = $opt('btnPickModel');
  if (pick) (pick as HTMLElement).hidden = src === 'api';
}

/** 从**表单当前值**组装 API 配置（改完立刻生效，不必等会话重启）。 */
function translateApiFromUi(): TranslateApiSettings {
  return apiSettingsFromPrefs({
    translateSource: activeTranslateSource(),
    translateApiBase: ($opt('inpApiBase') as HTMLInputElement | null)?.value,
    translateApiModel: ($opt('inpApiModel') as HTMLInputElement | null)?.value,
    translateApiKey: ($opt('inpApiKey') as HTMLInputElement | null)?.value,
    translateApiReasoning: ($opt('inpApiReasoning') as HTMLInputElement | null)?.value,
    translateApiHeaders: ($opt('inpApiHeaders') as HTMLTextAreaElement | null)?.value,
    translateApiBody: ($opt('inpApiBody') as HTMLTextAreaElement | null)?.value,
  });
}

/** 让 background 给"当前生效的地址"同步 Origin 规则（扩展版访问本地模型服务必需）。 */
function syncApiOriginRule(): void {
  // 必须用**归一化后的** address：地址留空时它等于默认值（11434）。
  // 坑（用户实测"能用一小会又 403"）：先前直接送输入框原值，空串会被 background 当作
  // "没有地址"从而**撤掉规则**；而 SW 冷启动/测试路径送的是归一化值、又把规则装回来 ——
  // 规则一装一撤，表现为"正常一小会突然就不行"。填了地址就稳定（用户就是这样验证的）。
  const base = translateApiFromUi().base;
  void sendToHost({ type: 'SYNC_API_ORIGIN', base }).catch(() => {});
}

/** 持久化 API 表单 + 让运行中的会话当场生效（含"改了来源/模型名不用重启"）。 */
function saveTranslateApiSettings() {
  const api = translateApiFromUi();
  // 台账 S2：Key 走**独立存储键**（凭据不再混进"普通偏好整包"，可单独清除）。
  void saveTranslateApiKey(api.key);
  savePrefs({
    translateSource: api.source,
    translateApiBase: ($opt('inpApiBase') as HTMLInputElement | null)?.value ?? '',
    translateApiModel: api.model,
    translateApiReasoning: api.reasoning,
    translateApiHeaders: api.headersText,
    translateApiBody: api.bodyText,
    // 扩展版仍保留镜像：background.ts:1238 的 `apiSettingsFromPrefs(prefs)`（INIT 组装）
    // 还只从偏好包读 Key，不在本次可改范围；删掉这一行 = 扩展版自定义 API 静默变 401。
    // Web 版没有这层依赖（宿主读取已改为 loadTranslateApiKey），所以那里不写旧字段，
    // 并在下面把历史遗留的 translateApiKey 从偏好包里摘掉。
    ...(IS_EXTENSION ? { translateApiKey: api.key } : null),
  });
  dropLegacyApiKey();
  updateClearKeyButton();
  syncApiOriginRule();
  updateTranslateUi();
  pushTranslateLive();
}

/** 语言切换时刷新这一块（与其它翻译控件同一时机）。 */
function applyTranslateApiLang(): void {
  const tr = (k: string) => tSync(currentLang, k);  for (const [id, key] of [['lbApiBase', 'lbApiBase'], ['lbApiModel', 'lbApiModel'],
                           ['lbApiKey', 'lbApiKey'], ['lbApiReasoning', 'lbApiReasoning'],
                           ['lbApiHeaders', 'lbApiHeaders'], ['lbApiBody', 'lbApiBody'],
                           ['clearApiKeyLabel', 'tapiClearKey']] as const) {
    const el = $opt(id);
    if (el) el.textContent = tr(key);
  }
  // 清除按钮是纯图标外的文字按钮：读屏/悬停都要有名字，随语言刷新
  const clearBtn = $opt('btnClearApiKey');
  if (clearBtn) clearBtn.setAttribute('aria-label', tr('tapiClearKey'));
  const note = $opt('tapiNote');
  if (note) note.textContent = tr('tapiNote');
  const tip = $opt('helpTipTranslateApi');
  if (tip) tip.textContent = tr('helpTipTranslateApi');
  // 用户实测：首屏三排分段控件的选中态有时不对（点一下才恢复）。这里按**当前值**统一重画一遍，
  // 幂等、且与 i18n 在同一时机执行，不依赖"谁先跑"。
  applyTranslateDir(activeTranslateDir());
  applyTranslateTiming(activeTranslateTiming());
  applyTranslateSource(activeTranslateSource());
}

function wireTranslateApi(): void {
  for (const btn of Array.from(document.querySelectorAll('#translateSourceRow .seg'))) {
    btn.addEventListener('click', () => {
      const src = (btn as HTMLElement).dataset.source === 'api' ? 'api' : 'builtin';
      applyTranslateSource(src);
      saveTranslateApiSettings();
      // 切换来源要重查模型状态：API 分支的 refreshTranslateStatus 早退不会更新
      // hasTranslateModel；不重查的话，已装内置模型的用户切回内置仍会看到"需要下载"。
      void refreshTranslateStatus();
    });
  }
  for (const id of ['inpApiBase', 'inpApiModel', 'inpApiKey', 'inpApiReasoning', 'inpApiHeaders', 'inpApiBody']) {
    $opt(id)?.addEventListener('change', saveTranslateApiSettings);
  }
  // 边打字边决定「清除密钥」按钮要不要出现（change 只在失焦时触发，按钮会显得迟钝）
  $opt('inpApiKey')?.addEventListener('input', updateClearKeyButton);
  // 台账 S2：Key 单独存储，所以需要独立的清除入口。
  // 清掉三处：输入框、独立键、以及（Web 版）历史遗留的偏好字段；并让运行中的会话立刻改用空密钥。
  $opt('btnClearApiKey')?.addEventListener('click', () => {
    const input = $opt('inpApiKey') as HTMLInputElement | null;
    if (input) input.value = '';
    void saveTranslateApiKey('');
    dropLegacyApiKey(true);      // 用户要求清除：扩展版的偏好镜像也要一起删
    updateClearKeyButton();
    log(tSync(currentLang, 'tapiKeyCleared'), false);
    pushTranslateLive();
  });
  applyTranslateApiLang();
}

function pushTranslateLive() {
  // 用"会话已受理"而不是 lastStatus 判断：模型加载期 status 可能还是 Stopped/加载态，
  // 此时用户勾选实时翻译必须直达引擎，否则整场按旧配置跑（用户会以为开关坏了）。
  if (!sessionRequested) return;
  sendToHost({
    type: 'TRANSLATION_SETTINGS_LIVE',
    enabled: chkTranslate.checked,
    direction: activeTranslateDir(),
    timing: activeTranslateTiming(),
    // 翻译来源 + API 配置一起推给引擎：改了地址/模型名/推理控制立刻生效（不用重启会话）
    api: translateApiFromUi(),
  }).catch(() => {});
}

function buildTranslateNotice() {
  // 台账 P1：显隐**只有一个主人** = updateTranslateUi()（按实时翻译开关）。
  // 本函数只负责"有没有内容"，不许自己改 display —— 它会被 applyLang 无条件调用
  //（以及语言切换），以前 API 分支在这里擅自 `display=''`，于是"翻译关掉 + 来源=API +
  // 模型名空"的用户切一次语言就能看见提示，跟关着的开关自相矛盾。
  if (!chkTranslate.checked) { translateNotice.style.display = 'none'; return; }
  translateNotice.textContent = '';
  // API 模式没有"内置模型未导入"这回事：这里缺的是地址/模型名（两条来源的提示必须各说各的）
  if (activeTranslateSource() === 'api') {
    if (!translateApiFromUi().model) {
      translateNotice.appendChild(document.createTextNode(tSync(currentLang, 'tapiNeedModel')));
      translateNotice.style.display = '';
    } else {
      translateNotice.style.display = 'none';
    }
    return;
  }
  // 已导入过内置模型 → 不再催下载（下方状态行会显示"翻译模型已就绪"）。
  // 模型数量由 refreshTranslateStatus 异步查 IndexedDB 后写入 hasTranslateModel。
  if (hasTranslateModel) {
    translateNotice.style.display = 'none';
    return;
  }
  translateNotice.appendChild(document.createTextNode(tSync(currentLang, 'translateNeedModel') + ' '));
  const link = document.createElement('a');
  link.href = TRANSLATE_RELEASES_URL;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = tSync(currentLang, 'openReleases');
  translateNotice.appendChild(link);
}

async function refreshTranslateStatus() {
  // 台账（第七轮）：记录**发起时**的来源。await 期间用户可能切到 API —— 落地前必须重新核对，
  // 否则旧"内置模型已就绪/缺失"的结果会覆盖新的 API 状态行（并发切来源时必现）。
  const src = activeTranslateSource();
  // 盲审 minor：API 来源下"未选择翻译模型"是**内置模型**的常态，显示出来与用户所选矛盾。
  if (src === 'api') {
    translateStatus.textContent = tSync(currentLang, 'tapiStatus')
      .replace('{m}', translateApiFromUi().model || '—');
    return;
  }
  try {
    const keys = await listModelKeys();
    if (activeTranslateSource() !== src) return;   // 来源已变：丢弃本次结果
    // 只数翻译模型文件：同一个 IndexedDB 里还存着 ASR 的 __asr_wasm_data，
    // 按 keys.length 判断会把"只装了识别模型"误报成"翻译模型已就绪"。
    const translateKeys = keys.filter(k => k.includes('opus-mt'));
    hasTranslateModel = translateKeys.length > 0;
    translateStatus.textContent = hasTranslateModel
      ? tSync(currentLang, 'modelLoaded').replace('{n}', String(translateKeys.length))
      : tSync(currentLang, 'modelMissing');
  } catch {
    if (activeTranslateSource() !== src) return;   // 来源已变：连错误状态也不要写
    hasTranslateModel = false;
    translateStatus.textContent = tSync(currentLang, 'modelMissing');
  }
  // 状态行与上方提示必须同一事实源：装好模型后把"需要下载"撤掉。
  if (chkTranslate.checked) buildTranslateNotice();
}

function updateTranslateUi() {
  translateDirRow.style.display = chkTranslate.checked ? '' : 'none';
  translateTimingRow.style.display = chkTranslate.checked ? '' : 'none';
  translateNotice.style.display = chkTranslate.checked ? '' : 'none';
  // 「翻译来源」这一排与 API 表单同样只在启用翻译时出现（关着还摆一整套 API 表单很怪）
  const srcRow = $opt('translateSourceRow');
  if (srcRow) (srcRow as HTMLElement).style.display = chkTranslate.checked ? '' : 'none';
  const apiBlock = $opt('tapiBlock');
  if (apiBlock) apiBlock.hidden = !chkTranslate.checked || activeTranslateSource() !== 'api';
  if (chkTranslate.checked) buildTranslateNotice();
}

chkTranslate.onchange = () => {
  savePrefs({ translationEnabled: chkTranslate.checked });
  updateTranslateUi();
  pushTranslateLive();
};

btnPickModel.onclick = () => modelFolderPicker.click();

// 测试翻译：按当前方向发一次真实翻译请求，走 bg → offscreen → worker 全链路
function activeTranslateDir(): string {
  return document.querySelector<HTMLButtonElement>('#translateDirRow .seg.active')?.dataset.dir || 'auto';
}
function activeTranslateTiming(): 'stream' | 'final' {
  return document.querySelector<HTMLButtonElement>('#translateTimingRow .seg.active')?.dataset.timing === 'final'
    ? 'final' : 'stream';
}

let translateTesting = false;
// 代次令牌：取消后立刻重开一次测试时，旧测试的 Promise 可能随后才落地。
// 单靠布尔取消标记会被"新测试复位它"绕过 —— 旧结果既能清掉新测试的进行态，
// 又会把 A 的译文写进状态行（B 明明还在跑）。只认"发起时抓到的那一代"。
let translateTestToken = 0;
// 最终兜底超时（台账 C4）：bg 侧现在每条路径都会结算，但消息通道本身丢包
// （SW 被回收、端口静默、宿主 handler 卡死）时 Promise 会永远 pending——按钮卡在
// 「取消测试」、状态行永远停在「正在测试」。超时按失败处理并复位，代次令牌保证
// 这个超时不会误伤取消后新开的那一轮测试。
const TRANSLATE_TEST_TIMEOUT_MS = 70_000;
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([p, timeout]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

btnTestTranslate.onclick = async () => {
  if (translateTesting) {
    // 二次点击 = 取消：终止测试 worker（若为测试临时创建的），释放 CPU
    translateTestToken++;
    sendToHost({ type: 'TRANSLATE_TEST_CANCEL' }).catch(() => {});
    translateTesting = false;
    $('testTranslateLabel').textContent = tSync(currentLang, 'testTranslate');
    translateStatus.textContent = tSync(currentLang, 'translateTestCancelled');
    return;
  }
  translateTesting = true;
  const token = ++translateTestToken;
  const dir = activeTranslateDir();
  const sample = dir === 'en-zh' ? 'Hello world!' : '你好，世界！';
  $('testTranslateLabel').textContent = tSync(currentLang, 'translateTestCancel');
  translateStatus.textContent = tSync(currentLang, 'translateTesting');
  let r: any = null;
  try {
    r = await withTimeout(sendToHost({
      type: 'TRANSLATE_TEST', text: sample, direction: dir,
      // 盲审 minor：测试必须用**表单当前值**。以前只让宿主去读已保存偏好，而 savePrefs 是异步
      // promise 链 —— 改完地址立刻点测试很可能测到旧配置，还会把会话的实时配置覆盖回旧的。
      api: translateApiFromUi(),
    }), TRANSLATE_TEST_TIMEOUT_MS);
  } catch { r = null; }
  // 这一代已被取消或被更新的测试取代：什么都不写，交给当前那一次负责收尾
  if (token !== translateTestToken) return;
  translateTesting = false;
  $('testTranslateLabel').textContent = tSync(currentLang, 'testTranslate');
  if (!r || typeof r.ok !== 'boolean') {
    translateStatus.textContent = tSync(currentLang, 'translateTestFail');
  } else if (r.ok) {
    translateStatus.textContent = tSync(currentLang, 'translateTestOk').replace('{t}', String(r.text ?? ''));
  } else if (r.error === 'no-model') {
    translateStatus.textContent = tSync(currentLang, 'translateTestNoModel');
  } else {
    translateStatus.textContent = tSync(currentLang, 'translateTestError').replace('{m}', String(r.error || ''));
  }
};

modelFolderPicker.onchange = async () => {
  const files = modelFolderPicker.files;
  if (!files || files.length === 0) return;
  try {
    // 先在内存里收齐全部文件再一次性原子落库（删旧 opus-mt 键 + 写新键同事务）。
    // 坑：旧实现先删后逐文件写，中途失败（配额触顶/页面关闭）留下半套模型——
    // worker 按"缺文件"报错，用户重传前翻译彻底不可用。
    // 直接存 File/Blob（IndexedDB 原生支持）：216MB 翻译模型若逐文件 arrayBuffer()
    // 会整包复制进内存，手机/平板导入时极易 OOM。与 ASR 模型导入的既有做法一致。
    const entries: { key: string; data: Blob }[] = [];
    for (const f of Array.from(files)) {
      // webkitRelativePath 形如 `<选中文件夹>/opus-mt-en-zh/config.json`，
      // 存库时去掉选中文件夹前缀、以模型目录（opus-mt-en-zh/opus-mt-zh-en）为根，
      // 否则 worker 按 `opus-mt-en-zh/...` 匹配不到。
      const parts = f.webkitRelativePath.split('/');
      const modelIdx = parts.findIndex(p => p === 'opus-mt-en-zh' || p === 'opus-mt-zh-en');
      // 坑：用户可能选中上级目录、连带一堆无关文件（截图/视频）。全量 arrayBuffer()
      // 进内存会在导入前就 OOM，且无关文件也会被写进模型库。只收模型目录下的文件。
      if (modelIdx < 0) continue;
      const key = parts.slice(modelIdx).join('/');
      entries.push({ key, data: f });
    }
    if (entries.length === 0) {
      log(tSync(currentLang, 'errorPrefix').replace('{m}', tSync(currentLang, 'modelFolderEmpty')));
      modelFolderPicker.value = '';
      return;
    }
    // deleteMatch 用 includes 而不是 `^opus-mt-...`：历史版本曾把
    // `<选中文件夹>/opus-mt-en-zh/...` 整段存进库，锚定行首的正则清不掉这些旧键，
    // worker 的后缀兜底（translation-worker.ts 的 resolveFile）可能仍读到旧文件。
    // 新写入的键本来就以 opus-mt- 开头，宽松匹配不会误删其它模型数据。
    await saveModelFilesAtomic(entries, k => k.includes('opus-mt'));
    requestPersistentStorage();
    hasTranslateModel = true;
    translateStatus.textContent = tSync(currentLang, 'modelLoaded').replace('{n}', String(entries.length));
    if (chkTranslate.checked) buildTranslateNotice();
    // 坑：worker 与引擎都把"缺模型"记忆化了（worker 缓存 + translateWarned 告警门），
    // 不通知的话，会话中途导入的模型要到下次启动才生效——用户会以为导入失败。
    // 通知宿主解除记忆：运行中的会话下一句就开始出译文，无需重启。
    sendToHost({ type: 'TRANSLATION_MODEL_IMPORTED' }).catch(() => {});
    log(tSync(currentLang, 'translateModelLive'));
  } catch (e: any) {
    log(tSync(currentLang, 'errorPrefix').replace('{m}', String(e?.message || e)));
  }
  modelFolderPicker.value = '';
};

onMessageFromHost((msg) => {
  switch (msg.type) {
    case 'TEXT_CHANGED': {
      // 坑：这里以前用 innerHTML 整体重建预览区，会把 SENTENCE_DONE 追加的 `.sentence`
      // 最近句列表全部抹掉（10 条上限永远触发不了，预览区实际只剩当前一句）。
      // 只更新固定的当前句节点（ui-body.html 的 #readyText），句子列表交给下面的
      // SENTENCE_DONE 分支维护。
      let cur = document.getElementById('readyText');
      if (!cur) {
        cur = document.createElement('div');
        cur.className = 'current-text';
        cur.id = 'readyText';
        textPreview.appendChild(cur);
      }
      lastPreviewText = msg.text || '';
      cur.textContent = msg.text || '...';
      break;
    }
    case 'STATUS_TEXT':
      // 状态文案（正在加载模型 / 正在等待音频 / 请选择共享屏幕）落到状态栏，
      // 不再走 TEXT_CHANGED 混进"当前字幕"预览区——旧实现会把这类状态显示成一句字幕。
      if (msg.key === 'loadingModel') {
        // 加载态顶到 Hero 大状态词；Web 版换用带"勿切出页面"叮嘱的变体文案
        setHeroLoading(!IS_EXTENSION ? 'loadingModelWeb' : 'loadingModel');
      } else {
        if (!msg.key) setHeroLoading(null);
        log(msg.key ? tSync(currentLang, msg.key) : '');
      }
      break;
    case 'SENTENCE_DONE': {
      const el = document.createElement('div');
      el.className = 'sentence';
      el.textContent = msg.text;
      // 当前句 #readyText 必须留在最上面、始终可见：预览容器只有 ~80px 可视高度，
      // 若把历史句 prepend 到它前面，连续说 4-5 句就把正在说的这句挤出折叠区
      //（且容器没有滚动跟随）。历史句插到当前句之后，最新一句紧挨当前句。
      const ready = document.getElementById('readyText');
      if (ready && ready.parentElement === textPreview) {
        textPreview.insertBefore(el, ready.nextSibling);
      } else {
        textPreview.appendChild(el);
      }
      // 只数句子节点，最多保留 10 条（最老的在最下面，超出时删它）。
      const sentences = textPreview.querySelectorAll('.sentence');
      if (sentences.length > 10) sentences[sentences.length - 1].remove();
      // 坑：bg 转发的 SENTENCE_DONE 可能不带 ts（旧版本/异常路径），归零走 legacy
      // 渲染（无时标）；storage 里的权威条目由 bg appendTranscript 统一写 ts
      // seq：句序号（offscreen 原样送达），TRANSLATION_FINAL 据此精确配对译文；
      // 旧消息无 seq 时为 0，配对退回"末条"旧语义
      const seq = Number(msg.seq) || 0;
      // 坑：popup 开着时用户可能重启识别会话，seq 从 1 重新计数，与上一场条目撞号
      // → 译文按 seq 配对会挂到上一场的句子上。检测到回绕（seq 没有继续递增）就把已有
      // 条目的 seq 全抹掉，**并把基线重置到本句**——不重置的话，本场后续每一句都仍满足
      // seq <= 旧基线，会反复全表 strip，本场条目永远留不住 seq、迟到译文只能退回
      // "末条"兜底而错位。存储装载时已抹掉历史 seq（见 loadTranscript），基线只反映本场。
      if (seq > 0 && seq <= maxSeqSeen) {
        transcriptEntries.forEach(e => { delete e.seq; });
        maxSeqSeen = seq;
      } else if (seq > maxSeqSeen) {
        maxSeqSeen = seq;
      }
      const doneEntry: TranscriptEntry = { text: String(msg.text ?? ''), ts: Number(msg.ts) || 0, seq };
      transcriptEntries.push(doneEntry);
      // 台账 P2：装载完成前到达的句子留一份，供 loadTranscript 合并（见那里的注释）
      if (!transcriptLoaded) pendingTranscript.push(doneEntry);
      // 内存里也按同一上限裁剪：本列表原本只增不减，而 renderTranscript 每次全量重渲
      //（O(n) 字符串拼接 + innerHTML），几小时的长会话下来内存与每句渲染耗时都会线性恶化。
      // 存储侧本来就是同一上限，裁掉最老的条目与"记录里能看到的历史"一致。
      if (transcriptEntries.length > TRANSCRIPT_MAX) {
        transcriptEntries.splice(0, transcriptEntries.length - TRANSCRIPT_MAX);
      }
      renderTranscript();
      break;
    }
    case 'TRANSLATION_FINAL':
      // 定稿译文：按 seq 精确挂到对应原句（慢速下译文迟到时句子可能已不是末条——
      // 旧实现挂"末条"导致译文错位/丢失）；无 seq 的旧消息退回"末条无译文"旧语义
      if (msg.text) {
        const seq = Number(msg.seq) || 0;
        let target = seq > 0
          ? [...transcriptEntries].reverse().find(e => e.seq === seq && !e.tr)
          : undefined;
        if (!target && seq <= 0) {
          // 台账 F4：无 seq 的旧消息保留 legacy FIFO 兜底 —— 找**最早一条**无 seq 且无译文的
          // 条目（与 storage 层"最早缺口"同一策略）。
          // 台账（第七轮）：**seq>0 精确匹配失败时绝不回退到 legacy 条目**。有 seq 的译文挂到
          // legacy 句永远是错挂（尤其本文件的 seq 回绕处理会抹掉本场条目的 seq，让它们看起来
          // 像 legacy）。放弃只是这一条译文不显示；错挂是永久污染。
          target = transcriptEntries.find(e => (e.seq === undefined || e.seq === 0) && !e.tr);
        }
        if (target) {
          target.tr = String(msg.text);
          renderTranscript();
        }
      }
      break;
    case 'LEVEL': {
      // 坑：v 可能越界/非数值（测量端异常），钳到 [0,1] 防画布炸
      const v = Math.max(0, Math.min(1, Number(msg.v) || 0));
      levels.push(v);
      if (levels.length > LEVEL_BARS) levels.shift();
      lastLevelAt = Date.now();   // 有数据在来，别触发兜底补零
      // 减弱动态模式下无 rAF 循环，随消息事件驱动重绘（~120ms 一条，足够顺滑）
      if (reduceMotion.matches && lastStatus === 'Running' && chkWaveform.checked) drawWave();
      break;
    }
    case 'STATUS_CHANGED':
      // bg 会在 Running 转发里附带 startedAt（会话真实开始时刻），用于校准计时基准
      setStatus(msg.status, msg.startedAt);
      break;
    case 'LOG':
      log(msg.message, false);
      break;
    case 'LOG_APPEND':
      // 宿主广播的新日志（它自己/引擎/助手那几条）。**必须沿用它的 id/t**：
      // 上一轮我以为"跳过 source==='panel'"就够了，但 helper/engine 这类来源仍会在面板本地被
      // 重新盖一个新 id → 按 id 去重永远配不上 → 日志窗照旧一行两遍（复核 P0-1，必现）。
      // 另外（盲审 P1-3）：清空之后到达的旧回播要丢掉（按时间戳判），否则"清空"不原子。
      if (msg.entry && (Number(msg.entry.t) || 0) >= logsClearedAt) {
        pushLocalLog(msg.entry.level || 'info', msg.entry.source || 'app', msg.entry.message || '',
                     { t: msg.entry.t, id: msg.entry.id });
      }
      break;
    case 'HELPER_SILENT':
      // 桌面助手没启动/没连上/处于暂停：不是故障——会话照常跑（这个音源此刻就是静音）。
      // 只在日志区提醒一句（**不带**"错误："前缀，它不是错误），不置 Stopped、不弹模态。
      log(String(msg.message || ''), false);
      break;
    case 'ERROR': {
      // 坑：errorPrefix 的 {m} 是占位符，须手动 replace（与 searchHits 同一套约定）。
      // 又一类坑（复审抓到）：助手侧运行期错误在 helper.helperErrorMessage 里**已经**套过
      // 一次 errorPrefix，这里再套一次就变成"错误：错误：…"。所以先看是否已带前缀。
      const raw = String(msg.message ?? '');
      log(withErrorPrefix(raw), false);
      // 麦克风启动失败升级为模态：授权框没出现就闪退时，这是用户唯一读得到原因的地方。
      // 台账 S3：权限被拒时模态里还会给出「打开授权页」入口（见 showMicErrorModalFor）。
      if (msg.micFailure) void showMicErrorModalFor(String(msg.message || ''));
      setStatus('Stopped');
      break;
    }
    case 'LOCK_CHANGED':
      locked = msg.locked;
      updateLockUI();
      break;
    case 'SET_FONT_SIZE':
      // 浮窗 A+/A− 的字号回流（台账 U1）。Web 侧由 web/panel.ts 的通道回调直接调用
      // syncFontSizeFromHost；扩展侧若宿主把这条也广播到 popup，则走这里同一份逻辑。
      syncFontSizeFromHost(Number(msg.fontSize));
      break;
  }
});

function escapeHtml(s: string): string {
  const d = document.createElement('div');
  d.textContent = s; return d.innerHTML;
}

loadPrefs().then(initRangeFills).catch(() => {}); // storage 值写回滑杆后再刷填充色
refreshTranslateStatus(); // 独立于 prefs，直接查 IndexedDB 模型安装状态
// 台账 P2 同类（与 P5 同一个根因）：读历史失败（扩展上下文失效/配额异常）时不能变成
// 未处理的 rejection；同时必须把"装载完成"标记立起来，否则 pendingTranscript 会无限增长。
void loadTranscript().catch(() => { transcriptLoaded = true; renderTranscript(); });
applyLang();
// 已导入过 ASR 模型则显示「重新选择识别模型」按钮（位于音频来源上方）
// 只有 nomodel 版且 IndexedDB 里有模型才显示：完整/lite 版包内自带，无需重新选择
(async () => {
  if (await hasBundledResource(ASR_DATA_PATH)) return; // 包内有模型，永不显示按钮
  try {
    const blob = await getModelFile(ASR_DB_KEY);
    if (blob && blob.size > 0) btnReselectModel.hidden = false;
  } catch { /* 库异常保持隐藏 */ }
})();
btnReselectModel.onclick = () => { openAsrModelPanel(); };
storage.get('tmspeech_use_punct').then(r => {
  chkPunct.checked = r['tmspeech_use_punct'] !== false;
}).catch(() => {
  // 台账 P5：扩展上下文失效（Extension context invalidated，扩展刚被重载/更新）时
  // chrome.storage 会 reject。这里只是"读回记住的开关"，读不到就保持 HTML 默认勾选态，
  // 不能变成一条未处理的 rejection（用户按 issue 模板贴控制台时会误以为是故障）。
});
// 坑：GET_STATUS 的 locked 现由 bg 异步回源 storage 后 sendResponse（处理器 return true），
// promise 仍会正常 resolve，但响应晚于同步分支——此处不得假设响应同步可达。
// 探测本机助手（并行、几百毫秒内出结果，不阻塞面板其它初始化）：
// **音源常驻显示**，探测结果只决定"能不能启动"和提示语（早期"探测到才显示"已废弃，
// 用户实测在 Web 版里因此找不到这个音源 —— 见 detectHelper 上方注释）。
void detectHelper();
// 坑（独立审查 M2）：这是模块体顶层，Web 版里它跑在 installWebHost() **之前** —— dispatch
// 当时没有监听者，promise resolve 成 undefined，locked 于是永远停在 false（面板写"锁定"、
// 字幕其实已锁，要点两下才能解锁）。所以拿不到响应就重试几次（扩展侧一次就成功，无副作用）。
function requestStatus(attempt = 0): void {
  void sendToHost({ type: 'GET_STATUS' }).then((resp: any) => {
    if (!resp && attempt < 8) {
      setTimeout(() => requestStatus(attempt + 1), 50);
      return;
    }
    applyStatus(resp);
  }).catch(() => {});          // 宿主不可用/异常：保持默认状态，别抛未处理 rejection
}
requestStatus();

function applyStatus(resp: any): void {
  // 坑：status 缺失（响应异常）时不得调 setStatus——undefined 会落进 else 分支误显 Stopped
  if (resp?.status) setStatus(resp.status, resp.startedAt);
  if (resp?.locked !== undefined) { locked = resp.locked; updateLockUI(); }
  // 波形快照回填：setStatus 画的是空基线，这里用 bg 兜底的最近 ~7s 电平重画，
  // 面板每次打开都能看到上一段波形，而不是从空白重新填充
  if (Array.isArray(resp?.levels) && resp.levels.length) {
    levels = resp.levels.slice(-LEVEL_BARS);
    if (chkWaveform.checked && lastStatus === 'Running') drawWave();
  }
}
