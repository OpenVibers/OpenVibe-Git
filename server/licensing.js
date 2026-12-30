'use strict';

/**
 * The licence and contribution files of the first-party repositories, read from the forge's own copy of each one now
 * (plan 297). The 12-06 audit of 37 cached default branches found 7 without a root licence, none with a top-level
 * REUSE marker and one with CONTRIBUTING.md; that was an inventory, not a check of today's repositories. This is the
 * check: GET /api/v1/official/licensing lists every public official repository with what its default branch holds at
 * the root, and the totals.
 *
 * Only the root folder counts, as in the audit: a licence (LICENSE, LICENCE, COPYING, UNLICENSE, with or without an
 * extension or a suffix such as LICENSE-MIT), the REUSE markers (REUSE.toml, the .reuse folder, the LICENSES folder)
 * and CONTRIBUTING.
 *
 * A repository that could not be read is never counted as missing a file: one whose default branch has no commit
 * here is `no_branch`, one whose read failed is `unreadable`, and both are left out of the "without" totals and named
 * in `not_checked`. A failed listing of the repositories themselves is an error, never an empty report.
 *
 * The answer is kept five minutes and one run serves callers that ask at the same time. Each answer is filtered by
 * the official, public list as it is when it is served, so a repository made private since the run is not shown.
 */

// LICENSE, LICENSE.md, LICENSE-MIT, COPYING.LESSER; not license-checker.js: a suffix is an extension or upper case.
function isLicenseFile(name) {
    const m = /^(licen[cs]e|copying|unlicense)(.*)$/i.exec(name);
    if (!m) return false;
    const rest = m[2];
    return rest === '' || /^\.(md|markdown|txt|rst|adoc)$/i.test(rest) || /^[-.][A-Z0-9][A-Z0-9.+-]*?(\.(md|markdown|txt))?$/.test(rest);
}
const CONTRIBUTING_FILE = /^contributing(\.(md|markdown|rst|txt|adoc))?$/i;
const REUSE_MARKERS = [
    { name: 'REUSE.toml', type: 'blob' },
    { name: '.reuse', type: 'tree' },
    { name: 'LICENSES', type: 'tree' },
];

const KEEP_MS = 5 * 60_000;
const CONCURRENCY = 4;

/** What a root folder's entries hold: the licence files, REUSE markers and contribution guides by name. */
function rootMarkers(entries) {
    const files = (entries || []).filter((e) => e && e.type === 'blob');
    return {
        license: files.filter((e) => isLicenseFile(e.name)).map((e) => e.name).sort(),
        reuse: REUSE_MARKERS.filter((m) => (entries || []).some((e) => e && e.name === m.name && e.type === m.type)).map((m) => m.name),
        contributing: files.filter((e) => CONTRIBUTING_FILE.test(e.name)).map((e) => e.name).sort(),
    };
}

function createLicensing({ repos, git, log = console, now = () => Date.now(), keepMs = KEEP_MS }) {
    let kept = null;       // { at, rows }
    let running = null;    // the run in flight, shared by callers that ask at the same time

    async function checkOne(repo) {
        const [owner, name] = String(repo.full_name).split('/');
        const branch = repo.default_branch || 'main';
        const base = { full_name: repo.full_name, html_url: repo.html_url, default_branch: branch };
        let tree;
        try {
            tree = await git.readTree(owner, name, branch, '', { withLastCommit: false, limit: 5000 });
        } catch (err) {
            log.warn(`[OpenVibe.Git] licensing: ${repo.full_name} could not be read: ${err && err.message}`);
            return { ...base, state: 'unreadable', commit: null };
        }
        if (!tree) return { ...base, state: 'no_branch', commit: null };
        return { ...base, state: 'checked', commit: tree.commit, ...rootMarkers(tree.entries) };
    }

    async function run() {
        const list = await repos.official();
        const rows = new Array(list.length);
        let next = 0;
        const worker = async () => {
            while (next < list.length) {
                const i = next++;
                rows[i] = await checkOne(list[i]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker));
        return { at: now(), rows };
    }

    async function fresh() {
        if (kept && now() - kept.at < keepMs) return kept;
        if (!running) {
            running = run().then((out) => { kept = out; return out; }).finally(() => { running = null; });
        }
        return running;
    }

    /** The report: every public official repository's root markers and the totals. Throws when the list fails. */
    async function report() {
        const [out, current] = await Promise.all([fresh(), repos.official()]);
        const shown = new Set(current.map((r) => r.full_name));
        const repositories = out.rows.filter((r) => shown.has(r.full_name));
        const checked = repositories.filter((r) => r.state === 'checked');
        return {
            checked_at: new Date(out.at).toISOString(),
            totals: {
                repositories: repositories.length,
                checked: checked.length,
                not_checked: repositories.length - checked.length,
                without_license: checked.filter((r) => !r.license.length).length,
                with_reuse: checked.filter((r) => r.reuse.length).length,
                with_contributing: checked.filter((r) => r.contributing.length).length,
            },
            without_license: checked.filter((r) => !r.license.length).map((r) => r.full_name),
            without_contributing: checked.filter((r) => !r.contributing.length).map((r) => r.full_name),
            not_checked: repositories.filter((r) => r.state !== 'checked').map((r) => ({ full_name: r.full_name, state: r.state })),
            repositories,
        };
    }

    return { report, rootMarkers };
}

module.exports = { createLicensing, rootMarkers };
