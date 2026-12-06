// core 单测：从 index.html 提取 CORE 块，在 Node 里直接跑。
//   node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCore, officialExpand } from './helpers.mjs';

const core = loadCore();

const decoder = new TextDecoder();

// ────────────────────────── 测试辅助 ──────────────────────────

let requestSeq = 0;
function makeRecord(messages, overrides = {}) {
  requestSeq += 1;
  const startedAt = new Date(Date.UTC(2026, 11, 4, 2, 0, requestSeq)).toISOString();
  return {
    type: 'model_io',
    completedAt: startedAt,
    durationMs: 12,
    requestId: 'req-' + requestSeq,
    attempt: 1,
    model: { modelId: 'GLM-5.4', providerId: 'zai-api' },
    request: { headers: {}, messages, toolNames: ['Read', 'Bash'] },
    response: { finishReason: 'tool-calls', text: '', toolCalls: [{ id: 'call_1', name: 'Read', input: { file_path: '/x' } }], usage: { inputTokens: 100, outputTokens: 5 } },
    sessionId: 'sess_test',
    querySource: 'main_turn',
    startedAt,
    traceId: 'trace-1',
    turnId: 'turn-1',
    ...overrides,
    request: { headers: {}, messages, toolNames: ['Read', 'Bash'], ...overrides.request },
  };
}

function msg(role, content, extra = {}) {
  return { role, content, ...extra };
}

