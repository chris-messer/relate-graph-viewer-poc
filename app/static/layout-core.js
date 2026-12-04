/* Library-backed layout kernels shared by the page and layout.worker.js. Plain data in, {id: [x, y]} out. */
(function (root) {
  // ForceAtlas2 (Jacomy et al. 2014) via graphology-layout-forceatlas2.
  function fa2(input) {
    const g = new graphology.Graph({ type: 'undirected', multi: false });
    input.nodes.forEach(d => g.addNode(d.id, { x: d.x, y: d.y, size: d.size }));
    input.edges.forEach(([s, t]) => { if (s !== t && !g.hasEdge(s, t)) g.addEdge(s, t); });
    const fa = root.graphologyLayoutForceAtlas2;
    const settings = Object.assign(fa.inferSettings(g), { barnesHutOptimize: g.order > 300, gravity: 1, scalingRatio: 10, linLogMode: false });
    fa.assign(g, { iterations: input.iterations, settings });
    const out = {};
    g.forEachNode((id, a) => { out[id] = [a.x, a.y]; });
    return out;
  }

  // Layered (Sugiyama-style) layout via dagre.
  function layered(input) {
    const g = new root.dagre.graphlib.Graph({ multigraph: true });
    g.setGraph(input.graph);
    g.setDefaultEdgeLabel(() => ({}));
    input.nodes.forEach(d => g.setNode(String(d.id), { width: d.w, height: d.h }));
    input.edges.forEach(([s, t], i) => { if (s !== t) g.setEdge(String(s), String(t), {}, 'e' + i); });
    root.dagre.layout(g);
    const out = {};
    input.nodes.forEach(d => { const p = g.node(String(d.id)); out[d.id] = [p.x, p.y]; });
    return out;
  }

  root.LayoutCore = { fa2, layered };
})(typeof globalThis !== 'undefined' ? globalThis : self);
