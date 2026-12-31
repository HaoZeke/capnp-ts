#!/usr/bin/env bash
# Install the Cap'n Proto 1.6.1 release the test suite targets.
# Usage: install-capnproto.sh [prefix]
# A prefix that already contains bin/capnp is left in place, so a
# version-keyed CI cache can skip the build.
set -euo pipefail

version=1.6.1
# SHA-256 of https://capnproto.org/capnproto-c++-1.6.1.tar.gz. Upstream
# publishes no checksum for this tarball, so the value is that of the file
# capnproto.org serves.
sha256=7df1c88ff3923b90355186751f6cbe0a4720965229c86602ab2dc24dd0e7ac50
prefix=${1:-"${HOME}/.local/capnproto-${version}"}
url="https://capnproto.org/capnproto-c++-${version}.tar.gz"

mkdir -p -- "${prefix}"
prefix="$(CDPATH='' cd -- "${prefix}" && pwd)"

if [[ -x "${prefix}/bin/capnp" ]]; then
  echo "Cap'n Proto ${version} already installed at ${prefix}"
  "${prefix}/bin/capnp" --version
  exit 0
fi

tmpdir=$(mktemp -d)
trap 'rm -rf "${tmpdir}"' EXIT
tarball="${tmpdir}/capnproto-c++-${version}.tar.gz"

curl -fsSL -o "${tarball}" "${url}"
echo "${sha256}  ${tarball}" | sha256sum -c -

tar -C "${tmpdir}" -xzf "${tarball}"
(
  cd "${tmpdir}/capnproto-c++-${version}"
  ./configure --prefix="${prefix}"
  make -j"$(nproc)"
  make install
)

"${prefix}/bin/capnp" --version