/** 生成 n 条互不相同的消息 */
function conversation(n) {
  const out = [msg('system', 'SYS'), msg('user', 'U0')];
  for (let i = 0; out.length < n; i += 1) {
    out.push(msg('assistant', '', { toolCalls: [{ id: 'call_' + i, name: 'Read', input: { i } }] }));
    if (out.length < n) out.push(msg('tool', 'result ' + i, { toolCallId: 'call_' + i, toolName: 'Read', isError: false }));
  }
  return out;
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 迷你写入器：按官方 compactMessageCollection 的判定产出 request 元数据。
 * 唯一简化：官方用 5 个采样点的指纹判断「是否纯前缀扩展」，这里用精确深比较（结论只会更严）。
 */
function createWriter({ maxBaselineMessages = 64, fullRetention = false } = {}) {
  let previous;
  return {
    write(messages, overrides = {}) {
      const request = { messages, ...overrides.request };
      if (!fullRetention) {
        const prefixOk = previous && previous.count > 0 && messages.length >= previous.count &&
          previous.messages.every((item, index) => deepEqual(item, messages[index]));
        if (prefixOk) {
          request.messages = messages.slice(previous.count);
          request.messageCount = messages.length;
          request.messagesKind = 'delta';
          request.messageOffset = previous.count;
        } else if (messages.length > maxBaselineMessages) {
          const offset = messages.length - maxBaselineMessages;
          request.messages = messages.slice(offset);
          request.messageCount = messages.length;
          request.messagesKind = 'tail';
          request.messageOffset = offset;
        } else {
          request.messageCount = messages.length;
          request.messagesKind = 'full';
          request.messageOffset = 0;
        }
      }
      previous = { count: messages.length, messages };
      return makeRecord([], { ...overrides, request });
    },
  };
}

/** 把记录序列喂给 SessionIndex，模拟 worker：遇到惰性前序帧就先物化 */
function indexRecords(records, { materialize = true } = {}) {
  const index = new core.SessionIndex();
  records.forEach((record, i) => {
    if (materialize && core.hasCompactionMetadata(record) && index.needsMaterialize()) {
      index.materialize(i - 1, records[i - 1]);
    }
    index.add(record, { lineNo: i + 1, start: 0, end: 0, bytes: 0 });
  });
  return index;
}

function indexRecordsKept(records, options) {
  return indexRecords(records, options);
}

// ────────────────────────── 文件名与来源 ──────────────────────────

test('sanitizeSessionSegment：会话段清洗与官方面板一致', () => {
  assert.equal(core.sanitizeSessionSegment('sess_00000000-0000-4000-8000-000000000000'), 'sess_00000000-0000-4000-8000-000000000000');
  assert.equal(core.sanitizeSessionSegment('a b/c'), 'a-b-c');
  assert.equal(core.sanitizeSessionSegment('中文'), '');
  assert.equal(core.sanitizeSessionSegment('---abc---'), 'abc');
  assert.equal(core.sanitizeSessionSegment('x'.repeat(100)), 'x'.repeat(80));
  assert.equal(core.sanitizeSessionSegment(''), '');
  assert.equal(core.sanitizeSessionSegment(undefined), '');
  assert.equal(core.sanitizeSessionSegment('sess_subagent_agent_00000000-0000-4000-8000-000000000000'), 'sess_subagent_agent_00000000-0000-4000-8000-000000000000');
});

test('sessionSegmentFromFileName 只认 model-io-*.jsonl', () => {
  assert.equal(core.sessionSegmentFromFileName('model-io-sess_abc.jsonl'), 'sess_abc');
  assert.equal(core.sessionSegmentFromFileName('model-io-no-session.jsonl'), 'no-session');
  assert.equal(core.sessionSegmentFromFileName('model-io-.jsonl'), '');
  assert.equal(core.sessionSegmentFromFileName('other-sess_abc.jsonl'), null);
  assert.equal(core.sessionSegmentFromFileName('model-io-sess_abc.jsonl.bak'), null);
  assert.equal(core.sessionSegmentFromFileName('../../etc/passwd'), null);
  // 任何 sessionId 清洗后都能被文件名正则接住（与 serve.py 的白名单一致）
  for (const id of ['sess_x', 'a b', '中文', 'x'.repeat(200), '-_', '/../..']) {
    assert.match('model-io-' + core.sanitizeSessionSegment(id) + '.jsonl', /^model-io-[A-Za-z0-9_-]{0,80}\.jsonl$/);
  }
});

test('classifyCallSource 覆盖官方 6 条规则', () => {
  assert.deepEqual(core.classifyCallSource('main_turn', undefined), { kind: 'main', querySource: 'main_turn' });
  assert.deepEqual(core.classifyCallSource('subagent', undefined), { kind: 'subagent', querySource: 'subagent' });
  assert.deepEqual(core.classifyCallSource('compact', undefined), { kind: 'compact', querySource: 'compact' });
  assert.deepEqual(core.classifyCallSource(undefined, 'compact'), { kind: 'compact', querySource: undefined });
  assert.deepEqual(core.classifyCallSource('session_title', undefined), { kind: 'sidecar', querySource: 'session_title' });
  assert.deepEqual(core.classifyCallSource('web_fetch_processing', undefined), { kind: 'sidecar', querySource: 'web_fetch_processing' });
  assert.deepEqual(core.classifyCallSource(undefined, 'subagent'), { kind: 'subagent' });
  assert.deepEqual(core.classifyCallSource(undefined, undefined), { kind: 'main' });
});

test('缺 querySource 时按 system 前缀推断 session_title', () => {
  const prefix = 'Generate a concise title for this coding session.';
  const inferred = core.resolveCallSource(makeRecord([msg('system', prefix + ' Hello')], { querySource: undefined }));
  assert.equal(inferred.kind, 'sidecar');
  assert.equal(inferred.querySource, 'session_title');
  assert.equal(inferred.inferred, true);

  const notTitle = core.resolveCallSource(makeRecord([msg('system', 'You are a coding assistant')], { querySource: undefined }));
  assert.deepEqual([notTitle.kind, notTitle.querySource, notTitle.inferred], ['main', undefined, false]);

  // 首条不是 system、或 content 不是字符串（数组块）时不推断
  assert.equal(core.inferQuerySourceFromRequest({ messages: [msg('user', prefix)] }), undefined);
  assert.equal(core.inferQuerySourceFromRequest({ messages: [{ role: 'system', content: [{ type: 'text', text: prefix }] }] }), undefined);
  assert.equal(core.inferQuerySourceFromRequest(undefined), undefined);
});

// ────────────────────────── delta 还原 ──────────────────────────

test('生产压缩序列：tail → delta → tail → full，还原长度与缺口都正确', () => {
  const writer = createWriter();
  const history1 = conversation(70);
  const r1 = writer.write(history1);                 // 首条无缓存：tail，offset 6，存 64
  const history2 = [...history1, msg('user', 'new1'), msg('user', 'new2')];
  const r2 = writer.write(history2);                 // 前缀扩展：delta，offset 70，存 2
  const history3 = [...history2.slice(0, 3), msg('tool', 'changed', { toolCallId: 'x' }), ...history2.slice(4), msg('user', 'new3')];
  const r3 = writer.write(history3);                 // 历史漂移：tail，offset 9
  const r4 = writer.write(conversation(10));         // 压缩后历史变短：full

  // 写入器自身的落盘形态：首条 tail，前缀扩展 delta
  assert.deepEqual([r1.request.messagesKind, r1.request.messageOffset, r1.request.messages.length, r1.request.messageCount], ['tail', 6, 64, 70]);
  assert.deepEqual([r2.request.messagesKind, r2.request.messageOffset, r2.request.messages.length, r2.request.messageCount], ['delta', 70, 2, 72]);

  const index = indexRecordsKept([r1, r2, r3, r4]);
  assert.deepEqual(index.calls.map((call) => call.messagesTotal), [70, 72, 73, 10]);
  assert.deepEqual(index.calls.map((call) => call.messagesAvailable), [64, 66, 64, 10]);
  assert.deepEqual(index.calls.map((call) => call.missingBefore), [6, 6, 9, 0]);
  assert.deepEqual(index.calls.map((call) => call.notes.find((note) => note.collection === 'messages').status), ['window', 'ok', 'window', 'full']);

  const expanded2 = index.expandRecord(1, r2).record.request.messages;
  assert.equal(expanded2.length, 66);
  assert.deepEqual(expanded2, history2.slice(6));    // 缺最早的 6 条，其余逐条一致

  // 「新增」标记：r2 的窗口滑动了 2 条 → 2 条新增；r3 条数仍比上一条多 → 只有最后 1 条算新增；
  // r4 上下文变短 → 视为历史被改写，全部算新增
  assert.deepEqual(index.calls.map((call) => call.newStart), [0, 64, 63, 0]);
  assert.deepEqual(index.calls.map((call) => call.contextRewritten), [false, false, false, true]);
});

test('完整序列（都 ≤ 64 条）：full → delta 链，还原结果与原始历史逐条相等', () => {
  const writer = createWriter();
  const base = conversation(6);
  const r1 = writer.write(base);
  let history = base;
  const records = [r1];
  for (let i = 0; i < 5; i += 1) {
    history = [...history, msg('assistant', 'a' + i), msg('tool', 't' + i, { toolCallId: 'c' + i })];
    records.push(writer.write(history));
  }
  const index = indexRecordsKept(records);
  assert.equal(index.calls[0].notes.find((n) => n.collection === 'messages').status, 'full');
  records.forEach((record, i) => {
    const got = index.expandRecord(i, record).record.request.messages;
    assert.deepEqual(got, i === 0 ? base : history.slice(0, base.length + i * 2), '第 ' + i + ' 条');
    assert.equal(index.calls[i].missingBefore, 0);
  });
  assert.deepEqual(index.calls.map((call) => call.newStart), [0, 6, 8, 10, 12, 14]);
});

test('数组结果与官方读取算法逐条一致（含孤儿 delta、offset 越界、tail、完整保留）', () => {
  const a = conversation(4);
  const records = [
    makeRecord(a, { request: { messagesKind: 'full', messageOffset: 0, messageCount: 4 } }),
    // 孤儿：前一条的 request 不是对象（startedAt 稍后取前后两条的中点，保证官方排序后仍是文件顺序）
    { type: 'model_io', requestId: 'r-x', response: {} },
    makeRecord(a.slice(4), { request: { messagesKind: 'delta', messageOffset: 4, messageCount: 5, messages: [msg('user', 'orphan')] } }),
    makeRecord([], { request: { messagesKind: 'full', messageOffset: 0, messageCount: 3, messages: a.slice(0, 3) } }),
    // offset 超过前序长度：官方取整个前序再拼接，不报错；这里多标一个 broken
    makeRecord([], { request: { messagesKind: 'delta', messageOffset: 9, messageCount: 10, messages: [msg('user', 'far')] } }),
    makeRecord([], { request: { messagesKind: 'tail', messageOffset: 40, messageCount: 41, messages: [msg('user', 'tail')] } }),
    // 完整保留：没有 kind 键
    makeRecord([msg('user', 'self')]),
  ];
  records[1].startedAt = new Date((Date.parse(records[0].startedAt) + Date.parse(records[2].startedAt)) / 2).toISOString();
  const official = officialExpand(records);
  const index = indexRecords(records);
  records.forEach((record, i) => {
    const mine = index.expandRecord(i, record).record.request;
    const theirs = official[i].request;
    if (i === 1) {
      assert.equal(mine, undefined, '没有 request 的记录原样返回');
      assert.equal(theirs, undefined);
      return;
    }
    assert.deepEqual(mine.messages, theirs.messages, '第 ' + i + ' 条 messages');
  });
  const statuses = index.calls.map((call) => call.notes.find((n) => n.collection === 'messages').status);
  assert.deepEqual(statuses, ['full', 'absent', 'orphan', 'full', 'broken', 'window', 'self']);
  assert.deepEqual(index.calls.map((call) => call.missingBefore), [0, 0, 4, 0, 6, 40, 0]);
});

test('文件追加顺序展开：startedAt 乱序时不会像官方那样错配', () => {
  const a = conversation(4);
  const r1 = makeRecord(a, { startedAt: '2026-12-04T02:00:02.000Z', request: { messagesKind: 'full', messageOffset: 0, messageCount: 4 } });
  const r2 = makeRecord([], { startedAt: '2026-12-04T02:00:01.000Z', request: { messagesKind: 'delta', messageOffset: 4, messageCount: 5, messages: [msg('user', 'later-completed-first-started')] } });
  const official = officialExpand([r1, r2]);
  assert.equal(official[0].request.messages.length, 1, '官方先按 startedAt 排序，delta 配不到基线');
  const index = indexRecordsKept([r1, r2]);
  assert.deepEqual(index.expandRecord(1, r2).record.request.messages, [...a, msg('user', 'later-completed-first-started')]);
});

test('tail 之后接 delta（窗口滑动）：与官方结果一致，缺口按 messageCount 对账', () => {
  const history = conversation(130);
  const writer = createWriter();
  const r1 = writer.write(history);                                   // tail 66 / 64
  const r2 = writer.write([...history, msg('user', 'x'), msg('user', 'y')]); // delta offset 130
  assert.deepEqual([r1.request.messagesKind, r1.request.messageOffset], ['tail', 66]);
  assert.deepEqual([r2.request.messagesKind, r2.request.messageOffset, r2.request.messages.length], ['delta', 130, 2]);
  const index = indexRecordsKept([r1, r2]);
  const expected = [...history.slice(66), msg('user', 'x'), msg('user', 'y')];
  assert.deepEqual(index.expandRecord(1, r2).record.request.messages, expected);
  assert.deepEqual(index.calls.map((call) => call.missingBefore), [66, 66]);
  assert.deepEqual(index.calls.map((call) => call.messagesTotal), [130, 132]);
  assert.deepEqual(index.calls.map((call) => call.newStart), [0, 64]);
});

test('混合形态：完整保留记录之后再开压缩，delta 引用它时需要先物化', () => {
  const history = conversation(7);
  const r1 = createWriter().write(history.slice(0, 5));               // 压缩 full
  const r2 = createWriter({ fullRetention: true }).write(history);    // 完整保留：无 kind 键
  const full = [...history, msg('user', 'after')];                            // 8 条
  const r3 = {
    ...makeRecord([]),
    request: { messages: full.slice(7), messagesKind: 'delta', messageOffset: 7, messageCount: full.length },
  };

  const ok = indexRecordsKept([r1, r2, r3]);
  assert.deepEqual(ok.expandRecord(2, r3).record.request.messages, full);
  assert.equal(ok.calls[2].notes.find((n) => n.collection === 'messages').status, 'ok');
  assert.equal(ok.calls[2].messagesTotal, 8);

  // 调用方漏了物化：不崩，明确标成孤儿并给出缺口，而不是悄悄拼错
  const lazy = indexRecords([r1, r2, r3], { materialize: false });
  assert.equal(lazy.calls[2].notes.find((n) => n.collection === 'messages').status, 'orphan');
  assert.equal(lazy.calls[2].missingBefore, 7);
  assert.equal(lazy.calls[2].messagesAvailable, 1);
  assert.deepEqual(lazy.expandRecord(2, r3).record.request.messages, full.slice(7));
});

test('sdkMessages 与 body.messages 各自独立展开，元数据键挂在 request 上', () => {
  const r1 = makeRecord([msg('user', 'a')], { request: { sdkMessages: [{ role: 'user', content: 'a' }], sdkMessagesKind: 'full', sdkMessageOffset: 0, sdkMessageCount: 1 } });
  const r2 = makeRecord([msg('user', 'ab')], { request: { sdkMessages: [{ role: 'user', content: 'b' }], sdkMessagesKind: 'delta', sdkMessageOffset: 1, sdkMessageCount: 2 } });
  const index = indexRecordsKept([r1, r2]);
  const expanded = index.expandRecord(1, r2).record.request;
  assert.deepEqual(expanded.sdkMessages, [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }]);
  assert.deepEqual(index.calls[1].notes.find((n) => n.collection === 'sdkMessages').status, 'ok');
});

