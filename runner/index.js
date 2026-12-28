'use strict';

/**
 * The forge CI runner. It polls OpenVibe.Git for the next queued run, executes it in the sandbox (runner/run.js) and
 * reports the log and the verdict. `concurrency` workers claim runs side by side (the shared node runs 3; the forge
 * keeps one live run per repository, so they are always different repositories); the forge decides what is queued and
 * supersedes, so the runner never chooses or trusts a repository itself.
 *
 *   node runner/index.js
 *   GIT_CI_CONFIG=... GIT_CI_RUNNER_TOKEN=... node runner/index.js
 */
const fs = require('node:fs');
const os = require('node:os');
const { loadConfig, registrations } = require('./config');
const { createApi } = require('./api');
const { createRunner } = require('./run');
const { room } = require('./admit');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// tmpfs: the work directories are in memory, so an install's tens of thousands of files never touch the disk.
const TMPFS_MAGIC = 0x01021994;
const inMemory = (dir) => {
    try { return fs.statfsSync(dir).type === TMPFS_MAGIC; } catch { return false; }
};

async function main(env = process.env) {
    const cfg = loadConfig(env);
    fs.mkdirSync(cfg.workRoot, { recursive: true });
    const api = createApi({ baseUrl: cfg.api, token: cfg.token });
    const runner = createRunner({ cfg, api });
    const repos = registrations(cfg);
    let stopping = false;
    const onSignal = (signal) => {
        process.stdout.write(`[git-ci-runner] ${signal}: stopping the current runs\n`);
        stopping = true;
        runner.stop();
    };
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('SIGINT', () => onSignal('SIGINT'));

    // Register the repositories this runner is configured for. The forge refuses anything not official.
    for (let i = 0; !stopping; i += 1) {
        try {
            const out = await api.register(repos);
            process.stdout.write(`[git-ci-runner] registered ${out.repositories.length} repositories with ${cfg.api}\n`);
            break;
        } catch (err) {
            const seconds = Math.min(60, 5 * (i + 1));
            process.stdout.write(`[git-ci-runner] registration failed (${err.message}); retrying in ${seconds}s\n`);
            await wait(seconds * 1000);
        }
    }
    if (!stopping && !repos.length) process.stdout.write('[git-ci-runner] no repositories configured; only claiming nothing\n');

    process.stdout.write(`[git-ci-runner] ${cfg.concurrency} worker${cfg.concurrency === 1 ? '' : 's'}; work directories ${inMemory(cfg.workRoot) ? 'in memory (tmpfs)' : 'on disk'}\n`);
    let lastEmpty = 0;
    // How many runs this process has going; each worker asks runner/admit.js before it claims another (12-18).
    let active = 0;
    let activeMb = 0;          // the sum of the memory limits of the runs going (admit.js counts them at their limits)
    let starting = 0;          // claims in flight: reserved before the claim, so two workers never both see "nothing running"
    const starts = [];         // when this process's recent runs started (the load and memory have not caught up yet)
    let lastFull = 0;
    // 12-18: git-ci.json is read again when it changes (every 30 s), so concurrency, the admission limits and the
    // repositories change without a restart (a restart stops every run in flight). Workers exist up to the ceiling
    // (32); a worker above the current concurrency waits.
    const RELOADABLE = ['concurrency', 'maxLoad', 'minFreeMb', 'reserveMb', 'cpusPerRun', 'claimOnly', 'repos', 'testCache', 'testTimeoutScale', 'testSerialParallel', 'testParallel', 'guardCgroup', 'maxGuardPressure'];
    const cfgFile = require('./config').configFile ? require('./config').configFile(env) : null;
    let cfgStamp = 0;
    try { if (cfgFile) cfgStamp = fs.statSync(cfgFile).mtimeMs; } catch { /* no file */ }
    const reload = setInterval(async () => {
        try {
            const m = cfgFile ? fs.statSync(cfgFile).mtimeMs : 0;
            if (!m || m === cfgStamp) return;
            cfgStamp = m;
            const fresh = loadConfig(env);
            const before = JSON.stringify(Object.keys(cfg.repos).sort());
            const changes = RELOADABLE.filter((k) => JSON.stringify(cfg[k]) !== JSON.stringify(fresh[k]));
            for (const k of changes) cfg[k] = fresh[k];
            if (changes.length) process.stdout.write(`[git-ci-runner] configuration reloaded: ${changes.join(', ')} (concurrency ${cfg.concurrency})\n`);
            if (JSON.stringify(Object.keys(cfg.repos).sort()) !== before) await api.register(registrations(cfg)).catch(() => {});
        } catch (err) {
            process.stdout.write(`[git-ci-runner] configuration not reloaded: ${err.message}\n`);
        }
    }, Number(env.GIT_CI_RELOAD_MS) || 30_000);
    if (reload.unref) reload.unref();
    const CEILING = 32;
    const worker = async (slot) => {
        const name = `${os.hostname()}/${slot}`;
        // Spread the first claims so the workers do not ask the forge in the same instant.
        await wait((slot - 1) * Math.round(cfg.pollMs / Math.max(1, cfg.concurrency)));
        while (!stopping) {
            if (slot > cfg.concurrency) { await wait(cfg.pollMs * 2); continue; }
            try {
                while (starts.length && Date.now() - starts[0] > 60_000) starts.shift();
                const space = room({ active, starting, recent: starts.length, activeMb, maxLoad: cfg.maxLoad, minFreeMb: cfg.minFreeMb, reserveMb: cfg.reserveMb, cpusPerRun: cfg.cpusPerRun,
                    guardCgroup: cfg.guardCgroup, maxGuardPressure: cfg.maxGuardPressure });
                if (!space.ok) {
                    if (Date.now() - lastFull > 60_000) {
                        process.stdout.write(`[git-ci-runner] ${active} running; waiting for room (${space.why})\n`);
                        lastFull = Date.now();
                    }
                    await wait(cfg.pollMs);
                    continue;
                }
                starting += 1;
                let job;
                try { job = await api.claim(name, cfg.claimOnly ? Object.keys(cfg.repos) : null); } finally { starting -= 1; }
                if (!job) {
                    if (slot === 1 && Date.now() - lastEmpty > 60_000) {
                        process.stdout.write(`[git-ci-runner] idle on ${os.hostname()} (${cfg.api})\n`);
                        lastEmpty = Date.now();
                    }
                    await wait(cfg.pollMs);
                    continue;
                }
                lastEmpty = Date.now();
                const limitMb = Number(job.limits && job.limits.memory_mb) || cfg.reserveMb;
                active += 1;
                activeMb += limitMb;
                starts.push(Date.now());
                let out;
                try { out = await runner.runJob(job); } finally { active -= 1; activeMb -= limitMb; }
                process.stdout.write(`[git-ci-runner] ${name} ${job.run.id} ${out.state} in ${Math.round(out.duration / 1000)}s\n`);
            } catch (err) {
                process.stdout.write(`[git-ci-runner] ${name} loop: ${err.message}\n`);
                await wait(Math.max(cfg.pollMs, 5000));
            }
        }
    };
    await Promise.all(Array.from({ length: CEILING }, (_, i) => worker(i + 1)));
    clearInterval(reload);
    process.stdout.write('[git-ci-runner] stopped\n');
}

if (require.main === module) {
    main().catch((err) => {
        process.stderr.write(`[git-ci-runner] failed: ${err.message}\n`);
        process.exit(1);
    });
}

module.exports = { main };
