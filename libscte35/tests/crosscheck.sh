#!/usr/bin/env bash
# ctest wrapper: run the threefive cross-check (exit 77 = skipped).
exec python3 -I "$(dirname "$0")/crosscheck.py" "$@"
