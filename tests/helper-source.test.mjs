// HelperSource 的连接状态回归测试（用假 WebSocket 驱动，不碰真实网络）。
//
// 背景（本轮复审抓到的 bug）：`opened` 记录"这次连接有没有 onopen 过"，用来区分
//   · 从没连上（握手被拒/助手刚退出）→ never_connected → 必须走 ERROR 停掉会话；
//   · 连上过再掉线（助手中途退出）→ 静音降级，不拆会话。
// 但它**没有在 start() 里重置**。一旦实例被复用（宿主复用/将来改成单例），
// 一条从没连上的新连接会读到上一轮留下的 opened=true，于是被判成"连上后掉线"，
// 走进静音降级而不是 ERROR —— 幽灵会话（界面在跑、永远没字幕、也不报错）又回来了。
import test from 'node:test';
import assert from 'node:assert/strict';
import './ts-resolve-hooks.mjs';

// 假 WebSocket：把实例记到全局，测试手动触发 onopen/onclose。
class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.binaryType = '';
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.closed = true; }
  // 测试辅助
  fireOpen() { this.onopen?.(); }
  fireClose() { this.onclose?.(); }
}

// 坑（Q4，--test-isolation=none）：全局是跨测试文件共享的，文件跑完必须还原真实 WebSocket，
// 否则同进程里后面的测试（以及随机顺序下的任意文件）会拿到这个假实现。
const realWebSocket = globalThis.WebSocket;
globalThis.WebSocket = FakeWebSocket;
test.after(() => {
  if (realWebSocket === undefined) delete globalThis.WebSocket;
  else globalThis.WebSocket = realWebSocket;
});

const {
  HelperSource, HELPER_SAMPLE_RATE, loadHelperPreferredPort, saveHelperPreferredPort,
  shouldFallbackToQuery,
} = await import('../src/helper.ts');
const platform = await import('../src/platform.ts');

function makeSource() {
  const errors = [];
  const logs = [];
  const src = new HelperSource({
    port: 47831,
    token: 'tok',
    lang: 'zh_CN',
    onPcm: () => {},
    onError: (message, code) => errors.push({ message, code }),
    log: (m) => logs.push(m),
  });
  FakeWebSocket.instances.length = 0;   // 只关心这个用例新建的那条
  return { src, errors, logs };
}

test('从没连上就断开 → never_connected（必须上报，让会话停下）', () => {
  const { src, errors } = makeSource();
  src.start();
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws, 'start() 应当建立 WebSocket');
  ws.fireClose();                        // 握手被拒/助手刚退出：没有 onopen
  assert.deepEqual(errors.map(e => e.code), ['never_connected']);
});

test('连上过再断开 → ws_closed（静音降级，不拆会话）', () => {
  const { src, errors } = makeSource();
  src.start();
  const ws = FakeWebSocket.instances[0];
  ws.fireOpen();
  ws.fireClose();
  assert.deepEqual(errors.map(e => e.code), ['ws_closed']);
});

test('★ 复用实例：上一轮连上过，这一轮从没连上 → 仍然必须是 never_connected', () => {
  const { src, errors } = makeSource();

  // 第一轮：连上 → 掉线（opened 被置 true 并留在实例上）
  src.start();
  const ws1 = FakeWebSocket.instances[0];
  ws1.fireOpen();
  src.stop();                            // 主动停止：stopping=true，不报错
  errors.length = 0;
  FakeWebSocket.instances.length = 0;

  // 第二轮：同一实例再 start()。这次握手直接失败（从未 onopen）
  src.start();
  const ws2 = FakeWebSocket.instances[0];
  assert.ok(ws2, 'stop() 之后 start() 必须能重新建连');
  ws2.fireClose();

  assert.deepEqual(
    errors.map(e => e.code), ['never_connected'],
    'opened 未在 start() 重置的话，这里会错报 ws_closed（静音降级）→ 幽灵会话',
  );
});

