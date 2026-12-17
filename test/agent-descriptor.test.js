'use strict';
const assert = require('node:assert/strict');
const { boot } = require('./helpers/boot');

(async () => {
    const t = await boot();
    try {
        const card = await t.get('/.well-known/agent.json');
        assert.equal(card.status, 200);
        const d = card.json();
        assert.equal(d.id, 'git');
        assert.match(d.purpose, /Host and browse Git repositories/);
        assert.equal(new URL(d.docs).pathname, '/docs');
        assert.equal(new URL(d.openapi).pathname, '/openapi.json');
        assert.equal(new URL(d.api).pathname, '/api/v1/repos');
        assert.equal(Object.hasOwn(d, 'mcp'), false, 'no native MCP route');
        const api = await t.get(new URL(d.openapi).pathname);
        assert.equal(api.status, 200);
        assert.equal(api.json().openapi, '3.1.0');
        assert.ok(api.json().paths['/api/v1/repos'].get);
        assert.equal((await t.get(new URL(d.api).pathname)).status, 200);
        const docs = await t.get('/docs');
        assert.equal(docs.status, 200);
        assert.match(docs.text, /<h1[^>]*>OpenVibe Git API<\/h1>/);
        assert.match(docs.text, /href="\/openapi.json"/);
        for (const r of [await t.get('/docs.md'), await t.get('/docs', { headers: { accept: 'text/markdown' } })]) {
            assert.equal(r.status, 200);
            assert.match(r.text, /^# OpenVibe Git API/);
            assert.match(r.text, /\n## For AI agents\n/);
        }
        const llms = await t.get('/llms.txt');
        assert.match(llms.text, /## For AI agents/);
        assert.match(llms.text, /\/\.well-known\/agent\.json\)/);
        assert.equal((await t.get('/mcp')).status, 404);
        assert.equal((await t.get('/other/unknown.md')).status, 404);
        process.stdout.write('Git agent manifest, docs, OpenAPI, Markdown, and negative routes passed\n');
    } finally { await t.close(); }
})().catch((err) => { process.stderr.write(String(err.stack || err) + '\n'); process.exitCode = 1; });
