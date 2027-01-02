'use strict';
// Code in the network's colours (2027-01-02): the file view, a commit's diff, a change's diff, blame, search hits and
// README code draw with openvibe-shared/ov-code, and highlight.js is gone. Code is never markup, a file past ov-code's
// budget is plain at once, line links stay, and /shared/ov-code.css is linked only on a page that has code.
//   node test/code-colour.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot } = require('./helpers/boot');
const { renderMarkdown: md } = require('../server/render/markdown');
const code = require('../server/render/code');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
assert.ok(!pkg.dependencies['highlight.js'], 'highlight.js is not a dependency');
assert.ok(!fs.existsSync(path.join(ROOT, 'server/render/highlight.js')), 'the highlight.js wrapper is gone');
assert.ok(!/hljs-/.test(fs.readFileSync(path.join(ROOT, 'public/css/git.css'), 'utf8')), 'no second copy of code colours');

// README code: ov-code's frame, escaped; a mark written in prose stays prose; a plain fence stays plain.
const readme = md('```js\nconst a = "<script>x</script>";\n```\n\novc0n0 and `ovcd` stay words.\n\n```\n<b>plain</b>\n```');
assert.match(readme, /<figure class="ovcd[^"]*" data-ovcd data-lang="js"/);
assert.match(readme, /<span class="tk-k">const<\/span>/);
assert.ok(readme.includes('&lt;script&gt;x&lt;/script&gt;') && !readme.includes('<script>'), 'code is never markup');
assert.match(readme, /<p>ovc0n0 and <code>ovcd<\/code> stay words\.<\/p>/);
assert.match(readme, /<pre class="md-code"><code[^>]*>&lt;b&gt;plain&lt;\/b&gt;<\/code><\/pre>/);

// A diff: a removed SQL comment is a line of code, not git's "--- a/" head; each side keeps its colour over lines.
const rows = code.diffRowsOf('diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1,2 @@\n select 1;\n--- gone\n+-- here\n');
assert.deepStrictEqual(rows.map((r) => r.side), [null, null, null, null, 'both', 'old', 'new', null]);
assert.deepStrictEqual(code.colourDiff(rows).slice(5, 7), ['<span class="tk-c">-- gone</span>', '<span class="tk-c">-- here</span>']);
// An unchanged line reads as the file it stands in: under a comment that was opened above it, it is a comment on the old side only.
{
    const d = code.colourDiff(code.diffRowsOf(['diff --git a/piece.js b/piece.js', '--- a/piece.js', '+++ b/piece.js', '@@ -1,3 +1,3 @@', '-/* disabled', '+// enabled', ' const value = 42;', ' // */'].join('\n')));
    assert.strictEqual(d.old[6], '<span class="tk-c">const value = 42;</span>', 'the old file had it in a comment');
    assert.ok(d[6].includes('<span class="tk-k">const</span>'), 'the new one runs it');
}
assert.deepStrictEqual(code.lines(['x = `a', 'b`;\r'], 'js'), ['x <span class="tk-p">=</span> <span class="tk-s">`a</span>', '<span class="tk-s">b`</span><span class="tk-p">;</span>']);

(async () => {
    const t = await boot();
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'colours', starter: 'static', visibility: 'public' });
        const big = `${'const x = 1; // a line\n'.repeat(12000)}`;
        const first = await t.ctx.git.commitFiles('sam', 'colours', { branch: 'main', base: 'main', message: 'Code', author: { name: 'Sam', email: 'sam@example.com' },
            files: [{ path: 'app.js', content: 'const a = "<img src=x onerror=alert(1)>";\nfunction go() {}\n' }, { path: 'big.js', content: big }] });
        const second = await t.ctx.git.commitFiles('sam', 'colours', { branch: 'main', base: 'main', message: 'Go on', author: { name: 'Sam', email: 'sam@example.com' },
            files: [{ path: 'app.js', content: 'const a = "<img src=x onerror=alert(1)>";\nfunction go() { return 2; }\n' }] });
        assert.ok(first.sha && second.sha);

        const file = await t.get('/sam/colours/blob?ref=main&path=app.js');
        assert.equal(file.status, 200);
        assert.match(file.text, /<div class="git-code ovcd" data-lang="js">/);
        assert.match(file.text, /<tr id="L2"><td class="git-ln"><a href="#L2" aria-label="Line 2">2<\/a><\/td><td class="git-code-line"><span class="tk-k">function<\/span> <span class="tk-f">go<\/span>/);
        assert.ok(file.text.includes('&lt;img src=x onerror=alert(1)&gt;') && !file.text.includes('<img src=x'), 'a file is never markup');
        assert.match(file.text, /· JavaScript<\/p>/);
        assert.match(file.text, /<link rel="stylesheet" href="\/shared\/ov-code\.css[^"]*">/, 'its look is linked');

        const started = Date.now();
        const large = await t.get('/sam/colours/blob?ref=main&path=big.js');
        assert.equal(large.status, 200);
        assert.ok(large.text.includes('id="L12000"') && !/class="git-code-line"><span class="tk-/.test(large.text), 'past the budget: plain, every line still there');
        assert.ok(Date.now() - started < 5000, 'and at once');

        const commit = await t.get(`/sam/colours/commit/${second.sha}`);
        assert.equal(commit.status, 200);
        assert.match(commit.text, /<div class="git-diff-line is-add"><span class="git-diff-sign">\+<\/span><span><span class="tk-k">function<\/span>/);
        assert.match(commit.text, /<div class="git-diff-line is-del"><span class="git-diff-sign">-<\/span><span><span class="tk-k">function<\/span>/);
        assert.match(commit.text, /git-diff-cell git-diff-right is-add">\+<span class="tk-k">function/, 'side by side, in colour too');

        const blame = await t.get('/sam/colours/blame/main/app.js');
        assert.equal(blame.status, 200);
        assert.match(blame.text, /<code><span class="tk-k">function<\/span> <span class="tk-f">go<\/span>/);

        const search = await t.get('/sam/colours/search?q=return');
        assert.equal(search.status, 200);
        assert.match(search.text, /<pre class="git-review-results ovcd">[^<]*<span class="tk-k">function<\/span>/);

        const home = await t.get('/');
        assert.equal(home.status, 200);
        assert.ok(!home.text.includes('ov-code.css'), 'a page without code does not link the look');
        console.log('code colour: file view, diff, blame, search and README code by ov-code; plain past the budget; highlight.js gone');
    } finally { await t.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
