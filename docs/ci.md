# Forge CI

`git.openvibe.codes` runs the tests for a push to an OpenVibers repository on the shared node (since 2026-11-19;
it was the workstation), in a sandbox, and reports the verdict on the commit. GitHub Actions stays exactly as it is: this is the first-party path that runs
beside it, not a replacement yet. Nothing in this document turns a GitHub workflow off.

## What runs, and when

A run is made only when all of these are true:

- the push is to a **branch** (`refs/heads/…`, never a tag or a deletion);
- the repository is an **official** OpenVibers mirror on the forge (its owner is in `GIT_OFFICIAL_OWNERS`, by
  default `openvibers`, and it mirrors `OpenVibers/<name>` on GitHub);
- the **push event's pusher** is the owning GitHub account, a login in `GIT_CI_MEMBERS`, or a collaborator GitHub
  says has `admin`, `maintain` or `write` on that repository. GitHub's answer is cached for 10 minutes;
- the repository has a CI entry (the runner registers the repositories it is configured for, see below).

It never runs for a pull request, a pull request from a fork, a push to a fork, a tag, a bot, or a non-member.
A repository with no CI entry is not tested here. The checks intake from GitHub (`server/checks-intake.js`) keeps
copying GitHub's check-runs, so a change can show both `test` (GitHub) and `forge/test` (here). When a run ends, the
runner also posts the same `forge/test` status to GitHub through the workstation's `gh` login (the forge host has no
GitHub token and is not given one), so the **pull request** on GitHub shows the forge's result too, with the run on
the forge as its target. The GitHub post is best effort: a missing `gh` login, a commit GitHub does not know (a
forge-only push) or a GitHub outage is logged, and the forge status stays final either way. `"githubStatus": false`
in `git-ci.json` turns the GitHub copy off.

**One run per branch is live** (per repository until 2026-11-19, when two open pull requests in one repository kept
superseding each other). A newer push to a branch supersedes that branch's queued or running run: the older run becomes
`superseded`, its runner sees that on the next heartbeat (every 15 s), kills its sandbox and reports no verdict.
The newer run then starts. The repository's `forge/test` status is pending from enqueue, and success, failure or
error when the runner reports; a timed-out run is a failure.

## Skip a queued run

`POST /api/v1/ci/runs/<id>/skip` accepts the repository's owner or the forge service token. Send
`{"repo":"openvibers/example","branch":"cx-example","sha":"<full commit SHA>","reason":"Review requested changes"}`.
The run ID, repository, branch and commit must all match. The reason is visible on the run page.
The forge records the run as `superseded` and removes it from the queue. A run claimed by a runner or
already finished returns `409`. The request leaves the commit's checks as they were, and a new push has its own checks.

## Take a queued run next

`POST /api/v1/ci/runs/<id>/first` accepts the same callers and the same body without a reason. The run is claimed before
every other queued run, behind those moved to the front before it (`first_seq`, a sequence number, not the clock);
asking again keeps its place. `first_at` says when.
Approved pull requests use it: their verdict is what a merge waits for.

## What a run does

1. The runner claims one queued run from `POST /api/v1/ci/runs/claim` (its own token).
2. It clones **the pushed commit** from the forge (`https://git.openvibe.codes/<owner>/<name>.git`), retrying
   while the mirror catches up with the webhook.
3. **Install phase** — inside the sandbox, with one writable path (`/workspace`, the per-run directory) and the
   network only through the runner's proxy, which allows exactly `registry.npmjs.org` and `codeload.github.com`
   (the pinned OpenVibe tarballs). Everything else is refused, including private and link-local addresses. A
   dependency whose postinstall downloads with Node's own `fetch` (mediasoup's worker, onnxruntime's CUDA package)
   does not see that proxy, so those binaries are baked into a local image instead of fetched during the run.
4. **Test phase** — a fresh sandbox with **no network at all** (`--network=none` / an empty network namespace),
   the same workspace, no proxy socket mounted.
