// 真实数据不变量校验（只读）：对本机轨迹目录里的每个 model-io-*.jsonl 跑一遍索引，检查
//   1. 切出的行数 = 文件里的换行符数（末行有换行时二者相等）
//   2. 没有解析警告
//   3. 压缩记录满足写入侧不变量 offset + stored == count
//   4. 可展示条数 + 缺口 == 真实条数
//   5. 「新增」起点落在 [0, 可展示条数]
//   6. 抽样展开：还原后的 messages 长度与摘要一致，并记录耗时
//   7. 与官方读取算法逐条比对：前序记录相同时，展开出的 messages 必须完全相同
//
//   node tests/golden-local.mjs [--dir <轨迹目录>] [--expand <抽样条数>] [--json <输出文件>]
// 任何一条不满足则进程以非 0 退出。
import { createReadStream, openSync, readSync, closeSync, statSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { loadCore, officialExpand, officialOrder } from './helpers.mjs';

const core = loadCore();
const decoder = new TextDecoder();

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const dir = argValue('--dir') || join(homedir(), '.zcode/cli/rollout');
const expandSample = Number(argValue('--expand') ?? 6);
const jsonOut = argValue('--json');

function readRange(fd, start, end) {
  const buffer = Buffer.allocUnsafe(end - start);
  let read = 0;
  while (read < buffer.length) {
    const n = readSync(fd, buffer, read, buffer.length - read, start + read);
    if (n === 0) break;
    read += n;
  }
  return new Uint8Array(buffer.buffer, buffer.byteOffset, read);
}

function indexFile(path) {
  return new Promise((resolve, reject) => {
    const size = statSync(path).size;
    const indexer = new core.LineIndexer();
    const index = new core.SessionIndex();
    const started = performance.now();
    let offset = 0;
    let newlines = 0;
    let maxLineBytes = 0;
    let prevLineBytes = null;
    let lastBounded = -1;
    const prefixRecords = [];
    let materialized = 0;

    const processLine = (line) => {
      maxLineBytes = Math.max(maxLineBytes, line.bytes.length);
      const parsed = core.parseLine(line.bytes, decoder);
      if (parsed.warning) {
        if (parsed.warning.reason !== 'blank') index.warnings.push({ ...parsed.warning, lineNo: line.lineNo, start: line.start });
        return;
      }
      const record = parsed.record;
      if (record.type !== undefined && record.type !== core.MODEL_IO_TYPE) {
        index.ignored.push({ lineNo: line.lineNo, type: String(record.type) });
        return;
      }
      const i = index.calls.length;
      if (core.hasCompactionMetadata(record) && index.needsMaterialize() && prevLineBytes) {
        const previous = core.parseLine(prevLineBytes, decoder).record;
        index.materialize(i - 1, previous);
        materialized += 1;
      }
      index.add(record, { lineNo: line.lineNo, start: line.start, end: line.end, bytes: line.bytes.length });
      if (core.hasCompactionMetadata(record)) lastBounded = index.calls.length - 1;
      if (lastBounded >= 0 && index.calls.length - 1 <= lastBounded) prefixRecords.push(record);
      prevLineBytes = line.bytes;
    };

    const stream = createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
    stream.on('data', (chunk) => {
      for (let i = 0; i < chunk.length; i += 1) if (chunk[i] === 10) newlines += 1;
      for (const line of indexer.push(chunk, offset, false)) processLine(line);
      offset += chunk.length;
    });
    stream.on('error', reject);
    stream.on('end', () => {
      for (const line of indexer.push(new Uint8Array(0), offset, true)) processLine(line);
      resolve({ size, newlines, index, ms: performance.now() - started, maxLineBytes, prefixRecords, lastBounded, materialized, endsWithNewline: indexer.carry === null });
    });
  });
}

function checkFile(result) {
  const { index } = result;
  const violations = [];
  const statusHistogram = {};
  const sourceHistogram = {};
  let bounded = 0;
  let resets = 0;
  let maxMissing = 0;
  index.calls.forEach((call) => {
    const status = call.notes.find((note) => note.collection === 'messages').status;
    statusHistogram[status] = (statusHistogram[status] || 0) + 1;
    sourceHistogram[call.sourceKind] = (sourceHistogram[call.sourceKind] || 0) + 1;
    if (call.bounded) bounded += 1;
    if (call.reset) resets += 1;
    maxMissing = Math.max(maxMissing, call.missingBefore);
    const kind = call.kinds.messages;
    if (kind && Number.isInteger(kind.offset) && Number.isInteger(kind.count) && kind.offset + call.messagesStored !== kind.count) {
      violations.push(`第 ${call.i} 条：offset ${kind.offset} + stored ${call.messagesStored} ≠ count ${kind.count}`);
    }
    if (call.messagesAvailable + call.missingBefore !== call.messagesTotal) {
      violations.push(`第 ${call.i} 条：可展示 ${call.messagesAvailable} + 缺口 ${call.missingBefore} ≠ 总数 ${call.messagesTotal}`);
    }
    if (call.newStart < 0 || call.newStart > call.messagesAvailable) {
      violations.push(`第 ${call.i} 条：新增起点 ${call.newStart} 越界`);
    }
  });
  if (!result.endsWithNewline) violations.push('文件末尾有残行（未以换行结束）');
  const accounted = result.index.calls.length + result.index.ignored.length + result.index.warnings.length;
  if (result.newlines !== accounted) {
    // 每个换行符对应一条记录 / 忽略行 / 警告行（空行除外，本机数据没有空行）
    violations.push(`换行符 ${result.newlines} 个，但记录 + 忽略 + 警告 = ${accounted}`);
  }
  return { violations, statusHistogram, sourceHistogram, bounded, resets, maxMissing };
}

function sampleIndices(length, count) {
  if (length <= count) return Array.from({ length }, (_, i) => i);
  const picks = new Set([0, 1, 2, length - 3, length - 2, length - 1].filter((i) => i >= 0 && i < length));
  while (picks.size < count) picks.add(Math.floor(Math.random() * length));
  return [...picks].sort((a, b) => a - b);
}

async function expandSampled(path, result, count) {
  const { index } = result;
  const fd = openSync(path, 'r');
  const timings = [];
  let mismatches = 0;
  try {
    for (const i of sampleIndices(index.calls.length, count)) {
      const call = index.calls[i];
      const bytes = readRange(fd, call.start, call.end);
      const started = performance.now();
      const record = core.parseLine(bytes, decoder).record;
      const expanded = index.expandRecord(i, record).record;
      const messages = expanded.request ? expanded.request.messages : undefined;
      timings.push({ i, ms: performance.now() - started, bytes: call.bytes });
      if (!Array.isArray(messages) || messages.length !== call.messagesAvailable) mismatches += 1;
    }
  } finally {
    closeSync(fd);
  }
  return { timings, mismatches };
}

function compareWithOfficial(result) {
  const { prefixRecords, index } = result;
  if (prefixRecords.length === 0) return { samePredecessor: 0, samePredecessorMismatch: 0, differentPredecessor: 0, differentPredecessorArrayDiffers: 0 };
  const order = officialOrder(prefixRecords);
  const official = officialExpand(prefixRecords);
  let samePredecessor = 0;
  let samePredecessorMismatch = 0;
  let differentPredecessor = 0;
  let differentPredecessorArrayDiffers = 0;
  order.forEach((i, k) => {
    const mine = index.expandRecord(i, prefixRecords[i]).record.request;
    const theirs = official[k].request;
    const mineMessages = mine ? mine.messages : undefined;
    const theirsMessages = theirs ? theirs.messages : undefined;
    const equal = JSON.stringify(mineMessages) === JSON.stringify(theirsMessages);
    if (k > 0 && order[k - 1] === i - 1) {
      samePredecessor += 1;
      if (!equal) samePredecessorMismatch += 1;
    } else {
      differentPredecessor += 1;
      if (!equal) differentPredecessorArrayDiffers += 1;
    }
  });
  return { samePredecessor, samePredecessorMismatch, differentPredecessor, differentPredecessorArrayDiffers };
}

function formatMbPerSecond(bytes, ms) {
  return (bytes / 1024 / 1024 / (ms / 1000)).toFixed(0);
}

async function main() {
  const names = readdirSync(dir).filter((name) => core.sessionSegmentFromFileName(name) !== null).sort();
  const rows = [];
  let failed = false;
  for (const name of names) {
    const path = join(dir, name);
    const result = await indexFile(path);
    const check = checkFile(result);
    const sampled = await expandSampled(path, result, expandSample);
    const parity = compareWithOfficial(result);
    const avgMs = sampled.timings.reduce((sum, item) => sum + item.ms, 0) / Math.max(1, sampled.timings.length);
    const maxMs = Math.max(0, ...sampled.timings.map((item) => item.ms));
    const row = {
      file: name,
      sizeBytes: result.size,
      lines: result.index.calls.length,
      ignored: result.index.ignored.length,
      warnings: result.index.warnings.length,
      indexMs: Math.round(result.ms),
      mbPerSecond: Number(formatMbPerSecond(result.size, result.ms)),
      maxLineBytes: result.maxLineBytes,
      bounded: check.bounded,
      fullRetention: result.index.calls.length - check.bounded,
      status: check.statusHistogram,
      sources: check.sourceHistogram,
      maxMissingBefore: check.maxMissing,
      resets: check.resets,
      materialized: result.materialized,
      expandAvgMs: Number(avgMs.toFixed(1)),
      expandMaxMs: Number(maxMs.toFixed(1)),
      expandMismatches: sampled.mismatches,
      parity,
      violations: check.violations,
      warningSamples: result.index.warnings.slice(0, 3),
    };
    rows.push(row);
    const bad = check.violations.length > 0 || row.warnings > 0 || sampled.mismatches > 0 || parity.samePredecessorMismatch > 0;
    failed = failed || bad;
    console.log(`${bad ? '✖' : '✔'} ${name}`);
    console.log(`   ${(result.size / 1048576).toFixed(1)} MB · ${row.lines} 条调用${row.ignored ? ' · 忽略 ' + row.ignored : ''}${row.warnings ? ' · 警告 ' + row.warnings : ''} · 最长行 ${(result.maxLineBytes / 1048576).toFixed(2)} MB`);
    console.log(`   索引 ${row.indexMs} ms（${row.mbPerSecond} MB/s）· 压缩 ${row.bounded} / 完整保留 ${row.fullRetention} · 惰性物化 ${row.materialized} 次 · 重置 ${row.resets} · 最大缺口 ${row.maxMissingBefore}`);
    console.log(`   状态 ${JSON.stringify(check.statusHistogram)} · 来源 ${JSON.stringify(check.sourceHistogram)}`);
    console.log(`   展开抽样 ${sampled.timings.length} 条：平均 ${row.expandAvgMs} ms，最大 ${row.expandMaxMs} ms，长度不一致 ${sampled.mismatches}`);
    console.log(`   官方比对：前序相同 ${parity.samePredecessor} 条（数组不一致 ${parity.samePredecessorMismatch}）· 前序不同 ${parity.differentPredecessor} 条（数组不同 ${parity.differentPredecessorArrayDiffers}）`);
    for (const violation of check.violations) console.log('   违例：' + violation);
    for (const warning of row.warningSamples) console.log('   警告：第 ' + warning.lineNo + ' 行 ' + core.LINE_WARN_REASONS[warning.reason] + (warning.preview ? ' ' + warning.preview.slice(0, 60) : ''));
  }
  if (jsonOut) {
    mkdirSync(dirname(jsonOut), { recursive: true });
    writeFileSync(jsonOut, JSON.stringify({ generatedAt: new Date().toISOString(), dir, rows }, null, 2) + '\n');
    console.log('结果已写入 ' + jsonOut);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
