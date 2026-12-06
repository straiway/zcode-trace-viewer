// 测试公共辅助：从 index.html 提取 CORE 块；官方面板读取算法的参考实现（用作比对基准）；界面测试用的隔离数据目录。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 提取 index.html 里 CORE BEGIN/END 标记之间的代码并在 Node 里执行，返回 ZTraceCore */
export function loadCore(url = new URL('../index.html', import.meta.url)) {
  const html = readFileSync(url, 'utf8');
  const match = /\/\* ===== CORE BEGIN ===== \*\/([\s\S]*?)\/\* ===== CORE END ===== \*\//.exec(html);
  assert.ok(match, 'index.html 里找不到 CORE 标记块');
  return new Function(match[1] + '\nreturn globalThis.ZTraceCore;')();
}

/**
 * 官方面板读取算法的参考实现，只用来做比对基准：先按 startedAt、requestId 排序，再逐条展开。
 */
export function officialExpand(records) {
  const sorted = [...records].sort((left, right) => {
    const toTime = (value) => (value ? Date.parse(value) || 0 : 0);
    const diff = toTime(left.startedAt) - toTime(right.startedAt);
    return diff !== 0 ? diff : String(left.requestId ?? '').localeCompare(String(right.requestId ?? ''));
  });
  const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
  const isOffset = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  function expandCollection(target, previous, keys, metadataSource = target) {
    if (metadataSource[keys.kindKey] === 'tail') return;
    if (metadataSource[keys.kindKey] !== 'delta') return;
    const delta = target[keys.collectionKey];
    const previousMessages = previous ? previous[keys.collectionKey] : undefined;
    const offset = isOffset(metadataSource[keys.offsetKey]) ? metadataSource[keys.offsetKey] : undefined;
    if (!Array.isArray(delta) || !Array.isArray(previousMessages) || offset === undefined) return;
    target[keys.collectionKey] = [...previousMessages.slice(0, offset), ...delta];
  }
  let previous;
  return sorted.map((record) => {
    const request = asObject(record.request);
    let next = record;
    if (request) {
      const nextRequest = { ...request };
      const previousRequest = asObject(previous && previous.request);
      expandCollection(nextRequest, previousRequest, { collectionKey: 'messages', kindKey: 'messagesKind', offsetKey: 'messageOffset' });
      expandCollection(nextRequest, previousRequest, { collectionKey: 'sdkMessages', kindKey: 'sdkMessagesKind', offsetKey: 'sdkMessageOffset' });
      const body = asObject(nextRequest.body);
      if (body) {
        const nextBody = { ...body };
        expandCollection(nextBody, asObject(previousRequest && previousRequest.body), { collectionKey: 'messages', kindKey: 'bodyMessagesKind', offsetKey: 'bodyMessageOffset' }, nextRequest);
        nextRequest.body = nextBody;
      }
      next = { ...record, request: nextRequest };
    }
    previous = next;
    return next;
  });
}

/** 官方排序后的下标顺序（用于判断某个位置的前序记录是否与文件顺序一致） */
export function officialOrder(records) {
  return records
    .map((record, i) => ({ record, i }))
    .sort((left, right) => {
      const toTime = (value) => (value ? Date.parse(value) || 0 : 0);
      const diff = toTime(left.record.startedAt) - toTime(right.record.startedAt);
      return diff !== 0 ? diff : String(left.record.requestId ?? '').localeCompare(String(right.record.requestId ?? ''));
    })
    .map((entry) => entry.i);
}

/** 合成轨迹在会话库里的那条记录（tests/make-fixture.mjs 生成的会话） */
export const FIXTURE_SESSION = {
  id: 'sess_fixture0000-0000-0000-000000000000',
  title: '合成轨迹（演示数据）',
  directory: '/Users/demo/sample-project',
  timeCreated: Date.UTC(2026, 11, 4, 1, 0, 0),
};

/**
 * 给界面测试搭一个与真实 ~/.zcode/cli 隔离的 ZCode 数据目录：空的轨迹目录，外加一个只含 session 表的会话库，
 * 里面只有传入的这些会话。冒烟测试的截图带会话栏，不隔离的话截下来的是本机真实会话的标题和项目名。
 */
export function makeIsolatedZcodeDir(dir, sessions = [FIXTURE_SESSION]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'rollout'), { recursive: true });
  const dbPath = join(dir, 'db', 'db.sqlite');
  mkdirSync(dirname(dbPath), { recursive: true });
  execFileSync('python3', ['-c', [
    'import json, sqlite3, sys',
    'connection = sqlite3.connect(sys.argv[1])',
    "connection.execute('CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, parent_id TEXT, task_type TEXT, time_created INTEGER, directory TEXT, time_updated INTEGER)')",
    "connection.executemany('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?)', [",
    '    (item["id"], item["title"], None, None, item["timeCreated"], item["directory"], item["timeCreated"]) for item in json.loads(sys.argv[2])',
    '])',
    'connection.commit()',
  ].join('\n'), dbPath, JSON.stringify(sessions)]);
  return dir;
}
