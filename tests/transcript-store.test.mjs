import './ts-resolve-hooks.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

// 同 normalize-for-translate：必须先让 hooks 装上，才能解析 transcript-store 内部的
// 无扩展名相对导入（./platform），所以用动态 import。
const platform = await import('../src/platform.ts');
const {
  attachTranscriptTranslation, appendTranscript, readTranscript, drainTranscriptQueue, TRANSCRIPT_KEY,
} = await import('../src/transcript-store.ts');

// ---- 假 storage：把 platform.storage 换成内存实现，其余全部走真实代码 ----
// 之所以能在 Node 里跑：platform.ts 判定 IS_EXTENSION 靠 `chrome?.runtime?.id`，
// Node 里没有 chrome → 走 localStorage 分支；而我们把整个 storage 对象替换掉，
// 连 localStorage 都不需要存在。
let fakeStore = {};

// 坑（Q4，--test-isolation=none）：所有测试文件共享**同一个进程与模块缓存**，而 platform.ts
// 就是同一个模块实例 —— 永久改写 platform.storage 会让后面跑的测试文件用上这套内存假实现
// （随机顺序下尤其明显）。先存原方法，本文件跑完必须还原。
const realStorage = { get: platform.storage.get, set: platform.storage.set, remove: platform.storage.remove };
test.after(() => {
  platform.storage.get = realStorage.get;
  platform.storage.set = realStorage.set;
  platform.storage.remove = realStorage.remove;
});

function installFakeStorage() {
  fakeStore = {};
  platform.storage.get = async (keys) => {
    const out = {};
    const want = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : [];
    for (const k of want) if (k in fakeStore) out[k] = JSON.parse(JSON.stringify(fakeStore[k]));
    return out;
  };
  platform.storage.set = async (items) => {
    for (const [k, v] of Object.entries(items)) fakeStore[k] = JSON.parse(JSON.stringify(v));
  };
  platform.storage.remove = async (keys) => {
    for (const k of (Array.isArray(keys) ? keys : [keys])) delete fakeStore[k];
  };
}

/**
 * 每个用例开始前：先**排空**上一个用例残留的队列任务，再清空存储。
 * 顺序不能反 —— 队列是跨用例共享的模块级状态，先清存储会让上一个用例的
 * 未完成任务写进本用例的数据里（实测会把断言搞得莫名其妙）。
 */
async function reset() {
  await drainTranscriptQueue();
  installFakeStorage();
}

//: 等队列排空。append/attach 都是 fire-and-forget，不 drain 的话断言会跑在任务之前。
async function drain() {
  await drainTranscriptQueue();
}

installFakeStorage();

test('无 seq 的旧消息：退回"末条"语义（原有行为不能被改坏）', async () => {
  await reset();
  await appendTranscript('第一句', 1, 1);
  await appendTranscript('第二句', 2, 2);
  await attachTranscriptTranslation('译文B');
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[1].tr, '译文B', '无 seq 时挂到最后一条');
  assert.equal(arr[0].tr, undefined);
});

test('seq 精确匹配优先：译文挂到同 seq 的那一句，而不是末条', async () => {
  await reset();
  await appendTranscript('第一句', 1, 1);
  await appendTranscript('第二句', 2, 2);
  await appendTranscript('第三句', 3, 3);
  // 迟到的定稿：属于第一句
  await attachTranscriptTranslation('译文A', 1);
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[0].tr, '译文A');
  assert.equal(arr[1].tr, undefined, '不能因为"迟到"就挪到末条');
  assert.equal(arr[2].tr, undefined);
});

test('同 seq 撞号（新会话从 1 重新计数）：取尾部那一条', async () => {
  await reset();
  await appendTranscript('旧会话第一句', 1, 1);
  await appendTranscript('新会话第一句', 2, 1);   // 新会话 seq 重新从 1 起
  await attachTranscriptTranslation('新译文', 1);
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[1].tr, '新译文', '尾部优先：本会话的条目总在尾部');
  assert.equal(arr[0].tr, undefined, '旧会话的同号条目不该被改写');
});

test('已有译文的条目不会被二次覆盖（不许挪位到末条）', async () => {
  await reset();
  await appendTranscript('第一句', 1, 1);
  await attachTranscriptTranslation('第一次译文', 1);
  await attachTranscriptTranslation('第二次译文', 1);
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[0].tr, '第一次译文', 'tr 一旦写入就不再改（!= 空值才写）');
});

test('legacy 兜底改成"最早一条无译文的条目"，而不是错位挂到中间某句', async () => {
  // 场景：库里是升级前写入的旧数据（没有 seq），A 句的定稿译文迟到。
  // 旧实现按 `arr.length - seq` 反推，会把译文挂到与 seq 语义相反的条目上。
  await reset();
  await appendTranscript('A', 1, undefined);   // legacy：无 seq
  await appendTranscript('B', 2, undefined);
  await appendTranscript('C', 3, undefined);
  await attachTranscriptTranslation('译A', 1);
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[0].tr, '译A', '在无 seq 旧条目中挂到最早的缺口（FIFO）');
  assert.equal(arr[1].tr, undefined);
  assert.equal(arr[2].tr, undefined);
});

test('裁剪到上限后，迟到译文仍不会挂错句（seq 精确匹配不受裁剪影响）', async () => {
  await reset();
  // 直接写入 1000 条，然后追加触发裁剪，确认 seq 匹配而非位置匹配
  const big = [];
  for (let i = 1; i <= 1000; i++) big.push({ text: 's' + i, ts: i, seq: i });
  fakeStore[TRANSCRIPT_KEY] = big;
  await appendTranscript('新句', 2000, 1001);   // 触发 splice(0, 1)
  await drain();
  await attachTranscriptTranslation('译文1001', 1001);
  await drain();
  const arr = await readTranscript();
  const last = arr[arr.length - 1];
  assert.equal(last.text, '新句');
  assert.equal(last.tr, '译文1001', '裁剪后尾部对齐会整体错位，seq 精确匹配不受影响');
});

test('有 seq 的条目精确匹配失败时，不会被 legacy 兜底误挂到无关旧句', async () => {
  // 场景：本会话第 3 句的追加失败/已被裁剪，译文到达时找不到 seq=3。
  // 此时库里的 A/B 是有 seq 的新版条目，不能当成"无 seq 旧数据"随意挂译文。
  await reset();
  await appendTranscript('A', 1, 1);
  await appendTranscript('B', 2, 2);
  await attachTranscriptTranslation('译第三句', 3);
  await drain();
  const arr = await readTranscript();
  assert.equal(arr[0].tr, undefined, '有 seq 的旧句不能被 legacy 兜底误挂');
  assert.equal(arr[1].tr, undefined);
});
