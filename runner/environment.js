'use strict';

/**
 * Where a run really ran (12-23, plan 296). A forge verdict can only stand in for GitHub's, or for production, when it
 * says what it ran on: the shared node is Ubuntu 26.04 with ffmpeg 8 like production, GitHub's runner is 24.04 with
 * ffmpeg 6, and Media's node red was a real production bug. So each run sends, with its verdict:
 *
 * - what the runner itself knows: the sandbox engine, the image, and the sha256 of every lockfile in the checkout as
 *   it was cloned (before the install could change one);
 * - with `probeEnvironment` on (off by default), what the sandbox says from inside: the OS, kernel, CPU, Node, npm,
 *   pnpm, ffmpeg and Chrome. The probe runs in its own test-phase sandbox (no network) before the install, with the
 *   sandbox's fixed PATH, so nothing the checkout commits or installs is what gets reported.
 *
 * Every value is plain short text; a tool that is not there is `none`, one the probe could not read is missing, and a
 * probe that failed says `failed` rather than looking like an empty machine.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const KEYS = ['os', 'kernel', 'arch', 'node', 'npm', 'pnpm', 'ffmpeg', 'chrome'];
const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;

// Printed lines are `ov-env:<key>=<value>`, so podman's own warnings on the same stream are never read as a value.
const PROBE_SCRIPT = `#!/bin/sh
say() { printf 'ov-env:%s=%s\\n' "$1" "$2"; }
one() { "$@" 2>/dev/null | head -n 1; }
tool() { k=$1; shift; if command -v "$1" >/dev/null 2>&1; then say "$k" "$(one "$@")"; else say "$k" none; fi; }
say os "$( (. /etc/os-release && printf '%s' "$PRETTY_NAME") 2>/dev/null )"
say kernel "$(uname -r 2>/dev/null)"
say arch "$(uname -m 2>/dev/null)"
tool node node --version
tool npm npm --version
tool pnpm pnpm --version
tool ffmpeg ffmpeg -hide_banner -version
if command -v google-chrome >/dev/null 2>&1; then say chrome "$(one google-chrome --version)";
elif [ -x /opt/google/chrome/chrome ]; then say chrome "$(one /opt/google/chrome/chrome --version)";
else say chrome none; fi
echo ov-env:done=1
`;

/** One value as the page shows it: printable, one line, at most 120 characters; anything else is no value. */
function cleanValue(value) {
    const s = String(value == null ? '' : value).replace(/[^\x20-\x7e]/g, '').trim().slice(0, 120);
    return s || null;
}

/** The probe's output, read: known keys only. Output without the closing line is a failed probe. */
function parseProbe(output) {
    const found = {};
    let done = false;
    for (const line of String(output || '').split('\n')) {
        const m = /^ov-env:([a-z]+)=(.*)$/.exec(line.trim());
        if (!m) continue;
        if (m[1] === 'done') { done = true; continue; }
        if (KEYS.includes(m[1]) && !(m[1] in found)) {
            const value = cleanValue(m[1] === 'ffmpeg' ? m[2].replace(/^ffmpeg version\s+/, '').split(/\s+Copyright/)[0] : m[2]);
            if (value) found[m[1]] = value;
        }
    }
    return done ? { probe: 'ok', ...found } : { probe: 'failed' };
}

/** The sha256 of each lockfile the checkout holds. A link or an oversized file is named but not read. */
function lockfileHashes(dir, paths) {
    return paths.slice(0, 20).map((rel) => {
        const file = path.join(dir, rel);
        let sha256 = null;
        try {
            const st = fs.lstatSync(file);
            if (st.isFile() && st.size <= MAX_LOCKFILE_BYTES) sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
        } catch { /* gone: no hash */ }
        return { path: String(rel).slice(0, 200), sha256 };
    });
}

module.exports = { PROBE_SCRIPT, KEYS, parseProbe, lockfileHashes, cleanValue };
