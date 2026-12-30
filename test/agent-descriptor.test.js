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
            '/api/v1/official/licensing',
        ];
        assert.deepEqual(Object.keys(specRes.json().paths).sort(), expectedPaths.slice().sort(), 'OpenAPI path count is the actual ten routes');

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

        const docsReader = t.asUser('docs-reader');
        const bothVary = (response, label) => {
            const vary = String(response.headers.get('vary') || '').split(',').map((v) => v.trim().toLowerCase());
            assert.ok(vary.includes('accept'), `${label}: Vary: Accept (${response.headers.get('vary')})`);
            assert.ok(vary.includes('cookie'), `${label}: Vary: Cookie (${response.headers.get('vary')})`);
        };
        const checkDocs = (response, label, { markdown = false, named = false, signedIn = false, head = false } = {}) => {
            assert.equal(response.status, 200, label + ': status');
            bothVary(response, label + ': Vary');
            const type = response.headers.get('content-type') || '';
            const cache = response.headers.get('cache-control') || '';
            if (markdown) {
                assert.match(type, /^text\/markdown/, label + ': Markdown type');
                assert.match(cache, named ? /public, max-age=300/ : /private, max-age=300/, label + ': Markdown Cache-Control');
                if (head) assert.equal(response.text, '', label + ': HEAD has no body');
                else assert.match(response.text, /^# OpenVibe Git API/);
            } else {
                assert.match(type, /^text\/html/, label + ': HTML type');
                assert.match(cache, /no-store/, label + ': HTML Cache-Control');
                if (head) assert.equal(response.text, '', label + ': HEAD has no body');
                else assert.match(response.text, /<h1[^>]*>OpenVibe Git API<\/h1>/);
            }
            const etag = response.headers.get('etag');
            assert.ok(etag, label + ': ETag');
            return etag;
        };
        const conditional = async (path, opts, etag, label) => {
            // Node's fetch adds Cache-Control: no-cache to conditional requests, which makes Express ignore If-None-Match;
            // send an empty field so the server evaluates the validator as a real revalidating client does.
            const response = await t.get(path, { ...opts, headers: { ...(opts.headers || {}), 'if-none-match': etag, 'cache-control': '' } });
            assert.equal(response.status, 304, label + ': 304');
            assert.equal(response.text, '', label + ': 304 has no body');
            bothVary(response, label + ': 304 Vary');
            assert.ok(response.headers.get('cache-control'), label + ': 304 keeps Cache-Control');
            return response;
        };

        // HTML docs: guest and signed-in GET/HEAD stay HTML, retain Accept and Cookie, and stay no-store.
        const htmlCases = [
            ['guest Accept HTML GET', null, { headers: { accept: 'text/html' } }],
            ['guest Accept HTML HEAD', null, { method: 'HEAD', headers: { accept: 'text/html' } }],
            ['guest default docs GET', null, {}],
            ['signed-in Accept HTML GET', docsReader, { headers: { accept: 'text/html' } }],
            ['signed-in Accept HTML HEAD', docsReader, { method: 'HEAD', headers: { accept: 'text/html' } }],
            ['signed-in default docs GET', docsReader, {}],
        ];
        for (const [label, as, opts] of htmlCases) {
            const o = { ...(as ? { as } : {}), ...opts };
            const r = await t.get('/docs', o);
            const etag = checkDocs(r, label, { signedIn: !!as, head: o.method === 'HEAD' });
            await conditional('/docs', o, etag, label + ' conditional');
        }

        // Negotiated Markdown by Accept and by query, guest and signed-in GET/HEAD, all with both Vary fields.
        const markdownCases = [
            ['guest Accept markdown GET', '/docs', null, { headers: { accept: 'text/markdown' } }],
            ['guest Accept markdown HEAD', '/docs', null, { method: 'HEAD', headers: { accept: 'text/markdown' } }],
            ['signed-in Accept markdown GET', '/docs', docsReader, { headers: { accept: 'text/markdown' } }],
            ['signed-in Accept markdown HEAD', '/docs', docsReader, { method: 'HEAD', headers: { accept: 'text/markdown' } }],
            ['guest query markdown GET', '/docs?format=markdown', null, {}],
            ['guest query markdown HEAD', '/docs?format=markdown', null, { method: 'HEAD' }],
            ['signed-in query markdown GET', '/docs?format=markdown', docsReader, {}],
            ['signed-in query markdown HEAD', '/docs?format=markdown', docsReader, { method: 'HEAD' }],
        ];
        for (const [label, path, as, opts] of markdownCases) {
            const o = { ...(as ? { as } : {}), ...opts };
            const r = await t.get(path, o);
            const etag = checkDocs(r, label, { markdown: true, head: o.method === 'HEAD' });
            await conditional(path, o, etag, label + ' conditional');
        }

        // Named /docs.md stays public for guests and signed-in readers, GET and HEAD, including 304.
        for (const [who, as] of [['guest', null], ['signed-in', docsReader]]) for (const method of ['GET', 'HEAD']) {
            const o = { ...(as ? { as } : {}), ...(method === 'HEAD' ? { method } : {}) };
            const label = `${who} named .md ${method}`;
            const r = await t.get('/docs.md', o);
            const etag = checkDocs(r, label, { markdown: true, named: true, head: method === 'HEAD' });
            await conditional('/docs.md', o, etag, label + ' conditional');
        }

        // Both warm orders (HTML then Markdown, Markdown then HTML) for guests and signed-in readers, and
        // cross-representation validators: neither body's ETag may answer 304 for the other representation.
        for (const [who, as] of [['guest', null], ['signed-in', docsReader]]) {
            const base = as ? { as } : {};
            const htmlOpts = { ...base, headers: { accept: 'text/html' } };
            const acceptMd = { ...base, headers: { accept: 'text/markdown' } };
            const queryMd = { ...base };
            for (const order of ['HTML then Markdown', 'Markdown then HTML']) {
                let html, markdown;
                if (order === 'HTML then Markdown') {
                    html = await t.get('/docs', htmlOpts);
                    markdown = await t.get('/docs', acceptMd);
                } else {
                    markdown = await t.get('/docs', acceptMd);
                    html = await t.get('/docs', htmlOpts);
                }
                const htmlEtag = checkDocs(html, `${who} ${order} HTML`, { signedIn: !!as });
                const mdEtag = checkDocs(markdown, `${who} ${order} Markdown`, { markdown: true });
                assert.notEqual(htmlEtag, mdEtag, `${who} ${order}: HTML and Markdown have different validators`);
                for (const [kind, path, opts, etag] of [
                    ['Accept Markdown with HTML validator', '/docs', acceptMd, htmlEtag],
                    ['query Markdown with HTML validator', '/docs?format=markdown', queryMd, htmlEtag],
                    ['HTML with Markdown validator', '/docs', htmlOpts, mdEtag],
                ]) {
                    const crossed = await t.get(path, { ...opts, headers: { ...(opts.headers || {}), 'if-none-match': etag } });
                    assert.equal(crossed.status, 200, `${who} ${order}: ${kind} is not 304`);
                    bothVary(crossed, `${who} ${order}: ${kind}`);
                    if (kind.includes('HTML with')) assert.match(crossed.text, /<h1[^>]*>OpenVibe Git API<\/h1>/);
                    else assert.match(crossed.text, /^# OpenVibe Git API/);
                }
                for (const [label, path, opts, etag] of [
                    ['HTML', '/docs', htmlOpts, htmlEtag],
                    ['Accept Markdown', '/docs', acceptMd, mdEtag],
                    ['query Markdown', '/docs?format=markdown', queryMd, markdown.headers.get('etag')],
                ]) {
                    for (const method of ['GET', 'HEAD']) {
                        await conditional(path, { ...opts, ...(method === 'HEAD' ? { method } : {}) }, etag, `${who} ${order} ${label} ${method}`);
                    }
                }
            }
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
