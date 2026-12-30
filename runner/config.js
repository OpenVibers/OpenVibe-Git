'use strict';

/**
 * The forge CI runner's configuration. It lives on the workstation (default ~/.config/openvibe/git-ci.json),
 * never in the repository: it names the API, the token file, the engine, and one entry per repository.
 *
 *   {
 *     "api": "https://git.openvibe.codes",
 *     "tokenFile": "~/.config/openvibe/git-ci.token",
 *     "workRoot": "~/.cache/openvibe-git-ci",
 *     "engine": "auto",                         // auto | podman | bwrap
 *     "concurrency": 1,                         // the most runs at once (1-32); see maxLoad and minFreeMb
 *     "maxLoad": 16,                            // claim no more while the 1-minute load is this high (default 2 per CPU)
 *     "minFreeMb": 4096,                        // ...or while less memory than this would be left after one more run,
 *                                               //    counting the memory available now and our runs at their limits
 *     "reserveMb": 6144,                        // what one more run is counted at until its own limit is known
 *     "lastLook": true,                       // a red suite's failed files once more, alone (runner/last-look.js)
 *     "testTimeoutScale": 1,                    // OV_TEST_TIMEOUT_SCALE in the test phase (1-10; the node: 2)
 *     "testSerialParallel": 0,                  // OV_SERIAL_PARALLEL: Chrome test files at once (0 = unset, 1-8; 12-18)
 *     "testParallel": 0,                        // OV_TEST_PARALLEL: test files at once per run (0 = the repo decides, 1-32)
 *     "guardCgroup": "system.slice",            // claim nothing while this cgroup's CPU pressure is high (12-18)
 *     "maxGuardPressure": 15,                   // ...at or above this percent (some avg10); 0 = no guard
 *     "roBinds": ["/opt/google"],               // host folders shown read-only (Chrome lives under /opt/google)
 *     "depsCache": "~/.cache/openvibe-git-ci/deps",   // installs kept between runs ("" turns it off)
 *     "depsCacheMb": 20480,
 *     "sharedCache": "~/.cache/openvibe-git-ci/shared", // npm and pnpm download caches, install phase only ("" off)
 *     "githubStatus": true,                     // also post the verdict to the GitHub pull request (via gh)
 *     "githubContext": "forge/test",
 *     "pollMs": 5000,
 *     "claimOnly": false,                       // true: take only the repositories listed below (a small node)
 *     "testCache": "~/.cache/openvibe-git-ci/tests", // test results kept per branch ("" off; main records, branches read)
 *     "proxyAllow": ["registry.npmjs.org", "codeload.github.com", "git.openvibe.codes"],
 *     "repos": {
 *       "openvibers/openvibe.shared": {
 *         "install_command": "auto",             // auto (the default): pnpm, npm ci or npm install by lockfile
 *         "test_command": "auto",                // auto: npm test, or nothing when there is no test script
 *         "timeout_seconds": 1800,
 *         "serial_parallel": 2,                  // optional: this repository's OV_SERIAL_PARALLEL (1-8), wins over
 *         "test_parallel": 4                     //   testSerialParallel; test_parallel (1-32) over testParallel
 *       }
 *     }
 *   }
 *
 * The token file holds the raw runner token (0600); the service holds only its scrypt hash in
 * deploy/ci/runner-token. The config holds no secret.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = os.homedir();
const expand = (value) => String(value || '').replace(/^~(?=$|\/)/, HOME);
const int = (value, fallback, min, max) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};

/** Where the runner's configuration lives (the runner reloads it when it changes). */
function configFile(env = process.env) {
    return expand(env.GIT_CI_CONFIG || path.join(HOME, '.config', 'openvibe', 'git-ci.json'));
}

