'use strict';
// The runner takes more runs while the machine has room (12-18, the owner: "way more runs at once and make more use of
// my stuff"): concurrency is a ceiling up to 32, and each claim waits for load and memory.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { room, memAvailableMb } = require('../runner/admit');
const { loadConfig } = require('../runner/config');

const want = { maxLoad: 24, minFreeMb: 4096, reserveMb: 6144, cpusPerRun: 4 };
assert.strictEqual(room({ ...want, active: 0 }, { load: 99, freeMb: 10 }).ok, true, 'a machine with nothing of ours running always takes one');
assert.strictEqual(room({ ...want, active: 3 }, { load: 6, freeMb: 60000 }).ok, true, 'room: low load, plenty of memory');
assert.match(room({ ...want, active: 3 }, { load: 24.5, freeMb: 60000 }).why, /^load 24\.5 \(with 0 starting\) ≥ 24$/, 'too busy');
assert.match(room({ ...want, active: 3 }, { load: 2, freeMb: 9000 }).why, /9000 MB free < 10240 MB/, 'one more run must leave minFreeMb');
assert.strictEqual(memAvailableMb(() => 'MemTotal: 1 kB\nMemAvailable:    8388608 kB\n'), 8192, 'MemAvailable read in MB');

// The dot's review of #232 (12-18): a fake forge saw 32 starts under high load, because every worker saw "nothing
// running". A claim in flight counts as busy, so of 32 workers asking at once only the first passes the shortcut.
let starting = 0, admitted = 0;
for (let w = 0; w < 32; w += 1) {
    if (room({ ...want, active: 0, starting }, { load: 40, freeMb: 2000 }).ok) { admitted += 1; starting += 1; }
}
assert.strictEqual(admitted, 1, 'high load and low memory: one claim, not 32');

// Runs started in the last minute count before the load average and the memory show them.
assert.strictEqual(room({ ...want, active: 2, recent: 2 }, { load: 10, freeMb: 100000 }).ok, true, '10 + 2×4 = 18 < 24');
assert.match(room({ ...want, active: 3, recent: 4 }, { load: 10, freeMb: 100000 }).why, /load 26\.0 \(with 4 starting\)/, 'four just started: 10 + 16 ≥ 24');
assert.match(room({ ...want, active: 2, recent: 2 }, { load: 1, freeMb: 20000 }).why, /20000 MB free < 22528 MB/, 'memory set aside for runs still starting');

// 12-18: a guarded cgroup (production) under CPU pressure stops claims, even the first; below the line it does not.
const { cgroupPressure } = require('../runner/admit');
const guard = { ...want, guardCgroup: 'system.slice', maxGuardPressure: 15 };
assert.strictEqual(room({ ...guard, active: 0 }, { load: 1, freeMb: 99999, guardPressure: 20 }).ok, false, 'production under pressure: no claim, even the first');
assert.match(room({ ...guard, active: 2 }, { load: 1, freeMb: 99999, guardPressure: 20 }).why, /system\.slice CPU pressure 20% ≥ 15%/);
assert.strictEqual(room({ ...guard, active: 2 }, { load: 1, freeMb: 99999, guardPressure: 9.5 }).ok, true, 'below the line: the usual checks decide');
assert.strictEqual(room({ ...guard, active: 2 }, { load: 1, freeMb: 99999, guardPressure: null }).ok, true, 'unreadable pressure: the usual checks decide');
// The dot's review: with the reading missing, even an idle runner still applies the load and memory checks, and says why.
assert.strictEqual(room({ ...guard, active: 0 }, { load: 99, freeMb: 99999, guardPressure: null }).ok, false, 'idle + unreadable guard: load still decides');
assert.match(room({ ...guard, active: 0 }, { load: 99, freeMb: 99999, guardPressure: null }).why, /CPU pressure unreadable/);
assert.strictEqual(room({ ...guard, active: 0 }, { load: 1, freeMb: 10, guardPressure: null }).ok, false, 'idle + unreadable guard: memory still decides');
assert.strictEqual(room({ ...guard, active: 0 }, { load: 1, freeMb: 99999, guardPressure: null }).ok, true, 'idle + unreadable guard + room: claims');
assert.strictEqual(cgroupPressure('system.slice', () => 'some avg10=12.34 avg60=1.00 avg300=0.50 total=1\nfull avg10=0.00\n'), 12.34);
assert.strictEqual(cgroupPressure('system.slice', () => 'some avg10=12.34\n'), null, 'a partial line does not count');
assert.strictEqual(cgroupPressure('system.slice', () => 'some avg10=101.00 avg60=1.00 avg300=0.50 total=1\n'), null, 'over 100 does not count');
assert.strictEqual(cgroupPressure('system.slice', () => 'some avg10=abc avg60=1.00 avg300=0.50 total=1\n'), null);
assert.strictEqual(cgroupPressure('../etc', () => 'some avg10=99'), null, 'no path escapes');
assert.strictEqual(cgroupPressure('nope.slice', () => { throw new Error('ENOENT'); }), null);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovci-admit-'));
const file = path.join(dir, 'c.json');
fs.writeFileSync(path.join(dir, 't'), 'x');
const load = (raw) => {
    fs.writeFileSync(file, JSON.stringify({ tokenFile: path.join(dir, 't'), ...raw }));
    return loadConfig({ ...process.env, GIT_CI_CONFIG: file });
};
let cfg = load({ concurrency: 12, maxLoad: 20, minFreeMb: 8192, reserveMb: 12288 });
assert.deepStrictEqual([cfg.concurrency, cfg.maxLoad, cfg.minFreeMb, cfg.reserveMb], [12, 20, 8192, 12288], 'the config carries the ceiling and the admission limits');
cfg = load({ guardCgroup: 'system.slice', maxGuardPressure: 15 });
assert.deepStrictEqual([cfg.guardCgroup, cfg.maxGuardPressure], ['system.slice', 15], 'the guard is configurable');
assert.strictEqual(load({ guardCgroup: '../../etc' }).guardCgroup, '', 'a guard name cannot climb out of /sys/fs/cgroup');
cfg = load({ concurrency: 99 });
assert.deepStrictEqual([cfg.concurrency, cfg.maxLoad, cfg.minFreeMb, cfg.reserveMb, cfg.cpusPerRun], [32, os.cpus().length * 2, 4096, 6144, 4], 'ceiling 32; defaults');
fs.rmSync(dir, { recursive: true, force: true });
console.log('runner admit: all checks passed');
