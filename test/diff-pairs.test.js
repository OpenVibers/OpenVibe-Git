'use strict';
// A changed line stands beside the line it replaced, with the words that changed marked (2027-01-02): each removed line
// is paired with the added line in its place the way openvibe-publishing's ':::change' pairs them, the changed words are
// marked on both sides over the colours, an emoji counts two places, side by side is offered only from 1100 px, and a
// commit's diff leaves out git's repeated "diff --git" head. A large diff is never slow: past the budget lines stay whole.
//   node test/diff-pairs.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot } = require('./helpers/boot');
const code = require('../server/render/code');

// Words: the places that changed on each side; words with only spaces between them are one mark.
assert.deepStrictEqual(code.wordsBetween('await send(post);', 'await send(post, { quiet: true });'), [[], [[15, 32]]]);
assert.deepStrictEqual(code.wordsBetween('let total = price * count;', 'let total = cost * count;'), [[[12, 17]], [[12, 16]]]);
assert.strictEqual(code.wordsBetween('const a = 1;', 'return render(page, options);'), null, 'too little stayed: the whole line is the change');
// An emoji is two places, so the word after it is marked where it stands.
{
    const m = code.wordsBetween('say("😀 hi")', 'say("😀 ho")');
    assert.deepStrictEqual(m, [[[8, 10]], [[8, 10]]]);
    const html = code.lines(['say("😀 ho")'], 'js')[0];
    assert.strictEqual(code.markWords(html, m[1], 'git-word-add'), '<span class="tk-f">say</span><span class="tk-p">(</span><span class="tk-s">&quot;😀 <mark class="git-word-add">ho</mark>&quot;</span><span class="tk-p">)</span>');
}
// A mark crosses coloured pieces and escaped characters without breaking them: code is never markup.
assert.strictEqual(code.markWords('a <span class="tk-p">&lt;</span> b', [[2, 5]], 'w'), 'a <span class="tk-p"><mark class="w">&lt;</mark></span><mark class="w"> b</mark>');

