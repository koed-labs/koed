#!/bin/bash
# Run from a verified check kit on the test Mac. Requires only macOS tools.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
fail() { echo "$*" >&2; exit 1; }
[[ $# == 1 || ( $# == 2 && $2 == --rehearsal ) ]] || fail "Expected a checkpoint directory and optional --rehearsal"
model=$(cd "$1" && pwd -P)
cd "$(dirname "$0")"
kit=$(pwd -P)
pin() { plutil -extract "$1" raw -o - pins.json; }
verify() {
  [[ -f $1 && ! -L $1 && $2 =~ ^[0-9a-f]{64}$ ]] || fail "Invalid or missing file: $1"
  [[ $(openssl dgst -sha256 < "$1" | awk '{print $NF}') == "$2" ]] || fail "Digest mismatch: $1"
}

os=$(sw_vers -productVersion)
[[ $(uname -m) == arm64 && ${os%%.*} -ge 26 ]] || fail "Expected native Apple silicon and macOS 26 or later"
mode=offline
if [[ ${2:-} == --rehearsal ]]; then
  mode=rehearsal
else
  if [[ -d /Library/Developer/CommandLineTools || -d /Applications/Xcode.app ]] || xcode-select -p >/dev/null 2>&1; then
    fail "Developer tools detected. Use --rehearsal on a build Mac."
  fi
  if route -n get default >/dev/null 2>&1 || route -n get -inet6 default >/dev/null 2>&1; then
    fail "Disconnect this Mac from the network before testing."
  fi
fi

work=$(mktemp -d "$kit/test.XXXXXX")
pid=
cleanup() {
  if [[ -n $pid ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
socket="$work/s"
[[ ${#socket} -lt 104 ]] || fail "Use a shorter kit path"
mkdir "$work/home" "$work/model"
# Copy before hashing so that the child uses only the verified local files.
for i in 0 1 2; do
  name=$(pin "model.$i.name")
  case "$name" in config.json|tokenizer.json|model.safetensors) ;; *) fail "Unexpected model file" ;; esac
  [[ -f "$model/$name" && ! -L "$model/$name" ]] || fail "Missing regular model file: $name"
  cp "$model/$name" "$work/model/$name"
  verify "$work/model/$name" "$(pin "model.$i.sha256")"
done
cp runtime.tar.gz "$work/runtime.tar.gz"
verify "$work/runtime.tar.gz" "$(pin archive)"
tar -xzf "$work/runtime.tar.gz" -C "$work"
root="$work/koed-runtime"
bin="$root/mlx/koed-mlx-server"
verify "$root/native-core-manifest.json" "$(pin manifest)"
verify "$bin" "$(pin server)"
verify "$root/mlx/mlx.metallib" "$(pin shader)"
codesign --verify --strict "$bin"
info=$(codesign -dvvv "$bin" 2>&1)
if [[ $mode == rehearsal && $info == *Signature=adhoc* ]]; then
  mode=adhoc-rehearsal
else
  codesign --verify --strict -R '=anchor apple generic and identifier "ai.koed.mlx-server" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists' "$bin"
  grep -q '^Timestamp=' <<< "$info" || fail "Missing secure timestamp"
  grep -q '^CodeDirectory .*flags=.*(runtime)' <<< "$info" || fail "Missing hardened runtime"
fi

token=$(openssl rand -hex 32)
printf 'Authorization: Bearer %s\n' "$token" > "$work/auth"
(
  cd "$work/home"
  exec env -i HOME="$work/home" TMPDIR="$work/home" PATH=/usr/bin:/bin \
    /bin/bash -c 'read -r KOED_MLX_CHILD_TOKEN; export KOED_MLX_CHILD_TOKEN; exec "$@"' \
    _ "$bin" --model "$work/model" --socket "$socket" <<< "$token"
) >"$work/server.log" 2>&1 &
pid=$!
request() {
  local endpoint=$1
  shift
  curl -q --silent --fail --max-time 30 --noproxy '*' --unix-socket "$socket" \
    -H "@$work/auth" -H "Content-Type: application/json" "http://localhost/$endpoint" "$@"
}
for ((i=0; i<300; ++i)); do
  kill -0 "$pid" 2>/dev/null || fail "The Swift child exited before readiness"
  if [[ -S $socket ]] && request health > "$work/health.json"; then break; fi
  sleep 0.1
done
[[ $i -lt 300 ]] || fail "Metal readiness timed out"
single=$(request v1/embeddings --data-binary "$(pin single)")
batch=$(request v1/embeddings --data-binary "$(pin batch)")
osascript -l JavaScript - "$mode" "$os" "$(sw_vers -buildVersion)" "$(sysctl -n hw.model)" \
  "$(cat "$work/health.json")" "$pid" "$single" "$batch" "$(cat pins.json)" <<'JS'
function run(args) {
  const health = JSON.parse(args[4]), pins = JSON.parse(args[8]);
  if (health.pid !== args[5] || health.status !== "ok" ||
      health.backend !== "metal" || health.runtime !== "swift" || !health.device)
    throw Error("Unexpected child or backend");
  const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);
  function vectors(body, count) {
    const response = JSON.parse(body);
    if (response.data.length !== count || !(response.usage.prompt_tokens > 0))
      throw Error("Unexpected response size or usage");
    return response.data.map((row, i) => {
      const v = row.embedding;
      if (row.index !== i || v.length !== 1024 || !v.every(Number.isFinite) ||
          Math.abs(dot(v, v) - 1) > 0.00002) throw Error("Invalid vector");
      return v;
    });
  }
  const query = vectors(args[6], 1)[0], batch = vectors(args[7], 2);
  const agreement = dot(query, batch[1]);
  if (agreement < 0.9999 || dot(query, batch[0]) >= agreement)
    throw Error("Query and batch disagree or results are out of order");
  return JSON.stringify({mode: args[0], macOS: args[1], build: args[2], hardware: args[3],
    device: health.device, backend: health.backend, inventory: pins.inventory,
    archive: pins.archive, manifest: pins.manifest, server: pins.server, shader: pins.shader,
    checkpoint: pins.checkpoint, dimensions: 1024, batchSize: 2, agreement: agreement});
}
JS
