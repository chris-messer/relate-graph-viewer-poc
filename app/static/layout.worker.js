/* Runs ForceAtlas2 and dagre off the main thread with the same vendored code the page uses. */
importScripts('/static/vendor/graphology.umd.min.js', '/static/vendor/graphology-layout-forceatlas2.umd.js',
  '/static/vendor/dagre.min.js', '/static/layout-core.js');

self.onmessage = (ev) => {
  const { seq, kind, input } = ev.data;
  try {
    const t0 = performance.now();
    const positions = LayoutCore[kind](input);
    self.postMessage({ seq, positions, ms: performance.now() - t0 });
  } catch (e) {
    self.postMessage({ seq, error: String((e && e.message) || e) });
  }
};
