// 字幕浮窗外壳 / 跨窗口通道的回归守卫（台账 S1–S12）。
//
// 为什么混用"纯函数测试 + 源码守卫"：
//   · `clampFontSize` / `FS_DEFAULT` 是纯函数，能真跑（S1/S4 的核心就是"默认值与非法值"）；
//   · 其余几条（置顶重入闸、失联提示撤销、孤儿窗口、标题、通道停机、死分支）都长在
//     DOM/窗口生命周期里，node 里没有 document/window，跑不起来。这里退一步守"规则本身"
//     —— 每条都对应一次真实修复，删掉/改回去就会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './ts-resolve-hooks.mjs';

const shellSrc = readFileSync(new URL('../src/subtitle-shell.ts', import.meta.url), 'utf8');
const channelSrc = readFileSync(new URL('../src/web/channel.ts', import.meta.url), 'utf8');
const rectSrc = readFileSync(new URL('../src/web/subtitle.ts', import.meta.url), 'utf8');
const i18nSrc = readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8');
const { clampFontSize, FS_DEFAULT } = await import('../src/subtitle-shell.ts');

test('S1 默认字号 36，与显示端(overlay)/面板滑块(ui-body)一致', () => {
  assert.equal(FS_DEFAULT, 36, '默认字号必须是 36（曾经是 34 → 首次 A+ 无变化、A− 跳 4px）');
  // 交叉核对另外两处"同一事实源"，防止只改一头
  const overlay = readFileSync(new URL('../src/overlay.ts', import.meta.url), 'utf8');
  const uiBody = readFileSync(new URL('../src/ui-body.html', import.meta.url), 'utf8');
  assert.match(overlay, /prefs\.fontSize \|\| 36/, 'overlay 的默认字号应为 36');
  assert.match(uiBody, /id="fontSizeSlider"[^>]*value="36"/, '面板滑块默认值应为 36');
  // 基线字段必须用 FS_DEFAULT 初始化（而不是又写死一个数）
  assert.match(shellSrc, /private fontSize = FS_DEFAULT/);
  assert.doesNotMatch(shellSrc, /private fontSize = \d+/, '不要再用硬编码数字初始化基线');
});

test('S4 clampFontSize：NaN / undefined / null / 空串一律 null（不再靠 typeof 判）', () => {
  for (const bad of [NaN, undefined, null, '', 'abc', Infinity, -Infinity, {}]) {
    assert.equal(clampFontSize(bad), null, `${String(bad)} 必须被拒绝`);
  }
  // 数字与数字字符串可用（旧存储里可能是字符串）
  assert.equal(clampFontSize(30), 30);
  assert.equal(clampFontSize('40'), 40);
  // 夹到 18..72
  assert.equal(clampFontSize(1), 18);
  assert.equal(clampFontSize(200), 72);
  assert.equal(clampFontSize(FS_DEFAULT), FS_DEFAULT);
});

test('S4 源码里不再用 `typeof === number` 判字号（NaN 会穿透）', () => {
  const code = shellSrc.split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
  assert.doesNotMatch(code, /typeof\s+prefs\.fontSize\s*===\s*'number'/, 'prefs 字号必须走 clampFontSize');
  assert.doesNotMatch(code, /typeof\s+msg\.fontSize\s*===\s*'number'/, '消息字号必须走 clampFontSize');
  assert.match(code, /clampFontSize\(msg\.fontSize\)/);
  assert.match(code, /clampFontSize\(prefs\.fontSize\) \?\? FS_DEFAULT/);
});

