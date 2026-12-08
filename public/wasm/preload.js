// ponytail: onRuntimeInitialized 只设 __wasmReady，不在 preload 中创建 recognizer
// 双 recognizer 同时存在导致 WASM 堆崩溃（模型二次加载）
// 宿主侧（asr-engine.ts 的 waitForWasm）轮询此标志，有 30s 超时兜底。
//
// 宿主无关：wasm 目录的绝对 URL 由宿主在加载本脚本前挂到 window.__easysubWasmBase
// （扩展 = chrome.runtime.getURL('wasm/')，Web = './wasm/'）。这样同一个 preload.js
// 既能跑在扩展 offscreen 文档里，也能直接扔到 GitHub Pages 上。
var Module = {
  locateFile: function(path) {
    // nomodel 版：宿主在动态注入本脚本前已把 IndexedDB 里的模型读成 blob URL，
    // 这里同步返回即可被加载器的 fetch 无缝接管；包内自带 .data 时 __asrDataUrl
    // 为空走宿主给的基址
    if (path.endsWith('.data') && window.__asrDataUrl) return window.__asrDataUrl;
    // 宿主**必须**在加载本脚本前挂好 window.__easysubWasmBase（扩展 = chrome.runtime.getURL('wasm/')，
    // Web = resolveUrl('wasm/')）。兜底只适用于"preload.js 与加载器/模型同目录部署"的静态托管场景。
    // 坑（WL4）：原注释写"按本脚本自身位置推导"，但 locateFile 是被 emscripten 加载器回调的，
    // 那时 document.currentScript 指向的是**加载器**（或已为 null），不可能是本脚本 —— 所以那条
    // 分支实际等价于下面的 'wasm/' 字面量，这里直接写成显式兜底，行为不变。
    var base = window.__easysubWasmBase || 'wasm/';
    return base + path;
  },
  onRuntimeInitialized: function() {
    window.__wasmReady = true;
  }
};
