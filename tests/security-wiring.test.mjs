// 安全修复的**源码级守卫**（台账 S1/S2/S3）。
//
// 为什么用源码守卫而不是运行时测试：
//   · S1 的探测请求在扩展宿主才走"请求头优先"，而 IS_EXTENSION 是模块加载时求值的常量，
//     在同一个 node 进程里模拟两个宿主非常别扭；这里守"契约本身"更划算。
//   · S2/S3 的接线散在 panel.ts 顶层（模块一加载就要 document/storage/i18n 一整套），
//     运行时单测成本远大于收益。平台层的迁移语义已有 tests/api-key-store.test.mjs 覆盖。
//
// 三条规则各自防的是"改回去就悄悄失效"的那类回归：
//   ① 助手令牌必须优先走请求头，且**保留** query 降级（旧助手只认 query）；
//   ② API Key 必须走平台层的单点读写（saveTranslateApiKey/loadTranslateApiKey），
//      否则又会散回"各自往 tmspeech_prefs 里塞"的老路；
//   ③ permission.html 的入口与 micGranted 标记必须**同时**存在（一端缺失就退回半实现）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const helper = read('../src/helper.ts');
const panel = read('../src/panel.ts');
const permission = read('../src/permission.ts');
const i18n = read('../src/i18n.ts');

test('S1 助手令牌优先走请求头，并保留 query 降级', () => {
  assert.match(helper, /const TOKEN_HEADER = 'X-EasySub-Token'/, '必须定义令牌头常量');
  // 头必须真的用在 fetch 的 headers 里
  assert.match(helper, /headers:\s*\{\s*\[TOKEN_HEADER\]/, '探测请求必须把令牌放进请求头');
  // 旧助手（只认 ?token=）必须还能用：降级分支不能被删掉
  assert.match(helper, /\?token=\$\{encodeURIComponent\(token\)\}/, '兼容旧助手的 query 降级必须保留');
  // WS 握手带不了自定义头（浏览器限制），所以 URL 里那份要留着且有注释说明
  assert.match(helper, /helperWsUrl/, 'WS 地址构造不能被误删');
});

test('S2 API Key 走平台层单点读写（不再散落各处）', () => {
  assert.match(panel, /saveTranslateApiKey\(/, '面板写 Key 必须走平台层');
  assert.match(panel, /loadTranslateApiKey\(/, '面板读 Key 必须走平台层（含旧位置迁移）');
  // 平台层必须真实存在于 platform.ts（防止有人把函数删了但调用还在）
  const platform = read('../src/platform.ts');
  assert.match(platform, /export const API_KEY_STORE = 'tmspeech_api_key'/);
  assert.match(platform, /export async function loadTranslateApiKey/);
  assert.match(platform, /export async function saveTranslateApiKey/);
});

test('S3 「打开授权页」入口与 micGranted 标记成对存在', () => {
  // ① 入口：panel.ts 必须能打开 permission.html（否则页面又是死代码）
  // 必须匹配**真实调用**而不是注释（panel.ts 的注释里也提到 permission.html，
  // 旧正则命中的正是它：删掉调用测试仍全绿）。
  assert.match(panel, /chrome\.runtime\.getURL\('permission\.html'\)/, '麦克风错误模态必须真的打开 permission.html');
  // ② 写入方：permission.ts 必须用共享常量写标记（不能是裸字符串，否则两边会漂移）
  assert.match(permission, /MIC_GRANTED_KEY/, 'permission.ts 必须写共享的 micGranted 常量');
  assert.doesNotMatch(permission, /\{\s*micGranted:\s*true\s*\}/, '不要用裸字符串写 micGranted');
  // ③ 读取方：panel.ts 必须读它（决定"授权页是不是首选动作"）
  assert.match(panel, /MIC_GRANTED_KEY/, 'panel.ts 必须读取 micGranted');
  // ④ Web 版没有这个页面：按钮必须按 IS_EXTENSION 隐藏
  assert.match(panel, /IS_EXTENSION && micErrGrantable/, '授权页按钮必须只在扩展版显示');
});

test('i18n：zh_CN 与 en 的键集合必须完全一致（含本轮新增的 3 个键）', () => {
  const block = (name) => {
    const start = i18n.indexOf(`  ${name}: {`);
    assert.ok(start >= 0, `找不到语言块 ${name}`);
    const end = i18n.indexOf('\n  },', start);
    return i18n.slice(start, end);
  };
  const keys = (src) => new Set([...src.matchAll(/^\s{4}([A-Za-z0-9_]+):/gm)].map((m) => m[1]));
  const zh = keys(block('zh_CN'));
  const en = keys(block('en'));
  assert.deepEqual([...zh].filter((k) => !en.has(k)), [], 'zh_CN 有而 en 缺的键');
  assert.deepEqual([...en].filter((k) => !zh.has(k)), [], 'en 有而 zh_CN 缺的键');
  for (const k of ['micGrantOpen', 'tapiClearKey', 'tapiKeyCleared']) {
    assert.ok(zh.has(k) && en.has(k), `本轮新增的键 ${k} 必须在两种语言里都存在`);
  }
});
