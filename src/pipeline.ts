// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
export enum JobStatus { Stopped, Running }

export interface PipelineEvents {
  onTextChanged: (text: string) => void;
  onSentenceDone: (text: string) => void;
  onStatusChanged: (status: JobStatus) => void;
  onError: (err: Error) => void;
}

let log = (msg: string) => console.log('[TM Pipeline]', msg);

function cleanText(text: string): string {
  return text.replace(/▁/g, ' ').trim();
}

export class Pipeline {
  private status = JobStatus.Stopped;
  private events: PipelineEvents;
  private stream: any = null;
  private lastText = '';

  constructor(events: PipelineEvents) {
    this.events = events;
  }

  getStatus() { return this.status; }

  async start() {
    if (this.status === JobStatus.Running) return;

    const r = (window as any).__recognizer;
    if (!r || !(window as any).__wasmReady) {
      // 坑（OF6）：这里**只抛出**、不再先 onError —— 两处都报会让用户看到两条重复错误；
      // 统一由调用方上报（asr-engine.init 的 `await pipeline.start()` 在 try 内 → catch →
      // ERROR 通道 → 宿主 cleanupAll/stopSession 收敛）。而"只 onError 不抛"更糟：调用方
      // 会当启动成功，继续下发 REQUEST_STREAM / 接线采集，直到 ERROR 传到宿主才收场。
      throw new Error('WASM 识别器未就绪');
    }

    this.status = JobStatus.Running;
    // 坑：createStream 在 WASM 内存紧张/句柄创建失败时可能抛异常或返回无效句柄。
    // 若不加保护：status 已置 Running 但 stream 为 null——start() 因开头幂等短路
    // 永远无法重启，feedAudio 因守卫静默丢弃全部音频，形成无法自恢复的"假 Running"。
    // 修复：失败时回滚 status=Stopped 并向上抛出，由 offscreen 的 async INIT 链路
    // catch 后走 ERROR 通道上报（offscreen.ts 对 pipeline!.start() 已有 try/catch 包裹）；
    // 同时校验返回的流及其内部句柄真值，防止后续 wasm 调用在句柄 0 上直接 abort。
    try {
      this.stream = r.createStream();
    } catch (e) {
      this.status = JobStatus.Stopped;
      this.stream = null;
      throw e instanceof Error ? e : new Error('识别流创建失败: ' + String(e));
    }
    if (!this.stream || !this.stream.handle) {
      this.status = JobStatus.Stopped;
      this.stream = null;
      throw new Error('识别流创建失败：返回无效句柄');
    }
    this.events.onStatusChanged(JobStatus.Running);
    log('识别流已创建');
  }

  stop() {
    this.status = JobStatus.Stopped;
    // 坑（OF1）：**先摘引用、再释放**。free() 抛错时若 stream 仍挂在字段上，下一次 stop()
    // 会对同一句柄二次释放；而异常冒到 engine.stop() 会跳过它的 `this.pipeline = null`，
    // hasPipeline() 继续为 true → 端口重连时 RECONNECT 把已停会话复活（幽灵会话）。
    const s = this.stream;
    this.stream = null;
    try { s?.free(); } catch (e) { log('识别流释放异常（忽略，继续收尾）: ' + e); }
    this.lastText = '';
    this.events.onStatusChanged(JobStatus.Stopped);
    this.events.onTextChanged('');
  }

  feedAudio(samples: Float32Array) {
    if (this.status !== JobStatus.Running || !this.stream) return;

    const r = (window as any).__recognizer;
    if (!r) return;

    // 坑（OF7）：这一段**全是 wasm 调用**，而本函数由引擎的 AudioWorklet 回包回调直接调用
    // （asr-engine 的 node.port.onmessage，那里没有 try）——一次 wasm 异常就会冒成未捕获错误
    // 并丢掉本帧。这里整段兜住：本帧丢弃 + 记一条日志，异常绝不越过 pipeline 边界
    // （与同文件对 onTextChanged / onSentenceDone 的兜底同口径）。
    let isEndpoint = false;
    let clean = '';
    try {
      this.stream.acceptWaveform(16000, samples);
      // 坑：isReady 可能永不返回 false（极低概率），无迭代限制，阻塞主线程。
      // 加迭代上限兜底：宁可这一帧少解一次，也不能让主线程永久卡在这里
      // （主线程一卡，60ms flush 定时器停摆，AudioWorklet 缓冲只进不出）。
      let guard = 0;
      while (r.isReady(this.stream) && guard++ < 200) {
        r.decode(this.stream);
      }

      isEndpoint = r.isEndpoint(this.stream);
      const result = r.getResult(this.stream).text;
      clean = cleanText(result);
    } catch (e) {
      log('音频帧处理异常（本帧丢弃）: ' + e);
      return;
    }

    if (clean && clean !== this.lastText) {
      this.lastText = clean;
      // 坑：显示回调必须兜住——它是同步跨进程/跨模块调用链（含 countTransform 等
      // 会在此刻触发的下游逻辑），抛错会跳过下面整段端点判定，本帧字幕丢失。
      try { this.events.onTextChanged(clean); } catch (e) { log('onTextChanged 异常: ' + e); }
    }

    // 已知边界（终审待确认，暂不改行为）：`isEndpoint` 只在 clean 非空时才 reset 流。
    // 若 sherpa 的 IsEndpoint 在"0 个有效 token"时也可能返回 true，端点标志会滞留到下一句
    // —— 但那需要在真机上确认 IsEndpoint 的空文本语义后再决定是否改为无条件 reset，
    // 贸然改动可能改变正常路径的出句时机（本仓无法离线验证）。
    if (isEndpoint && clean) {
      log('句完成: "' + clean + '"');
      // 坑：onSentenceDone 里会同步跑 WASM 标点恢复（addPunct 的异常以裸指针形式抛出）。
      // 若把它放在 r.reset() 之前且不做兜底，一次抛错就会跳过 reset —— 识别流永不重置，
      // 端点反复触发、重复出句、或后续彻底不出句（会话看似 Running 却再也不产字幕）。
      // finally 保证解码器状态无论如何都归零。
      // 快照流句柄：onSentenceDone 的下游（宿主 sink）理论上可能同步回调 stop()，
      // 那时 this.stream 已是 null —— 不能把 null 递给 wasm。
      const stream = this.stream;
      try {
        this.events.onSentenceDone(clean);
      } catch (e) {
        log('onSentenceDone 异常: ' + e);
      } finally {
        // 仅当流仍是同一份时 reset（被 stop()/换流接管后，旧句柄已 free）
        if (stream && this.stream === stream) r.reset(stream);
        this.lastText = '';
      }
    }
  }
}
