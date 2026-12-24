"""Loopback-only Qwen3 MLX experiment for Koed's embedding HTTP client."""

import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import mlx.core as mx
from mlx_lm.utils import load_model
from tokenizers import Tokenizer


class Embedder:
    def __init__(self, directory):
        if not mx.metal.is_available():
            raise RuntimeError("Metal required")
        mx.set_default_device(mx.gpu)
        self.tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        # Match the pinned GGUF tokenizer, which preserves decomposed Unicode.
        self.tokenizer.normalizer = None
        model, config = load_model(directory)
        if config["model_type"] != "qwen3" or config["quantization"]["bits"] != 8:
            raise ValueError("Expected the Qwen3 MLX 8-bit checkpoint")
        self.backbone = model.model
        self.eos = config["eos_token_id"]

    def embed(self, texts):
        # The checkpoint's tokenizer post-processor appends EOS. The causal
        # attention mask keeps right padding invisible to every real token.
        rows = [self.tokenizer.encode(text).ids for text in texts]
        lengths = [len(row) for row in rows]
        width = max(lengths)
        if sum(lengths) > 8192 or width * len(rows) > 16384:
            raise ValueError("Oversized batch")
        tokens = mx.array([row + [self.eos] * (width - len(row)) for row in rows])
        hidden = self.backbone(tokens)
        pooled = hidden[mx.arange(len(rows)), mx.array(lengths) - 1].astype(mx.float32)
        vectors = pooled / mx.linalg.norm(pooled, axis=1, keepdims=True)
        return {
            "data": [
                {"index": i, "embedding": v} for i, v in enumerate(vectors.tolist())
            ],
            "usage": {"prompt_tokens": sum(lengths)},
        }

    def tokenize(self, text):
        ids = self.tokenizer.encode(text, add_special_tokens=False).ids
        return {"tokens": [{"id": i, "piece": self.decode([i])} for i in ids]}

    def decode(self, ids):
        return self.tokenizer.decode(ids, skip_special_tokens=False)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, result, status=200):
        data = json.dumps(result, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path == "/health":
            self.respond({"status": "ok", "device": mx.device_info()["device_name"]})
        else:
            self.send_error(404)

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4_000_000:
                raise ValueError("Invalid length")
            body = json.loads(self.rfile.read(length))
            if self.path == "/tokenize":
                self.respond(self.server.engine.tokenize(body["content"]))
            elif self.path == "/detokenize":
                self.respond({"content": self.server.engine.decode(body["tokens"])})
            elif self.path == "/v1/embeddings":
                texts = body["input"]
                if (
                    not isinstance(texts, list)
                    or not texts
                    or not all(isinstance(t, str) for t in texts)
                ):
                    raise ValueError("Expected a batch")
                self.respond(self.server.engine.embed(texts))
            else:
                self.send_error(404)
        except (KeyError, TypeError, ValueError, OverflowError):
            self.respond({"error": "Invalid benchmark input"}, 400)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    engine = Embedder(args.model)
    with HTTPServer(("127.0.0.1", args.port), Handler) as server:
        server.engine = engine
        server.serve_forever()
