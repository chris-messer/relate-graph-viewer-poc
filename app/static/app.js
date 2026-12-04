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
    fitOnEnd = true;
    setTimeout(fit, merge ? 400 : 900);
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
          .on('start', (ev, n) => { if (!ev.active) sim.alphaTarget(0.25).restart(); n.fx = n.x; n.fy = n.y; hideTip(); })
          .on('drag', (ev, n) => { n.fx = ev.x; n.fy = ev.y; })
          .on('end', (ev, n) => { if (!ev.active) sim.alphaTarget(0); n.fx = null; n.fy = null; }));
      return g;
    });
    paint();
    sim.nodes(vn);
    sim.force('link').links(ve);
    if (alpha > 0) sim.alpha(alpha).restart();

    const all = d3.rollup([...nodes.values()], v => v.length, n => n.label);
    const vis = d3.rollup(vn, v => v.length, n => n.label);
    legend.innerHTML = [...all.keys()].sort().map(l => `<button type="button" class="chip" data-label="${esc(l)}" aria-pressed="${!offLabels.has(l)}"><i style="--c:${labelInfo(l).color}"></i>${esc(labelInfo(l).name || l)}<b>${vis.get(l) || 0}/${all.get(l)}</b></button>`).join('');
    const ck = $('commKey');
    ck.hidden = colorBy !== 'community' || !vn.length;
    ck.innerHTML = '<span>Communities (label propagation)</span>' + c.sizes.slice(0, 8).map((s, i) => `<span><i style="--c:${COMMC[i % COMMC.length]}"></i>${s}</span>`).join('') + (c.sizes.length > 8 ? `<span>+${c.sizes.length - 8} more</span>` : '');
    meta.textContent = `${vn.length} nodes · ${ve.length} relationships on canvas`;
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
    if (b.dataset.tg === 'community') { colorBy = on ? 'community' : 'label'; update(0); }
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

  // ---------- How this works ----------
  const modal = $('howModal');
  $('howBtn').onclick = () => { modal.hidden = false; };
  modal.addEventListener('click', ev => { if (ev.target.closest('[data-close]')) modal.hidden = true; });
  document.addEventListener('keydown', ev => { if (ev.key === 'Escape') modal.hidden = true; });

  function archSvg(a) {
    const box = (x, y, w, h, title, lines, color) => `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" fill="#132027" stroke="${color}" stroke-width="1.6"/>
      <text x="${x + 12}" y="${y + 22}" fill="${color}" font-size="12.5" font-weight="700">${esc(title)}</text>
      ${lines.map((l, i) => `<text x="${x + 12}" y="${y + 42 + i * 16}" fill="#C9D5D9" font-size="11">${esc(l)}</text>`).join('')}`;
    const arrow = (x1, y1, x2, y2, label, lx, ly) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#6E838A" stroke-width="1.6" marker-end="url(#arch-ar)"/>${label ? `<text x="${lx}" y="${ly}" fill="#8FA3A9" font-size="10.5" text-anchor="middle">${esc(label)}</text>` : ''}`;
    const vol = a.store.volume_path, ep = a.serving_endpoint;
    return `<svg class="arch" viewBox="0 0 1040 400" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Architecture diagram">
      <defs><marker id="arch-ar" viewBox="0 -5 10 10" refX="9" refY="0" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,-4.5L10,0L0,4.5Z" fill="#6E838A"/></marker></defs>
      ${box(20, 30, 230, 120, 'Browser', ['index.html + app.js (vanilla JS)', 'D3 v7 force layout (vendored)', 'zoom · pan · drag · details', 'no Neo4j Browser / Bloom / NVL'], '#57C7E3')}
      <rect x="300" y="14" width="420" height="250" rx="14" fill="none" stroke="#2A3C43" stroke-dasharray="5 4"/>
      <text x="314" y="34" fill="#8FA3A9" font-size="11" font-weight="700">DATABRICKS APP CONTAINER (one Python process)</text>
      ${box(318, 46, 384, 70, 'FastAPI (uvicorn)', ['/api/graph · /api/cypher · /api/nl2cypher · /api/schema · /api/about', 'serves the static JS/D3 frontend'], '#8DCC93')}
      ${box(318, 132, 186, 118, 'Relate (embedded)', [`relate-db ${a.store.relate_version}`, 'read_only=True', `timeout ${a.guardrails.statement_timeout_s}s · cap ${a.guardrails.max_row_limit}`, 'fetch limit+1 → truncation'], '#FFC454')}
      ${box(516, 132, 186, 118, 'NL2Cypher', ['schema-grounded prompt', 'labels · rel types · keys', 'examples · retry once', 'on Relate error'], '#C990C0')}
      ${box(790, 46, 230, 90, 'FMAPI serving endpoint', [ep, 'app resource: CAN_QUERY', 'auth: app service principal'], '#F79767')}
      ${box(790, 180, 230, 108, 'UC Volume (.rl file)', [vol.split('/').slice(0, 3).join('/') + '/', vol.split('/').slice(3, 5).join('/') + '/', vol.split('/').slice(5).join('/'), 'app resource: READ_VOLUME'], '#4C8EDA')}
      ${box(300, 300, 300, 84, 'Delta tables (source of truth)', [`${a.uc_schema}.nodes`, `${a.uc_schema}.edges`], '#6FD1C4')}
      ${box(660, 310, 360, 74, 'Build job (serverless)', ['Spark reads Delta → relate-db builds .rl', '→ copied into the UC volume'], '#ECB5C9')}
      ${arrow(250, 90, 316, 82, 'HTTPS', 275, 104)}
      ${arrow(702, 190, 788, 100, 'chat completions', 750, 136)}
      ${arrow(788, 240, 506, 200, 'startup: read .rl', 652, 238)}
      ${arrow(600, 342, 658, 342, '', 0, 0)}
      ${arrow(880, 308, 880, 288, '', 0, 0)}
    </svg>`;
  }

  function renderAbout(a) {
    about = a;
    $('modelName').textContent = 'model: ' + a.serving_endpoint;
    $('pills').innerHTML = `
      <span class="pill" title="Graph engine"><b>ENGINE</b> Relate ${esc(a.store.relate_version)} · embedded · read-only</span>
      <span class="pill" title="${esc(a.store.volume_path)}"><b>STORE</b> ${esc(a.store.volume_path)}</span>
      <span class="pill"><b>NL2CYPHER</b> ${esc(a.serving_endpoint)}</span>`;
    $('foot').innerHTML = `<span><b>Viz</b> custom JS + D3 v7</span><span><b>Engine</b> Relate ${esc(a.store.relate_version)} in-process</span><span><b>Store</b> ${esc(a.store.volume_path)}</span><span><b>Opened</b> ${esc(a.store.open_mode)}</span><span><b>Guardrails</b> read-only · ${a.guardrails.statement_timeout_s}s timeout · row cap ≤ ${a.guardrails.max_row_limit}</span><span><b>Auth</b> ${esc(a.auth)}</span>`;
    $('howBody').innerHTML = `
      <div class="facts">
        <div class="fact"><div class="k">Visualization</div><div class="v">Custom vanilla JavaScript + <b>D3 v7</b> (force-directed layout, zoom/pan, drag, click for details). D3 is vendored at <code>/static/vendor/d3.v7.min.js</code>. <b>No Neo4j Browser, Bloom or NVL.</b></div></div>
        <div class="fact"><div class="k">Graph engine</div><div class="v"><b>Relate ${esc(a.store.relate_version)}</b> (Python package <code>relate-db</code>), an embedded Cypher database running <b>inside this app's Python process</b>. There is no database server. Every node on the canvas was fetched by it.</div></div>
        <div class="fact"><div class="k">Graph storage</div><div class="v">A single Relate <code>.rl</code> file in a Unity Catalog volume:<br><code>${esc(a.store.volume_path)}</code><br>At startup: ${esc(a.store.open_mode)} (${(a.store.bytes / 1048576).toFixed(2)} MB, ${a.store.open_seconds}s).</div></div>
        <div class="fact"><div class="k">NL2Cypher</div><div class="v">Questions go to the Foundation Model API serving endpoint <code>${esc(a.serving_endpoint)}</code>, bound to the app as a resource and called with the app's service principal. The prompt carries the live graph schema (labels, relationship types, property keys, known values) plus example queries. If Relate rejects the Cypher, the error is fed back once for a retry.</div></div>
        <div class="fact"><div class="k">Guardrails</div><div class="v">Connection opened <b>read-only</b>; per-statement timeout <b>${a.guardrails.statement_timeout_s}s</b>; rows fetched with a cap (limit + 1, so truncation is reported), max <b>${a.guardrails.max_row_limit}</b>; ${esc(a.guardrails.blocked)} blocked.</div></div>
        <div class="fact"><div class="k">Data pipeline</div><div class="v">${esc(a.data_build)}. Delta tables <code>${esc(a.uc_schema)}.nodes</code> and <code>.edges</code> are the source of truth.</div></div>
      </div>
      <h4>Architecture</h4>
      ${archSvg(a)}
      <h4>Per query</h4>
      <ul><li>The <b>Last query</b> card shows the generated Cypher, row count, whether the row cap truncated the result, <b>Relate engine time</b> and <b>model time</b>, plus each model attempt.</li>
      <li>Initial view: <code>${esc(a.initial_cypher.replace(/\n/g, ' '))}</code></li>
      <li>Graph size: ${a.graph.nodes.toLocaleString()} nodes, ${a.graph.relationships.toLocaleString()} relationships. Running in a Databricks App: <b>${a.running_in_databricks_app ? 'yes' : 'no (local dev)'}</b>.</li></ul>`;
    if (!selected) renderPanel(null);
  }

  // ---------- boot ----------
  api('/api/about').then(renderAbout).catch(e => { $('pills').innerHTML = `<span class="pill">about failed: ${esc(e.message)}</span>`; });
  renderPanel(null);
  loadInitial();
})();
