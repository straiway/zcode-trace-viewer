// index.html 的静态结构检查：样式表括号配对、没有意外嵌套的规则、没有外链资源、脚本块可解析。
//
//   node --test tests/
//
// 背景：曾经多带了一行 `.call {`，现代浏览器支持 CSS 嵌套，后面几百条规则全被当成 .call 的子规则，
// 界面整个垮掉而没有任何报错——这种错必须在测试里拦住。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const style = /<style>([\s\S]*?)<\/style>/.exec(html);
const head = html.slice(0, html.indexOf('</head>'));
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('样式表：括号配对，声明块里不再出现规则（没有意外嵌套）', () => {
  assert.ok(style, '找不到 <style> 块');
  // 去掉注释与字符串，避免里面的括号干扰
  const clean = style[1]
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g, '""');
  const stack = [];
  let buffer = '';
  const nested = [];
  for (const ch of clean) {
    if (ch === '{') {
      const prelude = buffer.trim().replace(/\s+/g, ' ');
      buffer = '';
      const parent = stack[stack.length - 1];
      // 只有 @ 规则（@media / @keyframes / @supports）里面才允许再出现块
      if (parent !== undefined && !parent.startsWith('@') && !stack.some((item) => item.startsWith('@keyframes'))) {
        nested.push(prelude.slice(0, 60));
      }
      stack.push(prelude);
    } else if (ch === '}') {
      assert.ok(stack.length > 0, '多出一个右括号');
      stack.pop();
      buffer = '';
    } else if (ch === ';') {
      buffer = '';
    } else {
      buffer += ch;
    }
  }
  assert.deepEqual(nested, [], '这些规则被嵌进了别的声明块里');
  assert.deepEqual(stack, [], '有没闭合的块');
});

test('样式表：关键选择器都在，且花括号总数相等', () => {
  const selectors = ['.call', '.dhead', '.dhead__top', '.dhead__meta', '.tabs', '.tab', '.toolbar', '.msg', '.msg__head', '.json__row', '.kv', '.sec__head', '.payload', '.session__main', '.session__kind', '.spark__readout', '.defaults__panel', '.table', '.toolout__bar', '.seg__btn', '.clamp__more'];
  for (const selector of selectors) {
    assert.ok(new RegExp('(^|\\n)' + escapeRe(selector) + ' \\{', 'm').test(style[1]), '找不到规则 ' + selector);
  }
  const open = (style[1].match(/\{/g) || []).length;
  const close = (style[1].match(/\}/g) || []).length;
  assert.equal(open, close, '左右括号数量不等');
});

test('页面不引用任何外部资源', () => {
  assert.ok(!/<(script|link|img|iframe|font)[^>]+(src|href)="https?:/i.test(html), '有外链资源');
  assert.ok(!/url\(\s*["']?https?:/i.test(style[1]), '样式里有外链地址');
  assert.ok(!/@import/i.test(style[1]), '样式里有 @import');
  assert.ok(!/\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*\bsrc=/i.test(html), 'SVG 不该有外部 src');
});

test('文档结构：语言、标题、视图设置、字体回退都在', () => {
  assert.match(html, /^<!doctype html>\s*<html lang="zh-CN"/);
  assert.match(head, /<meta charset="utf-8">/);
  assert.match(head, /<meta name="viewport"[^>]*width=device-width/);
  assert.match(head, /<title>[^<]+<\/title>/);
  assert.ok(!/TODO|FIXME|XXX/.test(html), '源码里留了 TODO / FIXME');
});

test('所有内联脚本块都能解析（不含 text/plain 的 Worker 源码）', () => {
  const blocks = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.ok(blocks.length >= 3, '脚本块数量不对');
  const plain = blocks.filter((block) => /type="text\/plain"/.test(block[1]));
  assert.equal(plain.length, 1, 'Worker 源码块应该恰好一个');
  for (const block of blocks) {
    if (/type="text\/plain"/.test(block[1]) || /id="ztrace-core"/.test(block[1])) continue;
    assert.doesNotThrow(() => new Function(block[2]), '应用脚本解析失败');
  }
  // 页面里绝不出现把轨迹内容拼进 HTML 的写法
  assert.ok(!/innerHTML\s*=/.test(html), '出现了 innerHTML 赋值');
  assert.ok(!/\binsertAdjacentHTML\b|\bdocument\.write\b|outerHTML\s*=/.test(html), '出现了 other HTML 注入入口');
  assert.ok(!/javascript:/.test(html.slice(html.indexOf('<body>'))), '标记里出现 javascript: 链接');
});

test('原生 append / prepend / replaceChildren 只收一个确定存在的节点（多个或可能为空的子节点必须走 appendAll）', () => {
  // 原生 append(...) 会把 null / undefined 变成一行字面量 "null"，而且不报任何错——
  // 工具定义的正文、空的工具输出都这样多出过一个 "null"。
  const blocks = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  // appendAll 自己那一处不算（它就是用来兜底的）
  const app = blocks.filter((block) => !/type="text\/plain"/.test(block[1]) && !/id="ztrace-core"/.test(block[1])).map((block) => block[2]).join('\n')
    .replace(/function appendAll\(node, children\) \{[\s\S]*?\n  \}/, '');
  const offenders = [];
  const re = /\.(append|prepend|replaceChildren)\(/g;
  for (let match; (match = re.exec(app));) {
    // 括号配对找出实参列表，同时记录深度 0 上的逗号与问号（字符串、模板串、注释里的不算）
    let depth = 1;
    let quote = '';
    let topComma = false;
    let topQuestion = false;
    let i = match.index + match[0].length;
    for (; i < app.length && depth > 0; i += 1) {
      const ch = app[i];
      const next = app[i + 1];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '/' && next === '/') { i = app.indexOf('\n', i); if (i === -1) break; continue; }
      if (ch === '/' && next === '*') { i = app.indexOf('*/', i) + 1; continue; }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue; }
      if (ch === '(' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
      else if (depth === 1 && ch === ',') topComma = true;
      else if (depth === 1 && ch === '?') topQuestion = true;
    }
    if (topComma || topQuestion) {
      const line = app.slice(0, match.index).split('\n').length;
      offenders.push('第 ' + line + ' 行：' + app.slice(match.index, Math.min(i, match.index + 70)).replace(/\s+/g, ' '));
    }
  }
  assert.deepEqual(offenders, [], '这些原生插入调用可能塞进 null，或一次插了多个节点——请改用 appendAll：');
});
