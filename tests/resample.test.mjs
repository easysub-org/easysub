// 音频重采样的回归测试（纯函数，无 DOM 依赖）。
//
// 为什么值得测：`resample` 是所有非 16 kHz 音源（标签页 44.1/48 kHz、麦克风、助手）进识别引擎前
// 的**唯一**通道，出错的后果不是抛异常，而是"字幕慢慢变差"这种最难归因的故障。
// 它此前一次都没被测过（台账 M-6 点名）。
import './ts-resolve-hooks.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { resample } from '../src/audio-processor.ts';

// Q1：重采样纯函数本身没测到**生产侧**的判定 —— "传进来的 rate 从哪来、缺省是多少"。
// feedMicChunk 里那句 `const sr = sampleRate || 16000` 决定了要不要重采样：48k 的块如果漏带
// sampleRate，会被当成 16k **原样喂进识别器**（3 倍速/乱码，且不报错）。判定已抽成
// asr-engine 的纯函数 pickInputRate，这里直接钉住它。
// 坑：必须动态 import —— 静态 import 会先完成整张模块图链接，那时 ts-resolve-hooks 还没注册
//（asr-engine 内部的 `from './pipeline'` 是无扩展名相对路径）。
const { pickInputRate } = await import('../src/asr-engine.ts');

const HZ48 = 48000;
const HZ441 = 44100;
const HZ16 = 16000;

/** 生成长度为 n、值为常量的信号 */
const constant = (n, v = 0.5) => Float32Array.from({ length: n }, () => v);

/** 生成频率 hz 的正弦信号 */
function sine(n, hz, rate, amp = 0.5) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / rate));
}

