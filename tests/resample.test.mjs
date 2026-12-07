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

test('不同源采样率不会串用彼此的滤波器（缓存键必须区分）', () => {
  // 48k 与 44.1k 各自长 60ms，同一段 1kHz 正弦，输出不该完全相同
  const s48 = resample(sine(2880, 1000, HZ48), HZ48, HZ16);
  const s441 = resample(sine(2646, 1000, HZ441), HZ441, HZ16);
  assert.equal(s48.length, 960);
  assert.equal(s441.length, 960);
  assert.ok(rms(s48) > 0.3 && rms(s441) > 0.3, '两者都该保留 1 kHz');
  assert.notDeepEqual(Array.from(s48).slice(0, 100), Array.from(s441).slice(0, 100));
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
