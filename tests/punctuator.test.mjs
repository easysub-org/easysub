// 规则标点（模型不可用/推理失败时的兜底）的回归测试。
//
// `addPunctuation` 是**降级路径**：模型加载失败、或 WASM 推理抛异常时，每句话都靠它补标点。
// 它坏了不会报错——只是字幕读起来变差，所以最容易长期没人发现。台账 M-6 点名此前零覆盖。
//
// 注意：模块里有 `let punctWarned` 的一次性告警状态，所以整份文件共享一个模块实例即可；
// 需要模拟"模型可用/不可用"时只改 `window.__punctuator`。
import test from 'node:test';
import assert from 'node:assert/strict';

// 模块体直接读 `window`，所以先造一个最小 window（Node 里没有）
globalThis.window = globalThis;

const { addPunctuation } = await import('../src/punctuator.ts');

/** 清掉模型，走纯规则路径 */
function withoutModel() {
  delete globalThis.__punctuator;
}

test('模型可用时：直接采用模型输出（并 trim）', () => {
  globalThis.__punctuator = { addPunct: (t) => `【${t}】` };
  assert.equal(addPunctuation('  你好世界  '), '【你好世界】');
  withoutModel();
});

test('模型推理抛异常 → 回退规则标点，绝不丢句', () => {
  globalThis.__punctuator = { addPunct: () => { throw new Error('wasm oom'); } };
  const out = addPunctuation('今天天气不错');
  withoutModel();
  assert.equal(typeof out, 'string');
  assert.ok(out.length > 0, '异常时必须仍返回一句话，而不是空串或抛出去');
  assert.ok(/[。！？]$/.test(out), `回退结果应以句末标点收尾，实际：${out}`);
});

test('模型返回空串 → 回退规则标点，绝不产出空句', () => {
  // WASM 侧空指针会返回 ''，不是 throw；以前空串被当成功结果，整句字幕会被擦掉。
  globalThis.__punctuator = { addPunct: () => '' };
  const out = addPunctuation('今天天气不错');
  withoutModel();
  assert.ok(out.length > 0 && /[。！？]$/.test(out), `空结果必须回退规则标点，实际：${out}`);
});

test('模型不可用（未加载）→ 同样走规则标点', () => {
  withoutModel();
  const out = addPunctuation('我们开始吧');
  assert.ok(out.length > 0 && /[。！？]$/.test(out), `实际：${out}`);
});

test('已有句末标点 → 原样返回，不重复添加', () => {
  withoutModel();
  for (const s of ['你好。', '走吗？', '太好了！', '等等，', '结束.', '真的?', '停!']) {
    assert.equal(addPunctuation(s), s, `不该在「${s}」后面再加标点`);
  }
});

test('空串 / 纯空白 → 原样返回空，不产出孤立标点', () => {
  withoutModel();
  assert.equal(addPunctuation(''), '');
  assert.equal(addPunctuation('   '), '');
});

test('中文陈述句 → 句号收尾', () => {
  withoutModel();
  const out = addPunctuation('今天会议讨论了下个季度的安排');
  assert.ok(out.endsWith('。'), `实际：${out}`);
});

test('英文陈述句 → 英文句号收尾', () => {
  withoutModel();
  const out = addPunctuation('the meeting covered next quarter plans');
  assert.ok(out.endsWith('.'), `实际：${out}`);
  assert.ok(!out.endsWith('。'), '英文句不该用中文句号');
});

test('疑问句 → 问号（中英文各自用本土问号）', () => {
  withoutModel();
  assert.ok(addPunctuation('为什么会这样').endsWith('？'), '中文疑问');
  assert.ok(addPunctuation('你吃饭了吗').endsWith('？'), '中文句末疑问语气词');
  assert.ok(addPunctuation('what time is it').endsWith('?'), '英文疑问');
});

test('感叹句 → 感叹号', () => {
  withoutModel();
  assert.ok(addPunctuation('太好了').endsWith('！'), '中文感叹');
  assert.ok(addPunctuation('wow that was fast').endsWith('!'), '英文感叹');
});

test('连接词后插入逗号（中文）', () => {
  withoutModel();
  const out = addPunctuation('但是我觉得这个方案有问题');
  assert.ok(out.includes('，'), `"但是"后应有逗号，实际：${out}`);
  assert.ok(out.indexOf('，') <= '但是'.length, `逗号应紧跟"但是"，实际：${out}`);
});

