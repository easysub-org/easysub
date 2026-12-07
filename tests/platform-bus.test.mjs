// 消息总线的回归测试（Web 路径；扩展路径用假 chrome 模拟）。
//
// 背景（本轮复审抓到的 bug）：
// `onHostMessage` 在扩展分支只写了 `if (handler(msg) === true) return true;`。
// 但宿主 handler 是允许返回 **Promise** 的（web/host.ts 的 GET_STATUS 就是异步回源 storage），
// 而 Promise 既 !== true、也不会自动把结果送回去 —— 于是 MV3 里这条应答通道被**静默丢弃**：
// 面板 await sendToHost({type:'GET_STATUS'}) 永远拿到 undefined，且没有任何报错。
// 这组用例把三种返回形态的契约钉死：Promise / 同步值 / undefined。
//
// 注意：`IS_EXTENSION` 是模块加载时求值的常量，所以模拟扩展必须先装好假 chrome 再 **动态 import**。
// 又因为 `npm test` 用了 `--test-isolation=none`（所有测试文件共享一个进程、一个模块缓存），
// 别的测试文件很可能已经先把 `../src/platform.ts` 加载过一遍（那时没有 chrome，IS_EXTENSION=false）。
// 所以这里用 **带 query 的 URL** 让 Node 重新加载一份独立模块实例 —— 它求值时假 chrome 已就位。
import test from 'node:test';
import assert from 'node:assert/strict';
import './ts-resolve-hooks.mjs';

