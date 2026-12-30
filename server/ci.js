'use strict';

/**
 * Forge CI: the queue of runs the workstation runner executes, and the member rule that decides whether a push
 * may start one.
 *
 * A run exists only for a push to a branch of an official (OpenVibers) repository, made by a person GitHub says
 * may push there — the push event's own pusher, checked against the repository's collaborators (10 minutes of
 * cache) and always against the owning account. A fork, a pull request from a fork, a tag, a bot and a non-member
 * are skipped; those keep GitHub Actions. One run per branch is live: a newer push supersedes the queued or
 * running one, and the runner sees that on its heartbeat and stops.
 *
 * The verdict is copied into git_commit_statuses as `forge/test` (the same intake the GitHub check-runs use), and
 * the log lives on the run so the forge can show it.
 */
const STATES = Object.freeze(['queued', 'running', 'success', 'failure', 'error', 'timed_out', 'superseded']);
const FINAL = new Set(['success', 'failure', 'error', 'timed_out']);
const SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,255}$/;
const MAX_LOG = 4 * 1024 * 1024;
const CONTEXT = 'forge/test';

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });
const text = (value, max) => String(value == null ? '' : value).slice(0, max);

function cleanSha(sha) {
    const value = String(sha || '').toLowerCase();
    if (!SHA_RE.test(value)) throw fail(422, 'ci.sha_invalid', 'A run names the full commit id.');
    return value;
}

function cleanBranch(branch) {
    const value = String(branch || '');
    if (!BRANCH_RE.test(value) || value.includes('..') || value.startsWith('-') || value.endsWith('/') || value.endsWith('.lock')) {
        throw fail(422, 'ci.branch_invalid', 'A branch is 1–255 letters, digits, dots, dashes, underscores or slashes.');
    }
    return value;
}

function cleanCommand(value, fallback, code) {
    const command = String(value == null || value === '' ? fallback : value).trim();
    if (!command || command.length > 2000 || /[\u0000\r]/.test(command)) throw fail(422, code, 'A command is 1–2000 characters on one logical line.');
    return command;
}

function intBetween(value, fallback, min, max, code) {
    const n = value == null || value === '' ? fallback : parseInt(value, 10);
    if (!Number.isFinite(n) || n < min || n > max) throw fail(422, code, `The value is ${min}–${max}.`);
    return n;
}

// Where a run ran (runner/environment.js), as the runner reported it: known keys only, short plain text, at most 20
// lockfiles. Anything else is dropped; nothing a runner sends is stored as it came.
const ENV_TEXT = ['os', 'kernel', 'arch', 'node', 'npm', 'pnpm', 'ffmpeg', 'chrome', 'image'];
const envText = (value, max = 120) => {
    const s = typeof value === 'string' ? value.replace(/[^\x20-\x7e]/g, '').trim().slice(0, max) : '';
    return s || null;
};

function cleanEnvironment(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const out = {};
    if (['podman', 'bwrap'].includes(value.engine)) out.engine = value.engine;
    for (const key of ENV_TEXT) {
        const v = envText(value[key], key === 'image' ? 200 : 120);
        if (v) out[key] = v;
    }
    out.probe = ['ok', 'failed', 'off'].includes(value.probe) ? value.probe : 'off';
    if (Array.isArray(value.lockfiles)) {
        out.lockfiles = value.lockfiles.slice(0, 20).map((f) => ({
            path: envText(f && f.path, 200),
            sha256: f && typeof f.sha256 === 'string' && /^[0-9a-f]{64}$/.test(f.sha256) ? f.sha256 : null,
        })).filter((f) => f.path && !f.path.includes('..') && !f.path.startsWith('/'));
    }
    return out;
}

function readEnvironment(textValue) {
    if (!textValue) return null;
    try { return cleanEnvironment(JSON.parse(textValue)); } catch { return null; }
}

