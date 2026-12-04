# Relate graph viewer POC (Databricks App)

A lightweight, Neo4j-free graph viewer that runs as a Databricks App:

![Supply-chain graph viewer with the initial graph rendered](docs/images/viewer-initial-graph.png)
*The viewer on startup: 147 nodes from the 814-node supply chain, served by Relate inside the app.*

- **Visualization**: custom vanilla JavaScript + **D3 v7** (colors by label or community, zoom/pan, drag, click
  for details, double-click to expand neighbors, search) with six layouts: D3 force, Fruchterman-Reingold,
  ForceAtlas2, hierarchical (dagre), circular and grid. D3, dagre and graphology are vendored in
  `app/static/vendor/`; no CDN, no Neo4j Browser/Bloom/NVL.
- **Graph engine**: [Relate](https://github.com/relatedb/relate) 1.5.0 (`relate-db`), an embedded Cypher database
  running **inside the app's Python (FastAPI) process**. No database server.
- **Storage**: one Relate `.rl` file in a Unity Catalog volume:
  `/Volumes/messer_sandbox_catalog/relate_graph_poc/graph/supply_chain.rl`.
- **NL2Cypher**: questions are turned into Cypher by the FMAPI endpoint `databricks-claude-sonnet-5-5`, bound to the
  app as a resource and called with the app's service principal. The prompt includes the live graph schema
  (labels, relationship types, property keys and types, known categorical values) and example queries. If Relate
  rejects the query, the error is fed back once for a retry. Rankings and aggregates return the ranked nodes and
  their relationships plus the metric as a scalar column, so they are drawn as a graph; the metric shows in the table only.
- **Guardrails**: the store is opened `read_only=True`; per-statement timeout (10 s); results fetched with
  `fetchmany(limit + 1)` so truncation is reported (max 2,000 rows); `LOAD CSV` and non-`db.*` procedures blocked.
- **Self-documenting UI**: the header, footer and the **How this works** panel show the engine, the real volume
  path, how the store was opened, the endpoint name, the guardrails and an inline SVG architecture diagram. Each
  query shows its Cypher, row count, truncation, Relate engine time and model time.

![Natural-language question turned into Cypher, with the result graph and last-query stats](docs/images/nl-question-to-cypher.png)
*A plain-English question, the Cypher the model generated, the result graph, and the engine and model timings.*

## Architecture

![Architecture diagram from the app's How this works panel](docs/images/architecture-diagram.png)
*The architecture diagram as drawn in the app (runtime lane on top, data lane below); the Mermaid version follows.*

```mermaid
flowchart LR
    subgraph RT[Runtime lane]
        direction LR
        UI["Browser<br/>index.html + app.js, D3 v7 (vendored)"]
        subgraph APP[Databricks App: one Python process]
            direction TB
            API["FastAPI (uvicorn)<br/>/api/graph /api/cypher /api/nl2cypher /api/reload"]
            RL["Relate (embedded)<br/>relate-db 1.5.0, read-only"]
            NL["NL2Cypher<br/>schema-grounded prompt, one retry"]
            API --> RL
            API --> NL
            NL -- "3" --> RL
        end
        FM["FMAPI endpoint<br/>databricks-claude-sonnet-5-5"]
        UI <-- "1" --> API
        NL <-- "2" --> FM
    end
    subgraph DL[Data lane]
        direction LR
        DT["Delta tables (source of truth)<br/>relate_graph_poc.nodes / .edges"]
        JB["Build job (serverless)<br/>Spark reads Delta, relate-db builds .rl"]
        VO["UC Volume (.rl snapshot)<br/>.../relate_graph_poc/graph/supply_chain.rl"]
        DT -- "A" --> JB -- "B" --> VO
    end
    VO -- "C: Files API download at startup or Reload" --> RL
```

1. Browser and FastAPI exchange HTTPS JSON (graph, Cypher, NL questions, reload).
2. NL2Cypher sends a schema-grounded prompt to `databricks-claude-sonnet-5-5` and gets Cypher back (app service principal, CAN_QUERY).
3. Cypher runs on Relate: read-only, 10 s timeout, fetch limit + 1 to report truncation.

- **A.** The build job reads the Delta tables with serverless Spark.
- **B.** relate-db writes the `.rl` on local disk; it is copied into the volume with a manifest.
- **C.** The app downloads the `.rl` (Files API, READ_VOLUME) and opens it read-only, at startup or on Reload.

The Apps runtime does not mount `/Volumes`, so at startup the app downloads the `.rl` with the Files API
(`WorkspaceClient().files.download`) to `/tmp/relate_graph_poc/` and opens that copy read-only. If a runtime
does expose `/Volumes`, the code opens the file in place. `/api/about` reports which path was taken.

## Graph layouts

Pick a layout from the **Layout** menu above the canvas. It applies to the nodes currently on the canvas, is kept
in the URL hash (`#layout=fr`, `#layout=dagre&rankdir=LR`) so it survives a reload, and switching animates from the
current positions to the new ones (600 ms) and refits the view. Zoom, pan, drag, click-to-inspect and neighbor
highlighting work the same in every layout; in the static layouts a dragged node stays where you drop it. The
**How this works** panel shows the active layout and its last run time.

| Layout | How it is computed | Code | 147 nodes / 313 rels (initial view) | 814 nodes / 2,000 rels (max result) |
|---|---|---|---|---|
| D3 Force (default) | d3-force simulation: link springs, many-body charge, collision, weak centering; keeps running while you drag | D3 v7 (vendored) | continuous | continuous |
| Fruchterman-Reingold | Repulsion k²/d, attraction d²/k, k = √(area / n), 300 iterations with linear temperature cooling, grid-bucketed repulsion (the paper's grid variant), then a short collision pass. Run to completion, then animated | self-contained (`static/layouts.js`) | ~40 ms | ~300 ms |
| ForceAtlas2 | graphology-layout-forceatlas2: 500 iterations up to 300 nodes (fewer above), Barnes-Hut above 300 nodes, rescaled to a ~64 px nearest-neighbour gap, collision pass. Runs in a Web Worker | vendored graphology + graphology-layout-forceatlas2 | ~230 ms | ~1.0 s |
| Hierarchical (TB / LR) | dagre: cycle removal, network-simplex ranking (tight-tree above 500 edges), crossing reduction, Brandes-Köpf coordinates. Runs in a Web Worker | vendored dagre | ~0.4-0.8 s | 14-18 s |
| Circular | One circle, grouped by label (or by community when "Color by community" is on) so groups are contiguous arcs, ordered by degree | self-contained | <1 ms | ~3 ms |
| Grid | Row-major grid sorted by label, then name | self-contained | <1 ms | ~1 ms |

Timings were measured in Chrome on a laptop with the 814-node demo graph and are logged to the browser console
(`[layout] ...`). FR and FA2 start from a deterministic spiral, so the same subgraph gets the same layout.

## Demo data

`graph_build/supply_chain.py` deterministically generates a manufacturing supply chain:
814 nodes (`Supplier` 60, `Part` 320, `Product` 42, `Plant` 12, `DistributionCenter` 20, `Customer` 360) and
3,226 relationships (`SUPPLIES`, `SUPPLIES_TO` tier-2 → tier-1, `USED_IN`, `MADE_AT`, `SHIPS_TO`, `SERVES`, `ORDERS`),
each with a few properties.

## Sequence: build, load, query

The same diagram is drawn as inline SVG in the app's **How this works** panel.

![Sequence diagram from the app's How this works panel](docs/images/sequence-diagram.png)
*The in-app sequence diagram: build or refresh, startup or reload, and an NL question with its retry path.*

Mermaid version:

```mermaid
sequenceDiagram
    autonumber
    participant UI as Browser UI (D3 v7)
    participant BE as App backend (FastAPI)
    participant RL as Relate (embedded)
    participant FM as FMAPI endpoint
    participant FA as Files API
    participant VO as UC Volume (.rl)
    participant JB as Build job (serverless Spark)
    participant DT as Delta tables

    rect rgba(110,131,138,0.12)
    note over JB,DT: A. Build or refresh: job relate_graph_poc_build_graph
    JB->>DT: spark.table(nodes), spark.table(edges)
    DT-->>JB: rows (props_json)
    JB->>JB: relate-db builds .rl on local disk
    JB->>VO: copy supply_chain.rl + manifest.json
    end

    rect rgba(110,131,138,0.12)
    note over BE,VO: B. App startup or POST /api/reload (per app instance)
    BE->>FA: GET .rl + manifest (app SP, READ_VOLUME)
    FA->>VO: read file
    FA-->>BE: bytes to /tmp copy, Last-Modified
    BE->>RL: connect(path, read_only=True)
    RL-->>BE: schema (labels, rel types, keys)
    BE->>BE: swap connection on the query thread
    end

    rect rgba(110,131,138,0.12)
    note over UI,FM: C. Natural-language question
    UI->>BE: POST /api/nl2cypher
    BE->>FM: schema-grounded prompt + question
    FM-->>BE: Cypher
    BE->>RL: execute (10 s timeout, fetch limit + 1)
    alt Relate rejects the Cypher (one retry)
        RL-->>BE: error
        BE->>FM: prompt + failed Cypher + error
        FM-->>BE: corrected Cypher
        BE->>RL: execute corrected Cypher
    end
    RL-->>BE: nodes, relationships, rows
    BE-->>UI: graph JSON + Cypher, row count, engine/model ms
    UI->>UI: D3 force layout renders nodes and edges
    end
```

## How the graph gets updated

**Delta tables are the source of truth. The `.rl` is a derived, read-only snapshot of them.**

![How the graph gets updated, from the app's How this works panel](docs/images/how-the-graph-gets-updated.png)
*The same steps as shown in the app, including the note on what is incremental.*

1. **Change the Delta tables.** Any SQL works (INSERT, UPDATE, MERGE, or a pipeline that writes them):

   ```sql
   -- add a supplier and connect it to a part
   INSERT INTO messer_sandbox_catalog.relate_graph_poc.nodes VALUES ('SUP-061', 'Supplier', 'Acme Castings',
     '{"id":"SUP-061","name":"Acme Castings","country":"USA","tier":1,"risk_score":0.2}');
   INSERT INTO messer_sandbox_catalog.relate_graph_poc.edges VALUES ('SUP-061', 'PRT-0001', 'SUPPLIES',
     '{"unit_price":9.5,"lead_time_days":14,"share_pct":10.0}');
   ```

2. **Rebuild the `.rl`** with the job `relate_graph_poc_build_graph`: Jobs UI "Run now", or from this repo

   ```bash
   databricks bundle run build_graph -p messer-sandbox   # bundle run takes the resource key, build_graph
   ```

   Task `write_delta` only seeds the demo data when the tables are missing (or with job parameter
   `reseed=true`), so your edits are kept. Task `build_rl` reads both tables with serverless Spark, builds the
   store with `graph_build/rl_builder.py` (uniqueness constraints on `id`, batched `UNWIND ... CREATE`; edges whose
   endpoints are missing are skipped and counted), writes it on local disk, then copies it and
   `supply_chain.manifest.json` into the volume.

3. **Load it in the app.** Click **Reload graph** (or `POST /api/reload`). The app downloads the new file through
   the Files API, opens it read-only, and swaps the connection on its single query thread, so in-flight
   queries finish on the old snapshot and a failed reload leaves the old one in place. Reload applies to the
   **app instance that serves the request**; with several instances, reload each or restart the app
   (`databricks bundle run relate_graph_viewer -p messer-sandbox`).

The header pill and the "Loaded snapshot" block show the loaded file's build time (from the manifest),
Last-Modified time, node and relationship counts, and whether the volume now holds a newer file
(`GET /api/snapshot`, polled every minute).

**What is incremental and what isn't:** only the Delta edits are incremental. Every job run rebuilds the `.rl` in
full from the tables (under a second for this graph; most of the run is job startup), and a reload replaces the
whole file in the app. There is no live sync: the app serves the snapshot it last loaded.

For local development (or as a fallback without the job): `python scripts/build_local.py` writes
`data/supply_chain.rl` (plus a manifest); add `--upload` to copy the `.rl` to the volume with the CLI.

## Deploy with the bundle

```bash
databricks bundle validate -p messer-sandbox
databricks bundle deploy   -p messer-sandbox        # schema, volume, job, app (+ resource bindings)
databricks bundle run build_graph -p messer-sandbox  # seed Delta (first run) + build the .rl
databricks bundle run relate_graph_viewer -p messer-sandbox  # deploy source and start the app
databricks apps get relate-graph-viewer-poc -p messer-sandbox
databricks apps logs relate-graph-viewer-poc -p messer-sandbox
```

Bundle variables (`databricks.yml`): `catalog`, `schema`, `volume`, `rl_file`, `serving_endpoint`,
`relate_requirement`. The app's env (`RELATE_TELEMETRY=off`, `SERVING_ENDPOINT` from the serving-endpoint resource,
`RELATE_RL_VOLUME_PATH`, timeout, row cap) is set in `resources/app.yml`.

### relate-db in the Apps runtime

`app/requirements.txt` pins `relate-db==1.5.0`, and both the Apps build and serverless jobs resolve it from their
package index (the Linux `manylinux2014_x86_64` abi3 wheel). Bundling the wheel was not needed. It also would not fit:
the wheel is about 11 MB and the Apps source upload has a 10 MB per-file limit. If an environment can't reach the
index, put the wheel in the UC volume and point `relate_requirement` (job) at it; for the app, use a direct
URL requirement or install it from the volume at startup.

## Run locally

```bash
export RELATE_TELEMETRY=off DATABRICKS_PROFILE=messer-sandbox
python scripts/build_local.py
cd app && RELATE_RL_LOCAL_PATH=../data/supply_chain.rl python -m uvicorn main:app --port 8765
# open http://localhost:8765 (NL2Cypher uses the CLI profile's OAuth token)
```

## Known limitations

- The `.rl` is loaded at startup and on Reload. Each app instance holds its own copy, and Reload only refreshes
  the instance that serves the request.
- Relate materializes the full result at execute time. The row cap limits what is returned and drawn, and the
  statement timeout bounds runaway queries, but a huge result still costs memory up to Relate's 256 MB
  per-value expression limit. NL2Cypher prompts always ask for a `LIMIT`.
- The read-only connection is the real write guard. The `LOAD CSV`/procedure block is a simple regex for
  defense in depth, not a Cypher parser.
- No `apoc.*` / `gds.*` in Relate. Community coloring is computed client-side with label propagation over the
  nodes on the canvas.
- One Relate connection, used by a single worker thread (Relate connections are `threadsafety = 1`), so queries
  are serialized. That's fine for a POC, but a real deployment would need a pool of read-only connections.
- Hierarchical (dagre) layout is fine on typical query results (well under a second for ~150 nodes) but takes
  14-18 s on the largest result (814 nodes, 2,000 relationships). It runs in a Web Worker, so the page stays
  responsive, and switching layouts cancels it. Wide ranks (87 parts in one layer) also make it very wide.
- Telemetry: `RELATE_TELEMETRY=off` is set in the app env, the job code and local scripts.

## Acknowledgements

Vendored in `app/static/vendor/` (license texts for the layout libraries in `app/static/vendor/licenses/`):

- [D3](https://d3js.org) 7.9.0, Copyright 2010-2023 Mike Bostock. ISC.
- [dagre](https://github.com/dagrejs/dagre) 3.1.4 (`@dagrejs/dagre`, bundles `@dagrejs/graphlib`), Copyright (c) 2012-2014 Chris Pettitt. MIT.
- [graphology](https://graphology.github.io) 0.26.0, Copyright (c) 2016-2021 Guillaume Plique. MIT.
- [graphology-layout-forceatlas2](https://github.com/graphology/graphology/tree/master/src/layout-forceatlas2) 0.10.1
  and the two `graphology-utils` 2.5.2 helpers it uses (`is-graph`, `getters`), Copyright (c) 2016-2021
  Guillaume Plique. MIT. The unmodified CommonJS sources are wrapped in a small module loader in
  `graphology-layout-forceatlas2.umd.js` so it loads with a plain `<script>` tag and in the Web Worker.

ForceAtlas2 is described in Jacomy et al., "ForceAtlas2, a Continuous Graph Layout Algorithm for Handy Network
Visualization Designed for the Gephi Software", PLoS ONE 2014. Fruchterman-Reingold follows Fruchterman and
Reingold, "Graph Drawing by Force-directed Placement", Software: Practice and Experience 1991.
