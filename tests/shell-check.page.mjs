// 页面内自检脚本：ztrace-viewer --script 在页面加载完后把它当 async 函数体执行，
// 返回 { checks, issues, env }，由 tests/shell-smoke.mjs 汇总。检查项与断言写法对齐 tests/ui-smoke.mjs。
// 占位符由包装脚本在执行前替换成实际值（页面地址改不了，只能改源码）：
//   __EXPECTED_CALLS__ → 合成轨迹里完整的 model_io 行数
//   __DARK__           → true / false，本轮是否带 --dark
// 截图经 webkit.messageHandlers.shell 交给 App，存成 <输出目录>/<前缀><名字>.png。
const expectedCalls = __EXPECTED_CALLS__;
const wantDark = __DARK__;
const PREFIX = (wantDark ? 'dark' : 'light') + '-';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const $ = (selector, root) => (root || document).querySelector(selector);
const $$ = (selector, root) => [...(root || document).querySelectorAll(selector)];
const text = (node) => (node && node.textContent) || '';
const checks = [];
const check = (name, ok, detail, skipped = false) => { checks.push({ name, ok: !!ok, detail: String(detail), skipped: !!skipped }); return ok; };

async function waitFor(predicate, label, timeout = 30000) {
  const started = Date.now();
  for (;;) {
    let value = false;
    try { value = await predicate(); } catch { value = false; }
    if (value) return;
    if (Date.now() - started > timeout) throw new Error('等待超时：' + label);
    await sleep(100);
  }
}

async function snap(name) {
  window.webkit.messageHandlers.shell.postMessage({ snapshot: PREFIX + name });
  await sleep(600); // App 截图是异步的：等它落定再动页面
}

