// OpenAI 兼容翻译后端的回归测试（node --test 直跑 src/translate-api.ts）。
//
// 为什么值得单测：这台用户自己的 API 有两种输入（地址 + 附加 Headers/请求体字段），
// 解析错一个字符就是"连不上/401/模型名不存在"这类没法自查的报错；
// 而"同名覆盖"和两条护栏（messages/stream 不许覆盖）是明确的产品语义，必须钉住。
//
// 为什么还带引擎侧（asr-engine）的队列用例：本轮只允许改这一个测试文件，而
// A1 的"下发 token 预算"、A3 的"改配置解退避"、A4 的"backlog 重投不升级优先级"、
// A6 的"补译去重"都发生在 asr-engine.ts 的队列里 —— 只有拿真引擎（假 worker）跑才能钉住。
// 注意：解析钩子必须**先**注册，asr-engine 内部才有无扩展名的相对导入（见文件末尾的动态 import）。
import './ts-resolve-hooks.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  API_TIMEOUT_MS, DEFAULT_API_BASE, TRANSLATE_TOKENS_CAP, TRANSLATE_TOKENS_FLOOR,
  apiSettingsFromPrefs, buildApiRequest, buildSystemPrompt,
  describeApiError, extractTranslation, isTruncatedByLength, normalizeChatUrl, originPatternFor,
  parseHeaders, parseKeyValueLines, targetLangFor, translateTokenBudget,
} from '../src/translate-api.ts';

// —— Origin 规则的范围（扩展版用它去掉 Origin，好让本地模型服务接受扩展请求）——
// 必须**只**匹配用户填的那个 origin：多匹配一个字符就等于给别的站点开洞。
test('originPatternFor：只产出该地址的 origin 匹配串', () => {
  assert.equal(originPatternFor('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/*');
  assert.equal(originPatternFor('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/*');
  assert.equal(originPatternFor('http://127.0.0.1:11434/v1/chat/completions'), 'http://127.0.0.1:11434/*');
  assert.equal(originPatternFor('https://api.example.com/v1'), 'https://api.example.com/*');
  assert.equal(originPatternFor(''), null);
  assert.equal(originPatternFor('not a url'), null);
  assert.equal(originPatternFor('ftp://x/v1'), null, '只允许 http/https');
});

const baseCfg = {
  base: 'http://127.0.0.1:11434/v1',
  model: 'qwen2.5:7b',
  key: '',
  headersText: '',
  bodyText: '',
  reasoning: '',
};

test('默认地址是用户指定的 Ollama /v1', () => {
  assert.equal(DEFAULT_API_BASE, 'http://127.0.0.1:11434/v1');
});

test('normalizeChatUrl：host:port / …/v1 / 完整端点 / 尾斜杠 都归一化到 chat/completions', () => {
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434/v1/chat/completions'),
               'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('https://api.openai.com/v1/chat/completions'),
               'https://api.openai.com/v1/chat/completions');
  // 有些网关只到 /completions
  assert.equal(normalizeChatUrl('http://x/v1/completions'), 'http://x/v1/chat/completions');
  // 带查询串/片段的完整端点不能被再追加 /v1/chat/completions（Azure OpenAI 等）
  assert.equal(normalizeChatUrl('https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-02-01'),
               'https://x.openai.azure.com/openai/deployments/d/chat/completions?api-version=2024-02-01');
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434/v1?x=1'),
               'http://127.0.0.1:11434/v1/chat/completions?x=1');
  assert.equal(normalizeChatUrl('https://api.example.com/v1/chat/completions#frag'),
               'https://api.example.com/v1/chat/completions#frag');
  assert.throws(() => normalizeChatUrl('   '), /为空/);
});

test('parseKeyValueLines：JSON 值按类型解析、其余当字符串、坏行进 problems', () => {
  const { values, problems } = parseKeyValueLines([
    '# 注释',
    'x: false',
    'y: 123',
    'top_p: 0.9',
    'response_format: {"type":"json_object"}',
    'name: qwen2.5',
    'empty:',
    '这行没有冒号',
    '',
  ].join('\n'));
  assert.equal(values.x, false);
  assert.equal(values.y, 123);
  assert.equal(values.top_p, 0.9);
  assert.deepEqual(values.response_format, { type: 'json_object' });
  assert.equal(values.name, 'qwen2.5');
  assert.equal(values.empty, '');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /没有冒号/);
});

test('值里带冒号：只在第一个冒号处切分（例如 URL / 提示词）', () => {
  const { values } = parseKeyValueLines('stop: ["a:b", "c"]');
  assert.deepEqual(values.stop, ['a:b', 'c']);
});

test('parseHeaders：头值一律字符串（HTTP 头不允许布尔/数字）', () => {
  const { headers, problems } = parseHeaders('x-debug: false\napi-key: abc123');
  assert.equal(headers['x-debug'], 'false');
  assert.equal(headers['api-key'], 'abc123');
  assert.equal(problems.length, 0);
});

