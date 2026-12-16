# Changelog

## v1.8.0

- `irmamobile-delivery.yml`:
  - Uploads the production builds of the Yivi app to TestFlight (internal testers) and to the internal track of Google Play. It needs new secrets: `APP_STORE_CONNECT_KEY`, `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID`, and `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`. They are optional: without them the upload is skipped with a warning.
  - The production builds only run when the build number in `yivi_app/pubspec.yaml` goes up, no longer on any change to the version line. The stores refuse a build number they have already seen.
- `irmamobile-dry-run-distribution.yml`: new reusable workflow. Has App Store Connect and Google Play validate a production build without uploading it.
- `irmamobile-status-checks.yml`: the APK with the prototypes is uploaded again as the artifact `prototypes-alpha-android`. The path was wrong, so nothing was uploaded.

## v1.7.1

- `actions/upload-dart-symbols`: a failed upload to Sentry is a warning instead of an error, so an expired token or an outage at Sentry no longer fails the delivery builds of the Yivi app. The symbols are still kept as a build artifact. A wrong checksum of `sentry-cli` still fails the job.

## v1.7.0

- The pipelines of the Yivi app ([irmamobile](https://github.com/privacybydesign/irmamobile)) move to this repository. The jobs are the ones irmamobile had, with the current major versions of the actions; the old ones still targeted Node.js 20.
  - `irmamobile-status-checks.yml`: lint, unit tests, the Android and iOS builds, the Go checks, CodeQL, dependency review and workflow lint.
  - `irmamobile-delivery.yml`: the signed distribution builds with SBOM. The caller passes the secrets of its environments by name.
  - `irmamobile-record-ios-tests.yml`: videos of the integration tests a pull request changes.
  - `actions/irmamobile-setup`: the build environment. Go comes from `yivi_core/go.mod` and the Xcode version is an input, so both change together with the app.
  - `actions/upload-dart-symbols`: uploads the Dart symbols of an obfuscated Flutter build to Sentry.
- `changelog.yml`: new reusable workflow. A pull request has to update the changelog or carry the label `skip-changelog`; pull requests of Dependabot are skipped.
- Dependabot also updates the actions that the composite actions in `actions/` use.

## v1.6.0

- `go-checks.yml`:
  - `govulncheck-only-fail-on-go-changes`: on pull requests and in the merge queue, vulnerabilities only fail the job when the change touches Go code (`*.go`, `go.mod`, `go.sum` or `go.work`). Otherwise they are a warning, so a newly published vulnerability does not hold up changes that have nothing to do with it. Other events always fail, so a caller that turns this on also needs to run on a schedule. Off by default.
  - Installing `apt-packages` is tried again, at most three times, when a mirror cannot be reached.

## v1.5.0

- `actions/file-issues`: new composite action, the first action in this repository. A CI job calls it as a step after its checker, with the checker's findings in a JSON file and the checker's exit code. It files one issue per finding in the calling repository, comments on the issue when the text of the finding changes, and closes the issue when the finding is gone. It finds its issues by a hidden line in the issue body, not by title, and leaves issues it did not file alone. It writes only on a push, schedule or manual run on `main`, or on the branch named by its `branch` input; on a pull request or another branch it prints what it would file. The step exits with the checker's exit code, or with 2 when a `gh` call failed. Callers reference it as `privacybydesign/github-workflows/actions/file-issues@v1` and grant `issues: write`. The README has a caller snippet under "Filing issues from CI".
- Self CI runs the tests of the action (`node --test`), and `Status checks passed` needs them.

## v1.4.0

- `sonarqube.yml`: new reusable workflow. SonarQube Cloud analysis that fails on a failed quality gate, for public repositories, on the default branch and pull requests into it. Private repositories opt in with the Actions variable `SONAR_SCAN_PRIVATE_REPO` set to `true`. Private repositories without it, other branches, merge-queue runs, and pull requests without the `SONAR_TOKEN` secret (forks, Dependabot) succeed without analysing. Paths to leave out go in the `exclusions` input (comma-separated globs).
- `go-checks.yml`: test results and coverage for `sonarqube.yml`.
  - The default `test-command` is now `go test -race -json -coverprofile=coverage.out ./... | tee report.json`. A caller that keeps the default sees its test output in the log as JSON events, one per line. A caller that sets its own `test-command` or uses `test-dockerfile` is unchanged.
  - `test-report-file`: the `go test -json` output to collect next to the coverage file, with the same path rules as `coverage-file`. Empty by default. With `upload-coverage`, it goes into the same artifact.
  - `coverage-artifact-name`: the name of the uploaded artifact, `coverage` by default.
- `node-checks.yml`: `coverage-file` and `upload-coverage` upload the coverage report the scripts write as an artifact named by `coverage-artifact-name` (`coverage` by default), keeping its path relative to `working-directory`. Both are off by default. With both set, the job fails when the scripts did not write the file.
- Status checks templates for Go and Node: a `sonarqube` job that `Status checks passed` needs, fed by the coverage and (for Go) the test results of the `go` or `node` job. Set a repository up in SonarQube Cloud as the README describes before it copies the new template, or the gate fails.

## v1.3.0

- `docker-publish.yml`: two inputs for repositories that release more than one thing. Both are empty by default, so existing callers are unchanged.
  - `tag-prefix`: only a tag or release that starts with the prefix publishes the image, and the version is the rest of the tag (`website-v1.2.0` with `tag-prefix: website-` gives `:1.2.0`). A tag without the prefix is built and scanned but not pushed. `:latest` goes to the highest stable version among the tags that carry the prefix.
  - `version`: a version the caller read from a manifest, published alongside `:edge` on a default-branch push. It is published once: an existing `:<version>` is left where it is.

## v1.2.0

- Runners: every job runs on the organization variable `LINUX_RUNNER` when the calling repository can see it, else on `ubuntu-latest`. The variable is visible to private repositories only, so they use the organization's self-hosted runners and public repositories stay on GitHub-hosted runners. Deleting the variable moves every job back. The `runs-on` input of `go-checks.yml`, `node-checks.yml`, `docker-publish.yml` and `terraform.yml` now defaults to empty; a value set by the caller still wins.
- `templates/dependabot.yml`: security updates come as one grouped PR per ecosystem (`applies-to: security-updates`) instead of one PR per package. The version-update groups never applied to them.
- Caller templates: a new push to a pull request cancels that pull request's previous Status checks run (workflow-level `concurrency`). Push, schedule and merge-queue runs are never cancelled.
- Templates: no `codeql` job. Public repositories in the organization get CodeQL through default setup, which rejects results from `codeql.yml`.

## v1.1.3

- `templates/workflows/`: caller templates for new repositories (Status checks for Go and Node, Delivery, Image rescan, Terraform, releases and more), linted by Self CI. They replace the workflow templates for the org `.github` repository, which public repositories could not use while that repository is private.
- `workflow-lint.yml`: a repository without its own `.github/zizmor.yml` now gets the shared policy (`privacybydesign/*` by tag, everything else by SHA) instead of zizmor's defaults, which reject `@v1`. Repositories set up from the workflow templates pass without copying `zizmor.yml`.

## v1.1.2

- `docker-publish.yml`: the provenance attestation no longer tries to create an artifact storage record. That needed `artifact-metadata: write` from every caller and only produced a warning; the attestation itself is unchanged.

## v1.1.1

- Callers use the moving `@v1` tag again, as in v1.0. v1.1.0 asked for a commit SHA per caller, which meant a pull request in every repository for each release. `templates/zizmor.yml` allows a tag for `privacybydesign/*` again and still requires a SHA for every other action.
- `codeql.yml` no longer runs `actions/unpinned-tag`, which would flag every `@v1` reference. zizmor covers third-party actions. A caller's `config-file` is merged with this filter.

## v1.1.0

All changes are backwards compatible for v1.0 callers: new inputs default
to the v1.0 behaviour unless noted. New checks that can fail a build are
marked ⚠.

### New reusable workflows
- `codeql.yml`: CodeQL (`security-extended`) for Go, JS/TS and GitHub Actions.
- `dependency-review.yml`: blocks PRs that add vulnerable (≥ high) or disallowed-licence dependencies.
- `workflow-lint.yml`: actionlint + zizmor for any repository.
- `image-rescan.yml`: weekly scan of the published image tags, every platform.
- `ghcr-cleanup.yml`: GHCR retention; never deletes manifests or referrers that a kept tag needs; dry run by default.

### docker-publish.yml
- `push-image: false` to build + scan only (PR checks in Status checks).
- Push of a `v*` tag is handled like a published release.
- ⚠ Releases whose commit is not on the default branch are refused (`require-release-on-default-branch`).
- `docker build --check` (`dockerfile-check: warn`) and base-image digest pinning check (`base-image-pinning: warn`).
- Reproducible images: `SOURCE_DATE_EPOCH` = commit time + `rewrite-timestamp` (same commit → same digest).
- Optional keyless cosign signing (`cosign: true`).
- Per-ref concurrency: a pending release run is never cancelled by a later push.
- `timeout-minutes` (60).

### go-checks.yml
- ⚠ `govulncheck` job (`govulncheck: true`).
- ⚠ `go mod tidy` drift check (`check-go-mod-tidy: true`).
- Timeouts and cancellation of superseded PR runs.

### go-release.yml
- Works with **immutable releases**: on a `v*` tag push it uploads to a draft (existing or new) and then publishes it, with the release App token when given so `release: published` workflows still run.
- `release: published` trigger still supported for repos without immutable releases.
- SPDX SBOM attached to the release + SBOM attestation (`sbom: true`).
- ⚠ Release commit must be on the default branch.
- `-trimpath -buildvcs=true` for reproducible binaries.

### node-checks.yml
- `ignore-scripts` + `allowed-scripts`: install without dependency lifecycle scripts (default off in v1.x, on in the templates).
- Timeouts and cancellation of superseded PR runs.

### npm-publish.yml
- ⚠ Release commit must be on the default branch (tag-driven mode).

### terraform.yml
- Checkov IaC scan (`checkov: warn`).
- ⚠ Drift detection on `schedule` runs (`fail-on-drift: true`).
- tflint version pinned (`tflint-version: v0.64.0`, was `latest`).

### Fixes
- docker-publish: `tags` output lists only tags that were actually pushed; GHA cache scope and SARIF category are unique per image/Dockerfile/context (matrix callers no longer overwrite each other).
- terraform: the saved plan is kept 7 days (approval window) together with `.terraform.lock.hcl`; concurrency is per event + ref, so drift or merge-queue runs never cancel a pending push plan.
- workflow-lint: `actionlint-paths` to lint workflow files outside `.github/workflows` (used by this repo for templates and examples).

### Templates and org settings
- Status checks templates for Go and Node with one required gate job, **`Status checks passed`**, and `merge_group` triggers.
- Delivery template: PR scanning moved to Status checks, the weekly schedule moved to Image rescan.
- New templates: image rescan, GHCR clean-up, OpenSSF Scorecard; Go release template uses tag push.
- `templates/dependabot.yml` (actions, Docker digests, Go, npm, Terraform; grouped; 7-day cooldown).- `org-settings/`: allowed actions, rulesets, security configuration, apply script with `baseline`, `opt-in` and `strict` phases.

## v1.0.0
- Initial release: docker-publish, go-checks, go-release, node-checks, npm-publish, terraform, pr-title, release-please.
