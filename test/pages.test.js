'use strict';
const assert = require('assert');
const { boot } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const sam = t.asUser('sam');
        const repo = await t.ctx.repos.create({ actor: sam, name: 'phone-first', description: 'A phone-first app.', starter: 'app', visibility: 'public' });
        const settings = await t.get('/sam/phone-first/settings');
        assert.strictEqual(settings.status, 303, 'signed-out repository settings redirect to sign-in');
        assert.strictEqual(settings.headers.get('location'), '/auth/login?next=%2Fsam%2Fphone-first%2Fsettings');
        const settingsSigned = await t.get('/sam/phone-first/settings', { as: sam });
        assert.strictEqual(settingsSigned.status, 200);
        assert.match(settingsSigned.text, /Settings for sam\/phone-first/);
        const renamedOwner = await t.get('/sam/phone-first/settings', { as: { ...sam, username: 'samuel' } });
        assert.strictEqual(renamedOwner.status, 200, 'the owner is matched by subject after a rename');
        const alex = t.asUser('alex');
        const otherSubject = await t.get('/sam/phone-first/settings', { as: alex });
        assert.strictEqual(otherSubject.status, 404, 'a different subject cannot open repository settings');

        // llms-full.txt (11-28: a 404 to agents): each official repository's README as it is written.
        await t.ctx.store.execute('UPDATE git_repos SET official = true WHERE name = ?', ['phone-first']);
        const full = await t.get('/llms-full.txt');
        assert.strictEqual(full.status, 200);
        assert.ok(full.text.startsWith('# OpenVibe Git'));
        assert.match(full.text, /\n## sam\/phone-first\n\n[^\n]*\/sam\/phone-first\n/);
        assert.ok(full.text.includes('npm install'), 'the README\'s own words');
        assert.match((await t.get('/llms.txt')).text, /\/llms-full\.txt\)/);
        await t.ctx.store.execute('UPDATE git_repos SET official = false WHERE name = ?', ['phone-first']);

        const home = await t.get('/');
        assert.equal(home.status, 200);
        assert.match(home.text, /<h1>Git for OpenVibe<\/h1>/);
        assert.match(home.text, /application\/ld\+json/);
        assert.match(home.text, /phone-first/);
        assert.match(home.text, /href="\/auth\/login\?next=%2Fnew"[^>]*>[\s\S]{0,120}?Sign in to create a repository/);

        const explore = await t.get('/explore?q=phone');
        assert.equal(explore.status, 200);
        assert.match(explore.text, /sam\/phone-first/);
        assert.match(explore.text, /git-langbar|No description/);

        const page = await t.get('/sam/phone-first');
        assert.equal(page.status, 200);
        assert.match(page.text, /Get it/);
        assert.match(page.text, /README\.md/);
        assert.match(page.text, /git-repo-head/);
        assert.match(page.text, /git-tree/);
        assert.match(page.text, /SoftwareSourceCode/);
        assert.match(page.text, /<h1>sam<span>\/<\/span>phone-first<\/h1>/);

        // A Markdown file reads as a document; its code (with line links) is one tap away.
        const mdDoc = await t.get('/sam/phone-first/blob?ref=main&path=README.md');
        assert.equal(mdDoc.status, 200);
        assert.match(mdDoc.text, /class="git-md"/);
        assert.match(mdDoc.text, /aria-current="page"[^>]*>[\s\S]{0,200}Preview/);
        const file = await t.get('/sam/phone-first/blob?ref=main&path=README.md&plain=1');
        assert.equal(file.status, 200);
        assert.match(file.text, /id="L1"/);
        assert.match(file.text, /href="#L1"/);
        assert.match(file.text, /git-code-line/);

        const tree = await t.get('/sam/phone-first/tree?ref=main');
        assert.equal(tree.status, 200);
        assert.match(tree.text, /git-tree/);

        const commits = await t.get('/sam/phone-first/commits');
        assert.equal(commits.status, 200);
        assert.match(commits.text, /Start sam\/phone-first/);

        const insights = await t.get('/sam/phone-first/insights');
        assert.equal(insights.status, 200);
        assert.match(insights.text, /Insights/);
        assert.match(insights.text, /Commits per week/);

        const profile = await t.get('/@sam');
        assert.equal(profile.status, 200);
        assert.match(profile.text, /@sam/);

        const missing = await t.get('/nobody/nothing');
        assert.equal(missing.status, 404);
        assert.match(missing.text, /Not found/);

        // The API document is crawlable and names the real routes.
        const doc = await t.get('/openapi.json');
        assert.equal(doc.status, 200);
        assert.equal(doc.json().openapi, '3.1.0');

        // Empty states are the shared kit's, with the next action as a button.
        const views = require('../server/views');
        const emptyHome = views.home({ viewer: null, stats: { repositories: 0, pushes_this_week: 0, people: 0, clones_this_week: 0 }, trending: [], activity: [], official: [], baseUrl: 'https://git.openvibe.codes' });
        assert.match(emptyHome, /class="ovk-empty"/);
        assert.match(emptyHome, /No repositories yet/);
        assert.match(emptyHome, /ovk-btn[^>]*href="\/auth\/login\?next=%2Fnew"/);
        assert.match(emptyHome, /Nothing has happened yet/);
        assert.match(views.explore({ viewer: null, repositories: [], query: 'zzz', filters: {} }), /Nothing matches/);
        assert.match(views.branchesPage({ row: { owner_username: 'a', name: 'b', default_branch: 'main' }, branches: [] }), /No branches yet/);
        assert.match(views.releasesPage({ row: { owner_username: 'a', name: 'b' }, releases: [], viewer: null }), /No releases yet/);
        assert.match(views.profilePage({ profile: { username: 'nobody', repositories: [] } }), /No public repositories yet/);

        // The sitemap lists every public repository (12-15: it held the newest 50; 26 were in none), past one page of 50.
        await Promise.all(Array.from({ length: 51 }, (_, i) => t.ctx.repos.create({ actor: sam, name: `bulk-${i}`, description: 'x', visibility: 'public' })));
        const map = await t.get('/sitemap.xml');
        assert.strictEqual(map.status, 200);
        const locs = [...map.text.matchAll(/<loc>[^<]*\/sam\/([a-z0-9-]+)<\/loc>/g)].map((m) => m[1]);
        assert.ok(locs.includes('phone-first') && locs.includes('bulk-0') && locs.includes('bulk-50'), `every public repository (${locs.length})`);
        assert.ok(locs.length >= 52, `52 or more (${locs.length})`);
        assert.ok(!map.text.includes('/new</loc>'), 'not the sign-in page for a new repository');

        // No placeholder content anywhere.
        assert.doesNotMatch(home.text, /lorem ipsum/i);
        assert.match(repo.full_name, /sam\/phone-first/);
        console.log('pages: 24 checks passed');
    } finally { await t.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