test('buildApiRequest：附加字段**覆盖**默认值（这就是用户要的语义）', () => {
  const req = buildApiRequest({ ...baseCfg, bodyText: 'temperature: 0.7\ntop_p: 0.9\nnum_ctx: 8192' },
                              '你好', 'zh-en');
  assert.equal(req.body.temperature, 0.7);   // 被覆盖（默认 0）
  assert.equal(req.body.top_p, 0.9);
  assert.equal(req.body.num_ctx, 8192);
  assert.equal(req.body.model, 'qwen2.5:7b');
  assert.equal(req.body.stream, false);
  assert.equal(req.url, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(req.headers['Content-Type'], 'text/plain;charset=UTF-8');  // 无鉴权头 → 免预检（见下）
});

test('两条护栏：messages / stream 不允许被用户覆盖，但会回报 ignored', () => {
  const req = buildApiRequest({
    ...baseCfg,
    bodyText: 'stream: true\nmessages: [{"role":"user","content":"hack"}]',
  }, 'hi', 'auto');
  assert.equal(req.body.stream, false, 'stream 必须固定 false（本页按非流式解析）');
  assert.equal(req.body.messages[1].content, 'hi', '正文必须是我们给的句子');
  assert.deepEqual(req.ignored.sort(), ['messages', 'stream']);
});

// 坑：删除语法写的 `!messages` / `!stream` 同样被护栏拒绝，但 `!` 键在解析阶段就被从
// extraBody 里移除了 —— 以前的 ignored 只从 extraBody 取，于是这两个**永远不会**出现在
// ignored 里：用户以为删掉了、实际没生效，而且没有任何提示。
// 这条用例钉住"护栏拦下的删除项也必须回报"。
test('删除语法 !messages / !stream 被拦下时，同样进 ignored（不静默失效）', () => {
  const req = buildApiRequest({
    ...baseCfg,
    bodyText: '!messages\n!stream',
  }, 'hi', 'auto');
  assert.equal(req.body.stream, false, 'stream 依旧钉死 false');
  assert.equal(req.body.messages[1].content, 'hi', '正文依旧是我们给的句子');
  assert.deepEqual(req.ignored.sort(), ['messages', 'stream'],
    '被护栏拒绝的删除项必须回报，否则用户无法察觉没生效');
});

test('删除语法对普通字段仍然有效（护栏不应误伤正常删除）', () => {
  const req = buildApiRequest({
    ...baseCfg,
    bodyText: '!temperature',
  }, 'hi', 'auto');
  assert.equal('temperature' in req.body, false, '!temperature 应当真的删掉默认注入的字段');
  assert.deepEqual(req.ignored, [], '正常删除不该被当成被忽略项');
});

test('key 非空 → 默认带上 Authorization；用户可用附加头覆盖（例如 Azure 的 api-key）', () => {
  const withKey = buildApiRequest({ ...baseCfg, key: 'sk-123' }, 'hi', 'auto');
  assert.equal(withKey.headers.Authorization, 'Bearer sk-123');
  const overridden = buildApiRequest({ ...baseCfg, key: 'sk-123', headersText: 'Authorization: Api-Key abc' },
                                     'hi', 'auto');
  assert.equal(overridden.headers.Authorization, 'Api-Key abc');
  const noKey = buildApiRequest(baseCfg, 'hi', 'auto');
  assert.equal(noKey.headers.Authorization, undefined);
});

test('缺少模型名 / 附加字段格式错 → 明确抛错（别静默发一个坏请求）', () => {
  assert.throws(() => buildApiRequest({ ...baseCfg, model: '  ' }, 'hi', 'auto'), /模型名/);
  assert.throws(() => buildApiRequest({ ...baseCfg, bodyText: '坏行没有冒号' }, 'hi', 'auto'),
                /格式不对/);
});

// T4：旧用例的输入 'hi' 的预算**恰好**就是 128，所以"回落到写死 128"和"回落到按输入算的
// 预算"两种语义都能通过 —— 等于没测。这里换成预算明显不是 128 的长文本。
test('max_tokens 契约：显式值优先（「测试翻译」的 24）；非法值回落到按输入长度算的预算', () => {
  const long = '中'.repeat(120);                       // 预算 = 300，恰好不是 128
  assert.equal(buildApiRequest(baseCfg, long, 'zh-en', 24).body.max_tokens, 24, '显式值优先');
  const fallback = buildApiRequest(baseCfg, long, 'zh-en', 0).body.max_tokens;
  assert.equal(fallback, translateTokenBudget(long), '非法值必须回落到按输入算的预算');
  assert.equal(fallback, 300);
  assert.notEqual(fallback, 128, '不能回落到写死的 128（旧语义）');
  assert.equal(buildApiRequest(baseCfg, long, 'zh-en', Number.NaN).body.max_tokens, 300);
});

test('targetLangFor / buildSystemPrompt：方向与自动判定（与内置模型同口径）', () => {
  assert.equal(targetLangFor('zh-en', '你好'), 'en');
  assert.equal(targetLangFor('en-zh', 'hello'), 'zh');
  assert.equal(targetLangFor('auto', '你好'), 'en');   // 中文 → 译成英文
  assert.equal(targetLangFor('auto', 'hello'), 'zh');  // 英文 → 译成中文
  assert.match(buildSystemPrompt('auto', '你好'), /into English/);
  assert.match(buildSystemPrompt('auto', 'hello'), /into Simplified Chinese/);
  assert.match(buildSystemPrompt('auto', 'hi'), /ONLY the translation/);
});

test('提示词必须交代"原文是识别结果、可能有错"（用户明确要求）', () => {
  const p = buildSystemPrompt('zh-en', '你好');
  assert.match(p, /speech recognition/);
  assert.match(p, /typos|homophones/i);
  assert.match(p, /meant|meaning/i);
  assert.match(p, /do NOT translate obvious recognition errors literally/);
});

test('extractTranslation：choices[0].message.content / text / 空 / 垃圾', () => {
  assert.equal(extractTranslation({ choices: [{ message: { content: ' Hello ' } }] }), 'Hello');
  assert.equal(extractTranslation({ choices: [{ text: 'Hi' }] }), 'Hi');
  assert.equal(extractTranslation({ choices: [{ message: { content: '   ' } }] }), null);
  assert.equal(extractTranslation({}), null);
  assert.equal(extractTranslation(null), null);
});

test('describeApiError：常见状态码给人话，网络失败提示 CORS', () => {
  assert.match(describeApiError(401, ''), /认证失败/);
  assert.match(describeApiError(404, ''), /地址或模型不存在/);
  assert.match(describeApiError(429, ''), /限流/);
  assert.match(describeApiError(500, 'boom'), /服务端错误.*boom/);
  assert.match(describeApiError(null, 'Failed to fetch'), /跨源|CORS/);
});

test('无鉴权头时用 text/plain：**避免 CORS 预检**（本地服务不处理 OPTIONS，实测 405）', () => {
  const clean = buildApiRequest(baseCfg, 'hi', 'auto');
  assert.equal(clean.headers['Content-Type'], 'text/plain;charset=UTF-8');
  // 用户自己写了 Content-Type 时按用户的来（覆盖语义）
  const forced = buildApiRequest({ ...baseCfg, headersText: 'Content-Type: application/json' }, 'hi', 'auto');
  assert.equal(forced.headers['Content-Type'], 'application/json');
});

test('带 Key 或自定义头时只能用 application/json（预检不可避免）', () => {
  assert.equal(buildApiRequest({ ...baseCfg, key: 'sk-1' }, 'hi', 'auto').headers['Content-Type'],
               'application/json');
  assert.equal(buildApiRequest({ ...baseCfg, headersText: 'api-key: abc' }, 'hi', 'auto').headers['Content-Type'],
               'application/json');
  // 安全名单里的头不算（Accept 不会触发预检）
  assert.equal(buildApiRequest({ ...baseCfg, headersText: 'Accept: application/json' }, 'hi', 'auto')
                 .headers['Content-Type'], 'text/plain;charset=UTF-8');
});

test('超时是有界的（慢模型不能把整条翻译队列堵死）', () => {
  assert.ok(Number.isFinite(API_TIMEOUT_MS) && API_TIMEOUT_MS > 0 && API_TIMEOUT_MS <= 60000);
});

// —— 推理控制（用户要求）——
// 语义：默认空 → **完全不注入**该字段（不认识它的服务会 400）；填 none → 注入
// "reasoning_effort": "none"；仍可被附加请求体字段覆盖。

test('推理控制为空时不注入 reasoning_effort', () => {  const req = buildApiRequest({ ...baseCfg, reasoning: '' }, 'hi', 'auto');
  assert.equal('reasoning_effort' in req.body, false);
});

test('推理控制填 none → 注入 "reasoning_effort": "none"', () => {
  const req = buildApiRequest({ ...baseCfg, reasoning: 'none' }, 'hi', 'auto');
  assert.equal(req.body.reasoning_effort, 'none');
});

test('推理控制去掉首尾空白，且非 none 的值原样透传（low/medium/high…）', () => {
  assert.equal(buildApiRequest({ ...baseCfg, reasoning: '  high ' }, 'hi', 'auto').body.reasoning_effort, 'high');
});

test('附加请求体字段仍可覆盖推理控制（覆盖语义一致）', () => {
  const req = buildApiRequest({ ...baseCfg, reasoning: 'none', bodyText: 'reasoning_effort: low' },
                              'hi', 'auto');
  assert.equal(req.body.reasoning_effort, 'low');
});

test('不带 scheme 的地址：本机/内网默认 http，公网默认 https', () => {
  assert.equal(normalizeChatUrl('127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('localhost:11434/v1'), 'http://localhost:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('127.1:11434'), 'http://127.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('0.0.0.0:11434'), 'http://0.0.0.0:11434/v1/chat/completions');
  // 方括号 IPv6（带端口才坏过：先剥端口再剥括号）
  assert.equal(normalizeChatUrl('[::1]:11434'), 'http://[::1]:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('[::ffff:127.0.0.1]:11434'), 'http://[::ffff:127.0.0.1]:11434/v1/chat/completions');
  // IPv6 链路本地 / ULA（Tailscale 属于 fc00::/7）与单标签内网名：都按内网 http，否则整套连不上
  assert.equal(normalizeChatUrl('[fe80::1]:11434'), 'http://[fe80::1]:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('[fd7a:115c:a1e0::1]:11434'), 'http://[fd7a:115c:a1e0::1]:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('ollama:11434'), 'http://ollama:11434/v1/chat/completions');
  // 局域网 Ollama：必须仍然按 http（否则明文 HTTP 服务上必失败 —— 盲审 S1 实测级回归）
  assert.equal(normalizeChatUrl('192.168.1.5:11434'), 'http://192.168.1.5:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('10.0.0.7:11434/v1'), 'http://10.0.0.7:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('172.16.3.9:11434'), 'http://172.16.3.9:11434/v1/chat/completions');
  // 公网域名：绝不能因为"没写 scheme"而降级成明文 http（Authorization 会带 Key）
  assert.equal(normalizeChatUrl('api.deepseek.com/v1'), 'https://api.deepseek.com/v1/chat/completions');
});

test('删除语法 !key：去掉默认注入的字段（o 系/gpt-5 拒绝 max_tokens 与 temperature:0）', () => {
  const req = buildApiRequest({
    ...baseCfg,
    bodyText: '!max_tokens\n!temperature\nmax_completion_tokens: 128',
  }, 'hi', 'auto');
  assert.equal('max_tokens' in req.body, false);
  assert.equal('temperature' in req.body, false);
  assert.equal(req.body.max_completion_tokens, 128);
  // 护栏仍然钉死：messages / stream 删不掉
  const guarded = buildApiRequest({ ...baseCfg, bodyText: '!messages\n!stream' }, 'hi', 'auto');
  assert.equal(guarded.body.stream, false);
  assert.equal(guarded.body.messages.length, 2);
});

test('apiSettingsFromPrefs：默认地址 / 来源 / 六项设置都从持久化偏好里取', () => {  const s = apiSettingsFromPrefs({
    translateSource: 'api', translateApiBase: '', translateApiModel: 'qwen2.5:7b',
    translateApiKey: 'sk-x', translateApiHeaders: 'api-key: abc', translateApiBody: 'top_p: 0.9',
    translateApiReasoning: 'none',
  });
  assert.equal(s.source, 'api');
  assert.equal(s.base, DEFAULT_API_BASE, '留空要用默认地址');
  assert.equal(s.model, 'qwen2.5:7b');
  assert.equal(s.key, 'sk-x');
  assert.equal(s.headersText, 'api-key: abc');
  assert.equal(s.bodyText, 'top_p: 0.9');
  assert.equal(s.reasoning, 'none');
  assert.equal(apiSettingsFromPrefs({}).source, 'builtin', '默认走内置模型');
});

// ================= A1：token 预算 / finish_reason=length =================
// 钉住的 bug：预算默认写死 128，长句译文撞上限后**从中间断掉**，而链路只取 content、
// 不看 finish_reason —— 截断的半句被当成功交付并落库（"译文莫名其妙少半句"，重跑复现）。

test('A1 translateTokenBudget：短句给下限、长句按长度放大、封顶 512', () => {
  assert.equal(translateTokenBudget(''), TRANSLATE_TOKENS_FLOOR, '空输入给下限，不能是 0');
  assert.equal(translateTokenBudget('hi'), TRANSLATE_TOKENS_FLOOR, '短句不能低于 128');
  // 中文按 2.5 token/汉字：100 字 → 250
  assert.equal(translateTokenBudget('中'.repeat(100)), 250);
  // 英文按词数：60 词 → 300（译成中文最占 token 的方向）
  assert.equal(translateTokenBudget('word '.repeat(60)), 300);
  assert.equal(translateTokenBudget('中'.repeat(1000)), TRANSLATE_TOKENS_CAP, '上限 512，不能无限放大');
  assert.ok(translateTokenBudget('中'.repeat(200)) > translateTokenBudget('中'.repeat(20)), '随输入单调增长');
});

test('A1 buildApiRequest：默认 max_tokens 跟着输入长度走（不再写死 128）', () => {
  assert.equal(buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en').body.max_tokens, 300);
  // 显式值优先（「测试翻译」固定 24）；非法值（0/NaN）回落到预算而不是 128
  assert.equal(buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en', 24).body.max_tokens, 24);
  assert.equal(buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en', 0).body.max_tokens, 300);
  assert.equal(buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en', Number.NaN).body.max_tokens, 300);
});

test('A1 isTruncatedByLength：各家 finish_reason=length 的变体都要认出来', () => {
  // OpenAI
  assert.equal(isTruncatedByLength({ choices: [{ finish_reason: 'length' }] }), true);
  assert.equal(isTruncatedByLength({ choices: [{ finishReason: 'length' }] }), true);
  // Anthropic / Ollama / Gemini
  assert.equal(isTruncatedByLength({ stop_reason: 'max_tokens' }), true);
  assert.equal(isTruncatedByLength({ done_reason: 'length' }), true);
  assert.equal(isTruncatedByLength({ candidates: [{ finishReason: 'MAX_TOKENS' }] }), true);
  // 正常结束 / 缺字段 / 垃圾：绝不能误判（否则每句都当失败重试）
  assert.equal(isTruncatedByLength({ choices: [{ finish_reason: 'stop' }] }), false);
  assert.equal(isTruncatedByLength({ choices: [{ finish_reason: null }] }), false);
  assert.equal(isTruncatedByLength({ choices: [{ message: { content: '完整译文' } }] }), false);
  assert.equal(isTruncatedByLength({}), false);
  assert.equal(isTruncatedByLength(null), false);
});

// ================= A3/A4/A6：引擎侧的翻译队列行为 =================
// 坑：**必须动态 import**。ESM 是"先把整张模块图链接完、再执行任何模块体"的，静态
// `import ... from '../src/asr-engine.ts'` 会在 ts-resolve-hooks 注册之前就完成解析，
// 它内部的 `from './pipeline'` 会以 ERR_MODULE_NOT_FOUND 失败。
const { AsrEngine, TRANSLATE_WATCHDOG_MS, displayCase, normalizeForTranslate, sentenceCase } =
  await import('../src/asr-engine.ts');

// 假 worker 只记录 postMessage（真翻译不在这里跑），sink 收引擎日志。
function makeEngine() {
  const sent = [];
  const logs = [];
  const panel = [];
  const engine = new AsrEngine({
    resolveUrl: (p) => p,
    sink: { log: (m) => logs.push(m), toDisplay() {}, toPanel: (m) => panel.push(m), requestStop() {} },
  });
  engine.translateWorker = { postMessage: (m) => sent.push(m) };
  engine.translateEnabled = true;
  return { engine, sent, logs, panel };
}

// 用例结束必须收掉引擎自己的定时器（75 秒看门狗 / 退避补泵），否则 node --test 会挂住。
function stopEngine(engine) {
  engine.clearTranslateWatchdog();
  if (engine.streamThrottleTimer) { clearTimeout(engine.streamThrottleTimer); engine.streamThrottleTimer = null; }
  engine.translateEnabled = false;
  engine.translateWorker = null;
}

test('A1/A4：backlog 失败重投仍回 backlog 通道，且任务必须带 token 预算', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'backlog', seq: 3, text: 'older sentence', at: Date.now() });
  engine.pumpTranslate();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 'final', 'worker 协议不变：backlog 仍走 final 通道（回包对账只看 kind）');
  assert.ok(sent[0].maxNewTokens >= TRANSLATE_TOKENS_FLOOR,
    'A1：任务必须随 TRANSLATE 下发 token 预算（以前不带 → worker 落到写死的 128）');
  assert.equal(engine.inFlight.origin, 'backlog', '在途记账要额外保留原始语义');
  const done = engine.inFlight;
  engine.inFlight = null;
  engine.onTranslationResult(done, { ok: false, error: 'boom' });
  assert.deepEqual(engine.transQueue.map((j) => `${j.kind}#${j.seq}`), ['backlog#3'],
    '重投必须回到 backlog 通道，否则老句会反复抢占当前句的定稿');
});

test('A4：真定稿失败仍然回 final 通道（修复不能过头）', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'final', seq: 7, text: 'current sentence', at: Date.now() });
  engine.pumpTranslate();
  const done = engine.inFlight;
  engine.inFlight = null;
  engine.onTranslationResult(done, { ok: false, error: 'boom' });
  assert.deepEqual(engine.transQueue.map((j) => `${j.kind}#${j.seq}`), ['final#7']);
  assert.equal(engine.transQueue[0].attempts, 1, '重投要累加尝试次数（MAX_TRANSLATE_ATTEMPTS 才生效）');
});

test('A3（入口 1/3）：setTranslateApiSettings 改配置立刻解开退避窗口', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.translateBackoffMs = 30000;
  engine.translateNextAttemptAt = Date.now() + 30000;   // 上一场失败留下的最坏退避
  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });
  assert.equal(engine.translateBackoffMs, 500, '改配置后必须回到 500ms');
  assert.equal(engine.translateNextAttemptAt, 0);
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 1,
    '退避复位后应当场把排队的任务泵出去');
});