test('失败记录强制保留完整 body.messages（preserveFullBodyMessages）', () => {
  const record = makeRecord([msg('user', 'q')], {
    error: { name: 'TerminalStreamChunkError', message: 'Provider rate limited the model request.', stack: 'at x' },
    response: undefined,
    request: { body: { model: 'GLM-5.4', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }] }, bodyMessagesKind: 'full', bodyMessageOffset: 0, bodyMessageCount: 1 },
  });
  const index = indexRecordsKept([record]);
  const call = index.calls[0];
  assert.equal(call.hasError, true);
  assert.equal(call.errorMessage, 'Provider rate limited the model request.');
  assert.equal(call.hasResponse, false);
  assert.equal(call.notes.find((n) => n.collection === 'bodyMessages').status, 'full');
  assert.equal(call.notes.find((n) => n.collection === 'sdkMessages').status, 'absent');
  assert.deepEqual(index.expandRecord(0, record).record.request.body.messages, record.request.body.messages);
});

test('modelIOReset 被带进摘要', () => {
  const reset = { maxFileBytes: 67108864, previousFileBytes: 67494335, reason: 'session_file_size_limit' };
  const record = makeRecord([msg('user', 'a')], { modelIOReset: reset, request: { messagesKind: 'tail', messageOffset: 256, messageCount: 257 } });
  const index = indexRecordsKept([record]);
  assert.deepEqual(index.calls[0].reset, reset);
});

