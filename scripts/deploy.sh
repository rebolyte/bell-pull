#!/bin/bash
set -euo pipefail

# To be run from local machine
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"
IMAGE_BASE="ghcr.io/rebolyte/bell-pull"

deploy_to_vps() {
    local compose_dir public_url attempt
    local -a ssh_cmd=(ssh -p "${VPS_SSH_PORT:-22}" "$VPS_USER@$VPS_TS_IP")
    printf -v compose_dir '%q' "$VPS_COMPOSE_DIR"

    "${ssh_cmd[@]}" "COMPOSE_DIR=$compose_dir bash -s" < "$SCRIPT_DIR/restart-container.sh"

    echo "Running post-deploy checks..."
    for attempt in 1 2 3 4 5; do
        sleep 3
        if public_url=$("${ssh_cmd[@]}" "docker exec bellpull sh -c 'bun scripts/check.ts --telegram-only >&2 && printenv PUBLIC_URL'") &&
            PUBLIC_URL="$public_url" bun "$SCRIPT_DIR/check-http.ts"; then
            return 0
        fi
        echo "Check attempt $attempt/5 failed"
    done

    echo "Error: post-deploy check failed; Bell Pull is still deployed" >&2
    return 1
}

if [[ "${1:-}" == --vps-only ]]; then
    deploy_to_vps
    exit 0
fi

# Source .env for VPS credentials
if [[ ! -f "$PROJECT_ROOT/.env" ]]; then
    echo "Error: .env file not found"
    exit 1
fi
source "$PROJECT_ROOT/.env"

if [[ -z "${VPS_TS_IP:-}" ]] || [[ -z "${VPS_USER:-}" ]]; then
    echo "Error: VPS_TS_IP and VPS_USER must be set in .env"
    exit 1
fi

if [[ -n $(git status -s) ]]; then
    echo "Error: There are uncommitted changes in the working directory"
    echo "Please commit or stash your changes before deploying"
    exit 1
fi

CURRENT_BRANCH=$(git -C "$PROJECT_ROOT" rev-parse --abbrev-ref HEAD)
if [[ "$CURRENT_BRANCH" != "main" ]]; then
    echo "Error: Must be on main branch to deploy"
    exit 1
fi

# Calculate calver: YYYY.MM.patch
CURRENT_VERSION=$(bun -e "console.log(require('$PROJECT_ROOT/package.json').version)")
YEAR_MONTH="$(date +%Y).$(date +%m)"

if [[ "$CURRENT_VERSION" == "$YEAR_MONTH."* ]]; then
    PATCH=$(echo "$CURRENT_VERSION" | cut -d. -f3)
    VERSION="$YEAR_MONTH.$((PATCH + 1))"
else
    VERSION="$YEAR_MONTH.1"
fi

echo "Version: $CURRENT_VERSION -> $VERSION"

# Update package.json
bun -e "
const path = '$PROJECT_ROOT/package.json';
const pkg = await Bun.file(path).json();
pkg.version = '$VERSION';
await Bun.write(path, JSON.stringify(pkg, null, 2) + '\n');
"

# Commit version bump locally
git -C "$PROJECT_ROOT" add package.json
git -C "$PROJECT_ROOT" commit -m "chore: bump version to $VERSION"

# Create git tag locally
TAG="v$VERSION"
git -C "$PROJECT_ROOT" tag "$TAG" -m ""

cleanup_on_failure() {
    echo "Build failed, rolling back local commit and tag..."
    git -C "$PROJECT_ROOT" tag -d "$TAG" 2>/dev/null || true
    git -C "$PROJECT_ROOT" reset --soft HEAD~1
    git -C "$PROJECT_ROOT" restore --staged package.json
    git -C "$PROJECT_ROOT" restore package.json
}
trap cleanup_on_failure ERR

# Build and push Docker images
docker build --platform linux/amd64 -t "$IMAGE_BASE:$VERSION" -t "$IMAGE_BASE:latest" "$PROJECT_ROOT"
docker push "$IMAGE_BASE:$VERSION"
docker push "$IMAGE_BASE:latest"

# Push commit and tag after successful docker build
git -C "$PROJECT_ROOT" push origin HEAD
git -C "$PROJECT_ROOT" push origin "$TAG"

# clear trap
trap - ERR

# Create GitHub release
gh release create "$TAG" --title "Release $TAG" --generate-notes

# Deploy to VPS
deploy_to_vps

echo "Deployed $TAG!"