test('A3（入口 2/3）：notifyTranslationModelImported 重新导入模型后立刻解开退避窗口', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.translateBackoffMs = 30000;
  engine.translateNextAttemptAt = Date.now() + 30000;
  engine.translateWarned = true;                 // 上一场因缺模型关掉的告警门
  engine.transQueue.push({ kind: 'final', seq: 2, text: 'hello', at: Date.now() });
  engine.notifyTranslationModelImported();
  assert.equal(engine.translateWarned, false, '告警门必须复位（模型已换成新的）');
  assert.equal(engine.translateBackoffMs, 500);
  assert.equal(engine.translateNextAttemptAt, 0);
  assert.ok(sent.some((m) => m.type === 'RESET_MODEL_CACHE'), '要通知 worker 丢掉旧加载缓存');
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 1, '复位后应当场泵出排队任务');
});

test('A3（入口 3/3）：测试翻译成功（finishTranslateTest ok）后立刻解开退避窗口', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  let resolved = null;
  engine.translateTestResolver = (r) => { resolved = r; };
  engine.translateBackoffMs = 30000;
  engine.translateNextAttemptAt = Date.now() + 30000;
  engine.transQueue.push({ kind: 'final', seq: 3, text: 'hello', at: Date.now() });
  engine.finishTranslateTest({ ok: true, text: 'Hi' });
  assert.equal(resolved?.ok, true, '测试 Promise 必须被结算');
  assert.equal(engine.translateBackoffMs, 500);
  assert.equal(engine.translateNextAttemptAt, 0);
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 1, '复位后应当场泵出排队任务');
  // 对照组：测试**失败**不动退避（失败仍在持续，保持既有节流）
  const e2 = makeEngine();
  t.after(() => stopEngine(e2.engine));
  e2.engine.translateBackoffMs = 30000;
  e2.engine.translateNextAttemptAt = Date.now() + 30000;
  e2.engine.finishTranslateTest({ ok: false, error: 'boom' });
  assert.equal(e2.engine.translateBackoffMs, 30000, '失败不该复位退避（否则会变成无效重试风暴）');
});

test('遗留项：测试翻译成功后要复位 translateWarned（否则队列被"缺模型"分支再清空）', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  // 场景：本场曾因缺模型置位（pumpTranslate 会把入队任务"只记账不提交"地清空），
  // 用户随后走「测试翻译」把模型修好 —— 这条路径不走 TRANSLATION_SETTINGS_LIVE /
  // 模型导入，所以告警门只能由 finishTranslateTest(ok) 自己复位。
  engine.translateWarned = true;
  engine.translateBackoffMs = 30000;
  engine.translateNextAttemptAt = Date.now() + 30000;
  engine.transQueue.push({ kind: 'final', seq: 4, text: 'hello', at: Date.now() });
  engine.finishTranslateTest({ ok: true, text: 'Hi' });
  assert.equal(engine.translateWarned, false,
    '告警门必须复位（与 notifyTranslationModelImported 同口径）');
  assert.equal(engine.translateBackoffMs, 500);
  assert.equal(engine.translateNextAttemptAt, 0);
  assert.ok(sent.some((m) => m.type === 'TRANSLATE'),
    '复位后 recoverGaveUp 重排的任务必须真的提交（以前被 pumpTranslate 的缺模型分支清空）');
});

