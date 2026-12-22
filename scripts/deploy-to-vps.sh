#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SSH=(ssh -p "${VPS_SSH_PORT:-22}" "$VPS_USER@$VPS_TS_IP")
printf -v compose_dir '%q' "$VPS_COMPOSE_DIR"

"${SSH[@]}" "COMPOSE_DIR=$compose_dir bash -s" < "$SCRIPT_DIR/restart-container.sh"

echo "Running post-deploy checks..."
for attempt in 1 2 3 4 5; do
    sleep 3
    if public_url=$("${SSH[@]}" "cd $compose_dir && docker compose exec -T bellpull printenv PUBLIC_URL") &&
        PUBLIC_URL="$public_url" bun "$SCRIPT_DIR/check.ts" --http-only &&
        "${SSH[@]}" "cd $compose_dir && docker compose exec -T bellpull bun scripts/check.ts --telegram-only"; then
        exit 0
    fi
    echo "Check attempt $attempt/5 failed"
done

echo "Error: post-deploy check failed; Bell Pull is still deployed" >&2
exit 1
