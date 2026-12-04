"""Embedded Relate graph: opens the .rl read-only and runs Cypher on one thread."""
from __future__ import annotations

import os
import re
import shutil
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime

import relate

from . import config

# Relate connections are not shareable across threads (threadsafety=1), so every
# call runs on this single worker thread.
_EXEC = ThreadPoolExecutor(max_workers=1, thread_name_prefix="relate")

_BLOCKED = re.compile(r"\bLOAD\s+CSV\b|\bCALL\s+(?!db\.)[A-Za-z_]", re.IGNORECASE)


class QueryError(Exception):
    pass


def _jsonable(v):
    if isinstance(v, relate.Node):
        return {"_type": "node", "id": v.id, "labels": list(v.labels), "name": v.properties.get("name") or v.properties.get("id")}
    if isinstance(v, relate.Relationship):
        return {"_type": "relationship", "id": v.id, "type": v.type, "start": v.start_node, "end": v.end_node}
    if isinstance(v, relate.Path):
        names = [str(n.properties.get("name") or n.properties.get("id") or n.id) for n in v.nodes]
        parts = [names[0]] if names else []
        for i, r in enumerate(v.relationships):
            parts += [f"-[:{r.type}]-", names[i + 1] if i + 1 < len(names) else "?"]
        return {"_type": "path", "nodes": len(v.nodes), "relationships": len(v.relationships), "text": " ".join(parts)}
    if isinstance(v, dict):
        return {k: _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if isinstance(v, (str, int, float, bool)) or v is None:
        return v
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    return str(v)


def _props(p: dict) -> dict:
    return {k: _jsonable(v) for k, v in (p or {}).items()}


def _collect(v, nodes: dict, rels: dict):
    if isinstance(v, relate.Node):
        nodes.setdefault(v.id, v)
    elif isinstance(v, relate.Relationship):
        rels.setdefault(v.id, v)
    elif isinstance(v, relate.Path):
        for n in v.nodes:
            nodes.setdefault(n.id, n)
        for r in v.relationships:
            rels.setdefault(r.id, r)
    elif isinstance(v, dict):
        for x in v.values():
            _collect(x, nodes, rels)
    elif isinstance(v, (list, tuple)):
        for x in v:
            _collect(x, nodes, rels)


def _node_json(n) -> dict:
    labels = list(n.labels)
    props = _props(n.properties)
    return {"id": n.id, "label": labels[0] if labels else "Node", "labels": labels,
            "caption": str(props.get("name") or props.get("id") or n.id), "props": props}


def _rel_json(r) -> dict:
    return {"id": r.id, "type": r.type, "source": r.start_node, "target": r.end_node, "props": _props(r.properties)}


class RelateGraph:
    def __init__(self):
        self.conn = None
        self.info: dict = {}
        self.schema: dict = {}

    # ---------- lifecycle ----------
    def open(self):
        _EXEC.submit(self._open).result()

    def _open(self):
        t0 = time.time()
        info = {"volume_path": config.RL_VOLUME_PATH, "attempts": []}
        path = None
        if config.RL_LOCAL_PATH:
            path = config.RL_LOCAL_PATH
            info["open_mode"] = "local file (RELATE_RL_LOCAL_PATH, dev only)"
        else:
            if os.path.exists(config.RL_VOLUME_PATH):
                try:
                    self.conn = relate.connect(config.RL_VOLUME_PATH, read_only=True)
                    path = config.RL_VOLUME_PATH
                    info["open_mode"] = "opened directly from /Volumes (FUSE mount)"
                except Exception as e:  # fall back to a local copy
                    info["attempts"].append(f"direct open failed: {type(e).__name__}: {e}")
            else:
                info["attempts"].append("/Volumes path not visible in this runtime (no FUSE mount)")
            if self.conn is None:
                path = self._download()
                info["open_mode"] = "downloaded from the UC volume via the Files API, then opened locally"
        if self.conn is None:
            self.conn = relate.connect(path, read_only=True)
        self.conn.statement_timeout = config.STATEMENT_TIMEOUT_S
        info.update({"opened_path": path, "bytes": os.path.getsize(path), "open_seconds": round(time.time() - t0, 3),
                     "relate_version": getattr(relate, "__version__", "?"), "read_only": True,
                     "statement_timeout_s": config.STATEMENT_TIMEOUT_S})
        self.info = info
        self.schema = self._schema()

    def _download(self) -> str:
        os.makedirs(config.RL_CACHE_DIR, exist_ok=True)
        local = os.path.join(config.RL_CACHE_DIR, os.path.basename(config.RL_VOLUME_PATH))
        tmp = local + ".part"
        w = config.workspace_client()
        resp = w.files.download(config.RL_VOLUME_PATH)
        with open(tmp, "wb") as f:
            shutil.copyfileobj(resp.contents, f, length=1 << 20)
        os.replace(tmp, local)
        return local

    # ---------- schema ----------
    def _rows(self, q, params=None):
        return [dict(r) for r in self.conn.execute(q, params).fetchall()]

    def _schema(self) -> dict:
        labels = {}
        for r in self._rows("MATCH (n) RETURN labels(n)[0] AS label, count(*) AS c ORDER BY c DESC"):
            sample = self._rows(f"MATCH (n:`{r['label']}`) RETURN n LIMIT 1")[0]["n"]
            props = {k: type(v).__name__ for k, v in sample.properties.items()}
            values = {}
            for k, t in props.items():
                if t != "str" or k == "id":
                    continue
                vals = [x["v"] for x in self._rows(f"MATCH (n:`{r['label']}`) RETURN DISTINCT n.`{k}` AS v LIMIT 46")]
                if len(vals) <= 45:
                    values[k] = sorted(str(v) for v in vals)
            labels[r["label"]] = {"count": r["c"], "properties": props, "example": _props(sample.properties),
                                  "values": values}
        rels = []
        for r in self._rows("MATCH (a)-[r]->(b) RETURN labels(a)[0] AS src, type(r) AS type, labels(b)[0] AS dst, "
                            "count(*) AS c ORDER BY c DESC"):
            sample = self._rows(f"MATCH (:`{r['src']}`)-[x:`{r['type']}`]->(:`{r['dst']}`) RETURN x LIMIT 1")[0]["x"]
            rels.append({**r, "properties": {k: type(v).__name__ for k, v in sample.properties.items()}})
        return {"labels": labels, "relationships": rels,
                "node_count": sum(v["count"] for v in labels.values()),
                "relationship_count": sum(r["c"] for r in rels)}

    # ---------- queries ----------
    def run(self, cypher: str, limit: int, params: dict | None = None) -> dict:
        return _EXEC.submit(self._run, cypher, limit, params).result()

    def _run(self, cypher: str, limit: int, params: dict | None) -> dict:
        if _BLOCKED.search(cypher):
            raise QueryError("Blocked: LOAD CSV and non-db.* procedures are disabled in this viewer.")
        limit = max(1, min(int(limit), config.MAX_ROW_LIMIT))
        t0 = time.perf_counter()
        try:
            cur = self.conn.execute(cypher, params)
            rows = cur.fetchmany(limit + 1)
            columns = list(cur.keys()) if hasattr(cur, "keys") else []
        except Exception as e:
            raise QueryError(f"{type(e).__name__}: {e}") from e
        engine_ms = (time.perf_counter() - t0) * 1000
        truncated = len(rows) > limit
        rows = rows[:limit]
        nodes, rels = {}, {}
        for r in rows:
            _collect(list(r.values()), nodes, rels)
        missing = {i for r in rels.values() for i in (r.start_node, r.end_node)} - set(nodes)
        if missing:
            for rec in self.conn.execute("MATCH (n) WHERE id(n) IN $ids RETURN n", {"ids": sorted(missing)}).fetchall():
                nodes.setdefault(rec["n"].id, rec["n"])
        return {
            "columns": columns or (list(rows[0].keys()) if rows else []),
            "rows": [{k: _jsonable(v) for k, v in r.items()} for r in rows[:200]],
            "row_count": len(rows), "row_limit": limit, "truncated": truncated,
            "engine_ms": round(engine_ms, 2),
            "graph": {"nodes": [_node_json(n) for n in nodes.values()], "relationships": [_rel_json(r) for r in rels.values()]},
        }


graph = RelateGraph()
