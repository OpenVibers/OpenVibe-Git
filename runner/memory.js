'use strict';

/**
 * What a run's memory limit did, read from its systemd scope's cgroup (2026-12-28: five of five OpenVibe.Live runs
 * ended "exit null" 11 to 13 minutes in, because one Chrome over the limit made systemd stop the whole scope).
 *
 * The scope runs with OOMPolicy=continue (runner/sandbox.js), so the kernel kills only the process that went over and
 * the run goes on. This module says how often that happened (oom_kill in memory.events, descendants included), the
 * peak (memory.peak, else the highest memory.current seen) and the limit, so the description and the end of the log
 * name it. The scope is collected the moment its last process ends, so the cgroup is read while the phase runs.
 */
const fs = require('node:fs');

const readText = (file) => fs.readFileSync(file, 'utf8');

/** The cgroup v2 folder of a process ("0::/user.slice/…/ov-ci-x.scope" in /proc/<pid>/cgroup), or null. */
function cgroupOf(pid, read = readText) {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
        const m = /^0::(\/[^\s]*)$/m.exec(read(`/proc/${pid}/cgroup`));
        return m && !m[1].includes('..') ? `/sys/fs/cgroup${m[1] === '/' ? '' : m[1]}` : null;
    } catch { return null; }
}

/** One reading: { oomKills, peakBytes }, each null when the file cannot be read. */
function readMemory(dir, read = readText) {
    const out = { oomKills: null, peakBytes: null };
    try {
        const m = /^oom_kill (\d+)$/m.exec(read(`${dir}/memory.events`));
        if (m) out.oomKills = Number(m[1]);
    } catch { /* gone */ }
    for (const file of ['memory.peak', 'memory.current']) {
        try {
            const n = Number(String(read(`${dir}/${file}`)).trim());
            if (Number.isFinite(n) && n >= 0) { out.peakBytes = n; break; }
        } catch { /* older kernel (no memory.peak) or gone */ }
    }
    return out;
}

/**
 * Watch the scope `unit` that process `pid` moves into (systemd-run --scope moves itself, then execs bwrap). stop()
 * reads once more and returns { oomKills, peakBytes }, or null when the scope was never seen.
 */
function watchScope({ pid, unit, intervalMs = 1000, read = readText }) {
    let dir = null;
    let seen = null;
    const tick = () => {
        if (!dir) {
            const found = cgroupOf(pid, read);
            if (found && found.endsWith(`/${unit}`)) dir = found;
        }
        if (!dir) return;
        const now = readMemory(dir, read);
        if (now.oomKills == null && now.peakBytes == null) return;
        seen = seen || { oomKills: 0, peakBytes: 0 };
        seen.oomKills = Math.max(seen.oomKills, now.oomKills || 0);
        seen.peakBytes = Math.max(seen.peakBytes, now.peakBytes || 0);
    };
    tick();
    const timer = setInterval(tick, intervalMs);
    if (timer.unref) timer.unref();
    return {
        stop() {
            clearInterval(timer);
            tick();
            return seen ? { ...seen } : null;
        },
    };
}

const gb = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 'es'}`;

/** "peak 5.9 GB of 6.0 GB; the limit ended 1 process" (none when nothing went over). */
function memoryWords(mem, limitMb) {
    if (!mem) return '';
    const kills = mem.oomKills > 0 ? `the limit ended ${plural(mem.oomKills, 'process')}` : 'the limit ended nothing';
    return `peak ${gb(mem.peakBytes)} of ${gb(Number(limitMb) * 1024 ** 2)}; ${kills}`;
}

/**
 * How a phase ended, in words: "exit 1", or for a phase ended by a signal "stopped: time limit" / "stopped: memory
 * limit" (never "exit null"). A signal with no time limit reached counts as the memory limit when the limit ended a
 * process or the peak reached it (the last reading can miss the final kill: the scope is gone by then).
 */
function endWords(res, mem, limitMb) {
    if (res.timedOut) return 'stopped: time limit';
    if (res.code != null) return `exit ${res.code}`;
    const full = mem && Number(limitMb) > 0 && mem.peakBytes >= Number(limitMb) * 1024 ** 2 * 0.95;
    if (mem && (mem.oomKills > 0 || full)) return 'stopped: memory limit';
    return `stopped: ${res.signal ? `signal ${res.signal}` : 'no exit code'}`;
}

module.exports = { cgroupOf, readMemory, watchScope, memoryWords, endWords };
