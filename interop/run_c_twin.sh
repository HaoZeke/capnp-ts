#!/usr/bin/env bash
# Builds interop/c_twin.c with a checkout of c-capnproto and compares
# MessageBuilder with it.
#
#   run_c_twin.sh <c-capnproto> [--random N] [--seed S] [--write]
#
# The options are those of interop/c_twin.ts. CC and CFLAGS have their usual
# meaning, so the sanitizers can be switched on with CFLAGS.
set -euo pipefail
ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
LIB="$(CDPATH='' cd -- "${1:?a checkout of c-capnproto is needed}/lib" && pwd)"
shift
OUT="$ROOT/build-interop"
read -r -a flags <<<"-std=gnu11 -O1 -g ${CFLAGS:-}"
mkdir -p -- "$OUT"
objects=()
for name in capn capn-malloc capn-stream; do
  ${CC:-cc} "${flags[@]}" -c -o "$OUT/$name.o" "$LIB/$name.c"
  objects+=("$OUT/$name.o")
done
${CC:-cc} "${flags[@]}" -Wall -Wextra -Werror -isystem "$LIB" -o "$OUT/c_twin" \
  "$ROOT/interop/c_twin.c" "${objects[@]}"
bun "$ROOT/interop/c_twin.ts" "$OUT/c_twin" "$@"