function loadConfig(env = process.env) {
    const file = configFile(env);
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
        if (env.GIT_CI_CONFIG) throw new Error(`the runner configuration ${file} cannot be read: ${err.message}`);
    }
    const tokenFile = expand(raw.tokenFile || env.GIT_CI_TOKEN_FILE || path.join(HOME, '.config', 'openvibe', 'git-ci.token'));
    let token = String(env.GIT_CI_RUNNER_TOKEN || '').trim();
    if (!token) {
        try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* reported below */ }
    }
    const cfg = {
        file,
        api: String(raw.api || env.GIT_CI_API || 'https://git.openvibe.codes').replace(/\/+$/, ''),
        token,
        tokenFile,
        workRoot: expand(raw.workRoot || path.join(HOME, '.local', 'share', 'openvibe-git-ci', 'work')),
        stateFile: expand(raw.stateFile || path.join(HOME, '.local', 'share', 'openvibe-git-ci', 'runner.json')),
        // The workstation's shared podman store is on a disk with no inodes left; the runner's own store is on
        // the home filesystem. Both are passed to every podman call, never changed globally.
        podmanRoot: expand(raw.podmanRoot || path.join(HOME, '.local', 'share', 'openvibe-git-ci', 'containers', 'storage')),
        podmanRunRoot: expand(raw.podmanRunRoot || `/run/user/${process.getuid()}/ovci`),
        podmanConf: expand(raw.podmanConf || path.join(HOME, '.config', 'openvibe', 'containers.conf')),
        podmanStorageConf: expand(raw.podmanStorageConf || path.join(HOME, '.config', 'openvibe', 'containers-storage.conf')),
        engine: ['auto', 'podman', 'bwrap'].includes(raw.engine) ? raw.engine : 'auto',
        image: String(raw.image || 'docker.io/library/node:22-bookworm'),
        // The most runs at once (1-32). Each worker also asks runner/admit.js whether the machine has room (12-18).
        concurrency: int(raw.concurrency, 1, 1, 32),
        // Admission: claim another run only while the one-minute load is under maxLoad (default two per CPU) and the
        // memory available stays above minFreeMb after one more run's cap.
        maxLoad: Math.max(1, Number(raw.maxLoad) || os.cpus().length * 2),
        minFreeMb: int(raw.minFreeMb, 4096, 0, 262144),
        // Memory and CPUs to set aside for each run being started (a job's limit can be 12 GiB; the default is 6).
        reserveMb: int(raw.reserveMb, 6144, 0, 65536),
        cpusPerRun: int(raw.cpusPerRun, 4, 1, 64),
        // A cgroup this machine serves first (12-18: "system.slice" on the production box): no claim while its CPU
        // pressure (some avg10, %) is at maxGuardPressure or above. Unset: no guard.
        guardCgroup: typeof raw.guardCgroup === 'string' && /^[A-Za-z0-9@._/-]{1,120}$/.test(raw.guardCgroup) && !raw.guardCgroup.includes('..') ? raw.guardCgroup : '',
        maxGuardPressure: Math.min(100, Math.max(0, Number(raw.maxGuardPressure) || 0)),
        // The test phase's OV_TEST_TIMEOUT_SCALE (openvibe-shared/test-runner 4.323.0 and later): a runner slower or busier
        // than the machines a repository's per-file limits were set on stretches them (the shared node: 2).
        testTimeoutScale: Math.min(10, Math.max(1, Number(raw.testTimeoutScale) || 1)),
        testSerialParallel: Math.min(8, Math.max(0, Math.floor(Number(raw.testSerialParallel) || 0))),
        testParallel: Math.min(32, Math.max(0, Math.floor(Number(raw.testParallel) || 0))),
        // GitHub's security workflow, in the run (runner/security.js): the secret scan and the dependency audit.
        secretScan: raw.secretScan !== false,
        // The suite on PostgreSQL too (a repository's test:pg): 'off' (default), 'main' (after a merge) or 'all'.
        lastLook: raw.lastLook !== false,
        testPg: ['off', 'main', 'all'].includes(raw.testPg) ? raw.testPg : 'off',
        audit: raw.audit !== false,
        // Ask each run's sandbox what it is (OS, Node, ffmpeg, Chrome: runner/environment.js) before the install; one
        // short extra sandbox per run. Off unless set to true.
        probeEnvironment: raw.probeEnvironment === true,
        // Host folders shown read-only in both phases (runner/sandbox.js safeRoBinds): the node shows /opt/google (Chrome).
        roBinds: Array.isArray(raw.roBinds) ? raw.roBinds.map(String).slice(0, 20) : [],
        // Installs kept between runs (runner/deps-cache.js) and the package managers' download caches. Both live on
        // disk: the page cache keeps the busy ones in memory and gives it back when something else needs it.
        depsCache: raw.depsCache === '' ? '' : expand(raw.depsCache || path.join(HOME, '.cache', 'openvibe-git-ci', 'deps')),
        depsCacheMb: int(raw.depsCacheMb, 20480, 256, 1_048_576),
        sharedCache: raw.sharedCache === '' ? '' : expand(raw.sharedCache || path.join(HOME, '.cache', 'openvibe-git-ci', 'shared')),
        // The verdict goes to GitHub through the workstation's gh login, so the pull request shows it beside
        // GitHub Actions. Off only when the owner says so; the forge status is written either way.
        githubStatus: raw.githubStatus !== false,
        githubContext: String(raw.githubContext || 'forge/test').slice(0, 255),
        pollMs: int(raw.pollMs, 5000, 1000, 60_000),
        heartbeatMs: int(raw.heartbeatMs, 15_000, 2000, 60_000),
        proxyAllow: Array.isArray(raw.proxyAllow) && raw.proxyAllow.length
            ? raw.proxyAllow.map((h) => String(h).toLowerCase()).filter(Boolean)
            : ['registry.npmjs.org', 'codeload.github.com', 'git.openvibe.codes'],
        repos: raw.repos && typeof raw.repos === 'object' ? raw.repos : {},
        // Take only the repositories listed in `repos` (12-18: a small node; the default takes whatever is queued).
        claimOnly: raw.claimOnly === true,
        // The test-result cache's folder (openvibe-shared test-runner, 12-18): "" (default) off.
        testCache: raw.testCache ? expand(raw.testCache) : '',
    };
    cfg.repos = Object.fromEntries(Object.entries(cfg.repos).map(([full, item]) => [
        String(full).toLowerCase(),
        {
            install_command: String((item && item.install_command) || 'auto'),
            test_command: String((item && item.test_command) || 'auto'),
            timeout_seconds: int(item && item.timeout_seconds, 1800, 30, 3600),
            image: String((item && item.image) || cfg.image),
            cpus: int(item && item.cpus, 4, 1, 8),
            memory_mb: int(item && item.memory_mb, 6144, 512, 12288),
            // As security.yml's audit-fail-level: critical (default), high, or none (report only).
            audit_fail_level: ['critical', 'high', 'none'].includes(item && item.audit_fail_level) ? item.audit_fail_level : 'critical',
            // The runner's own test settings for this repository (12-28); 0 = the runner-wide testSerialParallel/testParallel.
            serial_parallel: int(item && item.serial_parallel, 0, 0, 8),
            test_parallel: int(item && item.test_parallel, 0, 0, 32),
        },
    ]));
    if (!cfg.token) throw new Error(`no runner token: write it to ${tokenFile} (0600) or set GIT_CI_RUNNER_TOKEN`);
    if (!cfg.api.startsWith('https://') && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(cfg.api)) {
        throw new Error('the API must be https (or loopback http for a test)');
    }
    return cfg;
}

/** What the runner registers with the forge: one object per configured repository. */
function registrations(cfg) {
    // serial_parallel and test_parallel stay on the runner: the forge has no use for them.
    return Object.entries(cfg.repos).map(([full_name, { serial_parallel: _s, test_parallel: _t, ...item }]) => ({ full_name, ...item }));
}

module.exports = { configFile, loadConfig, registrations, expand };
