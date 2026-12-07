// 浏览器兼容性自检（src/compat.ts）的纯函数回归测试 + 源码守卫。
//
// 覆盖本轮修的 PC1/PC2/PC3/PC8/PC9：
//   PC1 环境型 blocker（Isolated/Offscreen）失败不能按"浏览器不兼容、请换浏览器"来讲；
//   PC2 「已看过」记忆（SEEN_KEY）命中后仍要复核环境型 blocker；
//   PC3 iOS 上 EdgiOS/CriOS/FxiOS 必须与 Safari 同一档（family=safari），
//       否则同一台 iPhone 换个浏览器结论就不同；
//   PC8 pageOk 的恒真或项、PC9 compatLang 死变量（源码守卫）。
//
// 注意（踩过的坑）：`npm test` 用 `--test-isolation=none` —— 所有测试文件共享**同一个进程与
// 全局对象**，而且文件之间是**并发**跑的。所以这里**绝不能**"先改全局、过一会儿再还原"：
// 曾在测试里把 `globalThis.window` 换成假对象，结果 punctuator 测试并发读到的是假 window
// （`window.__punctuator` 变 undefined），它就从"用模型"退化成"规则标点"而偶发失败。
// 现在的写法是 withNavigator/withWindow：同步改 → 同步用 → finally 立刻还原，中间没有 await，
// 其它文件不可能插进来。
import test from 'node:test';
import assert from 'node:assert/strict';
import './ts-resolve-hooks.mjs';

// ts-resolve-hooks 注册的是**求值期**钩子，静态 import 的模块图在它之前就已解析完，
// 所以带相对导入的 .ts 必须等钩子生效之后再动态 import（与本目录其它测试一致）。
const { strings } = await import('../src/i18n.ts');
const { compatOutcome, blockerEnvBroken, detectBrowser, isIosLike } = await import('../src/compat.ts');

//: 真实 UA 采样（只保留判定需要的片段）
const UA = {
  edgeIOS: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/130.0.2849.0 Mobile/15E148 Safari/604.1',
  chromeIOS: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1',
  firefoxIOS: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/131.0 Mobile/15E148 Safari/605.1.15',
  safariIOS: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  ipadDesktopUA: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  safariDesktop: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  edgeDesktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  edgeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36 EdgA/130.0.0.0',
  chromeDesktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  firefoxDesktop: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
};

/** 临时换一份 navigator，**同步**跑完 fn 后立刻还原（见文件头：绝不留到 after 里）。 */
function withNavigator(ua, fn, { maxTouchPoints = 0 } = {}) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  try {
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: ua, maxTouchPoints }, configurable: true,
    });
    return fn();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete globalThis.navigator;
  }
}

/** 临时换一份 window（只给 blockerEnvBroken 读 crossOriginIsolated），同步还原。 */
function withWindow(value, fn) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  try {
    Object.defineProperty(globalThis, 'window', { value, configurable: true });
    return fn();
  } finally {
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else delete globalThis.window;
  }
}

// —— PC3：iOS 三种浏览器与 Safari 同档；桌面/安卓 Edge 不受影响 ——
test('PC3：iPhone 上 Edge/Chrome/Firefox/Safari 一律 family=safari（WebKit），名字仍按真实浏览器显示', () => {
  for (const [ua, name] of [
    [UA.edgeIOS, 'Microsoft Edge (iOS)'],
    [UA.chromeIOS, 'Chrome (iOS)'],
    [UA.firefoxIOS, 'Firefox (iOS)'],
    [UA.safariIOS, 'Safari'],
  ]) {
    const got = withNavigator(ua, () => detectBrowser());
    assert.equal(got.family, 'safari',
      `iOS 上所有浏览器都是 WebKit —— ${name} 不能落到受支持的 Chrome/Edge 档（同一台 iPhone 换浏览器结论必须一致）`);
    assert.equal(got.name, name);
  }
});

test('PC3：iPadOS 伪装桌面 UA（Macintosh + 多点触控）也按 iOS 处理', () => {
  assert.equal(withNavigator(UA.ipadDesktopUA, () => isIosLike(), { maxTouchPoints: 5 }), true);
  assert.equal(withNavigator(UA.ipadDesktopUA, () => detectBrowser(), { maxTouchPoints: 5 }).family, 'safari');
  // 同一份 UA 但**不是**触屏设备 = 真的 Mac：仍按 Safari 桌面版（family=safari 本来就对）
  assert.equal(withNavigator(UA.safariDesktop, () => isIosLike()), false);
  assert.equal(withNavigator(UA.safariDesktop, () => detectBrowser()).family, 'safari');
});

test('PC3：桌面/安卓 Edge 仍是 edge（EdgiOS 只在 iOS 分支被拦），Chrome/Firefox 判定不受影响', () => {
  assert.equal(withNavigator(UA.edgeDesktop, () => detectBrowser()).family, 'edge');
  assert.equal(withNavigator(UA.edgeAndroid, () => detectBrowser()).family, 'edge');
  assert.equal(withNavigator(UA.chromeDesktop, () => detectBrowser()).family, 'chrome');
  assert.equal(withNavigator(UA.firefoxDesktop, () => detectBrowser()).family, 'firefox');
});

// —— PC1：结论行 / 下载推荐的口径 ——
const checks = (rows) => rows.map(([id, level, ok]) => ({ id, level, ok }));

