import json
import sys
import time
from pathlib import Path

from importlib.metadata import version
from mempalace.config import MempalaceConfig
from mempalace.convo_miner import mine_convos
from mempalace.mcp_server import tool_search
from mempalace.palace import get_collection


def main():
    request = json.load(sys.stdin)
    sources = Path(request["sources"])
    sources.mkdir(mode=0o700)
    names = {}
    for index, session in enumerate(request["sessions"]):
        name = f"session-{index + 1:04d}.md"
        lines = [f"Session date: {session['id']}"]
        for turn in session["turns"]:
            speaker = {"user": "> User:", "assistant": "Assistant:"}[turn["role"]]
            lines.append(f"{speaker} {turn['text']}")
        with (sources / name).open("x", encoding="utf8") as target:
            target.write("\n\n".join(lines) + "\n")
        names[name] = session["id"]
    config = MempalaceConfig()
    started = time.perf_counter()
    mine_convos(str(sources), config.palace_path, wing="history")
    ingested = time.perf_counter() - started
    count = get_collection(config.palace_path, create=False, read_only=True).count()
    if count < 1:
        raise RuntimeError("MemPalace mined no drawers")
    rows = []
    for question in request["queries"]:
        started = time.perf_counter()
        result = tool_search(question["query"], limit=request["limit"])
        if result.get("error") or result.get("vector_disabled"):
            raise RuntimeError("MemPalace native recall failed")
        hits = [{"text": hit["text"], "date": names[hit["source_file"]]}
                for hit in result["results"]]
        rows.append({"id": question["id"], "hits": hits,
                     "ms": round((time.perf_counter() - started) * 1000)})
    output = {"version": version("mempalace"), "backend": config.backend,
              "embedder": config.embedding_model, "drawers": count,
              "ingestSeconds": ingested, "rows": rows}
    with Path(request["output"]).open("x", encoding="utf8") as dest:
        json.dump(output, dest, allow_nan=False)


if __name__ == "__main__":
    main()
