'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('scroll-strips-cold-chrome: skipped (no Chrome)'); process.exit(0); }
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'git.js'), 'utf8');
const page = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}#s{display:flex;gap:8px;width:340px;overflow:auto;white-space:nowrap}#s a{flex:none;width:70px;display:inline-block}</style></head><body><nav id="s" data-ov-scroll="strip"><a>one</a><a>two</a><a>three</a></nav><script src="/git.js"></script></body></html>`;
const server = http.createServer((req, res) => {
  if (req.url === '/git.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(js); }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
(async () => {
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-strips-'));
  const b = await h.launch({ tmpDir: tmp });
  try {
    const p = await h.openPage(b, await b.newContext(), { width: 390, height: 800 });
    await p.goto(`http://127.0.0.1:${server.address().port}/`, { maxMs: 8000 });
    const cls = () => p.evaluate(`(() => { const s = document.getElementById('s'); return { prev: s.classList.contains('ovs-can-prev'), next: s.classList.contains('ovs-can-next'), sw: s.scrollWidth, cw: s.clientWidth }; })()`);
    let r = await cls();
    assert.strictEqual(r.next, false, 'fits cold: no next'); assert.strictEqual(r.prev, false, 'fits cold: no prev'); assert.ok(r.sw <= r.cw + 2);
    await p.evaluate(`(() => { const s = document.getElementById('s'); for (let i = 0; i < 8; i++) { const a = document.createElement('a'); a.textContent = 'more ' + i; s.appendChild(a); } return 1; })()`);
    await h.eventually(async () => { r = await cls(); assert.strictEqual(r.next, true, 'late overflow shows next without scroll'); assert.strictEqual(r.prev, false, 'starts at left'); }, 'cold-late-overflow-fit-both-ends');
    await p.evaluate(`(() => { const s = document.getElementById('s'); s.scrollLeft = s.scrollWidth; s.dispatchEvent(new Event('scroll')); return 1; })()`);
    await h.eventually(async () => { r = await cls(); assert.strictEqual(r.prev, true, 'scrolled to end shows prev'); assert.strictEqual(r.next, false, 'at end hides next'); });
    await p.evaluate(`(() => { const s = document.getElementById('s'); [...s.querySelectorAll('a')].slice(2).forEach((a) => a.remove()); s.scrollLeft = 0; return 1; })()`);
    await h.eventually(async () => { r = await cls(); assert.strictEqual(r.next, false, 'shrinking back hides next'); assert.strictEqual(r.prev, false, 'shrinking back hides prev'); });
    console.log('scroll-strips-cold-chrome: cold-late-overflow-fit-both-ends ok');
  } finally { await b.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