test('S2/S3 字号落库：get+set 同链 catch，且串行化 + 值未变不写', () => {
  // 只截 persistFontSize 那一块，避免误判文件里其它 storage 调用
  const start = shellSrc.indexOf('private persistFontSize()');
  assert.ok(start > 0);
  const block = shellSrc.slice(start, start + 1200);
  assert.match(block, /this\.fontChain\.then\(/, '必须串行化（S3：连点 A± 会互相覆盖整包快照）');
  assert.match(block, /await storage\.get\('tmspeech_prefs'\)/, '留在链内重新读取最新整包');
  assert.match(block, /if \(prefs\.fontSize === size\) return;/, '值没变就不写');
  assert.match(block, /\}\)\.catch\(\(\) => \{/, 'get 与 set 必须共享同一个 catch（S2）');
});

test('S5 置顶：有重入闸，且失败要可见（不再只有 console）', () => {
  assert.match(shellSrc, /private pinBusy = false;/);
  assert.match(shellSrc, /if \(!dpi \|\| this\.pinBusy\) return;/);
  assert.match(shellSrc, /notifyPinFailed/, '失败必须走可见提示');
  assert.match(shellSrc, /key: PIN_FAILED_KEY/, '用叠层状态行提示（NOTICE 会被点击关窗）');
});

test('S6 失联提示可撤销：通道有"恢复"回调，浮窗注册它清提示', () => {
  assert.match(channelSrc, /export function setPeerBackHandler/, '通道需要"失联后恢复"回调');
  assert.match(channelSrc, /if \(wasLost\) \{/, 'dispatch 必须识别"从失联中恢复"');
  // 只匹配 `if (wasLost) {` 是假绿：把 wasLost 的取值来源改成 false，分支永远不进，正则照样命中。
  // 必须同时钉住它的来源（= 上一刻的 lostNotified），否则"恢复回调"形同虚设。
  assert.match(channelSrc, /const wasLost = lostNotified;/, 'wasLost 必须取自"上一刻是否已判失联"');
  // W4：浮窗侧判失联必须比面板侧更宽松（面板加载模型时主线程会阻塞十几秒）——
  // 两处取值和常量本身都要钉住，否则把 lostMs 统一回 8 秒测试仍全绿。
  assert.match(channelSrc, /const SUBTITLE_PEER_LOST_MS = 20000;/, '浮窗侧失联阈值必须是 20s（W4）');
  assert.match(channelSrc, /const lostMs = r === 'subtitle' \? SUBTITLE_PEER_LOST_MS : PEER_LOST_MS;/,
    '失联阈值必须按角色分流：浮窗 20s / 面板 8s');
  assert.match(rectSrc, /setPeerBackHandler\(\(\) => \{ shell\.handle\(\{ type: 'NOTICE', level: 'info', message: '' \}\)/, '恢复时要清掉提示');
});

test('S8 空配对号的孤儿窗口：不装失联看门狗，改显示专用说明', () => {
  assert.match(rectSrc, /const pairFromUrl = new URLSearchParams\(location\.search\)\.get\(PAIR_PARAM\) \|\| '';/);
  assert.match(rectSrc, /if \(pairFromUrl\) \{\s*setPeerLostHandler\(/);
  assert.match(rectSrc, /key: 'webSubtitleOrphan'/);
});

test('S9 浮窗标题用自己的文案（不再复用 appTitle）', () => {
  assert.match(shellSrc, /document\.title = tr\('floatTitle'\)/);
  assert.doesNotMatch(shellSrc, /document\.title = tr\('appTitle'\)/);
});

test('S10/S12 通道停机语义：sendToPeer 返回 void、有 stopped 闸、能摘监听并复位状态', () => {
  assert.match(channelSrc, /export function sendToPeer\(msg: any\): void/, '返回值是假承诺，改 void（S10）');
  assert.doesNotMatch(channelSrc, /return true;/, '不应再有恒真的送达承诺');
  assert.match(channelSrc, /if \(stopped\) return;/, 'stopChannel 之后不得再投递');
  assert.match(channelSrc, /let winMessageListener:/, '兜底监听必须具名（否则摘不掉）');
  assert.match(channelSrc, /window\.removeEventListener\('message', winMessageListener\)/);
  const stop = channelSrc.slice(channelSrc.indexOf('export function stopChannel()'));
  for (const field of ['peerSeen = false', 'readySent = false', 'awaitingPeerReady = true']) {
    assert.ok(stop.includes(field), `stopChannel 必须复位 ${field}`);
  }
});

test('S11 STOP_RECOGNITION 的"面板→浮窗"死分支已删（只保留自带注释说明）', () => {
  assert.doesNotMatch(rectSrc, /msg\?\.type === 'STOP_RECOGNITION'/, '该分支不可达，已删除');
});

test('新增文案 zh_CN 与 en 必须成对（S5/S8/S9）', () => {
  const block = (name) => {
    const start = i18nSrc.indexOf(`  ${name}: {`);
    assert.ok(start >= 0, `找不到语言块 ${name}`);
    return i18nSrc.slice(start, i18nSrc.indexOf('\n  },', start));
  };
  const keys = (src) => new Set([...src.matchAll(/^\s{4}([A-Za-z0-9_]+):/gm)].map((m) => m[1]));
  const zh = keys(block('zh_CN'));
  const en = keys(block('en'));
  assert.deepEqual([...zh].filter((k) => !en.has(k)), [], 'zh_CN 有而 en 缺的键');
  assert.deepEqual([...en].filter((k) => !zh.has(k)), [], 'en 有而 zh_CN 缺的键');
  for (const k of ['floatTitle', 'floatPinFailed', 'webSubtitleOrphan']) {
    assert.ok(zh.has(k) && en.has(k), `本轮新增的键 ${k} 必须在两种语言里都存在`);
  }
});
