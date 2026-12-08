#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 hcz1017
// 纯 Web 版本地预览服务：静态托管 + 跨源隔离响应头。
//
// 为什么需要它：sherpa-onnx 的 wasm 是 pthreads 构建，必须处于 crossOriginIsolated
// 才能跑（共享内存）。生产环境靠 dist-web/coi-serviceworker.js 在客户端补头，
// 但开发时用带头的本地服务更省事——省掉 Service Worker 首次注册的那次自动刷新，
// 也便于用 DevTools 看清 wasm/pthread 的真实行为。
//
// 用法：
//   npm run build:web
//   node scripts/serve-web.js            # http://127.0.0.1:8000
//   node scripts/serve-web.js 8080       # 指定端口
//
// 注意：模型 .data 不在构建产物里（GitHub Pages 单文件 100MB 上限）。
// 本地想跑通完整识别，二选一：
//   ① 把 public/wasm/sherpa-onnx-wasm-main-asr.data 拷进 dist-web/wasm/（等价自打包完整版）；
//   ② 打开页面后点「开始」，用面板里的「一键下载模型」拉一次（存 IndexedDB）。
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', 'dist-web');
// 端口解析：显式区分"没给参数"与"给了非法值"。
// 坑：`Number(argv[2]) || 8000` 会把 0（随机端口）也变成 8000；而 65536 / 8.5 / -1 会原样
// 传进 listen —— listen 对这些值是**同步抛** ERR_SOCKET_BAD_PORT（不走 'error' 事件，
// 下面那条 EADDRINUSE 提示根本接不到），用户只看到一段 Node 栈。
const RAW_PORT = process.argv[2];
const PORT = RAW_PORT === undefined ? 8000 : Number(RAW_PORT);
if (RAW_PORT !== undefined && (String(RAW_PORT).trim() === ''
  || !Number.isInteger(PORT) || PORT < 0 || PORT > 65535)) {
  console.error(`端口 "${RAW_PORT}" 非法：只接受 0–65535 的整数（0 = 由系统分配随机端口）。`);
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.data': 'application/octet-stream',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

if (!fs.existsSync(path.join(ROOT, 'index.html'))) {
  console.error(`找不到 ${ROOT}/index.html —— 请先执行 npm run build:web`);
  process.exit(1);
}

// 请求处理本体（抽出来是为了能整体包一层 try/catch：回调里同步抛错 = 进程级未捕获异常，
// 一次坏请求就能把整个预览服务打挂 —— 例如重新构建产物时 existsSync/statSync 的竞态）。
function serveStatic(req, res) {
  // 畸形百分号编码（如 /%）会让 decodeURIComponent 抛 URIError，%00 会让 path.join
  // 抛 ERR_INVALID_ARG_VALUE——两者不接住都会把 dev server 直接打挂。
  let urlPath;
  let filePath;
  try {
    urlPath = decodeURIComponent(req.url.split('?')[0]);
    // 防目录穿越：解析后必须仍在产物目录内（比较带分隔符，防 dist-web-evil 这类
    // 兄弟目录的前缀碰撞）。path.join 对非法路径会抛，所以一起放进 try。
    filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('400 Bad Request');
    return;
  }
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 ' + urlPath);
    return;
  }
  const stat = fs.statSync(filePath);
  const headers = {
    'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
    'Content-Length': stat.size,
    // —— 跨源隔离：这两条是 wasm 能初始化的前提 ——
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    // 允许跨源读取（模型从 ModelScope 下载是普通 CORS 请求，不受此约束；这里只为放宽）
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store',
  };
  // Range 支持：412MB 的 .data 走完整 GET 也可以，但浏览器 DevTools 里分段看更友好。
  // 三态：`a-b` 正常区间 ｜ `a-` 到文件尾 ｜ `-n` 末尾 n 字节（suffix range，不能当成 0-n）。
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      // 坑（全盲审查实测）：这里曾是 `let start: number;` 的 TS 注解 —— .js 文件里 node 直接
      // SyntaxError，`npm run serve:web`（README 承诺的本地预览首选入口）第一步就崩。
      let start;
      let end;
      if (!m[1]) {
        // suffix：请求最后 m[2] 字节
        const n = Number(m[2]);
        start = Math.max(0, stat.size - n);
        end = stat.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] ? Number(m[2]) : stat.size - 1;
      }
      // 非法区间（start > end、越过文件尾）按 416 拒掉，否则 Content-Length 为负
      // 会直接崩掉这条连接
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
        return;
      }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {
        ...headers,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
      });
      pipeFile(filePath, res, { start, end });
      return;
    }
  }
  res.writeHead(200, headers);
  pipeFile(filePath, res);
}

// 坑：readStream 的 'error' **不会**经由 pipe 转发给 res；没有监听器时它是进程级未捕获异常
// （文件在 stat 之后被重建/删除、权限不足、EMFILE 都会命中）——一次坏请求就把服务打挂。
function pipeFile(filePath, res, opts) {
  const stream = opts ? fs.createReadStream(filePath, opts) : fs.createReadStream(filePath);
  stream.on('error', (e) => {
    console.error('[EasySub] 读取预览文件失败：', (e && e.message) || e);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.destroy();
  });
  stream.pipe(res);
}

const server = http.createServer((req, res) => {
  try {
    serveStatic(req, res);
  } catch (e) {
    console.error('[EasySub] 预览请求处理异常：', (e && e.message) || e);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    try { res.end('500 Internal Server Error'); } catch { /* 连接已断 */ }
  }
});

// 坑：listen 失败（端口被别人占着 / 无权限绑定）走的是 'error' 事件；没有监听器时
// Node 直接抛未捕获异常栈，用户只看到一段 EADDRINUSE，不知道"换个端口"就是解决手段
// （README 里 `npm run serve:web 8322` 正是这么用的）。必须打印可执行的提示再退出。
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，换一个：npm run serve:web 8322（或任意其它端口）`);
  } else {
    console.error(`启动预览服务失败：${(e && e.message) || e}`);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  // PORT=0 时由系统分配端口，日志要打真实端口（不能打 ":0"）
  const addr = server.address();
  const actual = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log(`易字幕 Web 版预览： http://127.0.0.1:${actual}/`);
  console.log('（已下发 COOP/COEP，页面处于跨源隔离，语音识别可直接启动）');
});
