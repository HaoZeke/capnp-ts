# Conventions for capnp-ts

## Changelog

`docs/newsfragments/README.md` says how to name a changelog entry.
Write one entry for each change that a user notices.

## Release

[RELEASING.md](https://github.com/stackhands/.github/blob/main/RELEASING.md) describes a release.
The workflow `release.yml` packs the npm tarballs and installs them with the commands of the README.
Then it publishes the GitHub release, and runs the commands once more on its files.
It uploads the packages to npm if the repository has the secret `NPM_TOKEN`.
Without it they are not on the npm registry, so the README names the tarballs of the release.

A run started by hand packs and tries the version in the tree and publishes nothing.
A fault shows there before the version has a tag.

Versions are semver, with the pre-1.0 caveat in the changelog header. A new feature bumps the minor. A fix-only release bumps the patch. A wire or API break is a `breaking` fragment.

## Issues, PRs and labels

Open one issue per gap or bug class against Cap'n Proto C++ 1.4.0. Give each a reproducer or the C++ behaviour to match, and a plain statement of done. Open one PR per series, titled in the conventional-commit style of the repo log. Its body says `Closes #N` for each issue it fixes. The labels are the GitHub defaults plus `parity`, `wire`, `codegen`, `rpc`, `dynamic`, `interop`, `security`, `ci`, and `dependencies`. `.github/labels.yml` lists them, and `scripts/sync-labels.sh` applies them. A PR merges with green CI and a fragment.
