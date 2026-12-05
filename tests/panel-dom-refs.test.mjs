// 面板里"被模块常量持有引用的节点"不能被 innerHTML 重建 —— 源码级守卫。
//
// 背景（本轮复审抓到的 bug）：`updateLockUI()` 原来这样写：
//     lockLabel.textContent = ...;
//     btnLock.innerHTML = '<svg…/><span id="lockLabel">' + tr(...) + '</span>';
// 而模块顶层有 `const lockLabel = $('lockLabel')`。innerHTML 每次赋值都会把旧 span 摘下、
// 造一个新的 —— lockLabel 从此指向**游离节点**：之后所有 `lockLabel.textContent` 都写进
// 看不见的节点，按钮文字永远停在首次渲染那一版（切语言也一起失效），且不报任何错。
//
// 为什么不写成运行时 DOM 测试：panel.ts 顶层就要 document/i18n/storage 一整套，
// 单测成本远大于收益。这里退一步守**规则本身**：只要代码里出现
//   · 模块级 `const X = $('...')` 持有引用，
// 就不允许任何 `btnX.innerHTML = ...` 里再出现 `id="X"`（重建同 id 节点）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/panel.ts', import.meta.url), 'utf8');
const codeLines = src.split('\n').filter((l) => {
  const t = l.trim();
  return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
});

test('没有任何地方用 innerHTML 重建被模块常量持有的 id 节点', () => {
  // 收集模块级 `const foo = $('foo')` 这类"元素引用"常量
  const held = new Map();   // 变量名 -> id
  const decl = /^const\s+([A-Za-z_$][\w$]*)\s*=\s*\$\('([^']+)'\)/;
  for (const line of codeLines) {
    const m = decl.exec(line.trim());
    if (m) held.set(m[1], m[2]);
  }
  assert.ok(held.size > 0, '应当能识别出模块级元素常量（否则这条守卫是空转的）');

  // 跨行扫描：把整份源码当一条流，找出每个 `X.innerHTML = <直到下一个分号>` 的赋值片段。
  // （只看单行会漏掉模板字符串换行写的 innerHTML —— 第一版守卫就是这么空转过去的。）
  const offenders = [];
  const assign = /([A-Za-z_$][\w$.]*)\.innerHTML\s*=/g;
  let m;
  while ((m = assign.exec(src)) !== null) {
    const start = m.index;
    const end = src.indexOf(';', start);
    const chunk = src.slice(start, end >= 0 ? end : start + 400);
    for (const [varName, id] of held) {
      if (chunk.includes(`id="${id}"`)) {
        const line = src.slice(0, start).split('\n').length;
        offenders.push(`${varName} (id=${id}) 在第 ${line} 行被 innerHTML 重建`);
      }
    }
  }
  assert.deepEqual(offenders, [],
    `这些 innerHTML 会重建被常量持有的节点，导致引用变游离：\n  ${offenders.join('\n  ')}`);
});

test('★ updateLockUI 不再用 innerHTML 拼 lockLabel（改回旧写法会精确失败）', () => {
  const fnStart = src.indexOf('function updateLockUI(');
  assert.ok(fnStart >= 0, '找不到 updateLockUI');
  // 截到下一个顶层 function 之前
  const rest = src.slice(fnStart + 10);
  const nextFn = rest.indexOf('\nfunction ');
  const body = nextFn >= 0 ? rest.slice(0, nextFn) : rest;

  assert.ok(
    !/innerHTML\s*=/.test(body),
    'updateLockUI 里不应再用 innerHTML：它会摘掉 <span id="lockLabel">，让模块常量 lockLabel 变成游离节点',
  );
  assert.ok(
    /appendChild\(lockLabel\)/.test(body),
    'updateLockUI 必须把**同一个** lockLabel 节点放回按钮，而不是造新的',
  );
});

test('多行模板里的 innerHTML 也不许重建 lockLabel', () => {
  // 上一条只看单行；模板字符串跨行时 id 出现在后续行 —— 这里做一次整体检查：
  // 全文件 `id="lockLabel"` 只应出现在静态 HTML（src/ui-body.html），panel.ts 里一次都不该有。
  const hits = codeLines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => /id="lockLabel"/.test(l));
  assert.deepEqual(hits.map(h => h.l.trim()), [],
    'panel.ts 里不该再出现 id="lockLabel"：节点由 HTML 初始结构提供，JS 只更新它的文字');
});
