// 消息总线的回归测试（Web 路径；扩展侧只验证"不该再挂监听器"的契约）。
//
// 历史背景：`onHostMessage` 曾经有一个扩展分支（注册 chrome.runtime.onMessage 并当场应答，
// 559a4be 还为它补过 Promise 应答）。但它的唯一调用方是 web/host.ts（只打进 dist-web），
// 那条分支是死代码；真被扩展侧复用还会和 background 自己的监听器**双重 sendResponse**
// （Chrome 只采纳第一个，谁应答取决于注册顺序，极难排查）。PC7 起该分支已删除：
// `onHostMessage` 只把 handler 放进 Web 侧的 hostListeners，扩展用 background 的 onMessage。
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

// PC7：扩展分支已删除。`onHostMessage` 的唯一调用方是 web/host.ts（只进 dist-web），
// 扩展侧再挂一个 chrome.runtime.onMessage 会与 background 自己的监听器双重 sendResponse。
test('PC7 契约：扩展实例里 onHostMessage 不再往 chrome.runtime 注册监听器（仅 Web 宿主用）', () => {
  const before = chromeListeners.length;
  const ret = platform.onHostMessage(() => 'extension-must-not-answer-here');
  assert.equal(ret, undefined);
  assert.equal(chromeListeners.length, before,
    '扩展侧只应有 background 自己的 onMessage；再挂一个会导致双重 sendResponse（谁应答不可预期）');
});

test('PC7 源码守卫：onHostMessage 只注册到 hostListeners，不再有扩展分支', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/platform.ts', import.meta.url), 'utf8');
  const at = src.indexOf('export function onHostMessage');
  assert.ok(at > 0, '应当能找到 onHostMessage 定义');
  // 只取这个函数的函数体（到第一个顶格 '}' 为止）——600 字符窗口会连带下一个
  // onMessageFromHost（它本来就该用 chrome.runtime.onMessage，别误判）
  const rest = src.slice(at);
  const end = rest.indexOf('\n}');
  assert.ok(end > 0, '应当能找到 onHostMessage 的结尾');
  const body = rest.slice(0, end + 2);
  assert.ok(!/chrome\.runtime\.onMessage/.test(body), 'onHostMessage 里不该再触碰 chrome.runtime.onMessage');
  assert.match(body, /hostListeners\.push\(handler\);/);
});

test('扩展分支：sendToHost 的应答原样透传（哨兵值必须一模一样）', async () => {
  // 注意：这条**不是** Web 分支（IS_EXTENSION=true，走的是 chrome.runtime.sendMessage）。
  // 旧断言是 assert.equal(got, undefined) —— 而 undefined 恰好也是"异常被 catch 吞掉"的结果，
  // 所以它区分不了透传与吞错。这里让 stub 返回哨兵值，只有真透传才能拿到它。
  const SENTINEL = { __ok: 1 };
  const realSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async () => SENTINEL;
  try {
    assert.equal(await platform.sendToHost({ type: 'NOBODY_LISTENS' }), SENTINEL,
      '扩展分支必须把 sendMessage 的应答原样返回，而不是吞掉');
  } finally {
    globalThis.chrome.runtime.sendMessage = realSend;
  }
});

test('扩展分支：sendMessage 抛异常 → sendToHost 返回 undefined 且不抛', async () => {
  const realSend = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = () => { throw new Error('broken host'); };
  try {
    // platform.ts 把同步抛包在 try/catch 里，契约是退化成 undefined（调用方 await 得到 undefined）
    assert.equal(await platform.sendToHost({ type: 'NOBODY_LISTENS' }), undefined);
  } finally {
    globalThis.chrome.runtime.sendMessage = realSend;
  }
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
  // PC5：**带点的目录**（GitHub Pages 仓库名 easysub.v2 / 自建站 /app/1.2）仍是目录，
  // 以前"末段含点即当文件"会漏补斜杠，资源照样解析到父目录
  assert.equal(base('/easysub.v2', 'https://u.github.io/easysub.v2'), 'https://u.github.io/easysub.v2/');
  assert.equal(base('/app/1.2', 'https://h/app/1.2'), 'https://h/app/1.2/');
  assert.equal(base('/easysub.v2', 'https://u.github.io/easysub.v2?fresh=1'), 'https://u.github.io/easysub.v2/');
  // PC5：已知静态文件后缀 → 原样（不补斜杠）
  assert.equal(base('/easysub/app.js', 'https://u.github.io/easysub/app.js'),
               'https://u.github.io/easysub/app.js');
  assert.equal(base('/easysub/wasm/sherpa-onnx-wasm-main-asr.data',
                    'https://u.github.io/easysub/wasm/sherpa-onnx-wasm-main-asr.data'),
               'https://u.github.io/easysub/wasm/sherpa-onnx-wasm-main-asr.data');
});

