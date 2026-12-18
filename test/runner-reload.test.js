'use strict';
// The runner reads git-ci.json again when it changes (12-18): raising concurrency from 1 to 3 brings workers 2 and 3
// claiming without a restart (a restart stops every run in flight).
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovci-reload-'));
const claims = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        if (req.url === '/api/v1/ci/repos') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ repositories: [] })); }
        if (req.url === '/api/v1/ci/runs/claim') {
            try { claims.push(JSON.parse(body).runner); } catch { /* ignore */ }
            res.statusCode = 204; return res.end();
        }
        res.statusCode = 404; res.end();
    });
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const conf = path.join(dir, 'git-ci.json');
    fs.writeFileSync(path.join(dir, 'token'), 'x'.repeat(40));
    const write = (concurrency, extra = {}) => fs.writeFileSync(conf, JSON.stringify({
        api: `http://127.0.0.1:${server.address().port}`, tokenFile: path.join(dir, 'token'), workRoot: path.join(dir, 'work'),
        stateFile: path.join(dir, 'state.json'), engine: 'bwrap', concurrency, pollMs: 200, depsCache: '', sharedCache: '', repos: {},
        ...extra,
    }));
    write(1);
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'runner', 'index.js')], {
        env: { ...process.env, GIT_CI_CONFIG: conf, GIT_CI_RELOAD_MS: '300' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
    try {
        assert.ok(await until(() => claims.length >= 3, 8000), `the runner claims (${out.slice(-300)})`);
        const host = os.hostname();
        assert.ok(claims.every((n) => n === `${host}/1`), `only worker 1 claims at concurrency 1: ${[...new Set(claims)]}`);
        claims.length = 0;
        await new Promise((r) => setTimeout(r, 50));
        write(3, { testSerialParallel: 2 });
        assert.ok(await until(() => new Set(claims).size >= 3, 8000), `after the change, three workers claim (${[...new Set(claims)]})`);
        assert.match(out, /configuration reloaded: concurrency/);
        assert.match(out, /configuration reloaded: [^\n]*testSerialParallel/, 'the Chrome-files setting reloads too (read per job)');
        console.log('runner reload: concurrency raised without a restart');
    } finally {
        child.kill('SIGTERM');
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
