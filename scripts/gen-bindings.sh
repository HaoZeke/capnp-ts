#!/usr/bin/env bash
# Regenerate the checked-in TypeScript modules with the capnpc-ts of this tree.
# Run with --check to assert that every file is what the plugin writes.
#
# Needs a capnp CLI on PATH and packages/codegen/dist (bun run build).
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
plugin=$here/packages/codegen/bin/capnpc-ts.mjs

command -v capnp >/dev/null || {
  echo "gen-bindings: no capnp CLI on PATH" >&2
  exit 1
}
# persistent.capnp comes with Cap'n Proto itself.
include=$(cd "$(dirname "$(readlink -f "$(command -v capnp)")")/../include" && pwd)

check=0
[[ "${1:-}" == "--check" ]] && check=1

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
rc=0

# bindings <source prefix> <schema, relative to the prefix> <checked-in module>
bindings() {
  local prefix=$1 schema=$2 module=$here/$3 out
  out=$(mktemp -d -p "$tmp")
  if ! (cd "$out" && capnp compile --src-prefix="$prefix" -o"$plugin" "$prefix/$schema") 2>"$out.log"; then
    cat "$out.log" >&2
    exit 1
  fi
  local made
  made=$out/$(basename "$schema" .capnp).ts
  if [[ $check -eq 0 ]]; then
    cp "$made" "$module"
    echo "wrote $3"
  elif diff -u "$module" "$made"; then
    echo "ok   $3 matches capnpc-ts"
  else
    echo "FAIL $3 differs from what capnpc-ts writes" >&2
    rc=1
  fi
}

bindings "$here/schema" rpc.capnp packages/rpc/src/rpc.capnp.ts
bindings "$here/schema" rpc-twoparty.capnp packages/rpc/src/rpc-twoparty.capnp.ts
bindings "$here" schema/rpc-threeparty.capnp packages/rpc/src/rpc-threeparty.capnp.ts
bindings "$here" schema/addressbook.capnp examples/pi-admit-harness/gen/addressbook.ts
bindings "$here/schema" adder.capnp interop/adder.capnp.ts
bindings "$here/schema" interop.capnp interop/interop.capnp.ts
bindings "$include" capnp/persistent.capnp interop/persistent.ts

exit $rc
