'use strict';

/**
 * Whether this machine has room for one more run (2026-12-18, the owner: "make it so my official OV shared nodes can
 * have way more runs at once and make more use of my stuff").
 *
 * `concurrency` used to be the number of runs at once, fixed at 1-8. Most of a run's time is waiting (installs from
 * the cache, servers starting, timers in tests), so a fixed small number left the machines half idle while dozens of
 * runs queued. Now `concurrency` is only the most a runner will take, and each worker asks before it claims:
 *   - the one-minute load is under `maxLoad` (default: two per CPU), and
 *   - the memory the kernel says is available stays above `minFreeMb` (default 4096) after one more run's own cap.
 * A machine with no run of ours always takes one, so a node busy with other work still makes progress.
 */
const fs = require('node:fs');
const os = require('node:os');

function memAvailableMb(read = () => fs.readFileSync('/proc/meminfo', 'utf8')) {
    try {
        const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(read());
        if (m) return Math.floor(Number(m[1]) / 1024);
    } catch { /* not Linux: fall through */ }
    return Math.floor(os.freemem() / 1048576);
}

/**
 * @param {{ active: number, maxLoad: number, minFreeMb: number, runMemoryMb?: number }} want
 * @param {{ load?: number, freeMb?: number }} [now] measured values (tests pass them; the runner measures)
 * @returns {{ ok: boolean, why: string }}
 */
function room(want, now = {}) {
    if (!want.active) return { ok: true, why: 'nothing of ours running' };
    const load = now.load != null ? now.load : os.loadavg()[0];
    const freeMb = now.freeMb != null ? now.freeMb : memAvailableMb();
    if (load >= want.maxLoad) return { ok: false, why: `load ${load.toFixed(1)} ≥ ${want.maxLoad}` };
    const need = want.minFreeMb + (want.runMemoryMb || 0);
    if (freeMb < need) return { ok: false, why: `${freeMb} MB free < ${need} MB` };
    return { ok: true, why: `load ${load.toFixed(1)}, ${freeMb} MB free` };
}

module.exports = { room, memAvailableMb };
