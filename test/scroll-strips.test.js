'use strict';
// Plan-chat-overhaul-1216 §4: "Put data-ov-scroll on each site's strips and lists after the 4.454.0 pins."
// Git's filter and tab rows are sideways strips; the shared overlay/strip bar takes them without a change to
// their markup other than the attribute (the shared kit-web loads ov-scroll.js when the page has one).
const assert = require('assert');
const views = require('../server/views');

(async () => {
    const explore = views.explore({ viewer: { kind: 'anonymous' }, repositories: [], query: '', filters: {}, next: null, languages: [] });
    assert.ok(explore.includes('<nav class="git-filters" aria-label="Filters" data-ov-scroll="strip">'), 'the explore filters wear the shared scroll strip');
    const tabs = views.repoTabs({ owner_username: 'sam', name: 'demo', default_branch: 'main' }, 'code');
    assert.ok(tabs.includes('<nav class="git-tabs" aria-label="Repository" data-ov-scroll="strip">'), 'the repository tabs wear the shared scroll strip');

    const { boot } = require('./helpers/boot');
    const t = await boot();
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'scroll-demo', starter: 'static', visibility: 'public' });
        const rev = await t.get('/sam/scroll-demo/changes');
        assert.equal(rev.status, 200, rev.text.slice(0, 200));
        assert.ok(rev.text.includes('<nav class="git-tabs" aria-label="Repository review" data-ov-scroll="strip">'), 'the review tabs wear the shared scroll strip');
        assert.ok(rev.text.includes('kit-web.js'), 'the shared kit is on the page to load ov-scroll.js');
    } finally {
        await t.close();
    }
    process.stdout.write('scroll-strips: Git filter and tab strips wear data-ov-scroll="strip"\n');
})().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exitCode = 1; });
