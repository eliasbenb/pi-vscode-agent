#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

mkdir -p demo/.cache demo/out
pnpm exec vsce package --no-dependencies --out demo/.cache/pi-vscode-agent.vsix
docker build -q -t pi-vscode-demo demo >/dev/null

args=(--rm --init --shm-size=1g -u "$(id -u):$(id -g)" -v "$PWD:/work/repo" -w /work/repo)
if [[ "${1:-}" == dev ]]; then
  exec docker run "${args[@]}" -p 127.0.0.1:9339:9339 pi-vscode-demo node demo/src/dev.mjs
fi
exec docker run "${args[@]}" pi-vscode-demo node demo/src/main.mjs "$@"