// ── 外观：页面偏好（prefs.theme）优先于系统外观，先归位再量（matchMedia 只认窗口外观，不受偏好影响）
const mediaDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
check('matchMedia 跟随窗口外观', mediaDark === wantDark, 'dark = ' + mediaDark + '，本轮应为 ' + wantDark);
const themeBefore = document.documentElement.dataset.theme;
if ((themeBefore === 'dark') !== wantDark) $('#btn-theme').click();
await sleep(150);
const rgb = (getComputedStyle(document.body).backgroundColor.match(/\d+/g) || []).map(Number);
const lum = rgb.length === 3 ? (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255 : -1;
check('正文背景亮度符合本轮外观', lum >= 0 && (wantDark ? lum < 0.5 : lum > 0.5),
  '初始 ' + themeBefore + '，现在 ' + document.documentElement.dataset.theme + '，rgb(' + rgb.join(',') + ') 亮度 ' + lum.toFixed(3));
// 屏幕锁定或显示器休眠时页面是 hidden：渲染循环不推进，过渡动画停在起点、requestAnimationFrame 不触发，
// 这时依赖动画的效果验证不了，如实记为跳过（截图里按钮的颜色也就不能当真）
const visible = document.visibilityState === 'visible';
const buttonColor = getComputedStyle($('#toggle-sessions')).color;
check(visible ? '加载后按钮颜色与主题一致' : '页面可见（过渡动画相关的效果已验证）',
  visible ? buttonColor === (wantDark ? 'rgb(247, 248, 248)' : 'rgb(26, 27, 30)') : true,
  visible ? '#toggle-sessions color=' + buttonColor : 'visibilityState=' + document.visibilityState + '（屏幕锁定或显示器休眠），跳过', !visible);

// ── 环境
check('运行环境是系统 WebKit', /AppleWebKit/.test(navigator.userAgent) && !/Chrome\//.test(navigator.userAgent), navigator.userAgent.slice(0, 90));
check('Worker 可用', typeof Worker === 'function', 'typeof Worker = ' + typeof Worker);

// ── 会话列表
await waitFor(() => $$('.session').length > 0, '会话列表出现');
await waitFor(() => $$('#sessions .proj').length > 0, '项目分组头出现', 5000);
const sessions = $$('.session').length;
const groups = $$('#sessions .proj').length;
check('会话列表渲染出来', sessions > 0, sessions + ' 行');
check('会话按项目分组', groups >= 1, groups + ' 个分组头');
await snap('sessions');

// ── 打开合成会话
const row = $$('#sessions .session').find((n) => String(n.dataset.key || '').includes('fixture') || text($('.session__title', n)).includes('fixture'));
if (!row) throw new Error('会话列表里没有 fixture：' + $$('#sessions .session').slice(0, 5).map((n) => n.dataset.key).join(' | '));
row.click();
const LOADED = () => $('#progress').hidden && !text($('#top-meta')).includes('加载中') && $$('#calls .call').length > 0;
await waitFor(LOADED, '合成会话索引完成', 60000);
await waitFor(() => $$('#tab-panel .msg').length > 0, '选中调用的消息载入', 60000);
const rows = $$('#calls .call').length;
const shown = Number((/([\d,]+) 次调用/.exec(text($('#top-meta'))) || [])[1]?.replace(/,/g, '')) || 0;
check('时间线渲染出调用行', rows > 0, rows + ' 行');
check('调用数等于轨迹文件里的完整 model_io 行数', shown === expectedCalls, '界面 ' + shown + ' 次，期望 ' + expectedCalls + ' 次');
await snap('overview');

// ── 六个页签逐个点开
const tabs = $$('.tab[data-tab]').map((n) => n.dataset.tab);
check('详情区有六个页签', tabs.length === 6, tabs.join('、'));
for (const tab of tabs) {
  $('.tab[data-tab="' + tab + '"]').click();
  await waitFor(() => {
    const panel = $('#tab-panel');
    return !!panel && panel.getAttribute('aria-labelledby') === 'tab-' + tab && panel.textContent.trim().length > 0;
  }, '页签 ' + tab + ' 有内容');
  if (tab === 'messages') await waitFor(() => $$('#tab-panel .msg').length > 0, '消息载入');
  check('页签 ' + tab + ' 有内容', true, text($('#tab-panel')).trim().replace(/\s+/g, ' ').slice(0, 50));
  if (tab === 'messages' || tab === 'request') await snap('tab-' + tab);
}

// ── 纯文本渲染（对齐 ui-smoke 的 f07）：回到第 1 次调用，全部展开后检查
const sessionKey = $('#sessions .session[aria-selected="true"]').dataset.key;
location.hash = '#s=' + encodeURIComponent(sessionKey) + '&c=0';
await waitFor(() => text($('.dhead__seq')) === '001', '选中第 1 次调用');
$('.tab[data-tab="messages"]').click();
await waitFor(() => $$('#tab-panel .msg').length > 0, '第 1 次调用的消息载入');
const expandAll = [...$$('#tab-panel button')].find((n) => n.textContent.includes('展开全部'));
if (expandAll) expandAll.click();
await sleep(500);
for (const n of $$('#tab-panel button.clamp__more')) n.click();
for (const n of $$('#tab-panel .payload__head[aria-expanded="false"]')) n.click();
await sleep(600);
const walker = document.createTreeWalker($('#tab-panel'), NodeFilter.SHOW_TEXT);
const nulls = [];
for (let n; (n = walker.nextNode());) if (n.data.trim() === 'null' && !n.parentElement.classList.contains('json__null')) nulls.push(n.parentElement.className);
const panelText = text($('#tab-panel'));
const badEls = $$('#tab-panel img, #tab-panel script, #tab-panel iframe').length;
const overflow = $('#detail').scrollWidth - $('#detail').clientWidth;
check('XSS 诱饵没有被执行', typeof window.__pwned === 'undefined', 'window.__pwned = ' + typeof window.__pwned);
check('内容里的标签没有变成元素', badEls === 0, badEls + ' 个');
check('诱饵文本原样显示', panelText.includes('<img src=x onerror=') && panelText.includes('<script>window.__pwned'), '在第 ' + (panelText.indexOf('<img src=x onerror=') + 1) + ' 处');
check('没有字面量 null 文本', nulls.length === 0, nulls.length ? nulls.join(',') : '0 处');
check('未知片段、超长串、空输出都显示', panelText.includes('data:image/png;base64,') && panelText.includes('https://example.invalid/') && panelText.includes('空输出'), '三项齐全');
check('详情区没有横向溢出', overflow <= 0, overflow + 'px');
await snap('plain-text');

// ── 从 ui-smoke 移植的交互断言：筛选、空态、搜索、折叠、快捷键
const setFilter = (id, value) => { const box = document.getElementById(id); box.value = value; box.dispatchEvent(new Event('change', { bubbles: true })); };
const totalHeight = $('#calls-canvas').style.height;
setFilter('filter-source', 'compact');
await sleep(200);
const kinds = [...new Set($$('#calls .call').map((n) => n.dataset.kind))];
check('按来源筛选后只剩 compact', kinds.length > 0 && kinds.every((kind) => kind === 'compact'), '来源：' + kinds.join(','));
setFilter('filter-status', 'error'); // 保持 compact 来源：合成轨迹里没有 compact 且出错的调用，应筛出空态
await sleep(200);
const clear = $$('#calls-empty button').find((n) => n.textContent.includes('清除筛选'));
check('筛出空态并给出清除按钮', !!clear, clear ? '有清除筛选按钮' : text($('#calls-empty')).trim().slice(0, 40));
if (clear) clear.click();
setFilter('filter-source', 'all');
setFilter('filter-status', 'all');
await sleep(250);
check('清除筛选后恢复全部调用', $('#calls-canvas').style.height === totalHeight, $('#calls-canvas').style.height + '（原 ' + totalHeight + '）');
const preview = text($('#tab-panel .msg__preview')).trim();
const needle = preview.length > 12 ? preview.slice(3, 9) : preview.slice(0, 1);
const box = $('#tab-panel input[type="search"]');
box.focus();
box.value = needle;
box.dispatchEvent(new Event('input', { bubbles: true }));
await sleep(300);
const marks = $$('#tab-panel mark').length;
check('搜索命中并高亮', marks > 0, marks + ' 处，关键词「' + needle + '」');
box.value = '';
box.dispatchEvent(new Event('input', { bubbles: true }));
await sleep(200);
check('清空搜索后高亮消失', $$('#tab-panel mark').length === 0, $$('#tab-panel mark').length + ' 处');
const heads = () => $$('#tab-panel .msg__head');
[...$$('#tab-panel button')].find((n) => n.textContent.includes('折叠全部')).click();
await sleep(200);
const collapsed = heads().length > 0 && heads().every((n) => n.getAttribute('aria-expanded') === 'false');
check('「折叠全部」收起所有消息', collapsed, heads().length + ' 条消息');
[...$$('#tab-panel button')].find((n) => n.textContent.includes('展开全部')).click();
await sleep(300);
check('「展开全部」铺开所有消息', heads().every((n) => n.getAttribute('aria-expanded') === 'true'), heads().length + ' 条消息');
const press = (key) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
press('[');
await sleep(200);
const hid = $('#pane-sessions').classList.contains('is-collapsed');
press('[');
await sleep(200);
check('快捷键 [ 折叠又还原会话栏', hid && !$('#pane-sessions').classList.contains('is-collapsed'), '折叠 ' + hid + '，还原 ' + !$('#pane-sessions').classList.contains('is-collapsed'));

// ── 收尾：App 注入的报错收集器必须为空
const issues = window.__shellIssues || [];
check('页面没有控制台错误与未捕获异常', issues.length === 0, issues.length ? issues.join(' ⏎ ').slice(0, 300) : '0 条');

return {
  checks,
  issues,
  env: {
    userAgent: navigator.userAgent,
    dark: wantDark,
    expectedCalls,
    shownCalls: shown,
    sessions,
    groups,
    themeBefore,
    themeAfter: document.documentElement.dataset.theme,
    visibilityState: document.visibilityState,
    viewport: window.innerWidth + 'x' + window.innerHeight,
  },
};
