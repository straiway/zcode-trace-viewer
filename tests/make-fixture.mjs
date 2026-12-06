// 生成一份覆盖全部落盘形态的合成轨迹，供界面测试用。
//
//   node tests/make-fixture.mjs            写到 tests/fixtures/synthetic/
//   node tests/ui-smoke.mjs --fixture      用它跑界面冒烟（数据与真实的 ~/.zcode/cli 隔离）
//
// 为什么需要它：真实轨迹里出错、文件重置、接不上的增量、坏行、写了一半的行这些情况未必存在
// （本机当前这几份文件就没有一条出错记录），但这些状态界面上都有专门的呈现，必须能稳定测到。
// 内容是编的，但字段形状照 ZCode 的写入侧来；里面埋了 XSS 诱饵，用来验证内容只按纯文本渲染。
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'fixtures', 'synthetic');
const SESSION_ID = 'sess_fixture0000-0000-0000-000000000000';

// 系统提示词和用户消息都是编的（形态照真实会话），不要放任何真实会话的内容
const SYSTEM = [
  'You are Sample Agent, a demo coding assistant that works toward the goals the user describes, deciding for yourself how to proceed.',
  '',
  '# Runtime',
  '- 文本输出在终端里按 GitHub 风格的 Markdown 渲染。',
  '- 工具运行在用户选择的权限模式之后；被拒绝的调用意味着用户不同意。',
  '- 每次调用模型的完整请求与响应都写在轨迹文件里，一行一条记录。',
  '',
  'IMPORTANT: Stay within the scope the user asked for, and ask before doing anything destructive.',
].join('\n');

const USER = [
  '<context-note>',
  'Project instructions are provided below. Follow them where they apply.',
  '</context-note>',
  '',
  '请把这个演示项目的模型调用记录整理成一份报告：每次调用的输入输出都要列出来，出错和被中断的也要标明。',
  '要求：显示所有信息；消息类型可过滤；处处可折叠；交互友好，界面美观。相关文档见 https://docs.example.com/very/long/path/that/does/not/break/naturally/index.html?a=1&b=2&c=3 。',
].join('\n');

const XSS_BAIT = '<img src=x onerror="window.__pwned = true"><script>window.__pwned = true</script>';
const UNBROKEN = 'Zm9vYmFy'.repeat(420) + 'https://example.invalid/' + 'q'.repeat(360);
const CJK = '这是一段中文：标点符号、全角逗号，句号。括号（比如这样）和「引号」都不该出现在行首——'.repeat(6);

/** 一条规范消息 */
const text = (role, body, extra = {}) => ({ role, content: body, ...extra });
const assistant = (body, calls = [], extra = {}) => ({ role: 'assistant', modelId: 'GLM-5.4', providerId: 'zai-api', content: body, toolCalls: calls, ...extra });

/** n 条互不相同的对话，前缀固定，后面循环 */
function conversation(n) {
  const out = [
    text('system', SYSTEM, { cacheControl: { type: 'ephemeral' } }),
    text('user', USER),
  ];
  for (let i = 0; out.length < n; i += 1) {
    const call = { id: 'call_' + i, name: i % 2 ? 'Bash' : 'Read', input: i % 2 ? { command: 'ls -la ~/.zcode/cli/rollout', description: '看看' } : { file_path: '/Users/demo/project/src/' + i + '.ts' }, blockIndex: 0 };
    out.push(assistant([{ type: 'reasoning', text: '想一想第 ' + i + ' 步。' }, { type: 'text', text: '第 ' + i + ' 步：先读文件。' }], [call]));
    if (out.length < n) out.push(text('tool', i % 7 === 3 ? 'Error: ENOENT: no such file or directory' : JSON.stringify({ ok: true, i }), { toolCallId: 'call_' + i, toolName: call.name, isError: i % 7 === 3 }));
  }
  return out.slice(0, n);
}

/** 规范消息 → SDK 消息（Vercel AI SDK 的提示词条目形状） */
function toSdk(messages) {
  return messages.map((message) => {
    if (typeof message.content === 'string') {
      return message.role === 'tool'
        ? { role: 'tool', content: [{ type: 'tool-result', toolCallId: message.toolCallId, toolName: message.toolName, output: { type: 'json', value: { raw: message.content } }, isError: !!message.isError }] }
        : { role: message.role, content: message.role === 'system' ? message.content : [{ type: 'text', text: message.content }] };
    }
    const content = (message.content || []).map((part) => part.type === 'reasoning' ? { type: 'reasoning', text: part.text } : { type: 'text', text: part.text });
    for (const call of message.toolCalls || []) content.push({ type: 'tool-call', toolCallId: call.id, toolName: call.name, input: call.input });
    return { role: message.role, content };
  });
}

/** 规范消息 → 线路消息（请求体 body.messages 的形状） */
function toWire(messages) {
  const out = [];
  for (const message of messages) {
    if (message.role === 'system') { out.push({ role: 'system', content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] }); continue; }
    if (message.role === 'tool') {
      out.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: message.toolCallId, content: message.content, is_error: !!message.isError }] });
      continue;
    }
    if (typeof message.content === 'string') { out.push({ role: message.role, content: [{ type: 'text', text: message.content }] }); continue; }
    const content = (message.content || []).filter((part) => part.type !== 'reasoning').map((part) => ({ type: 'text', text: part.text }));
    for (const call of message.toolCalls || []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
    out.push({ role: message.role, content });
  }
  return out;
}