test('辅助调用不参与「新增」计数；重试（上下文相同）没有新增', () => {
  const history = conversation(6);
  const main1 = makeRecord(history);
  const title = makeRecord([msg('system', 'Generate a concise title'), msg('user', 't')], { querySource: 'session_title' });
  const main2 = makeRecord([...history, msg('user', 'next')]);
  const retry = makeRecord([...history, msg('user', 'next')], { attempt: 2 });
  const index = indexRecordsKept([main1, title, main2, retry]);
  assert.deepEqual(index.calls.map((call) => call.sourceKind), ['main', 'sidecar', 'main', 'main']);
  assert.deepEqual(index.calls.map((call) => call.newStart), [0, 0, 6, 7]);
  assert.deepEqual(index.calls.map((call) => call.newApplicable), [true, false, true, true]);
});

test('expandModelIORecord：request 不是对象时原样返回且切断 delta 链', () => {
  const broken = { type: 'model_io', response: {} };
  const result = core.expandModelIORecord(broken, { request: { messages: [msg('user', 'a')] }, missing: { messages: 0 } });
  assert.equal(result.record, broken);
  assert.equal(result.frame.request, undefined);
  const next = core.expandModelIORecord(makeRecord([], { request: { messagesKind: 'delta', messageOffset: 1, messageCount: 2, messages: [msg('user', 'b')] } }), result.frame);
  assert.deepEqual(next.record.request.messages, [msg('user', 'b')]);
  assert.equal(next.notes.find((n) => n.collection === 'messages').status, 'orphan');
});

