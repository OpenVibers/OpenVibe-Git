'use strict';

/**
 * Whether this machine has room for one more run (2026-12-18, the owner: "make it so my official OV shared nodes can
 * have way more runs at once and make more use of my stuff").
 *
 * `concurrency` used to be the number of runs at once, fixed at 1-8. Most of a run's time is waiting (installs from
 * the cache, servers starting, timers in tests), so a fixed small number left the machines half idle while dozens of
 * runs queued. Now `concurrency` is only the most a runner will take, and each worker asks before it claims:
 *   - the one-minute load, plus `cpusPerRun` for each run started in the last minute (the average has not seen them
 *     yet), is under `maxLoad` (default: two per CPU), and
 *   - after one more run, `minFreeMb` is left, counting the memory two ways (one rule, 12-28):
 *       now: the memory the kernel says is available, less `reserveMb` for this run and for each run started in the
 *         last minute (their memory is not in use yet), and
 *       at the limits: the machine's memory, less the memory limits of the runs this runner has, less `reserveMb` for
 *         this run and each claim in flight. A run grows for twenty minutes; counted only by what it used at the
 *         start, three 6 GB runs on a machine with room for two ran into each other later.
 * A machine with nothing of ours running or starting always takes one, so a node busy with other work still makes
 * progress. The dot's review of #232 (12-18): without counting claims in flight, 32 workers saw "nothing running" at
 * once and all claimed; `starting` is reserved before the claim, so only one passes that shortcut.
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

function memTotalMb(read = () => fs.readFileSync('/proc/meminfo', 'utf8')) {
    try {
        const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(read());
        if (m) return Math.floor(Number(m[1]) / 1024);
    } catch { /* not Linux: fall through */ }
    return Math.floor(os.totalmem() / 1048576);
}

/**
 * @param {{ active: number, starting?: number, recent?: number, activeMb?: number, maxLoad: number, minFreeMb: number, reserveMb?: number, cpusPerRun?: number }} want
 *   active: runs going; starting: claims in flight; recent: runs started in the last minute (active ones included);
 *   activeMb: the sum of the memory limits of the runs going (unset: not counted)
 * @param {{ load?: number, freeMb?: number, totalMb?: number }} [now] measured values (tests pass them; the runner measures)
 * @returns {{ ok: boolean, why: string }}
 */
/**
 * The CPU pressure (PSI "some" avg10, percent) of a cgroup the runner shares a machine with (12-18: ov-hil1 is the
 * production box; its services wait for CPU while CI runs, and the one-minute load is only a stand-in for that).
 * null when it cannot be read (no cgroup v2, a name that does not exist).
 */
function cgroupPressure(name, read = (f) => fs.readFileSync(f, 'utf8')) {
    if (!name || !/^[A-Za-z0-9@._/-]+$/.test(name) || name.includes('..')) return null;
    try {
        // A complete "some" line, and a finite percent in 0-100 (the dot's review of #239: nothing partial counts).
        const m = /^some avg10=(\d+(?:\.\d+)?) avg60=\d+(?:\.\d+)? avg300=\d+(?:\.\d+)? total=\d+$/m.exec(read(`/sys/fs/cgroup/${name}/cpu.pressure`));
        const v = m ? Number(m[1]) : NaN;
        return Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
    } catch { return null; }
}

function room(want, now = {}) {
    // A guarded cgroup (production) waiting for CPU stops every claim, even the first: it comes before our runs.
    let guardUnknown = false;
    if (want.guardCgroup && want.maxGuardPressure > 0) {
        const p = now.guardPressure !== undefined ? now.guardPressure : cgroupPressure(want.guardCgroup);
        if (p == null) guardUnknown = true;
        else if (p >= want.maxGuardPressure) return { ok: false, why: `${want.guardCgroup} CPU pressure ${p}% ≥ ${want.maxGuardPressure}%` };
    }
    const unknown = guardUnknown ? `; ${want.guardCgroup} CPU pressure unreadable` : '';
    const busy = (want.active || 0) + (want.starting || 0);
    // The idle shortcut trusts the guard; with the guard's reading missing, the load and memory checks still decide.
    if (!busy && !guardUnknown) return { ok: true, why: 'nothing of ours running' };
    const ramping = Math.max(want.recent || 0, want.starting || 0);
    const load = (now.load != null ? now.load : os.loadavg()[0]) + ramping * (want.cpusPerRun || 4);
    const freeMb = now.freeMb != null ? now.freeMb : memAvailableMb();
    if (load >= want.maxLoad) return { ok: false, why: `load ${load.toFixed(1)} (with ${ramping} starting) ≥ ${want.maxLoad}${unknown}` };
    const need = want.minFreeMb + (want.reserveMb || 0) * (1 + ramping);
    if (freeMb < need) return { ok: false, why: `${freeMb} MB free < ${need} MB${unknown}` };
    if (want.activeMb != null) {
        const totalMb = now.totalMb != null ? now.totalMb : memTotalMb();
        const limits = want.activeMb + (want.reserveMb || 0) * (1 + (want.starting || 0));
        if (limits + want.minFreeMb > totalMb) {
            return { ok: false, why: `run limits ${want.activeMb} MB + ${limits - want.activeMb} MB starting + ${want.minFreeMb} MB free > ${totalMb} MB${unknown}` };
        }
    }
    return { ok: true, why: `load ${load.toFixed(1)}, ${freeMb} MB free${unknown}` };
}

module.exports = { room, memAvailableMb, memTotalMb, cgroupPressure };
