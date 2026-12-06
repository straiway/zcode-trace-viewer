// Worker 管线测试：把 index.html 里的 core + Worker 脚本放进一个假的 globalThis 里跑，
// 像主线程那样分块喂字节、应答 needBytes，核对它上报的增量调用、字节偏移与进度。
//
// core.test.mjs 直接调 SessionIndex，绕过了 Worker；浏览器里的「分块 → Worker → 主线程」
// 这一段只有这里覆盖。
//
//   node --test tests/

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadCore } from './helpers.mjs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const coreMatch = /<script id="ztrace-core">([\s\S]*?)<\/script>/.exec(html);
const workerMatch = /<script type="text\/plain" id="ztrace-worker">([\s\S]*?)<\/script>/.exec(html);
assert.ok(coreMatch && workerMatch, 'index.html 里找不到 core / worker 脚本块');

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 起一个假的 Worker：收集它 post 出来的消息，onmessage 由测试调用。seen 留全部历史，posted 是待取队列 */
function createWorker() {
  const posted = [];
  const seen = [];
  const sandbox = {
    postMessage(message) { posted.push(message); seen.push(message); },
    onmessage: null,
  };
  new Function('globalThis', coreMatch[1] + '\n' + workerMatch[1])(sandbox);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    posted,
    seen,
    async send(message) {
      sandbox.onmessage({ data: message });
      for (let i = 0; i < 4; i += 1) await flush();
    },
  };
}

/** 取出下一条指定类型的消息；途中遇到 needBytes 就按行区间把字节送回去 */
async function take(worker, type, file) {
  for (let round = 0; round < 400; round += 1) {
    const wanted = worker.posted.findIndex((message) => message.type === type);
    if (wanted !== -1) return worker.posted.splice(wanted, 1)[0];
    const need = worker.posted.findIndex((message) => message.type === 'needBytes');
    if (need !== -1) {
      const request = worker.posted.splice(need, 1)[0];
      for (const line of request.lines) {
        await worker.send({ type: 'bytes', index: line.index, buffer: file.bytes.subarray(line.start, line.end) });
      }
      continue;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('Worker 没有发出 ' + type);
}

const message = (role, content) => ({ role, content });

/** 造一条 model_io 记录。pad 是填充长度（把行撑大），meta 是压缩元数据键 */
function record(index, options = {}) {
  const messages = options.messages || [];
  return {
    type: 'model_io',
    requestId: 'req-' + String(index).padStart(3, '0'),
    attempt: 1,
    startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
    completedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index, 900)).toISOString(),
    durationMs: 900,
    model: { modelId: 'm', providerId: 'p' },
    querySource: options.querySource || 'main_turn',
    sessionId: 'sess_test',
    ...(options.extra || {}),
    ...(options.pad ? { padding: 'x'.repeat(options.pad) } : {}),
    request: {
      body: { model: 'm', messages, tools: [] },
      headers: {},
      messages,
      toolNames: [],
      ...(options.meta || {}),
    },
    response: { text: 'ok-' + index, usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, finishReason: 'stop' },
  };
}

/** 每行一个 JSON 对象 + 换行；同时记下每行的起始字节偏移 */
function toFile(records) {
  const lines = records.map((item) => encoder.encode(JSON.stringify(item) + '\n'));
  const offsets = [];
  let total = 0;
  for (const line of lines) {
    offsets.push(total);
    total += line.length;
  }
  const bytes = new Uint8Array(total);
  let cursor = 0;
  for (const line of lines) {
    bytes.set(line, cursor);
    cursor += line.length;
  }
  return { bytes, offsets, lines };
}

/** 像主线程那样按块喂完整个文件，返回每次的进度上报 */
async function feed(worker, file, { epoch = 1, chunkSizes } = {}) {
  await worker.send({ type: 'reset', epoch });
  assert.equal((await take(worker, 'ready', file)).epoch, epoch);
  return feedChunks(worker, file, { epoch, from: 0, chunkSizes });
}

async function feedChunks(worker, file, { epoch = 1, from = 0, chunkSizes } = {}) {
  const progress = [];
  let offset = from;
  let step = 0;
  while (offset < file.bytes.length) {
    const size = Array.isArray(chunkSizes) ? chunkSizes[step % chunkSizes.length] : 8 * 1024 * 1024;
    step += 1;
    const end = Math.min(file.bytes.length, offset + size);
    await worker.send({ type: 'chunk', epoch, offset, final: end >= file.bytes.length, buffer: file.bytes.subarray(offset, end) });
    const report = await take(worker, 'progress', file);
    assert.equal(report.epoch, epoch);
    progress.push(report);
    offset = end;
  }
  return progress;
}

const allCalls = (progress) => progress.flatMap((report) => report.calls);