// ────────────────────────── 行索引与解析 ──────────────────────────

function feed(text, chunkSize) {
  const bytes = new TextEncoder().encode(text);
  const indexer = new core.LineIndexer();
  const lines = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    lines.push(...indexer.push(bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)), offset, offset + chunkSize >= bytes.length));
  }
  if (bytes.length === 0) lines.push(...indexer.push(new Uint8Array(0), 0, true));
  return { lines, indexer };
}

test('LineIndexer：任意分块边界下切出的行与字节区间都一致', () => {
  const text = '{"a":1}\n\n{"b":"中文 😀 \\n \\"q\\""}\n[1,2]\n{"last":true}';
  // 期望值不依赖被测代码：按字符切行，再用 UTF-8 字节长度累加出区间
  const encoder = new TextEncoder();
  const expected = [];
  let cursor = 0;
  text.split('\n').forEach((piece) => {
    const length = encoder.encode(piece).length;
    if (length > 0) expected.push({ start: cursor, end: cursor + length, text: piece });
    cursor += length + 1;
  });
  assert.equal(expected.length, 4);
  assert.equal(expected[1].text, '{"b":"中文 😀 \\n \\"q\\""}');
  const total = encoder.encode(text).length;
  for (let chunkSize = 1; chunkSize <= total; chunkSize += 1) {
    const { lines } = feed(text, chunkSize);
    assert.equal(lines.length, 4, 'chunkSize=' + chunkSize);
    lines.forEach((line, i) => {
      assert.equal(decoder.decode(line.bytes), expected[i].text, 'chunkSize=' + chunkSize + ' line ' + i);
      assert.equal(line.start, expected[i].start, 'chunkSize=' + chunkSize + ' line ' + i);
      assert.equal(line.end, expected[i].end, 'chunkSize=' + chunkSize + ' line ' + i);
      assert.equal(line.lineNo, i + 1);
    });
    assert.equal(lines[3].unterminated, true);
  }
});

