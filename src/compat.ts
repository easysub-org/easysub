// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 浏览器兼容性自检（两端共用：扩展弹窗 + 纯 Web 版面板，首次启动时弹一次）。
//
// 背景（用户实测）：Firefox/Safari 等浏览器打开面板后「点开始毫无反应」，排查成本极高。
// 与其让用户撞墙，不如在第一次打开面板时就把 UA 与关键 API 检一遍：
//   ① UA 必须是 Chrome / Edge（Chromium 系其它浏览器归单独一档：可用但未经充分测试；
//     Firefox / Safari / 未知内核直接判不兼容）；
//   ② 关键 API 与静态资源响应头按「必须 / 重要 / 建议」三档检测；
//   ③ 汇总为 0-100 评分；不达标时给出 Chrome / Edge 官方下载链接
//     （Chrome 按界面语言选 google.cn / google.com，Edge 用微软官方页）。
// 结果按 UA 记忆（storage）：同一浏览器只在首次启动时弹一次，之后静默跳过；
// 换了浏览器（UA 变化）会重新检测并再次提示。
//
// 纪律：本文件只依赖 platform.ts / i18n.ts，不 import chrome.*（跨宿主共享）；
// DOM 骨架在 ui-body.html 的 #compatModal（两端同一份模板）。
import { IS_EXTENSION, HAS_PAGE_SOURCE, resolveUrl, storage } from './platform';
import { getLang, tSync } from './i18n';

type CheckLevel = 'blocker' | 'important' | 'advice';

interface CompatCheck {
  // i18n 键后缀：compatChk + Id（如 compatChkBrowser）
  id: string;
  level: CheckLevel;
  ok: boolean;
}

interface CompatReport {
  browser: string;
  family: 'chrome' | 'edge' | 'chromium' | 'firefox' | 'safari' | 'unknown';
  score: number;
  checks: CompatCheck[];
  uaOk: boolean;
}

// 同一浏览器只提示一次的记忆键（存 UA 字符串；UA 变了视为换了浏览器，重新提示）
const SEEN_KEY = 'easysub_compat_seen';
// 响应头探测目标：wasm 加载器在所有安装包（full/lite/nomodel/web）里都有，
// 正常托管下 content-type 必须是 JS。被 SPA 回退 / 对象存储错误配置成 text/html 时，
// 识别引擎根本起不来——这就是"请求头检测"的真靶子（.data 会随 nomodel 包缺席，不作探针）。
const PROBE_PATH = 'wasm/sherpa-onnx-wasm-main-asr.js';
// 最低可用版本：getDisplayMedia(70+)/AudioWorklet(66+)/broad 能力在 90 之前参差，
// 90 是本项目实际依赖能力的保守合拢线。版本未知（解析失败）不扣分。
const MIN_MAJOR = 90;

/**
 * 是否为 iOS/iPadOS（含"伪装成桌面 Safari"的 iPad：Macintosh UA + 多点触控）。
 *
 * 为什么单独判：iOS 上**所有**浏览器都是 WebKit —— 扩展装不了，网页版也没有
 * getDisplayMedia（系统/标签页音频采集不可用），只能麦克风。所以 UA 分档必须把
 * EdgiOS/CriOS/FxiOS 与 Safari 一视同仁（family=safari），否则同一台 iPhone 会因为
 * "装的是哪个浏览器"得到完全不同的结论（EdgiOS 曾落到受支持的 edge 档）。
 */
export function isIosLike(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua)
    || ((navigator as any).maxTouchPoints > 1 && /Macintosh/i.test(ua));
}

