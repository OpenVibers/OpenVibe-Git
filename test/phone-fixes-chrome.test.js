'use strict';
// Three of Codex's notes on git.openvibe.codes (12-13), in a real headless Chrome with the real git.css and the kit:
//   #702 Explore at 390 px: the language picker stays on the screen (the search row's one column is the screen's);
//   #704 a README with a wide block: the page does not grow past the screen, the block scrolls inside itself;
//   #705 New repository on Abyss (white accent): the kit's own dark words on the fill, not the page's light grey.
//   node test/phone-fixes-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('phone-fixes-chrome: skipped'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'git.css'), 'utf8');
const kit = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'kit.css'), 'utf8');
const long = 'A language with a very long name that never ends on a phone screen';
const page = `<!doctype html><html data-theme="abyss"><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{--bg-primary:#000;--bg-card:#0a0a0a;--bg-input:#050505;--text-primary:#cccccc;--text-muted:#7a7a7a;--border:#1a1a1a;--accent:#ffffff;--accent-strong:#ffffff;--on-accent:#0b0d10;--on-accent-strong:#0b0d10}body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style>
<link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/git.css"></head><body><main class="git">
<div class="git-home"><div class="git-actions"><a id="new" class="ovk-btn ovk-btn--primary" href="/new">New repository</a></div></div>
<div class="git-explore"><form class="git-search"><label class="git-search-box"><input type="search" name="q"></label>
<select id="lang" name="language"><option>Every language</option><option>${long}</option></select><select name="sort"><option>Trending</option></select>
<button id="search-go" class="ovk-btn ovk-btn--primary" type="submit">Search</button></form></div>
<form class="git-codesearch" method="get" role="search"><input type="search" name="q"><button class="ovk-btn ovk-btn--primary" type="submit">Search code</button></form>
<div class="git-repo"><div class="git-repo-grid"><div><section class="git-readme"><div class="git-md"><p>Prose that must stay readable on a phone.</p>
<pre id="wide">${'x'.repeat(400)}</pre><table><tr>${'<td>cell with words</td>'.repeat(30)}</tr></table></div></section></div><aside>side</aside></div></div>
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
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'git-phone-')) });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 900 });
        await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 6000 });
        const m = await p.evaluate(`(() => {
            const lang = document.getElementById('lang').getBoundingClientRect();
            const wide = document.getElementById('wide');
            const btn = getComputedStyle(document.getElementById('new'));
            const go = document.getElementById('search-go').getBoundingClientRect();
            const box = document.querySelector('.git-search-box').getBoundingClientRect();
            return { goRight: Math.round(go.right), goBelow: go.top >= box.bottom - 1, form: getComputedStyle(document.querySelector('form.git-search')).display,
                code: getComputedStyle(document.querySelector('form.git-codesearch')).display,
                doc: document.documentElement.scrollWidth, langRight: Math.round(lang.right), readme: Math.round(document.querySelector('.git-readme').getBoundingClientRect().width),
                wideScrolls: wide.scrollWidth > wide.clientWidth && getComputedStyle(wide).overflowX === 'auto', color: btn.color, bg: btn.backgroundColor };
        })()`);
        assert.ok(m.langRight <= 390, `#702: the language picker ends on the screen (${m.langRight} px)`);
        // #915 (12-13): the code search's pill shared .git-search and its display: flex won; Search hung off the screen.
        assert.strictEqual(m.form, 'grid', `#915: Explore's search is the one-column grid (${m.form})`);
        assert.ok(m.goRight <= 390 && m.goBelow, `#915: Search ends on the screen, under the box (right ${m.goRight} px)`);
        assert.strictEqual(m.code, 'flex', 'the code search keeps its pill');
        assert.ok(m.readme <= 390, `#704: the README is the screen's width (${m.readme} px)`);
        assert.strictEqual(m.wideScrolls, true, '#704: a wide block scrolls inside itself');
        assert.strictEqual(m.doc, 390, `no sideways scroll (${m.doc} px)`);
        const bg = /rgba?\(0, 0, 0, 0\)/.test(m.bg) ? 'rgb(255, 255, 255)' : m.bg;
        const c = ratio(m.color, bg);
        assert.ok(c >= 4.5, `#705: New repository reads on its fill (${m.color} on ${bg}: ${c.toFixed(2)}:1)`);
        console.log('phone-fixes-chrome: the picker and the README fit 390 px; the primary button reads on Abyss');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
