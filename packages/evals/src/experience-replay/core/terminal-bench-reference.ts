export const TERMINAL_BENCH_4_DATASET_NAME = "terminal-bench/terminal-bench";
export const TERMINAL_BENCH_4_DATASET_REF =
  "sha256:39d9f44b40420cde8fdcc087579c0d72a7e14fa3656d603c3f0d22fb35e27732";
export const TERMINAL_BENCH_4_PUBLIC_REFERENCE_JOB_ID =
  "ddf13529-2897-5989-a666-54f10698907f";

export interface PublishedTerminalBenchDataset {
  kind: "published_hub";
  name: typeof TERMINAL_BENCH_4_DATASET_NAME;
  ref: typeof TERMINAL_BENCH_4_DATASET_REF;
}
