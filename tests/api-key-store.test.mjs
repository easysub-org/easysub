// 翻译 API Key 独立存储 + 迁移的回归测试（台账 S2）。
//
// 背景（安全审计发现）：
// `panel.ts` 以前把 `translateApiKey` 一起写进 `tmspeech_prefs`（"普通偏好整包"），
// 于是任何把偏好整包读/导出/推给别的窗口的代码都会顺手带走这个凭据；Web 版的偏好
// 还落在 localStorage（同源任意脚本可读）。
//
// 现在的契约：
//   ① 新键 `tmspeech_api_key` 是唯一事实源；
//   ② 旧位置（prefs.translateApiKey）**只当迁移来源**：新键为空时读取会把旧值搬到新键
//      （幂等：再读一次结果相同，且不会覆盖已有的新值）；
//   ③ 空串 = 删除（「清除密钥」用它）。
//
// 注意：`IS_EXTENSION` 是模块加载时求值的常量，且 `npm test` 用 `--test-isolation=none`
// （同一进程、共享模块缓存）。这里先确保没有假 chrome，再用**带 query 的 URL** 加载一份
// 独立的 platform.ts 实例，保证走的是 Web（localStorage）分支。
import test from 'node:test';
import assert from 'node:assert/strict';
import './ts-resolve-hooks.mjs';

//: 最小 localStorage 假件（platform.ts 的 lsGet/lsSet 只用到这几个方法）
class FakeLocalStorage {
  #m = new Map();
  get length() { return this.#m.size; }
  key(i) { return [...this.#m.keys()][i] ?? null; }
  getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; }
  setItem(k, v) { this.#m.set(k, String(v)); }
  removeItem(k) { this.#m.delete(k); }
  clear() { this.#m.clear(); }
}

delete globalThis.chrome;                       // 不能是扩展分支
globalThis.localStorage = new FakeLocalStorage();
const platform = await import('../src/platform.ts?apikey');

// 收场：别把假 localStorage 留给同进程的其它测试文件（--test-isolation=none 共享全局）
test.after(() => { delete globalThis.localStorage; });

const LS_KEY = 'easysub:tmspeech_api_key';
const readRaw = () => globalThis.localStorage.getItem(LS_KEY);

test.beforeEach(() => {
  globalThis.localStorage.clear();
});

test('S2 迁移：新键为空时把旧位置的 Key 搬到新键（幂等）', async () => {
  assert.equal(readRaw(), null, '前置：新键一开始不存在');

  const first = await platform.loadTranslateApiKey({ translateApiKey: 'sk-legacy' });
  assert.equal(first, 'sk-legacy', '返回值必须是旧位置的 Key');
  assert.equal(readRaw(), JSON.stringify('sk-legacy'), '必须写入独立键 tmspeech_api_key');

  // 幂等：再读一次（即使旧位置还在）结果不变、新键不被改坏
  const second = await platform.loadTranslateApiKey({ translateApiKey: 'sk-legacy' });
  assert.equal(second, 'sk-legacy');
  assert.equal(readRaw(), JSON.stringify('sk-legacy'));
});

test('S2 新键优先：新键有值时绝不被旧位置覆盖', async () => {
  await platform.saveTranslateApiKey('sk-new');
  const v = await platform.loadTranslateApiKey({ translateApiKey: 'sk-old' });
  assert.equal(v, 'sk-new', '旧位置只作迁移来源，不能反向覆盖新键');
  assert.equal(readRaw(), JSON.stringify('sk-new'));
});

test('S2 清除：空串 = 删除新键，且不再回落到旧位置', async () => {
  await platform.saveTranslateApiKey('sk-x');
  assert.equal(readRaw(), JSON.stringify('sk-x'));
  await platform.saveTranslateApiKey('');
  assert.equal(readRaw(), null, '清除必须真的删掉键');
  // 演练"清除后用户又打开了面板"：此时传进来的 prefs 若还残留旧字段，clean 不该把它复活
  //（Web 版由 panel.ts 的 dropLegacyApiKey 负责删掉旧字段，这里只保证平台层不复活它）
  const after = await platform.loadTranslateApiKey({});
  assert.equal(after, '');
});

test('S2 空值不写：旧位置也没有值时不产生任何键（不制造空条目）', async () => {
  const v = await platform.loadTranslateApiKey({});
  assert.equal(v, '');
  assert.equal(readRaw(), null, '没有 Key 时不该写出一个空串条目');
});
