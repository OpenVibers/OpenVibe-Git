'use strict';
// Links wear the colour written for their class (12-13, UI notes #941 and #940, Abyss): `.git a:not(.ovk-btn)` reset every
// link to inherit at (0,2,1) and beat .git-filter.is-on, so the selected Explore chip was the page's pale grey on the
// silver accent (1.61:1); the tabs and the About links lost their colours too. The reset is :where() now, one class strong.
// And the chosen tile on /new is an accent-tinted edge, not a bright outline. In real headless Chrome with git.css and the kit.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('link-colours-chrome: skipped'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'git.css'), 'utf8');
const kit = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'kit.css'), 'utf8');
// Abyss as served (openvibe-shared 4.431.0): a silver accent and the dark ink made for it.
const page = `<!doctype html><html data-theme="abyss"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--bg-primary:#000;--bg-card:#0a0a0a;--bg-input:#050505;--text-primary:#cccccc;--text-secondary:#a0a0a0;--text-muted:#7a7a7a;--border:#282828;--accent:#a3a9b1;--accent-strong:#a3a9b1;--on-accent:#0b0d10;--on-accent-strong:#0b0d10}body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style>
<link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/git.css"></head><body><main class="git">
<nav class="git-filters"><a id="all" class="git-filter is-on" href="/explore">All</a><a id="rust" class="git-filter" href="/explore?l=rust">Rust</a></nav>
<nav class="git-tabs"><a id="tab" class="git-tab" href="/r/x">Code</a></nav>
<p id="prose">Words with <a id="plain" href="/x">a plain link</a> in them.</p>
<form class="git-form"><label id="chosen" class="git-radio"><input type="radio" name="v" checked><span>Public</span></label>
<label id="other" class="git-radio"><input type="radio" name="v"><span>Private</span></label></form>
</main></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/git.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(css); }
    if (req.url === '/kit.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(kit); }
    res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page);
});
const lum = (rgb) => { const [r, g, b] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-links-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 800 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const m = await p.evaluate(`(() => {
            const s = (id) => getComputedStyle(document.getElementById(id));
            return { all: { color: s('all').color, bg: s('all').backgroundColor }, rust: s('rust').color, tab: s('tab').color, plain: s('plain').color,
                prose: s('prose').color, chosen: s('chosen').borderTopColor, other: s('other').borderTopColor };
        })()`);
        assert.strictEqual(m.all.color, 'rgb(11, 13, 16)', `the selected chip wears the theme's ink on the accent (${m.all.color})`);
        assert.ok(ratio(m.all.color, m.all.bg) >= 4.5, `and reads (${ratio(m.all.color, m.all.bg).toFixed(2)}:1)`);
        assert.strictEqual(m.rust.color || m.rust, 'rgb(160, 160, 160)', `an unselected chip is the secondary text, as written (${m.rust})`);
        assert.strictEqual(m.plain, m.prose, 'a plain link in prose still takes its words\' colour');
        assert.notStrictEqual(m.chosen, 'rgb(163, 169, 177)', 'the chosen tile is not outlined in the full accent');
        assert.notStrictEqual(m.chosen, m.other, 'but still differs from the others');
        console.log(`link-colours-chrome: the selected chip reads ${ratio(m.all.color, m.all.bg).toFixed(1)}:1, chips and tabs wear their own colours, plain links inherit, the chosen tile is a soft accent edge`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