test('A6：已交付定稿的句子不再重复进 backlog（旧守卫拿译文比原文，恒不成立）', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  // 占住在途槽：否则 pumpTranslate 会立刻把刚入队的任务取走，队列状态就观察不到了
  engine.inFlight = { kind: 'stream', seq: 99, text: 'busy', origin: 'stream' };
  engine.finalDoneBySeq.add(5);
  // 旧实现比的是"存下来的译文 === 规范化后的原文"（译文与原文除"模型原样回显"外永不相等，
  // 守卫恒不成立）；现在只按 finalDoneBySeq 判。P3-5 之后那个死状态已删除。
  engine.translateBacklog(5, '原句');
  assert.deepEqual(engine.transQueue, [], '定稿已交付的句子不该再补译（旧守卫恒不成立，会重复入队）');
  // 队列里已有同 seq 的 final 时也不加 backlog（它一定会先把定稿交付掉）
  engine.transQueue.push({ kind: 'final', seq: 6, text: '另一句', at: Date.now() });
  engine.translateBacklog(6, '另一句');
  assert.equal(engine.transQueue.filter((j) => j.seq === 6).length, 1, '不能同时排 final 与 backlog');
  // 未交付、也没有在队 final 的句子照常入队（别把守卫修成"一律不进"）
  engine.translateBacklog(8, '第三句');
  assert.deepEqual(engine.transQueue.map((j) => `${j.kind}#${j.seq}`), ['final#6', 'backlog#8']);
});

// ================= F2：缩写不再被 sentenceCase 二次降级 =================
// 钉住的 bug：sentenceCase 以前对非 CJK 句做"句中一律小写"，把 punctuator 刚保留好的缩写
// 又写坏 —— 实测 displayCase(addPunctuation('US officials use the API')) 得到
// "Us officials use the api"（US→Us、API→api）。现在显示层与 punctuator 共用同一份
// normalizeSentenceCase（缩写白名单 + 含数字 token + 连字符复合词原样保留），不再有两份规则。
test('F2 sentenceCase：缩写/含数字/连字符 token 原样保留，普通词仍小写', () => {
  assert.equal(sentenceCase('US officials use the API and GPT'), 'US officials use the API and GPT');
  assert.equal(sentenceCase('USE THE API'), 'Use the API', '句首大写，句中缩写保留');
  assert.equal(sentenceCase('THE QUICK BROWN FOX'), 'The quick brown fox', '普通词句中一律小写');
  assert.equal(sentenceCase('USE 5G AND WI-FI'), 'Use 5G and WI-FI', '含数字 token 与连字符复合词不动');
  assert.equal(sentenceCase('HELLO. THIS IS THE API.'), 'Hello. This is the API.', '按句切分后每句句首仍大写');
});

test('F2 sentenceCase：CJK 句原样返回、i → I 规则仍在', () => {
  assert.equal(sentenceCase('你好 WORLD'), '你好 WORLD', '含 CJK 的句子原样返回（既有行为）');
  assert.equal(sentenceCase('HELLO I THINK'), 'Hello I think', '句中单独的 i 仍要变成 I');
  // 白名单里的 AM 与 punctuator 完全同口径（同一份规则）：句中保持大写，不再有第二套判断
  assert.equal(sentenceCase('HELLO I AM HERE'), 'Hello I AM here');
  assert.equal(sentenceCase('TELL US ABOUT IT'), 'Tell US about it', '全大写白名单 token 即便在句中也不降级');
  assert.equal(sentenceCase('TELL us ABOUT IT'), 'Tell us about it', '小写 us（代词）不能被反写成 US');
});

test('F2 displayCase / normalizeForTranslate 用同一份规则（用户实测的那条路径）', () => {
  // displayCase(addPunctuation(...)) 是字幕显示与翻译输入的共同入口；这里直接喂"标点模型
  // 已经处理好"的串，断言显示层不会把它再降级。
  assert.equal(displayCase('US officials use the API.'), 'US officials use the API.');
  assert.equal(normalizeForTranslate('USE THE API'), 'Use the API');
  assert.equal(normalizeForTranslate('PLAIN ENGLISH TEXT'), 'Plain english text');
});

// ================= F1：翻译 worker 的日志不得带语音内容 =================
// 钉住的 bug：worker 曾把识别原文/译文片段直接 console.log 出去（JSON.stringify(text/out/result)
// .slice(...)）。用户按 issue 模板贴控制台输出或录屏 DevTools 时，语音内容就随日志外泄 ——
// 而产品承诺"识别内容只在本机"。这里做**源码级**守卫：worker 在浏览器里跑，Node 侧无法直接
// 执行它，但"日志参数里不得再出现内容序列化"是可以静态钉住的（内容只能经 contentForDebug 开关）。
test('F1 translation-worker 日志只留耗时/长度，不再序列化原文/译文', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/translation-worker.ts', import.meta.url), 'utf8');
  // 每条 console.* 调用取到语句结尾（`;`）为止 —— 这样跨行写法也能覆盖
  const leaks = [];
  for (const m of src.matchAll(/console\.\w+\s*\(/g)) {
    const end = src.indexOf(';', m.index);
    const call = src.slice(m.index, end < 0 ? m.index + 300 : end);
    if (/JSON\.stringify\(\s*(text|out|result|trimmed|payload)\b/.test(call)) leaks.push(call.slice(0, 120));
  }
  assert.deepEqual(leaks, [], '日志里不得直接序列化原文/译文（内容外泄）');
  // 排障手段要保留：内容只在显式开关（globalThis.__easysubDebug）下才打印
  assert.match(src, /function contentForDebug\(/, '必须保留显式调试开关，而不是删掉全部排障信息');
  assert.ok((src.match(/contentForDebug\(/g) || []).length >= 4, 'contentForDebug 至少要覆盖三条内容日志 + 定义');
});

// ================= T1：回包对账三道门 + 看门狗 =================
// 为什么补这块：以前的用例直接调 onTranslationResult(done, ...)，等于跳过了"这条回包该不该被
// 采用"的三道门（来源 / seq+gen+kind 对齐 / 看门狗放弃后 transGen 递增）—— 这正是
// "半截流式译文被当定稿交付""看门狗放弃后旧回包覆盖新结果"两类事故的发生地。
test('T1 回包对账：来源 / gen / kind 三道门丢弃脏回包，对得上的才交付', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'final', seq: 3, text: 'hello', at: Date.now() });
  engine.pumpTranslate();
  const gen = engine.transGen;
  const reply = (extra = {}) => ({ type: 'TRANSLATION', seq: 3, gen, kind: 'final', ok: true, text: '译文', ...extra });

  // ① 来源不是当前 worker（worker 重建/换代后旧实例的迟到回包）
  engine.handleWorkerMessage(reply(), { postMessage() {} });
  assert.equal(engine.inFlight?.seq, 3, '来源不符的回包不能结算在途任务');
  assert.equal(engine.finalDoneBySeq.has(3), false, '脏回包不能冒充定稿已交付');

  // ② gen 不匹配（跨会话撞号 / 看门狗放弃后才到的回包）
  engine.handleWorkerMessage(reply({ gen: gen + 1 }));
  assert.equal(engine.inFlight?.seq, 3, 'gen 不符的回包不能结算在途任务');
  assert.equal(engine.finalDoneBySeq.has(3), false, 'gen 不符的回包不能冒充定稿已交付');

  // ③ kind 不匹配：同句同代的 stream 回包不能顶替在途的 final（半截译文当定稿）
  engine.handleWorkerMessage(reply({ kind: 'stream' }));
  assert.equal(engine.inFlight?.kind, 'final', 'kind 不符的回包不能结算在途任务');
  assert.equal(engine.finalDoneBySeq.has(3), false, 'kind 不符的回包不能冒充定稿已交付');

  // ④ 三道门都对得上：必须采用并交付
  engine.handleWorkerMessage(reply());
  assert.equal(engine.inFlight, null);
  assert.equal(engine.translateWatchdog, null, '采用回包后必须清掉看门狗（否则 75s 后会误放弃新的在途任务）');
  assert.equal(engine.finalDoneBySeq.has(3), true, '定稿交付后要记账（backlog 去重依赖它）');
  assert.equal(engine.translateBackoffMs, 500);
});