function rowToRun(row, { baseUrl = '', owner = null, name = null, log = false } = {}) {
    if (!row) return null;
    const full = owner && name ? `${owner}/${name}` : null;
    return {
        id: row.id,
        repo: full,
        sha: row.sha,
        branch: row.branch,
        pusher: row.pusher || null,
        source: row.source,
        state: row.state,
        description: row.description || '',
        exit_code: row.exit_code == null ? null : Number(row.exit_code),
        log_bytes: Number(row.log_bytes) || 0,
        runner: row.runner || null,
        started_at: row.started_at || null,
        finished_at: row.finished_at || null,
        duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
        created_at: row.created_at,
        first_at: row.first_at || null,
        // A row read without the column (the board's short list) says nothing, rather than "not recorded".
        ...('environment' in row ? { environment: readEnvironment(row.environment) } : {}),
        url: full ? `${String(baseUrl).replace(/\/+$/, '')}/${full}/ci/${row.id}` : null,
        ...(log ? { log: row.log || '' } : {}),
    };
}

function createCi({ config, store, checks, git, github, repos, log = console, clock = null }) {
    const settings = config.ci;
    const now = clock && clock.now ? () => clock.now() : () => store.now();
    const members = new Map();   // `${full}|${login}` → { at, value }
    let timer = null;

    const base = () => String(config.baseUrl || '').replace(/\/+$/, '');
    const runUrl = (row, id) => `${base()}/${row.owner_username}/${row.name}/ci/${id}`;
    const fullName = (row) => `${row.owner_username}/${row.name}`;

    async function settingsFor(repoId) {
        return await store.maybe('SELECT * FROM git_ci_repos WHERE repo_id = ?', [repoId]);
    }

    async function enabledFor(row) {
        if (!row || !row.official) return null;
        const conf = await settingsFor(row.id);
        return conf && conf.enabled ? conf : null;
    }

    /** A GitHub login may push to this repository: the owning account, a configured member, or a collaborator. */
    async function member({ full, login, owner = settings.org }) {
        const who = String(login || '').trim();
        if (!who) return { ok: false, why: 'no pusher' };
        const key = `${String(full).toLowerCase()}|${who.toLowerCase()}`;
        const hit = members.get(key);
        if (hit && now() - hit.at < settings.membershipCacheMs) return hit.value;
        let value;
        if (who.toLowerCase() === String(owner || '').toLowerCase()) {
            value = { ok: true, why: 'owner' };
        } else if (settings.members.includes(who.toLowerCase())) {
            value = { ok: true, why: 'member' };
        } else {
            try {
                const permission = await github.permission(full, who);
                value = { ok: ['admin', 'maintain', 'write'].includes(permission), why: permission || 'none' };
            } catch (err) {
                // Never run because GitHub could not answer: deny, and retry after a minute, not ten.
                const valueNow = { ok: false, why: `github:${err.status || 'unavailable'}` };
                members.set(key, { at: now() - settings.membershipCacheMs + 60_000, value: valueNow });
                log.warn(`[OpenVibe.Git] CI member check ${full} ${who}: ${text(err.message, 200)}`);
                return valueNow;
            }
        }
        members.set(key, { at: now(), value });
        return value;
    }

    /** Insert a run, superseding the repository's queued or running one first. */
    async function enqueue(row, { sha, branch, pusher = null, source = 'github', force = false } = {}) {
        const conf = await enabledFor(row);
        if (!conf) return { skipped: 'not-enabled' };
        const clean = cleanSha(sha);
        const ref = cleanBranch(branch);
        const live = await store.maybe("SELECT * FROM git_ci_runs WHERE repo_id = ? AND branch = ? AND state IN ('queued', 'running')", [row.id, ref]);
        if (!force && live && live.sha === clean && live.branch === ref) {
            return { skipped: 'duplicate', run: rowToRun(live, { baseUrl: base(), owner: row.owner_username, name: row.name }) };
        }
        const id = store.newId('cir');
        // The same files as a run that already passed (a pull request merged onto an unmoved main, a branch made from a
        // tested commit): that verdict answers this push, and the runner tests something new instead. A manual run
        // (force) always runs.
        const tree = git && git.resolveTree ? await git.resolveTree(row.owner_username, row.name, clean).catch(() => null) : null;
        const same = tree && !force
            ? await store.maybe("SELECT * FROM git_ci_runs WHERE repo_id = ? AND tree = ? AND state = 'success' ORDER BY finished_at DESC LIMIT 1", [row.id, tree])
            : null;
        await store.execute(
            "UPDATE git_ci_runs SET state = 'superseded', description = ?, finished_at = now(), updated_at = now() WHERE repo_id = ? AND branch = ? AND state IN ('queued', 'running')",
            [`Superseded by ${clean.slice(0, 12)}`, row.id, ref],
        );
        if (same) {
            const description = text(`Same files as ${same.sha.slice(0, 12)} (${same.branch}), which passed: ${same.description || 'passed'}`, 1000);
            await store.execute(
                `INSERT INTO git_ci_runs (id, repo_id, sha, branch, pusher, source, state, description, runner, started_at, finished_at, duration_ms, tree, exit_code, environment)
                 VALUES (?, ?, ?, ?, ?, ?, 'success', ?, 'forge (same files)', now(), now(), 0, ?, 0, ?)`,
                // The run that tested these files is the evidence: where it ran comes along.
                [id, row.id, clean, ref, pusher ? text(pusher, 200) : null, text(source, 20), description, tree, same.environment || null],
            );
            await checks.recordIfChanged(row.id, clean, {
                context: settings.context || CONTEXT, state: 'success', description: text(`Same files as ${same.sha.slice(0, 12)}, which passed`, 140), target_url: runUrl(row, id),
            }, 'svc:forge-runner').catch((err) => log.warn('[OpenVibe.Git] CI same-tree status:', err.message));
            const done = await store.maybe('SELECT * FROM git_ci_runs WHERE id = ?', [id]);
            return { run: rowToRun(done, { baseUrl: base(), owner: row.owner_username, name: row.name }), same_as: same.id };
        }
        try {
            await store.execute(
                `INSERT INTO git_ci_runs (id, repo_id, sha, branch, pusher, source, state, description, tree)
                 VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
                [id, row.id, clean, ref, pusher ? text(pusher, 200) : null, text(source, 20), 'Queued on the forge runner', tree],
            );
        } catch (err) {
            if (/duplicate key|unique/i.test(String(err.message))) {
                const current = await store.maybe("SELECT * FROM git_ci_runs WHERE repo_id = ? AND branch = ? AND state IN ('queued', 'running')", [row.id, ref]);
                return { skipped: 'duplicate', run: rowToRun(current, { baseUrl: base(), owner: row.owner_username, name: row.name }) };
            }
            throw err;
        }
        const run = await store.maybe('SELECT * FROM git_ci_runs WHERE id = ?', [id]);
        await checks.recordIfChanged(row.id, clean, {
            context: settings.context || CONTEXT, state: 'pending', description: 'Queued on the forge runner', target_url: runUrl(row, id),
        }, 'svc:forge-runner').catch((err) => log.warn('[OpenVibe.Git] CI pending status:', err.message));
        return { run: rowToRun(run, { baseUrl: base(), owner: row.owner_username, name: row.name }) };
    }

    /**
     * A GitHub push webhook. Runs only a branch push to the official repository that this mirror follows, by a
     * login GitHub says may push there. Everything else (fork, tag, deletion, PR, non-member, bot) is skipped.
     */
    async function onGithubPush(row, payload) {
        if (!settings.enabled) return { skipped: 'off' };
        if (!row || !row.official || !row.github_full_name) return { skipped: 'not-official' };
        const repo = (payload && payload.repository) || {};
        const full = String(repo.full_name || '');
        if (!full || full.toLowerCase() !== String(row.github_full_name).toLowerCase()) return { skipped: 'not-this-repository' };
        if (repo.fork) return { skipped: 'fork' };
        const owner = full.split('/')[0];
        if (owner.toLowerCase() !== settings.org.toLowerCase()) return { skipped: 'not-the-network' };
        if (payload.deleted) return await onBranchDeleted(row, String(payload.ref || ''));
        const ref = String(payload.ref || '');
        if (!ref.startsWith('refs/heads/')) return { skipped: 'not-a-branch' };
        const after = String(payload.after || '');
        if (!SHA_RE.test(after.toLowerCase()) || /^0+$/.test(after)) return { skipped: 'no-commit' };
        const pusher = (payload.pusher && payload.pusher.name) || (payload.sender && payload.sender.login) || null;
        const who = await member({ full, login: pusher, owner });
        if (!who.ok) return { skipped: 'not-member', pusher, why: who.why };
        if (!(await enabledFor(row))) return { skipped: 'not-enabled' };
        const out = await enqueue(row, { sha: after, branch: ref.slice('refs/heads/'.length), pusher, source: 'github' });
        return { ...out, pusher, member: who.why };
    }

    /**
     * A branch deleted on GitHub (a pull request merged with --delete-branch, or closed): its queued or running run
     * tests something nobody will merge, so it stops, and its commit's status says it was not run (2026-11-19: a pin
     * round queued 60 runs on the shared node, and GitHub merged most of them before the forge reached them).
     */
    async function onBranchDeleted(row, ref) {
        if (!ref.startsWith('refs/heads/')) return { skipped: 'deleted' };
        const branch = cleanBranch(ref.slice('refs/heads/'.length));
        const stopped = await store.many(
            `UPDATE git_ci_runs SET state = 'superseded', description = 'Not run: the branch was deleted', finished_at = now(), updated_at = now()
             WHERE repo_id = ? AND branch = ? AND state IN ('queued', 'running') RETURNING id, sha`,
            [row.id, branch],
        );
        for (const run of stopped) {
            await checks.recordIfChanged(row.id, run.sha, {
                context: settings.context || CONTEXT, state: 'error', description: 'Not run: the branch was deleted', target_url: runUrl(row, run.id),
            }, 'svc:forge-runner').catch((err) => log.warn('[OpenVibe.Git] CI deleted-branch status:', err.message));
        }
        return { skipped: 'deleted', stopped: stopped.map((r) => r.id) };
    }

    /** A push that landed on the forge itself: only the network's own service tokens count as its members. */
    async function onForgePush(row, identity, { ref, sha, force = false } = {}) {
        if (!settings.enabled) return { skipped: 'off' };
        if (!row || !row.official) return { skipped: 'not-official' };
        if (!identity) return { skipped: 'no-identity' };
        if (identity.actor_type !== 'service' || !identity.scopes || !identity.scopes.has('git.repo.write')) {
            return { skipped: 'not-a-service' };
        }
        if (!String(ref || '').startsWith('refs/heads/')) return { skipped: 'not-a-branch' };
        if (!(await enabledFor(row))) return { skipped: 'not-enabled' };
        return await enqueue(row, { sha, branch: String(ref).slice('refs/heads/'.length), pusher: identity.subject || 'svc', source: 'forge', force });
    }

    /** The runner registers the repositories it is configured to test; only official ones are accepted. */
    async function registerRepos(list, actor = 'svc:forge-runner') {
        if (!Array.isArray(list) || !list.length || list.length > 100) throw fail(422, 'ci.repos_invalid', 'One to 100 repositories are registered.');
        const out = [];
        for (const item of list) {
            const full = String((item && (item.full_name || `${item.owner || ''}/${item.name || ''}`)) || '').trim();
            const [owner, name] = full.split('/');
            const row = owner && name ? await repos.getRow(owner.toLowerCase(), name.toLowerCase()) : null;
            if (!row || !row.official) throw fail(422, 'ci.repo_not_official', `Only an official repository can run on the forge: ${full || 'no name'}`);
            const body = {
                enabled: item.enabled !== false,
                install_command: cleanCommand(item.install_command, 'npm ci --no-audit --no-fund', 'ci.install_invalid'),
                test_command: cleanCommand(item.test_command, 'npm test', 'ci.test_invalid'),
                image: cleanCommand(item.image, 'docker.io/library/node:22-bookworm', 'ci.image_invalid'),
                timeout_seconds: intBetween(item.timeout_seconds, 1800, 30, 3600, 'ci.timeout_invalid'),
                cpus: intBetween(item.cpus, 4, 1, 8, 'ci.cpus_invalid'),
                memory_mb: intBetween(item.memory_mb, 6144, 512, 12288, 'ci.memory_invalid'),
            };
            if (body.image.length > 200) throw fail(422, 'ci.image_invalid', 'An image name is at most 200 characters.');
            await store.execute(
                `INSERT INTO git_ci_repos (repo_id, enabled, install_command, test_command, image, timeout_seconds, cpus, memory_mb, registered_by, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, now())
                 ON CONFLICT (repo_id) DO UPDATE SET enabled = EXCLUDED.enabled, install_command = EXCLUDED.install_command,
                     test_command = EXCLUDED.test_command, image = EXCLUDED.image, timeout_seconds = EXCLUDED.timeout_seconds,
                     cpus = EXCLUDED.cpus, memory_mb = EXCLUDED.memory_mb, registered_by = EXCLUDED.registered_by, updated_at = now()`,
                [row.id, body.enabled, body.install_command, body.test_command, body.image, body.timeout_seconds, body.cpus, body.memory_mb, actor],
            );
            out.push({ full_name: fullName(row), ...body });
        }
        return out;
    }

    /** Start the current head (or a named commit) by hand: an owner, or the runner for its own checks. */
    async function manual(row, { sha = null, branch = null, pusher = null } = {}, actor = 'manual') {
        if (!(await enabledFor(row))) throw fail(409, 'ci.not_enabled', 'CI is not enabled for this repository.');
        const ref = cleanBranch(branch || row.default_branch || 'main');
        const wanted = sha ? cleanSha(sha) : await git.resolveCommit(row.owner_username, row.name, ref);
        if (!wanted) throw fail(422, 'ci.commit_missing', 'That branch or commit is not in this repository.');
        const found = await git.resolveCommit(row.owner_username, row.name, wanted);
        if (!found || String(found).toLowerCase() !== wanted) throw fail(422, 'ci.commit_missing', 'That commit is not in this repository.');
        const out = await enqueue(row, { sha: wanted, branch: ref, pusher: pusher || settings.org, source: 'manual', force: true });
        return { ...out, actor };
    }

    /** The next queued run, marked running. One runner claims one run at a time. */
    async function claim(runner = 'forge-runner', only = null) {
        // 12-18: a runner may name the repositories it takes (a 2 GB node with no Chrome must not get Live's suite); none
        // named = any repository, as before.
        const names = Array.isArray(only) ? [...new Set(only.map((s) => String(s || '').trim().toLowerCase().slice(0, 200)).filter(Boolean))].slice(0, 300) : [];
        const row = await store.maybe(
            `WITH next AS (
                 SELECT r.id FROM git_ci_runs r JOIN git_repos g ON g.id = r.repo_id
                 WHERE r.state = 'queued'${names.length ? ` AND lower(g.owner_username || '/' || g.name) IN (${names.map(() => '?').join(', ')})` : ''}
                 -- A run moved to the front (moveFirst) is taken before every tier, in the order they were moved.
                 -- Libraries' PRs unblock downstream repos, so give them priority within the ordinary PR tier.
                 -- A healthy repo's pin jobs must not jump that tier; a red-main pin can be the repair and joins it.
                 -- Default-branch jobs stay last and FIFO across repos.
                 ORDER BY r.first_seq ASC NULLS LAST,
                          CASE
                              WHEN r.branch = COALESCE(g.default_branch, 'main') THEN 3
                              WHEN r.branch LIKE 'pin-bump/%' AND COALESCE((
                                  SELECT m.state FROM git_ci_runs m
                                  WHERE m.repo_id = r.repo_id AND m.branch = COALESCE(g.default_branch, 'main') AND m.state IN ('success', 'failure')
                                  ORDER BY m.created_at DESC LIMIT 1), 'success') <> 'failure' THEN 2
                              WHEN lower(g.name) IN ('openvibe.shared', 'openvibe.sdk', 'openvibe.contracts', 'openvibe.publishing') THEN 0
                              ELSE 1
                          END,
                          r.created_at ASC, r.id ASC
                 LIMIT 1 FOR UPDATE OF r SKIP LOCKED
             )
             UPDATE git_ci_runs r SET state = 'running', started_at = now(), runner = ?, updated_at = now()
             FROM next WHERE r.id = next.id RETURNING r.*`,
            [...names, text(runner, 100)],
        );
        if (!row) return null;
        const repo = await store.maybe('SELECT * FROM git_repos WHERE id = ?', [row.repo_id]);
        const conf = repo ? await settingsFor(repo.id) : null;
        if (!repo || !conf) {
            await finish(row.id, { state: 'error', description: 'The repository or its CI configuration disappeared' });
            return null;
        }
        return {
            run: rowToRun(row, { baseUrl: base(), owner: repo.owner_username, name: repo.name }),
            repo: {
                full_name: fullName(repo),
                clone_url: `${base()}/${repo.owner_username}/${repo.name}.git`,
                default_branch: repo.default_branch || 'main',
            },
            image: conf.image,
            command: { install: conf.install_command, test: conf.test_command },
            limits: { timeout_seconds: conf.timeout_seconds, cpus: conf.cpus, memory_mb: conf.memory_mb },
        };
    }

    async function runRow(id) {
        return await store.maybe('SELECT * FROM git_ci_runs WHERE id = ?', [text(id, 100)]);
    }

    async function repoOfRun(row) {
        return row ? await store.maybe('SELECT * FROM git_repos WHERE id = ?', [row.repo_id]) : null;
    }

    /** Whether a running run is still wanted (the runner asks every few seconds). */
    async function heartbeat(id) {
        const row = await runRow(id);
        if (!row) return { found: false, state: 'missing', superseded: true };
        return { found: true, state: row.state, superseded: row.state !== 'running' };
    }

    async function appendLog(id, chunk) {
        const row = await runRow(id);
        if (!row || row.state !== 'running') return { ok: false, state: row ? row.state : 'missing' };
        const piece = String(chunk == null ? '' : chunk);
        if (!piece) return { ok: true, log_bytes: Number(row.log_bytes) || 0 };
        let next = `${row.log || ''}${piece}`;
        if (next.length > MAX_LOG) next = `${next.slice(0, MAX_LOG)}\n[the rest of this log was too long to keep]\n`;
        const bytes = Buffer.byteLength(next, 'utf8');
        await store.execute('UPDATE git_ci_runs SET log = ?, log_bytes = ?, updated_at = now() WHERE id = ?', [next, bytes, id]);
        return { ok: true, log_bytes: bytes, truncated: next.length >= MAX_LOG };
    }

    /** The runner's verdict. A superseded run keeps the newer run's status; it is never overwritten. */
    async function finish(id, { state, description = '', exit_code = null, duration_ms = null, environment = null } = {}) {
        const row = await runRow(id);
        if (!row) return { ok: false, state: 'missing' };
        if (row.state !== 'running') return { ok: false, state: row.state };
        if (!FINAL.has(state)) throw fail(422, 'ci.state_invalid', 'A final state is success, failure, error or timed_out.');
        const repo = await repoOfRun(row);
        const started = row.started_at ? Date.parse(row.started_at) : now();
        const elapsed = duration_ms == null ? Math.max(0, now() - started) : Math.max(0, Number(duration_ms) || 0);
        const word = state === 'timed_out' ? 'timed out' : state;
        const line = text(description, 1024) || `Forge runner ${word} in ${Math.round(elapsed / 1000)}s`;
        const ranOn = cleanEnvironment(environment);
        const ranOnText = ranOn ? JSON.stringify(ranOn) : null;
        await store.execute(
            `UPDATE git_ci_runs SET state = ?, description = ?, exit_code = ?, duration_ms = ?, environment = ?, finished_at = now(), updated_at = now()
             WHERE id = ? AND state = 'running'`,
            [state, line, exit_code == null ? null : Number(exit_code), elapsed, ranOnText, id],
        );
        const checkState = state === 'success' ? 'success' : state === 'error' ? 'error' : 'failure';
        if (repo) {
            await checks.recordIfChanged(repo.id, row.sha, {
                context: settings.context || CONTEXT, state: checkState, description: line, target_url: runUrl(repo, id),
            }, 'svc:forge-runner').catch((err) => log.warn('[OpenVibe.Git] CI status:', err.message));
        }
        return { ok: true, run: rowToRun({ ...row, state, description: line, exit_code, duration_ms: elapsed, environment: ranOnText, finished_at: new Date(now()).toISOString() }, { baseUrl: base(), owner: repo && repo.owner_username, name: repo && repo.name }) };
    }

    /** Fail a run whose runner disappeared: one left running past its own limit plus a minute cannot still be alive. */
    async function reap() {
        const rows = await store.many(
            `SELECT r.*, c.timeout_seconds FROM git_ci_runs r JOIN git_ci_repos c ON c.repo_id = r.repo_id
             WHERE r.state = 'running'`,
        );
        const out = [];
        for (const row of rows) {
            const started = row.started_at ? Date.parse(row.started_at) : 0;
            if (!started || now() - started < (Number(row.timeout_seconds) || 1800) * 1000 + 60_000) continue;
            const minutes = Math.round((Number(row.timeout_seconds) || 1800) / 60);
            out.push(await finish(row.id, { state: 'timed_out', description: `The runner stopped answering; timed out after ${minutes} minutes` }));
        }
        return out;
    }

    async function runsFor(row, { limit = 30 } = {}) {
        const rows = await store.many('SELECT * FROM git_ci_runs WHERE repo_id = ? ORDER BY created_at DESC LIMIT ?', [row.id, Math.max(1, Math.min(100, Number(limit) || 30))]);
        return rows.map((r) => rowToRun(r, { baseUrl: base(), owner: row.owner_username, name: row.name }));
    }

    /**
     * Every public repository's runs in one place (/ci, 2026-11-19): what runs now and on which runner, the queue, the
     * latest verdicts and the last day's numbers (runs, passed, median time, installs that came from the cache).
     */
    async function board({ limit = 60 } = {}) {
        const n = Math.max(1, Math.min(200, Number(limit) || 60));
        const cols = 'r.id, r.repo_id, r.sha, r.branch, r.pusher, r.source, r.state, r.description, r.exit_code, r.log_bytes, r.runner, r.started_at, r.finished_at, r.duration_ms, r.created_at, r.first_at, g.owner_username, g.name';
        // Read apart, so that a long queue never pushes a running run off the page.
        const active = (state, order) => store.many(
            `SELECT ${cols} FROM git_ci_runs r JOIN git_repos g ON g.id = r.repo_id
             WHERE r.state = ? AND g.visibility = 'public' ORDER BY ${order} LIMIT 200`, [state],
        );
        const running = await active('running', 'r.started_at ASC, r.id ASC');
        const queued = await active('queued', 'r.first_seq ASC NULLS LAST, r.created_at ASC, r.id ASC');
        const recent = await store.many(
            `SELECT ${cols} FROM git_ci_runs r JOIN git_repos g ON g.id = r.repo_id
             WHERE r.state NOT IN ('queued', 'running') AND g.visibility = 'public' ORDER BY COALESCE(r.finished_at, r.created_at) DESC LIMIT ?`, [n],
        );
        const day = await store.many(
            `SELECT r.state, r.duration_ms, r.description FROM git_ci_runs r JOIN git_repos g ON g.id = r.repo_id
             WHERE r.created_at > now() - interval '1 day' AND g.visibility = 'public' AND r.state NOT IN ('queued', 'running', 'superseded')`, [],
        );
        const map = (row) => rowToRun(row, { baseUrl: base(), owner: row.owner_username, name: row.name });
        const verdicts = day.filter((r) => ['success', 'failure', 'timed_out'].includes(r.state));
        const passed = verdicts.filter((r) => r.state === 'success');
        const times = passed.map((r) => Number(r.duration_ms)).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
        const installed = day.filter((r) => /\(install /.test(r.description || ''));
        return {
            running: running.map(map),
            queued: queued.map(map),
            recent: recent.map(map),
            day: {
                runs: day.length,
                verdicts: verdicts.length,
                passed: passed.length,
                median_ms: times.length ? times[Math.floor(times.length / 2)] : null,
                from_cache: installed.filter((r) => /from the cache/.test(r.description || '')).length,
                installs: installed.length,
            },
        };
    }

    /** Keep the compare and transition in one statement so a runner that won the claim keeps the run. */
    async function skipQueued(repo, id, { branch, sha, reason }) {
        const ref = cleanBranch(branch);
        if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw fail(422, 'ci.sha_invalid', 'Supply the full commit SHA.');
        const why = typeof reason === 'string' ? reason.trim() : '';
        if (!why || why.length > 240 || /[\u0000-\u001f\u007f]/.test(why)) {
            throw fail(422, 'ci.reason_invalid', 'Supply a reason of 1–240 characters on one line.');
        }
        const args = [repo.id, id, ref, sha];
        const run = await store.maybe(
            `UPDATE git_ci_runs SET state = 'superseded', description = ?, finished_at = now(), updated_at = now()
             WHERE repo_id = ? AND id = ? AND branch = ? AND sha = ? AND state = 'queued' RETURNING *`,
            [`Not run: ${why}`, ...args],
        );
        return await queuedOnly(repo, run, args, 'Only a queued run can be skipped.');
    }

    /** To the front of the queue, behind the ones moved there before it. Asking again keeps its place. */
    async function moveFirst(repo, id, { branch, sha }) {
        const ref = cleanBranch(branch);
        if (typeof sha !== 'string' || !SHA_RE.test(sha)) throw fail(422, 'ci.sha_invalid', 'Supply the full commit SHA.');
        const args = [repo.id, id, ref, sha];
        const run = await store.maybe(
            `UPDATE git_ci_runs SET first_at = CASE WHEN first_seq IS NULL THEN now() ELSE first_at END,
                 first_seq = CASE WHEN first_seq IS NULL THEN nextval('git_ci_first_seq') ELSE first_seq END, updated_at = now()
             WHERE repo_id = ? AND id = ? AND branch = ? AND sha = ? AND state = 'queued' RETURNING *`, args,
        );
        return await queuedOnly(repo, run, args, 'Only a queued run can be moved.');
    }

    /** The run an update of a queued run returned, or why it changed nothing. */
    async function queuedOnly(repo, run, args, notQueued) {
        if (run) return rowToRun(run, { baseUrl: base(), owner: repo.owner_username, name: repo.name });
        const known = await store.maybe(
            'SELECT state FROM git_ci_runs WHERE repo_id = ? AND id = ? AND branch = ? AND sha = ?', args,
        );
        if (!known) throw fail(404, 'ci.run_not_found', 'No such run for this repository, branch and commit.');
        throw fail(409, 'ci.run_not_queued', notQueued);
    }

    async function runFor(row, id) {
        const run = await store.maybe('SELECT * FROM git_ci_runs WHERE id = ? AND repo_id = ?', [text(id, 100), row.id]);
        return rowToRun(run, { baseUrl: base(), owner: row.owner_username, name: row.name, log: true });
    }

    async function configFor(row) {
        return await settingsFor(row.id);
    }

    function start() {
        if (timer || !settings.enabled) return false;
        timer = setInterval(() => { reap().catch((err) => log.warn('[OpenVibe.Git] CI reap:', err.message)); }, settings.reapMs);
        timer.unref();
        return true;
    }

    function stop() { if (timer) clearInterval(timer); timer = null; }

    return {
        onGithubPush, onForgePush, registerRepos, manual, enqueue, claim, heartbeat, appendLog, finish, reap, board, skipQueued, moveFirst,
        runsFor, runFor, configFor, settingsFor, enabledFor, member, rowToRun, start, stop,
        STATES, CONTEXT, SHA_RE, BRANCH_RE,
    };
}

module.exports = { createCi, rowToRun, cleanSha, cleanBranch, cleanEnvironment, STATES, CONTEXT };