test('LineIndexer：跟随模式下残行留在 carry，等下一块拼回；consumed 只计完整行', () => {
  const bytes = new TextEncoder().encode('{"a":1}\n{"long":2}\n');
  const indexer = new core.LineIndexer();
  const first = indexer.push(bytes.subarray(0, 8), 0, false);      // 连同换行符一起给
  assert.equal(first.length, 1);
  assert.equal(decoder.decode(first[0].bytes), '{"a":1}');
  assert.equal(indexer.consumed, 8);
  assert.equal(indexer.carry, null);
  const second = indexer.push(bytes.subarray(8, 15), 8, false);    // 只到 '{"long"'
  assert.equal(second.length, 0);
  assert.equal(decoder.decode(indexer.carry), '{"long"');
  assert.equal(indexer.consumed, 8);
  const third = indexer.push(bytes.subarray(15), 15, false);       // 补上 ':2}\n'
  assert.equal(third.length, 1);
  assert.equal(decoder.decode(third[0].bytes), '{"long":2}');
  assert.equal(third[0].start, 8);
  assert.equal(third[0].end, 18);
  assert.equal(indexer.consumed, 19);
  assert.equal(indexer.carry, null);
});

test('parseLine：合法记录、坏行、蓝盾密文、非对象分别给出原因', () => {
  const encode = (text) => new TextEncoder().encode(text);
  assert.equal(core.parseLine(encode('{"type":"model_io","request":{}}'), decoder).record.type, 'model_io');
  assert.equal(core.parseLine(encode('  \n{"a":1} '), decoder).record.a, 1);
  assert.equal(core.parseLine(encode(''), decoder).warning.reason, 'blank');
  assert.equal(core.parseLine(encode('{"broken":'), decoder).warning.reason, 'invalid');
  assert.equal(core.parseLine(encode('null'), decoder).warning.reason, 'notObject');
  assert.equal(core.parseLine(encode('[1,2]'), decoder).warning.reason, 'notObject');
  assert.equal(core.parseLine(encode('42'), decoder).warning.reason, 'notObject');
  const cipher = core.parseLine(new Uint8Array([0x8a, 0x7d, 0x1c, 0x00, 0x01]), decoder);
  assert.equal(cipher.warning.reason, 'cipher');
  assert.match(core.LINE_WARN_REASONS.cipher, /蓝盾/);
  assert.equal(core.startsWithCipherHead(encode('{"a"')), false);
});

