'use strict';
const assert = require('assert');
const { boot } = require('./helpers/boot');
const { createLicensing, rootMarkers } = require('../server/licensing');

// Plan 297: the licence, REUSE and contribution files at the root of each official repository, read from the forge's
// own copy now. A repository that cannot be read is named, never counted as missing a file.
(async () => {
    const t = await boot();
    try {
        const sam = t.asUser('sam');
        const official = (name) => t.ctx.store.execute('UPDATE git_repos SET official = true WHERE name = ?', [name]);
        await t.ctx.repos.create({ actor: sam, name: 'full', starter: 'empty', visibility: 'public' });
        await t.ctx.git.commitFiles('sam', 'full', {
            branch: 'main', message: 'licence and guides',
            files: [
                { path: 'LICENSE', content: 'AGPL-3.0-or-later\n' },
                { path: 'REUSE.toml', content: 'version = 1\n' },
                { path: 'LICENSES/AGPL-3.0-or-later.txt', content: 'text\n' },
                { path: 'CONTRIBUTING.md', content: '# Contributing\n' },
            ],
        });
        await t.ctx.repos.create({ actor: sam, name: 'bare', starter: 'empty', visibility: 'public' });
        // A licence only in a subfolder, and a folder named like one: neither is a root licence file.
        await t.ctx.git.commitFiles('sam', 'bare', { branch: 'main', message: 'docs', files: [{ path: 'docs/LICENSE', content: 'x\n' }, { path: 'COPYING/readme.txt', content: 'x\n' }] });
        await t.ctx.repos.create({ actor: sam, name: 'nobranch', starter: 'empty', visibility: 'public' });
        await t.ctx.store.execute('UPDATE git_repos SET default_branch = ? WHERE name = ?', ['gone', 'nobranch']);
        await t.ctx.repos.create({ actor: sam, name: 'broken', starter: 'empty', visibility: 'public' });
        await t.ctx.repos.create({ actor: sam, name: 'hidden', starter: 'empty', visibility: 'private' });
        await t.ctx.repos.create({ actor: sam, name: 'personal', starter: 'empty', visibility: 'public' });
        for (const name of ['full', 'bare', 'nobranch', 'broken', 'hidden']) await official(name);

        const readTree = t.ctx.git.readTree;
        let reads = 0;
        t.ctx.git.readTree = async (...args) => {
            reads++;
            if (args[1] === 'broken') throw new Error('git ls-tree failed');
            return readTree(...args);
        };

        const res = await t.get('/api/v1/official/licensing');
        assert.equal(res.status, 200);
        assert.match(res.headers.get('cache-control'), /max-age=300/);
        const out = res.json();
        const byName = Object.fromEntries(out.repositories.map((r) => [r.full_name, r]));
        assert.deepEqual(Object.keys(byName).sort(), ['sam/bare', 'sam/broken', 'sam/full', 'sam/nobranch'], 'official and public only');
        assert.deepEqual(byName['sam/full'].license, ['LICENSE']);
        assert.deepEqual(byName['sam/full'].reuse, ['REUSE.toml', 'LICENSES']);
        assert.deepEqual(byName['sam/full'].contributing, ['CONTRIBUTING.md']);
        assert.match(byName['sam/full'].commit, /^[0-9a-f]{40}$/);
        assert.deepEqual([byName['sam/bare'].license, byName['sam/bare'].reuse, byName['sam/bare'].contributing], [[], [], []]);
        assert.equal(byName['sam/nobranch'].state, 'no_branch');
        assert.equal(byName['sam/broken'].state, 'unreadable');
        assert.equal(byName['sam/broken'].license, undefined, 'a failed read holds no answer');
        assert.deepEqual(out.totals, { repositories: 4, checked: 2, not_checked: 2, without_license: 1, with_reuse: 1, with_contributing: 1 });
        assert.deepEqual(out.without_license, ['sam/bare'], 'a repository that could not be read is not counted as missing a licence');
        assert.deepEqual(out.without_contributing, ['sam/bare']);
        assert.deepEqual(out.not_checked, [{ full_name: 'sam/broken', state: 'unreadable' }, { full_name: 'sam/nobranch', state: 'no_branch' }]);
        assert.ok(t.logs().some((l) => /licensing: sam\/broken could not be read/.test(l)));
        assert.match((await t.get('/openapi.json')).text, /\/api\/v1\/official\/licensing/);

        // Two callers at once share one run, a kept answer is not read again, and a moved clock reads again.
        let nowMs = Date.parse('2026-12-23T05:00:00Z');
        const lic = createLicensing({ repos: t.ctx.repos, git: t.ctx.git, log: { warn: () => {} }, now: () => nowMs });
        reads = 0;
        const [a, b] = await Promise.all([lic.report(), lic.report()]);
        assert.equal(reads, 4, 'one read per repository for two callers at once');
        assert.deepEqual(a, b);
        assert.equal(a.checked_at, '2026-12-23T05:00:00.000Z');
        nowMs += 60_000;
        await lic.report();
        assert.equal(reads, 4, 'kept for five minutes');

        // Made private while the answer was kept: gone from the next answer at once.
        await t.ctx.store.execute('UPDATE git_repos SET visibility = ? WHERE name = ?', ['private', 'bare']);
        const afterPrivate = await lic.report();
        assert.equal(reads, 4);
        assert.ok(!afterPrivate.repositories.some((r) => r.full_name === 'sam/bare'));
        assert.deepEqual(afterPrivate.without_license, []);
        assert.equal(afterPrivate.totals.repositories, 3);

        // A licence added since: read again once the five minutes have passed.
        await t.ctx.git.commitFiles('sam', 'nobranch', { branch: 'gone', base: 'main', message: 'licence', files: [{ path: 'LICENCE.txt', content: 'MIT\n' }] });
        nowMs += 5 * 60_000;
        const later = await lic.report();
        assert.equal(reads, 7);
        assert.equal(later.checked_at, '2026-12-23T05:06:00.000Z');
        assert.deepEqual(later.repositories.find((r) => r.full_name === 'sam/nobranch').license, ['LICENCE.txt']);

        // The list itself failing is an error, never an empty report, and the error is not kept as an answer.
        t.ctx.licensing = createLicensing({ repos: { official: async () => { throw new Error('database down'); } }, git: t.ctx.git, log: { warn: () => {} } });
        const failed = await t.get('/api/v1/official/licensing');
        assert.equal(failed.status, 500);
        assert.doesNotMatch(String(failed.headers.get('cache-control') || ''), /public/);
        assert.equal(failed.json().totals, undefined);

        // The names that count, at the root only.
        const m = rootMarkers([
            { name: 'LICENSE-MIT', type: 'blob' }, { name: 'COPYING.LESSER', type: 'blob' }, { name: 'UNLICENSE', type: 'blob' },
            { name: 'license-checker.js', type: 'blob' }, { name: 'LICENSES', type: 'blob' }, { name: '.reuse', type: 'tree' },
            { name: 'contributing.rst', type: 'blob' }, { name: 'CONTRIBUTING', type: 'tree' }, { name: 'CONTRIBUTORS.md', type: 'blob' },
        ]);
        assert.deepEqual(m, { license: ['COPYING.LESSER', 'LICENSE-MIT', 'UNLICENSE'], reuse: ['.reuse'], contributing: ['contributing.rst'] });

        t.ctx.git.readTree = readTree;
        console.log('licensing: ok');
    } finally {
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
