'use strict';
// A browser that runs out of memory costs its own test, not the whole run (12-28: five of five OpenVibe.Live runs ended
// "exit null" 11 to 13 minutes in, because one Chrome over MemoryMax made systemd stop the whole scope).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bwrapScope, scopeCleanup } = require('../runner/sandbox');
const { cgroupOf, readMemory, watchScope, memoryWords, endWords } = require('../runner/memory');
const { runProcess } = require('../runner/process');
const { testEnvFor } = require('../runner/run');
const { loadConfig, registrations } = require('../runner/config');
const { room } = require('../runner/admit');

(async () => {
    // 1. The scope keeps going when the kernel kills one process over the limit.
    const scope = bwrapScope({ name: 'x', limits: { memory_mb: 6144, cpus: 4 }, args: ['--', 'true'] });
    const props = scope.args.flatMap((a, i) => (scope.args[i - 1] === '-p' ? [a] : []));
    assert.ok(props.includes('OOMPolicy=continue'), 'one process over the limit dies alone');
    assert.ok(props.includes('MemoryMax=6144M') && props.includes('MemorySwapMax=0'), 'the limit itself stays');

    // 2. What the limit did, from the scope's cgroup, and how a phase ended in words.
    const unit = 'ov-ci-run-1-test.scope';
    const files = {
        '/proc/42/cgroup': `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}\n`,
        [`/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}/memory.events`]: 'low 0\nhigh 0\nmax 9\noom 2\noom_kill 2\noom_group_kill 0\n',
        [`/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}/memory.peak`]: `${6 * 1024 ** 3}\n`,
    };
    const read = (f) => { if (f in files) return files[f]; throw new Error('ENOENT'); };
    const dir = cgroupOf(42, read);
    assert.strictEqual(dir, `/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`);
    assert.strictEqual(cgroupOf(42, () => '0::/../../etc\n'), null, 'no path climbs out of /sys/fs/cgroup');
    assert.deepStrictEqual(readMemory(dir, read), { oomKills: 2, peakBytes: 6 * 1024 ** 3 });
    assert.deepStrictEqual(readMemory('/nope', read), { oomKills: null, peakBytes: null });
    const watched = watchScope({ pid: 42, unit, intervalMs: 50, read }).stop();
    assert.deepStrictEqual(watched, { oomKills: 2, peakBytes: 6 * 1024 ** 3 }, 'the watcher finds the scope by its unit');
    assert.strictEqual(watchScope({ pid: 42, unit: 'ov-ci-other.scope', read }).stop(), null, 'another scope is not ours');
    assert.strictEqual(memoryWords(watched, 6144), 'peak 6.0 GB of 6.0 GB; the limit ended 2 processes');
    assert.strictEqual(memoryWords({ oomKills: 1, peakBytes: 2 * 1024 ** 3 }, 6144), 'peak 2.0 GB of 6.0 GB; the limit ended 1 process');
    assert.strictEqual(memoryWords({ oomKills: 0, peakBytes: 0 }, 6144), 'peak 0.0 GB of 6.0 GB; the limit ended nothing');
    assert.strictEqual(endWords({ code: 1, signal: null }, watched, 6144), 'exit 1');
    assert.strictEqual(endWords({ code: null, signal: 'SIGTERM' }, watched, 6144), 'stopped: memory limit');
    assert.strictEqual(endWords({ code: null, signal: 'SIGKILL', timedOut: true }, null, 6144), 'stopped: time limit');
    assert.strictEqual(endWords({ code: null, signal: 'SIGTERM' }, { oomKills: 0, peakBytes: 6100 * 1024 ** 2 }, 6144), 'stopped: memory limit', 'at the limit: the last kill can be missed');
    assert.strictEqual(endWords({ code: null, signal: 'SIGTERM' }, { oomKills: 0, peakBytes: 1024 }, 6144), 'stopped: signal SIGTERM');
    assert.doesNotMatch(endWords({ code: null, signal: null }, null, 6144), /null/, 'never "exit null"');

    // 3. A repository's own serial_parallel / test_parallel win over the runner's.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovci-memory-'));
    try {
        fs.writeFileSync(path.join(tmp, 't'), 'x'.repeat(40));
        const conf = path.join(tmp, 'c.json');
        fs.writeFileSync(conf, JSON.stringify({ tokenFile: path.join(tmp, 't'), testSerialParallel: 1, testParallel: 8, repos: {
            'OpenVibers/OpenVibe.Live': { serial_parallel: 3, test_parallel: 2 },
            'openvibers/openvibe.chat': { serial_parallel: 99 },
            'openvibers/openvibe.shared': {},
        } }));
        const cfg = loadConfig({ GIT_CI_CONFIG: conf });
        const live = cfg.repos['openvibers/openvibe.live'];
        assert.deepStrictEqual([live.serial_parallel, live.test_parallel], [3, 2]);
        assert.deepStrictEqual(testEnvFor(cfg, live), { OV_SERIAL_PARALLEL: '3', OV_TEST_PARALLEL: '2' }, 'the repository wins');
        assert.deepStrictEqual(testEnvFor(cfg, cfg.repos['openvibers/openvibe.chat']), { OV_SERIAL_PARALLEL: '8', OV_TEST_PARALLEL: '8' }, 'capped at 8');
        assert.deepStrictEqual(testEnvFor(cfg, cfg.repos['openvibers/openvibe.shared']), { OV_SERIAL_PARALLEL: '1', OV_TEST_PARALLEL: '8' }, 'unset: the runner decides');
        assert.ok(registrations(cfg).every((r) => !('serial_parallel' in r) && !('test_parallel' in r)), 'runner-only settings stay on the runner');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

    // 4. Admission counts the runs going at their memory limits against the machine's memory.
    const want = { maxLoad: 24, minFreeMb: 4096, reserveMb: 6144, cpusPerRun: 4 };
    assert.strictEqual(room({ ...want, active: 1, activeMb: 6144 }, { load: 1, freeMb: 30000, totalMb: 16384 }).ok, true, '6 + 6 + 4 ≤ 16 GB');
    const full = room({ ...want, active: 1, activeMb: 12288 }, { load: 1, freeMb: 30000, totalMb: 16384 });
    assert.strictEqual(full.ok, false, 'a 12 GB run going: no second on 16 GB, though it uses little yet');
    assert.match(full.why, /run limits 12288 MB \+ 6144 MB starting \+ 4096 MB free > 16384 MB/);
    assert.strictEqual(room({ ...want, active: 1, activeMb: 6144, starting: 1 }, { load: 1, freeMb: 30000, totalMb: 20000 }).ok, false, 'a claim in flight counts too');
    assert.strictEqual(room({ ...want, active: 0, activeMb: 0 }, { load: 1, freeMb: 10, totalMb: 1000 }).ok, true, 'nothing running: one always starts');

    // 5. A real scope (when this machine has a systemd user manager with the memory controller): a child that eats
    // memory dies, its sibling finishes, and the exit code is the sibling's.
    const probe = spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', '-p', 'MemoryMax=64M', 'cat', '/proc/self/cgroup'], { encoding: 'utf8', timeout: 20_000 });
    // The limit holds only where the user manager has the memory controller: the probe scope's parent says so.
    const where = /^0::(\/\S*\.scope)$/m.exec(String(probe.stdout || ''));
    let delegated = false;
    try { delegated = !!where && /\bmemory\b/.test(fs.readFileSync(path.join('/sys/fs/cgroup', path.dirname(where[1]), 'cgroup.subtree_control'), 'utf8')); } catch { /* no cgroup v2 */ }
    if (probe.error || probe.status !== 0 || !delegated) {
        console.log('runner memory: skipped the real scope (no systemd-run --user with a memory controller here)');
    } else {
        const name = `oomtest-${process.pid}`;
        const real = bwrapScope({ name, limits: { memory_mb: 64, cpus: 1 }, args: [] });
        const head = real.args.slice(0, real.args.indexOf('--'));
        // The eater stops at 512 MB even if the limit did not hold. The sibling (the shell) waits for it to die, works on
        // for a second (a sibling started beside the eater can be the one the kernel picks), then exits 7.
        const script = '(head -c 512M /dev/zero | tail > /dev/null) & wait $!; sleep 1; echo sibling done; exit 7';
        let watch = null;
        let out = '';
        const res = await runProcess({
            command: 'systemd-run', args: [...head, '--', '/bin/sh', '-c', script], env: process.env, timeoutMs: 30_000,
            onData: (c) => { out += c; }, onKill: () => scopeCleanup(real.killUnit), log: { warn: () => {} },
            onStart: (pid) => { watch = watchScope({ pid, unit: real.killUnit, intervalMs: 100 }); },
        });
        const mem = watch.stop();
        assert.strictEqual(res.code, 7, `the scope went on; the sibling's exit code (got ${res.code}/${res.signal}: ${out.slice(-300)})`);
        assert.match(out, /sibling done/);
        assert.ok(mem && mem.oomKills >= 1, `the limit ended the eater (${JSON.stringify(mem)})`);
        assert.ok(mem.peakBytes > 32 * 1024 ** 2, 'the peak is read');
        console.log(`runner memory: real scope: ${memoryWords(mem, 64)}; exit ${res.code}`);
    }
    console.log('runner memory: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
