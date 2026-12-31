#!/usr/bin/env bash
# Seeded differential fuzz of the built packages against Cap'n Proto C++.
# Usage: diff-fuzz.sh
# Needs `bun run build` first and the capnp release the suite targets on
# PATH (or CAPNP=/path/to/bin/capnp), with its headers and libraries under
# the same prefix. Case counts, the seed and the output directory come from
# the FUZZ_* variables that scripts/diff-fuzz/run.mjs lists.
set -euo pipefail

root="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
capnp=${CAPNP:-$(command -v capnp || true)}
if [[ -z "${capnp}" ]]; then
  echo "diff-fuzz: capnp is not on PATH" >&2
  exit 2
fi
prefix="$(CDPATH='' cd -- "$(dirname -- "${capnp}")/.." && pwd)"
out=${FUZZ_OUT:-"${root}/build-fuzz"}
mkdir -p -- "${out}"
out="$(CDPATH='' cd -- "${out}" && pwd)"

oracle="${out}/diff-fuzz-oracle"
"${CXX:-g++}" -std=c++20 -O1 -I"${prefix}/include" \
  "${root}/scripts/diff-fuzz/oracle.c++" -o "${oracle}" \
  -L"${prefix}/lib" -Wl,-rpath,"${prefix}/lib" -lcapnp -lkj

CAPNP="${capnp}" FUZZ_ORACLE="${oracle}" FUZZ_OUT="${out}" \
  node "${root}/scripts/diff-fuzz/run.mjs"