/** 装一个最小可用的假 chrome（只够 platform.ts 判 IS_EXTENSION + 注册监听器） */
function installFakeChrome() {
  const listeners = [];
  globalThis.chrome = {
    runtime: {
      id: 'fake-extension-id',
      getURL: (p) => `chrome-extension://fake/${p}`,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async () => undefined,
    },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
  };
  return listeners;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

let chromeListeners;
let platform;

// 只在这个文件里装一次假 chrome：IS_EXTENSION 求值后就固定了。
chromeListeners = installFakeChrome();
//: `?ext` 让这份 platform.ts 成为**独立实例**（不与其它测试文件共享的那份串味）
platform = await import('../src/platform.ts?ext');

// 清场：后面的测试文件不该意外看到"这是个扩展"（否则它们会走错分支）
test.after(() => { delete globalThis.chrome; });

test('前置：模拟环境确实被判成扩展（否则后面的用例测的是 Web 分支）', () => {
  assert.equal(platform.IS_EXTENSION, true);
});

test('handler 返回 Promise → 监听器返回 true 保持通道打开，落地后才 sendResponse', async () => {
  const before = chromeListeners.length;
  platform.onHostMessage(async (msg) => {
    if (msg?.type !== 'GET_STATUS_ASYNC') return undefined;
    await flush();                       // 模拟回源 storage
    return { ok: true, running: true };
  });
  assert.equal(chromeListeners.length, before + 1, '应当新注册了一个 onMessage 监听器');

  const listener = chromeListeners[chromeListeners.length - 1];
  const responses = [];
  const keepAlive = listener({ type: 'GET_STATUS_ASYNC' }, {}, (v) => responses.push(v));

  // 关键断言 1：Promise 分支必须立刻返回 true（MV3 靠它保持应答通道）
  assert.equal(keepAlive, true, 'handler 返回 Promise 时必须 return true，否则通道被关、应答丢失');
  // 关键断言 2：同步阶段还不能有应答（说明确实是异步送回去的）
  assert.deepEqual(responses, [], 'Promise 未落地前不应 sendResponse');

  await flush();
  await flush();
  assert.deepEqual(responses, [{ ok: true, running: true }], 'Promise 落地后必须把值送回去');
});

test('handler 返回同步值 → 直接作为应答，不必返回 true', () => {
  const before = chromeListeners.length;
  platform.onHostMessage((msg) => (msg?.type === 'SYNC' ? 'pong' : undefined));
  const listener = chromeListeners[chromeListeners.length - 1] ?? chromeListeners[before];
  const responses = [];
  const ret = listener({ type: 'SYNC' }, {}, (v) => responses.push(v));
  assert.deepEqual(responses, ['pong']);
  assert.notEqual(ret, true, '同步应答不需要保持通道，返回 true 会让消息通道空等');
});

test('handler 返回 undefined → 不认这条消息，不 sendResponse，也不占住通道', () => {
  platform.onHostMessage(() => undefined);
  const listener = chromeListeners[chromeListeners.length - 1];
  const responses = [];
  const ret = listener({ type: 'NOT_MINE' }, {}, (v) => responses.push(v));
  assert.equal(ret, undefined, '返回 undefined 才能让后面的监听器接手这条消息');
  assert.deepEqual(responses, []);
});

test('handler 抛错 → 不崩、不占通道（记日志后返回 undefined）', () => {
  platform.onHostMessage(() => { throw new Error('boom'); });
  const listener = chromeListeners[chromeListeners.length - 1];
  const responses = [];
  let ret;
  assert.doesNotThrow(() => { ret = listener({ type: 'THROW' }, {}, (v) => responses.push(v)); });
  assert.equal(ret, undefined, '同步抛错应降级成"不认这条消息"，而不是让异常冒到 MV3 消息循环里');
  assert.deepEqual(responses, []);
});

test('handler 返回 rejected Promise → 通道仍要被妥善收尾（送出 undefined，而不是挂着）', async () => {
  platform.onHostMessage(async () => { throw new Error('async boom'); });
  const listener = chromeListeners[chromeListeners.length - 1];
  const responses = [];
  const keepAlive = listener({ type: 'ASYNC_THROW' }, {}, (v) => responses.push(v));
  assert.equal(keepAlive, true, '拒绝也要 return true —— 否则调用方拿不到任何回包，只能干等超时');
  await flush();
  await flush();
  assert.deepEqual(responses, [undefined], '失败应收尾成 undefined 回包，别让面板一直 await');
});

test('扩展分支：sendToHost 的应答原样透传（sendMessage 返回 undefined 不抛）', async () => {
  // 注意：这条**不是** Web 分支（IS_EXTENSION=true，走的是 chrome.runtime.sendMessage）。
  // 以前它的用例名写着"Web 分支"，实际测的是扩展分支 —— 假测试，故改名。
  const got = await platform.sendToHost({ type: 'NOBODY_LISTENS' });
  assert.equal(got, undefined, '扩展分支下 sendMessage 返回 undefined 也不该抛');
});

test('Web 分支（独立模块实例）：sendToHost → onHostMessage、emitToPanel → 面板侧，两边互不串', async (t) => {
  // IS_EXTENSION 是**模块求值期**常量，所以 Web 分支必须另取一份实例：求值时 globalThis.chrome
  // 必须不存在。测完立刻把 chrome 还回去，同文件后面的扩展用例（以及别的测试文件）还得用。
  const savedChrome = globalThis.chrome;
  delete globalThis.chrome;
  // 还原：原来是"没有 chrome"就删掉属性，不是留一个值为 undefined 的 chrome
  t.after(() => {
    if (savedChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = savedChrome;
  });
  const web = await import('../src/platform.ts?web');
  assert.equal(web.IS_EXTENSION, false, '这条必须真的跑在 Web 分支上');

  // dispatch 里的异常会 console.error（MV3/页面都不该因此崩），这里静音，别污染测试输出
  const realError = console.error;
  console.error = () => {};
  t.after(() => { console.error = realError; });

  const hostSeen = [];
  const panelSeen = [];
  web.onHostMessage((msg) => {
    hostSeen.push(msg);
    return msg?.type === 'GET_STATUS' ? { ok: true, running: true } : undefined;
  });
  web.onMessageFromHost((msg) => panelSeen.push(msg));

  // ① sendToHost 命中 onHostMessage 注册的 handler，返回值即应答
  assert.deepEqual(await web.sendToHost({ type: 'GET_STATUS' }), { ok: true, running: true });
  // ② 面板侧收不到面板自己发出的请求（Web 同页收发靠两个列表隔离）
  assert.equal(panelSeen.length, 0);
  // ③ emitToPanel 只进 panelListeners，不进 hostListeners
  web.emitToPanel({ type: 'STATUS' });
  assert.deepEqual(panelSeen.map((m) => m.type), ['STATUS']);
  assert.equal(hostSeen.length, 1, 'emitToPanel 不能落到宿主 handler 上（否则宿主会自己回自己）');
  // ④ 某个 handler 抛异常 → dispatch 不炸，继续问下一个
  web.onHostMessage(() => { throw new Error('boom'); });
  web.onHostMessage((msg) => (msg?.type === 'AFTER_THROW' ? 'ok' : undefined));
  assert.equal(await web.sendToHost({ type: 'AFTER_THROW' }), 'ok');
  // ⑤ 没人认领 → undefined（调用方 await 得到 undefined，不抛）
  assert.equal(await web.sendToHost({ type: 'NOBODY_LISTENS' }), undefined);
  // ⑥ 没有任何 handler 能应答时 emitToPanel 也不该抛
  assert.doesNotThrow(() => web.emitToPanel({ type: 'NOBODY' }));
});

// 台账 W2：静态托管的目录 URL 可能没有尾斜杠（GitHub Pages 的 /easysub）。
// 直接拿它当 baseURI 解析相对路径会落到父目录（/wasm/），整页资源 404。
// resolveBase 是 resolveUrl 里那段纯逻辑，单独导出以便在这里钉死。
test('resolveBase：目录 URL 补尾斜杠，文件/根路径/已带斜杠都不重复补', () => {
  const base = (p, u) => platform.resolveBase(p, u);
  // 无扩展名、无尾斜杠 → 视作目录，补一个斜杠
  assert.equal(base('/easysub', 'https://u.github.io/easysub'), 'https://u.github.io/easysub/');
  // 已带尾斜杠 → 原样
  assert.equal(base('/easysub/', 'https://u.github.io/easysub/'), 'https://u.github.io/easysub/');
  // 根路径 → 原样（不能补成 //）
  assert.equal(base('/', 'https://u.github.io/'), 'https://u.github.io/');
  // 末段带扩展名 = 文件 → 原样（不能在 index.html 后补斜杠）
  assert.equal(base('/easysub/index.html', 'https://u.github.io/easysub/index.html'),
               'https://u.github.io/easysub/index.html');
  // baseURI 带查询串/哈希：斜杠必须补在 pathname 末尾，不能补到查询串后面
  assert.equal(base('/easysub', 'https://u.github.io/easysub?fresh=1#top'),
               'https://u.github.io/easysub/');
});

test('★ resolveBase 修掉了「wasm/ 解析到父目录」的真实故障', () => {
  const wrong = new URL('wasm/', 'https://u.github.io/easysub').href;
  assert.equal(wrong, 'https://u.github.io/wasm/', '这是要防的旧行为（父目录）');
  const fixed = new URL('wasm/', platform.resolveBase('/easysub', 'https://u.github.io/easysub')).href;
  assert.equal(fixed, 'https://u.github.io/easysub/wasm/');
});
