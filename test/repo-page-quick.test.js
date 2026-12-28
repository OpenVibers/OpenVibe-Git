'use strict';
/**
 * A repository's page answers without asking git again for what one commit already told it (2026-12-28: the page of
 * openvibers/openvibe.live took 0.85 s on the server, each git process about 0.15 s). What this proves:
 *   - a known commit's page starts no git process at all (the ref through the running cat-file; the folder, its last
 *     commits and the README as HTML kept), and neither does a known page of /commits or a folder;
 *   - the last commits survive a restart (kept on disk per repository);
 *   - after a push the default branch's page is worked out in the background, from the known commit before it: one
 *     `git log <new> ^<old>`, not the whole history; a merge walks from the start and still names what git names;
 *   - two readers of a new commit at once cause one walk;
 *   - a slow or failing GitHub never holds the page: the kept card shows, the read happens behind it, once;
 *   - a private repository's page is still 404 to anyone else, after its owner's visit filled every cache.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const spawned = [];
const originalSpawn = cp.spawn;
cp.spawn = function recorded(command, args, options) {
    if (command === 'git') spawned.push(args);
    return originalSpawn.call(this, command, args, options);
};
const { boot, DATA } = require('./helpers/boot');

const gitSince = (mark) => spawned.slice(mark).filter((a) => a[0] !== 'cat-file');
const walksSince = (mark) => spawned.slice(mark).filter((a) => a[0] === 'log' && a.includes('--name-only'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    let github = { calls: 0, gate: null, fail: false };
    const fetchImpl = async (url, opts) => {
        if (!String(url).startsWith('https://api.github.com/')) return globalThis.fetch(url, opts);
        github.calls += 1;
        if (github.gate) await github.gate;
        if (github.fail) return new Response('{}', { status: 503 });
        return new Response(JSON.stringify({ full_name: 'sam/quick', html_url: 'https://github.com/sam/quick', stargazers_count: 4321, open_issues_count: 3, total_count: 1, state: 'success' }),
            { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const t = await boot({ fetchImpl });
    try {
        const git = t.ctx.git;
        const sam = t.asUser('sam');
        const alex = t.asUser('alex');
        await t.ctx.repos.create({ actor: sam, name: 'quick', description: 'Quick.', starter: 'app', visibility: 'public' });
        const row = await t.ctx.repos.getRow('sam', 'quick');
        const commit = (message, files, branch = 'main') => git.commitFiles('sam', 'quick', { branch, message, files, base: 'main' });
        await commit('Add the source', [{ path: 'src/a.js', content: 'a' }, { path: 'src/b.js', content: 'b' }]);
        await commit('Touch a', [{ path: 'src/a.js', content: 'a2' }]);
        const bare = git.repoDir('sam', 'quick');
        const truth = (ref, p) => cp.execFileSync('git', ['log', '-1', '--format=%H', ref, '--', p], { cwd: bare, encoding: 'utf8' }).trim();
        const sameAsGit = async (ref, dir = '') => {
            const tree = await git.readTree('sam', 'quick', ref, dir);
            for (const e of tree.entries) assert.strictEqual(e.last_commit && e.last_commit.sha, truth(ref, e.path), `${ref} ${e.path}: the commit git names`);
            return tree;
        };

        assert.ok(spawned.some((a) => a[0] === 'ls-tree'), 'git processes are seen');
        // A known commit: no git process at all, for the page, a folder and /commits.
        const first = await t.get('/sam/quick');
        assert.strictEqual(first.status, 200);
        await t.get('/sam/quick/tree?ref=main&path=src');
        await t.get('/sam/quick/commits');
        let mark = spawned.length;
        const again = await t.get('/sam/quick');
        assert.strictEqual(again.status, 200);
        assert.strictEqual(again.text.replace(/\d+ (second|minute)s? ago/g, ''), first.text.replace(/\d+ (second|minute)s? ago/g, ''), 'the same page');
        assert.match(again.text, /git-readme/, 'the README shows');
        assert.match(again.text, /Touch a/, 'the last commits show');
        assert.strictEqual((await t.get('/sam/quick/tree?ref=main&path=src')).status, 200);
        assert.match((await t.get('/sam/quick/commits')).text, /Touch a/);
        assert.deepStrictEqual(gitSince(mark), [], 'a known commit starts no git process');

        // A restart forgets memory; the last commits come back from disk without a walk.
        assert.ok(fs.existsSync(path.join(DATA, 'cache', 'sam', 'quick.git.json')), 'kept on disk per repository');
        git.forgetKept();
        mark = spawned.length;
        assert.match((await t.get('/sam/quick')).text, /Touch a/);
        assert.deepStrictEqual(walksSince(mark), [], 'no walk after a restart');

        // A push: the default branch is prepared behind it, from the commit before it.
        const before = await git.resolveCommit('sam', 'quick', 'main');
        const pushed = await commit('Touch b', [{ path: 'src/b.js', content: 'b2' }]);
        let prepared = null;
        const realPrepare = git.prepare;
        git.prepare = (...args) => (prepared = realPrepare(...args));
        mark = spawned.length;
        try { await t.ctx.mirrors.afterPush(row); } finally { git.prepare = realPrepare; }
        assert.ok(prepared, 'a push prepares the default branch');
        await prepared;
        const walks = walksSince(mark);
        assert.strictEqual(walks.length, 1, 'one walk');
        assert.ok(walks[0].includes(pushed.sha) && walks[0].includes(`^${before}`), 'only the commits since the known one');
        mark = spawned.length;
        const afterPush = await t.get('/sam/quick');
        assert.match(afterPush.text, /Touch b/, 'the new commit shows');
        assert.deepStrictEqual(walksSince(mark), [], 'the first reader after the push does not walk');
        await sameAsGit('main');
        await sameAsGit('main', 'src');

        // Two readers of a commit nobody has seen: one walk.
        git.forgetKept();
        fs.rmSync(path.join(DATA, 'cache'), { recursive: true, force: true, maxRetries: 10 });
        await commit('Touch both', [{ path: 'src/a.js', content: 'a3' }, { path: 'README.md', content: '# Quick\n\nRead me again.' }]);
        mark = spawned.length;
        const [one, two] = await Promise.all([t.get('/sam/quick'), t.get('/sam/quick')]);
        assert.strictEqual(one.status, 200);
        assert.strictEqual(two.status, 200);
        assert.match(one.text, /Read me again/, 'a new README shows');
        assert.strictEqual(walksSince(mark).length, 1, 'two readers at once, one walk');

        // A merge on top walks from the start and names what git names.
        await commit('On the side', [{ path: 'side.txt', content: 's' }], 'side');
        await commit('On main', [{ path: 'src/b.js', content: 'b3' }]);
        const run = (...args) => cp.execFileSync('git', args, { cwd: bare, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Sam', GIT_AUTHOR_EMAIL: 'sam@example.test', GIT_COMMITTER_NAME: 'Sam', GIT_COMMITTER_EMAIL: 'sam@example.test' } }).trim();
        const merged = run('commit-tree', run('merge-tree', '--write-tree', 'main', 'side'), '-p', 'main', '-p', 'side', '-m', 'Merge side');
        run('update-ref', 'refs/heads/main', merged);
        const mergedTree = await sameAsGit('main');
        assert.ok(mergedTree.entries.some((e) => e.name === 'side.txt'), 'the merged file is listed');
        await sameAsGit('main', 'src');

        // GitHub never holds the page: slow at first, then the card is kept and refreshed behind the page.
        await t.store.execute("UPDATE git_repos SET github_full_name = 'sam/quick' WHERE id = ?", [row.id]);
        let release;
        github.gate = new Promise((r) => { release = r; });
        let started = Date.now();
        const slow = await t.get('/sam/quick');
        assert.strictEqual(slow.status, 200);
        assert.ok(Date.now() - started < 1500, `a slow GitHub does not hold the page (${Date.now() - started} ms)`);
        assert.doesNotMatch(slow.text, /On GitHub/, 'no card yet');
        release();
        github.gate = null;
        await sleep(50);
        assert.match((await t.get('/sam/quick')).text, /4,321/, 'the card read behind the page shows next time');
        for (const entry of t.ctx.github._cache.values()) entry.at = 0;   // older than the cache's time
        github.fail = false;
        github.gate = new Promise(() => {});   // GitHub hangs
        const callsBefore = github.calls;
        started = Date.now();
        const [stale1, stale2] = await Promise.all([t.get('/sam/quick'), t.get('/sam/quick')]);
        assert.ok(Date.now() - started < 1500, 'a hanging GitHub does not hold the page');
        assert.match(stale1.text, /4,321/, 'the kept card shows');
        assert.match(stale2.text, /4,321/);
        assert.strictEqual(github.calls - callsBefore, 3, 'one read of GitHub (three calls) for two pages');

        // Private: its owner's visit fills every cache, and anyone else still gets 404 without a word of it.
        await t.ctx.repos.create({ actor: sam, name: 'hidden', description: 'Secret plans.', starter: 'app', visibility: 'private' });
        await git.commitFiles('sam', 'hidden', { branch: 'main', message: 'Secret commit message', files: [{ path: 'secret-plan.md', content: 'the plan' }] });
        for (const p of ['/sam/hidden', '/sam/hidden/tree?ref=main&path=', '/sam/hidden/commits']) {
            const own = await t.get(p, { as: sam });
            assert.strictEqual(own.status, 200, `${p} for its owner`);
            assert.match(own.text, /Secret commit message/);
            for (const who of [null, alex]) {
                const other = await t.get(p, who ? { as: who } : {});
                assert.strictEqual(other.status, 404, `${p} for ${who ? 'another person' : 'a visitor'}`);
                assert.doesNotMatch(other.text, /Secret commit message|secret-plan|Secret plans/, 'nothing of it shows');
            }
        }
        console.log('repo page quick: a known commit starts no git, a push prepares the page, GitHub never holds it');
    } finally {
        await t.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
