"""Embedded Relate graph: opens the .rl read-only and runs Cypher on one thread."""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone

import relate

from . import config

MODE_LOCAL = "local file (RELATE_RL_LOCAL_PATH, dev only)"
MODE_DIRECT = "opened directly from /Volumes (FUSE mount)"
MODE_DOWNLOAD = "downloaded from the UC volume via the Files API, then opened locally"


def _mtime(path: str) -> str:
    return datetime.fromtimestamp(os.path.getmtime(path), timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")


def _manifest_path(rl_path: str) -> str:
    return os.path.splitext(rl_path)[0] + ".manifest.json"


def _read_json(path: str):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None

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
        self._reload_lock = threading.Lock()

    # ---------- lifecycle ----------
    def open(self):
        return self.reload("startup")

    def reload(self, reason: str = "reload") -> dict:
        """Fetch the current .rl, open it read-only, then swap it in on the query thread.

        The download happens off the query thread so queries keep running against the
        old snapshot; the swap itself runs on that thread, so no query ever sees a
        half-replaced connection.
        """
        with self._reload_lock:
            t0 = time.time()
            staged = self._stage(prefer_direct=True)
            try:
                return _EXEC.submit(self._swap, staged, t0, reason).result()
            except Exception as e:
                if staged["open_mode"] != MODE_DIRECT:
                    raise
                staged = self._stage(prefer_direct=False)
                staged["attempts"].append(f"direct open failed: {type(e).__name__}: {e}")
                return _EXEC.submit(self._swap, staged, t0, reason).result()

    def _stage(self, prefer_direct: bool) -> dict:
        info = {"volume_path": config.RL_VOLUME_PATH, "attempts": [], "manifest": None}
        if config.RL_LOCAL_PATH:
            path = config.RL_LOCAL_PATH
            info.update(open_mode=MODE_LOCAL, file_last_modified=_mtime(path), manifest=_read_json(_manifest_path(path)))
        elif prefer_direct and os.path.exists(config.RL_VOLUME_PATH):
            path = config.RL_VOLUME_PATH
            info.update(open_mode=MODE_DIRECT, file_last_modified=_mtime(path), manifest=_read_json(_manifest_path(path)))
        else:
            if not os.path.exists(config.RL_VOLUME_PATH):
                info["attempts"].append("/Volumes path not visible in this runtime (no FUSE mount)")
            path, last_modified = self._download()
            info.update(open_mode=MODE_DOWNLOAD, file_last_modified=last_modified, manifest=self._download_manifest())
        info["opened_path"] = path
        return info

    def _swap(self, info: dict, t0: float, reason: str) -> dict:
        new = relate.connect(info["opened_path"], read_only=True)
        try:
            new.statement_timeout = config.STATEMENT_TIMEOUT_S
            schema = self._schema(new)
        except Exception:
            new.close()
            raise
        old, old_path = self.conn, self.info.get("opened_path")
        self.conn, self.schema = new, schema
        info.update({"bytes": os.path.getsize(info["opened_path"]), "open_seconds": round(time.time() - t0, 3),
                     "relate_version": getattr(relate, "__version__", "?"), "read_only": True,
                     "statement_timeout_s": config.STATEMENT_TIMEOUT_S, "node_count": schema["node_count"],
                     "relationship_count": schema["relationship_count"], "loaded_reason": reason,
                     "loaded_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
        self.info = info
        if old is not None:
            old.close()
        if old_path and old_path != info["opened_path"] and old_path.startswith(config.RL_CACHE_DIR):
            try:
                os.remove(old_path)
            except OSError:
                pass
        return info

    def _download(self) -> tuple[str, str | None]:
        os.makedirs(config.RL_CACHE_DIR, exist_ok=True)
        stem, ext = os.path.splitext(os.path.basename(config.RL_VOLUME_PATH))
        local = os.path.join(config.RL_CACHE_DIR, f"{stem}.{int(time.time() * 1000)}{ext}")
        resp = config.workspace_client().files.download(config.RL_VOLUME_PATH)
        with open(local + ".part", "wb") as f:
            shutil.copyfileobj(resp.contents, f, length=1 << 20)
        os.replace(local + ".part", local)
        return local, resp.last_modified

    def _download_manifest(self):
        try:
            resp = config.workspace_client().files.download(_manifest_path(config.RL_VOLUME_PATH))
            return json.loads(resp.contents.read())
        except Exception:
            return None

    def volume_status(self) -> dict:
        """Compare the loaded snapshot with what is in the volume now (cheap metadata call)."""
        try:
            if config.RL_LOCAL_PATH:
                current = _mtime(config.RL_LOCAL_PATH)
            elif os.path.exists(config.RL_VOLUME_PATH):
                current = _mtime(config.RL_VOLUME_PATH)
            else:
                current = config.workspace_client().files.get_metadata(config.RL_VOLUME_PATH).last_modified
            error = None
        except Exception as e:
            current, error = None, f"{type(e).__name__}: {e}"
        loaded = self.info.get("file_last_modified")
        return {"loaded_last_modified": loaded, "volume_last_modified": current,
                "newer_available": bool(current and loaded and current != loaded), "error": error}

    # ---------- schema ----------
    def _rows(self, q, params=None, conn=None):
        return [dict(r) for r in (conn or self.conn).execute(q, params).fetchall()]

    def _schema(self, conn) -> dict:
        labels = {}
        for r in self._rows("MATCH (n) RETURN labels(n)[0] AS label, count(*) AS c ORDER BY c DESC", conn=conn):
            sample = self._rows(f"MATCH (n:`{r['label']}`) RETURN n LIMIT 1", conn=conn)[0]["n"]
            props = {k: type(v).__name__ for k, v in sample.properties.items()}
            values = {}
            for k, t in props.items():
                if t != "str" or k == "id":
                    continue
                vals = [x["v"] for x in self._rows(f"MATCH (n:`{r['label']}`) RETURN DISTINCT n.`{k}` AS v LIMIT 46",
                                                   conn=conn)]
                if len(vals) <= 45:
                    values[k] = sorted(str(v) for v in vals)
            labels[r["label"]] = {"count": r["c"], "properties": props, "example": _props(sample.properties),
                                  "values": values}
        rels = []
        for r in self._rows("MATCH (a)-[r]->(b) RETURN labels(a)[0] AS src, type(r) AS type, labels(b)[0] AS dst, "
                            "count(*) AS c ORDER BY c DESC", conn=conn):
            sample = self._rows(f"MATCH (:`{r['src']}`)-[x:`{r['type']}`]->(:`{r['dst']}`) RETURN x LIMIT 1",
                                conn=conn)[0]["x"]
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