test('★ 长词优先：带"呢"的长变体不能被短词抢先（会把逗号插错位置）', () => {
  withoutModel();
  // 旧 bug（见 punctuator.ts 注释）：词表重叠 + 交替取最左候选 → "然后，呢我们就走了"
  const out = addPunctuation('然后呢我们就走了');
  assert.ok(!out.includes('然后，呢'), `逗号插进了词内部：${out}`);
  assert.ok(out.startsWith('然后呢，'), `应在完整词后插逗号，实际：${out}`);
});

test('连接词后插入逗号（英文）', () => {
  withoutModel();
  const out = addPunctuation('however the plan still works');
  assert.ok(out.includes(','), `"however"后应有逗号，实际：${out}`);
});

test('中文连接词夹在句中 → 前面补逗号（不是切进英文单词）', () => {
  withoutModel();
  const out = addPunctuation('我想去但是我得先完成工作');
  assert.ok(out.includes('，'), `"但是"前应有逗号，实际：${out}`);
  assert.ok(!/我，想/.test(out), '不该切进无关位置');
});

test('尾部已有逗号/右括号时不误加句末标点', () => {
  withoutModel();
  for (const s of ['第一部分，', '见上文（图一）', '他说"好的」', '列表项;']) {
    assert.equal(addPunctuation(s), s, `「${s}」尾部已有标点，不该再补`);
  }
});

test('幂等：对已加标点的结果再调用一次，结果不变', () => {
  withoutModel();
  const once = addPunctuation('我们明天上午十点开会');
  const twice = addPunctuation(once);
  assert.equal(twice, once, `二次调用不应继续加标点：${once} → ${twice}`);
});

// —— 句子大小写规范化（台账 U7）——
// 旧实现：长度 ≤2 或全大写长度 >3 就整体小写（US→us / GPT→Gpt / API→api），
// 其余词还逐个首字母大写（句中 AND → And）。下面锁死"句首大写、句中普通词小写、缩写保留"。

test('★ 缩写原样保留：US / UK / API / GPT / CPU 不被小写或改成首字母大写', () => {
  withoutModel();
  const out = addPunctuation('US officials use the API and GPT on CPU');
  for (const abbr of ['US', 'API', 'GPT', 'CPU']) {
    assert.ok(out.includes(abbr), `缩写「${abbr}」被写坏：${out}`);
  }
});

test('★ 句中普通词不大写：只有句首词大写', () => {
  withoutModel();
  assert.equal(addPunctuation('and then we left'), 'And then we left.');
  assert.equal(addPunctuation('the meeting covered next quarter plans'), 'The meeting covered next quarter plans.');
});

test('★ 含数字 token 原样保留（4G / 5G 不被小写成 4g / 5g）', () => {
  withoutModel();
  const out = addPunctuation('the new 4G network replaced 5G phones');
  assert.ok(out.includes('4G') && out.includes('5G'), `含数字 token 被写坏：${out}`);
});

test('★ 连字符复合词保留原样（Wi-Fi）', () => {
  withoutModel();
  const out = addPunctuation('we use Wi-Fi here');
  assert.ok(out.includes('Wi-Fi'), `连字符词被写坏：${out}`);
});

test('★ 中英混排：CJK 原样，句中英文缩写保留、普通词小写', () => {
  withoutModel();
  const out = addPunctuation('我们使用API和GPT模型');
  assert.ok(out.includes('API') && out.includes('GPT'), `缩写被写坏：${out}`);
  assert.ok(out.startsWith('我们使用'), `中文不该被改动：${out}`);
  assert.ok(out.endsWith('。'), `中文句应以句号收尾：${out}`);
});

test('★ 大写的普通英文词（AND/THE）仍按普通词处理，不因全大写被当缩写保留', () => {
  withoutModel();
  const out = addPunctuation('THE PLAN AND THE BUDGET');
  assert.ok(!/\bAND\b/.test(out.replace('And', '')) || out.includes('and'), `句中 AND 不该保持全大写：${out}`);
  assert.ok(out.startsWith('The ') || out.startsWith('THE '), `句首词应大写：${out}`);
  assert.ok(out.includes('the') || out.includes('The'), `普通词应小写：${out}`);
});

test('★ 全大写的普通短词（THE/BIG/DOG/BY）不被当成缩写，句中仍小写', () => {
  withoutModel();
  assert.equal(addPunctuation('THE BIG DOG SAT BY THE FIRE'), 'The big dog sat by the fire.');
});

test('★ 句首缩写保持大写，普通词仍小写（US officials…）', () => {
  withoutModel();
  const out = addPunctuation('US officials said the API changed');
  assert.ok(out.startsWith('US '), `句首缩写不该被改成 Us/us：${out}`);
  assert.ok(out.includes('officials said'), `句中普通词应小写：${out}`);
  assert.ok(out.includes('API'), `句中缩写应保留：${out}`);
});
