/* Static graph layouts for the viewer. Each layout takes the visible nodes ({id, label, r, caption, group})
   and edges ({s, t}) and resolves to a Map id -> {x, y}. Nothing here touches the DOM. */
(() => {
  const byId = (a, b) => a.id - b.id;

  // Deterministic start positions (sunflower spiral over sorted ids), so a layout is repeatable for a subgraph.
  function spiral(nodes, step) {
    const ga = Math.PI * (3 - Math.sqrt(5)), out = new Map();
    [...nodes].sort(byId).forEach((n, i) => {
      const rr = step * Math.sqrt(i + 0.5);
      out.set(n.id, { x: rr * Math.cos(i * ga), y: rr * Math.sin(i * ga) });
    });
    return out;
  }

  // Short collision pass so large nodes and their captions don't sit on top of each other.
  function separate(nodes, pos, pad = 8, iters = 30) {
    const sim = nodes.map(n => ({ id: n.id, r: n.r, x: pos.get(n.id).x, y: pos.get(n.id).y }));
    const s = d3.forceSimulation(sim).force('c', d3.forceCollide(d => d.r + pad).iterations(2)).stop();
    for (let i = 0; i < iters; i++) s.tick();
    sim.forEach(d => pos.set(d.id, { x: d.x, y: d.y }));
    return pos;
  }

  // Rescale so the median nearest-neighbour distance is `target` px (FA2 coordinates have no natural unit).
  function scaleToSpacing(nodes, pos, target) {
    const pts = nodes.map(n => [pos.get(n.id).x, pos.get(n.id).y]);
    if (pts.length < 2) return pos;
    const nn = pts.map((p, i) => {
      let best = Infinity;
      for (let j = 0; j < pts.length; j++) if (j !== i) { const d = Math.hypot(p[0] - pts[j][0], p[1] - pts[j][1]); if (d < best) best = d; }
      return best;
    }).filter(v => v > 0 && isFinite(v)).sort((a, b) => a - b);
    if (!nn.length) return pos;
    const k = target / nn[Math.floor(nn.length / 2)];
    pos.forEach((p, id) => pos.set(id, { x: p.x * k, y: p.y * k }));
    return pos;
  }

  // Fruchterman & Reingold (1991): repulsion k^2/d, attraction d^2/k, k = sqrt(area/n), linear cooling of the
  // temperature that caps each step. Repulsion uses the paper's grid variant (only pairs closer than 2k).
  function fruchtermanReingold(nodes, edges, opts = {}) {
    const n = nodes.length, iters = opts.iterations ?? 300;
    if (!n) return new Map();
    const C = opts.spacing ?? 95, area = C * C * n, k = Math.sqrt(area / n), side = Math.sqrt(area);
    const idx = new Map(nodes.map((d, i) => [d.id, i]));
    const start = spiral(nodes, k * 0.5);
    const X = new Float64Array(n), Y = new Float64Array(n), DX = new Float64Array(n), DY = new Float64Array(n);
    nodes.forEach((d, i) => { const p = start.get(d.id); X[i] = p.x; Y[i] = p.y; });
    const E = edges.map(e => [idx.get(e.s), idx.get(e.t)]).filter(([a, b]) => a !== b);
    const cell = 2 * k, cell2 = cell * cell, k2 = k * k, t0 = side / 10, half = side / 2;
    const G = Math.ceil(side / cell) + 2, head = new Int32Array(G * G), next = new Int32Array(n), CX = new Int32Array(n), CY = new Int32Array(n);
    for (let it = 0; it < iters; it++) {
      DX.fill(0); DY.fill(0); head.fill(-1);
      for (let i = 0; i < n; i++) {
        const gx = CX[i] = Math.min(G - 1, Math.floor((X[i] + half) / cell)), gy = CY[i] = Math.min(G - 1, Math.floor((Y[i] + half) / cell));
        next[i] = head[gy * G + gx]; head[gy * G + gx] = i;
      }
      for (let i = 0; i < n; i++) {
        for (let ox = -1; ox <= 1; ox++) {
          const gx = CX[i] + ox; if (gx < 0 || gx >= G) continue;
          for (let oy = -1; oy <= 1; oy++) {
            const gy = CY[i] + oy; if (gy < 0 || gy >= G) continue;
            for (let j = head[gy * G + gx]; j !== -1; j = next[j]) {
              if (j <= i) continue;
              let dx = X[i] - X[j], dy = Y[i] - Y[j], d2 = dx * dx + dy * dy;
              if (d2 > cell2) continue;
              if (d2 < 1e-4) { dx = (i - j) * 0.01; dy = 0.01; d2 = dx * dx + dy * dy; }
              const f = k2 / d2;
              DX[i] += dx * f; DY[i] += dy * f; DX[j] -= dx * f; DY[j] -= dy * f;
            }
          }
        }
      }
      for (const [a, b] of E) {
        const dx = X[a] - X[b], dy = Y[a] - Y[b], d = Math.sqrt(dx * dx + dy * dy) || 0.01, f = d / k;
        DX[a] -= dx * f; DY[a] -= dy * f; DX[b] += dx * f; DY[b] += dy * f;
      }
      const t = t0 * (1 - it / iters) + 0.5;
      for (let i = 0; i < n; i++) {
        const d = Math.sqrt(DX[i] * DX[i] + DY[i] * DY[i]) || 1, s = Math.min(d, t) / d;
        X[i] = Math.max(-half, Math.min(half, X[i] + DX[i] * s));
        Y[i] = Math.max(-half, Math.min(half, Y[i] + DY[i] * s));
      }
    }
    const pos = new Map(nodes.map((d, i) => [d.id, { x: X[i], y: Y[i] }]));
    return separate(nodes, pos);
  }

  // Library-backed kernels (layout-core.js) run in a Web Worker so big layouts don't freeze the page;
  // if workers are unavailable they run on the main thread.
  let worker = null, workerSeq = 0;
  const pending = new Map();
  function getWorker() {
    if (worker === false) return null;
    try {
      if (!worker) {
        worker = new Worker('/static/layout.worker.js');
        worker.onmessage = (ev) => { const p = pending.get(ev.data.seq); if (!p) return; pending.delete(ev.data.seq); ev.data.error ? p.reject(new Error(ev.data.error)) : p.resolve(ev.data); };
        worker.onerror = () => { worker = false; pending.forEach(p => p.reject(new Error('layout worker failed'))); pending.clear(); };
      }
      return worker;
    } catch (e) { worker = false; return null; }
  }
  // A newer request supersedes a running one: the busy worker is terminated rather than left to finish.
  function cancel() {
    if (!worker || !pending.size) return;
    worker.terminate(); worker = null;
    pending.forEach(p => p.reject(Object.assign(new Error('superseded'), { superseded: true }))); pending.clear();
  }
  async function kernel(kind, input) {
    cancel();
    const w = getWorker();
    if (w) {
      try {
        const seq = ++workerSeq;
        const res = await new Promise((resolve, reject) => { pending.set(seq, { resolve, reject }); w.postMessage({ seq, kind, input }); });
        return { raw: res.positions, where: 'Web Worker' };
      } catch (e) { if (e.superseded) throw e; console.warn('layout worker:', e.message); }
    }
    return { raw: LayoutCore[kind](input), where: 'main thread' };
  }
  const toMap = (nodes, raw) => new Map(nodes.map(d => [d.id, { x: raw[d.id][0], y: raw[d.id][1] }]));

  // ForceAtlas2 (Jacomy et al. 2014). Iterations and Barnes-Hut are chosen by size so the run stays near
  // ~2 s on the largest result the app returns (814 nodes).
  const fa2Iterations = (n) => n <= 300 ? 500 : n <= 600 ? 300 : 200;
  async function forceAtlas2(nodes, edges) {
    if (!nodes.length) return { pos: new Map() };
    const start = spiral(nodes, 10);
    const { raw, where } = await kernel('fa2', {
      nodes: nodes.map(d => ({ id: d.id, x: start.get(d.id).x, y: start.get(d.id).y, size: d.r })),
      edges: edges.map(e => [e.s, e.t]),
      iterations: fa2Iterations(nodes.length),
    });
    const pos = scaleToSpacing(nodes, toMap(nodes, raw), 64);
    return { pos: separate(nodes, pos), where };
  }

  // Layered (Sugiyama-style) layout with dagre: cycle removal, ranking, crossing reduction, Brandes-Koepf
  // coordinates. network-simplex ranking is the tightest but superlinear; tight-tree is used on big results.
  async function hierarchical(nodes, edges, opts = {}) {
    if (!nodes.length) return { pos: new Map() };
    const lr = opts.rankdir === 'LR';
    const ranker = edges.length > 500 ? 'tight-tree' : 'network-simplex';
    const { raw, where } = await kernel('layered', {
      graph: { rankdir: lr ? 'LR' : 'TB', nodesep: lr ? 14 : 22, ranksep: lr ? 120 : 80, ranker },
      nodes: nodes.map(d => ({ id: d.id, w: lr ? 2 * d.r + 10 : Math.max(2 * d.r + 10, 64), h: 2 * d.r + 22 })),
      edges: edges.map(e => [e.s, e.t]),
    });
    return { pos: toMap(nodes, raw), where, ranker };
  }

  // Nodes on one circle, grouped (by label or community) so each group is a contiguous arc.
  function circular(nodes, edges, opts = {}) {
    const deg = new Map(nodes.map(d => [d.id, 0]));
    edges.forEach(e => { deg.set(e.s, (deg.get(e.s) || 0) + 1); deg.set(e.t, (deg.get(e.t) || 0) + 1); });
    const groups = d3.groups(nodes, d => d.group).sort((a, b) => b[1].length - a[1].length || String(a[0]).localeCompare(String(b[0])));
    const gap = 46, pad = 10;
    const order = groups.flatMap(([, list], gi) => [...list].sort((a, b) => deg.get(b.id) - deg.get(a.id) || a.caption.localeCompare(b.caption)).map((d, i) => ({ d, lead: i === 0 && gi > 0 ? gap : 0 })));
    const arc = order.map(({ d, lead }) => lead + 2 * d.r + pad);
    const C = Math.max(arc.reduce((a, b) => a + b, 0), 2 * Math.PI * 60), R = C / (2 * Math.PI);
    const out = new Map();
    let acc = 0;
    order.forEach(({ d, lead }, i) => {
      acc += lead + d.r + pad / 2;
      const th = acc / R - Math.PI / 2;
      out.set(d.id, { x: R * Math.cos(th), y: R * Math.sin(th) });
      acc += d.r + pad / 2;
    });
    return out;
  }

  // Row-major grid sorted by label, then caption; cells sized for the largest node plus its caption.
  function grid(nodes) {
    const sorted = [...nodes].sort((a, b) => a.label.localeCompare(b.label) || a.caption.localeCompare(b.caption) || a.id - b.id);
    const maxR = d3.max(nodes, d => d.r) || 16, cw = Math.max(2 * maxR + 84, 110), ch = 2 * maxR + 34;
    const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length * ch / cw * 1.6)));
    return new Map(sorted.map((d, i) => [d.id, { x: (i % cols) * cw, y: Math.floor(i / cols) * ch }]));
  }

  window.Layouts = { fruchtermanReingold, forceAtlas2, hierarchical, circular, grid, cancel, warm: () => { getWorker(); } };
})();
