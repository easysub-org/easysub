// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 本机助手（easysub-helper）客户端：探测 → 配对 → 从桌面端取 16 kHz PCM。
//
// 为什么需要它：系统音频在浏览器 API 里基本走不通——Chrome 的 getDisplayMedia 在 macOS/Linux
// 只有标签页音频、且每次开始都要选一次屏幕；Firefox 的 getDisplayMedia **根本不支持音频**；
// tabCapture 是 Chrome 独有。桌面助手用 OS 原生 API 采集（WASAPI loopback / PulseAudio
// monitor / macOS Core Audio tap），再把定长 20ms PCM 帧经 ws://127.0.0.1 推过来。
//
// 交互纪律（产品决定。**2026-10-05 用户澄清后修正过一次，别再按旧说法改回去**）：
//   ① **音源常驻显示**，介绍固定一句常态文案，不随启动/配对状态切换（早期"探测到才显示"已废弃：
//      用户实测在 Web 版里因此找不到这个音源，连怎么配对都无从下手）；
//   ② **没连上就不许开始**：能不能开始只看"有没有连上助手"，不看"有没有声音"——
//      · 助手没运行/没安装/探测不到 → 面板**拦住不启动**，弹说明框 + 下载链接；
//      · 探测到但**还没配对** → 弹配对框（首次要用配对码换设备令牌，配对码只显示在用户自己
//        启动的助手窗口里 = 用户在场的证明）；点「取消」= 放弃这次启动；
//      · 探测到、已配对 → **允许开始** —— **不管助手是不是处于「暂停」**（暂停只是"连着但
//        没在采音频"：页面收静音帧、识别照常，用户在助手窗口点「启动」就直接出声）。
//      · 握手连不上（助手刚好退出/令牌失效）→ `never_connected` → **停掉**这场会话，
//        绝不留"看着在跑、其实永远没字幕"的空会话；
//      分界线就是"连上过没有"：连上过再掉线才降级成静音（下面 ④ 与 HELPER_SILENT_CODES）。
//   ③ 令牌存平台 storage（扩展=chrome.storage.local，Web=localStorage），
//      之后每次开始识别直接用，不再打扰用户；
//   ④ **助手窗口有总开关（默认暂停）**：暂停时不打开采集设备、只推全零帧保持流不断；
//      页面会收到 error{code:'paused'} —— 降级成 HELPER_SILENT 日志，提示用户点窗口里的
//      「启动」即可（server 会直接向已连客户端广播，无需重试），别当成故障。
import { IS_EXTENSION, storage } from './platform';
// 坑：i18n 的 getLang() 是异步的，而 WS 的错误回调是同步路径——所以语言由宿主显式传进来
// （面板有 currentLang，offscreen 有 INIT 带来的 lang），这里绝不自己去 await。
import { tSync } from './i18n';
// 端口规划的纯函数单独成文件（能写单测）；这里转出，保持既有 import 路径不变
import {
  HELPER_DEFAULT_PORT, HELPER_PORT_MAX, HELPER_PORT_MIN, HELPER_PORT_SCAN,
  HELPER_PROBE_QUICK_PORTS, helperPorts, probePortsFor,
} from './helper-ports';

export {
  HELPER_DEFAULT_PORT, HELPER_PORT_MAX, HELPER_PORT_MIN, HELPER_PORT_SCAN,
  HELPER_PROBE_QUICK_PORTS, helperPorts, probePortsFor,
};

export const HELPER_SAMPLE_RATE = 16000;
//: 助手仓库的 Releases 页：面板切到「桌面助手」音源时会把地址附在提示里
//: （还没装助手 / 想更新的人可以直接点过去）。助手是独立仓库。
export const HELPER_RELEASES_URL = 'https://github.com/easysub-org/easysub-helper/releases';

const SESSION_KEY = 'helperSession';
//: 用户在离线框里手动填过的端口（助手跑在 8790–8810 之外时的唯一出路）
const PREFERRED_PORT_KEY = 'helperPreferredPort';
const PROBE_TIMEOUT_MS = 700;
const PAIR_TIMEOUT_MS = 4000;

