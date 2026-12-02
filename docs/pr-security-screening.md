# Screening untrusted pull requests

The PR security screen runs the base branch's workflow and rules for pull requests targeting `main`. Dependency Review fails for newly introduced vulnerabilities rated high or critical that GitHub detects; it does not detect typosquats. Semgrep is advisory. Review their logs alongside the blob inventory; use the numeric filenames in scanner output to find the original paths in the inventory.

The static lane fetches Git objects into a bare repository and verifies the head SHA. It never checks out, builds, or runs the PR. It exports changed regular head blobs under generated names, without original file permissions or contributor configuration. The scanners run in network-disabled containers using pinned images and read-only inputs. Deletions, non-regular entries, and blobs over the screening budget receive inventory entries only. Renamed paths, binaries, and language-specific exclusions need human review; a green check is not a clean bill of health.

## Maintainer rollout

1. Enable the dependency graph and verify Dependency Review detects a pnpm lockfile change. Test the workflow on a fork PR before requiring its check; verify the check is associated with the correct PR revision, succeeds without write credentials, and reruns on a new head. Don't require the advisory scanner job as a security decision.
2. Enable required code-owner approval and dismissal of stale approvals on `main`. Confirm GitHub recognizes `@koed-labs/dev` as a code owner. The `CODEOWNERS` file alone does not enforce review.
3. Keep build/test CI separate. It already installs PR dependencies, including on Blacksmith runners; static screening does not prevent that execution. Verify fork approval policy, runner isolation and cache namespaces in repository and runner settings before treating that lane as suitable for adversarial code. Do not share writable caches or consume PR artifacts in signing or release jobs. The release workflow is push-triggered and the macOS candidate workflow is manually dispatched; audit their inputs and provenance checks separately. A trusted trigger alone does not make an input trusted.
4. Review advisory results before widening rules or enforcing them. Pilot Malcontent separately once a pinned image passes a smoke test on the intended runner. Keep comments, write tokens, and privileged downstream artifact consumers out of this lane.

A static screen supports further isolated review of the exact head SHA; it does not authorize a local checkout, dependency install, or execution.
