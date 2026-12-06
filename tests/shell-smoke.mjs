// 原生 App 外壳冒烟：让 ztrace-viewer 以自检模式在系统 WebKit（WKWebView）里加载合成轨迹，
// 执行页面内脚本 tests/shell-check.page.mjs 做检查与截图，这里跑浅色、深色两轮并汇总。
//
//   node tests/shell-smoke.mjs [--installed]    --installed 测 /Applications 里的那份，默认测 build/bin
//
// 只看合成轨迹：ZCode 数据目录换成 tests/.tmp 下一个隔离的（只含合成会话），不读真实的 ~/.zcode/cli，
// 这样截图里不带本机真实会话的标题和项目名。
//
// 页面脚本里的占位符在这里替换成实际值（页面地址改不了，只能改源码；App 只收文件路径，
// 替换后的内容落到 tests/.tmp/ 下的 .mjs——部分透明加密环境里 .js 落盘即密文，App 读不到明文——跑完删除）。

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedZcodeDir } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const TMP = join(HERE, '.tmp');
const FIXTURE = join(HERE, 'fixtures', 'synthetic');
const OUT = join(ROOT, 'docs', 'test', 'shell');
const BUNDLE = process.argv.includes('--installed')
  ? '/Applications/ZCode 轨迹查看器.app'
  : join(ROOT, 'build', 'bin', 'ZCode 轨迹查看器.app');
const APP = join(BUNDLE, 'Contents', 'MacOS', 'ztrace-viewer');

if (!existsSync(APP)) { console.error('✖ 找不到 App 可执行文件：' + APP); process.exit(2); }
const traces = existsSync(FIXTURE) ? readdirSync(FIXTURE).filter((name) => name.endsWith('.jsonl')) : [];
if (!traces.length) { console.error('✖ ' + FIXTURE + ' 里没有轨迹文件（先跑 node tests/make-fixture.mjs）'); process.exit(2); }

// 期望调用数：与 ui-smoke.mjs 相同的方法——只数以换行收尾的完整行里的 model_io（坏行、写了一半的末行不算）
const bytes = readFileSync(join(FIXTURE, traces[0]));
let expected = 0;
if (bytes.length < 64 * 1024 * 1024) {
  const text = bytes.toString('utf8');
  const end = text.lastIndexOf('\n');
  for (const line of end === -1 ? [] : text.slice(0, end).split('\n')) {
    try { if (JSON.parse(line).type === 'model_io') expected += 1; } catch { /* 坏行 */ }
  }
} else {
  for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === 10) expected += 1;
}

const source = readFileSync(join(HERE, 'shell-check.page.mjs'), 'utf8');
// 页面脚本是 async 函数体（末尾有 return），作为模块过不了 node --check；按 App 实际的编译语境（callAsyncJavaScript
// 把它包成 async 函数，main.swift:484）先在本地编译一遍，语法错误在这里就暴露，不用等 App 跑到一半
try { new (Object.getPrototypeOf(async function () {}).constructor)(source.replaceAll('__EXPECTED_CALLS__', String(expected)).replaceAll('__DARK__', 'false')); } catch (error) {
  console.error('✖ 页面脚本语法错误（按 async 函数体编译）：' + error.message);
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });
mkdirSync(TMP, { recursive: true });
const isolatedZcode = makeIsolatedZcodeDir(join(TMP, 'zcode-home'));
const pages = [];
process.on('exit', () => { for (const page of pages) rmSync(page, { force: true }); });

// 一轮结束后系统里不该再有：ztrace-viewer，以及带本项目路径且 --exit-with-parent 的 serve.py。
// 只报告、不动手——旧版查看器的 serve.py --no-open --detach 与本脚本无关，匹配不上。
function strays() {
  const found = spawnSync('pgrep', ['-fl', 'ztrace-viewer|exit-with-parent'], { encoding: 'utf8' });
  return (found.stdout || '').trim().split('\n').filter(Boolean)
    .filter((line) => (line.includes('serve.py') ? line.includes(ROOT) && line.includes('--exit-with-parent') : line.includes('ztrace-viewer')));
}
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function straysAfterRound() {
  let left = strays();
  for (const deadline = Date.now() + 5000; left.length && Date.now() < deadline;) { nap(200); left = strays(); }
  return left;
}