export interface HelperInfo {
  port: number;
  version: string;
  /** 助手的协议版本（/api/pair/info 的 api 字段）。老版本助手没有这个字段 → undefined */
  api?: number;
  /** 助手是否需要配对（--token 调试模式会回 false）。老版本助手没有这个字段 */
  pairingRequired?: boolean;
  paired: boolean;
  /**
   * 第二步（带令牌的复探；扩展端走 `X-EasySub-Token` 请求头，网页端/旧助手降级为
   * `?token=`）**是否真的拿到过答案**。
   *
   * 坑（独立审查抓的）：第二步是带令牌问"这个浏览器配过没有"，它可能瞬时失败（助手重启中、
   * 端口抖动），此时 `paired` 只能退回第一步的 false —— 调用方若据此判定"没配对"，
   * 已配好的浏览器会被要求重新配对。所以这里显式区分"助手说没配"与"没问出来"。
   */
  tokenChecked: boolean;
  /** 助手窗口的总开关是否处于暂停（默认暂停）：暂停时助手不采音频，只推静音帧 */
  paused: boolean;
  lang: string;
  platform: string;
}

export interface HelperSession {
  port: number;
  token: string;
  label?: string;
  pairedAt?: number;
}

export interface PairFailure {
  ok: false;
  code: string;
  message: string;
}

export interface PairSuccess {
  ok: true;
  token: string;
  label: string;
}

export function helperBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

/**
 * 哪些助手错误码属于**静音降级**（不是故障，别把会话连模型一起拆掉）。
 *
 * 规则（用户澄清后的原意）：判断的是"**有没有连上**"，不是"有没有声音"。
 *   * 没连上 → **不该开始**：面板那层直接拦（`!helperInfo` 弹说明框、未配对弹配对框），
 *     万一还是连不上（握手被拒），走 `never_connected` → ERROR 把会话停掉，绝不留一场
 *     "看着在跑、其实永远没字幕"的空会话。
 *   * 连上了但暂时没声音（助手窗口处于「暂停」）→ 静音降级，会话照常跑。
 *   * 连上过之后掉线（助手中途退出）→ 也保持静音降级，不拆会话（用户只是没声音）。
 *
 * 逐个说明：
 *   * `connect_failed` —— WebSocket 都没构造出来（端口非法 / CSP 拦了 ws://127.0.0.1）；
 *   * `ws_closed` —— **连上过**之后断开（助手中途退出）；
 *   * `paused` —— 助手窗口的总开关（**默认暂停**）：助手对 `start` 回 ERR_PAUSED；
 *   * `forbidden` / `not_paired` —— 令牌没被接受：页面需要重新配对，但会话本身照常跑，
 *     把它当 ERROR 会平白拆掉一整场。**注意（独立审查实测）：坏令牌时助手是在握手层回
 *     HTTP 403，浏览器只给 onclose，页面实际看到的是"从没连上"→ `never_connected`；这两个码
 *     只可能出现在 `/api/pair` 的响应里**，列进来是防御未来协议变化。
 */
const HELPER_SILENT_CODES = ('connect_failed,ws_closed,paused,forbidden,not_paired').split(',');

export function isHelperSilentCode(code?: string): boolean {
  return !!code && HELPER_SILENT_CODES.indexOf(code) >= 0;
}

/**
 * 探测/配对请求带令牌用的请求头（台账 S1）。
 *
 * 为什么不再优先用 `?token=`：URL 会进助手服务端的访问日志、代理/杀软日志，以及用户为报
 * issue 导出的 HAR / DevTools 截图 —— 而设备令牌能直接换本机音频流。
 * **服务端需同步支持**：`/api/pair/info` 要读这个头（与 `?token=` 同义），并在响应里回显
 * 一个"我读到令牌了"的标记（`tokenSource: 'header'` 或 `tokenChecked: true`）；
 * 旧助手没有这些字段，客户端据此退回 query（见 probePort，兼容期保留）。
 *
 * 注意 WS 握手仍只能把令牌放 URL（浏览器的 WebSocket API 不支持自定义头）——
 * 见 helperWsUrl。要彻底消除 URL 里的令牌，助手侧需要接受 `Sec-WebSocket-Protocol`
 * 或首帧鉴权。
 */
const TOKEN_HEADER = 'X-EasySub-Token';

// 令牌走 query：WS 握手无法带自定义头（浏览器 WebSocket API 限制），所以这条必须保留。
export function helperWsUrl(port: number, token: string): string {
  return `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`;
}

