#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

if [[ $# -ne 1 || ! "$1" =~ ^v?[0-9]{4}\.[0-9]{2}\.[0-9]+$ ]]; then
    echo "Usage: $0 <version> (for example, 2026.12.5 or v2026.12.5)" >&2
    exit 1
fi
VERSION="${1#v}"

if [[ ! -f "$PROJECT_ROOT/.env" ]]; then
    echo "Error: .env file not found" >&2
    exit 1
fi
source "$PROJECT_ROOT/.env"

if [[ -z "${VPS_TS_IP:-}" || -z "${VPS_USER:-}" || -z "${VPS_COMPOSE_DIR:-}" ]]; then
    echo "Error: VPS_TS_IP, VPS_USER and VPS_COMPOSE_DIR must be set in .env" >&2
    exit 1
fi
command -v bun >/dev/null

ssh_args=(-p "${VPS_SSH_PORT:-22}" "$VPS_USER@$VPS_TS_IP")
printf -v compose_dir '%q' "$VPS_COMPOSE_DIR"
printf -v image_tag '%q' "$VERSION"
ssh "${ssh_args[@]}" "COMPOSE_DIR=$compose_dir BELLPULL_TAG=$image_tag bash -s" < "$SCRIPT_DIR/restart-container.sh"
public_url=$(ssh "${ssh_args[@]}" 'docker exec bellpull printenv PUBLIC_URL')
PUBLIC_URL="$public_url" bun "$SCRIPT_DIR/check.ts"

echo "Rolled back to $VERSION"
