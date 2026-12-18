'use strict';
// The runner takes more runs while the machine has room (12-18, the owner: "way more runs at once and make more use of
// my stuff"): concurrency is a ceiling up to 32, and each claim waits for load and memory.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { room, memAvailableMb } = require('../runner/admit');
const { loadConfig } = require('../runner/config');

const want = { maxLoad: 24, minFreeMb: 4096, runMemoryMb: 6144 };
assert.strictEqual(room({ ...want, active: 0 }, { load: 99, freeMb: 10 }).ok, true, 'a machine with nothing of ours running always takes one');
assert.strictEqual(room({ ...want, active: 3 }, { load: 6, freeMb: 60000 }).ok, true, 'room: low load, plenty of memory');
assert.match(room({ ...want, active: 3 }, { load: 24.5, freeMb: 60000 }).why, /^load 24\.5 ≥ 24$/, 'too busy');
assert.match(room({ ...want, active: 3 }, { load: 2, freeMb: 9000 }).why, /9000 MB free < 10240 MB/, 'one more run must leave minFreeMb');
assert.strictEqual(memAvailableMb(() => 'MemTotal: 1 kB\nMemAvailable:    8388608 kB\n'), 8192, 'MemAvailable read in MB');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovci-admit-'));
const file = path.join(dir, 'c.json');
fs.writeFileSync(path.join(dir, 't'), 'x');
const load = (raw) => {
    fs.writeFileSync(file, JSON.stringify({ tokenFile: path.join(dir, 't'), ...raw }));
    return loadConfig({ ...process.env, GIT_CI_CONFIG: file });
};
let cfg = load({ concurrency: 12, maxLoad: 20, minFreeMb: 8192 });
assert.deepStrictEqual([cfg.concurrency, cfg.maxLoad, cfg.minFreeMb], [12, 20, 8192], 'the config carries the ceiling and the admission limits');
cfg = load({ concurrency: 99 });
assert.deepStrictEqual([cfg.concurrency, cfg.maxLoad, cfg.minFreeMb], [32, os.cpus().length * 2, 4096], 'ceiling 32; defaults two per CPU and 4 GB');
fs.rmSync(dir, { recursive: true, force: true });
console.log('runner admit: all checks passed');
