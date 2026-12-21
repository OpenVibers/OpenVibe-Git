'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const harness = require('openvibe-shared/browser-harness');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { BUILTIN_THEMES } = require(path.join(shared, 'builtin-themes.js'));
const ci = require('../server/views/ci');

if (process.env.OV_SKIP_BROWSER === '1' || !harness.findChrome()) {
    console.log('ci-reason-chrome: skipped (no Chrome)');
    process.exit(0);
}

const reasons = [
    'Replaced by a newer run.',
    'The replacement commit passed all of its checks. '.repeat(6).slice(0, 239) + '.',
    `Superseded by ${'a'.repeat(40)}`,
    `Superseded by ${'b'.repeat(64)}`,
];
assert.equal(reasons[1].length, 240);
const row = { owner_username: 'openvibers', name: 'openvibe-git', visibility: 'public' };
const runs = reasons.map((description, i) => ({
    id: i + 1, repo: 'openvibers/openvibe-git', branch: 'main', sha: 'c'.repeat(40),
    state: 'superseded', finished_at: '2026-12-20T00:00:00Z', description,
}));
const assets = {
    '/git.css': fs.readFileSync(path.join(__dirname, '../public/css/git.css')),
    '/kit.css': fs.readFileSync(path.join(shared, 'kit.css')),
};
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (assets[url.pathname]) {
        res.writeHead(200, { 'Content-Type': 'text/css' }).end(assets[url.pathname]);
        return;
    }
    const theme = BUILTIN_THEMES.find((item) => item.id === url.searchParams.get('theme'));
    if (!theme) { res.writeHead(404).end(); return; }
    const variables = Object.entries(theme.variables).map(([key, value]) => `${key}:${value}`).join(';');
    const body = url.pathname === '/ci'
        ? ci.board({ running: [], queued: [], recent: runs, day: { runs: runs.length } })
        : ci.run({ row, run: runs[Number(url.pathname.split('/').at(-1)) - 1] });
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
<html data-theme="${theme.id}" data-theme-mode="${theme.mode}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${variables}}body{margin:0;background:var(--bg-primary);color:var(--text-primary)}</style>
<link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/git.css">
<main class="git">${body}</main></html>`);
});

async function readable(page, selector, expected, context) {
    const result = await page.evaluate(`(() => {
        const items = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const viewport = document.documentElement.clientWidth;
        return {
            overflow: document.documentElement.scrollWidth - viewport,
            items: items.map((element) => {
                const range = document.createRange();
                range.selectNodeContents(element);
                const box = element.closest('.git-ci-row, .git-page-head').getBoundingClientRect();
                return {
                    text: element.textContent,
                    visible: [...range.getClientRects()].every(rect =>
                        rect.left >= box.left - 1 && rect.right <= Math.min(box.right, viewport) + 1),
                };
            }),
        };
    })()`);
    assert.equal(result.items.length, expected.length, context);
    result.items.forEach((item, i) => {
        assert.ok(item.text.startsWith(expected[i]), `${context}: full reason ${i + 1} is present`);
        assert.ok(item.visible, `${context}: reason ${i + 1} extends outside its card`);
    });
    assert.equal(result.overflow, 0, `${context}: no horizontal scrolling`);
}

(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-ci-reason-'));
    let browser;
    try {
        browser = await harness.launch({ tmpDir });
        const origin = `http://127.0.0.1:${server.address().port}`;
        for (const width of [390, 1280]) {
            const page = await harness.openPage(browser, await browser.newContext(), { width, height: 850 });
            for (const theme of ['paper', 'vibe']) {
                await page.goto(`${origin}/ci?theme=${theme}`, { maxMs: 10000 });
                await readable(page, '.git-ci-row > .git-muted', reasons, `board ${width} ${theme}`);
                for (const [index, reason] of reasons.entries()) {
                    await page.goto(`${origin}/openvibers/openvibe-git/ci/${index + 1}?theme=${theme}`, { maxMs: 10000 });
                    await readable(page, '.git-page-head p > .git-muted', [reason], `detail ${width} ${theme}`);
                }
            }
        }
        console.log('ci-reason-chrome: all four reasons fit the board and detail in Paper and Vibe at 390px and 1280px');
    } finally {
        await browser?.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