// ────────────────────────── 消息归一化 ──────────────────────────

test('normalizeMessage：各角色的字符串与块数组内容', () => {
  const system = core.normalizeMessage(msg('system', 'You are a coding assistant', { cacheControl: { type: 'ephemeral' } }), 0);
  assert.equal(system.role, 'system');
  assert.equal(system.contentKind, 'string');
  assert.deepEqual(system.parts, [{ type: 'text', text: 'You are a coding assistant' }]);
  assert.deepEqual(system.cacheControl, { type: 'ephemeral' });

  const tool = core.normalizeMessage(msg('tool', '{"type":"text","value":"file body"}', { toolCallId: 'call_9', toolName: 'Read', isError: false }), 1);
  assert.equal(tool.parts[0].type, 'tool-result');
  assert.equal(tool.parts[0].toolCallId, 'call_9');
  assert.equal(tool.parts[0].toolName, 'Read');
  assert.equal(tool.parts[0].output.mode, 'text');
  assert.equal(tool.parts[0].output.text, 'file body');

  const failed = core.normalizeMessage(msg('tool', 'Command failed with exit 1', { toolCallId: 'c', toolName: 'Bash', isError: true }), 2);
  assert.equal(failed.parts[0].output.mode, 'error');
  assert.equal(failed.parts[0].output.isError, true);

  const assistant = core.normalizeMessage(msg('assistant', [{ type: 'reasoning', text: 'think' }, { type: 'text', text: 'hi' }], {
    toolCalls: [{ id: 'call_1', name: 'Bash', input: { command: 'ls' }, blockIndex: 2 }],
    modelId: 'GLM-5.4',
    providerId: 'zai-api',
  }), 3);
  assert.equal(assistant.contentKind, 'parts');
  assert.deepEqual(assistant.parts.map((part) => part.type), ['reasoning', 'text']);
  assert.deepEqual(assistant.toolCalls, [{ id: 'call_1', name: 'Bash', input: { command: 'ls' }, providerExecuted: false, blockIndex: 2, raw: { id: 'call_1', name: 'Bash', input: { command: 'ls' }, blockIndex: 2 } }]);
  assert.equal(assistant.modelId, 'GLM-5.4');

  const unknown = core.normalizeMessage(msg('user', [{ type: 'future_part', x: 1 }, 'plain', null]), 4);
  assert.deepEqual(unknown.parts.map((part) => part.type), ['future_part', 'unknown', 'unknown']);
  assert.equal(unknown.parts[0].raw.x, 1);

  const empty = core.normalizeMessage({ role: 'assistant', content: '' }, 5);
  assert.deepEqual(empty.parts, []);
  const odd = core.normalizeMessage(null, 6);
  assert.equal(odd.role, 'unknown');
  assert.equal(core.normalizeMessage({ role: 'x' }).role, 'x');
  assert.equal(core.normalizeMessage({ role: 'tool', is_error: true, tool_use_id: 'u', name: 'T', content: 'e' }).isError, true);
  assert.equal(core.normalizeMessage({ role: 'tool', is_error: true, tool_use_id: 'u', name: 'T', content: 'e' }).toolCallId, 'u');
});

test('parseToolOutput：纯文本、JSON、AI SDK 包装、content 字段、错误', () => {
  assert.equal(core.parseToolOutput(undefined, false).mode, 'empty');
  assert.equal(core.parseToolOutput('hello', false).mode, 'text');
  assert.equal(core.parseToolOutput('{"a":1}', false).mode, 'json');
  assert.deepEqual(core.parseToolOutput('{"a":1}', false).value, { a: 1 });
  assert.equal(core.parseToolOutput('{not json', false).mode, 'text');
  assert.equal(core.parseToolOutput('  [1,2]', false).mode, 'json');
  assert.deepEqual(core.parseToolOutput('{"type":"error-text","value":"boom"}', false), { mode: 'error', text: 'boom', value: { type: 'error-text', value: 'boom' }, isError: true, rawText: '{"type":"error-text","value":"boom"}' });
  assert.equal(core.parseToolOutput({ type: 'text', value: 'v' }, false).text, 'v');
  assert.equal(core.parseToolOutput({ type: 'content', value: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }, false).text, 'a\nb');
  assert.equal(core.parseToolOutput({ content: 'inner' }, false).text, 'inner');
  assert.equal(core.parseToolOutput({ content: 'inner', meta: 1, more: 2, extra: 3 }, false).mode, 'json');
  assert.equal(core.parseToolOutput('raw error', true).mode, 'error');
  assert.equal(core.parseToolOutput(42, false).mode, 'json');
});

