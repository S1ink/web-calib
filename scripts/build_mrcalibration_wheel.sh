#!/usr/bin/env bash
# Build the MRCalibration wheel that the browser loads into Pyodide.
# Clones the upstream repo at a pinned commit and writes the wheel to
# web/public/wheels/. Needs git and a Python with pip.
set -euo pipefail

REPO=https://github.com/gitbharrat/MRCalibration
COMMIT=d53907fefbf350b5f3d86720b7c40d1544da7b7e

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/web/public/wheels"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet "$REPO" "$work/MRCalibration"
git -C "$work/MRCalibration" checkout --quiet "$COMMIT"
mkdir -p "$out"
python3 -m pip wheel --quiet --no-deps --no-build-isolation -w "$out" "$work/MRCalibration" \
  || python3 -m pip wheel --quiet --no-deps -w "$out" "$work/MRCalibration"
ls -l "$out"
