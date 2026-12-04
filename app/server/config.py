import functools
import os

os.environ.setdefault("RELATE_TELEMETRY", "off")

IS_DATABRICKS_APP = bool(os.environ.get("DATABRICKS_APP_NAME"))

RL_VOLUME_PATH = os.environ.get(
    "RELATE_RL_VOLUME_PATH", "/Volumes/messer_sandbox_catalog/relate_graph_poc/graph/supply_chain.rl"
)
# Local dev: open this file instead of the volume copy.
RL_LOCAL_PATH = os.environ.get("RELATE_RL_LOCAL_PATH", "")
RL_CACHE_DIR = os.environ.get("RELATE_RL_CACHE_DIR", "/tmp/relate_graph_poc")

SERVING_ENDPOINT = os.environ.get("SERVING_ENDPOINT", "databricks-claude-sonnet-5-5")

STATEMENT_TIMEOUT_S = float(os.environ.get("RELATE_STATEMENT_TIMEOUT_S", "10"))
DEFAULT_ROW_LIMIT = int(os.environ.get("RELATE_DEFAULT_ROW_LIMIT", "300"))
MAX_ROW_LIMIT = int(os.environ.get("RELATE_MAX_ROW_LIMIT", "2000"))

UC_SCHEMA = os.environ.get("UC_SCHEMA", "messer_sandbox_catalog.relate_graph_poc")
DATA_BUILD = os.environ.get(
    "GRAPH_BUILD_DESCRIPTION",
    "Databricks job relate_graph_poc_build_graph: generate → Delta tables nodes/edges → build .rl → copy to volume",
)


@functools.lru_cache(maxsize=1)
def workspace_client():
    from databricks.sdk import WorkspaceClient

    if IS_DATABRICKS_APP:
        return WorkspaceClient()
    return WorkspaceClient(profile=os.environ.get("DATABRICKS_PROFILE", "messer-sandbox"))
