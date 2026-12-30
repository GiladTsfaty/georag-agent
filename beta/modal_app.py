"""Deploy the ARGUS beta to Modal.

From this folder:   python -m modal deploy modal_app.py

What goes into the app:
- the agent, from the team repo's AgentRag/ folder (AGENT_DIR), without .env, tests, evaluation runs or notebooks:
  no key of anyone's ever leaves this PC;
- the graph with dates, prepared once while the app is built (graph.pkl: it loads in about 3 s, not 13);
- server.py and the page (web/).

What it may spend: half a core reserved (up to one while it loads or answers) and 2 GB while awake, one copy at
most, asleep after 5 idle minutes. Awake 24/7 but idle that is about $29 a month, under the Starter plan's $30 of
free credit; kept busy nonstop it could use up the credit before the month ends, and then the site pauses until
the next month. The workspace spend limit is $0, so it never becomes a charge. A wake-up takes about 12 s (30 s on
a strict half core). No Volumes: Modal bills their storage even when everything else has stopped.

The address: https://giladtsfaty--argus.modal.run (the label below).

The secret "argus-beta" holds ARGUS_FREE_KEY (the free-models key, $0 credit limit) and FEEDBACK_URL.
"""
import os
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
AGENT_DIR = Path(os.environ.get("AGENT_DIR") or HERE.parent.parent / "Corpus2GeoRAG" / "AgentRag")
GRAPH_FILE = Path(os.environ.get("GRAPH_FILE")
                  or AGENT_DIR.parent / "Graph_n_Geocoding" / "with_dates" / "knowledge_graph.json.gz")
NOT_SHIPPED = [".env", ".env.*", "venv", ".venv", "eval", "tests", "analysis", "ner_review", "__pycache__", "*.ipynb",
               "*.md", "*.csv", "*.xlsx"]

image = (
    modal.Image.debian_slim(python_version="3.14")
    .pip_install_from_requirements(str(AGENT_DIR / "requirements.txt"))
    .pip_install("fastapi>=0.115", "httpx>=0.27")
    .add_local_dir(AGENT_DIR, "/app/agent", copy=True, ignore=NOT_SHIPPED)
    .add_local_file(GRAPH_FILE, "/app/graph/knowledge_graph.json.gz", copy=True)
    .add_local_file(HERE / "server.py", "/app/server.py", copy=True)
    .env({"AGENT_DIR": "/app/agent", "GRAPH_PATH": "/app/graph/knowledge_graph.json.gz",
          "GRAPH_CACHE": "/app/graph/graph.pkl", "WEB_DIR": "/app/web"})
    .run_commands("cd /app && python server.py --build-cache")
    .add_local_dir(HERE / "web", "/app/web")   # last: a change to the page doesn't rebuild the graph
)

app = modal.App("argus-beta")


@app.function(
    image=image,
    cpu=(0.5, 1.0),             # request, limit: half a core reserved, up to one while loading or answering
    memory=(2048, 2560),        # MiB: the prepared graph needs about 1.6 GB
    max_containers=1,
    scaledown_window=300,       # asleep after 5 idle minutes; waking takes a few seconds
    timeout=300,
    secrets=[modal.Secret.from_name("argus-beta")],
)
@modal.concurrent(max_inputs=8)
@modal.asgi_app(label="argus")   # the address: <workspace>--argus.modal.run
def web():
    import sys
    sys.path.insert(0, "/app")
    from server import app as fastapi_app
    return fastapi_app