// ────────────────────────── 摘要与格式化 ──────────────────────────

test('buildCall 摘要字段齐全', () => {
  const record = makeRecord(conversation(5), {
    request: {
      body: { model: 'GLM-5.4', max_tokens: 128000, output_config: { effort: 'max' }, thinking: { type: 'enabled' }, system: [{ type: 'text' }], tools: new Array(6).fill({ name: 'x' }), stream: true },
      messagesKind: 'full', messageOffset: 0, messageCount: 5,
      toolNames: ['a', 'b', 'c', 'd', 'e', 'f'],
    },
  });
  const index = indexRecordsKept([record]);
  const call = index.calls[0];
  assert.equal(call.i, 0);
  assert.equal(call.lineNo, 1);
  assert.equal(call.modelId, 'GLM-5.4');
  assert.equal(call.usage.inputTokens, 100);
  assert.equal(call.finishReason, 'tool-calls');
  assert.equal(call.textPreview, '调用 Read');
  assert.deepEqual(call.kinds.messages, { kind: 'full', offset: 0, count: 5 });
  assert.deepEqual(call.body, { model: 'GLM-5.4', maxTokens: 128000, effort: 'max', thinking: 'enabled', systemBlocks: 1, toolCount: 6, hasMessages: false, stream: true });
  assert.equal(call.toolNamesCount, 6);
  assert.equal(call.hasError, false);
  const empty = indexRecordsKept([{ type: 'model_io' }]).calls[0];
  assert.equal(empty.sourceKind, 'main');
  assert.equal(empty.messagesTotal, 0);
  assert.equal(empty.usage.inputTokens, undefined);
});

test('格式化函数', () => {
  assert.deepEqual([0, 999, 1000, 1500, 9999, 123456, 2000000].map(core.formatTokens), ['0', '999', '1k', '1.5k', '10k', '123k', '2M']);
  assert.equal(core.formatTokens(undefined), '—');
  assert.deepEqual([12, 999, 1000, 1500, 9999, 12345].map(core.formatDuration), ['12 ms', '999 ms', '1.00 s', '1.50 s', '10.00 s', '12.3 s']);
  assert.equal(core.formatBytes(512), '512 B');
  assert.equal(core.formatBytes(2048), '2 KB');
  assert.equal(core.formatBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(core.collapseWhitespace('  a\n\n b   c  '), 'a b c');
  assert.equal(core.collapseWhitespace('abcdef', 4), 'abc…');
  assert.equal(core.SOURCE_LABELS.compact, '上下文压缩');
  assert.equal(core.ROLE_LABELS.tool, '工具结果');
});

test('应用脚本与 Worker 用到的 core.xxx 都已导出（防「core.pad2 is not a function」这类错）', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  // core 块按 id 认，不按顺序认：head 里还有一段定主题的小脚本，排在它前面
  const all = [...html.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  const isCore = (match) => /\bid="ztrace-core"/.test(match[1] || '');
  assert.equal(all.filter(isCore).length, 1, '没找到唯一的 core 脚本块');
  const blocks = all.filter((match) => !isCore(match)).map((match) => match[2]);
  assert.ok(blocks.length >= 2, '脚本块数量不对');
  const used = new Set();
  for (const source of blocks) {
    // Worker 与应用
    for (const match of source.matchAll(/\bcore\.([A-Za-z_$][\w$]*)/g)) used.add(match[1]);
  }
  assert.ok(used.size > 10, '没提取到任何 core 引用，正则失效了');
  const missing = [...used].filter((name) => !(name in core));
  assert.deepEqual(missing, []);
});
