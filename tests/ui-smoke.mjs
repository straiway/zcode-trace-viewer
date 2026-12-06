// 界面冒烟：起启动器 → 无头 Chrome 打开页面 → 逐页签、筛选、折叠、搜索、键盘操作一遍
// → 收集未捕获异常与控制台错误，并把每个状态截图到 docs/test/screens/。
//
// 这是编码自检用的（会直接调 DOM 的 click()、改视口），不是黑盒测试；正式测试另见 docs/test/ 的方案。
//
//   node tests/ui-smoke.mjs [--session <文件名片段>] [--largest] [--keep-profile] [--fixture]
//   node tests/ui-smoke.mjs --probe "<页面内表达式>" [--wait <毫秒>] [--settle <毫秒>] [--width 390 --height 844] [--out 名字] [--painted]
//       调试：加载后求值一次就退出。--painted 顺带跑「实际绘制的文字重叠」检查；--out 整页截图到 docs/test/screens/probe-名字.png
//   node tests/ui-smoke.mjs --audit --audit-script <审计脚本路径> [--largest | --fixture]   设计规范审计，有 must-fix 时非 0 退出
//
// --fixture：只把 tests/fixtures/synthetic/（由 tests/make-fixture.mjs 生成）交给启动器，ZCode 数据目录换成只含合成会话的
// 隔离目录，并对它跑一遍。截图带会话栏，这样截下来就不会带本机真实会话的标题和项目名。
// 真实轨迹里未必有出错、文件重置、接不上的增量、坏行这些情况，合成的那份每样都有。
//
// 任何一步断言失败或出现未捕获异常，进程以非 0 退出。
// 无论怎么退出，起的无头 Chrome 和测试服务都会被收掉（见「测试进程的清扫与收尾」）：无头 Chrome 在系统眼里
// 就是运行中的 Chrome，留一个在后台，之后点程序坞里的 Chrome 就只出菜单栏、不出主窗口。

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeIsolatedZcodeDir } from './helpers.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const FIXTURE = process.argv.includes('--fixture');
const SHOTS = join(ROOT, 'docs', 'test', FIXTURE ? 'screens-fixture' : 'screens');
const TMP = join(HERE, '.tmp');
const PROFILE = join(TMP, 'chrome-profile');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const KEEP_PROFILE = process.argv.includes('--keep-profile');
const argValue = (name) => { const index = process.argv.indexOf(name); return index === -1 ? '' : (process.argv[index + 1] || ''); };
// 不指定就打开启动器默认选的那个会话（最近修改的主会话）
const wantedSession = argValue('--session').trim();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ──────────────── 测试进程的清扫与收尾 ────────────────
// 无头 Chrome 在系统（LaunchServices）眼里就是「正在运行的 Google Chrome」，哪怕它用的是独立的用户目录。
// 留一个在后台，之后点程序坞里的 Chrome 就只是切到这个没有窗口的进程：菜单栏出来了，主窗口不出来。
// 所以跑完、抛异常、被信号打断都要把无头 Chrome 和测试服务收干净；开跑前再清扫一遍上次可能留下的
//（比如被超时强杀时，收尾代码没机会跑）。

const IDLE_EXIT = '900'; // 测试服务的兜底：万一没收掉，页面不在了 15 分钟后它自己退出
const FIXTURE_DIR = join(HERE, 'fixtures', 'synthetic');
// --fixture 时 ZCode 数据目录换成隔离的（只含合成会话）：截图里不带本机真实会话的标题和项目名
const ISOLATED_ZCODE = FIXTURE ? join(TMP, 'zcode-home') : null;
const SERVER_ARGV = ['-B', join(ROOT, 'script', 'serve.py'), '--no-open', '--idle-exit', IDLE_EXIT,
  ...(FIXTURE ? ['--dir', FIXTURE_DIR, '--zcode-dir', ISOLATED_ZCODE] : [])];
// 只认命令行对得上的进程（含这次改动之前的参数写法，旧版本留下的也能扫到）；App 和手工启动的服务参数不同，不会误伤
const SERVER_TAILS = [
  SERVER_ARGV,
  ['-B', join(ROOT, 'script', 'serve.py'), '--no-open', '--idle-exit', IDLE_EXIT, '--dir', FIXTURE_DIR],
  ['-B', join(ROOT, 'script', 'serve.py'), '--no-open'],
  ['-B', join(ROOT, 'script', 'serve.py'), '--no-open', '--dir', FIXTURE_DIR],
].map((argv) => argv.join(' '));
const isTestChrome = (command) => command.startsWith(CHROME) && command.includes('--user-data-dir=' + PROFILE);
const isTestServer = (command) => SERVER_TAILS.some((tail) => command.endsWith(tail));
// 进程的命令行；已经退出或是僵尸进程时返回空串
const commandOf = (pid) => {
  try {
    const [state, ...rest] = execFileSync('ps', ['-ww', '-o', 'stat=,command=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
    return !state || state.startsWith('Z') ? '' : rest.join(' ');
  } catch {
    return '';
  }
};
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); // 同步等待：exit 回调里不能 await
// 先 TERM，5 秒内不退再 KILL，返回 true 表示进程已经不在了。
// matches 用来核对命令行：pid 可能已经被别的进程复用，对不上就不动
function terminate(pid, matches) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const command = commandOf(pid);
    if (!command || (matches && !matches(command))) return true;
    try { process.kill(pid, signal); } catch { return true; }
    for (let waited = 0; waited < 5000 && commandOf(pid); waited += 50) nap(50);
  }
  return !commandOf(pid);
}
const owned = new Map(); // 本次运行起的进程：pid → 识别它命令行的方法
const remember = (child, matches) => { if (child.pid) owned.set(child.pid, matches); return child; };
// 把系统里所有测试进程收掉（本次运行已登记的除外），返回收掉的 pid
function sweep() {
  const swept = [];
  let listing = '';
  try { listing = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' }); } catch { return swept; }
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const matches = isTestChrome(match[2]) ? isTestChrome : isTestServer(match[2]) ? isTestServer : null;
    if (!matches || pid === process.pid || owned.has(pid)) continue;
    if (terminate(pid, matches)) swept.push(pid);
  }
  return swept;
}
// 同步、可重复调用。注册在进程退出事件上，所以 main() 抛异常、被信号打断时也会走到
function cleanup() {
  const left = [];
  for (const [pid, matches] of owned) if (!terminate(pid, matches)) left.push(pid);
  owned.clear();
  return left;
}
// 正常收尾：先 TERM、等它们自己退出，还不走就 KILL，最后核对系统里没有残留
async function shutdown() {
  for (const [pid, matches] of owned) {
    if (matches(commandOf(pid))) { try { process.kill(pid, 'SIGTERM'); } catch { /* 已经退出 */ } }
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && [...owned].some(([pid, matches]) => matches(commandOf(pid)))) await sleep(50);
  const left = cleanup();
  const stray = sweep();
  if (left.length) problems.push('测试进程没收掉：' + left.join(' '));
  else console.log('测试进程已全部退出' + (stray.length ? '（顺带收掉了 ' + stray.join(' ') + '）' : ''));
}
process.on('exit', () => {
  const left = cleanup();
  if (left.length) console.error('测试进程没收掉（下次开跑会先清扫）：' + left.join(' '));
});
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(130));

// ──────────────── 最小 CDP 客户端 ────────────────

function connect(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = [];
    let nextId = 0;
    socket.onopen = () => resolve({
      send(method, params = {}, sessionId) {
        const id = ++nextId;
        return new Promise((done, fail) => {
          pending.set(id, { done, fail });
          socket.send(JSON.stringify({ id, method, params, sessionId }));
        });
      },
      on(fn) { listeners.push(fn); },
      close() { socket.close(); },
    });
    socket.onerror = () => reject(new Error('连不上 Chrome 的调试端口：' + url));
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (!entry) return;
        if (message.error) entry.fail(new Error(message.error.message));
        else entry.done(message.result);
        return;
      }
      for (const fn of listeners) fn(message);
    };
  });
}

// ──────────────── 测试骨架 ────────────────

const problems = [];
const steps = [];
let current = '';
function step(name) { current = name; steps.push({ name, status: 'running' }); }
function pass(note) { steps[steps.length - 1].status = 'passed'; steps[steps.length - 1].note = note || ''; console.log('✔ ' + current + (note ? ' — ' + note : '')); }
function fail(error) { steps[steps.length - 1].status = 'failed'; problems.push(current + '：' + error.message); console.log('✖ ' + current + ' — ' + error.message); }
function check(condition, message) { if (!condition) throw new Error(message); }
// run 在 main() 里包一层「失败时留现场」的逻辑
let run = async (name, fn) => { step(name); try { await fn(); } catch (error) { fail(error); } };

