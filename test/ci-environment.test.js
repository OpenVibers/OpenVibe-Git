'use strict';
/**
 * Where a forge run ran (plan 296): the runner hashes the lockfiles as cloned and, with probeEnvironment on, asks the
 * sandbox for its OS, Node, ffmpeg and Chrome; the forge keeps a cleaned copy with the verdict and the run's page and
 * JSON show it. A run from before this says "not recorded", a late or second verdict changes nothing, a run answered
 * from the same files carries the evidence of the run that tested them, and a probe that failed is not an empty machine.
 */
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { boot } = require('./helpers/boot');
const { PROBE_SCRIPT, parseProbe, lockfileHashes } = require('../runner/environment');
const { loadConfig } = require('../runner/config');
const { cleanEnvironment } = require('../server/ci');
const { createRunner } = require('../runner/run');
const { detectEngine } = require('../runner/sandbox');

const TOKEN = 'test-forge-runner-token-0123456789';

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-ci-env-test-'));
    try {
        // The probe script itself, run by a real shell: a fake ffmpeg on PATH is read and trimmed; without one it is
        // "none"; podman's own lines on the same stream are ignored.
        const bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\necho "ffmpeg version 8.0.1-3ubuntu1 Copyright (c) 2000-2025 the FFmpeg developers"\necho "built with gcc"\n', { mode: 0o755 });
        const nodeDir = path.dirname(process.execPath);
        const probe = (PATH) => spawnSync('/bin/sh', ['-c', PROBE_SCRIPT], { encoding: 'utf8', env: { PATH }, timeout: 30_000 }).stdout;
        const withFfmpeg = parseProbe(`WARN[0000] a podman warning\n${probe(`${bin}:${nodeDir}:/usr/bin:/bin`)}`);
        assert.equal(withFfmpeg.probe, 'ok', JSON.stringify(withFfmpeg));
        assert.equal(withFfmpeg.ffmpeg, '8.0.1-3ubuntu1');
        assert.equal(withFfmpeg.node, process.version);
        assert.ok(withFfmpeg.arch && withFfmpeg.kernel, JSON.stringify(withFfmpeg));
        const emptyBin = path.join(dir, 'empty');
        fs.mkdirSync(emptyBin);
        fs.symlinkSync(process.execPath, path.join(emptyBin, 'node'));
        for (const t of ['sh', 'head', 'uname', 'printf']) {
            const found = ['/usr/bin', '/bin'].map((d) => path.join(d, t)).find((p) => fs.existsSync(p));
            if (found) fs.symlinkSync(found, path.join(emptyBin, t));
        }
        assert.equal(parseProbe(probe(emptyBin)).ffmpeg, 'none', 'a tool that is not there says none');
        // A probe cut short is a failed probe, never an empty machine; stray keys and control characters are dropped.
        assert.deepStrictEqual(parseProbe('ov-env:os=Ubuntu 26.04 LTS\n'), { probe: 'failed' });
        assert.deepStrictEqual(parseProbe('ov-env:os=Ubu\u001b[31mntu\nov-env:token=secret\nov-env:done=1\n'), { probe: 'ok', os: 'Ubu[31mntu' });

        // Lockfiles as cloned: a regular file is hashed; a link (to a host file) is named, never read.
        const ws = path.join(dir, 'ws');
        fs.mkdirSync(path.join(ws, 'apps', 'a'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'package-lock.json'), '{"lockfileVersion":3}\n');
        fs.symlinkSync('/etc/hostname', path.join(ws, 'apps', 'a', 'package-lock.json'));
        const locks = lockfileHashes(ws, ['apps/a/package-lock.json', 'package-lock.json']);
        assert.deepStrictEqual(locks[0], { path: 'apps/a/package-lock.json', sha256: null });
        assert.equal(locks[1].sha256, require('node:crypto').createHash('sha256').update('{"lockfileVersion":3}\n').digest('hex'));

        // The probe is a switch, off unless it is exactly true.
        const tokenFile = path.join(dir, 'token');
        fs.writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
        const conf = (extra) => {
            const file = path.join(dir, 'ci.json');
            fs.writeFileSync(file, JSON.stringify({ tokenFile, engine: 'bwrap', workRoot: path.join(dir, 'work'), ...extra }));
            return loadConfig({ GIT_CI_CONFIG: file });
        };
        assert.equal(conf({}).probeEnvironment, false);
        assert.equal(conf({ probeEnvironment: 'yes' }).probeEnvironment, false);
        assert.equal(conf({ probeEnvironment: true }).probeEnvironment, true);

        // A real run in the real sandbox, where this host has one (GitHub's runners and the forge's own sandbox do not):
        // the verdict carries the lockfile as cloned, and the sandbox's own answers only with the probe on.
        let engine = null;
        try { engine = detectEngine('auto'); } catch { engine = null; }
        const image = 'docker.io/library/node:22-bookworm';
        const usable = engine && process.env.OV_SANDBOX_OFFLINE !== '1'
            && (engine.kind === 'bwrap' || spawnSync('podman', ['image', 'exists', image], { encoding: 'utf8' }).status === 0);
        if (!usable) console.log('ci-environment: no usable sandbox here; the end-to-end run is skipped');
        else {
            const g = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            const source = path.join(dir, 'source'), bare = path.join(dir, 'bare.git');
            fs.mkdirSync(source); g('init', '--quiet', '-b', 'main', source);
            fs.writeFileSync(path.join(source, 'package-lock.json'), '{"lockfileVersion":3}\n');
            g('-C', source, 'add', 'package-lock.json');
            g('-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'first');
            const sha = g('-C', source, 'rev-parse', 'HEAD').trim();
            g('clone', '--quiet', '--bare', source, bare);
            const lockSha = require('node:crypto').createHash('sha256').update('{"lockfileVersion":3}\n').digest('hex');
            const once = async (probeEnvironment) => {
                const cfg = conf({ engine: 'auto', workRoot: path.join(dir, `work-${probeEnvironment}`), depsCache: '', sharedCache: '', secretScan: false, audit: false, probeEnvironment });
                let finished = null;
                const api = { log: async () => ({ ok: true }), heartbeat: async () => ({ state: 'running' }), finish: async (_id, verdict) => { finished = verdict; return { ok: true }; } };
                const out = await createRunner({ cfg, api, log: { log: () => {}, warn: () => {} } }).runJob({
                    run: { id: `cir_env_${probeEnvironment}`, sha, branch: 'main' },
                    repo: { full_name: 'openvibers/e2e', clone_url: `file://${bare}`, default_branch: 'main' },
                    image, command: { install: 'true', test: 'true' }, limits: { timeout_seconds: 60, cpus: 1, memory_mb: 1024 },
                });
                assert.equal(out.state, 'success', JSON.stringify({ out, finished }));
                return finished.environment;
            };
            const probed = await once(true);
            assert.equal(probed.probe, 'ok', JSON.stringify(probed));
            assert.equal(probed.engine, engine.kind);
            assert.match(probed.node, /^v\d+\./);
            assert.deepStrictEqual(probed.lockfiles, [{ path: 'package-lock.json', sha256: lockSha }]);
            const plain = await once(false);
            assert.equal(plain.probe, 'off');
            assert.equal(plain.os, undefined);
            assert.deepStrictEqual(plain.lockfiles, [{ path: 'package-lock.json', sha256: lockSha }]);
        }

        // The forge keeps only known keys as short plain text.
        assert.equal(cleanEnvironment('podman'), null);
        assert.deepStrictEqual(cleanEnvironment({ engine: 'docker', probe: 'maybe', lockfiles: [{ path: '../etc/passwd', sha256: 'x' }] }), { probe: 'off', lockfiles: [] });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const t = await boot({ env: { GIT_CI_RUNNER_TOKEN: TOKEN } });
    try {
        const owner = t.asUser('openvibers');
        await t.ctx.repos.create({ actor: { username: 'openvibers', subject: null }, name: 'media', starter: 'static', visibility: 'public' }, { system: true });
        const row = await t.ctx.repos.getRow('openvibers', 'media');
        await t.store.execute('UPDATE git_repos SET github_full_name = ?, mirror_url = ?, owner_subject = ? WHERE id = ?', ['OpenVibers/media', 'https://github.com/OpenVibers/media.git', owner.subject, row.id]);
        await t.ctx.ci.registerRepos([{ full_name: 'OpenVibers/media', install_command: 'npm ci', test_command: 'npm test', timeout_seconds: 60 }]);
        const fresh = await t.ctx.repos.getRow('openvibers', 'media');
        const head = await t.ctx.git.resolveCommit('openvibers', 'media', 'main');
        const claim = async () => (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();

        // A run the previous release's runner finished: no environment, and the page says it was not recorded.
        const old = await t.ctx.ci.enqueue(fresh, { sha: head, branch: 'old-runner', pusher: 'openvibers' });
        assert.equal((await claim()).run.id, old.run.id);
        assert.equal((await t.get(`/api/v1/ci/runs/${old.run.id}/status`, { bearer: TOKEN, json: { state: 'failure', description: 'Forge runner failed (exit 1)' } })).status, 200);
        assert.equal((await t.get(`/api/v1/repos/openvibers/media/ci/runs/${old.run.id}`)).json().environment, null);
        assert.match((await t.get(`/openvibers/media/ci/${old.run.id}`)).text, /Where it ran<\/h2>\s*<p class="git-muted">Not recorded: the runner did not report where this run ran\./);

        // The new runner's verdict: kept cleaned, shown escaped, a missing ffmpeg in words.
        const run = await t.ctx.ci.enqueue(fresh, { sha: head, branch: 'cx-media', pusher: 'openvibers' });
        assert.equal((await claim()).run.id, run.run.id);
        const runningPage = await t.get(`/openvibers/media/ci/${run.run.id}`);
        assert.match(runningPage.text, /Known when the run ends\./);
        const sha256 = 'ab'.repeat(32);
        const environment = {
            engine: 'podman', image: 'localhost/openvibe-ci-node22-ffmpeg:1', probe: 'ok',
            os: 'Ubuntu 26.04 LTS', arch: 'x86_64', kernel: '6.17.0-8-generic', node: 'v22.23.3', npm: '10.9.4', pnpm: 'none',
            ffmpeg: 'none', chrome: '<script>alert(1)</script>', secret: 'never kept',
            lockfiles: [{ path: 'package-lock.json', sha256 }, { path: '/etc/shadow', sha256 }],
        };
        const done = await t.get(`/api/v1/ci/runs/${run.run.id}/status`, { bearer: TOKEN, json: { state: 'success', description: 'Forge runner passed in 9s', exit_code: 0, duration_ms: 9000, environment } });
        assert.equal(done.status, 200, done.text);
        assert.equal(done.json().run.environment.os, 'Ubuntu 26.04 LTS');
        const apiRun = (await t.get(`/api/v1/repos/openvibers/media/ci/runs/${run.run.id}`)).json();
        assert.deepStrictEqual(apiRun.environment.lockfiles, [{ path: 'package-lock.json', sha256 }]);
        assert.equal(apiRun.environment.secret, undefined);
        assert.equal(apiRun.environment.ffmpeg, 'none');
        const page = (await t.get(`/openvibers/media/ci/${run.run.id}`)).text;
        assert.match(page, /<span>System<\/span>Ubuntu 26\.04 LTS · x86_64 · kernel 6\.17\.0-8-generic/);
        assert.match(page, /<span>Node<\/span>v22\.23\.3 · npm 10\.9\.4</);
        assert.match(page, /<span>ffmpeg<\/span>Not installed/);
        assert.match(page, /<span>Sandbox<\/span>podman · localhost\/openvibe-ci-node22-ffmpeg:1/);
        assert.match(page, new RegExp(`<span>package-lock.json</span><code>${sha256}</code>`));
        assert.ok(!page.includes('<script>alert(1)'), 'a reported value is escaped');

        // A second verdict (a retry after a lost reply) is refused and changes nothing.
        const twice = await t.get(`/api/v1/ci/runs/${run.run.id}/status`, { bearer: TOKEN, json: { state: 'failure', environment: { probe: 'failed' } } });
        assert.equal(twice.status, 409);
        assert.equal((await t.get(`/api/v1/repos/openvibers/media/ci/runs/${run.run.id}`)).json().environment.os, 'Ubuntu 26.04 LTS');

        // The same files answered from that run: its evidence comes with it.
        const same = await t.ctx.ci.enqueue(fresh, { sha: head, branch: 'merged-main', pusher: 'openvibers' });
        assert.equal(same.same_as, run.run.id);
        assert.equal(same.run.environment.ffmpeg, 'none');
        assert.equal(same.run.environment.image, 'localhost/openvibe-ci-node22-ffmpeg:1');

        // A runner that could not ask its sandbox says so; it does not read as a machine without tools.
        await t.store.execute("UPDATE git_ci_runs SET state = 'superseded' WHERE repo_id = ? AND state IN ('queued', 'running')", [fresh.id]);
        const failed = await t.ctx.ci.enqueue(fresh, { sha: head, branch: 'probe-failed', pusher: 'openvibers', force: true });
        assert.equal((await claim()).run.id, failed.run.id);
        await t.get(`/api/v1/ci/runs/${failed.run.id}/status`, { bearer: TOKEN, json: { state: 'success', environment: { engine: 'bwrap', probe: 'failed', lockfiles: [] } } });
        const failedPage = (await t.get(`/openvibers/media/ci/${failed.run.id}`)).text;
        assert.match(failedPage, /<span>ffmpeg<\/span>Could not be read/);
        assert.match(failedPage, /The runner could not ask the sandbox what it is\./);
        assert.ok(!/Not installed/.test(failedPage));

        // The board's short rows carry no environment key at all, rather than a false "not recorded".
        const board = (await t.get('/api/v1/ci/board')).json();
        assert.ok(board.recent.length && board.recent.every((r) => !('environment' in r)));

        console.log('ci-environment: probe, lockfiles, switch, cleaning, page, old rows, second verdict and same files passed');
    } finally {
        await t.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
