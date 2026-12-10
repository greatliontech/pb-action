# pb-action

GitHub Action to install [`pb`](https://github.com/greatliontech/pb) across `{linux, darwin, windows} × {amd64, arm64}` with SHA-256 checksum verification, persist `PBCACHE` across runs, and execute `pb`'s continuous-integration gate (`fmt`, `dep tidy/download/verify`, `test`, `check` with shallow-clone-safe PR breaking detection, and optional `generate`) with inline GitHub PR annotations and job summaries.

No Go toolchain, `protoc`, container daemon, or `fetch-depth: 0` full Git history is required.

---

## Quick Start

### 1. Zero-Configuration PR & `main` Gate

```yaml
name: Protobuf
on:
  push:
    branches: [main]
  pull_request:

jobs:
  proto:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: greatliontech/pb-action@v0
```

By default, `pb-action`:
1. Downloads `pb` for the runner OS/architecture, verifies its SHA-256 against `checksums.txt`, and caches the binary in `RUNNER_TOOL_CACHE`.
2. Configures `PBCACHE` and restores/saves module archives, Well-Known Types, external CEL rulesets, OCI plugin layers, and provenance carriers via GitHub Actions Cache.
3. Runs `pb fmt --check -d`, `pb dep tidy --locked` + `pb dep download --locked` + `pb dep verify` (when `pb.yaml` or `pb.work` is present), `pb test --locked` (automatically skipped when no `*_test.proto` or `*.test.yaml` rule suites exist), and `pb check --locked --format json`. On pull requests, it automatically compares against the target branch (`<server>/<repo>.git#refs/heads/<base_ref>`) in-process via `git-go` even on `fetch-depth: 1` shallow clones whenever `breaking:` is configured in `pb.yaml` without an explicit `breaking.against`.

### 2. Verify Committed Generated Code (`generate: check`)

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: greatliontech/pb-action@v0
    with:
      generate: check
```

### 3. Setup-Only Mode (`setup-only: true`)

Install `pb` onto `PATH` and wire `PBCACHE` so subsequent steps can run custom `pb build`, `pb generate`, `pb convert`, `pb export`, or `pb plugin push` commands:

```yaml
steps:
  - uses: actions/checkout@v7
  - uses: greatliontech/pb-action@v0
    with:
      version: v0.3.0
      setup-only: true
  - run: pb build --locked -o api.binpb
```

### 4. Private GitHub Modules or Private `pb` Releases

Pass a GitHub App installation token (or fine-grained PAT) via `token`. `pb-action` uses it for GitHub Releases API asset downloads and automatically scopes an ephemeral `0600` `PBNETRC` to child `pb` invocations without modifying `.git/config` or `~/.netrc`:

```yaml
steps:
  - uses: actions/checkout@v7
    with:
      persist-credentials: false
  - uses: actions/create-github-app-token@v3
    id: app-token
    with:
      app-id: ${{ vars.APP_ID }}
      private-key: ${{ secrets.APP_PRIVATE_KEY }}
      owner: ${{ github.repository_owner }}
  - uses: greatliontech/pb-action@v0
    with:
      token: ${{ steps.app-token.outputs.token }}
```

---

## Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `version` | `latest` | `pb` release tag (`v0.3.0` or `latest`). Ignored when `pb-path` is set. |
| `pb-path` | `""` | Explicit path (absolute or workspace-relative) to a pre-installed `pb` binary for air-gapped runners. |
| `setup-only` | `false` | Install `pb` and configure `PBCACHE` without running gate checks. |
| `working-directory` | `.` | Directory relative to `$GITHUB_WORKSPACE` where `pb` commands run. |
| `config` | `""` | Explicit `pb.yaml` path passed via `--config`. |
| `include` | `""` | Newline-separated `-I` / `--include` directories for manifest-free mode. |
| `targets` | `""` | Newline-separated positional target files, directories, or `.proto` import paths passed to `pb fmt`, `pb test`, `pb check`/`lint`, and `pb generate`. |
| `locked` | `true` | Pass `--locked` to `pb dep`, `pb test`, `pb check`/`lint`, and `pb generate`. |
| `cache` | `true` | Configure cross-OS `PBCACHE` and restore/save via GitHub Actions Cache. |
| `fmt` | `true` | Run `pb fmt --check -d` and emit file annotations for unformatted files. |
| `verify-deps` | `true` | Run `pb dep tidy --locked` (when `locked: true`), `pb dep download`, and `pb dep verify` when a directory-discovered `pb.yaml` or `pb.work` exists. |
| `test` | `true` | Run `pb test` when `*_test.proto` or `*.test.yaml` rule suites exist (skipped automatically otherwise). |
| `check` | `true` | Run `pb check --format json` (or `pb lint --format json` when `against: none`) and emit PR annotations. |
| `against` | `auto` | Breaking baseline: `auto` (PR target branch over HTTPS when `breaking:` is configured in `pb.yaml` without `breaking.against`), `config` (`pb.yaml` only), `none` (`lint` only), or an explicit `<ref>` (`pinned`, `origin/main`, `<repo>.git#<ref>`, `.binpb`). |
| `generate` | `none` | `none` (skip), `run` (execute `pb generate`), or `check` (read-only `pb generate --check -d --format json`, annotating drift without modifying files on disk or requiring Git). |
| `job` | `""` | Optional newline-separated `--job <name>` value(s) for `pb generate`. |
| `runner` | `""` | Optional `--runner` override (`auto`, `native`, `docker`, `podman`) for `pb generate`. |
| `token` | `${{ github.token }}` | GitHub token for release downloads and ephemeral HTTPS Git authentication. |

## Outputs

| Output | Description |
| :--- | :--- |
| `version` | Resolved `pb` version (`v0.3.0`). |
| `pb-path` | Absolute path to the `pb` executable. |
| `cache-hit` | `'true'` on exact primary `PBCACHE` cache hit, else `'false'`. |
| `errors-count` | Number of `error`-severity findings reported by `pb check` / `pb lint`. |
| `warnings-count` | Number of `warning`-severity findings reported by `pb check` / `pb lint`. |

---

## Development

```sh
task install
task check
```