test('Worker：分块喂入后，增量调用数之和 = 总数，字节偏移与真实行一致', async () => {
  const records = [];
  for (let i = 0; i < 37; i += 1) {
    records.push(record(i, { pad: i % 2 ? 900000 : 200000, messages: [message('user', 'u' + i), message('assistant', 'a' + i)] }));
  }
  const file = toFile(records);
  const worker = createWorker();
  const progress = await feed(worker, file, { chunkSizes: [8 * 1024 * 1024] });

  // 这几条就是浏览器里出过的错：调用数被重复累加、偏移跑到文件长度之外
  assert.equal(progress.reduce((sum, report) => sum + report.calls.length, 0), records.length, '各次进度上报的调用数之和不等于记录数');
  assert.equal(progress[progress.length - 1].totalCalls, records.length);
  assert.equal(progress[progress.length - 1].received, file.bytes.length);
  assert.equal(progress[progress.length - 1].final, true);
  assert.ok(progress.slice(0, -1).every((report) => report.final === false));
  assert.ok(progress.every((report, position) => position === 0 || report.received > progress[position - 1].received), 'received 应逐块递增');

  const calls = allCalls(progress);
  assert.deepEqual(calls.map((call) => call.i), records.map((_, i) => i));
  calls.forEach((call, i) => {
    // 行区间按设计不含换行符：[start, end) 正是 JSON 文本
    assert.equal(call.start, file.offsets[i], '第 ' + i + ' 条的起始偏移不对');
    assert.equal(call.end, file.offsets[i] + file.lines[i].length - 1, '第 ' + i + ' 条的结束偏移不对');
    assert.equal(call.bytes, file.lines[i].length - 1);
    assert.equal(call.lineNo, i + 1);
    assert.equal(decoder.decode(file.bytes.subarray(call.start, call.end)), JSON.stringify(records[i]));
    assert.equal(call.requestId, 'req-' + String(i).padStart(3, '0'));
  });
  // totalCalls 是累计值：最后一条等于记录数，且逐块不减
  assert.deepEqual(progress.map((report) => report.totalCalls), progress.map((_, position) => allCalls(progress.slice(0, position + 1)).length));
});

test('Worker：块边界落在行中间、块比行长、块只有几个字节时，结果与整文件一致', async () => {
  const records = [0, 1, 2, 3, 4].map((i) => record(i, { pad: 5000 + i * 777, messages: [message('user', 'u' + i)] }));
  const file = toFile(records);
  for (const chunkSizes of [[1], [7, 3, 11], [65536], [file.bytes.length]]) {
    const worker = createWorker();
    const progress = await feed(worker, file, { chunkSizes });
    const calls = allCalls(progress);
    assert.equal(calls.length, records.length, '块大小 ' + chunkSizes + '：调用数不对');
    assert.equal(decoder.decode(file.bytes.subarray(calls[3].start, calls[3].end)), JSON.stringify(records[3]), '块大小 ' + chunkSizes + '：第 4 条的字节区间不对');
    // consumed 是已确认完整的字节数（含换行）：末尾没有残行时等于文件长度
    assert.equal(progress[progress.length - 1].consumed, file.bytes.length, '块大小 ' + chunkSizes + '：consumed 不对');
  }
});

test('Worker：完整保留记录之后来了压缩 delta，会回头要上一行的字节并正确还原', async () => {
  const history = [message('system', 'S'), message('user', 'q1'), message('assistant', 'a1'), message('user', 'q2'), message('assistant', 'a2')];
  const records = [
    record(0, { pad: 300000, messages: history }), // 完整保留：内容不留在内存里
    // 只存第 3 条起的两条：还原后应是 [S, q1, a1, x, y]
    record(1, { pad: 1200, messages: [message('user', 'x'), message('assistant', 'y')], meta: { messagesKind: 'delta', messageOffset: 3, messageCount: 5 } }),
  ];
  const file = toFile(records);
  const worker = createWorker();
  const progress = await feed(worker, file, { chunkSizes: [310000] });
  const calls = allCalls(progress);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].bounded, false);
  assert.equal(calls[1].bounded, true);
  assert.equal(calls[1].messagesAvailable, 5);
  assert.equal(calls[1].missingBefore, 0);

  // 选中第 2 条展开：与直接走 SessionIndex（先物化再展开）的结果一致
  await worker.send({ type: 'expand', epoch: 1, index: 1, buffer: file.bytes.subarray(calls[1].start, calls[1].end) });
  const expanded = await take(worker, 'record', file);
  assert.equal(expanded.error, undefined);
  assert.deepEqual(expanded.record.request.messages.map((item) => item.content), ['S', 'q1', 'a1', 'x', 'y']);

  const core = loadCore();
  const direct = new core.SessionIndex();
  direct.add(records[0], { lineNo: 1, start: 0, end: 0, bytes: 0 });
  direct.materialize(0, records[0]);
  assert.deepEqual(expanded.record.request.messages, direct.expandRecord(1, records[1]).record.request.messages);

  // 展开读不出东西时给出原因，不让主线程拿到一个空记录
  await worker.send({ type: 'expand', epoch: 1, index: 1, buffer: encoder.encode('{"broken"\n') });
  const broken = await take(worker, 'record', file);
  assert.equal(typeof broken.error, 'string');
});

