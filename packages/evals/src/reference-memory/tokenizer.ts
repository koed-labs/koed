import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { z } from "zod";

export const REFERENCE_TIKTOKEN_VERSION = "0.12.0";
export const REFERENCE_RANKS_URL =
  "https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken";
export const REFERENCE_RANKS_SHA256 =
  "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d";

const encodingSchema = z.enum(["o200k_base", "o200k_harmony"]);
const responseSchema = z.object({
  version: z.literal(REFERENCE_TIKTOKEN_VERSION),
  encoding: encodingSchema,
  modelEncoding: z.string().nullable(),
  ranksSha256: z.literal(REFERENCE_RANKS_SHA256),
  definitionSha256: z.string().regex(/^[a-f0-9]{64}$/),
  counts: z.array(z.number().int().nonnegative())
});

// The pinned upstream library verifies the ranks too. Check the explicit cache
// first so counting never silently downloads assets or reads the default cache.
const pythonCounter = String.raw`
import hashlib, importlib.metadata, json, os, pathlib, sys
request = json.load(sys.stdin)
if importlib.metadata.version("tiktoken") != "0.12.0":
    raise RuntimeError("tiktoken==0.12.0 is required")
url = "https://openaipublic.blob.core.windows.net/encodings/o200k_base.tiktoken"
expected = "446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d"
cache = pathlib.Path(request["cacheDirectory"]).resolve(strict=True)
asset = cache / hashlib.sha1(url.encode()).hexdigest()
if hashlib.sha256(asset.read_bytes()).hexdigest() != expected:
    raise RuntimeError("Token ranks cache hash mismatch")
os.environ["TIKTOKEN_CACHE_DIR"] = str(cache)
import tiktoken
encoding = tiktoken.get_encoding(request["encoding"])
try:
    model_encoding = tiktoken.model.encoding_name_for_model(request["model"])
except KeyError:
    model_encoding = None
definition = {
    "pattern": encoding._pat_str,
    "special_tokens": encoding._special_tokens,
    "mergeable_ranks_sha256": expected,
}
fingerprint = hashlib.sha256(json.dumps(definition, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
print(json.dumps({
    "version": importlib.metadata.version("tiktoken"),
    "encoding": encoding.name,
    "modelEncoding": model_encoding,
    "ranksSha256": expected,
    "definitionSha256": fingerprint,
    "counts": [len(encoding.encode_ordinary(text)) for text in request["texts"]],
}))
`;

export interface ReferenceTokenCountOptions {
  python: string;
  cacheDirectory: string;
  model: string;
  encoding: z.infer<typeof encodingSchema>;
  texts: readonly string[];
}

/** Counts literal caller text, including strings resembling special tokens. */
export async function countReferenceTextTokens(
  options: ReferenceTokenCountOptions
) {
  encodingSchema.parse(options.encoding);
  if (!options.model.trim() || !options.python || !options.cacheDirectory) {
    throw new Error(
      "Python, explicit token ranks cache and model are required"
    );
  }
  const input = JSON.stringify(options);
  if (Buffer.byteLength(input) > 64 * 1024 * 1024) {
    throw new Error("Token counting batch exceeds 64 MiB");
  }
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      options.python,
      ["-I", "-c", pythonCounter],
      { timeout: 120_000, maxBuffer: 1024 * 1024, encoding: "utf8" },
      (error, output) => {
        if (error)
          reject(
            new Error("Pinned offline tokenizer failed", { cause: error })
          );
        else resolve(output);
      }
    );
    child.stdin?.on("error", () => {
      // The callback reports early process exits with the Python diagnostic.
    });
    child.stdin?.end(input);
  });
  const result = responseSchema.parse(JSON.parse(stdout));
  if (
    result.encoding !== options.encoding ||
    result.counts.length !== options.texts.length
  ) {
    throw new Error("Tokenizer response does not match the requested batch");
  }
  return {
    schema: "koed.reference-text-token-counts.v1" as const,
    library: "openai/tiktoken" as const,
    libraryVersion: result.version,
    encoding: result.encoding,
    encodingDefinitionSha256: result.definitionSha256,
    ranks: { url: REFERENCE_RANKS_URL, sha256: result.ranksSha256 },
    model: options.model,
    modelEncoding: result.modelEncoding,
    modelMapping:
      result.modelEncoding === null
        ? ("unknown" as const)
        : result.modelEncoding === result.encoding
          ? ("library-mapped" as const)
          : ("different-encoding" as const),
    scope: "caller-text-only" as const,
    specialTokenPolicy: "literal-text" as const,
    requestContextAdmission: "unknown" as const,
    requestContextAdmissionReason:
      "Caller text counts exclude native AI Client instructions, tools, schemas and message framing; provider request usage must be recorded separately.",
    texts: options.texts.map((text, index) => ({
      sha256: createHash("sha256").update(text).digest("hex"),
      tokens: result.counts[index]!
    }))
  };
}
