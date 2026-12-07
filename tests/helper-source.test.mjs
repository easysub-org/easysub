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

const { HelperSource } = await import('../src/helper.ts');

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
