"""Job task 2: read the Delta node/edge tables, build a Relate .rl, copy it to the UC volume.

Args: --src <dir containing rl_builder.py> --catalog <c> --schema <s> --rl-path </Volumes/.../x.rl>

The store is built on local disk first: a Relate store needs a normal
filesystem while writing, and the finished file is then copied into the volume.
"""
import argparse
import json
import os
import shutil
import sys
import time

os.environ.setdefault("RELATE_TELEMETRY", "off")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True)
    ap.add_argument("--catalog", required=True)
    ap.add_argument("--schema", required=True)
    ap.add_argument("--rl-path", required=True)
    args = ap.parse_args()
    sys.path.insert(0, args.src)
    import relate
    from rl_builder import build_rl

    from pyspark.sql import SparkSession

    spark = SparkSession.builder.getOrCreate()
    fq = f"{args.catalog}.{args.schema}"
    nodes = [{"id": r.id, "label": r.label, "props": json.loads(r.props_json)}
             for r in spark.table(f"{fq}.nodes").collect()]
    edges = [{"src": r.src, "dst": r.dst, "type": r.type, "props": json.loads(r.props_json)}
             for r in spark.table(f"{fq}.edges").collect()]
    print(f"read {len(nodes)} nodes, {len(edges)} edges from {fq}")

    local = os.path.join("/tmp", os.path.basename(args.rl_path))
    stats = build_rl(nodes, edges, local)
    print("built", stats)

    os.makedirs(os.path.dirname(args.rl_path), exist_ok=True)
    shutil.copyfile(local, args.rl_path)
    manifest = {**stats, "path": args.rl_path, "source_tables": [f"{fq}.nodes", f"{fq}.edges"],
                "relate_version": getattr(relate, "__version__", "?"),
                "built_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    with open(os.path.splitext(args.rl_path)[0] + ".manifest.json", "w") as f:
        json.dump(manifest, f, indent=2)
    print("copied to", args.rl_path, manifest)


if __name__ == "__main__":
    main()
