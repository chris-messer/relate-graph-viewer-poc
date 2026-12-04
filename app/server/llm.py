"""NL2Cypher through a Databricks Foundation Model API serving endpoint."""
from __future__ import annotations

import json
import re
import time

import requests

from . import config

EXAMPLES = [
    ("Which suppliers supply parts for the Pro Drill?",
     "MATCH p = (s:Supplier)-[:SUPPLIES]->(:Part)-[:USED_IN]->(:Product {name: 'Pro Drill'}) RETURN p LIMIT 100"),
    ("Show single-sourced critical parts and their supplier",
     "MATCH (s:Supplier)-[r:SUPPLIES]->(p:Part {critical: true}) WITH p, collect(r) AS rs, collect(s) AS ss "
     "WHERE size(rs) = 1 RETURN p, rs[0] AS r, ss[0] AS s LIMIT 100"),
    ("Top 10 customers by units ordered",
     "MATCH (c:Customer)-[o:ORDERS]->(:Product) WITH c, sum(o.units_ytd) AS total_units "
     "ORDER BY total_units DESC LIMIT 10 MATCH (c)-[o2:ORDERS]->(p:Product) "
     "RETURN c, o2, p, total_units ORDER BY total_units DESC LIMIT 300"),
    ("How does the Leipzig plant reach customers?",
     "MATCH p = (:Plant {city: 'Leipzig'})-[:SHIPS_TO]->(:DistributionCenter)-[:SERVES]->(:Customer) RETURN p LIMIT 150"),
]


def schema_prompt(schema: dict) -> str:
    lines = ["Node labels (count, property: type, example values):"]
    for label, v in schema["labels"].items():
        props = ", ".join(f"{k}: {t}" for k, t in v["properties"].items())
        ex = {k: v["example"][k] for k in list(v["example"])[:4]}
        lines.append(f"- (:{label}) x{v['count']} {{{props}}} e.g. {json.dumps(ex, ensure_ascii=False)}")
        for k, vals in v.get("values", {}).items():
            lines.append(f"    {label}.{k} values: {', '.join(vals)}")
    lines.append("Relationship patterns (count, properties):")
    for r in schema["relationships"]:
        props = ", ".join(f"{k}: {t}" for k, t in r["properties"].items()) or "none"
        lines.append(f"- (:{r['src']})-[:{r['type']}]->(:{r['dst']}) x{r['c']} {{{props}}}")
    return "\n".join(lines)


SYSTEM = """You translate questions into Cypher for Relate, an embedded openCypher graph database.
The graph is a manufacturing supply chain. Schema:

{schema}

Rules:
- Output ONLY one Cypher query. No prose, no markdown fences, no trailing semicolon.
- Read-only: MATCH / OPTIONAL MATCH / WITH / WHERE / RETURN / ORDER BY / LIMIT / UNWIND, aggregations,
  shortestPath, CALL db.labels() / db.relationshipTypes() / db.schema.visualization() only.
- Never use CREATE, MERGE, SET, DELETE, REMOVE, LOAD CSV, apoc.*, gds.* (not available).
- Use only the labels, relationship types, directions and property names in the schema above. String matching on
  names: prefer exact values when the question gives them, else toLower(x.name) CONTAINS toLower('...').
- When the question is about entities or connections, RETURN nodes, relationships or paths (e.g. RETURN p for
  MATCH p = ...) so they can be drawn as a graph.
- Rankings and aggregates ("top N", "most", "highest", sums, counts per entity) are also drawn as a graph whenever
  the ranked entities have relationships worth drawing: rank in a WITH (aggregate, ORDER BY, LIMIT N), then MATCH
  the ranked entities' relationships and neighbours again and RETURN the nodes, the relationships and the metric as
  an extra scalar column (e.g. RETURN c, o2, p, total_units). The metric column is shown in the table only; it is
  not drawn on the graph. Return scalar columns only for pure counts or questions that ask only for a number, with
  no entities involved (e.g. "how many parts are there?").
- Always include LIMIT (at most {limit}).

Examples:
{examples}"""


def _host():
    w = config.workspace_client()
    return w.config.host.rstrip("/"), w


def _strip(text: str) -> str:
    m = re.search(r"```(?:cypher)?\s*(.*?)```", text, re.S | re.I)
    if m:
        text = m.group(1)
    return text.strip().rstrip(";").strip()


def generate_cypher(question: str, schema: dict, limit: int, previous: tuple[str, str] | None = None) -> dict:
    examples = "\n".join(f"Q: {q}\nCypher: {c}" for q, c in EXAMPLES)
    messages = [
        {"role": "system", "content": SYSTEM.format(schema=schema_prompt(schema), limit=limit, examples=examples)},
        {"role": "user", "content": question},
    ]
    if previous:
        bad, err = previous
        messages += [
            {"role": "assistant", "content": bad},
            {"role": "user", "content": f"That query failed in Relate with this error:\n{err}\n"
                                        "Return a corrected Cypher query only."},
        ]
    host, w = _host()
    headers = {**w.config.authenticate(), "Content-Type": "application/json"}
    t0 = time.perf_counter()
    resp = requests.post(f"{host}/serving-endpoints/{config.SERVING_ENDPOINT}/invocations", headers=headers,
                         json={"messages": messages, "max_tokens": 800}, timeout=90)
    model_ms = (time.perf_counter() - t0) * 1000
    if resp.status_code != 200:
        raise RuntimeError(f"serving endpoint {config.SERVING_ENDPOINT} returned {resp.status_code}: {resp.text[:400]}")
    body = resp.json()
    content = body["choices"][0]["message"]["content"]
    if isinstance(content, list):  # some endpoints return content blocks
        content = "".join(c.get("text", "") for c in content if isinstance(c, dict))
    return {"cypher": _strip(content), "model_ms": round(model_ms, 1), "usage": body.get("usage")}