test('T1 看门狗到期：旧回包被丢弃、任务回 origin 通道、transGen 递增', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'backlog', seq: 5, text: 'old line', at: Date.now() });
  engine.pumpTranslate();
  const genBefore = engine.transGen;
  assert.equal(engine.inFlight?.origin, 'backlog');

  t.mock.timers.tick(TRANSLATE_WATCHDOG_MS);   // 到点：放行队列

  assert.equal(engine.transGen, genBefore + 1, '放弃在途必须递增代次（旧回包从此一律对不上号）');
  assert.equal(engine.inFlight?.origin, 'backlog', '被放弃的补译重投后仍走 backlog 通道（不升级成 final）');
  assert.equal(engine.transQueue.length, 0, '重投的任务应立刻被泵出');
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 2, '放弃后必须重投一次');
  assert.ok(sent[1].maxNewTokens >= TRANSLATE_TOKENS_FLOOR, '重投仍要带 token 预算');

  // 迟到的旧回包（gen 已过期）：即使 seq/kind 都对，也必须被丢弃
  engine.handleWorkerMessage({ type: 'TRANSLATION', seq: 5, gen: genBefore, kind: 'final', ok: true, text: '迟到译文' });
  assert.equal(engine.finalDoneBySeq.has(5), false, '过期回包不能冒充定稿已交付');
});

// ================= T2：看门狗 > worker 任务超时 的不变式 =================
test('T2 不变式：引擎看门狗必须比 worker 单条任务超时晚 5s 以上', async () => {
  const { readFileSync } = await import('node:fs');
  const wsrc = readFileSync(new URL('../src/translation-worker.ts', import.meta.url), 'utf8');
  // worker 不能 import 进 Node（依赖 @huggingface/transformers + Worker 环境）：
  // 用源码级读取取它的常量值，再和引擎导出的 TRANSLATE_WATCHDOG_MS 比大小。
  const m = wsrc.match(/export const TRANSLATE_JOB_TIMEOUT_MS = (\d[\d_]*)/);
  assert.ok(m, 'translation-worker 必须导出 TRANSLATE_JOB_TIMEOUT_MS');
  const jobTimeout = Number(m[1].replace(/_/g, ''));
  assert.ok(Number.isFinite(jobTimeout) && jobTimeout > 0);
  // 理由：必须让 **worker 的兜底先响**（它回一条明确的失败，引擎按既有退避重试）。若引擎先
  // 放弃，它会递增 transGen 并重投同一句；旧回包因 gen 不匹配被丢弃，新回包又可能落在
  // "已交付/已放弃"状态之外 —— 该句译文永久丢失（历史上 25s 看门狗就是这么丢译文的）。
  assert.ok(TRANSLATE_WATCHDOG_MS > jobTimeout + 5000,
    `看门狗(${TRANSLATE_WATCHDOG_MS}ms) 必须 > worker 任务超时(${jobTimeout}ms) + 5s`);
});

// ================= T5：A1/A2 的 worker 接线（源码级守卫） =================
// 为什么只能源码级：translation-worker.ts 依赖 @huggingface/transformers 与真实 Worker 环境，
// Node 侧 import 不了。但"截断必须抛错""同 modelId 复用 in-flight Promise"这两条接线一旦被
// 改回旧写法，纯函数测试全绿也发现不了（正是本轮 A1/A2 的教训），所以静态钉住最低成本可行。
test('T5 A1/A2 接线：截断必抛错；同 modelId 复用 in-flight 加载 Promise', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/translation-worker.ts', import.meta.url), 'utf8');

  // A1②：判为截断后必须 throw（走引擎既有退避重试），不能把半句当成功返回。
  // 只看到 at 之后的 400 字符不够：后面紧跟的 `if (out == null) throw` 会冒充"已经抛错"，
  // 所以把范围限定到"截断判定 → 没有译文判定"之间。
  const at = src.indexOf('isTruncatedByLength(payload)');
  assert.ok(at >= 0, 'worker 必须检查 finish_reason 截断');
  const end = src.indexOf('if (out == null)', at);
  assert.ok(end > at, '截断判定必须在"响应里没有译文"之前生效');
  const guarded = src.slice(at, end);
  assert.match(guarded, /throw new Error\(/, '截断必须抛错（否则半句译文被当成功交付并落库）');
  assert.match(guarded, /截断/, '错误信息要说明是 token 上限截断，便于用户自查');

  // A2：命中 in-flight 记录就复用同一个 Promise（旧写法只在 await pipeline() 成功后写
  // loadCache，超时"不再等"后重投会再加载一个 216MB 的 pipeline）
  assert.match(src, /const inflight = loading\.get\(modelId\);\s*\n\s*if \(inflight\) return inflight;/,
    'getPipeline 必须先复用 in-flight 加载');
  assert.match(src, /loading\.set\(modelId, task\)/, 'in-flight 记录必须在返回前登记');

  // 超时"不再等"不能删记录：只有 settle（.finally）里才删
  const fin = src.indexOf('.finally(() =>');
  assert.ok(fin >= 0, '必须在 settle 时清理 in-flight 记录');
  assert.match(src.slice(fin, fin + 300), /loading\.delete\(modelId\)/,
    'in-flight 记录只能在 settle 时删除（否则重投会二次加载）');

  // RESET_MODEL_CACHE 也要清它（否则用户刚导入的新模型被旧加载挡住）
  const reset = src.indexOf("if (msg.type === 'RESET_MODEL_CACHE')");
  assert.ok(reset >= 0);
  assert.match(src.slice(reset, reset + 900), /loading\.clear\(\)/);
});

// ================= A7/A8：放弃判据与"配置修好后恢复" =================
// A7 的背景：旧判据是**次数**（MAX_TRANSLATE_ATTEMPTS=4）。快失败（模型还在起、连接被拒、4xx）
// 每轮只要几毫秒，500+1000+2000ms ≈ 3.5 秒就把预算用光 → 该句定稿被永久判死，而 backlog 对
// 已放弃的 seq 直接 return，整场再没有补译路径。现在判据是"自首次失败起约 60s"（次数只兜底）。
test('A7：放弃判据按时间（约 60s）而非 4 次快失败，且放弃时给面板一条可见提示', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { engine, panel } = makeEngine();
  t.after(() => stopEngine(engine));
  const GIVE_UP_MS = AsrEngine.TRANSLATE_GIVE_UP_MS;   // private static 在运行时仍可读
  assert.ok(GIVE_UP_MS >= 30000, `放弃窗口应至少 30s（实际 ${GIVE_UP_MS}），否则几秒的瞬时故障就判死`);

  // 跳过退避窗口（本用例只验证"放弃判据"，不验证退避节奏）
  const failOnce = () => {
    engine.translateNextAttemptAt = 0;
    if (engine.streamThrottleTimer) { clearTimeout(engine.streamThrottleTimer); engine.streamThrottleTimer = null; }
    engine.pumpTranslate();
    assert.ok(engine.inFlight, '任务应已提交给 worker');
    engine.handleWorkerMessage({
      type: 'TRANSLATION', seq: 1, gen: engine.transGen, kind: 'final', ok: false, error: 'boom',
    });
  };

  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  failOnce();
  assert.equal(engine.gaveUpFinalBySeq.has(1), false);
  for (let i = 2; i <= 5; i++) {
    t.mock.timers.tick(1000);   // 每秒一次快失败
    failOnce();
    assert.equal(engine.gaveUpFinalBySeq.has(1), false,
      `第 ${i} 次失败（约 ${i} 秒）还不该放弃 —— 旧实现第 4 次（≈3.5 秒）就永久判死了`);
  }

  // 超过时间窗口后再失败一次：这时才允许放弃
  t.mock.timers.tick(GIVE_UP_MS + 1000);
  failOnce();
  assert.equal(engine.gaveUpFinalBySeq.has(1), true, '超过窗口才放弃');
  assert.equal(engine.translateFailSinceBySeq.has(1), false, '放弃后清掉失败时钟');
  assert.equal(engine.transQueue.length, 0, '放弃的句子不再排队');

  // 可见提示：必须是 LOG（ERROR 在扩展/Web 都会把整场会话停掉），且带 seq
  const notice = panel.find((m) => m.code === 'translateGaveUp');
  assert.ok(notice, '放弃时必须给面板一条可见提示（不能只写引擎日志）');
  assert.equal(notice.type, 'LOG', '不能用 ERROR：宿主会把会话收敛成停止');
  assert.equal(notice.seq, 1);
  assert.ok(panel.every((m) => m.type !== 'ERROR'), '整条路径都不该发 ERROR');
});

test('A8：修复配置后，已放弃的句子会被真正补投（不再永久缺一行）', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  // 模拟：seq=2 已被放弃，但定稿原文还留在 lastFinalTexts 里（约 10 句环形）
  engine.gaveUpFinalBySeq.add(2);
  engine.lastFinalTexts.set(2, '原句');
  engine.translateFailSinceBySeq.set(2, Date.now() - 120000);   // 旧的失败时钟（已超窗口）

  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });

  assert.equal(engine.gaveUpFinalBySeq.has(2), false, '配置换了就不再是"已放弃"');
  assert.equal(engine.translateFailSinceBySeq.has(2), false, '必须给该句一个全新的重试窗口');
  const posted = sent.filter((m) => m.type === 'TRANSLATE');
  assert.equal(posted.length, 1, '应当把该句以 backlog 重新入队并立刻泵出去');
  assert.equal(posted[0].seq, 2);
  assert.equal(posted[0].kind, 'final', 'backlog 仍走 worker 的定稿通道（协议不变）');
});

