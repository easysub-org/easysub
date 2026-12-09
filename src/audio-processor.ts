// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 音频重采样：把任意采样率的 PCM 降到识别引擎的 16 kHz。
//
// 为什么这个文件现在只剩 resample（P3-4）：历史上这里还带 MicrophoneSource /
// TabCaptureStreamSource / processStream 一整套"直接从 MediaStream 取音"的实现；后来音源
// 统一收进 asr-engine（AudioWorklet + ScriptProcessor 兜底）与 mic-capture.ts，那些类全仓
// 零调用方（grep 过 src/ 与 tests/），已删除。本模块现在只做纯 DSP，方便单测。

function designLowpass(cutoff: number, numTaps: number): Float32Array {
  const taps = new Float32Array(numTaps);
  const half = (numTaps - 1) / 2;
  for (let i = 0; i < numTaps; i++) {
    const n = i - half;
    if (n === 0) taps[i] = 2 * Math.PI * cutoff;
    else taps[i] = Math.sin(2 * Math.PI * cutoff * n) / n;
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (numTaps - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (numTaps - 1));
    taps[i] *= w;
  }
  const sum = taps.reduce((a, b) => a + b, 0);
  for (let i = 0; i < numTaps; i++) taps[i] /= sum;
  return taps;
}

// 滤波器系数只由 (srcRate, dstRate) 决定，而整个会话里这对组合固定
// （tab capture 每 60ms 一块），按采样率对缓存，避免每个音频块都重新设计一遍低通。
const lowpassCache = new Map<string, Float32Array>();

export function resample(src: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate) return src;
  const ratio = srcRate / dstRate;
  const outLen = Math.floor(src.length / ratio);
  const out = new Float32Array(outLen);
  // P3-6：截止频率按**源**采样率归一化。升采样（ratio < 1）时 `0.45 / ratio` 会超过 0.5
  // （= Nyquist）—— 截止点落在 Nyquist 之上，高频反而被**放大**（ratio=0.5 时实测 +3.1dB 峰）。
  // 夹到 0.5：升采样仍做抗镜像滤波但不越过 Nyquist；降采样（ratio > 1）时 0.45/ratio < 0.5，
  // 行为与以前完全一致。
  const cutoff = Math.min(0.5, 0.45 / ratio);
  const numTaps = Math.min(65, Math.max(9, Math.ceil(ratio * 6) | 1));
  const cacheKey = srcRate + '>' + dstRate;
  let filter = lowpassCache.get(cacheKey);
  if (!filter) {
    filter = designLowpass(cutoff, numTaps);
    lowpassCache.set(cacheKey, filter);
  }
  const half = (numTaps - 1) / 2;
  for (let i = 0; i < outLen; i++) {
    const center = i * ratio;
    let sum = 0;
    for (let j = 0; j < numTaps; j++) {
      const srcIdx = Math.floor(center) + j - half;
      if (srcIdx >= 0 && srcIdx < src.length) sum += src[srcIdx] * filter[j];
    }
    out[i] = sum;
  }
  return out;
}
