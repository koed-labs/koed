#!/bin/sh
set -eu

# Disposable PR only. Match the public v1.6.0 Desktop sign-in configuration
# in the candidate build; leave ordinary local and PR CI packaging unchanged.
if [ "${GITHUB_EVENT_NAME:-}" = workflow_dispatch ] &&
  [ "${GITHUB_WORKFLOW:-}" = 'Signed macOS candidate artifact' ] &&
  [ "${GITHUB_REF:-}" = refs/heads/main ]; then
  export KOED_ACCOUNT_RELEASE=true
  export KOED_ACCOUNT_ENABLED=true
  export KOED_ACCOUNT_CLIENT_ID=client_01M7N1WW8E1S0YBKZCWDCDGJ2G
  export KOED_ACCOUNT_ENVIRONMENT=production
  export KOED_ACCOUNT_LOGIN_MODE=forwarder
  export KOED_ACCOUNT_FORWARDER_URL=https://login.koed.ai/desktop/callback
fi

exec pnpm --filter @koed-labs/desktop package:mac