const TOOLS = [
  { name: 'Read', description: 'Reads a file from the local filesystem.', input_schema: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
  { name: 'Bash', description: 'Executes a bash command and returns its output.', input_schema: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command'] } },
  { name: 'mcp__demo-server__a-very-long-tool-name-that-will-be-truncated', description: 'A tool whose name and description are both long enough to be cut off by an ellipsis in the interface, so the truncation behaviour can be checked. '.repeat(3).trim(), input_schema: { type: 'object', properties: {} } },
];

let seq = 0;
const base = Date.UTC(2026, 11, 4, 1, 0, 0);
function envelope(messages, { kind = {}, response, error, reset, ...rest } = {}) {
  seq += 1;
  const startedAt = new Date(base + seq * 1000).toISOString();
  const sdk = toSdk(messages);
  const wire = toWire(messages);
  return {
    type: 'model_io',
    requestId: 'req_' + String(seq).padStart(4, '0') + '_00000000-1111-2222-3333-444444444444',
    traceId: 'trace_' + String(seq).padStart(4, '0'),
    turnId: 'turn_' + String(Math.floor(seq / 3)).padStart(4, '0'),
    sessionId: SESSION_ID,
    attempt: 1,
    startedAt,
    completedAt: new Date(base + seq * 1000 + 1234).toISOString(),
    durationMs: 1234,
    model: { modelId: 'GLM-5.4', providerId: 'zai-api' },
    querySource: 'main_turn',
    ...rest,
    request: {
      body: {
        system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
        messages: kind.bodyMessages ? kind.bodyMessages.stored : wire.slice(1),
        tools: TOOLS,
        max_tokens: 32000,
        thinking: { type: 'enabled', budget_tokens: 8192 },
        output_config: { effort: 'high' },
      },
      headers: { 'content-type': 'application/json', authorization: '<redacted>', 'x-api-key': '<redacted>', 'accept-encoding': 'gzip, deflate' },
      messages: kind.messages ? kind.messages.stored : messages,
      toolNames: TOOLS.map((tool) => tool.name),
      sdkMessages: kind.sdkMessages ? kind.sdkMessages.stored : sdk,
      ...(kind.messages ? { messagesKind: kind.messages.kind, messageOffset: kind.messages.offset, messageCount: kind.messages.count } : {}),
      ...(kind.sdkMessages ? { sdkMessagesKind: kind.sdkMessages.kind, sdkMessageOffset: kind.sdkMessages.offset, sdkMessageCount: kind.sdkMessages.count } : {}),
      // 三个数组的 kind / offset / count 都记在 request 顶层，数组各自放在自己的位置（线路消息在 body.messages）
      ...(kind.bodyMessages ? { bodyMessagesKind: kind.bodyMessages.kind, bodyMessageOffset: kind.bodyMessages.offset, bodyMessageCount: kind.bodyMessages.count } : {}),
      ...rest.request,
    },
    response,
    error,
    ...(reset ? { modelIOReset: reset } : {}),
  };
}

const ok = (output, extra = {}) => ({
  finishReason: 'tool-calls',
  text: '',
  toolCalls: output,
  usage: { inputTokens: 1200 + seq * 300, outputTokens: 40, totalTokens: 1240 + seq * 300, cacheReadTokens: 1024, cacheWriteTokens: 176 },
  providerMetadata: { zai: { requestId: 'provider-req-' + seq } },
  headers: { 'request-id': 'provider-req-' + seq },
  modelId: 'GLM-5.4',
  responseId: 'resp_' + seq,
  ...extra,
});

/** 三个数组用同样的落盘形态 */
function sameKind(kind, offset, count, full) {
  const stored = kind === 'full' ? full : full.slice(offset);
  // 线路消息里没有 system（它在 body.system），所以这一份的下标和总数都比规范消息少 1
  const wire = toWire(full).slice(1);
  const bodyOffset = kind === 'full' ? 0 : offset - 1;
  return {
    messages: { kind, offset, count, stored },
    sdkMessages: { kind, offset, count, stored: toSdk(stored) },
    bodyMessages: { kind, offset: bodyOffset, count: count - 1, stored: wire.slice(bodyOffset) },
  };
}

const rich = conversation(6);
// 往第 3 条助手消息里塞：图片片段（未知类型）、超长不换行串、XSS 诱饵
rich[3] = assistant([
  { type: 'reasoning', text: '需要先看图。' },
  { type: 'text', text: '收到，先读文件。' + XSS_BAIT + '\n\n' + CJK + '\n\n' + UNBROKEN },
  { type: 'image', image: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' },
], [{ id: 'call_x1', name: 'Read', input: { file_path: '/Users/demo/project/图标.png' }, blockIndex: 1 }]);
rich[4] = text('tool', '{"ok":true,"rows":[{"id":1,"name":"甲"},{"id":2,"name":"乙"}]}', { toolCallId: 'call_x1', toolName: 'Read', isError: false });
rich[5] = text('tool', 'Error: ENOENT: no such file or directory, open \'' + '/very/long/path/'.repeat(12) + '\'\n' + XSS_BAIT, { toolCallId: 'call_x0', toolName: 'Bash', isError: true });
// 6. 空输出的工具结果：正文什么都不该渲染（曾经会多出一行字面量 "null"）
rich.push(text('tool', '', { toolCallId: 'call_x2', toolName: 'Bash', isError: false }));

const lines = [];
const push = (record) => lines.push(JSON.stringify(record));

// 1. 完整保留（没有 kind 键，自包含）
push(envelope(rich, { response: ok([{ id: 'call_a', name: 'Read', input: { file_path: '/a' } }]) }));
// 2. 换了模型、带重试：时间线上出现模型徽标与「第 N 次尝试」
push(envelope(conversation(8), { model: { modelId: 'GLM-4.7-Air', providerId: 'bigmodel' }, attempt: 3, response: ok([], { finishReason: 'stop', text: '这是最终的回答，包含中文标点，以及一个很长的地址 ' + UNBROKEN.slice(0, 600), toolCalls: [] }) }));
// 3. 压缩基线（full，64 条）
push(envelope([], { kind: sameKind('full', 0, 64, conversation(64)), response: ok([{ id: 'call_b', name: 'Bash', input: { command: 'ls' } }]) }));
// 4. 压缩增量（delta，接得上）
push(envelope([], { kind: sameKind('delta', 64, 70, conversation(70)), response: ok([{ id: 'call_c', name: 'Read', input: { file_path: '/c' } }]) }));
// 5. 只留尾巴（tail，起点很深）：详情里要出「上下文不完整」横幅
push(envelope([], { kind: sameKind('tail', 403, 470, conversation(470)), response: ok([{ id: 'call_d', name: 'Read', input: { file_path: '/d' } }]) }));
// 6. 接不上的增量（偏移超过上一条的长度）：要标成断裂并进对账表
push(envelope([], { kind: sameKind('delta', 900, 905, conversation(905)), response: ok([{ id: 'call_e', name: 'Read', input: { file_path: '/e' } }]) }));
// 7. 出错的调用：没有响应，详情顶部出错误横幅
push(envelope(conversation(5), { response: undefined, error: { name: 'RateLimitError', message: '请求太频繁：429 Too Many Requests，请稍后重试。', stack: 'RateLimitError: 请求太频繁\n    at ModelRunner.execute (/opt/sample-agent/dist/model/runner.js:1:1)\n    at process.processTicksAndRejections' } }));
// 8. 文件超过大小上限被重写：这一条带 modelIOReset，时间线上出分隔行
push(envelope(conversation(4), { reset: { reason: 'maxBytes', limit: 68157440, previousBytes: 70123520, rewrittenAt: new Date(base + seq * 1000).toISOString() }, response: ok([{ id: 'call_f', name: 'Read', input: { file_path: '/f' } }]) }));
// 9. 没有 querySource 的旁路调用：按首条 system 前缀推断为标题生成
push(envelope([
  text('system', 'Generate a concise title for this coding session.'),
  text('user', '给这段对话起一个标题'),
], { querySource: undefined, response: ok([], { finishReason: 'stop', text: '实现调用轨迹查看器', toolCalls: [] }) }));
// 10. 上下文压缩调用
push(envelope(conversation(30), { querySource: 'compact', model: { modelId: 'GLM-4.7-Air', providerId: 'bigmodel' }, response: ok([], { finishReason: 'stop', text: '压缩后的摘要。', toolCalls: [] }) }));
// 11. 子代理调用
push(envelope(conversation(12), { querySource: 'subagent', response: ok([{ id: 'call_g', name: 'Bash', input: { command: 'echo hi' } }]) }));
// 12. 坏行：不是 JSON
lines.push('{"type":"model_io","request":{"messages":[ this is not json');
// 13. 坏行之后的一条正常记录：确认坏行不会把后面的内容带偏
push(envelope(conversation(9), { response: ok([{ id: 'call_h', name: 'Read', input: { file_path: '/h' } }]) }));
// 14. 写了一半的最后一行（没有换行符）：正在写入时应被当作未完成而不出调用
lines.push('{"type":"model_io","requestId":"req_partial","sessionId":"' + SESSION_ID + '","request":{"messages":[');

mkdirSync(OUT, { recursive: true });
const file = join(OUT, 'model-io-' + SESSION_ID + '.jsonl');
// 行与行之间用换行分隔、末尾不补：这样「写了一半的行」正好是最后一行且没有换行符
writeFileSync(file, lines.join('\n'));
console.log('已生成 ' + file);
console.log('  ' + lines.length + ' 行，' + (statSync(file).size / 1024).toFixed(1) + ' KB');
console.log('  自包含 9 条（含换模型/重试、未知片段、超长串、XSS 诱饵、出错、文件重置、标题生成、压缩调用、子代理）；压缩 full / delta / tail / 断裂各 1 条；坏行 1 条；写了一半的末行 1 条');
