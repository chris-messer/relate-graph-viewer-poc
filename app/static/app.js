/* Relate graph viewer POC: vanilla JS + D3 v7 force graph over the app's JSON API. */
(() => {
  const LABELS = {
    Supplier: { color: '#F79767', r: 20 },
    Part: { color: '#57C7E3', r: 15 },
    Product: { color: '#8DCC93', r: 22 },
    Plant: { color: '#FFC454', r: 26 },
    DistributionCenter: { color: '#C990C0', r: 23, name: 'Distribution center' },
    Customer: { color: '#4C8EDA', r: 14 },
  };
  const EXTRA = ['#F16667', '#D9C8AE', '#ECB5C9', '#6FD1C4', '#DA7194', '#8A8580'];
  const COMMC = ['#5AB4F0', '#F5A35C', '#7FD67F', '#F07878', '#C39BE0', '#F2D35E', '#6FD1C4', '#E58BC2', '#A0C4FF', '#FFADAD'];
  const EXAMPLES = [
    'Which suppliers in China supply critical parts for products made in Monterrey?',
    'Show how the Leipzig plant reaches its customers through distribution centers',
    'Which parts are single-sourced, and who supplies them?',
    'Top 10 customers by units ordered',
    'Shortest path between Bluefin Components and any EMEA customer',
  ];

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const inkOn = (hex) => { const c = d3.rgb(hex); return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b > 140 ? '#0B1316' : '#FFFFFF'; };
  const labelInfo = (l) => {
    if (!LABELS[l]) LABELS[l] = { color: EXTRA[Object.keys(LABELS).length % EXTRA.length], r: 16 };
    return LABELS[l];
  };
  const fmtMs = (v) => v == null ? '—' : v < 1000 ? `${v.toFixed(v < 10 ? 2 : 0)} ms` : `${(v / 1000).toFixed(2)} s`;

  // ---------- state ----------
  const nodes = new Map(), edges = new Map(), offLabels = new Set();
  let colorBy = 'label', selected = null, about = null, comm = new Map();
  const LAYOUTS = {
    force: { name: 'D3 Force', how: 'd3-force simulation (link springs, many-body charge, collision, weak centering) that keeps running while you drag. The default.' },
    fr: { name: 'Fruchterman-Reingold', how: 'Self-contained JS: repulsion k²/d, attraction d²/k with k = √(area / n), 300 iterations with linear temperature cooling, grid-bucketed repulsion. Run to completion, then animated into place.' },
    fa2: { name: 'ForceAtlas2', how: 'Vendored graphology + graphology-layout-forceatlas2 (MIT) in a Web Worker: 500 iterations up to 300 nodes, fewer above, with Barnes-Hut above 300 nodes; rescaled to a ~64 px median nearest-neighbour gap. Run to completion, then animated into place.' },
    dagre: { name: 'Hierarchical', how: 'Vendored dagre (MIT) in a Web Worker: cycle removal, network-simplex ranking (tight-tree above 500 edges), crossing reduction, Brandes-Köpf coordinates. Rank direction top-down (TB) or left-right (LR).' },
    circular: { name: 'Circular', how: 'Nodes on one circle, grouped by label (or by community when "Color by community" is on) so each group is a contiguous arc, ordered by degree.' },
    grid: { name: 'Grid', how: 'Row-major grid sorted by label, then name.' },
  };
  const hashArgs = () => new URLSearchParams(location.hash.slice(1));
  let layout = LAYOUTS[hashArgs().get('layout')] ? hashArgs().get('layout') : 'force';
  let rankdir = hashArgs().get('rankdir') === 'LR' ? 'LR' : 'TB';
  let layoutSeq = 0, tween = null, lastLayout = null;
  const canvas = $('canvas'), panel = $('panel'), legend = $('legend'), tip = $('tip'), meta = $('meta');

  // ---------- svg ----------
  const svg = d3.select(canvas).insert('svg', ':first-child');
  const defs = svg.append('defs');
  [['ar', '#5E7178'], ['ar-on', '#CFE0E5']].forEach(([id, c]) => {
    defs.append('marker').attr('id', id).attr('viewBox', '0 -5 10 10').attr('refX', 9).attr('refY', 0)
      .attr('markerWidth', 7).attr('markerHeight', 7).attr('orient', 'auto')
      .append('path').attr('d', 'M0,-4.5L10,0L0,4.5Z').attr('fill', c);
  });
  const gRoot = svg.append('g'), gE = gRoot.append('g'), gL = gRoot.append('g'), gN = gRoot.append('g');
  let nodeSel = gN.selectAll('g.n'), edgeSel = gE.selectAll('path.e'), labSel = gL.selectAll('text.el');
  const zoom = d3.zoom().scaleExtent([0.08, 4]).on('zoom', ev => { gRoot.attr('transform', ev.transform); hideTip(); });
  svg.call(zoom).on('dblclick.zoom', null);
  svg.on('click', ev => { if (ev.target === svg.node()) select(null); });

  const sim = d3.forceSimulation().alphaDecay(0.04).velocityDecay(0.38)
    .force('link', d3.forceLink().id(d => d.id).distance(l => 34 + l.source.r + l.target.r).strength(0.35))
    .force('charge', d3.forceManyBody().strength(d => -120 - d.r * 8).distanceMax(600))
    .force('collide', d3.forceCollide(d => d.r + 6).iterations(2))
    .force('x', d3.forceX(0).strength(0.035))
    .force('y', d3.forceY(0).strength(0.05))
    .on('tick', ticked);
  let fitOnEnd = false;
  sim.on('end', () => { if (fitOnEnd) { fitOnEnd = false; fit(); } });

  const fillOf = (n) => colorBy === 'community' ? COMMC[(comm.get(n.id) ?? 0) % COMMC.length] : labelInfo(n.label).color;
  const isVis = (n) => n && !offLabels.has(n.label);

  function caption(text, r) {
    const max = r >= 20 ? 24 : 16;
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }

  // ---------- data ----------
  function setGraph(g, merge) {
    if (!merge) { nodes.clear(); edges.clear(); selected = null; }
    const seed = [...nodes.values()].find(n => n.x != null);
    g.nodes.forEach(n => {
      const ex = nodes.get(n.id);
      if (ex) { Object.assign(ex, { props: n.props, caption: n.caption }); return; }
      const a = Math.random() * Math.PI * 2, rr = merge && seed ? 80 : 200 + Math.random() * 200;
      nodes.set(n.id, { ...n, r: labelInfo(n.label).r, x: (seed && merge ? seed.x : 0) + Math.cos(a) * rr, y: (seed && merge ? seed.y : 0) + Math.sin(a) * rr });
    });
    g.relationships.forEach(e => {
      if (!edges.has(e.id) && nodes.has(e.source) && nodes.has(e.target)) edges.set(e.id, { ...e, sid: e.source, tid: e.target });
    });
    update(merge ? 0.5 : 0.9);
    if (layout === 'force') { fitOnEnd = true; setTimeout(fit, merge ? 400 : 900); }
  }

  function neighbors(id) {
    const out = [];
    edges.forEach(e => {
      if (e.sid === id) out.push({ e, other: nodes.get(e.tid), out: true });
      else if (e.tid === id) out.push({ e, other: nodes.get(e.sid), out: false });
    });
    return out;
  }

  function communities(vn, ve) {
    // Label propagation over the visible graph (undirected), deterministic order.
    const adj = new Map(vn.map(n => [n.id, []]));
    ve.forEach(e => { adj.get(e.sid).push(e.tid); adj.get(e.tid).push(e.sid); });
    const lab = new Map(vn.map(n => [n.id, n.id]));
    const order = vn.map(n => n.id).sort((a, b) => a - b);
    for (let it = 0; it < 15; it++) {
      let changed = false;
      for (const id of order) {
        const cnt = new Map();
        adj.get(id).forEach(o => cnt.set(lab.get(o), (cnt.get(lab.get(o)) || 0) + 1));
        if (!cnt.size) continue;
        let best = lab.get(id), bc = -1;
        cnt.forEach((c, l) => { if (c > bc || (c === bc && l < best)) { bc = c; best = l; } });
        if (best !== lab.get(id)) { lab.set(id, best); changed = true; }
      }
      if (!changed) break;
    }
    const sizes = d3.rollup([...lab.values()], v => v.length, d => d);
    const rank = new Map([...sizes.entries()].sort((a, b) => b[1] - a[1]).map(([l], i) => [l, i]));
    const out = new Map();
    lab.forEach((l, id) => out.set(id, rank.get(l)));
    return { map: out, sizes: [...sizes.values()].sort((a, b) => b - a) };
  }

  // ---------- render ----------
  function update(alpha = 0.6) {
    const vn = [...nodes.values()].filter(isVis);
    const ve = [...edges.values()].filter(e => isVis(nodes.get(e.sid)) && isVis(nodes.get(e.tid)));
    ve.forEach(e => { e.source = nodes.get(e.sid); e.target = nodes.get(e.tid); });
    const pairs = d3.group(ve, e => e.sid < e.tid ? e.sid + '~' + e.tid : e.tid + '~' + e.sid);
    pairs.forEach(list => list.forEach((e, k) => { e.off = list.length > 1 ? (k - (list.length - 1) / 2) * 24 * (e.sid < e.tid ? 1 : -1) : 0; }));
    const c = communities(vn, ve); comm = c.map;

    edgeSel = gE.selectAll('path.e').data(ve, e => e.id).join(en => en.append('path').attr('class', 'e').attr('marker-end', 'url(#ar)'));
    labSel = gL.selectAll('text.el').data(ve, e => e.id).join(en => en.append('text').attr('class', 'el').attr('dy', -3).text(e => e.type));
    nodeSel = gN.selectAll('g.n').data(vn, n => n.id).join(en => {
      const g = en.append('g').attr('class', 'n');
      g.append('circle').attr('class', 'halo');
      g.append('circle').attr('class', 'c');
      g.append('text').attr('class', 'cap');
      g.on('click', (ev, n) => { ev.stopPropagation(); select(n); })
        .on('dblclick', (ev, n) => { ev.stopPropagation(); expand(n); })
        .on('mouseenter', (ev, n) => showTip(ev, n)).on('mousemove', moveTip).on('mouseleave', hideTip)
        .call(d3.drag().clickDistance(4)
          .on('start', (ev, n) => { hideTip(); if (layout !== 'force') return; if (!ev.active) sim.alphaTarget(0.25).restart(); n.fx = n.x; n.fy = n.y; })
          .on('drag', (ev, n) => { if (layout !== 'force') { n.x = ev.x; n.y = ev.y; ticked(); return; } n.fx = ev.x; n.fy = ev.y; })
          .on('end', (ev, n) => { if (layout !== 'force') return; if (!ev.active) sim.alphaTarget(0); n.fx = null; n.fy = null; }));
      return g;
    });
    paint();
    sim.nodes(vn);
    sim.force('link').links(ve);
    if (layout === 'force') { if (alpha > 0) sim.alpha(alpha).restart(); }
    else if (alpha > 0) runLayout();

    const all = d3.rollup([...nodes.values()], v => v.length, n => n.label);
    const vis = d3.rollup(vn, v => v.length, n => n.label);
    legend.innerHTML = [...all.keys()].sort().map(l => `<button type="button" class="chip" data-label="${esc(l)}" aria-pressed="${!offLabels.has(l)}"><i style="--c:${labelInfo(l).color}"></i>${esc(labelInfo(l).name || l)}<b>${vis.get(l) || 0}/${all.get(l)}</b></button>`).join('');
    const ck = $('commKey');
    ck.hidden = colorBy !== 'community' || !vn.length;
    ck.innerHTML = '<span>Communities (label propagation)</span>' + c.sizes.slice(0, 8).map((s, i) => `<span><i style="--c:${COMMC[i % COMMC.length]}"></i>${s}</span>`).join('') + (c.sizes.length > 8 ? `<span>+${c.sizes.length - 8} more</span>` : '');
    renderMeta(vn.length, ve.length);
    if (selected && !nodes.has(selected.id)) selected = null;
    select(selected);
  }

  function paint() {
    nodeSel.each(function (n) {
      const g = d3.select(this), fill = fillOf(n);
      g.select('.halo').attr('r', n.r + 6);
      g.select('.c').attr('r', n.r).attr('fill', fill).attr('stroke', d3.color(fill).darker(0.9));
      g.select('.cap').attr('y', n.r + 11).attr('font-size', n.r >= 20 ? 10 : 8.5).text(caption(n.caption, n.r));
    });
  }

  function ticked() {
    nodeSel.attr('transform', n => `translate(${n.x},${n.y})`);
    edgeSel.attr('d', e => {
      const a = e.source, b = e.target, dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
      if (!e.off) {
        const ux = dx / d, uy = dy / d;
        e.mx = (a.x + b.x) / 2; e.my = (a.y + b.y) / 2; e.ang = Math.atan2(dy, dx);
        return `M${a.x + ux * a.r},${a.y + uy * a.r}L${b.x - ux * (b.r + 2)},${b.y - uy * (b.r + 2)}`;
      }
      const cx = (a.x + b.x) / 2 - dy / d * e.off, cy = (a.y + b.y) / 2 + dx / d * e.off;
      const sa = Math.atan2(cy - a.y, cx - a.x), ea = Math.atan2(b.y - cy, b.x - cx);
      e.mx = 0.25 * a.x + 0.5 * cx + 0.25 * b.x; e.my = 0.25 * a.y + 0.5 * cy + 0.25 * b.y; e.ang = Math.atan2(dy, dx);
      return `M${a.x + Math.cos(sa) * a.r},${a.y + Math.sin(sa) * a.r}Q${cx},${cy} ${b.x - Math.cos(ea) * (b.r + 2)},${b.y - Math.sin(ea) * (b.r + 2)}`;
    });
    labSel.attr('transform', e => {
      let deg = (e.ang || 0) * 180 / Math.PI;
      if (deg > 90 || deg < -90) deg += 180;
      return `translate(${e.mx || 0},${e.my || 0}) rotate(${deg})`;
    });
  }

  function fit() {
    const vn = [...nodes.values()].filter(n => isVis(n) && n.x != null);
    const W = canvas.clientWidth, H = canvas.clientHeight;
    if (!vn.length) { svg.transition().duration(400).call(zoom.transform, d3.zoomIdentity.translate(W / 2, H / 2)); return; }
    const x0 = d3.min(vn, n => n.x - n.r), x1 = d3.max(vn, n => n.x + n.r), y0 = d3.min(vn, n => n.y - n.r), y1 = d3.max(vn, n => n.y + n.r);
    const k = Math.min(2, 0.88 * Math.min(W / Math.max(1, x1 - x0), (H - 110) / Math.max(1, y1 - y0)));
    svg.transition().duration(550).call(zoom.transform, d3.zoomIdentity.translate(W / 2, H / 2 + 10).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2));
  }

  // ---------- layouts ----------
  function renderMeta(nn, ne) {
    const L = LAYOUTS[layout].name + (layout === 'dagre' ? ` ${rankdir}` : '');
    const t = lastLayout && lastLayout.layout === layout && lastLayout.n === nn ? ` in ${fmtMs(lastLayout.ms)}${lastLayout.where ? ' (' + lastLayout.where + ')' : ''}` : '';
    meta.textContent = `${nn} nodes · ${ne} relationships on canvas · layout: ${L}${t}`;
  }
  function tweenTo(pos, done) {
    if (tween) tween.stop();
    const vn = [...nodes.values()].filter(n => isVis(n) && pos.has(n.id));
    const from = new Map(vn.map(n => [n.id, { x: n.x, y: n.y }]));
    const ease = d3.easeCubicInOut, D = 600;
    tween = d3.timer(el => {
      const t = ease(Math.min(1, el / D));
      vn.forEach(n => { const a = from.get(n.id), b = pos.get(n.id); n.x = a.x + (b.x - a.x) * t; n.y = a.y + (b.y - a.y) * t; n.vx = n.vy = 0; });
      ticked();
      if (el >= D) { tween.stop(); tween = null; if (done) done(); }
    });
    fitTo(pos);
  }
  function fitTo(pos) {
    const vn = [...nodes.values()].filter(n => isVis(n) && pos.has(n.id));
    if (!vn.length) return fit();
    const W = canvas.clientWidth, H = canvas.clientHeight;
    const x0 = d3.min(vn, n => pos.get(n.id).x - n.r), x1 = d3.max(vn, n => pos.get(n.id).x + n.r);
    const y0 = d3.min(vn, n => pos.get(n.id).y - n.r), y1 = d3.max(vn, n => pos.get(n.id).y + n.r + 14);
    const k = Math.max(0.08, Math.min(2, 0.9 * Math.min(W / Math.max(1, x1 - x0), (H - 110) / Math.max(1, y1 - y0))));
    svg.transition().duration(600).call(zoom.transform, d3.zoomIdentity.translate(W / 2, H / 2 + 10).scale(k).translate(-(x0 + x1) / 2, -(y0 + y1) / 2));
  }
  async function runLayout() {
    const seq = ++layoutSeq;
    Layouts.cancel();
    sim.stop();
    nodes.forEach(n => { n.fx = n.fy = null; });
    const vn = [...nodes.values()].filter(isVis);
    if (!vn.length) return;
    const vids = new Set(vn.map(n => n.id));
    const ve = [...edges.values()].filter(e => vids.has(e.sid) && vids.has(e.tid)).map(e => ({ s: e.sid, t: e.tid }));
    const input = vn.map(n => ({ id: n.id, label: n.label, r: n.r, caption: n.caption || '', group: colorBy === 'community' ? 'c' + (comm.get(n.id) ?? 0) : n.label }));
    const t0 = performance.now();
    let pos, where = null;
    if (layout === 'fa2' || layout === 'dagre') {
      meta.textContent = `${vn.length} nodes · ${ve.length} relationships on canvas · computing ${LAYOUTS[layout].name}…`;
      if (layout === 'dagre' && ve.length > 800) toast(`Hierarchical on ${ve.length} relationships can take several seconds (runs in a Web Worker)`);
    }
    try {
      if (layout === 'fr') pos = Layouts.fruchtermanReingold(input, ve);
      else if (layout === 'fa2') { const r = await Layouts.forceAtlas2(input, ve); pos = r.pos; where = r.where; }
      else if (layout === 'dagre') { const r = await Layouts.hierarchical(input, ve, { rankdir }); pos = r.pos; where = r.where + ', ' + r.ranker; }
      else if (layout === 'circular') pos = Layouts.circular(input, ve);
      else pos = Layouts.grid(input, ve);
    } catch (e) { if (e.superseded) return; toast(`${LAYOUTS[layout].name} failed: ${e.message}`); console.error(e); return; }
    if (seq !== layoutSeq) return;
    const ms = performance.now() - t0;
    lastLayout = { layout, n: vn.length, e: ve.length, ms, where, rankdir };
    console.info(`[layout] ${layout}${layout === 'dagre' ? ' ' + rankdir : ''}: ${vn.length} nodes, ${ve.length} edges, ${ms.toFixed(1)} ms${where ? ' (' + where + ')' : ''}`);
    renderMeta(vn.length, edgeSel.size());
    renderLayoutBox();
    tweenTo(pos);
  }
  function setLayout(next, dir) {
    layout = LAYOUTS[next] ? next : 'force';
    if (dir) rankdir = dir;
    const h = new URLSearchParams(location.hash.slice(1));
    h.set('layout', layout);
    if (layout === 'dagre') h.set('rankdir', rankdir); else h.delete('rankdir');
    history.replaceState(null, '', '#' + h.toString());
    $('layoutSel').value = layout; $('rankSel').value = rankdir; $('rankSel').hidden = layout !== 'dagre';
    if (layout === 'force') {
      if (tween) { tween.stop(); tween = null; }
      layoutSeq++; Layouts.cancel();
      lastLayout = null;
      renderMeta(sim.nodes().length, edgeSel.size());
      renderLayoutBox();
      fitOnEnd = true; sim.alpha(0.9).restart();
    } else runLayout();
  }
  function renderLayoutBox() {
    const box = $('layoutBox'); if (!box) return;
    const t = lastLayout && lastLayout.layout === layout ? `Last run: ${lastLayout.n} nodes, ${lastLayout.e} edges in <b>${fmtMs(lastLayout.ms)}</b>${lastLayout.where ? ' (' + esc(lastLayout.where) + ')' : ''}.` : layout === 'force' ? 'Runs continuously; drag a node to pull on it.' : '';
    box.innerHTML = `<p>Active layout: <b>${esc(LAYOUTS[layout].name)}${layout === 'dagre' ? ' (' + rankdir + ')' : ''}</b>. ${t} Pick a layout from the <b>Layout</b> menu above the canvas; the choice is kept in the URL (<code>#layout=${esc(layout)}${layout === 'dagre' ? '&amp;rankdir=' + rankdir : ''}</code>). Switching animates from the current positions (600 ms) and refits the view. Every layout is computed in the browser over the nodes on the canvas.</p>
      <dl class="kv layouts">${Object.entries(LAYOUTS).map(([k, v]) => `<dt${k === layout ? ' class="cur"' : ''}>${esc(v.name)}</dt><dd>${esc(v.how)}</dd>`).join('')}</dl>`;
  }

  // ---------- selection / panel ----------
  function select(n) {
    selected = n;
    const nb = n ? neighbors(n.id) : [];
    const on = new Set(n ? [n.id, ...nb.map(x => x.other.id)] : []);
    const eon = new Set(nb.map(x => x.e.id));
    svg.classed('is-focus', !!n);
    nodeSel.classed('on', d => on.has(d.id)).classed('sel', d => n && d.id === n.id);
    edgeSel.classed('on', e => eon.has(e.id)).attr('marker-end', e => eon.has(e.id) ? 'url(#ar-on)' : 'url(#ar)');
    labSel.classed('on', e => eon.has(e.id));
    renderPanel(n, nb);
  }

  function renderPanel(n, nb) {
    if (!n) {
      const s = about?.graph;
      panel.innerHTML = `<div class="sec">Graph</div>
        <p>${s ? `<b>${s.nodes.toLocaleString()}</b> nodes and <b>${s.relationships.toLocaleString()}</b> relationships in the Relate store.` : ''}</p>
        <p>Click a node to inspect it. Double-click to pull its neighbors from Relate. Ask a question on the left, or edit the Cypher directly.</p>
        <div class="sec">Engine</div>
        <p>Every node you see was fetched by <b>Relate</b>, embedded in this app's Python process, from <code>${esc(about?.store?.volume_path || '')}</code>.</p>
        <p class="muted">Open <b>How this works</b> (top right) for the full picture.</p>`;
      return;
    }
    const L = labelInfo(n.label);
    const props = Object.entries(n.props || {}).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</dd>`).join('');
    const groups = d3.group(nb, x => `${x.out ? '→' : '←'} ${x.e.type}`);
    const nbHtml = [...groups.entries()].map(([k, list]) => `<div class="sec">${esc(k)} <small>${list.length}</small></div><div class="nbs">${list.slice(0, 40).map(x => `<button type="button" class="nb" data-id="${x.other.id}"><i style="--c:${labelInfo(x.other.label).color}"></i>${esc(x.other.caption)}</button>`).join('')}</div>`).join('');
    panel.innerHTML = `<span class="lab" style="--c:${L.color}">${esc(L.name || n.label)}</span>
      <h3>${esc(n.caption)}</h3><div class="nid">Relate id ${n.id}${n.labels.length > 1 ? ' · ' + esc(n.labels.join(', ')) : ''}</div>
      <div class="row" style="justify-content:flex-start"><button type="button" class="btn" id="expBtn">Expand neighbors</button></div>
      <div class="sec">Properties</div><dl class="kv">${props}</dl>
      ${nbHtml || '<div class="sec">Neighbors on canvas</div><p class="muted">None yet: expand to fetch them.</p>'}`;
    $('expBtn').onclick = () => expand(n);
    panel.querySelectorAll('.nb').forEach(b => b.onclick = () => select(nodes.get(+b.dataset.id)));
  }

  // ---------- tooltip / toast ----------
  function showTip(ev, n) {
    const p = n.props || {};
    const extra = Object.entries(p).filter(([k]) => k !== 'name' && k !== 'id').slice(0, 3).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join('<br>');
    tip.innerHTML = `<div class="tl"><i style="--c:${labelInfo(n.label).color}"></i>${esc(labelInfo(n.label).name || n.label)}</div><b>${esc(n.caption)}</b><div class="tm">${esc(p.id || '')}<br>${extra}</div>`;
    tip.hidden = false; moveTip(ev);
  }
  function moveTip(ev) {
    const r = canvas.getBoundingClientRect();
    let x = ev.clientX - r.left + 14, y = ev.clientY - r.top + 14;
    if (x + 270 > r.width) x -= 290;
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  }
  function hideTip() { tip.hidden = true; }
  let toastT = 0;
  function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2600); }

  // ---------- API ----------
  async function api(path, body) {
    const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
    const data = await res.json().catch(() => ({}));
    if (!res.ok) { const d = data.detail || data; const err = new Error(d.error || res.statusText); err.detail = d; throw err; }
    return data;
  }
  function busy(on, msg) {
    let b = canvas.querySelector('.busy');
    if (on && !b) { b = document.createElement('div'); b.className = 'busy'; canvas.appendChild(b); }
    if (b) { if (on) b.textContent = msg; else b.remove(); }
    ['askBtn', 'runBtn', 'initBtn'].forEach(id => { $(id).disabled = on; });
  }

  function showResult(r, kind) {
    $('errBox').hidden = true;
    if (r.cypher) $('cypherInput').value = r.cypher;
    const tr = r.truncated ? ' warn' : '';
    $('stats').innerHTML = `
      <div><b>${r.row_count}</b><span>rows${r.truncated ? ' (capped)' : ''}</span></div>
      <div class="${tr}"><b>${r.truncated ? 'yes' : 'no'}</b><span>truncated at ${r.row_limit}</span></div>
      <div><b>${fmtMs(r.engine_ms)}</b><span>Relate engine</span></div>
      <div><b>${r.model_ms != null ? fmtMs(r.model_ms) : '—'}</b><span>model</span></div>
      <div><b>${r.graph.nodes.length}</b><span>nodes</span></div>
      <div><b>${r.graph.relationships.length}</b><span>rels</span></div>
      <div class="wide" style="grid-column: span 2"><span>${esc(kind)}${r.endpoint ? ' via ' + esc(r.endpoint) : ''}</span></div>
      <div class="wide"><span>Cypher</span><br>${esc(r.cypher || '')}</div>`;
    showAttempts(r.attempts);
    renderRows(r);
  }
  function showError(e, kind) {
    const d = e.detail || {};
    if (d.cypher) $('cypherInput').value = d.cypher;
    $('stats').innerHTML = `<div class="wide"><span>${esc(kind)} failed${d.endpoint ? ' (model ' + esc(d.endpoint) + ')' : ''}</span>${d.cypher ? '<br>' + esc(d.cypher) : ''}</div>`;
    $('errBox').hidden = false; $('errBox').textContent = d.error || e.message;
    showAttempts(d.attempts);
  }
  function showAttempts(att) {
    const box = $('attemptsBox');
    box.hidden = !att || !att.length;
    if (!att) return;
    box.open = att.length > 1;
    box.querySelector('summary').textContent = `Model attempts (${att.length})${att.length > 1 ? ': retried with the error fed back' : ''}`;
    $('attempts').innerHTML = att.map((a, i) => `<div class="attempt">#${i + 1} · ${fmtMs(a.model_ms)}\n${esc(a.cypher)}${a.error ? `\n<span class="e">${esc(a.error)}</span>` : '\n✓ ran'}</div>`).join('');
  }
  function cell(v) {
    if (v && typeof v === 'object' && v._type === 'node') return `(:${v.labels.join(':')} ${v.name ?? v.id})`;
    if (v && typeof v === 'object' && v._type === 'relationship') return `[:${v.type}]`;
    if (v && typeof v === 'object' && v._type === 'path') return v.text || `path(${v.nodes} nodes)`;
    return typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v ?? 'null');
  }
  function renderRows(r) {
    const cols = r.columns || [];
    $('rowsMeta').textContent = `${r.row_count}${r.truncated ? '+' : ''} rows${r.rows.length < r.row_count ? `, first ${r.rows.length} shown` : ''}`;
    $('rowsTable').innerHTML = `<thead><tr>${cols.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${r.rows.map(row => `<tr>${cols.map(c => { const t = cell(row[c]); return `<td title="${esc(t)}">${esc(t)}</td>`; }).join('')}</tr>`).join('')}</tbody>`;
  }
  const limit = () => Math.max(1, Math.min(2000, +$('limitInput').value || 300));

  async function loadInitial() {
    busy(true, 'Fetching the initial subgraph from Relate…');
    try { const r = await api('/api/graph'); showResult(r, 'Initial graph'); setGraph(r.graph, false); }
    catch (e) { showError(e, 'Initial graph'); }
    finally { busy(false); }
  }
  async function runCypher() {
    const q = $('cypherInput').value.trim();
    if (!q) return;
    busy(true, 'Running Cypher on Relate…');
    try {
      const r = await api('/api/cypher', { query: q, limit: limit() });
      showResult(r, 'Cypher');
      if (r.graph.nodes.length) setGraph(r.graph, $('mergeChk').checked); else toast('No graph entities returned: see the Rows table');
    } catch (e) { showError(e, 'Cypher'); }
    finally { busy(false); }
  }
  async function ask() {
    const q = $('nlInput').value.trim();
    if (!q) return;
    busy(true, `Asking ${about?.serving_endpoint || 'the model'} for Cypher…`);
    try {
      const r = await api('/api/nl2cypher', { question: q, limit: limit() });
      showResult(r, 'NL2Cypher');
      if (r.graph.nodes.length) setGraph(r.graph, $('mergeChk').checked); else toast('Tabular answer: see the Rows table');
    } catch (e) { showError(e, 'NL2Cypher'); }
    finally { busy(false); }
  }
  async function expand(n) {
    try {
      const r = await api(`/api/expand/${n.id}?limit=150`);
      const before = nodes.size;
      setGraph(r.graph, true);
      toast(`${nodes.size - before} new neighbors of ${n.caption}${r.truncated ? ' (capped at 150)' : ''}`);
      select(nodes.get(n.id));
    } catch (e) { toast(e.message); }
  }

  // ---------- search ----------
  let searchT = 0;
  $('searchInput').addEventListener('input', ev => {
    clearTimeout(searchT);
    const q = ev.target.value.trim(), box = $('searchResults');
    if (q.length < 2) { box.hidden = true; return; }
    searchT = setTimeout(async () => {
      const hits = await api('/api/search?q=' + encodeURIComponent(q)).catch(() => []);
      box.hidden = false;
      box.innerHTML = hits.length ? hits.map(h => `<button type="button" class="res" data-id="${h.id}"><i style="--c:${labelInfo(h.label).color}"></i>${esc(h.caption)}<small>${esc(h.label)}</small></button>`).join('') : '<div class="res muted">No matches</div>';
      box.querySelectorAll('.res[data-id]').forEach(b => b.onclick = async () => {
        box.hidden = true; $('searchInput').value = '';
        const hit = hits.find(h => h.id === +b.dataset.id);
        if (!nodes.has(hit.id)) setGraph({ nodes: [hit], relationships: [] }, true);
        await expand(nodes.get(hit.id));
      });
    }, 220);
  });
  document.addEventListener('click', ev => { if (!ev.target.closest('.search')) $('searchResults').hidden = true; });

  // ---------- controls ----------
  legend.addEventListener('click', ev => {
    const c = ev.target.closest('.chip'); if (!c) return;
    const l = c.dataset.label; offLabels.has(l) ? offLabels.delete(l) : offLabels.add(l);
    update(0.3);
  });
  canvas.querySelectorAll('.tg').forEach(b => b.addEventListener('click', () => {
    const on = b.getAttribute('aria-pressed') !== 'true';
    b.setAttribute('aria-pressed', String(on));
    if (b.dataset.tg === 'community') { colorBy = on ? 'community' : 'label'; update(0); if (layout === 'circular') runLayout(); }
    if (b.dataset.tg === 'labels') svg.classed('show-el', on);
  }));
  canvas.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', () => {
    const a = b.dataset.act;
    if (a === 'zin') svg.transition().duration(250).call(zoom.scaleBy, 1.35);
    if (a === 'zout') svg.transition().duration(250).call(zoom.scaleBy, 1 / 1.35);
    if (a === 'fit') fit();
    if (a === 'clear') { setGraph({ nodes: [], relationships: [] }, false); }
  }));
  $('askBtn').onclick = ask;
  $('runBtn').onclick = runCypher;
  $('initBtn').onclick = loadInitial;
  $('nlInput').addEventListener('keydown', ev => { if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ask(); } });
  $('cypherInput').addEventListener('keydown', ev => { if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) { ev.preventDefault(); runCypher(); } });
  $('examples').innerHTML = EXAMPLES.map(q => `<button type="button" class="ex">${esc(q)}</button>`).join('');
  $('examples').querySelectorAll('.ex').forEach(b => b.onclick = () => { $('nlInput').value = b.textContent; ask(); });
  window.addEventListener('resize', () => fit());
  $('layoutSel').innerHTML = Object.entries(LAYOUTS).map(([k, v]) => `<option value="${k}">${esc(v.name)}</option>`).join('');
  $('layoutSel').value = layout; $('rankSel').value = rankdir; $('rankSel').hidden = layout !== 'dagre';
  $('layoutSel').onchange = (ev) => setLayout(ev.target.value);
  $('rankSel').onchange = (ev) => setLayout('dagre', ev.target.value);
  window.addEventListener('hashchange', () => {
    const h = hashArgs(), l = LAYOUTS[h.get('layout')] ? h.get('layout') : 'force', d = h.get('rankdir') === 'LR' ? 'LR' : 'TB';
    if (l !== layout || (l === 'dagre' && d !== rankdir)) setLayout(l, d);
  });

  // ---------- How this works ----------
  const modal = $('howModal');
  $('howBtn').onclick = () => { modal.hidden = false; };
  modal.addEventListener('click', ev => { if (ev.target.closest('[data-close]')) modal.hidden = true; });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape') modal.hidden = true; });

  // ---------- diagrams (inline SVG, explicit coordinates) ----------
  const DC = { ui: '#57C7E3', be: '#8DCC93', rl: '#FFC454', nl: '#C990C0', fm: '#F79767', fa: '#9DB1B7', vo: '#4C8EDA', jb: '#ECB5C9', dt: '#6FD1C4', line: '#6E838A' };
  const svgDefs = (id) => `<defs>
      <marker id="${id}-end" viewBox="0 -5 10 10" refX="9" refY="0" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,-4.5L10,0L0,4.5Z" fill="${DC.line}"/></marker>
      <marker id="${id}-start" viewBox="0 -5 10 10" refX="1" refY="0" markerWidth="7" markerHeight="7" orient="auto"><path d="M10,-4.5L0,0L10,4.5Z" fill="${DC.line}"/></marker>
    </defs>`;
  const dBox = (x, y, w, h, title, lines, color) => `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#132027" stroke="${color}" stroke-width="1.6"/>
      <text x="${x + 14}" y="${y + 24}" fill="${color}" font-size="12.5" font-weight="700">${esc(title)}</text>
      ${lines.map((l, i) => `<text x="${x + 14}" y="${y + 45 + i * 17}" fill="#C9D5D9" font-size="11">${esc(l)}</text>`).join('')}`;
  const dPath = (id, d, both) => `<path d="${d}" fill="none" stroke="${DC.line}" stroke-width="1.6" marker-end="url(#${id}-end)"${both ? ` marker-start="url(#${id}-start)"` : ''}/>`;
  const dBadge = (x, y, t, color) => `<circle cx="${x}" cy="${y}" r="10" fill="#0B1214" stroke="${color}" stroke-width="1.6"/><text x="${x}" y="${y}" dy="0.35em" fill="${color}" font-size="10.5" font-weight="700" text-anchor="middle">${t}</text>`;
  const dLane = (x, y, t, color) => `<text x="${x}" y="${y}" fill="${color}" font-size="10.5" font-weight="700" letter-spacing="1.6">${t}</text>`;

  function archSvg(a) {
    const vol = a.store.volume_path.split('/');
    const schema = a.uc_schema.split('.').pop();
    const id = 'arch';
    return `<svg class="arch" viewBox="0 0 1100 450" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Architecture: runtime lane and data lane">
      ${svgDefs(id)}
      ${dLane(20, 26, 'RUNTIME LANE', DC.ui)}
      ${dBox(20, 56, 210, 92, 'Browser', ['index.html + app.js', 'D3 v7 force graph (vendored)', 'zoom · pan · drag · details'], DC.ui)}
      <rect x="290" y="40" width="540" height="204" rx="14" fill="none" stroke="#2A3C43" stroke-dasharray="5 4"/>
      <text x="306" y="60" fill="#8FA3A9" font-size="10.5" font-weight="700" letter-spacing="1">DATABRICKS APP · ONE PYTHON PROCESS</text>
      ${dBox(306, 72, 508, 52, 'FastAPI (uvicorn)', [], DC.be)}
      <text x="450" y="96" fill="#C9D5D9" font-size="11">/api/graph · /api/cypher · /api/nl2cypher · /api/reload · UI</text>
      ${dBox(306, 148, 230, 84, 'Relate (embedded)', [`relate-db ${a.store.relate_version} · read-only`, `timeout ${a.guardrails.statement_timeout_s}s · row cap ${a.guardrails.max_row_limit}`], DC.rl)}
      ${dBox(584, 148, 230, 84, 'NL2Cypher', ['schema-grounded prompt', 'retry once on Relate error'], DC.nl)}
      ${dBox(880, 148, 200, 84, 'FMAPI endpoint', [a.serving_endpoint, 'CAN_QUERY · app SP'], DC.fm)}
      ${dPath(id, 'M232,98 H304', true)}${dBadge(262, 98, '1', DC.ui)}
      ${dPath(id, 'M421,124 V146')}
      ${dPath(id, 'M699,124 V146')}
      ${dPath(id, 'M816,190 H878', true)}${dBadge(855, 190, '2', DC.fm)}
      ${dPath(id, 'M582,190 H538')}${dBadge(560, 190, '3', DC.rl)}

      ${dLane(20, 300, 'DATA LANE', DC.dt)}
      ${dBox(20, 330, 260, 100, 'Delta tables (source of truth)', [`${schema}.nodes`, `${schema}.edges`, 'edit with SQL / MERGE'], DC.dt)}
      ${dBox(340, 330, 240, 100, 'Build job (serverless)', ['Spark reads Delta', 'relate-db builds the .rl', 'full rebuild, ~1 s at this size'], DC.jb)}
      ${dBox(640, 330, 240, 100, 'UC Volume (.rl snapshot)', [vol.slice(0, 3).join('/') + '/', vol.slice(3, 5).join('/') + '/', vol.slice(5).join('/')], DC.vo)}
      ${dPath(id, 'M282,380 H338')}${dBadge(310, 380, 'A', DC.dt)}
      ${dPath(id, 'M582,380 H638')}${dBadge(610, 380, 'B', DC.jb)}
      ${dPath(id, 'M700,328 V272 H421 V234')}${dBadge(560, 272, 'C', DC.vo)}
      <text x="578" y="264" fill="#8FA3A9" font-size="10.5">Files API download at startup or Reload</text>
    </svg>`;
  }

  const ARCH_LEGEND = (a) => `<div class="legend-cols"><ol class="legend-list">
      <li><b>1</b> Browser ⇄ FastAPI: HTTPS JSON (graph, Cypher, NL questions, reload).</li>
      <li><b>2</b> NL2Cypher ⇄ <code>${esc(a.serving_endpoint)}</code>: schema-grounded prompt in, Cypher out (app service principal).</li>
      <li><b>3</b> Cypher runs on Relate: read-only, ${a.guardrails.statement_timeout_s}s timeout, fetch limit + 1 to report truncation.</li></ol><ol class="legend-list">
      <li><b>A</b> Build job reads the Delta tables with serverless Spark.</li>
      <li><b>B</b> relate-db writes the <code>.rl</code> on local disk; it is copied into the volume with a manifest.</li>
      <li><b>C</b> App downloads the <code>.rl</code> (Files API, READ_VOLUME) and opens it read-only, at startup or on Reload.</li>
    </ol></div>`;

  function seqSvg(a) {
    const P = [
      ['ui', 'Browser UI', 'D3 v7'], ['be', 'App backend', 'FastAPI'], ['rl', 'Relate', 'embedded, read-only'],
      ['fm', 'FMAPI', 'serving endpoint'], ['fa', 'Files API', 'app SP'], ['vo', 'UC Volume', '.rl + manifest'],
      ['jb', 'Build job', 'serverless Spark'], ['dt', 'Delta tables', 'nodes · edges'],
    ];
    const X = Object.fromEntries(P.map(([k], i) => [k, 84 + i * 133]));
    const steps = [
      ['sec', 'A · Build or refresh: job relate_graph_poc_build_graph'],
      ['msg', 'jb', 'dt', 'spark.table(nodes), spark.table(edges)'],
      ['ret', 'dt', 'jb', 'rows (props_json)'],
      ['self', 'jb', 'relate-db builds .rl on local disk'],
      ['msg', 'jb', 'vo', 'copy supply_chain.rl + manifest.json'],
      ['sec', 'B · App startup or POST /api/reload (per app instance)'],
      ['msg', 'be', 'fa', 'GET .rl + manifest (READ_VOLUME)'],
      ['msg', 'fa', 'vo', 'read file'],
      ['ret', 'fa', 'be', 'bytes → /tmp copy, Last-Modified'],
      ['msg', 'be', 'rl', 'connect(path, read_only=True)'],
      ['ret', 'rl', 'be', 'schema: labels · rel types · keys'],
      ['self', 'be', 'swap connection on the query thread'],
      ['sec', 'C · Natural-language question'],
      ['msg', 'ui', 'be', 'POST /api/nl2cypher'],
      ['msg', 'be', 'fm', 'schema-grounded prompt + question'],
      ['ret', 'fm', 'be', 'Cypher'],
      ['msg', 'be', 'rl', 'execute: 10 s timeout, fetch limit + 1'],
      ['alt', 'If Relate rejects the Cypher (one retry)'],
      ['ret', 'rl', 'be', 'error'],
      ['msg', 'be', 'fm', 'prompt + failed Cypher + error'],
      ['ret', 'fm', 'be', 'corrected Cypher'],
      ['msg', 'be', 'rl', 'execute corrected Cypher'],
      ['end'],
      ['ret', 'rl', 'be', 'nodes · relationships · rows'],
      ['ret', 'be', 'ui', 'graph JSON + Cypher, rows, engine/model ms'],
      ['self', 'ui', 'D3 force layout renders nodes and edges'],
    ];
    const W = 1100, top = 64;
    let y = top + 18, n = 0, out = [], bands = [], frame = null;
    const tw = (s) => s.length * 6 + 12;
    const label = (x, yy, s, anchor = 'middle') => {
      const w = tw(s), rx = anchor === 'middle' ? x - w / 2 : anchor === 'start' ? x - 4 : x - w + 4;
      return `<rect x="${rx}" y="${yy - 12}" width="${w}" height="16" rx="4" fill="#0E181C"/><text x="${x}" y="${yy}" fill="#DCE5E8" font-size="10.5" text-anchor="${anchor}">${esc(s)}</text>`;
    };
    for (const s of steps) {
      if (s[0] === 'sec') { bands.push(`<rect x="10" y="${y - 2}" width="${W - 20}" height="24" rx="6" fill="#16262D"/><text x="22" y="${y + 14}" fill="#8FA3A9" font-size="10.5" font-weight="700" letter-spacing="1">${esc(s[1].toUpperCase())}</text>`); y += 44; continue; }
      if (s[0] === 'alt') { frame = { y0: y - 6, t: s[1] }; y += 36; continue; }
      if (s[0] === 'end') {
        const x0 = X.be - 50, x1 = X.fm + 66;
        out.push(`<rect x="${x0}" y="${frame.y0}" width="${x1 - x0}" height="${y - frame.y0 - 10}" rx="6" fill="none" stroke="#C990C0" stroke-dasharray="4 3"/><rect x="${x0}" y="${frame.y0}" width="${tw(frame.t) + 28}" height="18" rx="4" fill="#2A1F2C"/><text x="${x0 + 8}" y="${frame.y0 + 13}" fill="#E1B8DA" font-size="10.5" font-weight="700">alt · ${esc(frame.t)}</text>`);
        y += 6; continue;
      }
      n += 1;
      const txt = `${n}. ${s[s.length - 1]}`;
      if (s[0] === 'self') {
        const x = X[s[1]], left = x + 36 + tw(txt) > W - 10;
        const d = left ? `M${x},${y} h-28 v16 h26` : `M${x},${y} h28 v16 h-26`;
        out.push(`<path d="${d}" fill="none" stroke="${DC.line}" stroke-width="1.5" marker-end="url(#seq-end)"/>`);
        out.push(label(left ? x - 36 : x + 36, y + 12, txt, left ? 'end' : 'start'));
        y += 50; continue;
      }
      const xa = X[s[1]], xb = X[s[2]], dir = Math.sign(xb - xa);
      out.push(`<line x1="${xa}" y1="${y}" x2="${xb - dir * 2}" y2="${y}" stroke="${DC.line}" stroke-width="1.5"${s[0] === 'ret' ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#seq-end)"/>`);
      out.push(label((xa + xb) / 2, y - 6, txt));
      y += 34;
    }
    const H = y + 6;
    const heads = P.map(([k, t, sub]) => `
      <line x1="${X[k]}" y1="${top}" x2="${X[k]}" y2="${H - 8}" stroke="#2A3C43" stroke-dasharray="3 4"/>
      <rect x="${X[k] - 62}" y="10" width="124" height="${top - 16}" rx="9" fill="#132027" stroke="${DC[k]}" stroke-width="1.6"/>
      <text x="${X[k]}" y="30" fill="${DC[k]}" font-size="12" font-weight="700" text-anchor="middle">${t}</text>
      <text x="${X[k]}" y="45" fill="#A9BBC0" font-size="10" text-anchor="middle">${sub}</text>`).join('');
    return `<svg class="arch" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Sequence diagram: build, load and query flows">
      ${svgDefs('seq')}${bands.join('')}${heads}${out.join('')}</svg>`;
  }

  // ---------- snapshot / reload ----------
  const fmtTime = (s) => { if (!s) return '—'; const d = new Date(s); return isNaN(d) ? s : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'; };
  function snapshotLine(st) {
    const m = st.manifest || {};
    return `${fmtTime(m.built_at_utc || st.file_last_modified)} · ${(st.node_count ?? 0).toLocaleString()} nodes · ${(st.relationship_count ?? 0).toLocaleString()} rels`;
  }
  async function refreshSnapshot() {
    try {
      const s = await api('/api/snapshot');
      const pill = $('snapPill');
      if (pill) {
        pill.classList.toggle('stale', s.newer_available);
        pill.title = `Loaded ${fmtTime(s.loaded.loaded_at_utc)} (${s.loaded.loaded_reason}); file last modified ${s.loaded_last_modified || '—'}; volume now ${s.volume_last_modified || '—'}`;
        pill.querySelector('.tag').textContent = s.newer_available ? 'newer in volume' : '';
      }
      const box = $('snapBox');
      if (box) box.innerHTML = snapshotHtml(s);
    } catch (e) { /* non-fatal */ }
  }
  function snapshotHtml(s) {
    const st = s.loaded, m = st.manifest || {};
    return `<dl class="kv">
      <dt>file</dt><dd><code>${esc(st.volume_path)}</code></dd>
      <dt>built</dt><dd>${esc(fmtTime(m.built_at_utc))}${m.source_tables ? ` from ${esc(m.source_tables.join(', '))}` : ''}</dd>
      <dt>last modified</dt><dd>${esc(st.file_last_modified || '—')}</dd>
      <dt>loaded</dt><dd>${esc(fmtTime(st.loaded_at_utc))} (${esc(st.loaded_reason)}, ${st.open_seconds}s, ${(st.bytes / 1048576).toFixed(2)} MB)</dd>
      <dt>contents</dt><dd>${st.node_count.toLocaleString()} nodes · ${st.relationship_count.toLocaleString()} relationships</dd>
      <dt>volume now</dt><dd>${esc(s.volume_last_modified || '—')} ${s.newer_available ? '<b class="warnt">newer than loaded: click Reload graph</b>' : '(same as loaded)'}</dd>
      <dt>instance</dt><dd><code>${esc(s.instance)}</code></dd></dl>`;
  }
  async function reloadGraph() {
    const b = $('reloadBtn');
    b.disabled = true; b.textContent = 'Reloading…';
    try {
      const r = await api('/api/reload', {});
      const bf = r.before;
      toast(`Reloaded: ${bf.node_count}→${r.loaded.node_count} nodes, ${bf.relationship_count}→${r.loaded.relationship_count} rels`);
      refreshSnapshot();
      renderAbout(await api('/api/about'));
      await loadInitial();
    } catch (e) { toast(e.message); }
    finally { b.disabled = false; b.textContent = 'Reload graph'; refreshSnapshot(); }
  }
  $('reloadBtn').onclick = reloadGraph;

  function updateHtml(a) {
    const fq = a.uc_schema;
    return `<ol class="steps">
      <li><b>Change the Delta tables</b> (the source of truth). Any SQL works: INSERT, UPDATE, MERGE, or a pipeline that writes them.
<pre>-- add a supplier and connect it to a part
INSERT INTO ${esc(fq)}.nodes VALUES ('SUP-061', 'Supplier', 'Acme Castings',
  '{"id":"SUP-061","name":"Acme Castings","country":"USA","tier":1,"risk_score":0.2}');
INSERT INTO ${esc(fq)}.edges VALUES ('SUP-061', 'PRT-0001', 'SUPPLIES',
  '{"unit_price":9.5,"lead_time_days":14,"share_pct":10.0}');</pre></li>
      <li><b>Rebuild the .rl</b> with the job <code>${esc(a.build_job)}</code> (Jobs UI "Run now", or from the repo:
        <code>databricks bundle run ${esc(a.bundle_job_key)} -p &lt;profile&gt;</code>). It keeps existing tables (seeds only if missing, or with <code>reseed=true</code>), reads them, writes a new <code>.rl</code> and manifest to the volume.</li>
      <li><b>Load it in the app</b>: click <b>Reload graph</b> (top right) or <code>POST /api/reload</code>. The app downloads the new file, opens it read-only, and swaps the connection on its query thread, so in-flight queries finish on the old snapshot. Reload applies to the <b>app instance that serves the request</b>; with several instances, reload each or restart the app.</li>
    </ol>
    <p class="note"><b>What is incremental:</b> only the Delta edits. The <code>.rl</code> is a derived, read-only snapshot and is rebuilt in full from the tables on every job run (under a second for this graph; the run time is mostly job startup). Reload replaces the whole file in the app. There is no live sync: the app serves the snapshot it last loaded, shown below and in the header.</p>
    <h4>Loaded snapshot</h4><div id="snapBox"></div>`;
  }

  function renderAbout(a) {
    about = a;
    $('modelName').textContent = 'model: ' + a.serving_endpoint;
    $('pills').innerHTML = `
      <span class="pill" title="Graph engine"><b>ENGINE</b> Relate ${esc(a.store.relate_version)} · embedded · read-only</span>
      <span class="pill" title="${esc(a.store.volume_path)}"><b>STORE</b> ${esc(a.store.volume_path)}</span>
      <span class="pill" id="snapPill"><b>SNAPSHOT</b> ${esc(snapshotLine(a.store))} <span class="tag"></span></span>
      <span class="pill"><b>NL2CYPHER</b> ${esc(a.serving_endpoint)}</span>`;
    $('foot').innerHTML = `<span><b>Viz</b> custom JS + D3 v7</span><span><b>Engine</b> Relate ${esc(a.store.relate_version)} in-process</span><span><b>Store</b> ${esc(a.store.volume_path)}</span><span><b>Opened</b> ${esc(a.store.open_mode)}</span><span><b>Guardrails</b> read-only · ${a.guardrails.statement_timeout_s}s timeout · row cap ≤ ${a.guardrails.max_row_limit}</span><span><b>Auth</b> ${esc(a.auth)}</span>`;
    $('howBody').innerHTML = `
      <div class="facts">
        <div class="fact"><div class="k">Visualization</div><div class="v">Custom vanilla JavaScript + <b>D3 v7</b> (zoom/pan, drag, click for details) with six layouts: D3 force, Fruchterman-Reingold, ForceAtlas2, hierarchical (dagre), circular and grid. D3, dagre and graphology are vendored under <code>/static/vendor/</code>; no CDN. <b>No Neo4j Browser, Bloom or NVL.</b></div></div>
        <div class="fact"><div class="k">Graph engine</div><div class="v"><b>Relate ${esc(a.store.relate_version)}</b> (<code>relate-db</code>), an embedded Cypher database running <b>inside this app's Python process</b>. No database server. Every node on the canvas was fetched by it.</div></div>
        <div class="fact"><div class="k">Graph storage</div><div class="v">One Relate <code>.rl</code> file in a Unity Catalog volume:<br><code>${esc(a.store.volume_path)}</code><br>${esc(a.store.open_mode)}.</div></div>
        <div class="fact"><div class="k">NL2Cypher</div><div class="v">FMAPI endpoint <code>${esc(a.serving_endpoint)}</code>, bound as an app resource and called with the app's service principal. The prompt carries the live schema (labels, relationship types, property keys, known values) and examples; a Relate error is fed back once for a retry.</div></div>
        <div class="fact"><div class="k">Guardrails</div><div class="v"><b>Read-only</b> connection; <b>${a.guardrails.statement_timeout_s}s</b> statement timeout; fetch limit + 1 so truncation is reported (max <b>${a.guardrails.max_row_limit}</b>); ${esc(a.guardrails.blocked)} blocked.</div></div>
        <div class="fact"><div class="k">Data pipeline</div><div class="v">Delta tables <code>${esc(a.uc_schema)}.nodes</code> / <code>.edges</code> are the source of truth. The job <code>${esc(a.build_job)}</code> builds the <code>.rl</code> snapshot from them.</div></div>
      </div>
      <h4>Graph layout</h4>
      <div id="layoutBox"></div>
      <h4>Architecture</h4>
      ${archSvg(a)}
      ${ARCH_LEGEND(a)}
      <h4>Sequence: build, load, query</h4>
      ${seqSvg(a)}
      <h4>How the graph gets updated</h4>
      ${updateHtml(a)}
      <h4>Per query</h4>
      <ul><li>The <b>Last query</b> card shows the generated Cypher, row count, whether the row cap truncated the result, <b>Relate engine time</b> and <b>model time</b>, plus each model attempt.</li>
      <li>Initial view: <code>${esc(a.initial_cypher.replace(/\n/g, ' '))}</code></li>
      <li>Running in a Databricks App: <b>${a.running_in_databricks_app ? 'yes' : 'no (local dev)'}</b>.</li></ul>`;
    if (!selected) renderPanel(null);
    renderLayoutBox();
    refreshSnapshot();
  }

  // ---------- boot ----------
  api('/api/about').then(renderAbout).catch(e => { $('pills').innerHTML = `<span class="pill">about failed: ${esc(e.message)}</span>`; });
  renderPanel(null);
  Layouts.warm();
  loadInitial();
  setInterval(refreshSnapshot, 60000);
})();