test('A8：已交付过定稿 / 已在队列里的句子不会被重复补投', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.gaveUpFinalBySeq.add(3).add(4);
  engine.lastFinalTexts.set(3, '已经交付过的句子');
  engine.lastFinalTexts.set(4, '已经在队列里的句子');
  engine.finalDoneBySeq.add(3);
  engine.transQueue.push({ kind: 'final', seq: 4, text: '已经在队列里的句子', at: Date.now() });

  engine.notifyTranslationModelImported();

  assert.equal(engine.gaveUpFinalBySeq.size, 0, '放弃集合仍要清掉（模型换了）');
  // 队列里的 final#4 可能已被 pump 取进 inFlight：两处加起来只能有一份
  const places = (engine.inFlight?.seq === 4 ? 1 : 0) + engine.transQueue.filter((j) => j.seq === 4).length;
  assert.equal(places, 1, '同一句不能同时占两条通道');
  const posted = sent.filter((m) => m.type === 'TRANSLATE');
  assert.equal(posted.filter((m) => m.seq === 3).length, 0, '已交付过定稿的句子不能再翻一遍');
  assert.equal(posted.filter((m) => m.seq === 4).length, 1, '已在队列里的句子只会被泵出一次');
});

test('A9：改配置后首条错误日志不再被 30 秒节流吞掉', (t) => {
  const { engine, logs } = makeEngine();
  t.after(() => stopEngine(engine));
  // 失败路径被 30 秒节流（既有行为：防刷屏）—— 但"配置变了"之后必须重新可打印，
  // 否则用户刚改好配置、正在排查时，最需要的那条错误恰好被吞掉。
  const failOnce = () => {
    engine.translateNextAttemptAt = 0;
    if (engine.streamThrottleTimer) { clearTimeout(engine.streamThrottleTimer); engine.streamThrottleTimer = null; }
    if (!engine.inFlight) engine.pumpTranslate();
    assert.ok(engine.inFlight, '任务应已提交');
    engine.handleWorkerMessage({
      type: 'TRANSLATION', seq: 1, gen: engine.transGen, kind: 'final', ok: false, error: 'boom',
    });
  };
  const errLines = () => logs.filter((l) => l.includes('翻译出错')).length;

  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  failOnce();
  assert.equal(errLines(), 1, '首条错误要打印');
  failOnce();
  assert.equal(errLines(), 1, '30 秒内的重复失败仍被节流（既有行为不能被改坏）');

  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });
  failOnce();
  assert.equal(errLines(), 2, '配置变了之后的首条错误必须重新打印');
});

// ================= A11/A12：放弃判据的两个自洽性问题 =================
// 共用：模拟"worker 一直失败"，跳过退避窗口（本组用例只验证放弃判据/恢复，不验证退避节奏）。
function failSeqOnce(engine, seq, kind = 'final') {
  const failOnce = () => {
    engine.translateNextAttemptAt = 0;
    if (engine.streamThrottleTimer) { clearTimeout(engine.streamThrottleTimer); engine.streamThrottleTimer = null; }
    if (!engine.inFlight) engine.pumpTranslate();
    assert.ok(engine.inFlight, `任务 seq=${seq} 应已提交`);
    engine.handleWorkerMessage({
      type: 'TRANSLATION', seq, gen: engine.transGen, kind, ok: false, error: 'boom',
    });
  };
  return failOnce;
}

// A11 的背景：A7 把放弃判据改成"自首次失败起 60s"，但当时还有一处按句龄清理失败时钟的逻辑
// （minAlive = sentenceSeq - BACKLOG_MAX - 2）。语速快时（句间隔 < 6s）时钟在 60s 到点前就被删，
// 每次失败都从 now 重新计时 → 判据退化成"12 次上限"，超时型失败下一条病句能占着在途槽很久。
test('A11：快语速下失败时钟不被句龄清理，60s 时间窗仍然生效', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.sentenceSeq = 20;   // 快语速：seq=1 已经落后当前句 19 句
  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  const failOnce = failSeqOnce(engine, 1);

  const firstFailAt = Date.now();
  failOnce();
  assert.equal(engine.translateFailSinceBySeq.get(1), firstFailAt,
    '失败时钟必须保留：按句龄清理会让 60s 时间窗失效（判据退化成次数上限）');

  for (let i = 0; i < 5; i++) { t.mock.timers.tick(10000); failOnce(); }   // 约到 50s
  assert.equal(engine.translateFailSinceBySeq.get(1), firstFailAt, '多轮失败后首次失败时间不能被重置');
  assert.equal(engine.gaveUpFinalBySeq.has(1), false, '还没到 60s 窗口，不该放弃');

  t.mock.timers.tick(15000);   // 超过窗口
  failOnce();
  assert.equal(engine.gaveUpFinalBySeq.has(1), true, '60s 到点必须放弃（否则病句会长期占用在途槽）');
});

// A12 的背景：放弃发生在"首次失败 60s 后"，快语速下该句早被 lastFinalTexts（只留最近约 10 句）
// 淘汰 → recoverGaveUp 拿不到原文会静默跳过，而放弃提示承诺"测试通过会自动补译该句"。
test('A12：被放弃的句子即使已被 lastFinalTexts 淘汰，恢复时仍能补投', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.sentenceSeq = 30;                       // 快语速：这句早已被淘汰
  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  const failOnce = failSeqOnce(engine, 1);

  failOnce();                                    // 第 1 次失败：只登记时钟
  t.mock.timers.tick(61000);
  failOnce();                                    // 超过 60s 窗口 → 放弃
  assert.equal(engine.gaveUpFinalBySeq.has(1), true);
  assert.equal(engine.gaveUpTextBySeq.get(1), 'hello', '放弃时必须留存原文（A12）');
  assert.equal(engine.lastFinalTexts.has(1), false, '前提：这句确实不在 lastFinalTexts 里');

  const before = sent.filter((m) => m.type === 'TRANSLATE').length;
  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });
  const posted = sent.filter((m) => m.type === 'TRANSLATE');
  assert.equal(posted.length, before + 1, '应当靠留存的原文把该句补投回来');
  assert.equal(posted[posted.length - 1].seq, 1);
  assert.equal(engine.gaveUpTextBySeq.has(1), false, '重新排队后不再留存（改由交付/再放弃决定）');
});

// ================= A21：worker 回包异常的兜底与来源门 =================
test('A21：onmessageerror 丢掉回包后，在途任务按 origin 重投并放行队列', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'backlog', seq: 4, text: 'old line', at: Date.now() });
  engine.pumpTranslate();
  assert.equal(engine.inFlight?.origin, 'backlog', '前提：在途的是一条补译任务');
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 1);

  engine.handleWorkerMessageError();   // 模拟 onmessageerror（消息解析失败，回包已丢）

  // 旧实现只把 inFlight 清成 null：既不重投也不泵 —— 该句译文永久丢失（或要等 75s 看门狗）。
  assert.equal(engine.inFlight?.origin, 'backlog', '必须按 origin 重投并立刻泵出（不升级成 final）');
  assert.equal(engine.transQueue.length, 0, '重投的任务应立刻被泵出');
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 2, '丢掉一次回包就该重投一次');
  assert.ok(engine.translateWatchdog, '重投后要看护新任务（否则慢回包会让 inFlight 永久挂住）');
  assert.equal(engine.inFlight.attempts, 1, '重投要累加尝试次数（放弃判据依赖它兜底）');
});

test('A21：测试回包同样只接受当前 worker 来的（来源门在 test 分支之前）', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  const seen = [];
  engine.translateTestResolver = (r) => seen.push(r);

  // 来自**别的** worker（旧实例）的迟到测试回包：不能结算当前测试
  engine.handleWorkerMessage({ type: 'TRANSLATION', test: true, ok: true, text: 'Hi' }, { postMessage() {} });
  assert.equal(seen.length, 0, '非当前 worker 的测试回包必须被丢弃');

  // 来自当前 worker：正常结算（写入 resolver 后清空）
  engine.handleWorkerMessage({ type: 'TRANSLATION', test: true, ok: true, text: 'Hi' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].ok, true);
  assert.equal(seen[0].text, 'Hi');
  assert.equal(engine.translateTestResolver, null, '结算后 resolver 必须清空');
});