async function main() {
  const swept = sweep();
  if (swept.length) console.log('清扫上次留下的测试进程：' + swept.join('，'));
  mkdirSync(SHOTS, { recursive: true });
  rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });

  // 1. 启动器（真实轨迹目录，只读；--fixture 时换成隔离的数据目录，只看合成轨迹）
  if (ISOLATED_ZCODE) makeIsolatedZcodeDir(ISOLATED_ZCODE);
  const server = remember(spawn('python3', SERVER_ARGV, { stdio: ['ignore', 'pipe', 'pipe'] }), isTestServer);
  let url = '';
  await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('启动器 10 秒内没有就绪：' + buffer)), 10000);
    server.stdout.on('data', (chunk) => {
      buffer += chunk;
      const found = /打开：(\S+)/.exec(buffer);
      if (found) { url = found[1]; clearTimeout(timer); resolve(); }
    });
    server.stderr.on('data', (chunk) => { buffer += chunk; });
    server.on('exit', (code) => { clearTimeout(timer); reject(new Error('启动器提前退出（' + code + '）：' + buffer)); });
  });
  const sessions = await (await fetch(url.replace('/?token=', '/api/sessions?token='))).json();
  const roots = sessions.sessions.filter((item) => !item.parent);
  // --largest：挑最大的主会话文件（真实目录会被 ZCode 轮转，不能依赖某个具体文件名）
  let targetSession = wantedSession;
  if (!targetSession && FIXTURE) targetSession = 'fixture';
  if (!targetSession && process.argv.includes('--largest') && roots.length) {
    targetSession = roots.reduce((best, item) => (item.size > best.size ? item : best), roots[0]).name;
  }
  console.log('启动器就绪，轨迹文件 ' + sessions.sessions.length + ' 个（主会话 ' + roots.length + ' 个）' + (sessions.notes.length ? '，提示：' + sessions.notes.join('；') : ''));

  // 2. 无头 Chrome
  const chrome = remember(spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + PROFILE,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1440,900', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] }), isTestChrome);
  const wsUrl = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('Chrome 15 秒内没有开出调试端口：' + buffer.slice(-400))), 15000);
    chrome.stderr.on('data', (chunk) => {
      buffer += chunk;
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (found) { clearTimeout(timer); resolve(found[1]); }
    });
    chrome.on('exit', (code) => { clearTimeout(timer); reject(new Error('Chrome 提前退出（' + code + '）')); });
  });
  const cdp = await connect(wsUrl);
  const consoleIssues = [];
  cdp.on((message) => {
    let text = '';
    if (message.method === 'Runtime.exceptionThrown') {
      const detail = message.params.exceptionDetails;
      text = '未捕获异常：' + ((detail.exception && detail.exception.description) || detail.text);
    } else if (message.method === 'Runtime.consoleAPICalled' && ['error', 'warning', 'assert'].includes(message.params.type)) {
      text = message.params.type + ': ' + message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ');
    } else if (message.method === 'Log.entryAdded' && ['error', 'warning'].includes(message.params.entry.level)) {
      text = 'log: ' + message.params.entry.text + (message.params.entry.url ? ' @ ' + message.params.entry.url : '');
    }
    if (!text) return;
    consoleIssues.push({ step: current, text });
    console.log('  [页面] ' + String(text).split('\n').slice(0, 3).join(' ⏎ ').slice(0, 500));
  });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new Error('页面内求值出错：' + ((detail.exception && detail.exception.description) || detail.text) + ' ‹' + String(expression).slice(0, 200) + '›');
    }
    return result.result.value;
  }
  async function waitFor(expression, label, timeout = 60000) {
    const started = Date.now();
    for (;;) {
      if (await evaluate(expression)) return;
      if (Date.now() - started > timeout) throw new Error('等待超时：' + label);
      await sleep(100);
    }
  }
  async function viewport(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
  }
  async function shot(name) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, name + '.png'), Buffer.from(data, 'base64'));
    return name + '.png';
  }
  async function press(key, keyCode) {
    const base = { key, code: key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(120);
  }
  const count = (selector) => evaluate('document.querySelectorAll(' + JSON.stringify(selector) + ').length');
  // 索引完成的标志：进度条收起、顶栏不再写「加载中」、列表里有行。
  // 不拿「选中的那一行在 DOM 里」当标志——虚拟滚动下它可能还没渲染出来。
  const LOADED = 'document.getElementById("progress").hidden && !document.getElementById("top-meta").textContent.includes("加载中") && document.querySelectorAll("#calls .call").length > 0';
  // 当前选中的调用序号以深链为准
  const selectedCall = () => evaluate('Number(new URLSearchParams(location.hash.slice(1)).get("c"))');

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await viewport(1440, 900);
  // 出错时留一张现场截图 + 页面自述，方便定位是页面没跑起来还是哪一步断了
  let failureCount = 0;
  run = async (name, fn) => {
    step(name);
    try {
      await fn();
    } catch (error) {
      fail(error);
      failureCount += 1;
      const file = 'fail-' + String(failureCount).padStart(2, '0');
      try {
        await shot(file);
        const state = await evaluate('({ url: location.href.replace(/token=[^&]+/, "token=…"), ready: document.readyState, core: typeof globalThis.ZTraceCore, body: document.body.innerText.replace(/\\s+/g, " ").slice(0, 300) })');
        console.log('  [现场] ' + file + ' · ' + JSON.stringify(state));
      } catch (second) {
        console.log('  [现场] 截图也失败了：' + second.message);
      }
    }
  };
  await send('Page.navigate', { url });

  // 调试入口（只加载页面、不断言，用完即退出）：
  //   --probe "<表达式>"                  加载后求值一次并打印
  //   --zoom "x,y,宽,高@倍数" --out 名字   再截一块放大图到 docs/test/screens/zoom-<名字>.png
  const probe = argValue('--probe');
  const zoom = argValue('--zoom');
  if (probe || zoom) {
    if (argValue('--width')) await viewport(Number(argValue('--width')), Number(argValue('--height')) || 844);
    await waitFor('document.querySelectorAll(".session").length > 0 || document.querySelector("#sessions .notice")', '会话列表');
    if (targetSession) {
      await evaluate('(() => { const node = [...document.querySelectorAll("#sessions .session")].find((n) => n.dataset.key.includes(' + JSON.stringify(targetSession) + ')); if (node) node.click(); })()');
    }
    await sleep(Number(argValue('--wait')) || 2500);
    if (probe) {
      const value = await evaluate(probe);
      console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      await sleep(Number(argValue('--settle')) || 400); // 让求值里触发的重渲染落定
    }
    // --painted：在当前状态下（也就是 --probe 摆好的状态）跑一遍「实际绘制的文字重叠」检查并打印结果
    if (process.argv.includes('--painted')) {
      const value = await evaluate(readFileSync(join(HERE, 'painted-collision.page.js'), 'utf8'));
      console.log('绘制重叠检查：' + JSON.stringify(value));
    }
    if (zoom) {
      const [geometry, scale] = zoom.split('@');
      const [x, y, clipWidth, clipHeight] = geometry.split(',').map(Number);
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x, y, width: clipWidth, height: clipHeight, scale: Number(scale) || 2 } });
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(join(SHOTS, 'zoom-' + (argValue('--out') || 'region') + '.png'), Buffer.from(data, 'base64'));
      console.log('已截放大图 docs/test/screens/zoom-' + (argValue('--out') || 'region') + '.png');
    } else if (argValue('--out')) {
      // 不带 --zoom：整页截图，用来留调试现场
      mkdirSync(SHOTS, { recursive: true });
      console.log('已截整页图 docs/test/screens/' + await shot('probe-' + argValue('--out')));
    }
    cdp.close();
    await shutdown();
    if (!KEEP_PROFILE) rmSync(TMP, { recursive: true, force: true });
    return;
  }

  // ──────────────── 用例 ────────────────

  // 设计规范审计：在页面里直接求值一份审计脚本。审计脚本不在本仓库里，用 --audit-script 指定路径
  //   node tests/ui-smoke.mjs --audit --audit-script <审计脚本路径> [--session <片段>] [--largest | --fixture]
  // 审计脚本只会滚动 window，而本页是固定高度、各面板内部滚动的布局：所以自己把滚动容器依次停到几个位置各审一遍，
  // 再按「类别|规则|签名」去重合并（同一处缺陷在多个位置被量到只算一处）。还有 must-fix 时以非 0 退出。
  if (process.argv.includes('--audit')) {
    const auditScript = argValue('--audit-script').trim();
    if (!auditScript) throw new Error('--audit 需要用 --audit-script 指定审计脚本的路径');
    if (!existsSync(auditScript)) throw new Error('审计脚本不存在：' + auditScript);
    const auditSource = readFileSync(auditScript, 'utf8');
    // 与审计并排跑的「实际绘制文字重叠」检查（tests/painted-collision.page.js）：审计脚本量不到滚动容器裁剪，这个补上
    const paintedSource = readFileSync(join(HERE, 'painted-collision.page.js'), 'utf8');
    const painted = async (where) => {
      const value = await evaluate(paintedSource);
      return { ...where, ...value };
    };
    await waitFor('document.querySelectorAll(".session").length > 0', '会话列表');
    if (targetSession) {
      await evaluate('(() => { const node = [...document.querySelectorAll("#sessions .session")].find((n) => n.dataset.key.includes(' + JSON.stringify(targetSession) + ')); if (!node) throw new Error("会话列表里没有 " + ' + JSON.stringify(targetSession) + '); node.click(); })()');
    }
    await waitFor(LOADED, '会话索引完成', 180000);
    const clickTab = async (tab) => {
      await evaluate('(() => { const node = document.querySelector(".tab[data-tab=' + tab + ']"); if (!node) throw new Error("没有页签 " + ' + JSON.stringify(tab) + '); node.click(); })()');
      await sleep(300);
    };
      const setScroll = (selector, fraction) => evaluate('(() => { const node = document.querySelector(' + JSON.stringify(selector) + '); if (node) node.scrollTop = Math.round((node.scrollHeight - node.clientHeight) * ' + fraction + '); })()');
      const setExpanded = async (open) => {
      await evaluate('(() => { const node = [...document.querySelectorAll("button.chip-btn")].find((n) => n.textContent.includes(' + JSON.stringify(open ? '展开全部' : '折叠全部') + ')); if (!node) throw new Error("找不到展开/折叠全部按钮"); node.click(); })()');
      await sleep(500);
    };
    await waitFor('document.querySelector(".tab[data-tab=messages]")', '详情页签渲染', 120000); // 索引完成后，选中那次调用的记录还在读
    await clickTab('messages');
    await waitFor('document.querySelectorAll("#tab-panel .msg").length > 0', '选中调用的消息载入', 60000);

    const reports = [];
    const painteds = [];
    let slowest = { ms: 0 };
    const auditOnce = async (where) => {
      const started = Date.now();
      const result = await send('Runtime.evaluate', {
        expression: 'window.__designAuditFull = true; window.__designAuditSurface = "operate"; window.__designAuditPrescrolled = true;\n' + auditSource,
        awaitPromise: true,
        returnByValue: true,
      });
      const ms = Date.now() - started;
      if (ms > slowest.ms) slowest = { ms, ...where };
      if (result.exceptionDetails) throw new Error('审计脚本出错：' + ((result.exceptionDetails.exception && result.exceptionDetails.exception.description) || result.exceptionDetails.text));
      const value = result.result.value;
      reports.push({ ...where, url: value.url.replace(/token=[^&]+/, 'token=…'), viewport: value.viewport, prescrolled: value.prescrolled,
        mustFix: value.mustFix, advisory: value.advisory, unverifiedContrast: value.unverifiedContrast, ms });
      painteds.push(await painted(where));
      process.stdout.write('  审计 ' + reports.length + '：' + where.width + ' ' + where.theme + ' ' + where.tab + (where.call ? ' #' + where.call : '') + (where.expanded ? ' 全展开' : '') + (where.part ? ' ' + where.part : '') + ' @' + where.scroller + ' ' + where.scroll + ' … ' + ms + 'ms，未验对比度 ' + value.unverifiedContrast + '，绘制重叠 ' + painteds[painteds.length - 1].collisionCount + '\r');
    };
    const scrollThrough = async (scroller, stops, where) => {
      for (const fraction of stops) {
        await setScroll(scroller, fraction);
        await sleep(700); // 虚拟列表、懒渲染的 JSON 树要等落定
        await auditOnce({ ...where, scroller, scroll: fraction });
      }
      await setScroll(scroller, 0);
    };
    const TABS = ['messages', 'tools', 'request', 'response', 'meta', 'raw'];
    // 折着的内容不在屏幕上、审不到：每个页签除了默认状态，再把能展开的都展开审一遍
    const openJson = 'for (const n of document.querySelectorAll("#tab-panel .sec__head[aria-expanded=false]")) n.click(); for (const n of [...document.querySelectorAll("#tab-panel .json__toggle")].slice(0, 40)) n.click(); for (const n of [...document.querySelectorAll("#tab-panel button.json__more")].slice(0, 10)) n.click();';
    const OPEN_MORE = {
      messages: 'for (const n of document.querySelectorAll("#tab-panel .payload__head[aria-expanded=false]")) n.click(); for (const n of document.querySelectorAll("#tab-panel button.clamp__more")) n.click(); for (const n of document.querySelectorAll("#tab-panel .toolout .seg__btn[data-mode=raw]")) n.click();',
      tools: 'for (const n of [...document.querySelectorAll("#tab-panel .tool__head[aria-expanded=false]")].slice(0, 12)) n.click();',
      request: openJson,
      response: openJson,
      raw: 'for (const n of [...document.querySelectorAll("#tab-panel .json__toggle")].slice(0, 30)) n.click();',
    };
    // 合成轨迹里每样特殊状态都有（未知片段与 XSS 诱饵、缺口、断裂、出错、文件重置）：逐个选中审它们的专属呈现
    const specialCalls = FIXTURE ? [0, 4, 5, 6, 7] : [];
    const sessionKey = await evaluate('document.querySelector("#sessions .session[aria-selected=true]").dataset.key');
    const selectCall = async (index) => {
      await evaluate('location.hash = ' + JSON.stringify('#s=' + encodeURIComponent(sessionKey) + '&c=' + index));
      // 以详情标题里的序号为准：它是随新选中的调用重新渲染的，页签那一排可能是上一次留下的
      await waitFor('document.querySelector(".dhead__seq") && document.querySelector(".dhead__seq").textContent === ' + JSON.stringify(String(index + 1).padStart(3, '0')) + ' && document.querySelector(".tab[data-tab=messages]")', '选中第 ' + (index + 1) + ' 次调用', 60000);
      await clickTab('messages');
      await waitFor('document.querySelectorAll("#tab-panel .msg").length > 0', '第 ' + (index + 1) + ' 次调用的消息载入', 60000);
    };
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await viewport(width, height);
      for (const theme of ['light', 'dark']) {
        await evaluate('document.documentElement.dataset.theme = ' + JSON.stringify(theme));
        for (const tab of TABS) {
          await clickTab(tab);
          await scrollThrough('#detail', [0, 0.33, 0.66, 1], { width, theme, tab, expanded: false });
          // 消息页签默认是折叠的：用户真正要读的是展开后的正文，再展开全部审一遍
          if (tab === 'messages') {
            await setExpanded(true);
            await scrollThrough('#detail', [0, 0.25, 0.5, 0.75, 1], { width, theme, tab, expanded: true });
            await setExpanded(false);
          }
          if (OPEN_MORE[tab]) {
            await evaluate('(() => { ' + OPEN_MORE[tab] + ' })()');
            await sleep(700);
            await scrollThrough('#detail', [0, 0.5, 1], { width, theme, tab, expanded: true, part: 'opened' });
            if (tab === 'messages') await setExpanded(false);
            // 切走再切回，页签会重新构建，展开状态就清掉了（点当前页签不会重建）
            await clickTab(tab === 'raw' ? 'meta' : 'raw');
            await clickTab(tab);
          }
        }
        for (const index of specialCalls) {
          await selectCall(index);
          for (const tab of ['messages', 'response', 'meta']) {
            await clickTab(tab);
            await scrollThrough('#detail', [0, 0.5, 1], { width, theme, tab, call: index + 1 });
          }
        }
        if (specialCalls.length) await selectCall(0);
        // 浮层与空态：快捷键说明、「默认展开」弹层、筛选不出任何调用
        await clickTab('messages');
        await setScroll('#detail', 0);
        await evaluate('document.querySelector("#btn-help").click()');
        await sleep(500);
        await auditOnce({ width, theme, tab: 'messages', part: 'help', scroller: '#detail', scroll: 0 });
        await press('Escape', 27);
        await sleep(400);
        await evaluate('document.querySelector(".defaults > summary").click()');
        await sleep(500);
        await auditOnce({ width, theme, tab: 'messages', part: 'defaults', scroller: '#detail', scroll: 0 });
        await evaluate('document.querySelector(".defaults > summary").click()');
        const setFilter = (id, value) => evaluate('(() => { const box = document.getElementById(' + JSON.stringify(id) + '); box.value = ' + JSON.stringify(value) + '; box.dispatchEvent(new Event("change", { bubbles: true })); })()');
        await setFilter('filter-status', 'error');
        await setFilter('filter-source', 'compact');
        await sleep(500);
        await auditOnce({ width, theme, tab: 'messages', part: 'empty-calls', scroller: '#calls', scroll: 0 });
        await evaluate('(() => { const button = [...document.querySelectorAll("#calls-empty button")].find((n) => n.textContent.includes("清除筛选")); if (button) button.click(); })()');
        await sleep(400);
        // 时间线列表与会话栏（窄屏下是抽屉，要打开才画得出来）
        await scrollThrough('#calls', [0, 0.5, 1], { width, theme, tab: 'messages', part: 'calls' });
        if (width < 1100) await evaluate('document.querySelector("#toggle-sessions").click()');
        await scrollThrough('#sessions', [0, 1], { width, theme, tab: 'messages', part: 'sessions' });
        if (width < 1100) await evaluate('document.querySelector("#toggle-sessions").click()');
        await sleep(300);
      }
    }

    // 合并：同一签名在多个滚动位置被量到，取其中的最大次数
    const merged = new Map();
    for (const report of reports) {
      for (const kind of ['mustFix', 'advisory']) {
        for (const [key, group] of Object.entries(report[kind] || {})) {
          for (const item of group.items || []) {
            const [sig, message, ratio] = item;
            const id = kind + '|' + key + '|' + sig;
            const entry = merged.get(id) || { kind, key, sig, count: 0, message, ratio, seen: new Set() };
            entry.count = Math.max(entry.count, group.sigs[sig] || 1);
            entry.seen.add(report.width + '/' + report.theme + '/' + report.tab + (report.call ? '#' + report.call : '') + (report.expanded ? '！' : '') + (report.part ? '/' + report.part : ''));
            merged.set(id, entry);
          }
        }
      }
    }
    const hits = [...merged.values()].map((entry) => ({ ...entry, seen: [...entry.seen] }))
      .sort((a, b) => (a.kind !== b.kind ? (a.kind === 'mustFix' ? -1 : 1) : b.count - a.count || a.key.localeCompare(b.key) || a.sig.localeCompare(b.sig)));
    const byRule = new Map();
    for (const hit of hits) {
      const entry = byRule.get(hit.kind + hit.key) || { kind: hit.kind, key: hit.key, distinct: 0, count: 0, hits: [] };
      entry.distinct += 1;
      entry.count += hit.count;
      entry.hits.push(hit);
      byRule.set(hit.kind + hit.key, entry);
    }
    const rules = [...byRule.values()].sort((a, b) => (a.kind !== b.kind ? (a.kind === 'mustFix' ? -1 : 1) : b.count - a.count));
    const mustFixTotal = hits.filter((hit) => hit.kind === 'mustFix').reduce((sum, hit) => sum + hit.count, 0);
    const unverified = reports.reduce((sum, report) => sum + report.unverifiedContrast, 0);
    // 实际绘制的文字重叠：按「甲 × 乙」去重
    const paintedMap = new Map();
    for (const entry of painteds) {
      for (const item of entry.collisions || []) {
        const id = item.a + ' × ' + item.b;
        const found = paintedMap.get(id) || { ...item, seen: [] };
        found.seen.push(entry.width + '/' + entry.theme + '/' + entry.tab + (entry.call ? '#' + entry.call : '') + (entry.expanded ? '！' : '') + (entry.part ? '/' + entry.part : '') + '@' + entry.scroll);
        paintedMap.set(id, found);
      }
    }
    const paintedHits = [...paintedMap.values()];
    const paintedFragments = painteds.reduce((sum, entry) => sum + entry.fragments, 0);
    const paintedCovered = painteds.reduce((sum, entry) => sum + entry.covered, 0);
    mkdirSync(join(ROOT, 'docs', 'test'), { recursive: true });
    writeFileSync(join(ROOT, 'docs', 'test', FIXTURE ? 'design-audit-fixture.json' : 'design-audit.json'), JSON.stringify({
      generatedAt: new Date().toISOString(), tool: auditScript.replace(/^.*\/plugins\/cache\//, ''), surface: 'operate',
      note: '审计脚本只会滚动 window；本页是面板内滚动布局，所以每个页签把滚动容器停到若干位置各审一遍，再按 mustFix|规则|签名 去重，同一签名取最大次数。textCollision 一项含被滚动容器裁掉、或滚到粘性表头底下的文字（审计脚本不认滚动容器），以 paintedCollisions（只量实际绘制的文字）为准。',
      reports: reports.length, mustFixTotal, unverifiedContrastSum: unverified, slowest, rules,
      paintedCollisions: { measured: painteds.length, fragments: paintedFragments, coveredFragments: paintedCovered, distinct: paintedHits.length, hits: paintedHits },
      painteds: painteds.map((entry) => ({ where: [entry.width, entry.theme, entry.tab, entry.expanded, entry.part, entry.scroller, entry.scroll].join(' '), fragments: entry.fragments, clipped: entry.clipped, covered: entry.covered, collisionCount: entry.collisionCount })),
      reportsDetail: reports,
    }, null, 2) + '\n');
    console.log('\n设计审计（design skill audit-page.js，surface=operate）：' + reports.length + ' 份报告（最慢一份 ' + slowest.ms + 'ms），已写入 docs/test/design-audit.json');
    console.log('  must-fix 合计 ' + mustFixTotal + ' 处；未能验证对比度的文字累计 ' + unverified + ' 处（滚出视口的文字量不到，已按多位置扫描兜底）');
    for (const rule of rules) {
      console.log('  [' + rule.kind + '] ' + rule.key + '：' + rule.distinct + ' 处 / ' + rule.count + ' 次');
      for (const hit of rule.hits.slice(0, 6)) console.log('      ' + String(hit.message).slice(0, 200) + '  ← ' + hit.seen.slice(0, 4).join(' '));
      if (rule.hits.length > 6) console.log('      … 另 ' + (rule.hits.length - 6) + ' 处');
    }
    console.log('  实际绘制的文字重叠（' + painteds.length + ' 个位置，共量到 ' + paintedFragments + ' 行绘制中的文字，其中 ' + paintedCovered + ' 行被粘性表头等盖住）：' + paintedHits.length + ' 处');
    for (const hit of paintedHits) console.log('      ' + hit.a + ' × ' + hit.b + '  重叠区 ' + hit.rect + '  最上层 ' + hit.top + (hit.partial ? '（部分被盖）' : '') + '  ← ' + hit.seen.slice(0, 3).join(' '));
    cdp.close();
    await shutdown();
    if (!KEEP_PROFILE) rmSync(TMP, { recursive: true, force: true });
    process.exit(mustFixTotal > 0 || paintedHits.length > 0 ? 1 : 0);
  }

  await run('加载：会话列表 → 打开' + (targetSession ? ' ' + targetSession.slice(0, 34) : '默认会话') + ' → 调用数 = 完整的 model_io 行数', async () => {
    await waitFor('document.querySelectorAll(".session").length > 0', '会话列表');
    if (targetSession) {
      await evaluate('(() => { const node = [...document.querySelectorAll("#sessions .session")].find((n) => n.dataset.key.includes(' + JSON.stringify(targetSession) + ')); if (!node) throw new Error("会话列表里没有 " + ' + JSON.stringify(targetSession) + '); node.click(); })()');
    }
    const started = Date.now();
    await waitFor(LOADED, '会话索引完成', 180000);
    await waitFor('document.querySelectorAll("#tab-panel .msg").length > 0', '选中调用的消息载入', 60000); // 索引完成时选中那次的记录还在读
    const elapsed = Date.now() - started;
    const info = await evaluate('({ sessions: document.querySelectorAll(".session").length, key: document.querySelector("#sessions .session[aria-selected=true]").dataset.key, selected: Number(new URLSearchParams(location.hash.slice(1)).get("c")), sessionCount: document.querySelector("#sessions .session[aria-selected=true] .session__count").textContent, meta: document.getElementById("top-meta").textContent, title: document.getElementById("top-title").textContent, rows: document.querySelectorAll("#calls .call").length, messages: document.querySelectorAll("#tab-panel .msg").length, firstStates: [...document.querySelectorAll("#tab-panel .msg__head")].slice(0, 6).map((n) => n.getAttribute("aria-expanded")).join(","), hash: location.hash })');
    check(info.sessions === sessions.sessions.length, '会话数不一致：' + info.sessions);
    check(Number.isInteger(info.selected) && info.selected >= 0, '没有选中任何调用');
    check(info.messages > 0, '消息页签没有渲染任何消息');
    check(info.hash.startsWith('#s='), '深链没有生成：' + info.hash);
    check(info.sessionCount.startsWith(info.meta.split(' 次调用')[0] + ' 次调用'), '会话栏里的调用数没跟上：' + info.sessionCount + ' vs ' + info.meta);
    // 样式真生效了（曾经一个多余的 `{` 让后面几百条规则全失效，页面却不报任何错）
    const css = await evaluate('({ head: getComputedStyle(document.querySelector(".dhead__top")).display, meta: getComputedStyle(document.querySelector(".dhead__meta")).display, msg: getComputedStyle(document.querySelector(".msg__head")).display, call: getComputedStyle(document.querySelector(".call")).position, overflow: ["detail", "sessions-body", "calls"].map((id) => { const node = document.getElementById(id); return id + ":" + (node.scrollWidth - node.clientWidth); }).join(" ") })');
    check(css.head === 'flex' && css.meta === 'flex' && css.msg === 'grid' && css.call === 'absolute', '关键布局样式没生效：' + JSON.stringify(css));
    check(!/:([1-9]\d*)/.test(css.overflow), '有面板出现横向溢出：' + css.overflow);
    // 详情区里脚本创建的图标要真的画出来（曾因 createElement('svg') 落在 HTML 命名空间而全部隐形）
    const icons = await evaluate('(() => { const uses = [...document.querySelectorAll("#tab-panel svg.icon use")]; const bad = uses.filter((u) => typeof u.getBBox !== "function" || u.getBBox().width === 0).length; return { total: uses.length, bad }; })()');
    check(icons.total > 0 && icons.bad === 0, '详情区的 SVG 图标没有绘制出来：共 ' + icons.total + ' 个，失效 ' + icons.bad + ' 个');
    // 这条就是「分块偏移 bug」的回归检查：界面数出来的调用必须等于文件里完整的 model_io 行数
    // （坏行、不是 model_io 的行不算调用；末行没写完也不算——合成轨迹里这三种都有）
    // 按字节读：真实文件会超过 Node 单个字符串的上限（约 512MB），不能整个转成字符串
    const file = readFileSync(info.key.replace(':', '/'));
    let calls = 0;
    if (file.length < 64 * 1024 * 1024) {
      const text = file.toString('utf8');
      const end = text.lastIndexOf('\n');
      for (const line of end === -1 ? [] : text.slice(0, end).split('\n')) {
        try { if (JSON.parse(line).type === 'model_io') calls += 1; } catch { /* 坏行 */ }
      }
    } else {
      // 大文件只数以换行结尾的完整的行：真实轨迹里每个完整的行都是一条 model_io 记录（golden-local 校验过）
      for (let i = 0; i < file.length; i += 1) if (file[i] === 10) calls += 1;
    }
    const lines = calls;
    const shown = Number((/([\d,]+) 次调用/.exec(info.meta) || [])[1]?.replace(/,/g, ''));
    check(shown === calls, '界面显示 ' + shown + ' 次调用，文件里完整的 model_io 行有 ' + calls + ' 行（共 ' + lines + ' 行）');
    check(info.rows < calls || calls < 40, '虚拟滚动没有生效：渲染了 ' + info.rows + ' 行');
    // 滚到底：最后一行的序号应是调用总数
    await evaluate('document.getElementById("calls").scrollTop = document.getElementById("calls").scrollHeight');
    await sleep(200);
    const lastSeq = await evaluate('[...document.querySelectorAll("#calls .call")].pop().querySelector(".call__seq").textContent');
    check(Number(lastSeq) === calls, '滚到底后最后一行是 ' + lastSeq + '，应为 ' + calls);
    await evaluate('document.getElementById("calls").scrollTop = 0');
    await sleep(150);
    // 页面跟随系统外观，文件名按实际主题记
    await shot('01-overview-1440-' + (await evaluate('document.documentElement.dataset.theme')));
    pass(lines + ' 行，索引 ' + elapsed + ' ms，首屏渲染 ' + info.rows + ' 行；首 6 条消息展开态 ' + info.firstStates);
  });

  const TABS = ['tools', 'request', 'response', 'meta', 'raw', 'messages'];
  for (const id of TABS) {
    await run('页签：' + id, async () => {
      await evaluate('document.querySelector(".tab[data-tab=\'' + id + '\']").click()');
      await waitFor('!!document.getElementById("tab-panel")', '面板');
      await sleep(200);
      const info = await evaluate('({ selected: document.querySelector(".tab[aria-selected=true]").dataset.tab, sections: document.querySelectorAll("#tab-panel .sec").length, jsonRows: document.querySelectorAll("#tab-panel .json__row").length, msgs: document.querySelectorAll("#tab-panel .msg").length, text: document.getElementById("tab-panel").textContent.slice(0, 80) })');
      check(info.selected === id, '选中的页签不对：' + info.selected);
      await shot('02-tab-' + id);
      pass('分区 ' + info.sections + '，JSON 行 ' + info.jsonRows + '，消息 ' + info.msgs);
    });
  }

  await run('JSON 树：展开一层再看「显示更多」', async () => {
    await evaluate('document.querySelector(".tab[data-tab=\'raw\']").click()');
    await waitFor('document.querySelectorAll("#tab-panel .json__toggle").length > 1', 'JSON 树');
    const before = await count('#tab-panel .json__row');
    await evaluate('document.querySelector("#tab-panel .json__children > .json__node > .json__row > .json__toggle").click()');
    await sleep(150);
    const after = await count('#tab-panel .json__row');
    check(after > before, '展开后 JSON 行数没有增加');
    const more = await evaluate('(() => { const b = document.querySelector("#tab-panel .json__more"); return b ? b.textContent : ""; })()');
    if (more) {
      await evaluate('document.querySelector("#tab-panel .json__more").click()');
      await sleep(150);
    }
    await evaluate('document.getElementById("detail").scrollTop = 0');
    await shot('03-json-tree-expanded');
    pass('行数 ' + before + ' → ' + after + (more ? '，' + more : ''));
  });

  await run('消息：角色筛选、仅看新增、搜索、全部展开/折叠', async () => {
    await evaluate('document.querySelector(".tab[data-tab=\'messages\']").click(); document.getElementById("detail").scrollTop = 0');
    await waitFor('document.querySelectorAll("#tab-panel .msg").length > 0', '消息');
    const total = await count('#tab-panel .msg');
    const chips = await evaluate('[...document.querySelectorAll("#tab-panel .chip")].map((n) => n.textContent + "=" + n.getAttribute("aria-pressed"))');
    const firstMessageOpen = await evaluate('document.querySelector("#tab-panel .msg__head").getAttribute("aria-expanded")');
    // 点第一个角色 chip 把那一类滤掉。列表每次只渲染前 60 条，滤掉开头的以后后面的会补上来，
    // 所以不能比 DOM 里的总数，要看「这一类的消息一条都不剩」
    const firstRole = await evaluate('document.querySelector("#tab-panel .chip").dataset.dot');
    await evaluate('document.querySelector("#tab-panel .chip").click()');
    await sleep(150);
    const left = await count('#tab-panel .msg[data-role="' + firstRole + '"]');
    check(left === 0, '点掉 ' + firstRole + ' 的 chip 后列表里还有 ' + left + ' 条这一类消息');
    const pressed = await evaluate('document.querySelector("#tab-panel .chip").getAttribute("aria-pressed")');
    check(pressed === 'false', 'chip 的选中态没有变化');
    await shot('04-messages-role-filtered');
    await evaluate('document.querySelector("#tab-panel .chip").click()');
    await sleep(150);
    check((await count('#tab-panel .msg[data-role="' + firstRole + '"]')) > 0, '再点一次 chip 后 ' + firstRole + ' 的消息没有回来');
    // 仅看新增
    const onlyNew = await evaluate('(() => { const box = document.querySelector("#tab-panel .check input"); if (box.disabled) return "disabled"; box.click(); return "on"; })()');
    if (onlyNew === 'on') {
      await sleep(150);
      const fresh = await count('#tab-panel .msg');
      check(fresh <= total, '「仅看新增」后消息数反而变多');
      await shot('05-messages-only-new');
      await evaluate('document.querySelector("#tab-panel .check input").click()');
      await sleep(150);
    }
    // 搜索：取首条消息里的一段原文当关键词（保证有命中），聚焦后用真实输入事件
    const needle = await evaluate('(() => { const text = document.querySelector("#tab-panel .msg__preview").textContent.trim(); return text.length > 12 ? text.slice(3, 9) : text.slice(0, 1); })()');
    await evaluate('document.querySelector("#tab-panel input[type=search]").focus()');
    await send('Input.insertText', { text: needle });
    await sleep(300);
    const searched = await evaluate('({ msgs: document.querySelectorAll("#tab-panel .msg").length, marks: document.querySelectorAll("#tab-panel mark").length, focused: document.activeElement && document.activeElement.type, counter: [...document.querySelectorAll("#tab-panel .toolbar__label")].map((n) => n.textContent).join(" | ") })');
    check(searched.marks > 0, '搜索后没有高亮');
    check(searched.focused === 'search', '搜索后输入框失焦了');
    await shot('06-messages-search');
    await press('Enter', 13);
    const counterAfterEnter = await evaluate('[...document.querySelectorAll("#tab-panel .toolbar__label")].map((n) => n.textContent).join(" | ")');
    await evaluate('document.querySelector("#tab-panel input[type=search]").value = ""; document.querySelector("#tab-panel input[type=search]").dispatchEvent(new Event("input", { bubbles: true }))');
    await sleep(200);
    check((await evaluate('document.querySelectorAll("#tab-panel mark").length')) === 0, '清空搜索后仍有高亮');
    // 全部折叠 / 展开
    await evaluate('[...document.querySelectorAll("#tab-panel button")].find((n) => n.textContent.includes("折叠全部")).click()');
    await sleep(150);
    const collapsed = await evaluate('[...document.querySelectorAll("#tab-panel .msg__head")].every((n) => n.getAttribute("aria-expanded") === "false")');
    check(collapsed, '「折叠全部」后仍有展开的消息');
    await shot('07-messages-all-collapsed');
    await evaluate('[...document.querySelectorAll("#tab-panel button")].find((n) => n.textContent.includes("展开全部")).click()');
    await sleep(300);
    const expanded = await evaluate('[...document.querySelectorAll("#tab-panel .msg__head")].every((n) => n.getAttribute("aria-expanded") === "true")');
    check(expanded, '「展开全部」后仍有折叠的消息');
    pass('chip：' + chips.join(' / ') + '；首屏消息 ' + total + '；首条默认' + (firstMessageOpen === 'true' ? '展开' : '折叠') + '；搜索「' + needle + '」' + JSON.stringify(searched) + ' → Enter 后 "' + counterAfterEnter + '"；仅看新增 ' + onlyNew);
  });

  await run('消息：单条点开、长文展开全文、工具调用卡片、工具输出切换原文', async () => {
    const found = await evaluate(`(() => {
      const head = [...document.querySelectorAll("#tab-panel .msg__head")].find((n) => n.getAttribute("aria-expanded") === "false");
      if (!head) return "none-collapsed";
      head.click();
      return head.getAttribute("aria-expanded");
    })()`);
    await sleep(200);
    const more = await evaluate('(() => { const b = document.querySelector("#tab-panel .clamp__more"); if (!b) return "none"; b.click(); return b.textContent; })()');
    await sleep(150);
    const payload = await evaluate('(() => { const h = document.querySelector("#tab-panel .payload__head"); if (!h) return "none"; const before = h.getAttribute("aria-expanded"); h.click(); return before + "→" + h.getAttribute("aria-expanded"); })()');
    await sleep(150);
    const seg = await evaluate('(() => { const b = [...document.querySelectorAll("#tab-panel .toolout .seg__btn")].find((n) => n.dataset.mode === "raw"); if (!b) return "none"; b.click(); return document.querySelector("#tab-panel .toolout__body pre") ? "raw-shown" : "no-pre"; })()');
    await evaluate('document.getElementById("detail").scrollTop = 0');
    await shot('08-messages-expanded-detail');
    pass('单条点击 → ' + found + '；长文按钮 → ' + more + '；工具调用卡片 ' + payload + '；工具输出原文 ' + seg);
  });

  await run('「默认展开」弹层：打开、取消一个角色、恢复', async () => {
    await evaluate('document.querySelector("#tab-panel .defaults summary").click()');
    await sleep(150);
    check(await evaluate('document.querySelector("#tab-panel .defaults").open'), '弹层没有打开');
    await shot('09-defaults-popover');
    const boxes = await evaluate('[...document.querySelectorAll("#tab-panel .defaults__panel input[type=checkbox]")].length');
    await evaluate('document.querySelector("#tab-panel .defaults__panel input[type=checkbox]").click()');
    await sleep(250);
    const stateAfter = await evaluate('({ open: !!document.querySelector("#tab-panel .defaults[open]"), prefs: localStorage.getItem("ztrace:prefs") })');
    // 点页面别处应关闭弹层
    await evaluate('document.querySelector("#tab-panel .defaults summary").click()');
    await sleep(100);
    await evaluate('document.querySelector("#top-title").click()');
    await sleep(100);
    const closed = await evaluate('!document.querySelector("#tab-panel .defaults[open]")');
    // 恢复默认：四个角色都默认展开
    await evaluate(`(() => { const saved = JSON.parse(localStorage.getItem("ztrace:prefs")); saved.expandRoles = { system: true, user: true, assistant: true, tool: true }; saved.longCollapsed = true; localStorage.setItem("ztrace:prefs", JSON.stringify(saved)); })()`);
    check(closed, '点弹层外面没有关闭');
    pass('复选框 ' + boxes + ' 个；改后偏好 ' + stateAfter.prefs);
  });

  await run('时间线：筛选来源、状态、清除筛选', async () => {
    const total = await evaluate('document.querySelector("#calls-canvas").style.height');
    const setFilter = (id, value) => evaluate('(() => { const box = document.getElementById(' + JSON.stringify(id) + '); box.value = ' + JSON.stringify(value) + '; box.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await setFilter('filter-source', 'compact');
    await sleep(200);
    const compact = await evaluate('({ height: document.querySelector("#calls-canvas").style.height, kinds: [...new Set([...document.querySelectorAll("#calls .call")].map((n) => n.dataset.kind))] })');
    check(compact.kinds.every((kind) => kind === 'compact'), '来源筛选后仍有别的来源：' + compact.kinds);
    await setFilter('filter-source', 'all');
    await sleep(150);
    await setFilter('filter-status', 'error');
    await sleep(200);
    const errors = await evaluate('({ height: document.querySelector("#calls-canvas").style.height, empty: !!document.querySelector("#calls-empty .empty"), text: document.getElementById("calls-empty").textContent.slice(0, 40) })');
    await shot('10-timeline-filter-error');
    // 空态里有「清除筛选」按钮；有结果时直接把控件改回去
    await evaluate('(() => { const button = [...document.querySelectorAll("#calls-empty button")].find((n) => n.textContent.includes("清除筛选")); if (button) button.click(); })()');
    await setFilter('filter-status', 'all');
    await sleep(250);
    check((await evaluate('document.querySelector("#calls-canvas").style.height')) === total, '清除筛选后没有恢复全部调用');
    pass('总高度 ' + total + '；compact ' + compact.height + '（' + compact.kinds.join(',') + '）；error ' + errors.height + ' ' + errors.text.replace(/\s+/g, ' '));
  });

  await run('主题：跟随系统外观（prefers-color-scheme 变化）', async () => {
    // 前提：本步骤之前没有任何手动切主题的操作（prefs.theme 为空才跟随系统）
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await waitFor('document.documentElement.dataset.theme === "light"', '系统切到浅色后页面跟随', 5000);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await waitFor('document.documentElement.dataset.theme === "dark"', '系统切到深色后页面跟随', 5000);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await waitFor('document.documentElement.dataset.theme === "light"', '恢复浅色后页面跟随', 5000);
    pass('模拟系统三次切换 prefers-color-scheme，页面 data-theme 均跟随');
  });

  await run('主题：T 键三态循环（跟随 → 浅色 → 深色 → 跟随），手动档不跟随系统', async () => {
    const readThemeButton = () => evaluate('(() => { const button = document.getElementById("btn-theme"); return { pressed: button.getAttribute("aria-pressed"), icon: button.querySelector("use").getAttribute("href"), theme: document.documentElement.dataset.theme, label: button.getAttribute("aria-label") }; })()');
    await press('t', 84);
    await sleep(200);
    const light = await readThemeButton();
    check(light.pressed === 'false' && light.icon === '#i-sun' && light.theme === 'light', '第一次 T 应为手动浅色：' + JSON.stringify(light));
    await press('t', 84);
    await sleep(200);
    const dark = await readThemeButton();
    check(dark.pressed === 'false' && dark.icon === '#i-moon' && dark.theme === 'dark', '第二次 T 应为手动深色：' + JSON.stringify(dark));
    // 手动深色下模拟系统切到浅色：不得跟随
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await sleep(400);
    const stillDark = await readThemeButton();
    check(stillDark.theme === 'dark' && stillDark.icon === '#i-moon', '手动深色不应跟随系统：' + JSON.stringify(stillDark));
    await press('t', 84);
    await sleep(200);
    const back = await readThemeButton();
    check(back.pressed === 'true' && back.icon === '#i-auto', '第三次 T 应回到跟随档（按钮高亮 + 自动图标）：' + JSON.stringify(back));
    check(back.theme === 'light', '回到跟随档后应按模拟的系统浅色呈现：' + JSON.stringify(back));
    pass('三态循环 ✓ 手动深色固定 ✓ 回到跟随后按系统呈现（图标 ' + [light.icon, dark.icon, back.icon].join('→') + '）');
  });

  // 全文检索的断言绑定合成数据的文案与行数（12 次调用、提示词正文里的特定词），放 FIXTURE 分支跑

  await run('键盘：↑ ↓ 切换调用、N 仅看新增、E / Shift+E、[ ] 栏位、T 主题、? 帮助、Esc', async () => {
    await evaluate('document.activeElement && document.activeElement.blur()');
    // 选中的是第 1 次调用时先往下走一格，保证 ↑ 有地方可回
    let before = await selectedCall();
    if (before === 0) {
      await press('ArrowDown', 40);
      await waitFor(LOADED, '切换后的调用载入');
      before = await selectedCall();
    }
    await press('ArrowUp', 38);
    await waitFor(LOADED, '切换后的调用载入');
    const up = await selectedCall();
    await press('ArrowDown', 40);
    await waitFor(LOADED, '切换后的调用载入');
    const down = await selectedCall();
    check(Number(up) === Number(before) - 1 && Number(down) === Number(before), '↑ ↓ 没有切换调用：' + before + ' → ' + up + ' → ' + down);
    await press('n', 78);
    await sleep(200);
    const onlyNewTab = await evaluate('({ tab: document.querySelector(".tab[aria-selected]").dataset.tab, checked: document.querySelector("#tab-panel .check input").checked })');
    check(onlyNewTab.tab === 'messages' && onlyNewTab.checked, 'N 没有打开「仅看新增」');
    await press('n', 78);
    await press('E', 69);
    await sleep(150);
    check(await evaluate('[...document.querySelectorAll("#tab-panel .msg__head")].every((n) => n.getAttribute("aria-expanded") === "false")'), 'Shift+E 没有全部折叠');
    await press('e', 69);
    await sleep(300);
    await press('[', 219);
    const sessionsHidden = await evaluate('document.getElementById("pane-sessions").classList.contains("is-collapsed")');
    await press('[', 219);
    await press(']', 221);
    const timelineHidden = await evaluate('document.getElementById("pane-timeline").classList.contains("is-collapsed")');
    await shot('11-timeline-collapsed');
    await press(']', 221);
    const focusBeforeTheme = await evaluate('({ tag: document.activeElement && document.activeElement.tagName, id: document.activeElement && document.activeElement.id, before: document.documentElement.dataset.theme })');
    await press('t', 84);
    // 此时主题处于跟随档（三态用例结束态），T 的第一站是手动浅色
    const theme = await evaluate('document.documentElement.dataset.theme');
    const themeLabel = await evaluate('document.getElementById("btn-theme").getAttribute("aria-label")');
    check(theme === 'light' && (themeLabel || '').includes('浅色'), 'T（跟随档之后）应切到手动浅色：主题 ' + theme + '，按钮「' + themeLabel + '」');
    await evaluate('document.querySelector(".tab[data-tab=\'messages\']").click(); document.getElementById("detail").scrollTop = 0');
    await sleep(250);
    await shot('12-overview-1440-' + theme);
    await press('t', 84);
    await press('?', 191);
    await sleep(200);
    check(await evaluate('document.getElementById("help").open'), '? 没有打开帮助');
    await shot('13-help-dialog');
    await press('Escape', 27);
    await sleep(150);
    check(!(await evaluate('document.getElementById("help").open')), 'Esc 没有关闭帮助');
    check(sessionsHidden && timelineHidden, '[ ] 没有切换栏位显示');
    pass('调用 ' + before + ' → ↑ ' + up + ' → ↓ ' + down + '；主题 ' + focusBeforeTheme.before + ' → ' + theme);
  });

  await run('响应式：1024 / 768 / 390 宽', async () => {
    const layout = [];
    for (const [width, height] of [[1024, 768], [768, 1024], [390, 844]]) {
      await viewport(width, height);
      await sleep(300);
      const overflow = await evaluate(`(() => {
        const box = (selector) => { const node = document.querySelector(selector); return node ? node.scrollWidth - node.clientWidth : null; };
        const rect = (selector) => { const node = document.querySelector(selector); if (!node || !node.offsetParent) return null; const r = node.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.width)]; };
        // 找出撑宽详情区的元素：右边界越过面板右边的，按超出量排序
        const offenders = (selector) => {
          const pane = document.querySelector(selector);
          if (!pane || pane.scrollWidth <= pane.clientWidth + 1) return [];
          const edge = pane.getBoundingClientRect().right;
          return [...pane.querySelectorAll('*')]
            .map((node) => { const r = node.getBoundingClientRect(); return { el: node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.split(' ').join('.') : ''), over: Math.round(r.right - edge), width: Math.round(r.width), text: (node.textContent || '').trim().slice(0, 40) }; })
            .filter((item) => item.over > 1 && item.width < 4000)
            .sort((a, b) => b.over - a.over).slice(0, 4);
        };
        return {
          doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          sessionsBody: box('#sessions-body'), timeline: box('#pane-timeline'), calls: box('#calls'), detail: box('#detail'),
          detailOffenders: offenders('#detail'), timelineOffenders: offenders('#pane-timeline'), sessionsOffenders: offenders('#sessions-body'),
          sessionMain: rect('.session__main'), sessionKind: rect('.session__kind'), firstRow: rect('.call'),
        };
      })()`);
      layout.push({ width, ...overflow });
      await shot('14-viewport-' + width);
      check(overflow.doc <= 0, width + ' 宽下整页出现横向滚动');
      check(Object.entries(overflow).filter(([key]) => ['sessionsBody', 'timeline', 'calls', 'detail'].includes(key)).every(([, value]) => value === null || value <= 1), width + ' 宽下有面板出现横向滚动：' + JSON.stringify(overflow));
      if (width <= 860) {
        // 窄屏：选中调用会进入详情全屏，返回按钮回到上下分栏。
        // 先用 hash 定位第 0 次（普通调用），再按一次方向键——窄屏下只有键盘/点击会切换到详情视图，
        // 而方向键选中的行可能是特殊行（详情没有页签），落在 0→1 上两次都是普通调用
        await evaluate('document.activeElement && document.activeElement.blur()');
        const currentKey = await evaluate('document.querySelector("#sessions .session[aria-selected=true]").dataset.key');
        await evaluate('location.hash = ' + JSON.stringify('#s=' + encodeURIComponent(currentKey) + '&c=0'));
        await sleep(250);
        await press('ArrowDown', 40);
        await sleep(250);
        check(await evaluate('document.getElementById("app").dataset.view') === 'detail', width + ' 宽下选中调用后没有进入详情视图');
        await waitFor('!!document.querySelector(".tab[data-tab=\'messages\']")', '详情页签出现', 10000);
        await evaluate('document.querySelector(".tab[data-tab=\'messages\']").click(); document.getElementById("detail").scrollTop = 0');
        await sleep(200);
        await shot('15-viewport-' + width + '-detail');
        await evaluate('document.querySelector(".btn-back").click()');
        await sleep(200);
        check(await evaluate('document.getElementById("app").dataset.view') === 'split', width + ' 宽下返回按钮没有回到列表');
      }
    }
    await viewport(1440, 900);
    await sleep(300);
    pass('三档宽度均已截图；布局 ' + JSON.stringify(layout));
  });

  await run('切换会话：选列表里最后一个（最旧的主会话）', async () => {
    if (roots.length < 2) {
      // 隔离数据目录里只有合成会话一个主会话，「选最后一个」选中的就是当前会话，无从切换
      steps[steps.length - 1].status = 'skipped';
      console.log('－ 主会话只有 ' + roots.length + ' 个（数据目录是隔离的），跳过切换用例');
      return;
    }
    const before = await evaluate('document.getElementById("top-title").textContent');
    const target = await evaluate('(() => { const list = [...document.querySelectorAll("#sessions .session:not(.session--child)")]; const last = list[list.length - 1]; last.click(); return last.getAttribute("aria-label"); })()');
    await sleep(300);
    await waitFor(LOADED, '切换后的会话索引完成', 180000);
    const after = await evaluate('({ title: document.getElementById("top-title").textContent, meta: document.getElementById("top-meta").textContent, sessionsShown: document.querySelectorAll("#sessions .session[aria-selected=true]").length, key: document.querySelector("#sessions .session[aria-selected=true]").dataset.key })');
    const selectedIndex = await selectedCall();
    check(after.sessionsShown === 1, '会话栏选中项不是恰好一个');
    check(after.title !== before || /no-session|model-io/.test(after.title), '标题没有变化：' + after.title);
    // 新会话的调用数同样要等于文件行数
    const bytes = readFileSync(after.key.replace(':', '/'));
    let lines = 0;
    for (let i = 0; i < bytes.length; i += 1) if (bytes[i] === 10) lines += 1;
    check(Number((/([\d,]+) 次调用/.exec(after.meta) || [])[1]?.replace(/,/g, '')) === lines, '切换后界面调用数与文件行数不一致（文件 ' + lines + ' 行）');
    check(selectedIndex === lines - 1, '新会话应默认选中最后一次调用，实际 #' + selectedIndex);
    await evaluate('document.getElementById("detail").scrollTop = 0');
    await shot('16-other-session');
    pass(before + ' → ' + after.title + '（' + after.meta + '，' + lines + ' 行，选中 #' + selectedIndex + '）');
  });

  // ──────────────── 合成轨迹专有：真实数据里未必存在的状态 ────────────────

  if (FIXTURE) {
    await evaluate('(() => { const node = [...document.querySelectorAll("#sessions .session")].find((n) => n.dataset.key.includes("fixture")); node.click(); })()');
    await waitFor(LOADED, '合成轨迹索引完成', 60000);

    await run('筛选调用：全文检索消息与提示词正文', async () => {
      const typeFilter = (value) => evaluate('(() => { const box = document.getElementById("filter-text"); box.value = ' + JSON.stringify(value) + '; box.dispatchEvent(new Event("input", { bubbles: true })); })()');
      // 「demo coding assistant」只出现在合成数据的系统提示词正文里，行级元数据（摘要/来源/ID/模型/工具名）搜不到
      await typeFilter('demo coding assistant');
      await waitFor('document.querySelectorAll("#calls .call").length === 12 && document.getElementById("fulltext-status").textContent.includes("正文命中")', '全文扫描完成且全部命中', 30000);
      const full = await evaluate('({ rows: document.querySelectorAll("#calls .call").length, status: document.getElementById("fulltext-status").textContent })');
      check(full.rows === 12, '提示词正文应命中全部 12 次调用：' + JSON.stringify(full));
      await shot('f08-fulltext-system');
      // 超长不换行串的 q 序列在响应预览的截断范围之外，只有第 1 次调用的正文里有
      await typeFilter('qqqqqqqqqqqq');
      await waitFor('document.querySelectorAll("#calls .call").length === 1 && document.getElementById("fulltext-status").textContent.includes("正文命中 1")', '长 q 串只命中第 1 次调用', 30000);
      const only = await evaluate('({ rows: document.querySelectorAll("#calls .call").length, first: (document.querySelector("#calls .call") || {}).dataset ? document.querySelector("#calls .call").dataset.i : "" })');
      check(String(only.first) === '0', '长 q 串应只命中第 1 次调用：' + JSON.stringify(only));
      await typeFilter('');
      await waitFor('document.querySelectorAll("#calls .call").length === 12 && document.getElementById("fulltext-status").hidden', '清空筛选恢复 12 行且状态消失', 10000);
      pass('系统提示词 ' + full.status + '；长 q 串 1/12（调用 #0）；清空恢复');
    });

    await run('调用内搜索：上 / 下箭头滚动定位到当前匹配并高亮', async () => {
      // 「先读文件」出现在 assistant 消息的文本正文里（每条 assistant 一处），mark 高亮与导航都有明确的落点；
      // 匹配落在 tool-call JSON 里的场景（无 mark）由消息级 msg--current 标记兜底
      await evaluate('(() => { const el = document.querySelector("#tab-panel input[type=search]"); el.value = "先读文件"; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
      await sleep(400);
      await evaluate('(() => { const el = document.getElementById("detail"); el.scrollTop = el.scrollHeight; })()');
      await sleep(200);
      const before = await evaluate('Math.round(document.getElementById("detail").scrollTop)');
      const clickNext = () => evaluate('(() => { const b = [...document.querySelectorAll("#tab-panel button")].find((x) => (x.getAttribute("aria-label") || "").includes("下一个匹配")); if (!b) throw new Error("找不到「下一个匹配」按钮"); b.click(); })()');
      await clickNext();
      await sleep(450);
      const first = await evaluate('(() => { const detail = document.getElementById("detail"); const d = detail.getBoundingClientRect(); const target = document.querySelector("#tab-panel .msg--current"); const inView = target ? (() => { const r = target.getBoundingClientRect(); return r.bottom > d.top && r.top < d.bottom; })() : false; return { scroll: Math.round(detail.scrollTop), active: !!document.querySelector("#tab-panel mark.is-active"), hasCurrent: !!target, targetInView: inView, cursor: (document.querySelector("#tab-panel .toolbar__label.mono") || {}).textContent }; })()');
      check(first.scroll !== before, '点击「下一个匹配」后没有滚动：滚动前 ' + before + '，点击后 ' + first.scroll);
      check(first.hasCurrent, '当前匹配消息没有 msg--current 标记');
      check(first.targetInView, '当前匹配消息不在可视区内：' + JSON.stringify(first));
      check(first.active, '当前匹配没有 is-active 高亮');
      await clickNext();
      await sleep(450);
      const second = await evaluate('(() => ({ scroll: Math.round(document.getElementById("detail").scrollTop), activeText: (document.querySelector("#tab-panel mark.is-active") || {}).textContent || "", cursor: (document.querySelector("#tab-panel .toolbar__label.mono") || {}).textContent }))()');
      check(second.scroll !== first.scroll, '第二次导航没有继续滚动：' + JSON.stringify(second));
      await evaluate('(() => { const el = document.querySelector("#tab-panel input[type=search]"); el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
      await sleep(250);
      pass('滚动 ' + before + ' → ' + first.scroll + ' → ' + second.scroll + '；计数 ' + first.cursor + ' → ' + second.cursor + '；is-active「' + String(second.activeText).slice(0, 16) + '」');
    });

    const fixtureKey = await evaluate('document.querySelector("#sessions .session[aria-selected=true]").dataset.key');
    /** 选中第 index 次调用（从 0 起）并切到指定页签 */
    const go = async (index, tab = 'messages') => {
      await evaluate('location.hash = ' + JSON.stringify('#s=' + encodeURIComponent(fixtureKey) + '&c=' + index));
      // 以详情标题里的序号为准：它是随新选中的调用重新渲染的
      await waitFor('document.querySelector(".dhead__seq") && document.querySelector(".dhead__seq").textContent === ' + JSON.stringify(String(index + 1).padStart(3, '0')) + ' && document.querySelector(".tab[data-tab=' + tab + ']")', '切到第 ' + (index + 1) + ' 次调用', 60000);
      await evaluate('document.querySelector(".tab[data-tab=' + tab + ']").click()');
      await sleep(500);
    };

    await run('合成轨迹：坏行与写了一半的行被跳过，其余照常显示', async () => {
      const info = await evaluate('({ calls: document.getElementById("top-meta").textContent, notices: [...document.querySelectorAll("#calls .notice")].map((n) => n.textContent.replace(/\\s+/g, " ").slice(0, 80)), rows: document.querySelectorAll("#calls .call").length })');
      check(/12 次调用/.test(info.calls), '合成轨迹应索引出 12 次调用：' + info.calls);
      check(info.notices.some((text) => text.includes('2 行无法解析')), '没有「2 行无法解析」的提示：' + JSON.stringify(info.notices));
      check(info.notices.some((text) => text.includes('不是合法 JSON')), '提示里没有给出坏行的原因：' + JSON.stringify(info.notices));
      check(info.rows === 12, '时间线行数不对：' + info.rows);
      await shot('f01-timeline');
      pass(info.calls + '；提示：' + info.notices[0]);
    });

    await run('合成轨迹：来源分类（标题生成按提示词推断、压缩调用、子代理）、模型徽标只在切换处', async () => {
      const info = await evaluate('({ src: [...document.querySelectorAll("#calls .src")].map((n) => n.textContent + (n.title.includes("推断") ? "（推断）" : "")), models: [...document.querySelectorAll("#calls .call")].map((n) => n.querySelector(".call__seq").textContent + (n.querySelector(".call__model").hidden ? "" : "[" + n.querySelector(".call__model").textContent + "]")) })');
      check(info.src[8].startsWith('session_title') && info.src[8].includes('推断'), '第 9 次应是推断出的 session_title：' + info.src[8]);
      check(info.src[9] === '上下文压缩' && info.src[10] === '子代理', '第 10、11 次应是压缩调用与子代理：' + info.src[9] + ' / ' + info.src[10]);
      check(info.models.filter((text) => text.includes('[')).length === 4, '多模型会话里模型徽标应只出现在 4 处切换点：' + info.models.join(' '));
      pass(info.src.join(' | ') + '；带模型徽标的行：' + info.models.filter((text) => text.includes('[')).join(' '));
    });

    await run('合成轨迹：出错的调用（错误横幅、红色错误名、响应页签的错误详情）', async () => {
      await go(6);
      const info = await evaluate('({ banner: (document.querySelector(".dhead .banner--error") || {}).textContent || "", error: (document.querySelector(".dhead__meta .is-error") || {}).textContent || "", rowStatus: document.querySelector("#calls .call[aria-selected=true]").dataset.status })');
      check(info.banner.includes('调用出错：RateLimitError') && info.banner.includes('429 Too Many Requests'), '错误横幅不对：' + info.banner);
      check(info.error === 'RateLimitError', '详情元信息里的错误名不对：' + info.error);
      check(info.rowStatus === 'error', '时间线行的状态不对：' + info.rowStatus);
      await shot('f02-error-call');
      await evaluate('document.querySelector(".tab[data-tab=response]").click()');
      await sleep(400);
      const detail = await evaluate('({ sections: [...document.querySelectorAll("#tab-panel .sec__title")].map((n) => n.textContent), stack: (document.querySelector("#tab-panel .stack") || {}).textContent || "", kv: [...document.querySelectorAll("#tab-panel .kv dd.is-error")].map((n) => n.textContent) })');
      check(detail.sections[0].includes('错误'), '响应页签第一项应是错误详情：' + detail.sections[0]);
      check(detail.stack.includes('RateLimitError') && detail.kv.includes('RateLimitError'), '错误详情缺堆栈或名称：' + JSON.stringify(detail));
      await shot('f03-error-response');
      pass(info.banner.slice(0, 60) + '；响应页签：' + detail.sections.join(' / '));
    });

    await run('合成轨迹：只留尾巴的记录（上下文不完整横幅）与接不上的增量（断裂横幅、对账表标黄）', async () => {
      await go(4);
      const tail = await evaluate('[...document.querySelectorAll("#tab-panel .banner")].map((n) => n.textContent.replace(/\\s+/g, " "))');
      check(tail.some((text) => text.includes('上下文不完整') && text.includes('403')), '第 5 次应有「上下文不完整」横幅：' + JSON.stringify(tail));
      await shot('f04-tail-gap');
      await go(5);
      const broken = await evaluate('[...document.querySelectorAll("#tab-panel .banner")].map((n) => n.textContent.replace(/\\s+/g, " "))');
      check(broken.some((text) => text.includes('有一段消息接不上')), '第 6 次应有「有一段消息接不上」横幅：' + JSON.stringify(broken));
      await go(5, 'meta');
      const table = await evaluate('({ warn: document.querySelectorAll("#tab-panel table tr.is-warn").length, cells: [...document.querySelectorAll("#tab-panel table tbody tr")].map((tr) => [...tr.children].map((td) => td.textContent).join("｜")) })');
      check(table.warn >= 3, '对账表应有 3 行标为警告（三个数组都接不上）：' + table.warn);
      check(table.cells.some((row) => row.includes('有缺口')), '对账表没有「有缺口」状态：' + JSON.stringify(table.cells));
      check(table.cells.every((row) => !row.includes('NaN') && !row.includes('undefined') && !row.includes('null')), '对账表里出现了 NaN / undefined / null：' + JSON.stringify(table.cells));
      await shot('f05-broken-meta');
      pass('第 5 次：' + tail[0].slice(0, 44) + '…；第 6 次：' + broken[0].slice(0, 36) + '…；对账表 ' + table.cells.length + ' 行，警告 ' + table.warn + ' 行');
    });

    await run('合成轨迹：文件重置（时间线分隔行、重置徽标、元数据页签的 modelIOReset）', async () => {
      await go(7);
      const info = await evaluate('({ resetRow: !!document.querySelector("#calls .call[aria-selected=true].call--reset"), badge: (document.querySelector("#calls .call[aria-selected=true] .call__reset") || {}).textContent, badgeHidden: document.querySelector("#calls .call[aria-selected=true] .call__reset").hidden, resetRows: document.querySelectorAll("#calls .call--reset").length })');
      check(info.resetRow && info.badge === '重置' && !info.badgeHidden, '第 8 次应是重置行并带「重置」徽标：' + JSON.stringify(info));
      check(info.resetRows === 1, '重置行应恰好一行：' + info.resetRows);
      await go(7, 'meta');
      const titles = await evaluate('[...document.querySelectorAll("#tab-panel .sec__title")].map((n) => n.textContent)');
      check(titles.some((title) => title.includes('modelIOReset')), '元数据页签没有 modelIOReset 一项：' + titles.join(' / '));
      await shot('f06-reset-meta');
      pass('时间线分隔行 + 徽标；元数据：' + titles.join(' / '));
    });

    await run('合成轨迹：内容只按纯文本渲染（XSS 诱饵、未知片段、超长串、空输出）', async () => {
      await go(0);
      await evaluate('(() => { [...document.querySelectorAll("button.chip-btn")].find((n) => n.textContent.includes("展开全部")).click(); })()');
      await sleep(500);
      await evaluate('(() => { for (const n of document.querySelectorAll("#tab-panel button.clamp__more")) n.click(); for (const n of document.querySelectorAll("#tab-panel .payload__head[aria-expanded=false]")) n.click(); })()');
      await sleep(600);
      const info = await evaluate('(() => { const w = document.createTreeWalker(document.querySelector("#tab-panel"), NodeFilter.SHOW_TEXT); const nulls = []; for (let n; (n = w.nextNode());) if (n.data.trim() === "null" && !n.parentElement.classList.contains("json__null")) nulls.push(n.parentElement.className); const text = document.querySelector("#tab-panel").textContent; return { pwned: typeof window.__pwned, injected: document.querySelectorAll("#tab-panel img, #tab-panel script, #tab-panel iframe").length, nulls, bait: text.includes("<img src=x onerror=") && text.includes("<script>window.__pwned"), unknown: text.includes("data:image/png;base64,"), long: text.includes("https://example.invalid/"), empty: text.includes("空输出"), overflow: document.getElementById("detail").scrollWidth - document.getElementById("detail").clientWidth }; })()');
      check(info.pwned === 'undefined', 'XSS 诱饵被执行了：window.__pwned = ' + info.pwned);
      check(info.injected === 0, '内容里的标签被当成了元素：' + info.injected + ' 个');
      check(info.bait, 'XSS 诱饵文本没有原样显示出来');
      check(info.nulls.length === 0, '出现了字面量 null 文本：' + JSON.stringify(info.nulls));
      check(info.unknown && info.long && info.empty, '未知片段、超长串或空输出没有显示：' + JSON.stringify(info));
      check(info.overflow <= 0, '详情区出现横向溢出 ' + info.overflow + 'px');
      await shot('f07-plain-text');
      pass('诱饵未执行、未变成元素；无字面量 null；未知片段、超长串、空输出都显示；横向溢出 ' + info.overflow);
    });
  }

  // ──────────────── 汇总 ────────────────

  cdp.close();
  await shutdown();
  if (!KEEP_PROFILE) rmSync(TMP, { recursive: true, force: true });

  console.log('\n控制台错误 / 未捕获异常：' + (consoleIssues.length ? '' : '无'));
  for (const issue of consoleIssues) {
    console.log('  [' + issue.step + '] ' + String(issue.text).split('\n').slice(0, 3).join(' ⏎ ').slice(0, 400));
    problems.push(issue.step + ' → 控制台：' + String(issue.text).split('\n')[0].slice(0, 200));
  }
  writeFileSync(join(SHOTS, 'ui-smoke.json'), JSON.stringify({ generatedAt: new Date().toISOString(), steps, consoleIssues }, null, 2) + '\n');
  const failed = steps.filter((item) => item.status !== 'passed' && item.status !== 'skipped').length;
  const skipped = steps.length - steps.filter((item) => item.status === 'passed').length - failed;
  console.log('\n步骤 ' + steps.length + ' 个，失败 ' + failed + ' 个' + (skipped ? '，跳过 ' + skipped + ' 个' : '') + '；截图在 ' + join('docs', 'test', FIXTURE ? 'screens-fixture' : 'screens') + '/');
  process.exit(problems.length ? 1 : 0);
}

main().catch((error) => {
  console.error('冒烟脚本自身出错：' + error.stack);
  process.exit(2);
});