test('★ resolveBase 修掉了「wasm/ 解析到父目录」的真实故障', () => {
  const wrong = new URL('wasm/', 'https://u.github.io/easysub').href;
  assert.equal(wrong, 'https://u.github.io/wasm/', '这是要防的旧行为（父目录）');
  const fixed = new URL('wasm/', platform.resolveBase('/easysub', 'https://u.github.io/easysub')).href;
  assert.equal(fixed, 'https://u.github.io/easysub/wasm/');
  // PC5：带点的目录名同样不能被漏掉（否则就是同一个故障的另一种地址写法）
  const fixedDotted = new URL('wasm/', platform.resolveBase('/easysub.v2', 'https://u.github.io/easysub.v2')).href;
  assert.equal(fixedDotted, 'https://u.github.io/easysub.v2/wasm/');
});

// PC6：Web 版 storage.set 的两个坑
//   ① JSON.stringify(undefined/函数/Symbol) 返回 undefined → 以前会把字面量 "undefined"
//      写进 localStorage（之后 JSON.parse 抛错，键"消失"但脏数据还在）；
//   ② 多键写入时第 N 个失败，前 N-1 个已经落盘 —— 调用方却收到 reject（"设置没保存"）。
test('PC6 storage.set（Web）：不可序列化的值整体拒绝，一个键都不写；多键不再部分落盘', async (t) => {
  const savedChrome = globalThis.chrome;
  const savedLs = globalThis.localStorage;
  delete globalThis.chrome;                       // 必须走 Web（localStorage）分支
  class FakeLS {
    #m = new Map();
    get length() { return this.#m.size; }
    key(i) { return [...this.#m.keys()][i] ?? null; }
    getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
    setItem(k, v) { this.#m.set(k, String(v)); }
    removeItem(k) { this.#m.delete(k); }
    clear() { this.#m.clear(); }
  }
  globalThis.localStorage = new FakeLS();
  t.after(() => {
    delete globalThis.localStorage;
    if (savedLs !== undefined) globalThis.localStorage = savedLs;
    if (savedChrome !== undefined) globalThis.chrome = savedChrome;
  });
  const store = await import('../src/platform.ts?store');
  assert.equal(store.IS_EXTENSION, false, '这条必须真的跑在 Web 分支上');
  const raw = (k) => globalThis.localStorage.getItem('easysub:' + k);

  // ① 正常写：单键 / 多键都能落盘，且是 JSON 序列化后的形态
  await store.storage.set({ okNum: 1, okStr: 'x' });
  assert.equal(raw('okNum'), '1');
  assert.equal(raw('okStr'), '"x"');

  // ② undefined → reject（TypeError），且不写任何键
  await assert.rejects(store.storage.set({ bad: undefined }), TypeError);
  assert.equal(raw('bad'), null, 'undefined 不能变成字面量 "undefined"');

  // ③ 多键里混一个 undefined → 一个键都不写（序列化阶段就失败，不能部分落盘）
  await assert.rejects(store.storage.set({ a: 'A', b: undefined }), TypeError);
  assert.equal(raw('a'), null, '序列化阶段失败时不能先写前一个键');
  assert.equal(raw('b'), null);

  // ④ 函数 / Symbol 同样不可序列化
  await assert.rejects(store.storage.set({ fn: () => 1 }), TypeError);
  assert.equal(raw('fn'), null);
  await assert.rejects(store.storage.set({ sym: Symbol('s') }), TypeError);
  assert.equal(raw('sym'), null);

  // ⑤ 读回一致（lsGet 的 JSON.parse 不会因为上面的写入而抛错）
  assert.deepEqual(await store.storage.get(['okNum', 'okStr']), { okNum: 1, okStr: 'x' });
});