5. The log streams to the forge while it runs; the verdict goes back with the duration and is written as the
   `forge/test` commit status. The runner then posts the same status to GitHub with `gh` (outside the sandbox),
   so the pull request shows it. The log is on `/<owner>/<name>/ci/<run>` and its JSON is
   `GET /api/v1/repos/<owner>/<name>/ci/runs/<id>`.

The commands, image and limit are per repository, registered by the runner from `~/.config/openvibe/git-ci.json`.
The defaults are `npm ci --no-audit --no-fund` then `npm test`, the image `docker.io/library/node:22-bookworm`, and
30 minutes. The first five repositories use three local images on top of the node image:

- `localhost/openvibe-ci-node22:1` — node 22 + pnpm 10.6.5 (`OpenVibe.Games`), because Corepack downloads pnpm with
  Node's `fetch`, which has no proxy.
- `localhost/openvibe-ci-node22-ffmpeg:1` — the pnpm image + ffmpeg (`OpenVibe.Chat`), matching GitHub's
  `apt-packages: ffmpeg`.
- `localhost/openvibe-ci-node22-mediasoup:1` — node 22 + the mediasoup 3.25.0 prebuilt worker, kernel6 asset
  (`OpenVibe.Live`); `MEDIASOUP_WORKER_BIN` points at it, so the postinstall does not fetch from GitHub. Live's
  install also sets `ONNXRUNTIME_NODE_INSTALL=skip`: the CUDA package is not needed on this CPU-only host and
  would fetch from NuGet.

The runner's own relay and proxy socket live in the container's `/run` tmpfs, never in the checkout: a
repository's linter must not see them. `OpenVibe.Games`' pnpm store is `node_modules/.pnpm-store` for the same
reason.

## How it is contained

| | |
|---|---|
| engine | rootless **podman** if `podman info` says rootless, else **bubblewrap** (the workstation has both; podman is used) |
| identity | a new user namespace; container root is not host root. The podman user namespace keeps the host uid (`--userns=keep-id`); bubblewrap uses uid/gid 1000 inside its own namespace |
| filesystem | read-only root (`--read-only`), a tmpfs `/tmp`, and **one** host path: the per-run work directory bind-mounted at `/workspace`. No home, no `/etc/openvibe`, no git checkout of the runner, no Docker socket, no SSH agent |
| secrets | none. The runner's own token is not mounted; no repository secret is passed; the container environment is an allowlist (HOME, PATH, locale, npm cache inside the workspace). The GitHub status is posted by the runner process after the sandbox exits, using the workstation's own `gh` login; no GitHub token is in the runner's config or in a container. |
| network | install: loopback only, with the proxy on a Unix socket (the sandbox has no route anywhere else). test: no network namespace route at all |
| limits | `--cpus 4`, `--memory 6144m` (swap the same), `--pids-limit 2048`, 30 minutes wall clock (configurable 30 s–1 h). A run past it is killed and reported `timed_out` ("stopped: time limit"); a runner that disappears is reaped by the service a minute after its limit. Under bubblewrap the scope has `OOMPolicy=continue`: a process over the memory limit (one Chrome) is killed alone and its test fails, the run goes on; the description and the end of the log give the peak, the limit and how many processes the limit ended |
| capabilities | all dropped, `no-new-privileges`, a new session; bubblewrap also disables nested user namespaces |
| concurrency | one live run per branch (the forge's rule); `concurrency` is the most runs at once per runner (1 by default, at most 32); before each claim the runner checks the machine has room (`maxLoad`, `minFreeMb`: runner/admit.js), counting the runs it has at their memory limits. A repository's `serial_parallel` / `test_parallel` in git-ci.json win over the runner's `testSerialParallel` / `testParallel`. Runs moved to the front come first, then pull request branches before default-branch checks, oldest first within each |

**What is not contained, and why.** A container is not a virtual machine: a kernel or runtime escape is still a
host compromise, and the workstation is the busiest machine in the estate (it also runs the portal and agent jobs).
The design reduces what an escape reaches (no secrets, no home, no socket, no host network in the test phase), but
it does not make the host disposable. The repositories are public and accept forks, which is why forks and pull
requests never reach this runner; the trigger is a same-repository branch push by a person GitHub says may push.
The full `test:pg` path (PostgreSQL + PgBouncer + Valkey containers) is not run here — there is no Docker socket
inside the sandbox, so the runner runs the repository's `npm test` (PGlite). For those suites GitHub Actions remains
the gate. If the machine is ever dedicated to CI, a disposable VM per run is the next step (see
`research-2026-11-10/forge-first.md` §4).

## Adding a repository

1. It must already be an official mirror on the forge (the official mirrors seed creates one for every public
   `OpenVibers` repository). Check: `GET https://git.openvibe.codes/api/v1/repos/openvibers/<name>`.
2. Add an entry to the runner's `repos` in `~/.config/openvibe/git-ci.json`:

   ```json
   "openvibers/openvibe.example": {
     "install_command": "npm ci --no-audit --no-fund",
     "test_command": "npm test",
     "timeout_seconds": 1800
   }
   ```

   Optional: `image`, `cpus` (1–8), `memory_mb` (512–12288). Only official repositories are accepted.
3. Restart the runner: `systemctl --user restart openvibe-git-ci`. On start it registers the entry through
   `POST /api/v1/ci/repos`; the forge now queues its member pushes.
4. Push to a branch, or start one by hand as the owner:
   `POST /api/v1/repos/openvibers/<name>/ci/runs` with `{"branch":"main"}` (a signed-in owner, or the runner token).
   The run appears at `https://git.openvibe.codes/openvibers/<name>/ci`.

Removing an entry stops new runs; it does not delete past runs or their statuses.

## Running it on the shared node (2026-11-19)

The owner: "handle CI with our own system interconnected with git.openvibe.codes … modular, optimized, efficient …
using the shared node and making use of the RAM". The runner moved from the workstation (one run at a time, four
repositories) to `ov-node-01` (8 cores, 15 GB):

