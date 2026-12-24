#!/bin/bash
set -euo pipefail
exec "$(dirname "$0")/../../../scripts/native-runtime/build-swift-mlx.sh" "${MLX_BENCH_DIR:?Set MLX_BENCH_DIR}"