// Pairing: in order, each removed line with the first added line close enough; a new line without one stands alone.
{
    const rows = [['both', 'a();'], ['old', 'send(post);'], ['old', 'log("sent");'], ['new', 'if (post.draft) return;'], ['new', 'send(post, quiet);'], ['new', 'log("sent", post.id);']].map(([side, text]) => ({ side, text }));
    const p = code.pairs(rows);
    assert.deepStrictEqual(p.map((x) => x && x.pair), [null, 4, 5, null, 1, 2]);
    // Past the budget nothing is paired, at once.
    assert.deepStrictEqual(code.pairs(rows, { cells: 0 }), rows.map(() => null));
}

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'git.css'), 'utf8');
assert.match(css, /\.git-diff \.git-diff-toggle, \.git \.git-diff-split \{ display: none; \}/, 'below 1100 px one column, and no switch');
assert.match(css, /@media \(min-width: 1100px\) \{\n {2}\.git-diff \.git-diff-toggle \{ display: inline-flex; \}\n {2}\.git \.git-diff\[data-split\] \.git-diff-split \{ display: block; \}/, 'from 1100 px, side by side by choice');
assert.match(css, /mark\.git-word-add, mark\.git-word-del \{[^}]*var\(--ovcd-good\)/, 'changed words in the code colours\' own tokens');

(async () => {
    const t = await boot();
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'pairs', starter: 'static', visibility: 'public' });
        const author = { name: 'Sam', email: 'sam@example.com' };
        await t.ctx.git.commitFiles('sam', 'pairs', { branch: 'main', base: 'main', message: 'Send', author,
            files: [{ path: 'send.js', content: 'const post = await load(id);\nawait send(post);\nlog("sent");\n' }, { path: 'big.txt', content: `${'x'.repeat(50)}\n`.repeat(3000) }] });
        const second = await t.ctx.git.commitFiles('sam', 'pairs', { branch: 'main', base: 'main', message: 'Quiet', author,
            files: [{ path: 'send.js', content: 'const post = await load(id);\nif (post.draft) return;\nawait send(post, { quiet: true });\nlog("sent", post.id);\n' }] });

        const page = await t.get(`/sam/pairs/commit/${second.sha}`);
        assert.equal(page.status, 200);
        assert.ok(!page.text.includes('diff --git'), 'git\'s repeated head is left out');
        assert.match(page.text, /<div class="git-diff-line is-file"><span class="git-diff-sign"> <\/span><span><b>send\.js<\/b><\/span><\/div>/, 'the file\'s name stands in its place');
        assert.match(page.text, /<div class="git-diff-line is-add"><span class="git-diff-sign">\+<\/span><span><span class="tk-k">await<\/span> <span class="tk-f">send<\/span><span class="tk-p">\(<\/span>post<span class="tk-p"><mark class="git-word-add">,<\/mark><\/span><mark class="git-word-add"> <\/mark><span class="tk-p"><mark class="git-word-add">\{<\/mark>/, 'the words added are marked, over their colours');
        assert.match(page.text, /<div class="git-diff-line is-del"><span class="git-diff-sign">-<\/span><span><span class="tk-k">await<\/span> <span class="tk-f">send<\/span>/);
        // Side by side: the line and the one in its place in one row; the new line without one faces a gap.
        assert.match(page.text, /<div class="git-diff-row"><div class="git-diff-cell git-diff-gap" aria-hidden="true"><\/div><div class="git-diff-cell git-diff-right is-add">\+<span class="tk-k">if<\/span>/);
        assert.match(page.text, /<div class="git-diff-row"><div class="git-diff-cell git-diff-left is-del">-<span class="tk-k">await<\/span>[^\n]*?<\/div><div class="git-diff-cell git-diff-right is-add">\+<span class="tk-k">await<\/span>/);
        assert.match(page.text, /<div class="git-diff-row"><div class="git-diff-cell git-diff-left is-del">-<span class="tk-f">log<\/span>[^\n]*?<\/div><div class="git-diff-cell git-diff-right is-add">\+<span class="tk-f">log<\/span><span class="tk-p">\(<\/span><span class="tk-s">&quot;sent&quot;<\/span><span class="tk-p"><mark class="git-word-add">,<\/mark>/);
        assert.match(page.text, /<div class="git-diff-row"><div class="git-diff-cell git-diff-across is-hunk">@@ /, 'a hunk\'s head runs across both');
        assert.match(page.text, /data-git-diff-toggle aria-pressed="false">Side by side<\/button>/);

        // A change's diff marks the words too.
        await t.ctx.git.commitFiles('sam', 'pairs', { branch: 'quiet-log', base: 'main', message: 'Log', author,
            files: [{ path: 'send.js', content: 'const post = await load(id);\nif (post.draft) return;\nawait send(post, { quiet: true });\nlog("sent", post.slug);\n' }] });
        const cmp = await t.get('/sam/pairs/compare/main...quiet-log');
        assert.equal(cmp.status, 200);
        assert.match(cmp.text, /<span class="tk-s">&quot;sent&quot;<\/span><span class="tk-p">,<\/span> post<span class="tk-p">\.<\/span><span class="tk-a"><mark class="git-word-del">id<\/mark><\/span>/);
        assert.match(cmp.text, /post<span class="tk-p">\.<\/span><span class="tk-a"><mark class="git-word-add">slug<\/mark><\/span>/);

        // Every line changed in a large file: shown at once.
        const lots = await t.ctx.git.commitFiles('sam', 'pairs', { branch: 'main', base: 'main', message: 'Lots', author,
            files: [{ path: 'big.txt', content: `${'x'.repeat(49)}y\n`.repeat(3000) }] });
        const started = Date.now();
        const big = await t.get(`/sam/pairs/commit/${lots.sha}`);
        assert.equal(big.status, 200);
        assert.ok(Date.now() - started < 5000, 'a large diff is shown at once');
        console.log('diff pairs: a changed line beside the one it replaced, changed words marked, side by side from 1100 px, no diff --git head');
    } finally { await t.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
