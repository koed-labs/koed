"""Untimed Linux probe. Use only a trusted input.json from run.mjs in an empty directory."""

import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import time
import urllib.request


def digest(path):
    with path.open("rb") as stream:
        h = hashlib.sha256()
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
        return h.hexdigest()


def download(url, target, expected):
    subprocess.run([
        "curl", "--proto", "=https", "--proto-redir", "=https", "-fsSL",
        "--retry", "2", "--max-time", "240", url, "-o", target,
    ], check=True)
    if digest(Path(target)) != expected:
        raise ValueError(f"Unexpected digest for {target}")


def call(route, **args):
    req = urllib.request.Request(
        "http://127.0.0.1:18643/" + route,
        data=json.dumps(args).encode() if args else None,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=40) as reply:
        return json.load(reply)


def embed(texts, size):
    vectors = []
    for start in range(0, len(texts), size):
        batch = texts[start:start + size]
        rows = call("v1/embeddings", model="qwen3-0.6b", input=batch)["data"]
        if [r["index"] for r in rows] != list(range(len(batch))):
            raise ValueError("Incomplete or unordered response")
        for row in rows:
            vector = row["embedding"]
            if len(vector) != 1024 or not all(map(math.isfinite, vector)):
                raise ValueError("Invalid embedding")
            vectors.append(vector)
    return vectors


def probe(meta):
    docs, queries = meta["docs"], meta["queries"]
    texts = docs + queries + meta["special"] + [meta["longText"]]

    def decode(tokens):
        return call("detokenize", tokens=tokens)["content"]

    ids = []
    for text in texts:
        tokens = call("tokenize", content=text, add_special=False,
                      parse_special=True, with_pieces=True)["tokens"]
        ids.append([t["id"] for t in tokens])
    # The service reserves eight tokens of the 512-token microbatch.
    pieces = [decode(ids[-1][i:i + 504]).strip() for i in range(0, len(ids[-1]), 504)]
    documents = embed(docs, 8)
    questions = embed(queries, 1)
    batches = {"repeat": embed(queries, 1)}
    for size in (2, 4, 8):
        batches[f"forward{size}"] = embed(queries, size)
        batches[f"reverse{size}"] = embed(queries[::-1], size)[::-1]
    batches["repeat4"] = embed(queries, 4)
    return {
        "documents": documents, "questions": questions, "batches": batches,
        "ids": ids, "pieces": pieces,
        "roundTrips": sum(decode(row) == text for row, text in zip(ids, texts)),
    }


def run(stage=print):
    source = Path("input.json")
    meta = json.loads(source.read_bytes())
    pin = meta["pin"]
    gpu = subprocess.check_output([
        "nvidia-smi", "--query-gpu=name,driver_version,compute_cap",
        "--format=csv,noheader",
    ], text=True).strip()
    stage("CUDA add-on")
    download(pin["url"], "runtime.tgz", pin["sha256"])
    subprocess.run(["tar", "-xzf", "runtime.tgz"], check=True)
    binary, = Path(".").rglob("llama.cpp/cuda/llama-server")
    binary = binary.resolve()
    manifest_path = binary.parent / "native-cuda-manifest.json"
    if digest(manifest_path) != pin["manifestSha256"]:
        raise ValueError("Unexpected CUDA manifest")
    manifest = json.loads(manifest_path.read_bytes())
    if manifest["kind"] != "cuda" or any(
        manifest[k] != pin[k] for k in ("llamaCpp", "recipeId", "cuda")
    ):
        raise ValueError("Unexpected CUDA build")
    entry, = (x for x in manifest["inventory"] if x["path"] == "llama.cpp/cuda/llama-server")
    if digest(binary) != entry["sha256"]:
        raise ValueError("Unexpected llama-server")
    stage("Qwen checkpoint")
    download(meta["url"], "model.gguf", meta["sha"])
    stage("loading CUDA")
    env = os.environ.copy()
    env["LD_LIBRARY_PATH"] = os.pathsep.join(filter(None, [
        str(binary.parent), env.get("LD_LIBRARY_PATH")
    ]))
    with open("server.log", "x") as log:
        proc = subprocess.Popen([binary, *meta["args"]], env=env, stdout=log, stderr=log)
    try:
        for _ in range(120):
            if proc.poll() is not None:
                raise RuntimeError("llama-server exited")
            try:
                if call("health")["status"] == "ok":
                    break
            except OSError:
                pass
            time.sleep(0.5)
        else:
            raise TimeoutError("llama-server startup")
        log_text = Path("server.log").read_text()
        offload = re.search(r"offloaded ([1-9]\d*)/\1 layers to GPU", log_text, re.I)
        if not offload or "CUDA0" not in log_text:
            raise RuntimeError("Full GPU offload unconfirmed")
        stage("embedding")
        result = probe(meta)
        result["evidence"] = {
            "gpu": gpu, "offload": offload[0], "server": entry["sha256"],
            "source": manifest["llamaCpp"], "manifest": pin["manifestSha256"],
            "runtime": pin["sha256"], "model": meta["sha"], "inputSha256": digest(source),
        }
        return result
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    with open("cuda.json", "x") as output:
        json.dump(run(), output, allow_nan=False)