function rms(a, from = 0, to = a.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

test('同采样率：原样返回（不复制、不处理）', () => {
  const src = sine(480, 1000, HZ16);
  assert.equal(resample(src, HZ16, HZ16), src);
});

test('输出长度 = floor(输入长度 / 比率)', () => {
  for (const [srcRate, len, expected] of [
    [HZ48, 2880, 960],    // 60ms @48k → 16k
    [HZ441, 2646, 960],   // 60ms @44.1k → 16k
    [HZ48, 1000, 333],    // 非整除：必须向下取整，绝不能多给样本
    [HZ16, 640, 640],
  ]) {
    const out = resample(constant(len), srcRate, HZ16);
    assert.equal(out.length, expected, `${srcRate}Hz × ${len} 样本 → 期望 ${expected}`);
  }
});

test('常量信号重采样后仍近似常量（低通直流增益 ≈ 1，不会整体变响/变轻）', () => {
  const src = constant(HZ48);              // 整块 0.5
  const out = resample(src, HZ48, HZ16);
  // 只检查"内部"：首尾各有半个滤波窗的边界效应（窗外的样本按 0 处理，必然偏小）
  const inner = out.subarray(20, out.length - 20);
  for (const v of inner) {
    assert.ok(Math.abs(v - 0.5) < 0.02, `内部样本应贴近 0.5，实际 ${v}`);
  }
});

test('静音仍然是静音（不能凭空造出噪声）', () => {
  const out = resample(constant(HZ48, 0), HZ48, HZ16);
  assert.ok(out.every((v) => v === 0));
});

test('边界不越界：首尾不产生 NaN/Infinity（源索引必须夹在 [0, len)）', () => {
  const out = resample(sine(HZ48, 440, HZ48), HZ48, HZ16);
  assert.ok(out.every(Number.isFinite), '出现 NaN/Infinity 说明滤波窗取到了数组外');
});

test('抗混叠：48k 下的 20 kHz 分量被压掉（不能混叠成 4 kHz 的可听噪声）', () => {
  // 16k 的奈奎斯特是 8k。20k 直接抽样会混叠到 |20-16|=4k，正好落在语音带内。
  const n = HZ48 * 2;                        // 2 秒，够长
  const inBand = resample(sine(n, 1000, HZ48), HZ48, HZ16);   // 1k：应保留
  const outBand = resample(sine(n, 20000, HZ48), HZ48, HZ16); // 20k：应被滤掉
  const a = rms(inBand, 1000, inBand.length - 1000);
  const b = rms(outBand, 1000, outBand.length - 1000);
  assert.ok(a > 0.3, `1 kHz 应基本无损，实际 RMS=${a.toFixed(3)}`);
  assert.ok(b < a * 0.05, `20 kHz 应被显著衰减（含混叠），实际 RMS=${b.toFixed(4)} vs 1k ${a.toFixed(3)}`);
});

test('滤波器系数按采样率缓存：重复调用结果完全一致', () => {
  const src = sine(2880, 440, HZ441);
  const a = resample(src, HZ441, HZ16);
  const b = resample(src, HZ441, HZ16);
  assert.deepEqual(Array.from(a), Array.from(b));
});

test('不同源采样率不会串用彼此的滤波器（缓存键必须区分）', async () => {
  // 旧写法是假绿：48k/44.1k 两段输入本就不同（长度、采样率都不一样），比较它们必然不等 ——
  // 把 cacheKey 改成常量 'fixed' 也全绿。真正要证明的是"48k 的结果不受先前 44.1k 调用的影响"。
  const src48 = sine(2880, 1000, HZ48);
  // 干净顺序：先算 48k（此时缓存里还没有它的键）
  const clean48 = resample(src48, HZ48, HZ16);
  // 污染顺序：先跑 44.1k 把缓存塞热，再算同一段 48k
  resample(sine(2646, 1000, HZ441), HZ441, HZ16);
  const after441 = resample(src48, HZ48, HZ16);
  assert.equal(after441.length, clean48.length);
  // 键若串用，44.1k 的滤波器会被套到 48k 上：最坏直接 NaN，较轻时波形被改变。
  assert.ok(Array.from(after441).every(Number.isFinite), '48k 输出不能因为复用 44.1k 的滤波器变成 NaN');
  for (let i = 0; i < clean48.length; i++) {
    assert.ok(Math.abs(after441[i] - clean48[i]) <= 1e-6,
      `第 ${i} 个样本不同：${after441[i]} vs ${clean48[i]}（缓存键没有区分源采样率）`);
  }
  // 另外用一份独立模块实例复核"44.1k 的结果也不受 48k 先行调用影响"（双向）。
  const fresh = await import('../src/audio-processor.ts?fresh-cache');
  const src441 = sine(2646, 1000, HZ441);
  const clean441 = resample(src441, HZ441, HZ16);
  resample(src48, HZ48, HZ16);
  const after48 = resample(src441, HZ441, HZ16);
  const fresh441 = fresh.resample(src441, HZ441, HZ16);
  for (let i = 0; i < clean441.length; i++) {
    assert.ok(Math.abs(after48[i] - clean441[i]) <= 1e-6 && Math.abs(fresh441[i] - clean441[i]) <= 1e-6,
      `44.1k 第 ${i} 个样本受 48k 调用影响（缓存键没有区分源采样率）`);
  }
});

test('空输入不炸', () => {
  const out = resample(new Float32Array(0), HZ48, HZ16);
  assert.equal(out.length, 0);
});

// ================= Q1：生产侧采样率判定（feedMicChunk 用同一个函数） =================
test('pickInputRate：48k/44.1k 透传、缺省/0/NaN → 16k（漏带 rate 不会被当 16k）', () => {
  assert.equal(pickInputRate(HZ48), HZ48);
  assert.equal(pickInputRate(HZ441), HZ441);
  assert.equal(pickInputRate(undefined), HZ16, '缺省必须是 16k');
  assert.equal(pickInputRate(0), HZ16, '0 必须按缺省处理，否则比率会是非法值');
  assert.equal(pickInputRate(Number.NaN), HZ16);
  assert.equal(pickInputRate(undefined, 48000), 48000, 'fallback 可被调用方指定');
});

test('pickInputRate → resample 的端到端长度（48k×960 → 320；16k 原样透传）', () => {
  // 48 kHz 的 20ms 块（960 样本）→ 16 kHz 应得 320 样本
  assert.equal(resample(constant(960), pickInputRate(HZ48), HZ16).length, 320);
  // 44.1 kHz 的 20ms 块 → 16 kHz：floor(960 / (44100/16000)) = 348
  assert.equal(resample(constant(960), pickInputRate(HZ441), HZ16).length, 348);
  // 没带 rate 的块走 16k 分支：resample 同采样率直接原样返回（长度不变 = "透传"）
  const buf16 = constant(960);
  assert.equal(resample(buf16, pickInputRate(undefined), HZ16), buf16);
});

// ================= P3-6：升采样截止频率不能越过 Nyquist =================
test('P3-6：8k→16k 升采样时高频不被放大（RMS 比值在 [0.7, 1.1]）', () => {
  // 旧实现 cutoff = 0.45 / ratio = 0.9（ratio=0.5）→ 截止点在 Nyquist 之上，高频反而被
  // 抬起来（实测 ratio=0.5 时 +3.1dB）。夹到 0.5 之后升采样是平的（RMS 比值 ≈ 1）。
  const n = 8000;                        // 1 秒 @8k
  const src = sine(n, 2000, 8000);       // 2 kHz，低于 4k Nyquist
  const out = resample(src, 8000, 16000);
  assert.equal(out.length, 16000, '长度翻倍');
  const ratio = rms(out, 200, out.length - 200) / rms(src, 100, src.length - 100);
  assert.ok(ratio >= 0.7 && ratio <= 1.1,
    `升采样后 RMS 比值应在 [0.7, 1.1]（旧实现会 >1.4），实际 ${ratio.toFixed(3)}`);
});