test('PC1：Chrome 上"环境型 blocker"失败 → 环境类结论、不给浏览器下载推荐', () => {
  const report = {
    uaOk: true,
    score: 0,     // blocker 失败 → scoreReport 返回 0
    checks: checks([['Browser', 'blocker', true], ['Isolated', 'blocker', false], ['Version', 'important', true]]),
  };
  const out = compatOutcome(report, false);
  assert.equal(out.envBlocked, true);
  assert.equal(out.verdictKey, 'compatVerdictEnv',
    '用户就在受支持的 Chrome 上，不能说"与当前浏览器不兼容"（真正原因是站点没下发 COOP/COEP）');
  assert.equal(out.showDownload, false, '换浏览器解决不了部署问题，不能给下载推荐');
});

test('PC1：扩展平台缺 offscreen（环境型 blocker）同样走环境类结论', () => {
  const out = compatOutcome({
    uaOk: true,
    score: 0,
    checks: checks([['Browser', 'blocker', true], ['TabCap', 'important', true], ['Offscreen', 'blocker', false], ['Mobile', 'advice', false]]),
  }, false);
  assert.equal(out.envBlocked, true);
  assert.equal(out.verdictKey, 'compatVerdictEnv');
  assert.equal(out.showDownload, false);
});

test('PC1：非 blocker 的重要项失败仍按分数给建议与下载；满分不给；浏览器型失败给', () => {
  // Chrome 85 分（Display 重要项失败）：仍是"基本兼容"，可以给下载建议（保守口径与以前一致）
  let out = compatOutcome({ uaOk: true, score: 85, checks: checks([['Browser', 'blocker', true], ['Display', 'important', false]]) }, false);
  assert.equal(out.envBlocked, false);
  assert.equal(out.verdictKey, 'compatVerdictMid');
  assert.equal(out.showDownload, true);
  // Chrome 满分：不显示下载区
  out = compatOutcome({ uaOk: true, score: 100, checks: checks([['Browser', 'blocker', true]]) }, false);
  assert.equal(out.verdictKey, 'compatVerdictGood');
  assert.equal(out.showDownload, false);
  // Firefox：浏览器型失败（uaOk=false）→ 结论是"不兼容"、给下载推荐
  out = compatOutcome({ uaOk: false, score: 0, checks: checks([['Browser', 'blocker', false]]) }, false);
  assert.equal(out.verdictKey, 'compatVerdictBad');
  assert.equal(out.showDownload, true);
});

test('PC1/PC3：iOS 上不给浏览器下载推荐（装任何浏览器都没用）', () => {
  const out = compatOutcome({ uaOk: false, score: 0, checks: checks([['Browser', 'blocker', false]]) }, true);
  assert.equal(out.showDownload, false, 'iOS 上"换个浏览器"解决不了问题，只会误导');
});

// —— PC2：SEEN_KEY 记忆命中后要复核环境型 blocker ——
test('PC2：blockerEnvBroken 在未隔离时为真、已隔离时为假（同步、零网络）', () => {
  assert.equal(withWindow({ crossOriginIsolated: false }, () => blockerEnvBroken()), true,
    '未隔离 = 环境型 blocker 失败，记忆必须让路（继续弹）');
  assert.equal(withWindow({ crossOriginIsolated: true }, () => blockerEnvBroken()), false,
    '已隔离 = 记忆可以正常生效（不重复打扰）');
});

test('PC2 源码守卫：runCompatCheck 命中 SEEN_KEY 后仍调用 blockerEnvBroken', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/compat.ts', import.meta.url), 'utf8');
  assert.match(src, /seen === navigator\.userAgent && !blockerEnvBroken\(\)/,
    '记忆命中后必须复核环境型 blocker，否则环境退化（换托管/SW 失效）时 0 分结论再也不弹');
});

// —— 文案：新增键必须中英成对（漏一侧会直接显示键名） ——
test('i18n：PC1/PC3 新增的 4 个键中英成对', () => {
  for (const key of ['compatVerdictEnv', 'compatEnvFixWeb', 'compatEnvFixExt', 'compatIosNote']) {
    assert.ok(strings.zh_CN?.[key], `zh_CN 缺 ${key}`);
    assert.ok(strings.en?.[key], `en 缺 ${key}`);
  }
});

// —— PC8 / PC9：源码守卫（纯函数化会牵动 DOM 渲染，这里钉住"不再回退"） ——
test('PC8/PC9 源码守卫：pageOk 不再有恒真的 HAS_PAGE_SOURCE 或项；compatLang 死变量已删', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/compat.ts', import.meta.url), 'utf8');
  assert.ok(!/HAS_PAGE_SOURCE\s*&&\s*report\.checks\.some/.test(src),
    'TabCap.ok 本身就含 HAS_PAGE_SOURCE，再写一个或项是恒真死逻辑（PC8）');
  assert.match(src, /const pageOk = report\.checks\.some\(\(c\) => c\.id === 'TabCap' && c\.ok\);/);
  // 只查"变量声明/赋值"，别误伤 DOM 元素 id：getElementById('compatLang') 是 ui-body 里
  // 弹窗内语言按钮的 id，必须保留（它长得像变量名，所以这里带 '=' 一起匹配）
  assert.ok(!/\bcompatLang\s*=/.test(src), 'compatLang 只写不读，应已删除（PC9）');
});
