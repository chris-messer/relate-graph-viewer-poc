"""Local build: generate the demo graph and write data/supply_chain.rl.

Used for local app development. The deployed app reads the .rl that the
Databricks job builds from the Delta tables (see resources/build_graph_job.yml).

    RELATE_TELEMETRY=off python scripts/build_local.py [--upload]

--upload copies the local .rl to the UC volume with the Databricks CLI
(profile from DATABRICKS_PROFILE, default messer-sandbox). Only a fallback;
the job is the normal path.
"""
import argparse
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "graph_build"))

from rl_builder import build_rl  # noqa: E402
from supply_chain import generate  # noqa: E402

VOLUME_RL = "/Volumes/messer_sandbox_catalog/relate_graph_poc/graph/supply_chain.rl"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "data", "supply_chain.rl"))
    ap.add_argument("--upload", action="store_true")
    args = ap.parse_args()
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    nodes, edges = generate()
    print(build_rl(nodes, edges, args.out))
    if args.upload:
        profile = os.environ.get("DATABRICKS_PROFILE", "messer-sandbox")
        subprocess.run(["databricks", "fs", "cp", "--overwrite", args.out, f"dbfs:{VOLUME_RL}", "-p", profile], check=True)
        print("uploaded to", VOLUME_RL)


if __name__ == "__main__":
    main()