// ================= A23/A24：缺模型与容量钳制也要记账（不能无声丢掉句子） =================
test('A23：no-model 回包按放弃记账、期间新句子也不丢；导入模型后能补投', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  engine.pumpTranslate();
  engine.handleWorkerMessage({
    type: 'TRANSLATION', seq: 1, gen: engine.transGen, kind: 'final',
    ok: false, reason: 'no-model', error: null, text: null,
  });

  assert.equal(engine.translateWarned, true, '仍然要立告警门（只负责日志去重/不再送 worker）');
  assert.equal(engine.gaveUpFinalBySeq.has(1), true, 'no-model 的句子必须记账（以前直接蒸发）');
  assert.equal(engine.gaveUpTextBySeq.get(1), 'hello', '要留存原文供恢复补投');
  assert.equal(engine.transQueue.length, 0, 'no-model 不该把任务塞回队列空转');

  // 缺模型期间后续句子的定稿：以前 translateFinal 直接 return → 整场补不回来
  engine.sentenceSeq = 2;
  engine.translateFinal('world');
  assert.equal(engine.gaveUpFinalBySeq.has(2), true, '缺模型期间的后续句子也要记账');
  assert.equal(engine.transQueue.length, 0, '缺模型期间不往 worker 送（不再空跑往返）');

  // 用户导入模型
  const before = sent.filter((m) => m.type === 'TRANSLATE').length;
  engine.notifyTranslationModelImported();
  assert.equal(engine.translateWarned, false, '告警门要复位');
  assert.equal(engine.gaveUpFinalBySeq.size, 0, '恢复后放弃集合清空');
  const posted = sent.filter((m) => m.type === 'TRANSLATE');
  assert.equal(posted.length, before + 1, '立刻补投一条（串行，一条一条来）');
  assert.equal(posted[posted.length - 1].seq, 1, '按 seq 升序先补最早的');
  assert.ok(engine.transQueue.some((j) => j.seq === 2 && j.kind === 'backlog'),
    '第二句排在队列里等下一轮');
});

test('A24：backlog 超出容量被钳掉时记账，配置变化后能补投', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  // 占住在途槽：本用例只看队列容量与记账，不让 pump 把任务取走
  engine.inFlight = { kind: 'stream', seq: 999, text: 'busy', origin: 'stream' };
  engine.sentenceSeq = 100;
  const MAX = AsrEngine.BACKLOG_MAX;
  for (let i = 1; i <= MAX + 2; i++) engine.translateBacklog(i, 'line ' + i);

  assert.equal(engine.transQueue.filter((j) => j.kind === 'backlog').length, MAX,
    '容量钳制语义不变（只留 MAX 条）');
  assert.equal(engine.gaveUpFinalBySeq.has(1), true, '被钳掉的最老补译必须记账（否则永久缺译文）');
  assert.equal(engine.gaveUpTextBySeq.get(1), 'Line 1', '并留存原文，供恢复时补投');

  // ① 队列仍然满时恢复：补投进去的"老 seq"会被容量钳制立刻再钳掉（丢最老的策略没变），
  //    但**会重新记账**——信息不丢，等有空间时还能再补。这一点是这条修复的关键。
  engine.inFlight = null;
  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });
  assert.equal(engine.gaveUpFinalBySeq.has(1), true,
    '满队列时恢复会被再次钳制，但必须重新记账（不能把"这句没翻"的事实弄丢）');

  // ② 队列腾出空间后（模拟前面几句已经跑完），下一次配置变化就能把它真正补回去
  engine.inFlight = null;
  engine.transQueue.splice(0, 2);
  engine.setTranslateApiSettings({
    source: 'api', base: DEFAULT_API_BASE, model: 'qwen2.5:7b',
    key: '', headersText: '', bodyText: '', reasoning: '',
  });
  assert.ok(engine.transQueue.some((j) => j.seq === 1 && j.kind === 'backlog')
    || engine.inFlight?.seq === 1, '被钳掉的句子应被补回（队列或在途）');
});

test('A25：postMessage 抛错时测试翻译立刻失败，而不是 reject/空等 70 秒', async (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  // 模拟"worker 引用已失效"：postMessage 直接抛（真实场景里 terminate 后的 Worker 句柄）
  engine.translateWorker = { postMessage() { throw new Error('dead-worker'); } };
  const r = await engine.testTranslate('hello', 'auto');   // 不 catch：本契约是只 resolve
  assert.equal(r.ok, false);
  assert.equal(r.error, 'worker-post-fail', '要给出可读错误码，而不是未处理拒绝');
});

test('A26：看门狗只放弃它自己那条任务（seq 不匹配时不误杀）', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'final', seq: 7, text: 'seven', at: Date.now() });
  engine.pumpTranslate();
  assert.equal(engine.inFlight?.seq, 7);
  const genBefore = engine.transGen;
  // 防御场景：看门狗属于 seq=7，但在途记账已被换成 seq=8（某提交点漏了 arm/clear 才会发生）
  engine.inFlight = { kind: 'final', seq: 8, text: 'eight', origin: 'final', attempts: 0 };

  t.mock.timers.tick(TRANSLATE_WATCHDOG_MS);

  assert.equal(engine.inFlight?.seq, 8, 'seq 不匹配时不能把当前在途任务当超时放弃');
  assert.equal(engine.transGen, genBefore, '也不能递增代次（否则会作废这条任务的回包）');
  assert.equal(engine.transQueue.some((j) => j.seq === 8), false, '不应把 seq=8 重投进队列');
});

// ================= E3/E7/E9：恢复容量、关翻译收尾、backlog 重试预算 =================
test('E3：recoverGaveUp 超容量时保留剩余记号（不再一次性清空）', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  // 占住在途槽：让本次恢复只入队、不被立刻泵走（断言更直观）
  engine.inFlight = { kind: 'stream', seq: 999, text: 'busy', origin: 'stream' };
  const MAX = AsrEngine.BACKLOG_MAX;
  const total = MAX + 4;
  for (let i = 1; i <= total; i++) {
    engine.gaveUpFinalBySeq.add(i);
    engine.gaveUpTextBySeq.set(i, 'line ' + i);
  }

  engine.recoverGaveUp();

  assert.equal(engine.transQueue.filter((j) => j.kind === 'backlog').length, MAX,
    '一次最多补投 BACKLOG_MAX 条');
  assert.equal(engine.gaveUpFinalBySeq.has(1), false, '已补投的记号要删掉');
  assert.equal(engine.gaveUpFinalBySeq.size, total - MAX,
    '超额的那些必须**保留**记号（旧实现先 clear() → 这些句子永久丢失）');
  assert.equal(engine.gaveUpFinalBySeq.has(total), true, '未处理的（seq 最大）保留到下一轮');

  // 第二轮（容量腾出后）能把剩下的补完
  engine.inFlight = null;
  engine.transQueue.length = 0;
  engine.recoverGaveUp();
  assert.equal(engine.gaveUpFinalBySeq.size, 0, '第二轮把剩下的补完');
  assert.ok(engine.transQueue.some((j) => j.seq === total && j.kind === 'backlog'));
});

test('E7：关闭实时翻译时收掉看门狗与进行中的测试', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.transQueue.push({ kind: 'final', seq: 1, text: 'hello', at: Date.now() });
  engine.pumpTranslate();
  assert.ok(engine.translateWatchdog, '前提：在途任务已挂上 75s 看门狗');
  const seen = [];
  engine.translateTestResolver = (r) => seen.push(r);   // 模拟"测试翻译"进行中

  engine.setTranslationLive(false, 'auto', 'stream');

  assert.equal(engine.translateWatchdog, null, '看门狗必须收掉（否则 75s 后空转）');
  assert.equal(seen.length, 1, '进行中的测试必须被结算（面板不必等 70s 超时）');
  assert.equal(seen[0].ok, false);
});

test('E9：更新既有 backlog 的文本时重置重试次数', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.inFlight = { kind: 'stream', seq: 999, text: 'busy', origin: 'stream' };
  engine.transQueue.push({ kind: 'backlog', seq: 5, text: 'Old text', at: Date.now(), attempts: 7 });

  engine.translateBacklog(5, 'new text');

  const job = engine.transQueue.find((j) => j.seq === 5 && j.kind === 'backlog');
  assert.equal(job.text, 'New text', '文本要更新');
  assert.equal(job.attempts, undefined, '重试次数要重置（新文本 = 新的重试预算）');
  assert.equal(engine.transQueue.length, 1, '不能因此多出一条 backlog');
});

// ================= T2/T4/T8/T11：translate-api 逐行审查修复 =================
test('T2 extractTranslation：分段数组 content 也能取到译文', () => {
  assert.equal(extractTranslation({
    choices: [{ message: { content: [{ type: 'text', text: 'Hello' }, { type: 'text', text: ' world' }] } }],
  }), 'Hello world');
  assert.equal(extractTranslation({ choices: [{ message: { content: ['Hi', ' there'] } }] }), 'Hi there');
  assert.equal(extractTranslation({ choices: [{ message: { content: [{ type: 'image' }] } }] }), null,
    '数组里没有文本段时仍返回 null');
  assert.equal(extractTranslation({ choices: [{ message: { content: { a: 1 } } }] }), null,
    '其它非字符串形态仍返回 null');
});

