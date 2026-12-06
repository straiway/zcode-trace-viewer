// 页面内表达式：只统计「实际画在屏幕上」的文字之间的重叠。由 tests/ui-smoke.mjs 读入后在页面里求值。
//
// design skill 的 audit-page.js 把被滚动容器裁掉、或滚到粘性表头底下的文字也按坐标量了（它假设页面靠 window 滚动），
// 在面板内滚动的布局里会产生大量假碰撞。这里补一个只看绘制结果的检查：
//   1. 每行文字先被所有 overflow 不是 visible 的祖先裁剪（视口也算一层），元素自己的省略号、行数截断也算；
//   2. 再用 elementFromPoint 量出这一行真正露出来的范围：
//      - 靠近滚动容器上下沿的行，逐像素找出露出的上下沿（刚滚到粘性表头下缘时只露几个像素）；
//      - 沿水平方向每 12px 探一步，连着的露出点合成一段（弹层、抽屉、提示条可能盖在一行中间）；
//   3. 裁剪后的各段两两求交，交点面积超过较小一方的 15% 记为碰撞（与审计脚本同一阈值）。
// 只能量当前这一个滚动位置，所以调用方要像审计那样把滚动容器停到多个位置各量一次。
// 自检方法：往页面里塞两段叠在一起的文字，它必须报出来；塞一段不重叠的，它必须不报。
(async () => {
  const cs = (el) => getComputedStyle(el);
  const vw = document.documentElement.clientWidth, vh = window.innerHeight;
  const sel = (el) => { const c = (el.getAttribute('class') || '').trim().split(/\s+/)[0]; return el.tagName.toLowerCase() + (c ? '.' + c : ''); };
  const label = (el) => sel(el) + ' "' + (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 30) + '"';
  const opacityOf = (el) => { let o = 1; for (let e = el; e && e.nodeType === 1; e = e.parentElement) o *= +cs(e).opacity; return o; };
  const srOnly = (el) => { for (let e = el; e && e !== document.body; e = e.parentElement) { const s = cs(e); if (/^rect\(0/.test(s.clip) || /inset\(50%/.test(s.clipPath)) return true; } return false; };
  // 关着的 details 里的内容不画（它的 summary 画）
  const closed = (el) => { const d = el.closest('details:not([open])'); return d && !el.closest('summary'); };
  const clipBox = (el) => {
    let box = { left: 0, top: 0, right: vw, bottom: vh };
    // 从元素自己算起：省略号、行数截断（-webkit-line-clamp）都是元素自己的 overflow 在裁；
    // 但行内盒上的 overflow 不起作用（display 是 inline 的跳过，inline-block 照算）
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      if (/^(html|body)$/i.test(e.tagName)) continue;
      const s = cs(e);
      if (e === el && s.display === 'inline') continue;
      if (!/hidden|clip|auto|scroll/.test(s.overflowX + s.overflowY)) continue;
      const r = e.getBoundingClientRect();
      // 用 client 盒（扣掉边框和滚动条）：滚动条盖着的地方不算画出来
      box = { left: Math.max(box.left, r.left + e.clientLeft), top: Math.max(box.top, r.top + e.clientTop), right: Math.min(box.right, r.left + e.clientLeft + e.clientWidth), bottom: Math.min(box.bottom, r.top + e.clientTop + e.clientHeight) };
    }
    return box;
  };
  const inter = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  const owns = (el, top) => top === el || top.contains(el) || el.contains(top);

  // 跟审计脚本一样：让被 pointer-events:none 的层也能被命中，免得把「盖住别人」的层当成不存在
  const force = document.createElement('style');
  force.textContent = '*,*::before,*::after{pointer-events:auto!important}';
  document.head.append(force);

  let probes = 0;
  const paint = (el, x, y) => {
    if (x < 0 || x >= vw || y < 0 || y >= vh) return false;
    probes += 1;
    const top = document.elementFromPoint(x, y);
    return !!top && owns(el, top);
  };
  // 粘性表头只可能盖住滚动容器顶部露出来的那几行；底部没有粘性层，但也一并留出余量
  const EDGE = 48;
  /** 量出这一行真正露出来的几段范围（弹层可能盖在一行中间）；完全被盖住返回空数组 */
  const visibleParts = (el, line, box) => {
    const inset = Math.min(3, (line.right - line.left) / 2);
    const nearEdge = line.top < box.top + EDGE || line.bottom > box.bottom - EDGE;
    let top = line.top, bottom = line.bottom;
    if (nearEdge) {
      // 在线首、线中、线尾三个竖直位置里找一个有露出的，逐像素找出上下沿
      let found = false;
      for (const x of [line.left + inset, (line.left + line.right) / 2, line.right - inset]) {
        let t = Math.ceil(line.top), b = Math.floor(line.bottom) - 1;
        while (t <= b && !paint(el, x, t)) t += 1;
        while (b >= t && !paint(el, x, b)) b -= 1;
        if (t <= b) { top = t; bottom = b + 1; found = true; break; }
      }
      if (!found) return [];
    }
    // 沿水平方向一步一步探测，连着的露出点合成一段；窄行只探三个点
    const mid = (top + bottom) / 2;
    const width = line.right - line.left;
    const step = width > 48 ? 12 : Math.max(4, width / 3);
    const runs = [];
    let start = NaN, last = NaN;
    for (let x = line.left + inset; ; x += step) {
      const px = Math.min(x, line.right - inset);
      if (paint(el, px, mid)) {
        if (Number.isNaN(start)) start = px;
        last = px;
      } else if (!Number.isNaN(start)) {
        runs.push([start, last]);
        start = NaN;
      }
      if (px >= line.right - inset) break;
    }
    if (!Number.isNaN(start)) runs.push([start, last]);
    return runs.map(([a, b]) => ({
      left: Math.max(line.left, a - step / 2), right: Math.min(line.right, b + step / 2), top, bottom,
      // 被盖掉的分界落在一步（12px）之内：往让出的那侧多留半步，宁可少算露出的部分
      partial: a - step / 2 > line.left + 1 || b + step / 2 < line.right - 1 || top > line.top + 1 || bottom < line.bottom - 1,
    }));
  };

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => n.data.trim() && !n.parentElement.closest('script,style,noscript,template') ? 1 : 2 });
  const frags = [];
  let clipped = 0, covered = 0;
  const coveredSamples = [];
  for (let n; (n = walker.nextNode());) {
    const el = n.parentElement;
    const s = cs(el);
    const er = el.getBoundingClientRect();
    if (er.width <= 0 || er.height <= 0 || s.visibility === 'hidden' || opacityOf(el) <= 0.1 || closed(el) || srOnly(el)) continue;
    if (er.bottom <= 0 || er.top >= vh || er.right <= 0 || er.left >= vw) continue;
    const box = clipBox(el);
    if (er.bottom <= box.top || er.top >= box.bottom || er.right <= box.left || er.left >= box.right) { clipped += 1; continue; }
    const range = document.createRange();
    range.selectNodeContents(n);
    const lines = new Map(); // 同一行上的几段合成一个盒子（行内断开的多段）
    for (const r of range.getClientRects()) {
      const l = Math.max(r.left, box.left), t = Math.max(r.top, box.top), rr = Math.min(r.right, box.right), b = Math.min(r.bottom, box.bottom);
      if (rr - l <= 0.5 || b - t <= 0.5) { clipped += 1; continue; }
      const key = Math.round(t / 4);
      const line = lines.get(key);
      if (line) { line.left = Math.min(line.left, l); line.right = Math.max(line.right, rr); line.top = Math.min(line.top, t); line.bottom = Math.max(line.bottom, b); }
      else lines.set(key, { left: l, top: t, right: rr, bottom: b });
    }
    for (const raw of lines.values()) {
      const parts = visibleParts(el, raw, box);
      if (!parts.length) {
        covered += 1;
        if (coveredSamples.length < 12) coveredSamples.push(label(el) + ' @' + Math.round(raw.left) + ',' + Math.round(raw.top));
        continue;
      }
      for (const line of parts) frags.push({ el, line });
    }
  }
  force.remove();

  frags.sort((a, b) => a.line.top - b.line.top);
  const seen = new Set();
  const collisions = [];
  for (let i = 0; i < frags.length; i++) {
    for (let j = i + 1; j < frags.length; j++) {
      const a = frags[i], b = frags[j];
      if (b.line.top >= a.line.bottom) break;
      if (a.el === b.el || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const area = inter(a.line, b.line);
      if (area <= 0.15 * Math.min((a.line.right - a.line.left) * (a.line.bottom - a.line.top), (b.line.right - b.line.left) * (b.line.bottom - b.line.top))) continue;
      const key = label(a.el) + ' × ' + label(b.el);
      if (seen.has(key)) continue;
      seen.add(key);
      const top = document.elementFromPoint(Math.max(a.line.left, b.line.left) + 1, (Math.max(a.line.top, b.line.top) + Math.min(a.line.bottom, b.line.bottom)) / 2);
      collisions.push({ a: label(a.el), b: label(b.el), rect: [Math.round(Math.max(a.line.left, b.line.left)), Math.round(Math.max(a.line.top, b.line.top)), Math.round(Math.min(a.line.right, b.line.right)), Math.round(Math.min(a.line.bottom, b.line.bottom))].join(','), top: top ? sel(top) : null, partial: a.line.partial || b.line.partial });
    }
  }
  return { viewport: vw + 'x' + vh, fragments: frags.length, clipped, covered, coveredSamples, probes, collisions: collisions.slice(0, 60), collisionCount: collisions.length };
})()
