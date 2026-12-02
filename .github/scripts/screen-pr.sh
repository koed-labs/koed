#!/usr/bin/env bash
set -euo pipefail
# Keep diagnostics and the command-processing markers in the same ordered stream.
exec 2>&1

screen="$RUNNER_TEMP/screen"
phase="Git blob export"
log_token=$(openssl rand -hex 32)

finish() {
  local code=$? state=Complete skipped=unknown truncated=no
  printf '\n::%s::\n' "$log_token"
  if [[ -f "$screen/skipped" ]]; then
    read -r skipped < "$screen/skipped"
  fi
  if [[ -f "$screen/log-truncated" ]]; then
    truncated=yes
  fi
  if (( code != 0 )); then
    state="Failed ($phase)"
  elif [[ "$skipped" != 0 || "$truncated" == yes ]]; then
    state=Partial
  fi
  {
    printf '### Static security advisories: %s\n\n' "$state"
    printf -- '- Changed head entries not exported: %s\n' "$skipped"
    printf -- '- Scanner log truncated: %s\n' "$truncated"
    printf '\nReview the inventory and scanner log. A completed scan is not a security approval.\n'
  } >> "$GITHUB_STEP_SUMMARY"
}

# Filenames, Git diagnostics, and scanner snippets are data, not Actions commands.
printf '::stop-commands::%s\n' "$log_token"
trap finish EXIT

[[ "$BASE" =~ ^[a-f0-9]{40}$ && "$HEAD_SHA" =~ ^[a-f0-9]{40}$ && "$PR_NUMBER" =~ ^[0-9]+$ ]]
repo="$RUNNER_TEMP/screen.git"
git init --bare --template= "$repo"
git -C "$repo" -c credential.helper= fetch --no-tags --no-recurse-submodules \
  "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git" "$BASE" "+refs/pull/$PR_NUMBER/head:refs/review/head"
test "$(git -C "$repo" rev-parse refs/review/head)" = "$HEAD_SHA"
node .github/scripts/screen-pr-blobs.mjs "$repo" "$BASE" "$HEAD_SHA" "$screen"

phase=Semgrep
docker run --rm --network none --memory 2g --cpus 2 --pids-limit 128 --cap-drop ALL \
  --security-opt no-new-privileges \
  -v "$screen/head:/input:ro" \
  -v "$PWD/.github/security/semgrep.yml:/rules.yml:ro" \
  semgrep/semgrep@sha256:0c8dfa7aa1ca8c50233ec9110e8cd88d139dedd603d56507493f74c6f4b3e062 \
  semgrep scan --config /rules.yml --metrics off --disable-version-check \
  --no-git-ignore --disable-nosem --strict /input \
  2>&1 | LC_ALL=C awk -v marker="$screen/log-truncated" '
    NR > 300 { truncated = 1; next }
    {
      gsub(/[^[:print:]]/, "?")
      if (length($0) > 2000) truncated = 1
      print "Scanner output: " substr($0, 1, 2000)
    }
    END {
      if (truncated) {
        print "Scanner output truncated"
        print "yes" > marker
      }
    }'