test('T4 normalizeChatUrl：单斜杠 scheme 给明确错误，不破坏无 scheme 的既有默认协议', () => {
  assert.throws(() => normalizeChatUrl('http:/127.0.0.1:11434'), /地址格式不对/);
  assert.throws(() => normalizeChatUrl('https:/api.example.com/v1'), /地址格式不对/);
  // 既有语义不能被改坏：host:port / 单标签主机名 / 带协议的都照旧
  assert.equal(normalizeChatUrl('127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('ollama:11434'), 'http://ollama:11434/v1/chat/completions');
  assert.equal(normalizeChatUrl('http://127.0.0.1:11434'), 'http://127.0.0.1:11434/v1/chat/completions');
});

test('T8 buildApiRequest：max_tokens 对 Infinity/超大值夹取，不再序列化成 null', () => {
  const inf = buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en', Infinity).body.max_tokens;
  assert.ok(Number.isFinite(inf), `必须是有限值（实际 ${inf}）`);
  assert.ok(inf <= TRANSLATE_TOKENS_CAP * 8);
  assert.equal(buildApiRequest(baseCfg, 'hi', 'auto', 1e9).body.max_tokens, TRANSLATE_TOKENS_CAP * 8);
  // 非法值（0/负）仍回落到按输入长度算的预算
  assert.equal(buildApiRequest(baseCfg, '中'.repeat(120), 'zh-en', -5).body.max_tokens, 300);
});

test('T11 parseKeyValueLines：整行 URL 当坏行回报，而不是切成垃圾字段', () => {
  const bad = parseKeyValueLines('http://127.0.0.1:11434/v1\nx-debug: 1');
  assert.deepEqual(Object.keys(bad.values), ['x-debug']);
  assert.equal(bad.problems.length, 1, '纯 URL 行必须进 problems（回报"格式不对"）');
  assert.match(bad.problems[0], /^http:\/\//);
  // 合法字段名（含 - _ .）不受影响
  const ok = parseKeyValueLines('api-key: abc\nx.y_z: 1\nnum: 2');
  assert.deepEqual(Object.keys(ok.values).sort(), ['api-key', 'num', 'x.y_z']);
  assert.equal(ok.problems.length, 0);
});

// ================= T1/T3/T5/T6/T9/T10：worker 接线（源码级守卫） =================
// 为什么只能源码级：translation-worker.ts 顶部 import @huggingface/transformers 并执行
// `self.onmessage = …`，Node 里既没有 self 也无法构造 Worker；这些接线（epoch 校验、
// 定时器清理、per-task ignored、预算兜底）一旦被改回旧写法，纯函数测试全绿也发现不了。
test('T1/T3/T5/T6：worker 的 epoch 校验、竞速定时器清理、per-task ignored、预算兜底', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/translation-worker.ts', import.meta.url), 'utf8');

  // T1：加载的**失败**路径也要按 loadEpoch 作废（成功路径本来就有）
  const failLogAt = src.indexOf("console.log('[translation-worker] load-fail'");
  assert.ok(failLogAt >= 0, '必须能找到 load-fail 日志');
  assert.match(src.slice(failLogAt, failLogAt + 600), /epochAtStart !== loadEpoch/,
    'load 失败路径必须校验 loadEpoch（否则 RESET 后失败的旧加载会缓存旧错误）');

  // T3：竞速定时器要有句柄，并在 finally 里清掉
  assert.match(src, /let raceTimer: any = null;/, '竞速定时器必须存句柄');
  assert.match(src, /raceTimer = setTimeout\(/);
  assert.match(src, /clearTimeout\(raceTimer\)/, '竞速定时器必须在 finally 清除');

  // T5：不再有模块级 lastIgnored；ignored 按任务传递
  assert.doesNotMatch(src, /let lastIgnored/, '模块级 lastIgnored 必须删掉（会被放弃的任务污染下一条）');
  assert.match(src, /const hold: IgnoreSink = \{ ignored: \[\] \};/, '每条任务要有自己的 ignored 桶');
  assert.match(src, /ignored: hold\.ignored/);

  // T6：0/NaN 不能穿透成 max_new_tokens: 0
  assert.match(src, /Number\.isFinite\(requested\) && requested > 0/);
});

test('T9/T10：配置切换清掉陈旧诊断；globalThis.fetch 只包裹一次', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/translation-worker.ts', import.meta.url), 'utf8');
  assert.match(src, /lastNoModelDebug = null;/, 'TRANSLATION_CONFIG 分支要清掉陈旧诊断');
  assert.match(src, /let fetchWrapped = false;/, '需要 fetch 包裹守卫');
  assert.match(src, /if \(fetchWrapped\) \{ setupDone = true; return; \}/, 'setup 重试不能二次包裹 fetch');
});

test('P3-1：缺模型清队列前逐条记账，导入模型后能补回', (t) => {
  const { engine, sent } = makeEngine();
  t.after(() => stopEngine(engine));
  engine.translateWarned = true;            // 模拟"本场缺模型"（A23 的永久态）
  engine.sentenceSeq = 10;
  engine.transQueue.push({ kind: 'final', seq: 8, text: 'eight', at: Date.now() });
  engine.transQueue.push({ kind: 'backlog', seq: 9, text: 'nine', at: Date.now() });
  engine.streamSlot = { text: 'old stream', seq: 7 };   // 旧句的中间态（不是当前句）

  engine.pumpTranslate();                   // 缺模型分支：清空前应当逐条记账

  assert.equal(engine.transQueue.length, 0, '队列照旧清空（不再往 worker 空跑）');
  assert.equal(engine.streamSlot, null);
  assert.equal(engine.gaveUpFinalBySeq.has(8), true, 'final 必须记账（否则永久缺译文）');
  assert.equal(engine.gaveUpTextBySeq.get(8), 'eight');
  assert.equal(engine.gaveUpFinalBySeq.has(9), true, 'backlog 必须记账');
  assert.equal(engine.gaveUpFinalBySeq.has(7), true, '非当前句的流式中间态也要记账');
  assert.equal(sent.filter((m) => m.type === 'TRANSLATE').length, 0, '缺模型期间不提交');

  // 当前句的中间态不记（translateFinal 会给它记账）
  engine.streamSlot = { text: 'current stream', seq: 10 };
  engine.pumpTranslate();
  assert.equal(engine.gaveUpFinalBySeq.has(10), false, '当前句交给 translateFinal 记账，避免重复');

  // 导入模型 → 补投
  engine.notifyTranslationModelImported();
  assert.equal(engine.gaveUpFinalBySeq.size, 0, '恢复后放弃集合清空');
  assert.ok(sent.filter((m) => m.type === 'TRANSLATE').length >= 1, '应当开始补投');
});

// ================= P2-1 / P3-7：引擎侧两项 =================
test('P2-1：缺模型时全句定稿原文覆盖半截流式文本（补投不投前缀）', (t) => {
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));
  const seq = engine.sentenceSeq;
  // 句中：半截流式任务先跑，回包是 no-model（键表查询很快，几毫秒就回来）
  engine.streamSlot = { text: '半截', seq };
  engine.pumpTranslate();
  assert.equal(engine.inFlight?.kind, 'stream', '前提：在途的是一条流式任务');
  engine.handleWorkerMessage({
    type: 'TRANSLATION', seq, gen: engine.transGen, kind: 'stream',
    ok: false, reason: 'no-model', error: null, text: null,
  });
  assert.equal(engine.translateWarned, true);
  assert.equal(engine.gaveUpTextBySeq.get(seq), '半截', '前提：no-model 回包先用半截文本记了账');

  // 句子结束：定稿原文必须覆盖那半截（否则 recoverGaveUp 补投的是前缀，还按定稿交付）
  engine.translateFinal('全句');
  assert.equal(engine.gaveUpTextBySeq.get(seq), '全句',
    'gaveUpFinalBySeq 早退不能挡住缺模型时的记账（P2-1）');
  assert.equal(engine.transQueue.length, 0, '缺模型期间不往 worker 送');
});

test('P3-7：第二次测试先结算上一次，旧 120s 定时器不会误伤新测试', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { engine } = makeEngine();
  t.after(() => stopEngine(engine));

  const p1 = engine.testTranslate('one', 'auto');
  const p2 = engine.testTranslate('two', 'auto');   // 重入：应先把 p1 结算成 superseded

  const r1 = await Promise.race([p1, Promise.resolve('PENDING')]);
  assert.notEqual(r1, 'PENDING', '第一次测试必须被结算（否则它的 Promise 永远悬着）');
  assert.equal(r1.ok, false);
  assert.equal(r1.error, 'superseded');

  // 新测试的定时器仍然有效：推进 120s 只结算**一次**（第二次测试）
  t.mock.timers.tick(120000);
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.error, 'timeout');
  assert.equal(engine.translateTestResolver, null, '结算后 resolver 清空');
  assert.equal(engine.translateTestTimer, null, '结算后定时器清空');
});
