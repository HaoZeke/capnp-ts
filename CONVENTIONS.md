# Conventions for capnp-ts

Towncrier keeps the changelog. Cocogitto bumps the version and makes the tag. A `v*` tag push runs `.github/workflows/release.yml`. That workflow checks that the commit is on `main` and that the version sites agree. The workflow builds and typechecks. It runs the suite against Cap'n Proto C++ 1.6.1. It packs the npm tarballs, publishes the GitHub release, and installs it with the commands of the README. The publish job uses npm trusted publishing. It requests an Actions OpenID Connect token, installs npm 12.2.3, and runs `npm publish --provenance` for each tarball. A missing token fails the job. A rejected publish fails the job. The publisher fields are in the Release section of `docs/orgmode/contributing.org`. The job leaves the GitHub environment unset, and the npm publisher environment name stays empty.

## Changelog

News fragments live in `docs/newsfragments/`. Name them `<issue>.<type>.md`, or `+slug.<type>.md` when there is no issue. The types are `breaking`, `security`, `removed`, `deprecated`, `added`, `dev`, `changed`, and `fixed`. `towncrier build` writes them into `CHANGELOG.md` under the `<!-- towncrier release notes start -->` marker and deletes the fragment files. Write one fragment per user-visible change, for users. The towncrier workflow runs that check on every pull request. A docs-only or CI-only change still carries a `dev` fragment.

A release heading is `## [<version>] - <date>`, the same shape as `## [0.1.0]`. `scripts/extract-changelog.sh` ends a section at a `[version]:` link line, so that link does not go between the heading and the notes. News fragments accumulate until the next bump. `towncrier build` moves them into the new changelog section.

## Release

Run `cog bump --auto` on `main`. The pre-bump hooks run `scripts/bump-version.sh`, set the version in `towncrier.toml`, run `towncrier build`, and check the new section with `scripts/release_notes.py` and `scripts/extract-changelog.sh`. Cocogitto commits and tags `v<version>`. A tag that contains a hyphen is a prerelease.

`scripts/bump-version.sh` writes the same version into every file `scripts/check-release-version.sh` reads. It does not call npm. `workspace:*` dependencies stay as they are. If a write does not match, the script puts the files back.

The release workflow can be started by hand (`gh workflow run release.yml`). It then builds, tests, packs and smokes the version in the tree and publishes nothing, so a fault shows before there is a tag. `scripts/try-install.ts` runs the install commands of the README in empty projects, there against the last release.

Versions are semver, with the pre-1.0 caveat in the changelog header. A new feature bumps the minor. A fix-only release bumps the patch. A wire or API break is a `breaking` fragment.

## Issues, PRs and labels

Open one issue per gap or bug class against Cap'n Proto C++ 1.6.1. Give each a reproducer or the C++ behaviour to match, and a plain statement of done. Open one PR per series, titled in the conventional-commit style of the repo log. Its body says `Closes #N` for each issue it fixes. The labels are the GitHub defaults plus `parity`, `wire`, `codegen`, `rpc`, `dynamic`, `interop`, `security`, `ci`, and `dependencies`. `.github/labels.yml` lists them, and `scripts/sync-labels.sh` applies them. A PR merges with green CI and a fragment.

## Files

`towncrier.toml`, `cog.toml`, `docs/newsfragments/`, `scripts/release_notes.py`, `scripts/bump-version.sh`, and `scripts/sync-labels.sh` live at the repo root. The workflows are `.github/workflows/towncrier.yml`, `.github/workflows/release-prepare.yml`, and `.github/workflows/release.yml`. Issue forms and the pull request template are under `.github/`. Actions are pinned to commit hashes.