test('Worker：切换会话（新 epoch 的 reset）后，旧会话迟到的块被丢弃，不会混进新会话', async () => {
  const first = toFile([record(0, { pad: 1000 }), record(1, { pad: 1000 })]);
  const second = toFile([record(0, { pad: 1000, extra: { note: 'second' } })]);
  const worker = createWorker();
  await worker.send({ type: 'reset', epoch: 1 });
  await take(worker, 'ready', first);
  await worker.send({ type: 'chunk', epoch: 1, offset: 0, final: false, buffer: first.bytes.subarray(0, 700) });
  const partial = await take(worker, 'progress', first); // 只吃到半行：还没有调用
  assert.equal(partial.calls.length, 0);
  // 还没读完就切到另一个会话
  await worker.send({ type: 'reset', epoch: 2 });
  assert.equal((await take(worker, 'ready', second)).epoch, 2);
  // 旧会话迟到的那半行后半段：必须整块丢掉，连残行缓存都不能碰
  await worker.send({ type: 'chunk', epoch: 1, offset: 700, final: true, buffer: first.bytes.subarray(700) });
  const [report] = await feedChunks(worker, second, { epoch: 2 });
  assert.equal(report.calls.length, 1);
  assert.equal(report.calls[0].requestId, 'req-000');
  assert.equal(report.calls[0].padding, undefined);
  assert.equal(report.totalCalls, 1);
  assert.equal(report.received, second.bytes.length);
  assert.equal(worker.seen.filter((item) => item.type === 'progress' && item.epoch === 1).length, 1, '旧会话不该再上报进度');
  assert.deepEqual(report.warnings, [], '旧会话的字节混进来了');
});

test('Worker：坏行、非 model_io 行、蓝盾密文行分别计入警告与忽略，并随进度增量上报且只报一次', async () => {
  const parts = [
    encoder.encode(JSON.stringify(record(0, { pad: 500 })) + '\n'),
    encoder.encode('{"type":"other","x":1}\n'),
    encoder.encode('not json at all\n'),
    Uint8Array.from([0x8a, 0x7d, 0x1c, 0x00, 0x01, 0x02, 0x03, 0x0a]), // 蓝盾密文容器的文件头
    encoder.encode('\n'), // 空行：不告警
    encoder.encode(JSON.stringify(record(1, { pad: 500 })) + '\n'),
  ];
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let cursor = 0;
  for (const part of parts) {
    bytes.set(part, cursor);
    cursor += part.length;
  }
  const file = { bytes };
  const worker = createWorker();
  const progress = await feed(worker, file, { chunkSizes: [256] });
  const calls = allCalls(progress);
  const warnings = progress.flatMap((report) => report.warnings);
  const ignored = progress.flatMap((report) => report.ignored);
  assert.equal(calls.length, 2);
  assert.equal(warnings.length, 2, '坏 JSON 一行 + 密文一行');
  assert.deepEqual(warnings.map((item) => item.reason).sort(), ['cipher', 'invalid']);
  assert.equal(ignored.length, 1);
  assert.equal(ignored[0].type, 'other');
});

test('Worker：文件末尾是不完整的半行（正在写入）时先不出调用，补齐后只出一次', async () => {
  const full = toFile([record(0, { pad: 800 }), record(1, { pad: 800 })]);
  const cut = full.bytes.length - 200;
  const worker = createWorker();
  await worker.send({ type: 'reset', epoch: 1 });
  await take(worker, 'ready', full);
  await worker.send({ type: 'chunk', epoch: 1, offset: 0, final: false, buffer: full.bytes.subarray(0, cut) });
  const first = await take(worker, 'progress', full);
  assert.equal(first.calls.length, 1);
  assert.equal(first.consumed, full.offsets[1], 'consumed 应停在最后一个完整行之后');
  assert.equal(first.received, cut);
  // 跟随模式：主线程从 received（不是 consumed）接着喂，残行由 Worker 自己拼回
  const second = (await feedChunks(worker, full, { epoch: 1, from: first.received }))[0];
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0].requestId, 'req-001');
  assert.equal(second.totalCalls, 2);
  assert.equal(second.received, full.bytes.length);
  assert.equal(second.consumed, full.bytes.length);
});
