import logging
import os
import socket
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from server import config, llm
from server.graph import QueryError, graph

INSTANCE = socket.gethostname()

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("relate-poc")

STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")

INITIAL_CYPHER = (
    "MATCH p = (s:Supplier)-[:SUPPLIES]->(:Part)-[:USED_IN]->(pr:Product)-[:MADE_AT]->(:Plant)\n"
    "WHERE pr.family IN ['Compressors', 'Generators']\n"
    "RETURN p LIMIT 300"
)


@asynccontextmanager
async def lifespan(_app):
    graph.open()
    log.info("Relate store opened: %s", graph.info)
    yield


app = FastAPI(title="Relate graph viewer POC", lifespan=lifespan)


class CypherReq(BaseModel):
    query: str
    limit: int = Field(default=config.DEFAULT_ROW_LIMIT, ge=1)
    params: dict | None = None


class NLReq(BaseModel):
    question: str
    limit: int = Field(default=config.DEFAULT_ROW_LIMIT, ge=1)
    retry: bool = True


@app.get("/api/about")
def about():
    return {
        "visualization": "Custom vanilla JavaScript + D3 v7 (vendored at /static/vendor/d3.v7.min.js). "
                         "No Neo4j Browser, Bloom or NVL.",
        "engine": f"Relate {graph.info.get('relate_version')} (Python package relate-db), embedded in this app's "
                  "FastAPI process. No separate database server.",
        "store": graph.info,
        "uc_schema": config.UC_SCHEMA,
        "data_build": config.DATA_BUILD,
        "serving_endpoint": config.SERVING_ENDPOINT,
        "auth": "Databricks App service principal (OAuth M2M)" if config.IS_DATABRICKS_APP
                else f"local CLI profile {os.environ.get('DATABRICKS_PROFILE', 'messer-sandbox')}",
        "guardrails": {"read_only": True, "statement_timeout_s": config.STATEMENT_TIMEOUT_S,
                       "default_row_limit": config.DEFAULT_ROW_LIMIT, "max_row_limit": config.MAX_ROW_LIMIT,
                       "blocked": "LOAD CSV, non-db.* procedures"},
        "graph": {"nodes": graph.schema["node_count"], "relationships": graph.schema["relationship_count"]},
        "running_in_databricks_app": config.IS_DATABRICKS_APP,
        "initial_cypher": INITIAL_CYPHER,
        "build_job": "relate_graph_poc_build_graph",
        "bundle_job_key": "build_graph",
    }


@app.get("/api/schema")
def schema():
    return {**graph.schema, "prompt": llm.schema_prompt(graph.schema)}


@app.get("/api/graph")
def initial_graph():
    res = graph.run(INITIAL_CYPHER, 300)
    return {**res, "cypher": INITIAL_CYPHER}


@app.post("/api/cypher")
def cypher(req: CypherReq):
    try:
        return {**graph.run(req.query, req.limit, req.params), "cypher": req.query}
    except QueryError as e:
        raise HTTPException(400, detail={"error": str(e), "cypher": req.query})


@app.get("/api/expand/{node_id}")
def expand(node_id: int, limit: int = 120):
    q = "MATCH (n)-[r]-(m) WHERE id(n) = $id RETURN n, r, m LIMIT $lim"
    return {**graph.run(q, limit, {"id": node_id, "lim": limit}), "cypher": q}


@app.get("/api/search")
def search(q: str):
    cy = ("MATCH (n) WHERE toLower(n.name) CONTAINS toLower($q) OR toLower(n.id) CONTAINS toLower($q) "
          "RETURN n LIMIT 15")
    return graph.run(cy, 15, {"q": q})["graph"]["nodes"]


@app.post("/api/nl2cypher")
def nl2cypher(req: NLReq):
    limit = min(req.limit, config.MAX_ROW_LIMIT)
    attempts = []
    previous = None
    for attempt in range(2 if req.retry else 1):
        try:
            gen = llm.generate_cypher(req.question, graph.schema, limit, previous)
        except Exception as e:
            log.exception("model call failed")
            raise HTTPException(502, detail={"error": f"Model call failed: {e}", "attempts": attempts})
        try:
            res = graph.run(gen["cypher"], limit)
            attempts.append({"cypher": gen["cypher"], "model_ms": gen["model_ms"], "error": None})
            return {**res, "cypher": gen["cypher"], "model_ms": round(sum(a["model_ms"] for a in attempts), 1),
                    "attempts": attempts, "endpoint": config.SERVING_ENDPOINT, "question": req.question}
        except QueryError as e:
            attempts.append({"cypher": gen["cypher"], "model_ms": gen["model_ms"], "error": str(e)})
            previous = (gen["cypher"], str(e))
    raise HTTPException(400, detail={"error": attempts[-1]["error"], "cypher": attempts[-1]["cypher"],
                                     "attempts": attempts, "endpoint": config.SERVING_ENDPOINT})


@app.get("/api/snapshot")
def snapshot():
    return {"loaded": graph.info, **graph.volume_status(),
            "instance": INSTANCE}


@app.post("/api/reload")
def reload_graph():
    before = {k: graph.info.get(k) for k in ("file_last_modified", "node_count", "relationship_count")}
    try:
        info = graph.reload("POST /api/reload")
    except Exception as e:
        log.exception("reload failed")
        raise HTTPException(500, detail={"error": f"Reload failed, previous snapshot still loaded: {e}"})
    log.info("Reloaded Relate store: %s", info)
    return {"before": before, "loaded": info, "instance": INSTANCE}


@app.get("/healthz")
def healthz():
    return {"ok": graph.conn is not None}


app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/")
def index():
    return FileResponse(os.path.join(STATIC, "index.html"))
