// `normalizeForTranslate` 的回归测试（node --test 直跑 src/asr-engine.ts）。
//
// 为什么值得单测：它是**所有翻译请求的入口**（translateStream / translateFinal /
// translateBacklog 三条路都过它），作用是"把标点模型输出的全角标点规范化成半角、
// 英文按句转句首大写"，让输入贴近翻译模型的训练分布。
//
// 钉住的 bug：这条转换用的正则曾经漏了 `g` 标志 —— JS 的 String.replace 在无 g 时
// **只替换第一个**匹配。于是 "你好，世界。再见！" 只会变成 "你好,世界。再见！"，
// 后面所有全角标点照原样送进模型，等于这条规范化基本没生效。
// 纯相对断言抓不到（改回无 g 时 "只有一个标点" 的用例仍然通过），所以这里刻意用多标点。
import './ts-resolve-hooks.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

// 坑：**必须动态 import**。ESM 是"先把整张模块图链接完、再执行任何模块体"的，静态
// `import { ... } from '../src/asr-engine.ts'` 会在 ts-resolve-hooks.mjs 的模块体
// （也就是 registerHooks 那几行）执行**之前**就完成解析 —— 那时钩子还没装上，
// asr-engine 内部的 `from './pipeline'` 照样以 ERR_MODULE_NOT_FOUND 失败。
// 顶层 await 在这里够用，不需要额外 flags 或构建步骤。
const { normalizeForTranslate, sentenceCase } = await import('../src/asr-engine.ts');

test('一次性替换**所有**全角标点（漏 g 时只有第一个会被换）', () => {
  assert.equal(normalizeForTranslate('你好，世界。再见！'), '你好,世界.再见!');
  assert.equal(normalizeForTranslate('甲；乙：丙'), '甲;乙:丙');
  assert.equal(normalizeForTranslate('甲、乙、丙'), '甲,乙,丙', '顿号也要规范化');
  assert.equal(normalizeForTranslate('（括号）【方括号】'), '(括号)[方括号]');
});

test('引号：全角单/双引号都转半角，连续的引号不会互相吃掉', () => {
  assert.equal(normalizeForTranslate('他说“你好”然后走了'), '他说"你好"然后走了');
  assert.equal(normalizeForTranslate('‘单’与“双”'), "'单'与\"双\"");
});

test('全角标点夹在中文里也不影响（不吞字、不改变顺序）', () => {
  const out = normalizeForTranslate('第一，第二，第三，第四');
  assert.equal(out, '第一,第二,第三,第四');
  assert.equal(out.replace(/[^\u4e00-\u9fff]/g, ''), '第一第二第三第四', '汉字一个都不能少');
});

test('没有全角标点时只做大小写规范化，不会平白改动别的内容（幂等）', () => {
  // 注意：normalizeForTranslate = 全角→半角 + sentenceCase（句首大写其余小写），
  // 所以 "plain english text" 会变成 "Plain english text" —— 这是既有语义，不是本用例要测的。
  assert.equal(normalizeForTranslate('Plain english text'), 'Plain english text');
  assert.equal(normalizeForTranslate('已经是半角,就这样.'), '已经是半角,就这样.');
  assert.equal(normalizeForTranslate(''), '');
});

test('幂等：再规范化一次结果不变（g 的 lastIndex 状态不该泄漏到下一次调用）', () => {
  const once = normalizeForTranslate('甲，乙。丙！');
  assert.equal(normalizeForTranslate(once), once);
  // 同一正则被复用两次：若 g 的实现有状态问题，第二次会从上次位置继续找而漏掉开头
  assert.equal(normalizeForTranslate('甲，乙。丙！'), '甲,乙.丙!');
});

test('英文大小写规范化仍然生效（这次改动不该影响既有语义）', () => {
  // 全大写英文按句转"句首大写其余小写"；句子边界由 . ! ? 后跟空白切分
  assert.equal(sentenceCase('HELLO WORLD. THIS IS A TEST.'), 'Hello world. This is a test.');
  // 含 CJK 的句子原样放行（中文没有大小写概念）
  assert.equal(sentenceCase('你好 WORLD'), '你好 WORLD');
});
