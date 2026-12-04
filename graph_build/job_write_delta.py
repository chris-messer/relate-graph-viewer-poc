"""Job task 1: generate the demo supply chain and write it as Delta tables.

Args: --src <dir containing supply_chain.py> --catalog <c> --schema <s>
Writes <catalog>.<schema>.nodes and <catalog>.<schema>.edges (overwrite).
"""
import argparse
import json
import sys


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", required=True)
    args = ap.parse_args()
    sys.path.insert(0, args.src)
    from supply_chain import generate

    from pyspark.sql import SparkSession

    spark = SparkSession.builder.getOrCreate()
    nodes, edges = generate()
    fq = f"{args.catalog}.{args.schema}"

    node_rows = [(n["id"], n["label"], str(n["props"].get("name", n["id"])), json.dumps(n["props"], ensure_ascii=False))
                 for n in nodes]
    edge_rows = [(e["src"], e["dst"], e["type"], json.dumps(e["props"], ensure_ascii=False)) for e in edges]
    (spark.createDataFrame(node_rows, "id STRING, label STRING, name STRING, props_json STRING")
     .write.mode("overwrite").option("overwriteSchema", "true").saveAsTable(f"{fq}.nodes"))
    (spark.createDataFrame(edge_rows, "src STRING, dst STRING, type STRING, props_json STRING")
     .write.mode("overwrite").option("overwriteSchema", "true").saveAsTable(f"{fq}.edges"))
    spark.sql(f"COMMENT ON TABLE {fq}.nodes IS 'Relate graph POC: graph nodes (source of truth for the .rl build)'")
    spark.sql(f"COMMENT ON TABLE {fq}.edges IS 'Relate graph POC: graph relationships (source of truth for the .rl build)'")
    print(f"wrote {len(node_rows)} nodes and {len(edge_rows)} edges to {fq}")


if __name__ == "__main__":
    main()
