'use strict';
// Git's not-found is openvibe-shared's kit.gone (12-13, the owner, of a not-found page on a phone: "the button styles are
// lame, need icons, and the overall layout and design for these kinda pages needs overhaul"): Git home, Explore and New
// repository with their icons, a repository search and a report link (kit.css is on every Git page).
const assert = require('assert');
const views = require('../server/views');

const html = views.notFound();
assert.match(html, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'the shared card');
assert.match(html, /<h1 id="ovk-gone-h" class="ovk-gone-title">Not found<\/h1>/, 'its title');
for (const href of ['/', '/explore', '/new']) {
    const e = href.replace(/\//g, '\\/');
    assert.match(html, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${e}"|href="${e}"[^>]*class="ovk-btn`), `a way on to ${href}`);
}
const kit = require('openvibe-shared/kit');
if (/ovk-gone-find/.test(kit.gone({ title: 'x', search: { action: '/x' } }))) {
    assert.match(html, /<form class="ovk-gone-find" role="search" action="\/explore" method="get">/, 'a repository search');
}
console.log('not-found-kit: Git\'s not-found is the shared card with its ways on');