- **Every repository with tests.** All 68 official repositories with a `package.json` and a test script are
  registered with `auto` commands: the checkout decides (`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, an npm
  lockfile → `npm ci`, a `package.json` alone → `npm install`; then `npm test`). A repository with no test script
  reports "Nothing to test here" instead of failing. A repository that needs more names its commands (Live skips
  onnxruntime's CUDA download; Games runs typecheck and lint like its workflow).
- **Several runs at once** (`concurrency`, up to 32, admitted by load and free memory). The forge keeps one live run per repository, so they are always
  different repositories. Each worker claims as `<host>/<n>`. Three was tried first: three full suites on the node's
  four cores took Live 14 minutes and Network 18 (GitHub: 8 and 12), so it runs two. The test phase sets
  `OV_TEST_TIMEOUT_SCALE=2` (`testTimeoutScale`; openvibe-shared's test runner 4.323.0 and later stretch each file's
  limit by it), since a file's limit was set on GitHub's machines.
- **Same files, same verdict.** A push whose tree is exactly that of a run that already passed (a pull request merged
  onto an unmoved main) is recorded as passed at once, pointing at that run; nothing is tested twice. A run started by
  hand always runs.
- **Merging on it.** The ship script (`merge-after-ci.sh`) merges on a green `forge/test` without waiting for GitHub
  Actions, and refuses on a red one once the repository's main has passed on the forge (before that, a suite that
  cannot pass without the network does not block a merge GitHub would allow). The board is `/ci`.
- **Work in memory.** The work directories are a tmpfs (`/var/lib/ovci/work`, 8 GB at most): an install's tens of
  thousands of files never touch the disk, and a run's directory is gone when it ends.
- **Installs kept per lockfile** (`runner/deps-cache.js`). After an install phase succeeds, what it made (every
  `node_modules` outside another one, and any file it wrote outside them) is kept, keyed by the repository, its
  lockfile(s), the root `package.json`'s install scripts and package manager, the install command, the image, the
  engine and the runner's Node. A later run with the same key copies it back and has **no install phase**; most
  pushes change code, not the lockfile. The copy is taken before any test runs, so no test can change what a later
  run gets. The store is on disk (`depsCache`, 40 GB at most, least recently used first): the page cache keeps the
  busy entries in memory and gives it back when the node needs it.
- **Download caches shared.** npm's and pnpm's caches (`sharedCache`) are mounted at `/cache` in the install phase
  only, so a pin bump (every lockfile changes) still downloads only what changed. npm and pnpm check each tarball
  against the lockfile's integrity, so one run cannot hand another a different package. The test phase never sees it.
- **Node's own fetch uses the proxy** (`NODE_USE_ENV_PROXY=1`, Node 22.21 and later): a postinstall that downloads a
  prebuilt binary (mediasoup's worker) works through the same allowlist, which on the node also has `github.com`,
  `objects.githubusercontent.com` and `release-assets.githubusercontent.com`.
- **The verdict** is the forge's `forge/test` status; the node has no GitHub login, so it does not post to GitHub
  (`"githubStatus": false`). The ship scripts read the forge's verdict directly.

- **GitHub's security checks, in the run** (`runner/security.js`, 2026-11-19): a gitleaks scan of the pushed commit's
  files (the repository's own `.gitleaks.toml` or `.github/gitleaks.toml`; no network) before the install, and
  `npm audit` / `pnpm audit` for every lockfile through the install proxy after it, failing at the repository's
  `audit_fail_level` (critical by default, as openvibe-shared's security.yml: high is reported, not enforced; or
  `high`, or `none`). Findings fail the run after the tests have run, and the description names them. gitleaks is
  the version and checksum security.yml pins, installed at /usr/local/bin by `node-setup.sh`.

- **The last look** (`lastLook`, on unless `false`; 2026-12-28): when a suite is red, the files that failed run once more,
  one at a time and with twice the time (`runner/last-look.js`; `npm test` must be `node test/run.js`, at most 40 files,
  at most 25 minutes of the run's own limit). All pass: the run is green and its description says `passed only on their
  own: …`. One fails again: red, and the description names it. Machines that share their cores among runs were red five
  times out of six before, for waits that ran out.
- **The suite on PostgreSQL too** (`testPg`, 2026-11-19): a repository's `test:pg` runs after its tests pass, with
  PostgreSQL 18, PgBouncer and Valkey started inside the sandbox by its own `openvibe-sdk/scripts/test-services.sh`
  from the host's packages (no Docker; each sandbox has its own loopback, so runs side by side do not share ports).
  It catches what PGlite cannot (a pooled connection runs un-awaited work out of order). The shared node runs it on
  the default branch, after a merge (`testPg: "main"`), so a pull request's verdict is not twice as slow; `all` runs it
  everywhere once there are more machines. Services that do not start are reported, not counted.

- **Where it ran** (`runner/environment.js`, 2026-12-23): every verdict carries the sandbox engine, the image and the
  sha256 of each lockfile as cloned (before the install can rewrite one). With `"probeEnvironment": true` (off by
  default; one short extra sandbox per run, no network, before the install) the sandbox also says its OS, kernel, CPU,
  Node, npm, pnpm, ffmpeg and Chrome. The run's page shows it under "Where it ran" and its JSON as `environment`. The
  node is production's twin (Ubuntu 26.04, ffmpeg 8) and GitHub's runner is not (24.04, ffmpeg 6): compare a forge red
  with GitHub's green only after reading this. A tool that is missing says "Not installed"; a probe that failed says
  "Could not be read"; a run from before this, or from an older runner, says "Not recorded". A run answered from the
  same files shows the evidence of the run that tested them.

Each run's description says where the time went: `Forge runner passed in 2m 10s (install 3s from the cache, tests
2m 4s)`.

```sh
# on the node, from a checkout of OpenVibe.Git (or scp the script): root, idempotent
sudo deploy/ci/node-setup.sh <git ref>
# then, once: the runner token (0600) and git-ci.json into /var/lib/ovci/.config/openvibe, and run it again
sudo -u ovci XDG_RUNTIME_DIR=/run/user/$(id -u ovci) journalctl --user -u openvibe-git-ci -f
```

`node-setup.sh` makes the `ovci` system user (its own systemd user manager, so the runs' cgroup scopes have their
memory and CPU caps), the tmpfs mount unit, the cache folders, pnpm in `/usr`, and a root-owned checkout of this
repository at `/var/lib/ovci/runner` (the runner reads it and cannot change it), then installs
`deploy/systemd-user/openvibe-git-ci-node.service` and restarts it. Updating the runner is the same command with the
new ref.

## Running it on the workstation

```sh
# from a checkout of OpenVibe.Git, as the workstation user (no sudo)
deploy/ci/install.sh --start
systemctl --user status openvibe-git-ci
journalctl --user -u openvibe-git-ci -f
```

`install.sh` checks the sandbox engine, pulls `node:22-bookworm`, keeps a checkout at `~/openvibe/git-ci`,
copies `deploy/ci/git-ci.example.json` to `~/.config/openvibe/git-ci.json` if there is none, installs
`deploy/systemd-user/openvibe-git-ci.service` into the user manager and (with `--start`) enables it.

The workstation's shared podman store is on the offload disk (`/mnt/120gb`), which ran out of **inodes**, not bytes.
The runner therefore gets its own store under `~/.local/share/openvibe-git-ci/containers/storage` on the home
filesystem, passed to every podman call with `--root`/`--runroot` and with its own `containers.conf` and
`containers-storage.conf` in `~/.config/openvibe` (libpod's database names the same graph root). `install.sh` writes
both files when they are absent and pulls the image into that store. Nothing global is changed.

The token is made once, on the workstation:

```sh
node runner/token.js --out ~/.config/openvibe/git-ci.token   # prints the scrypt line, not the token
# put that line in deploy/ci/runner-token, commit, deploy, restart the runner
```

The service holds only the scrypt hash of the token (`deploy/ci/runner-token`, or `GIT_CI_RUNNER_TOKEN` in
`/etc/openvibe/git.env`). To rotate: make a new token, put the new line in the repository, deploy, restart the
runner. The old token stops working when the new line is live.

## Measured (2026-11-11 UTC)

Same commit per row; forge time is claim → verdict, GitHub time is `run_started_at` → `updated_at`. Both include
install and tests; GitHub's queue is not included.

| repository | head | forge | GitHub |
|---|---|---|---|
| OpenVibe.Shared | `58934cc` | **1m 35s** success | 10m 53s success (the same head also had a 12m 59s failure) |
| OpenVibe.Games | `4070e5f` | **3m 46s** success | 13m 56s success |
| OpenVibe.Network | `ea86dc2` | **11m 29s** success | 22m 52s success |
| OpenVibe.Chat | `85d60a8` | **20m 13s** success | 18m 30s success |
| OpenVibe.Live | `9e4c000` | **7m 56s** success | 10m 59s success |

Chat is the one slower forge run (20m 13s against 18m 30s): the old i7-4770K runs the 134-file suite serially, while
GitHub's runner is a newer 4-vCPU machine, and the forge run has no warm cache. The other four are faster, mostly
because there is no install cache on GitHub and no queue here.

## The service side

- `migrations/0008_ci_runs.sql` — `git_ci_repos` (enabled, commands, image, limits) and `git_ci_runs` (state, log,
  timings), with a partial unique index that keeps one live run per branch (`0013_ci_live_per_branch`). `first_seq` is the place of a run moved to the front (`0015_ci_run_first`).
- `server/ci.js` — the member rule, enqueue and supersede, claim/heartbeat/log/finish, the reaper and the
  `forge/test` status on the forge.
- `server/ci-auth.js` — the runner token's scrypt hash and the constant-time check.
- `server/http/api.js` — `/api/v1/ci/*` (runner token) and `/api/v1/repos/:owner/:name/ci*` (public reads, owner
  manual runs).
- `server/views/ci.js`, `server/http/pages.js` — the CI tab, the run list and the log page.
- `runner/` — `index.js` (poll), `run.js` (clone, phases, verdict), `sandbox.js` (podman/bubblewrap),
  `proxy.js` (the install allowlist), `process.js` (the wall clock), `config.js`, `api.js`, `token.js`, and
  `github-status.js` (the verdict on the GitHub pull request, through `gh`, outside the sandbox).