async function fetchJson(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<any | null> {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined, ...(init || {}) });
    if (!res.ok) {
      // 403/429 也是"助手在"的证据：把 body 带回去，调用方才能区分"没配对"与"配对码错"
      let body: any = null;
      try { body = await res.json(); } catch { /* 非 JSON 就当没有 */ }
      return { __status: res.status, __body: body };
    }
    return await res.json();
  } catch {
    return null;   // 连接失败/超时/被 CORS 拦：一律当"这个端口上没有助手"
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 读回上次成功的端口，让探测先打这一个（命中时只发一个请求）
async function storedPort(): Promise<number | undefined> {
  try {
    const r = await storage.get(SESSION_KEY);
    const s = r?.[SESSION_KEY];
    // P3-4a：端口必须是 [1, 65535] 内的整数（与 helper-ports.helperPorts 同口径）——
    // 旧数据/被手改的 storage 里可能是 0、小数或越界值，直接拿去探测只会白打一次请求。
    const port = s?.port;
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 响应是否证明"这次请求带的令牌被助手读到了"（= 服务端认这个通道）。
 *
 * 契约（**服务端需实现**）：读到 `X-EasySub-Token` 时回显 `tokenSource: 'header'`
 * 或 `tokenChecked: true`；令牌无效时 `paired` 仍是 false，但上面两个字段照样回显
 *（否则客户端无法区分"头没被支持"与"令牌过期"，会白跑一次 query 降级）。
 * 旧助手（只认 `?token=`）不会有这些字段 → 返回 false → 走下方降级。
 */
function tokenSeenByServer(d: any): boolean {
  if (!d || d.__status) return false;
  return d.tokenChecked === true || d.tokenSource === 'header' || d.paired === true;
}

/**
 * P3-3：这次探测要不要把令牌**拼进 URL**（query 降级）。判定依据（尽量少让令牌进 URL）：
 *   · 网页版：头这条路根本走不通（自定义头会触发 CORS 预检，助手没处理 OPTIONS）→ 必须降级；
 *   · 扩展版 + 头请求**没拿到可用响应**（`viaHeader == null`，或被拒 `__status`）→ 降级；
 *   · 扩展版 + 响应里**明确回显**了 `tokenChecked`/`tokenSource` 且表示"没读到头" → 降级
 *     （新助手确认走的是 query 通道，这里降级是它自己要的）；
 *   · 扩展版 + 拿到合法助手响应但**完全没有回显字段**（旧助手不认识这个头）→ 降级
 *     （兼容旧助手的唯一路径；见文件顶部注释）。
 * 换句话说：**只有服务端证明"它读到了头"才不降级**。
 *
 * 现状说明（核实过助手仓）：`easysub_helper/net/server.py` 的 `_token_from_request` **会**读
 * `X-EasySub-Token`（先 query 后 header），但 `/api/pair/info` **不回显** tokenSource/tokenChecked。
 * 所以令牌有效时靠 `paired: true` 走"服务端读到了"这条（不降级、URL 里没有令牌）；
 * 令牌无效/未配对时仍会降级一次 —— 因为"旧助手忽略头"与"新助手读到但令牌无效"在客户端
 * 无法区分，不降级就会让旧助手用户被误判成"没配过"。
 * 彻底消除 URL 里的令牌需要助手仓回显 tokenChecked/tokenSource（跨仓改动）；届时这条判定
 * 会自动生效（回显"header 已读"时不再降级）。
 */
export function shouldFallbackToQuery(viaHeader: any, extension: boolean): boolean {
  if (!extension) return true;
  if (!viaHeader || viaHeader.__status) return true;
  const echoed = 'tokenChecked' in viaHeader || 'tokenSource' in viaHeader;
  if (!echoed) return true;
  return !(viaHeader.tokenChecked === true || viaHeader.tokenSource === 'header');
}

/**
 * 探测**单个**端口，分两步：
 *   ① 不带令牌问一次，确认"这确实是助手"（`/api/pair/info` 本就不需要鉴权）；
 *   ② 确认之后**才**带令牌复探，拿这个浏览器是否配过的准确答案。
 *
 * 为什么要分两步：探测会扫最多 21 个端口，若一上来就带令牌，本机任意占用这些端口的进程
 * 都能拿到"可以换本机音频流"的令牌 —— 暴露面从 1 个端口扩到 21 个。
 *
 * 令牌怎么带（台账 S1）：**优先请求头**，尽量不让它出现在 URL 里（URL 会进服务端访问日志
 * /HAR/截图）。但要按宿主区分：
 *   · 扩展页有 host_permissions，请求不受 CORS 约束、也不会触发预检 → 直接用头；
 *   · 网页版必须继续用 `?token=`：自定义头会让浏览器先发 OPTIONS 预检，而助手的
 *     `/api/pair/info` 目前没有预检处理，加了头反而会让"探测不到助手"。
 * 旧助手只认 query → 头没被认时**降级一次**（与改造前行为一致，只是多一个请求，
 * 且只在"这个端口真的是助手"时才会发生）。
 */
async function probePort(port: number, token?: string): Promise<HelperInfo | null> {
  const url = `${helperBaseUrl(port)}/api/pair/info`;
  const first = await fetchJson(url, undefined, PROBE_TIMEOUT_MS).catch(() => null);
  // /api/pair/info 无鉴权且必定 200；拿到 __status 说明被拒（CORS/其它服务），不算助手
  if (!first || first.__status || first.app !== 'easysub-helper') return null;
  let data = first;
  let tokenChecked = false;
  if (token) {
    // 头探测的响应（只有扩展端会发；网页版没有这条路，见文件顶部注释）
    let viaHeader: any = null;
    if (IS_EXTENSION) {
      // ① 请求头（新助手）：令牌不再出现在 URL 里
      viaHeader = await fetchJson(url, { headers: { [TOKEN_HEADER]: token } },
        PROBE_TIMEOUT_MS).catch(() => null);
      if (tokenSeenByServer(viaHeader)) {
        data = viaHeader;
        tokenChecked = true;            // 只有真的问出来了才敢说"助手答了"
      }
    }
    if (!tokenChecked && shouldFallbackToQuery(viaHeader, IS_EXTENSION)) {
      // ② 降级：旧助手只认 query；网页版也只能走这条（CORS 预检限制，见上方注释）。
      //    头已经成功过就绝不重复发 —— 避免每次探测都多一个请求。
      const viaQuery = await fetchJson(`${url}?token=${encodeURIComponent(token)}`, undefined,
        PROBE_TIMEOUT_MS).catch(() => null);
      if (viaQuery && !viaQuery.__status) {
        data = viaQuery;
        tokenChecked = true;
      }
    }
  }
  return {
    port,
    version: String(data.version || ''),
    paired: data.paired === true,
    api: typeof data.api === 'number' ? data.api : undefined,
    pairingRequired: typeof data.pairingRequired === 'boolean' ? data.pairingRequired : undefined,
    tokenChecked,
    paused: data.paused === true,
    lang: String(data.lang || ''),
    platform: String(data.platform || ''),
  };
}

/**
 * 探测本机助手。**并行**打候选端口、取最先成功的一个——
 * 串行 21 个端口在"没有助手"时要等十几秒，面板初始化不能这么慢。
 *
 * `full=false`（默认）只探"记住的端口 + 8790/8791/8792"：面板一打开就扫 21 个端口，
 * 助手刚好没开时会在控制台刷一片 ERR_CONNECTION_REFUSED（用户实测吐槽过）。
 * 用户主动选「桌面助手」或点「开始」时用 `full=true`，这时才值得为端口漂移找一遍。
 */
export async function probeHelper(
  opts: { full?: boolean; token?: string; ports?: number[] } = {},
): Promise<HelperInfo | null> {
  // 指定端口优先：面板里"手动填端口"那条路要能直接探用户输入的那一个
  // 坑（复审抓到的**无限循环**）：这里以前是 `(await storedPort()) ?? (await storedPreferredPort())`
  // —— 已配对用户的 storage 里必然有旧会话端口，`??` 于是把用户**手填的端口整个吃掉**：
  // 填 9000 → 探到 → 存下 → 重新开始 → 又只探 8790–8810 → 同一个离线框弹回来，页内没有出路。
  // 现在交给 probePortsFor（纯函数、**有单测护着调用点**）：手填的排前面，会话端口也保留。
  let ports = opts.ports;
  if (!ports || !ports.length) {
    const [sessionPort, preferredPort] = await Promise.all([storedPort(), storedPreferredPort()]);
    // 内存兜底：写 storage 失败时（隐私模式/配额），手填的端口至少本次会话内还算数，
    // 否则"存不下 → 下次不探 → 同一个框弹回来"的循环会以更隐蔽的方式复活（复审 minor-5）。
    // C-4：优先级反过来 —— **内存优先**。memoryPreferredPort 只在"本次页面生命周期内用户
    // 手填过"时非空，而 saveHelperPreferredPort 是先写内存再写 storage，所以它天然至少与
    // storage 一样新。以前 storage 旧值在前，写失败时用户刚填的新端口会被旧值挡住 →
    // "存不下 → 下次仍只探旧端口 → 离线框弹回"的循环在该子情形里依然成立。
    ports = probePortsFor(sessionPort, memoryPreferredPort ?? preferredPort, opts.full === true);
  }
  // 带令牌探测是**必须**的：助手侧 `paired` 的语义是"本次请求带的令牌是否有效"
  // （server.py handle_pair_info + _token_from_request），不带令牌恒为 false —— 那样每次打开
  // 面板都会被当成"没配对过"，逼用户重输配对码，"只配一次"的承诺直接失效。
  const results = await Promise.all(ports.map((port) => probePort(port, opts.token)));
  const found = results.filter((x): x is HelperInfo => !!x);
  if (!found.length) return null;
  // 优先"已配对"的那一个（多开助手/换端口时更符合用户预期）
  found.sort((a, b) => Number(b.paired) - Number(a.paired));
  return found[0];
}

/** 记住用户手动指定的端口：下次探测（含 quick 探测）会优先打它。 */
export async function saveHelperPreferredPort(port: number): Promise<void> {
  memoryPreferredPort = port;                    // 见 probeHelper 里的"内存兜底"
  try {
    await storage.set({ [PREFERRED_PORT_KEY]: port });
  } catch { /* 存不下也不致命：内存里还留着，本次会话内仍然会探它 */ }
}

//: 手填端口的内存副本（storage 写失败时的兜底，见 probeHelper）
let memoryPreferredPort: number | undefined;

/** 读回用户手填并成功探到过的端口（离线框用它预填输入框）。 */
export async function loadHelperPreferredPort(): Promise<number | undefined> {
  // P3-4b：与 probeHelper 的内存兜底一致 —— 隐私模式/配额导致 storage 写失败时，
  // 手填端口只在内存里，这里不回退就会让离线框的预填值凭空消失。
  // C-4：同样改为**内存优先**（见 probeHelper 的注释）：内存值只在本次页面生命周期内
  // 用户手填过时才存在，天然是最新意图；storage 里的可能是更早的旧端口。
  return memoryPreferredPort ?? (await storedPreferredPort());
}

async function storedPreferredPort(): Promise<number | undefined> {
  try {
    const r = await storage.get(PREFERRED_PORT_KEY);
    const value = r?.[PREFERRED_PORT_KEY];
    // C-3：与 storedPort（上方）和 helper-ports.helperPorts 同口径 —— 必须是 [1, 65535] 的
    // 整数。旧数据/被手改的 storage 里可能是 0.5、70000、字符串或 NaN，拿去做探测只会
    // 白打一次请求（甚至让 URL 拼出非法端口）。
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 给助手的错误消息补一句"接下来做什么"（两端共用，避免两边各写一份）。
 *
 * 坑（可用性审查 S12）：采集中途失败时，页面只说"错误：采集中断…"，用户不知道还要回
 * 助手窗口点一次「启动」——他再点「开始」只会撞到 ERR_PAUSED，等于同一次故障要兜两圈。
 */
export function appendHelperErrorHint(message: string, code: string | undefined, lang: string): string {
  if (code !== 'capture_failed') return message;
  return message + ' ' + tSync(lang, 'helperCaptureFailedHint');
}

export async function loadHelperSession(): Promise<HelperSession | null> {
  try {
    const r = await storage.get(SESSION_KEY);
    const s = r?.[SESSION_KEY];
    // 坑（独立审查抓的）：空串 token 也算"没有会话"。否则 storage 里留了个 `token: ""` 时，
    // 第二步复探必然问不出答案（tokenChecked=false）→ 上层按"瞬时失败"保留这条死会话 →
    // 永远静音、而且连配对框都不弹，用户完全没有出路。
    if (!s || typeof s.token !== 'string' || !s.token || typeof s.port !== 'number' || !s.port) {
      return null;
    }
    return { port: s.port, token: s.token, label: s.label, pairedAt: s.pairedAt };
  } catch {
    return null;
  }
}

export async function saveHelperSession(session: HelperSession): Promise<void> {
  try {
    await storage.set({ [SESSION_KEY]: session });
  } catch {
    // 台账 W3：storage.set 现在会 reject（Web 配额满/隐私模式）。配对流程的两个调用点
    // 都没有接住它 —— 一处会让"配对成功后的关框/日志/续跑"整段中断，另一处是 fire-and-forget
    // 产生未处理 rejection。写失败只影响"下次记住这段会话"，本次内存里的 helperSession 仍可用。
  }
}

export async function pairHelper(port: number, code: string, label?: string): Promise<PairSuccess | PairFailure> {
  const data = await fetchJson(`${helperBaseUrl(port)}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, label: (label || navigator.userAgent || 'browser').slice(0, 80) }),
  }, PAIR_TIMEOUT_MS);
  // 2xx 正常响应
  if (data && !data.__status) {
    // 台账 HF1：token 判据必须与 loadHelperSession 的"有效会话"一致（空串=无效）。
    // 否则助手/代理返回 {ok:true, token:""} 时这里报"配对成功"、写库并继续启动，
    // 随后 startHelperSource 走 HELPER_SILENT，下次打开又要求配对（契约自相矛盾）。
    if (data.ok === true && typeof data.token === 'string' && data.token) {
      return { ok: true, token: data.token, label: String(data.label || '') };
    }
    // 2xx 但不符合配对响应契约（ok 非 true / token 缺失或空串）。若响应自带结构化 code
    // 就保留它（个别实现用 200+{ok:false,code} 表达业务失败），否则归为 bad_response ——
    // 提示"更新助手/响应不合契约"，而不是误导成"连不上助手"。
    return {
      ok: false,
      code: typeof data.code === 'string' && data.code ? data.code : 'bad_response',
      message: String(data.message || ''),
    };
  }

  // 台账 HF2：非 2xx 要按状态细分 —— 以前一律落 'failed'，被渲染成"连不上助手/请确认助手
  // 窗口已打开"，429 限流也报成网络问题，排查方向完全错。
  if (data && typeof data.__status === 'number') {
    const status = data.__status;
    const body = data.__body || {};
    if (status === 429) {
      // 助手对连续失败做限流：语义等同"被临时锁定"（文案让用户去助手窗口点「换一个」）
      return { ok: false, code: 'locked', message: String(body.message || '') };
    }
    // 4xx 且带结构化 code：这是业务失败（bad_code / code_expired / forbidden…），保留原码。
    // 404 与 5xx 一律按"服务端拒绝/版本不匹配"处理，不让 body 里的杂项 code 误导用户。
    if (status < 500 && status !== 404 && body.code) {
      return { ok: false, code: String(body.code), message: String(body.message || '') };
    }
    return { ok: false, code: 'server_error', message: `HTTP ${status}` };
  }

  // 仅 data == null（fetch 失败/超时/CORS 被拦）才是真正的"连不上助手"
  return { ok: false, code: 'failed', message: '' };
}


export function helperErrorKey(code: string): string {
  switch (code) {
    case 'bad_code': return 'helperPairErrBadCode';
    // pairHelper 连不上助手时返回的哨兵码（message 为空）——给一句人话，别把 failed 抛给用户
    case 'failed': return 'helperPairErrNetwork';
    // 助手现在发 code_expired；`expired` 是旧版本发的，留着兜底
    case 'code_expired':
    case 'expired': return 'helperPairErrExpired';
    case 'locked': return 'helperPairErrLocked';
    // 台账 HF1：2xx 但缺令牌 —— 服务端响应不合契约
    case 'bad_response': return 'helperPairErrBadResponse';
    // 台账 HF2：非 2xx 且没有结构化业务码（含 404/5xx）—— 助手拒绝了这次配对
    case 'server_error': return 'helperPairErrServer';
    case 'no_code': return 'helperPairErrNoCode';
    // 助手窗口的「启动/暂停」总开关处于暂停（默认）：不是错误，是等用户去按启动
    case 'paused': return 'helperPaused';
    default: return 'helperPairErrGeneric';
  }
}

//: 配对阶段才会出现的 code；其它（capture_failed / backend_unavailable / resample_unavailable …）
//: 都是**运行期**错误，不能再套"配对失败"的文案 —— 那会把用户引去重新配对。
const PAIRING_CODES = ['bad_code', 'code_expired', 'expired', 'locked', 'no_code',
                       'failed', 'forbidden', 'not_paired', 'bad_response', 'server_error'];

export function helperErrorMessage(code: string, fallback: string, lang: string): string {
  const language = lang || 'zh_CN';
  if (code !== 'paused' && PAIRING_CODES.indexOf(code) < 0) {
    // 运行期错误：用通用的「错误：{m}」，让助手给的 message 说话
    return tSync(language, 'errorPrefix').replace('{m}', fallback || code);
  }
  const key = helperErrorKey(code);
  const text = tSync(language, key);
  if (text.indexOf('{m}') >= 0) return text.replace('{m}', fallback || '');
  return text || fallback || '';
}

export interface HelperSourceOptions {
  port: number;
  token: string;
  /** PCM 交给宿主（宿主再喂 engine.feedMicChunk）——**唯一的音频出口** */
  onPcm: (samples: Float32Array, sampleRate: number) => void;
  onError?: (message: string, code?: string) => void;
  log?: (message: string) => void;
  /** 错误文案语言（宿主显式给；i18n 的 getLang 是异步的，同步回调里用不了） */
  lang?: string;
}

/**
 * 助手音频源：连 WS、收裸 PCM 帧，直接交给引擎的 feedMicChunk。
 *
 * 帧契约（助手侧 protocol.py 声明）：**裸 f32le、单声道、16 kHz、20 ms = 320 样本 = 1280 字节**，
 * 定长无包头 —— 所以这里不需要缓冲或重排，收到就能喂。
 */
export class HelperSource {
  private opts: HelperSourceOptions;
  private ws: WebSocket | null = null;
  private stopping = false;
  /** 这次连接是否**真的建立过**（onopen 过的）。用来区分"启动失败"与"运行中掉线"。 */
  private opened = false;
  private sampleRate = HELPER_SAMPLE_RATE;
  /** P3-2：助手音频帧处理异常只警告一次（避免每帧刷屏）。 */
  private pcmErrorWarned = false;

  constructor(opts: HelperSourceOptions) {
    this.opts = { ...opts };
  }

  start(): void {
    if (this.ws) return;
    this.stopping = false;
    // 坑：`opened` 必须**每次建连时重置**。它描述的是"这一次连接有没有 onopen 过"，
    // 而实例可能被复用（宿主复用 / 将来改成单例）：若沿用上一轮的值，一条从没连上的
    // 新连接会被判成"连上后掉线"→ 走 ws_closed 静音降级而不是 never_connected ERROR，
    // 于是幽灵会话（界面在跑、永远没字幕、也不报错）又回来了。
    // sampleRate 同理：新连接的 hello 会重新声明，但建连时先归零更稳妥。
    this.opened = false;
    this.sampleRate = HELPER_SAMPLE_RATE;
    this.log(`连接桌面助手 127.0.0.1:${this.opts.port}`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(helperWsUrl(this.opts.port, this.opts.token));
    } catch (e: any) {
      // 坑：这里**不能**把浏览器给的原始异常串当提示——Chrome 这类消息通常内嵌完整 URL
      // （含 `?token=`），会被面板日志原样记下来（独立审查指出）。所以 UI 走本地化文案，
      // 控制台也只留异常**名字**（连名字都别带 URL）。
      console.log('[桌面助手] WebSocket 构造失败:', e?.name || 'Error');
      this.opts.onError?.(tSync(this.opts.lang || 'zh_CN', 'helperConnectFailed'), 'connect_failed');
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.opened = true;
      this.log('已连接，请求开始采集');
      try {
        // 坑（独立审查 ③）：以前恒发 source:'system' —— 助手侧"消息里的 source 优先"，于是
        // `easysub-helper --no-gui --source mic` 实际采的却是系统音频（横幅还写着"麦克风"）。
        // 音源交给助手自己的 default_source/_capture_source 决定，页面不替用户做选择。
        ws.send(JSON.stringify({ type: 'start' }));
      } catch { /* 刚打开就断开：下面的 onclose 会报错 */ }
    };
    ws.onmessage = (ev) => this.handleMessage(ev);
    ws.onerror = () => {
      // onerror 之后一定会有 onclose，报错统一放 onclose，避免重复弹两次
    };
    ws.onclose = () => {
      // 坑：WebSocket.close() 的回调是异步的。stop() 后立刻 start() 时，旧连接迟到的
      // onclose 会无条件把 this.ws 清成 null —— 清掉刚建立的新连接，然后按旧连接状态
      // 报错，正好复现"停止后马上开始却连不上/幽灵会话"。只处理当前连接的事件。
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopping) return;
      // 坑（用户澄清的规则："没连上就不该开始"）：**从没连上过**与"连上后断了"必须分开——
      //   * 从没连上（握手被拒/助手刚退出）：它就是一次失败的启动，必须走 ERROR 把会话停掉，
      //     否则页面看着在跑、其实一句字幕都不会有（用户抱怨的就是这个）；
      //   * 连上过再断（助手中途退出）：保持静音降级，不拆会话（决定 3）。
      // 协议里握手相关的两个码不是静音码，所以 ERROR 分支会收敛掉这场会话。
      if (!this.opened) {
        this.opts.onError?.(tSync(this.opts.lang || 'zh_CN', 'helperNeverConnected'), 'never_connected');
        return;
      }
      // 非主动关闭：明确告诉用户，别让它变成"界面在跑、永远没字幕"的幽灵会话
      this.opts.onError?.(tSync(this.opts.lang || 'zh_CN', 'helperWsClosed'), 'ws_closed');
    };
  }

  stop(): void {
    this.stopping = true;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try { ws.send(JSON.stringify({ type: 'stop' })); } catch { /* 已断开 */ }
    try { ws.close(); } catch { /* 同上 */ }
  }

  private handleMessage(ev: MessageEvent): void {
    const data = ev.data;
    if (typeof data === 'string') {
      let msg: any = null;
      try { msg = JSON.parse(data); } catch { return; }
      switch (msg?.type) {
        case 'hello': {
          // P3-2：`||` 只挡 falsy —— 0.5 / 1e9 / 负数会一路传到 resample（放大倍率失控 → OOM，
          // 负值还会抛 RangeError）。只接受 [8000, 192000] 内的有限数，否则回默认值。
          const rate = Number(msg.sampleRate);
          this.sampleRate = Number.isFinite(rate) && rate >= 8000 && rate <= 192000
            ? rate
            : HELPER_SAMPLE_RATE;
          break;
        }
        case 'error': {
          // 优先用页面自己的 i18n 按稳定 code 渲染（助手带的 message 是桌面端语言的兜底）。
          // 例：助手窗口处于暂停 → code='paused' → 页面按自己的语言说"去助手窗口点启动"。
          const code = String(msg.code || 'error');
          // 坑（遗留清单核实 #3）：助手在协议里带了 `fatal`，页面却从来没读 ——
          // 于是助手明确标了 `fatal: false` 的可恢复提示（例如 `bad_message`，只是协议漂移）
          // 也会走 ERROR 分支，把整场识别连模型一起拆掉。尊重助手自己的判断，
          // 静音清单只当**老版本助手**（不发 fatal）时的兜底。
          const recoverable = msg.fatal === false;
          // 可恢复时用助手自己那句（准确）而不是把 bad_message 硬套成"暂停"文案；
          // 路由用的 code 换成静音类，让上层只记日志 + 提示、不拆会话。
          const text = recoverable
            ? (String(msg.message || '') || helperErrorMessage(code, '', this.opts.lang || 'zh_CN'))
            : helperErrorMessage(code, String(msg.message || ''), this.opts.lang || 'zh_CN');
          this.opts.onError?.(text, recoverable ? 'paused' : code);
          break;
        }
        default:
          break;
      }
      return;
    }
    if (data instanceof ArrayBuffer) {
      if (data.byteLength % 4 !== 0) return;      // f32le 帧长必须是 4 的倍数，坏帧直接丢
      const f32 = new Float32Array(data);
      if (!f32.length) return;
      // P3-2：坏帧/下游异常不能冒到 ws.onmessage（那里没有 try）—— 一次异常就会打断整个
      // 音频回调（表现为助手音源静默，控制台只有一条未捕获异常）。只警告一次，避免刷屏。
      try {
        this.opts.onPcm(f32, this.sampleRate);
      } catch (e) {
        if (!this.pcmErrorWarned) {
          this.pcmErrorWarned = true;
          console.warn('[EasySub] 助手音频帧处理异常（已忽略该帧）:', e);
        }
      }
      return;
    }
    // 其它（Blob 等）：正常路径不该出现，留痕便于排障
    this.log('收到非预期帧类型: ' + Object.prototype.toString.call(data));
  }

  private log(message: string): void {
    this.opts.log?.(`[桌面助手] ${message}`);
  }
}
