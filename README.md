# github-workflows

Reusable GitHub Actions workflows and actions for the [privacybydesign](https://github.com/privacybydesign) (Yivi) repositories.

## Workflows

| Workflow | What it does |
|---|---|
| `go-checks.yml` | gofmt, `go fix`, `go mod tidy`, golangci-lint, govulncheck and tests |
| `docker-publish.yml` | Builds an image once, scans it, and pushes that same image with SBOM and provenance |
| `image-rescan.yml` | Rescans published image tags |
| `ghcr-cleanup.yml` | Deletes old untagged GHCR package versions |
| `go-release.yml` | Cross-compiled Go binaries with SBOM and checksums on a GitHub release |
| `node-checks.yml` | npm, Yarn or pnpm install, then lint, test and build |
| `npm-publish.yml` | Publishes to npm with Trusted Publishing |
| `terraform.yml` | fmt, validate, tflint, Checkov, plan and apply |
| `codeql.yml` | CodeQL for Go, JavaScript/TypeScript and workflow files, for repositories without CodeQL default setup |
| `dependency-review.yml` | Blocks pull requests that add vulnerable or disallowed-licence dependencies |
| `sonarqube.yml` | SonarQube Cloud analysis with the quality gate as a check, on public repositories |
| `workflow-lint.yml` | actionlint and zizmor |
| `pr-title.yml` | Checks that pull request titles follow Conventional Commits |
| `release-please.yml` | Release pull requests and GitHub releases |
| `changelog.yml` | Checks that a pull request updates `CHANGELOG.md` or carries the label `skip-changelog` |
| `irmamobile-status-checks.yml` | The Yivi app: lint, tests, Android and iOS builds, Go checks, CodeQL, dependency review and workflow lint |
| `irmamobile-delivery.yml` | The Yivi app: signed distribution builds with SBOM, and the upload of releases to TestFlight and Google Play (internal track) |
| `irmamobile-dry-run-distribution.yml` | The Yivi app: has both stores validate a production build without uploading it |
| `irmamobile-record-ios-tests.yml` | The Yivi app: videos of the integration tests a pull request changes |

## Actions

| Action | What it does |
|---|---|
| `actions/file-issues` | Files the findings of a CI check as issues, one per finding, and closes each when its finding is gone |
| `actions/irmamobile-setup` | The build environment of the Yivi app, with its caches |
| `actions/upload-dart-symbols` | Uploads the Dart symbols of an obfuscated Flutter build to Sentry |

## Usage

Call a workflow from a job in your repository:

```yaml
jobs:
  go:
    uses: privacybydesign/github-workflows/.github/workflows/go-checks.yml@v1
    permissions:
      contents: read
```

Copy [`templates/dependabot.yml`](templates/dependabot.yml) to your `.github/` directory: Dependabot keeps your third-party actions pinned and current. workflow-lint allows `@v1` for these workflows and requires a commit SHA for every other action; add [`templates/zizmor.yml`](templates/zizmor.yml) as `.github/zizmor.yml` only if you need to change that policy.

### Starting a new repository

In the privacybydesign organization, a pull request can only merge once a check named `Status checks passed` succeeds. The templates in [`templates/workflows/`](templates/workflows) give you that check:

1. Copy `status-checks-go.yml` or `status-checks-node.yml` to `.github/workflows/status-checks.yml` and adjust the inputs (working directory, Dockerfile, languages). It ends in the `Status checks passed` job.
2. Copy `templates/dependabot.yml` to `.github/dependabot.yml` and remove the ecosystems you don't use.
3. If the repository publishes a container image, also add `delivery.yml` and `image-rescan.yml`.

Open a pull request with these files. It runs the new status checks itself, so it can merge once they pass. Other templates: `release-please.yml`, `go-release.yml`, `npm-publish.yml`, `pr-title.yml`, `terraform.yml`, `ghcr-cleanup.yml` and `scorecard.yml`.

The inputs of each workflow are documented in its file, under `on.workflow_call.inputs`. A reusable workflow gets no more permissions than the calling job grants, so grant the ones its file lists.

On private repositories, artifact attestations are skipped, and `codeql.yml` and `dependency-review.yml` need GitHub Code Security.

The Status checks templates include a `sonarqube` job. On a public repository it needs the `SONAR_TOKEN` secret, the repository imported in the privacybydesign organization on [SonarQube Cloud](https://sonarcloud.io), and Automatic Analysis turned off there. Don't forget to add the repository to `Selected repositories` of the SonarQube Cloud GitHub App (organization Settings > GitHub Apps > SonarQube Cloud > Configure), or SonarQube Cloud can't import it. The job then fails when the quality gate fails. It only analyses the default branch and pull requests into the default branch; runs on other branches succeed without analysing. On a private repository it succeeds without analysing, so you can keep or remove it, unless you set the Actions variable `SONAR_SCAN_PRIVATE_REPO` to `true` in the repository: then it analyses the private repository too (this needs a paid SonarQube Cloud plan). Our subscription allows 50k lines of code for private repositories, so check the remaining allowance in SonarQube Cloud before you opt in. Pull requests without access to the secret (forks, Dependabot without a Dependabot secret) skip the analysis. To leave paths out of the analysis without editing the template, set the Actions variable `SONAR_EXCLUSIONS` in the repository to comma-separated globs (for example `**/testdata/**,docs/**`); it replaces the template default, which every run uses otherwise, scheduled runs included.

In the privacybydesign organization, public repositories get CodeQL through GitHub's default setup (security configuration "GitHub recommended"), so the templates leave out the `codeql` job: with default setup enabled, GitHub rejects results from a separate CodeQL workflow.

## Filing issues from CI

A check that can fail on `main` without anyone pushing (a dependency audit, a link check, a drift check) can file what it finds as issues. The checker writes every current finding to a JSON file, and `actions/file-issues` runs as the next step:

```yaml
jobs:
  links:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      issues: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      # Writes findings.json and records the exit code instead of failing:
      # 0 clean, 1 findings, 2 could not determine.
      - name: Check links
        id: check
        run: |
          code=0
          ./scripts/check-links.sh > findings.json || code=$?
          echo "exit=$code" >> "$GITHUB_OUTPUT"

      # Fails the job with the checker's exit code.
      - uses: privacybydesign/github-workflows/actions/file-issues@v1
        if: ${{ !cancelled() }}
        with:
          findings: findings.json
          label: broken-link
          checker-exit: ${{ steps.check.outputs.exit }}
```

`findings.json` lists every finding the checker knows about, `[]` when there are none:

```json
[
  {
    "key": "docs/setup.md:example.com/old",
    "title": "Broken link in docs/setup.md",
    "body": "`https://example.com/old` returns 404."
  }
]
```

Each finding gets one open issue under the label. When its `body` changes, the issue gets a comment with the new text, and when the finding is no longer in the file, the issue is closed with a link to the run. The `key` (letters, digits and `. _ : / -`) is what identifies a finding from one run to the next: the action keeps it in a hidden line at the end of the issue body and finds the issue by that line, so you can retitle an issue without getting a second one. Issues under the label without that line, filed by a person, are left alone. The action creates the label when it does not exist, and sets its colour and description on every run.

The action writes only on a `push`, `schedule` or `workflow_dispatch` run on `main`. On a pull request or another branch it prints what it would file and changes nothing, so the job can run on every event. A repository whose default branch has another name sets the `branch` input, for example `branch: master`; without it the action never files there. The runner needs `gh` and `jq`, which GitHub-hosted runners have.

The step exits with `checker-exit`, so findings fail the job. It exits 2 when `checker-exit` is 2 or when a call to GitHub failed, and closes nothing when `checker-exit` is 2. The checker step above records its exit code instead of failing, so the action always runs after it; `!cancelled()` runs it after a failed earlier step too, where it exits 2 without touching an issue.

Set `close-cleared: false` for a checker that sees only part of the findings on each run, such as one that checks only the tags of the latest release: its clean run says nothing about older findings. The inputs are documented in [`actions/file-issues/action.yml`](actions/file-issues/action.yml).

## The Yivi app

The pipelines of [irmamobile](https://github.com/privacybydesign/irmamobile) are in this repository too, so a change to a pipeline is made here, whichever repository it is for. irmamobile keeps the triggers, the `Status checks passed` gate, its secrets and environments, and what belongs to a commit of the app: the Fastlane lanes, the install scripts in `ci_scripts/`, the Go version in `yivi_core/go.mod`, and the runner image and Xcode version, which it passes as inputs.

Self CI lints these workflows but cannot build the app. Try a change from a branch of irmamobile first: let it call the workflow at the commit of your branch here (`irmamobile-status-checks.yml@<sha>`) and open a draft pull request. The workflow then also uses `actions/irmamobile-setup` of that commit. Delivery and the dry run of the store uploads only run on `master` of irmamobile, because its environments allow no other branch.

A workflow that uses an action of this repository checks it out at its own commit, with `job.workflow_repository` and `job.workflow_sha`, instead of referring to `@v1`.

## Runners

Except for the `irmamobile-*` workflows, which need GitHub-hosted runners, every job runs on `${{ vars.LINUX_RUNNER || 'ubuntu-latest' }}`. `LINUX_RUNNER` is an organization variable that holds a runner label (for example `self-hosted`) and is visible to private repositories only. Private repositories therefore use the organization's self-hosted runners, and public repositories stay on GitHub-hosted runners. To move everything back to GitHub-hosted runners, delete the variable; no repository needs to change. A `runs-on` input, where a workflow has one, overrides the variable for that caller.

## Versioning

Releases are semver tags (`v1.2.0`) with a moving major tag (`v1`), so a release reaches every caller without a change in each repository; breaking changes get a new major. Only maintainers can move `v1`, and changes are tried from a canary repository first. Third-party actions in these workflows are pinned to commit SHAs and kept up to date by Dependabot. See [CHANGELOG.md](CHANGELOG.md).

## License

[Apache License 2.0](LICENSE).
