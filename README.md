# Relate graph viewer POC (Databricks App)

A lightweight, Neo4j-free graph viewer that runs as a Databricks App:

- **Visualization**: custom vanilla JavaScript + **D3 v7** force-directed graph (colors by label or community,
  zoom/pan, drag, click for details, double-click to expand neighbors, search). D3 is vendored in
  `app/static/vendor/d3.v7.min.js`; no CDN, no Neo4j Browser/Bloom/NVL.
- **Graph engine**: [Relate](https://github.com/relatedb/relate) 1.5.0 (`relate-db`), an embedded Cypher database
  running **inside the app's Python (FastAPI) process**. No database server.
- **Storage**: one Relate `.rl` file in a Unity Catalog volume:
  `/Volumes/messer_sandbox_catalog/relate_graph_poc/graph/supply_chain.rl`.
- **NL2Cypher**: questions are turned into Cypher by the FMAPI endpoint `databricks-claude-sonnet-5-5`, bound to the
  app as a resource and called with the app's service principal. The prompt includes the live graph schema
  (labels, relationship types, property keys and types, known categorical values) and example queries. If Relate
  rejects the query, the error is fed back once for a retry.
- **Guardrails**: the store is opened `read_only=True`; per-statement timeout (10 s); results fetched with
  `fetchmany(limit + 1)` so truncation is reported (max 2,000 rows); `LOAD CSV` and non-`db.*` procedures blocked.
- **Self-documenting UI**: the header, footer and the **How this works** panel show the engine, the real volume
  path, how the store was opened, the endpoint name, the guardrails and an inline SVG architecture diagram. Each
  query shows its Cypher, row count, truncation, Relate engine time and model time.

## Architecture

```
Browser (index.html + app.js + D3 v7)
   │ HTTPS JSON
   ▼
Databricks App container ─ one Python process
   FastAPI ─ /api/graph  /api/cypher  /api/nl2cypher  /api/expand/{id}  /api/search  /api/schema  /api/about
     ├─ Relate (embedded, read-only)  ◄── startup: .rl downloaded from the UC volume (Files API, READ_VOLUME)
     └─ NL2Cypher ──► FMAPI serving endpoint databricks-claude-sonnet-5-5 (CAN_QUERY, app service principal)

Delta tables (source of truth)                     Build job (serverless, in this bundle)
  messer_sandbox_catalog.relate_graph_poc.nodes  ─►  Spark reads Delta → relate-db builds .rl on local disk
  messer_sandbox_catalog.relate_graph_poc.edges      → copied into /Volumes/.../graph/supply_chain.rl
```

The Apps runtime does not mount `/Volumes`, so at startup the app downloads the `.rl` with the Files API
(`WorkspaceClient().files.download`) to `/tmp/relate_graph_poc/` and opens that copy read-only. If a runtime
does expose `/Volumes`, the code opens the file in place. `/api/about` reports which path was taken.

## Demo data

`graph_build/supply_chain.py` deterministically generates a manufacturing supply chain:
814 nodes (`Supplier` 60, `Part` 320, `Product` 42, `Plant` 12, `DistributionCenter` 20, `Customer` 360) and
3,226 relationships (`SUPPLIES`, `SUPPLIES_TO` tier-2 → tier-1, `USED_IN`, `MADE_AT`, `SHIPS_TO`, `SERVES`, `ORDERS`),
each with a few properties.

## Building the graph (Delta → .rl)

The DAB job `relate_graph_poc_build_graph` (`resources/build_graph_job.yml`, serverless, `relate-db==1.5.0`) has two tasks:

1. `write_delta`: generates the data and writes `nodes(id, label, name, props_json)` and
   `edges(src, dst, type, props_json)` as Delta tables in `messer_sandbox_catalog.relate_graph_poc`.
2. `build_rl`: reads those tables back with Spark, builds the store with `graph_build/rl_builder.py`
   (uniqueness constraints on `id`, batched `UNWIND ... CREATE`), writes it on local disk, copies it to the
   volume, and writes `supply_chain.manifest.json` next to it.

```bash
databricks bundle run build_graph -p messer-sandbox
databricks bundle run relate_graph_viewer -p messer-sandbox   # restart so the app reloads the new .rl
```

For local development (or as a fallback without the job): `python scripts/build_local.py` writes
`data/supply_chain.rl`; add `--upload` to copy it to the volume with the CLI.

## Deploy with the bundle

```bash
databricks bundle validate -p messer-sandbox
databricks bundle deploy   -p messer-sandbox        # schema, volume, job, app (+ resource bindings)
databricks bundle run build_graph -p messer-sandbox  # Delta tables + .rl in the volume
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

- The `.rl` is loaded once at startup. After rebuilding it, restart the app. Each app instance holds its own copy.
- Relate materializes the full result at execute time. The row cap limits what is returned and drawn, and the
  statement timeout bounds runaway queries, but a huge result still costs memory up to Relate's 256 MB
  per-value expression limit. NL2Cypher prompts always ask for a `LIMIT`.
- The read-only connection is the real write guard. The `LOAD CSV`/procedure block is a simple regex for
  defense in depth, not a Cypher parser.
- No `apoc.*` / `gds.*` in Relate. Community coloring is computed client-side with label propagation over the
  nodes on the canvas.
- One Relate connection, used by a single worker thread (Relate connections are `threadsafety = 1`), so queries
  are serialized. That's fine for a POC, but a real deployment would need a pool of read-only connections.
- Telemetry: `RELATE_TELEMETRY=off` is set in the app env, the job code and local scripts.