test('start() 幂等：已有连接时不重复建连', () => {
  const { src } = makeSource();
  src.start();
  src.start();
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('stop() 后 actively 关闭不发错（stopping 抑制 onclose 上报）', () => {
  const { src, errors } = makeSource();
  src.start();
  const ws = FakeWebSocket.instances[0];
  ws.fireOpen();
  src.stop();
  ws.fireClose();
  assert.deepEqual(errors, [], '用户主动停止不该弹错误');
});

test('构造 WebSocket 抛错 → connect_failed（且不留下半开的 ws）', () => {
  const { src, errors } = makeSource();
  const RealFake = globalThis.WebSocket;
  globalThis.WebSocket = class { constructor() { throw new Error('boom'); } };
  try {
    src.start();
  } finally {
    globalThis.WebSocket = RealFake;
  }
  assert.deepEqual(errors.map(e => e.code), ['connect_failed']);
});

// ================= P3-2 / P3-4b：助手音频采样率与端口兜底 =================
test('P3-2：hello 的 sampleRate 只接受 [8000, 192000] 内的有限数', () => {
  const { src } = makeSource();
  src.start();
  const ws = FakeWebSocket.instances[0];
  ws.fireOpen();
  const feed = (rate) => ws.onmessage?.({ data: JSON.stringify({ type: 'hello', sampleRate: rate }) });

  feed(0.5);
  assert.equal(src.sampleRate, HELPER_SAMPLE_RATE, '小数不能采用（resample 倍率会失控）');
  feed(1e9);
  assert.equal(src.sampleRate, HELPER_SAMPLE_RATE, '超大值回默认');
  feed(-48000);
  assert.equal(src.sampleRate, HELPER_SAMPLE_RATE, '负值回默认（以前会抛 RangeError）');
  feed(Number.NaN);
  assert.equal(src.sampleRate, HELPER_SAMPLE_RATE);
  feed(48000);
  assert.equal(src.sampleRate, 48000, '合法值照用');
  feed(8000);
  assert.equal(src.sampleRate, 8000, '下界合法');
  feed(192000);
  assert.equal(src.sampleRate, 192000, '上界合法');
  src.stop();
});

test('P3-2：onPcm 抛错不会冒到 ws.onmessage（坏帧只丢一帧，不打断回调）', () => {
  const src = new HelperSource({
    port: 47831, token: 'tok', lang: 'zh_CN',
    onPcm: () => { throw new Error('boom'); },
    onError: () => {},
    log: () => {},
  });
  src.start();
  const ws = FakeWebSocket.instances[0];
  ws.fireOpen();
  const frame = new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer;
  assert.doesNotThrow(() => ws.onmessage?.({ data: frame }), '异常必须被吞掉（ws.onmessage 没有 try）');
  src.stop();
});

// ================= C-3 / C-4：手填端口的校验口径与优先级 =================
// 坑（执行顺序）：C-3 必须在**任何 saveHelperPreferredPort 之前**跑 —— C-4 之后内存优先，
// 一旦有别的用例先写过 memoryPreferredPort，storage 里的非法值就会被合法内存值掩盖，
// 这条用例就观察不到 storedPreferredPort 的校验了（本文件里只有 P3-4b 会写内存）。
test('C-3：手填端口只接受 [1, 65535] 的整数（0.5 / 70000 / 字符串一律忽略）', async (t) => {
  const realGet = platform.storage.get;
  t.after(() => { platform.storage.get = realGet; });
  // 键名与 src/helper.ts 的 PREFERRED_PORT_KEY 一致（未导出，故写字面量）
  const cases = [
    [0.5, undefined, '小数（拿去拼 URL/探测都不合法）'],
    [70000, undefined, '越上界'],
    [0, undefined, '0 不是合法端口'],
    ['9000', undefined, '字符串不做隐式转换'],
    [Number.NaN, undefined, 'NaN'],
    [1, 1, '下界合法'],
    [65535, 65535, '上界合法'],
  ];
  for (const [stored, expected, label] of cases) {
    platform.storage.get = async () => ({ helperPreferredPort: stored });
    assert.equal(await loadHelperPreferredPort(), expected, label);
  }
});

test('C-4：storage 里是旧端口、内存里是刚填的新端口 → 内存优先', async (t) => {
  const realGet = platform.storage.get;
  const realSet = platform.storage.set;
  t.after(() => { platform.storage.get = realGet; platform.storage.set = realSet; });
  platform.storage.get = async () => ({ helperPreferredPort: 8790 });   // storage 里是旧值
  platform.storage.set = async () => { throw new Error('quota'); };    // 新值没写进去（隐私模式/配额）
  await saveHelperPreferredPort(9011);                                  // 先写内存、再写 storage（失败）
  assert.equal(await loadHelperPreferredPort(), 9011,
    '内存里的最新意图必须优先（否则"存不下 → 下次仍探旧端口 → 离线框弹回"的循环复活）');
});

test('P3-4b：storage 写失败时，手填端口仍能从内存读回（离线框预填不丢）', async (t) => {
  const realGet = platform.storage.get;
  const realSet = platform.storage.set;
  t.after(() => { platform.storage.get = realGet; platform.storage.set = realSet; });
  platform.storage.get = async () => ({});                       // 模拟 storage 里没有值
  platform.storage.set = async () => { throw new Error('quota'); };   // 模拟写失败（隐私模式/配额）

  await saveHelperPreferredPort(9011);        // 写失败，只留在内存
  assert.equal(await loadHelperPreferredPort(), 9011, '必须回退到内存兜底（与 probeHelper 一致）');
});

test('P3-3：只有"头这条路确认不通/没读到头"才把令牌拼进 URL', () => {
  // 网页版：没有头这条路（CORS 预检）→ 必须降级
  assert.equal(shouldFallbackToQuery(null, false), true);
  // 扩展版 + 头请求没拿到可用响应 → 降级
  assert.equal(shouldFallbackToQuery(null, true), true);
  assert.equal(shouldFallbackToQuery({ __status: 403 }, true), true);
  // 新助手回显"读到了头" → 不降级（令牌不进 URL）
  assert.equal(shouldFallbackToQuery({ tokenChecked: true }, true), false);
  assert.equal(shouldFallbackToQuery({ tokenSource: 'header' }, true), false);
  // 新助手回显"没读到头" → 降级
  assert.equal(shouldFallbackToQuery({ tokenChecked: false }, true), true);
  assert.equal(shouldFallbackToQuery({ tokenSource: 'query' }, true), true);
  // 旧助手（合法响应但完全没有回显字段）→ 降级（兼容旧助手的唯一路径）
  assert.equal(shouldFallbackToQuery({ app: 'easysub-helper', paired: false }, true), true);
});
