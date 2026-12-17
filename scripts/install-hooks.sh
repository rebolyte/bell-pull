#!/bin/sh
set -e

if [ -n "$CI" ] || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  exit 0
fi

if ! command -v prek >/dev/null 2>&1; then
  echo "Install prek (brew install prek or uv tool install prek), then rerun bun install." >&2
  exit 1
fi

prek install