const rounds = [];
for (const dark of [false, true]) {
  const label = dark ? '深色' : '浅色';
  const page = join(TMP, 'shell-page-' + (dark ? 'dark' : 'light') + '.mjs');
  writeFileSync(page, source.replaceAll('__EXPECTED_CALLS__', String(expected)).replaceAll('__DARK__', dark ? 'true' : 'false'));
  pages.push(page);
  console.log('\n── ' + label + '轮：' + APP);
  // 经系统启动（和访达双击走同一条路），不直接执行二进制：直接执行出来的进程里页面的渲染循环不跑
  // （requestAnimationFrame 不触发、过渡动画停在起点），截出来的图不反映真实使用时的样子。
  // open -W 不回传 App 的退出码，成败只看标准输出里的 JSON。
  const outPath = join(TMP, 'shell-stdout.txt');
  const errPath = join(TMP, 'shell-stderr.txt');
  for (const stale of [outPath, errPath]) rmSync(stale, { force: true });
  const result = spawnSync('open', ['-n', '-W', '--stdout', outPath, '--stderr', errPath, BUNDLE, '--args',
    '--script', page, '--out', OUT, '--dir', FIXTURE, '--zcode-dir', isolatedZcode, '--size', '1440x900', ...(dark ? ['--dark'] : [])],
    { timeout: 300000, encoding: 'utf8' });
  const stdout = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
  const stderr = existsSync(errPath) ? readFileSync(errPath, 'utf8') : '';
  const round = { dark, label, ok: false, exitCode: result.status, error: '', checks: [], issues: [], env: null, shots: [], strays: [] };
  const lines = stdout.trim().split('\n').filter(Boolean);
  let parsed = null;
  if (result.error) round.error = String(result.error);
  else if (result.status !== 0 && !lines.length) round.error = 'open 退出码 ' + result.status + '：' + ((result.stderr || '') + stderr).slice(0, 600);
  else {
    try { parsed = JSON.parse(lines[lines.length - 1]); } catch { /* 下面原样打印 */ }
    if (!parsed) round.error = '标准输出最后一行不是 JSON：' + (lines.slice(-2).join('\n').slice(-600) || '（无输出）');
    else if (parsed.ok === false) round.error = String(parsed.error || '未知错误').slice(0, 800);
    else {
      // callAsyncJavaScript 的返回值是页面里 JSON.stringify 的结果：外层包了一层字符串，再解一次
      let value = parsed.value;
      if (typeof value === 'string') { try { value = JSON.parse(value); } catch { round.error = '返回值不是合法 JSON：' + value.slice(0, 200); } }
      if (value && typeof value === 'object') { round.checks = value.checks || []; round.issues = value.issues || []; round.env = value.env || null; }
      else if (!round.error) round.error = '返回值里没有 checks / issues';
    }
  }
  round.shots = readdirSync(OUT).filter((name) => name.startsWith((dark ? 'dark' : 'light') + '-') && name.endsWith('.png')).sort();
  round.strays = straysAfterRound();
  let passed = 0;
  let skipped = 0;
  for (const item of round.checks) {
    console.log((item.skipped ? '－ ' : item.ok ? '✔ ' : '✖ ') + '[' + label + '] ' + item.name + ' — ' + item.detail);
    if (item.skipped) skipped += 1;
    else if (item.ok) passed += 1;
    else if (!round.error) round.error = item.name + '：' + item.detail;
  }
  if (round.error) console.log('✖ [' + label + '] ' + round.error.slice(0, 500));
  if (round.issues.length) console.log('✖ [' + label + '] 页面报错 ' + round.issues.length + ' 条 — ' + round.issues.join(' ⏎ ').slice(0, 400));
  if (round.strays.length) console.log('✖ [' + label + '] 有残留进程 — ' + round.strays.join(' | '));
  console.log('  ' + label + '轮：' + passed + '/' + (round.checks.length - skipped) + ' 条 check 通过' + (skipped ? '，跳过 ' + skipped + ' 条' : '') + '，截图 ' + round.shots.length + ' 张（' + round.shots.join('、') + '），open 退出码 ' + round.exitCode);
  rounds.push(round);
}

writeFileSync(join(OUT, 'shell-smoke.json'), JSON.stringify({ generatedAt: new Date().toISOString(), app: APP, expectedCalls: expected, rounds }, null, 2) + '\n');
rmSync(TMP, { recursive: true, force: true });
const ok = rounds.length === 2 && rounds.every((round) => !round.error && round.checks.length > 0
  && round.checks.every((item) => item.ok || item.skipped) && !round.issues.length && !round.strays.length);
const skippedTotal = rounds.reduce((sum, round) => sum + round.checks.filter((item) => item.skipped).length, 0);
console.log('\n两轮' + (ok ? '全部通过' : '有失败') + (skippedTotal ? '，但有 ' + skippedTotal + ' 条跳过（页面不可见：屏幕锁定或显示器休眠时，过渡动画相关的效果和截图里的按钮颜色不可信）' : '') + '；结果与截图在 docs/test/shell/（shell-smoke.json）');
process.exit(ok ? 0 : 1);
