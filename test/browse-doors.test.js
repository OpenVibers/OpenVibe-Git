'use strict';
// Browse the actual page doors through a small local repository. No mirror or external transport.
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');

(async () => {
    const t = await boot();
    const failures = [];
    const check = async (name, fn) => {
        try { await fn(); console.log('PASS', name); }
        catch (err) { failures.push(name); console.error('FAIL', name, err.message); }
    };
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'doors', starter: 'app', visibility: 'public' });
        const write = (name, branch, files, base = 'main') => t.ctx.git.commitFiles('sam', name, {
            branch, base, message: 'Fixture content', files: files.map(([path, content]) => ({ path, content })),
        });
        const main = await write('doors', 'main', [
            ['docs.v1/README.md', 'Folder fixture'], ['docs.v1/LICENSE', 'Extensionless file'],
            ['docs.v1/with space.txt', 'Space fixture'], ['docs.v1/literal%20name.txt', 'Literal percent fixture'],
        ]);
        const dir = t.ctx.git.repoDir('sam', 'doors');
        await t.git(['tag', 'release', main.sha], dir);
        await write('doors', 'release/v2', [['notes/item.txt', 'Long branch fixture']]);
        const tag = await write('doors', 'tag-source', [['tag/file.txt', 'Long tag fixture']]);
        await t.git(['tag', 'edition/v3', tag.sha], dir);
        await write('doors', 'ambiguous', [['branch-only.txt', 'Ambiguous fixture']]);
        await t.git(['tag', 'ambiguous', main.sha], dir);
        await t.ctx.repos.create({ actor: sam, name: 'private-doors', starter: 'app', visibility: 'private' });
        await write('private-doors', 'main', [['docs/plain.txt', 'Private fixture']]);

        const addr = (door, ref, path = '', plain = false) => {
            const q = new URLSearchParams({ ref });
            if (path) q.set('path', path);
            if (plain) q.set('plain', '1');
            return `/sam/doors/${door}?${q}`;
        };
        const redirected = async (from, to) => {
            const response = await t.get(from);
            assert.equal(response.status, 301);
            assert.equal(response.headers.get('location'), to);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            assert.equal((await t.get(to)).status, 200, 'canonical destination is directly readable');
        };
        await check('blob directory → tree', () => redirected(addr('blob', 'main', 'docs.v1'), addr('tree', 'main', 'docs.v1')));
        await check('tree extensionless file → blob', () => redirected(addr('tree', 'main', 'docs.v1/LICENSE'), addr('blob', 'main', 'docs.v1/LICENSE')));
        await check('blob root → tree', () => redirected(addr('blob', 'main'), addr('tree', 'main')));
        await check('folder crumb links to tree', async () => {
            const page = await t.get(addr('blob', 'main', 'docs.v1/README.md'));
            assert.equal(page.status, 200);
            assert.ok(page.text.includes('href="/sam/doors/tree?ref=main&path=docs.v1"'), 'directory crumb uses tree');
        });
        await check('longest branch in wrongly split query', () => redirected(addr('blob', 'release', 'v2/notes/item.txt'), addr('blob', 'release/v2', 'notes/item.txt')));
        await check('longest tag in wrongly split query', () => redirected(addr('tree', 'edition', 'v3/tag/file.txt'), addr('blob', 'edition/v3', 'tag/file.txt')));
        await check('slash route canonicalizes to existing ref and path', () => redirected('/sam/doors/blob/release/v2/notes/item.txt?plain=1', addr('blob', 'release/v2', 'notes/item.txt', true)));
        await check('one additional decode after exact miss', () => redirected(addr('blob', 'main', 'docs.v1/with%20space.txt'), addr('blob', 'main', 'docs.v1/with space.txt')));
        await check('head requests and one encoded ref correction', async () => {
            const r = await t.get(addr('tree', 'release%2Fv2', 'notes/item.txt'), { method: 'HEAD' });
            assert.equal(r.status, 301);
            assert.equal(r.headers.get('location'), addr('blob', 'release/v2', 'notes/item.txt'));
        });
        await check('exact percent name and exact direct ref stay readable', async () => {
            const literal = await t.get(addr('blob', 'main', 'docs.v1/literal%20name.txt'));
            assert.equal(literal.status, 200);
            assert.match(literal.text, /Literal percent fixture/);
            assert.equal((await t.get(addr('blob', 'release/v2', 'notes/item.txt'))).status, 200);
        });
        await check('unmatched, ambiguous and twice-wrong name stay missing', async () => {
            for (const p of [addr('blob', 'main', 'missing'), '/sam/doors/blob/ambiguous/branch-only.txt', addr('blob', 'main', 'docs.v1/with%2520space.txt')]) {
                const r = await t.get(p);
                assert.equal(r.status, 404);
                assert.equal(r.headers.get('location'), null);
            }
        });
        await check('private and unknown repositories do not redirect', async () => {
            for (const p of ['/sam/private-doors/blob?ref=main&path=docs', '/sam/private-doors/blob/main/docs/plain.txt', '/sam/nonexistent/treE?ref=main']) {
                const r = await t.get(p);
                assert.equal(r.status, 404);
                assert.equal(r.headers.get('location'), null);
            }
            const owner = await t.get('/sam/private-doors/blob?ref=main&path=docs%2Fplain.txt', { as: sam });
            assert.equal(owner.status, 200, 'existing private owner access is unchanged');
        });
    } finally { await t.close(); }
    assert.deepEqual(failures, [], 'all browse-door decisions');
})().catch((err) => { console.error(err); process.exit(1); });
