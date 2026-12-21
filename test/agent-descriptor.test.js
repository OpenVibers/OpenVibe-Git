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
        const robots = await t.get('/robots.txt');
        assert.equal(robots.status, 200);
        for (const line of [
            '# Hello, agents and crawlers.',
            'The API reference has a Markdown twin: /docs.md',
            `# Site map and command line recipes: ${t.base}/llms.txt · all text: ${t.base}/llms-full.txt`,
            '# MCP and every OpenVibe site and tool: https://openvibe.network/agents',
        ]) assert.ok(robots.text.includes(line), `robots greeting: ${line}`);
        assert.ok(robots.text.includes(`Sitemap: ${t.base}/sitemap.xml`), 'robots keeps the sitemap');
        const llms = await t.get('/llms.txt');
        assert.match(llms.text, /## For AI agents/);
        assert.match(llms.text, /\/\.well-known\/agent\.json\)/);
        assert.equal((await t.get('/mcp')).status, 404);
        assert.equal((await t.get('/other/unknown.md')).status, 404);

        // Command line recipes: exact printed commands and fixed Node HTTP verification against the local fixture.
        const base = t.base;
        const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms.text);
        assert.ok(block, 'llms.txt has a fenced Command line shell block');
        const commands = block[1].split('\n').map((line) => line.trim()).filter((line) => line.startsWith('curl '));
        assert.deepEqual(commands, [
            `curl -fsS "${base}/openapi.json" | jq '.paths | keys | length'`,
            `curl -fsS "${base}/api/v1/repos?limit=5" | jq '.repositories | length'`,
            `curl -fsS "${base}/docs.md" | head -20`,
        ], 'all three complete printed recipes match exactly');
        assert.ok(llms.text.indexOf('## Command line') < llms.text.indexOf('## Optional'), 'command line comes before Optional');

        const specRes = await t.get('/openapi.json');
        assert.equal(specRes.status, 200);
        const expectedPaths = [
            '/api/v1/repos', '/api/v1/repos/{owner}/{name}', '/api/v1/repos/{owner}/{name}/tree', '/api/v1/repos/{owner}/{name}/blob',
            '/api/v1/repos/{owner}/{name}/commits', '/api/v1/repos/{owner}/{name}/archive/{ref}.tar.gz',
            '/api/v1/repos/{owner}/{name}/commits/{sha}/statuses', '/api/v1/repos/{owner}/{name}/insights', '/api/v1/tokens',
        ];
        assert.deepEqual(Object.keys(specRes.json().paths).sort(), expectedPaths.slice().sort(), 'OpenAPI path count is the actual nine routes');

        const sam = t.asUser('cmd-demo');
        for (let i = 0; i < 6; i++) await t.ctx.repos.create({ actor: sam, name: `recipe-demo-${i}`, starter: 'empty', visibility: 'public' });
        const reposRes = await t.get('/api/v1/repos?limit=5');
        assert.equal(reposRes.status, 200);
        assert.match(reposRes.headers.get('content-type') || '', /application\/json/);
        const repos = reposRes.json().repositories;
        assert.equal(repos.length, 5, 'repos recipe jq .repositories | length returns the limit of five');
        assert.equal(new Set(repos.map((r) => r.full_name)).size, 5, 'five distinct public repositories');
        const reposAll = (await t.get('/api/v1/repos?limit=10')).json().repositories;
        assert.ok(reposAll.length >= 6 && reposAll.slice(0, 5).every((r, i) => r.full_name === repos[i].full_name), 'limit returns the first five of the default trending list');

        const docsHtml = await t.get('/docs', { headers: { accept: 'text/html' } });
        assert.equal(docsHtml.status, 200);
        assert.match(docsHtml.headers.get('content-type') || '', /^text\/html/);
        const signedInDocs = await t.get('/docs', { as: t.asUser('docs-reader'), headers: { accept: 'text/html' } });
        assert.match(signedInDocs.headers.get('cache-control') || '', /no-store/, 'signed-in HTML keeps its no-store policy');
        for (const response of [docsHtml, await t.get('/docs'), signedInDocs]) {
            const vary = String(response.headers.get('vary') || '').split(',').map((v) => v.trim().toLowerCase());
            assert.ok(vary.includes('accept'), 'HTML docs retains Vary: Accept for the Markdown twin: ' + response.headers.get('vary'));
            assert.ok(vary.includes('cookie'), 'HTML docs still varies on Cookie: ' + response.headers.get('vary'));
        }
        const docsMd = await t.get('/docs.md');
        assert.equal(docsMd.status, 200);
        assert.match(docsMd.headers.get('content-type') || '', /^text\/markdown/);
        const docsLines = docsMd.text.split('\n');
        const agentDocs = require('../server/agent-descriptor');
        const expectedDocs = (agentDocs.guide + '\n' + agentDocs.forAgents(t.config)).split('\n');
        assert.ok(docsLines.length >= 20, 'docs Markdown response has at least 20 lines');
        assert.deepEqual(docsLines.slice(0, 20), expectedDocs.slice(0, 20), 'docs.md first 20 lines are the exact guide opening');
        assert.ok(!/<\/?(?:html|head|body)\b/i.test(docsLines.slice(0, 20).join('\n')), 'docs recipe returns no HTML');
        assert.ok(docsMd.text.includes('## For AI agents'), 'docs twin carries the agent block');
        assert.match((await t.get('/docs', { headers: { accept: 'text/html' } })).headers.get('content-type') || '', /^text\/html/, 'HTML docs stays HTML after the twin was read');
        process.stdout.write('Git agent manifest, docs, OpenAPI, Markdown, command line recipes, and negative routes passed\n');
    } finally { await t.close(); }
})().catch((err) => { process.stderr.write(String(err.stack || err) + '\n'); process.exitCode = 1; });