export function detectBrowser(): { name: string; family: CompatReport['family']; major: number } {
  const ua = navigator.userAgent || '';
  // UA-CH 品牌列表比 UA 字符串可靠（UA 冻结后 Chrome/Edge 的 UA 区分度下降），优先用
  const brands: Array<{ brand: string; version: string }> | undefined =
    (navigator as any).userAgentData?.brands;
  const hasBrand = (re: RegExp) => !!brands?.some(b => re.test(b.brand));
  // iOS 先拦：名字按用户真实装的浏览器给（认得出），家族一律 safari（能力与 Safari 完全一致）
  if (isIosLike()) {
    const name = /EdgiOS\//i.test(ua) ? 'Microsoft Edge (iOS)'
      : /CriOS\//i.test(ua) ? 'Chrome (iOS)'
      : /FxiOS\//i.test(ua) ? 'Firefox (iOS)'
      : 'Safari';
    const major = Number(ua.match(/(?:EdgiOS|CriOS|FxiOS)\/(\d+)/)?.[1]
      ?? ua.match(/Version\/(\d+)/)?.[1] ?? 0);
    return { name, family: 'safari', major };
  }
  // 桌面的 Edg/ 与安卓的 EdgA/；EdgiOS 已在上面处理掉，这里不再接受 iOS 变体
  const edgeM = ua.match(/Edg(?:e|A)?\/(\d+)/);
  if (edgeM || hasBrand(/Microsoft Edge/i)) {
    const major = Number(edgeM?.[1] ?? brands?.find(b => /Microsoft Edge/i.test(b.brand))?.version ?? 0);
    return { name: 'Microsoft Edge', family: 'edge', major };
  }
  const chromeM = ua.match(/Chrome\/(\d+)/);
  // 其它 Chromium 壳（Opera/三星/国产系）的 UA 特征串：命中即归 chromium 档，不算 Chrome
  const shell = /OPR\/|Opera|SamsungBrowser|QQBrowser|UBrowser|MiuiBrowser|HeyTapBrowser|VivoBrowser|HuaweiBrowser/i.test(ua);
  if (chromeM && !shell) return { name: 'Google Chrome', family: 'chrome', major: Number(chromeM[1]) };
  if (chromeM) return { name: 'Chromium', family: 'chromium', major: Number(chromeM[1]) };
  if (/Firefox\//i.test(ua)) return { name: 'Firefox', family: 'firefox', major: Number(ua.match(/Firefox\/(\d+)/)?.[1] ?? 0) };
  if (/Safari\//i.test(ua)) return { name: 'Safari', family: 'safari', major: Number(ua.match(/Version\/(\d+)/)?.[1] ?? 0) };
  return { name: 'Unknown', family: 'unknown', major: 0 };
}

function buildChecks(family: CompatReport['family'], major: number): CompatCheck[] {
  const checks: CompatCheck[] = [];
  const add = (id: string, level: CheckLevel, ok: boolean) => checks.push({ id, level, ok });
  // 坑（合并前回归审查）：内核档位是"Chrome/Edge 优先，Chromium 系可用但未经充分测试（封顶 70）",
  // 所以 **chromium 也必须通过这条 blocker** —— 否则我新加的"blocker 失败即 0 分"会把
  // Brave/Opera/Vivaldi 这些能正常跑的浏览器判成"不兼容、强烈建议更换"（原有行为是 70 分中档）。
  add('Browser', 'blocker', family === 'chrome' || family === 'edge' || family === 'chromium');
  add('Version', 'important', major === 0 || major >= MIN_MAJOR);
  add('Wasm', 'important', typeof WebAssembly === 'object');
  // pthreads 构建的 wasm 需要共享内存；扩展页与 Web 页都真实依赖它，都检测
  add('Sab', 'important', typeof SharedArrayBuffer === 'function');
  add('Display', 'important', !!navigator.mediaDevices?.getDisplayMedia);
  add('Mic', 'important', !!navigator.mediaDevices?.getUserMedia);
  const ACtx: any = (window as any).AudioContext || (window as any).webkitAudioContext;
  add('Worklet', 'important', !!ACtx && 'audioWorklet' in ACtx.prototype);
  add('Idb', 'important', !!indexedDB);
  add('Worker', 'important', typeof Worker === 'function');
  if (IS_EXTENSION) {
    // 扩展独有的两条**硬能力**（手机/平板的扩展平台是桌面 API 的子集，二者通常都没有）：
    //   TabCap  —— 桌面扩展采集标签页音频的途径；Android 扩展平台没有它 → 手机上改用
    //              「当前标签页提取」（page 音源），所以**不再判 blocker**（缺它只提示）。
    //   Offscreen —— 后台音频引擎的宿主（引擎跑在 offscreen 文档里）；任何音源都依赖它，
    //              没有它扩展确实什么都做不了 → 保留 blocker。
    const c: any = typeof chrome !== 'undefined' ? chrome : undefined;
    const tabCap = typeof c?.tabCapture?.getMediaStreamId === 'function';
    add('TabCap', 'important', tabCap || HAS_PAGE_SOURCE);   // 没有 tabCapture 但有 page 兜底 → 可用
    add('Offscreen', 'blocker', typeof c?.offscreen?.createDocument === 'function');
    // 手机/平板 UA 不再判 blocker：page 音源（页面媒体直采）在手机上完全可用。
    // 仍记一条建议档，让用户知道"桌面体验更好"。
    const ua = navigator.userAgent || '';
    const mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
      || ((navigator as any).maxTouchPoints > 1 && /Macintosh/i.test(ua));   // iPadOS 伪装桌面 UA
    add('Mobile', 'advice', !mobile);
  }
  if (!IS_EXTENSION) {
    // 跨源隔离 = COOP/COEP 响应头真的下发了（静态托管最常漏的配置）；扩展页豁免该限制
    // （chrome-extension:// 页面的 crossOriginIsolated 恒为 true，这条只在 Web 版求值）。
    // 为什么是 blocker 而不是 important：没隔离就没有 SharedArrayBuffer，sherpa 的
    // pthreads wasm 连初始化都会抛 DataCloneError —— 面板侧点「开始」会直接中止
    // （panel.ts 的 preloadNeedIsolation 门卫），**任何会话都跑不起来**。按 important 只扣
    // 15 分（70/100）会落进「中档可用」的结论，与事实矛盾。首访未隔离时 coi-serviceworker
    // 会自动刷新打断弹窗，且「已看过」只在用户点「知道了」时才落盘，所以这里的 0 分不会
    // 污染后续记忆。
    add('Isolated', 'blocker', !!window.crossOriginIsolated);
    add('Secure', 'important', !!window.isSecureContext);
    // 字幕浮窗的主通道（无它退化为单窗兜底，能用但多窗口能力打折）→ 建议档
    add('Channel', 'advice', typeof BroadcastChannel === 'function');
    // 412MB 模型下载的进度条依赖流式响应体
    add('Stream', 'advice', !!(new Response()).body);
  }
  // 响应头检测是异步 HEAD 探测，先占位（默认过），探测回来后覆盖
  add('Headers', 'important', true);
  return checks;
}

async function probeAssetHeaders(): Promise<boolean> {
  try {
    const res = await fetch(resolveUrl(PROBE_PATH), { method: 'HEAD' });
    if (!res.ok) return false;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    return ct.includes('javascript') || ct.includes('application/wasm');
  } catch {
    return false;
  }
}

// 评分：满分 100，重要项每缺一项 −15，建议项 −5；
// **必须项缺失直接判 0 分**（以前 blocker 被跳过不扣分，于是"扩展在手机上缺 tabs 采集"也能拿高分 ✗）；
// 内核分档封顶——非 Chrome/Edge 的 Chromium 系至多 70（可用但未经充分测试），
// Firefox/Safari/未知内核至多 25（核心 API 大面积缺失或内核不支持）。
function scoreReport(family: CompatReport['family'], checks: CompatCheck[]): number {
  if (checks.some((c) => c.level === 'blocker' && !c.ok)) return 0;
  let score = 100;
  for (const c of checks) {
    if (c.ok || c.level === 'blocker') continue;
    score -= c.level === 'important' ? 15 : 5;
  }
  if (family === 'chrome' || family === 'edge') return Math.max(0, score);
  const cap = family === 'chromium' ? 70 : 25;
  return Math.max(0, Math.min(cap, score));
}

/**
 * 结论行与"下载推荐"的口径（纯函数，便于单测）。
 *
 * 坑（PC1）：以前两者**只看分数**。`Isolated` / `Offscreen` 这类 blocker 失败时分数是 0，
 * 而用户可能就坐在受支持的 Chrome/Edge 上（真实原因是站点没下发 COOP/COEP，或扩展平台
 * 缺 offscreen）——于是弹窗说"与当前浏览器不兼容，强烈建议更换"，还给出一排 Chrome/Edge
 * 下载按钮，把人引向完全无效的修法（换浏览器 / 装浏览器解决不了环境问题）。
 *
 * 这里把"环境型 blocker"单独摘出来：
 *   · uaOk && envBlocked → 用环境类结论（compatVerdictEnv），并**隐藏**浏览器下载推荐；
 *   · iOS → 任何浏览器都没用（扩展装不了、网页版只能麦克风），同样不给下载推荐。
 */
export function compatOutcome(
  report: { uaOk: boolean; score: number; checks: Array<{ id: string; level: CheckLevel; ok: boolean }> },
  ios: boolean,
): { envBlocked: boolean; verdictKey: string; showDownload: boolean } {
  const envBlocked = report.checks.some((c) => c.level === 'blocker' && !c.ok && c.id !== 'Browser');
  const verdictKey = report.uaOk && envBlocked ? 'compatVerdictEnv'
    : report.score >= 90 ? 'compatVerdictGood'
    : report.score >= 60 ? 'compatVerdictMid' : 'compatVerdictBad';
  const showDownload = report.uaOk ? (report.score < 90 && !envBlocked) : !ios;
  return { envBlocked, verdictKey, showDownload };
}

export function initCompatCheck(): void {
  void runCompatCheck();
}

/**
 * 记忆命中后要复核的硬条件（纯同步、零网络）。
 *
 * 坑（PC2）：SEEN_KEY 只存 UA。用户点过「知道了」之后环境退化了（换托管、coi-serviceworker
 * 失效、扩展平台缺 offscreen），UA 没变 → 直接 return，本该弹的 0 分 blocker 结论再也
 * 不出现，用户只剩 #webNote 一行说明。这里只复核"会改变结论"的同步 blocker，
 * "正常情况跳过 HEAD 探测"的优化仍然成立（不发起任何请求）。
 */
export function blockerEnvBroken(): boolean {
  if (IS_EXTENSION) {
    const c: any = typeof chrome !== 'undefined' ? chrome : undefined;
    return typeof c?.offscreen?.createDocument !== 'function';
  }
  return !window.crossOriginIsolated;
}

async function runCompatCheck(): Promise<void> {
  // 「同一浏览器不再显示」的记忆**只在用户点「知道了」时落盘**（见 fillCompatModal 的
  // ok.onclick），这里只读不写。原因（用户实测）：Web 版首次访问会触发 coi-serviceworker
  // 的跨源隔离自动刷新，弹窗刚亮就被刷掉——若在这里就落盘，用户永远见不到检测结果，
  // 且按 UA 记忆再也不弹。读取提前到探测之前，命中记忆连 HEAD 请求都省掉。
  try {
    const seen = (await storage.get(SEEN_KEY))[SEEN_KEY];
    // 记忆命中也要复核环境型 blocker：环境退化时必须继续弹（见 blockerEnvBroken 的注释）
    if (seen === navigator.userAgent && !blockerEnvBroken()) return;
  } catch { /* 存储异常：照常提示 */ }
  showCompatModal(await detectCompat());
}

// 执行一轮完整检测（同步 API 检查 + 异步 HEAD 响应头探测）并评分。
// 抽成独立函数：「重新检测」按钮复用同一条路径，保证与首次检测口径完全一致。
async function detectCompat(): Promise<CompatReport> {
  const { name, family, major } = detectBrowser();
  const checks = buildChecks(family, major);
  const headersOk = await probeAssetHeaders();
  checks.find(c => c.id === 'Headers')!.ok = headersOk;
  return {
    browser: name,
    family,
    score: scoreReport(family, checks),
    checks,
    uaOk: family === 'chrome' || family === 'edge',
  };
}

// 最近一次检测结果：语言切换时（面板 applyLang 回调 __easysubCompatRefresh）
// 用它原地重渲染弹窗文案。弹窗是"首次启动"场景，遮罩挡住了面板的 btnLang，
// 所以弹窗内自带语言按钮（委托给面板的 btnLang 走同一套 setLang+applyLang）。
let lastReport: CompatReport | null = null;

function fillCompatModal(report: CompatReport, lang: string): void {
  const modal = document.getElementById('compatModal');
  if (!modal) return;
  // 标题 + 评分（颜色随分数分档：绿/琥珀/红）
  document.getElementById('compatTitle')!.textContent = tSync(lang, 'compatTitle');
  const scoreEl = document.getElementById('compatScore')!;
  scoreEl.textContent = `${report.score}/100`;
  scoreEl.style.color = report.score >= 90 ? 'var(--green)'
    : report.score >= 60 ? 'var(--orange)' : 'var(--red)';
  // 语言切换按钮：文案显示"可切换到的另一种语言"（与面板 btnLang 同一约定）
  const langBtn = document.getElementById('compatLang') as HTMLButtonElement | null;
  if (langBtn) langBtn.textContent = tSync(lang, 'langSwitch');
  // 结论行：检测到的浏览器 + 三档结论。口径统一由 compatOutcome 决定（PC1）：
  // 环境型 blocker / iOS 不能按"浏览器不兼容"来讲，也不能给浏览器下载推荐。
  const ios = isIosLike();
  const { envBlocked, verdictKey, showDownload } = compatOutcome(report, ios);
  const verdictEl = document.getElementById('compatVerdict')!;
  verdictEl.textContent =
    tSync(lang, 'compatDetected').replace('{name}', report.browser) + ' ' + tSync(lang, verdictKey);
  // 环境型 blocker：换浏览器没用，必须说清"该怎么修环境"
  if (report.uaOk && envBlocked) {
    verdictEl.textContent += '\n' + tSync(lang, IS_EXTENSION ? 'compatEnvFixExt' : 'compatEnvFixWeb');
  }
  // iOS：扩展装不了、网页版只能麦克风（PC3：三种浏览器结论一致后仍要解释"为什么"）
  if (ios) verdictEl.textContent += '\n' + tSync(lang, 'compatIosNote');
  // 移动端/受限扩展平台的专门说明（用户实测反馈：手机版 Edge 装得上扩展，但点开始拿不到
  // 标签页音频 —— 必须在这里讲清"为什么"与"怎么办"，否则只剩一脸问号）。
  // 只在**真正不可用**时出现：Offscreen 缺失（任何音源都跑不起来），或移动端且连 page 音源都没有。
  // （手机上 page 可用时不再弹这段说明 —— 否则明明能用的功能被说成"不支持"，用户会困惑。）
  // 注：`TabCap.ok` 本身就等于 `tabCapture || HAS_PAGE_SOURCE`（见 buildChecks），
  // 所以只看它一项即可（PC8：以前多写的 `HAS_PAGE_SOURCE && ...` 或项恒被第一项覆盖，是死逻辑）。
  const pageOk = report.checks.some((c) => c.id === 'TabCap' && c.ok);
  const mobileFail = report.checks.some((c) => c.id === 'Offscreen' && !c.ok)
    || (report.checks.some((c) => c.id === 'Mobile' && !c.ok) && !pageOk);
  if (mobileFail) {
    verdictEl.textContent += '\n' + tSync(lang, 'compatMobileNote');
  }
  // 检查明细：按 必须/重要/建议 分组；通过=✓（绿），重要/必须失败=✗（红），建议失败=!（琥珀）
  // 坑：checks 的构造顺序里 blocker/important/advice 是交错的（Offscreen 在 important 后，
  // Mobile 在 advice 后，Headers 恒在末尾），而下面只按"相邻级别变化"插组头——不排序会
  // 出现两个「必须」、两个「重要」，响应头还孤零零挂在「建议」后面。
  const LEVEL_ORDER: Record<CheckLevel, number> = { blocker: 0, important: 1, advice: 2 };
  const checks = [...report.checks].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  const list = document.getElementById('compatList')!;
  list.innerHTML = '';
  let lastLevel: CheckLevel | null = null;
  for (const c of checks) {
    if (c.level !== lastLevel) {
      const g = document.createElement('div');
      g.className = 'compat-group';
      g.textContent = tSync(lang, c.level === 'blocker' ? 'compatGroupBlocker'
        : c.level === 'important' ? 'compatGroupImportant' : 'compatGroupAdvice');
      list.appendChild(g);
      lastLevel = c.level;
    }
    const row = document.createElement('div');
    row.className = 'compat-row' + (c.ok ? ' ok' : (c.level === 'advice' ? ' warn' : ' fail'));
    const ico = document.createElement('span');
    ico.className = 'compat-ico ' + (c.ok ? 'pass' : (c.level === 'advice' ? 'warn' : 'fail'));
    ico.textContent = c.ok ? '✓' : (c.level === 'advice' ? '!' : '✗');
    const txt = document.createElement('span');
    txt.textContent = tSync(lang, 'compatChk' + c.id);
    row.append(ico, txt);
    list.appendChild(row);
  }
  // 不达标才给下载推荐。Chrome 给中国站与国际站两个官方链接（google.cn 对部分
  // 地区/网络不可达，google.com 同理——两个都摆出来让用户按自己网络挑能打开的）。
  // 口径见 compatOutcome（PC1/PC3）：环境型 blocker 与 iOS 一律不给"换浏览器"建议。
  const dl = document.getElementById('compatDl')!;
  if (showDownload) {
    (document.getElementById('compatDlChromeCn') as HTMLAnchorElement).href =
      'https://www.google.cn/chrome/';
    document.getElementById('compatDlChromeCn')!.textContent = tSync(lang, 'compatDlChromeCn');
    (document.getElementById('compatDlChromeIntl') as HTMLAnchorElement).href =
      'https://www.google.com/chrome/';
    document.getElementById('compatDlChromeIntl')!.textContent = tSync(lang, 'compatDlChromeIntl');
    (document.getElementById('compatDlEdge') as HTMLAnchorElement).href =
      'https://www.microsoft.com/edge/download';
    document.getElementById('compatDlEdge')!.textContent = tSync(lang, 'compatDlEdge');
    document.getElementById('compatDlLabel')!.textContent = tSync(lang, 'compatNeedBrowser');
    dl.hidden = false;
  } else {
    dl.hidden = true;
  }
  const ok = document.getElementById('compatOk')!;
  ok.textContent = tSync(lang, 'compatOk');
  // 「知道了」= 用户确认读完 → 落盘"该浏览器已看过"，之后不再弹。
  // Esc / 点遮罩关闭**不**落盘：下次启动还会再弹（写失败不阻断关闭）。
  ok.onclick = () => {
    modal.hidden = true;
    storage.set({ [SEEN_KEY]: navigator.userAgent }).catch(() => {});
  };
}

// 手动重新打开检测弹窗（面板 Hero 顶栏的盾牌按钮）：每次都重跑一轮完整检测
// （与首次检测同一条 detectCompat() 路径，口径一致），且**不受**「已读」记忆限制——
// 用户主动点开就给他看最新结果。
export async function openCompatCheck(): Promise<void> {
  showCompatModal(await detectCompat());
}

function showCompatModal(report: CompatReport): void {
  const modal = document.getElementById('compatModal');
  if (!modal) return; // 模板缺失（极端）：静默跳过，兼容性提示不能阻塞面板
  lastReport = report;
  void getLang().then((lang) => {
    fillCompatModal(report, lang);
    // 弹窗内语言切换 → 委托面板的 btnLang（它做 setLang + applyLang），
    // applyLang 末尾的 __easysubCompatRefresh 钩子会把本弹窗文案原地刷新
    const langBtn = document.getElementById('compatLang') as HTMLButtonElement | null;
    if (langBtn && !compatLangBound) {
      compatLangBound = true;
      langBtn.onclick = () => document.getElementById('btnLang')?.click();
    }
    modal.onclick = (e) => { if (e.target === modal) modal.hidden = true; };
    if (!compatEscBound) {
      compatEscBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !modal.hidden) modal.hidden = true;
      });
    }
    modal.hidden = false;
    (document.getElementById('compatOk') as HTMLButtonElement).focus();
  });
}

// 面板 applyLang 末尾回调：任何语言切换（弹窗内按钮 / 面板按钮 / 其它入口）都让
// 打开中的检测弹窗原地换文案。弹窗没开或尚无检测结果时是空操作。
// （`typeof window` 守卫：本模块的纯函数要给 node --test 直接 import，那里没有 window。）
if (typeof window !== 'undefined') {
  (window as any).__easysubCompatRefresh = (lang: string) => {
    const modal = document.getElementById('compatModal');
    if (modal && !modal.hidden && lastReport) fillCompatModal(lastReport, lang);
  };
}

let compatEscBound = false;
let compatLangBound = false;
