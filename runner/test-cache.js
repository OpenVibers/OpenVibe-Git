'use strict';
/**
 * Where a run keeps its test results (12-18, the owner: "add caching and other speed optimizations"). openvibe-shared's
 * test-runner skips a test file that passed before when nothing it read has changed (OV_TEST_CACHE_DIR). The runner
 * gives it one folder per repository and branch:
 *   <root>/<repo>/main            the default branch: a full run that records (OV_TEST_CACHE=record)
 *   <root>/<repo>/b/<branch>      a branch: starts as a copy of main's, then reads and adds to its own
 * Branches never share a folder, so one branch's results never stand in for another's. A branch folder not used for
 * 7 days is removed.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 7;
const safe = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 120) || '_';

function createTestCache({ root, log = () => {} }) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    let swept = 0;
    const sweep = () => {
        if (Date.now() - swept < 3600_000) return;
        swept = Date.now();
        const cut = Date.now() - KEEP_DAYS * 86400_000;
        for (const repo of fs.readdirSync(root)) {
            const b = path.join(root, repo, 'b');
            let names = [];
            try { names = fs.readdirSync(b); } catch { continue; }
            for (const n of names) {
                try { if (fs.statSync(path.join(b, n)).mtimeMs < cut) fs.rmSync(path.join(b, n), { recursive: true, force: true }); } catch { /* gone */ }
            }
        }
    };
    return {
        /** The folder for this repository and branch (null branch = the default branch), made and seeded as needed. */
        dirFor(fullName, branch) {
            if (!fullName) return null;
            try {
                sweep();
                const repoDir = path.join(root, safe(fullName));
                const main = path.join(repoDir, 'main');
                fs.mkdirSync(main, { recursive: true, mode: 0o700 });
                if (!branch) return main;
                const dir = path.join(repoDir, 'b', safe(branch));
                if (!fs.existsSync(dir)) {
                    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
                    fs.cpSync(main, dir, { recursive: true });
                }
                const now = new Date();
                fs.utimesSync(dir, now, now);
                return dir;
            } catch (err) {
                log(`[git-ci-runner] test cache off for this run: ${err.message}`);
                return null;
            }
        },
    };
}

module.exports = { createTestCache, safe };
