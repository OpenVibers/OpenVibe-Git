'use strict';

// The public /llms.txt handler, with an invented official catalogue and no server, accounts or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const agentDocs = require('../server/agent-descriptor');
const { sites } = require(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'crawl-sites.json'));
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'http', 'pages.js'), 'utf8');
const from = src.indexOf("    r.get('/llms.txt',");
const to = src.indexOf('    // The full text for language models', from);
assert.ok(from >= 0 && to > from, 'find the actual public text handler');

async function documentFor(baseUrl, official) {
    const config = { baseUrl };
    let route, text, type;
    vm.runInNewContext(src.slice(from, to), {
        require, agentDocs, config, repos: { official: async () => official }, h: x => x,
        r: { get: (url, handler) => { assert.equal(url, '/llms.txt'); route = handler; } },
    });
    assert.equal(typeof route, 'function');
    await route({}, { type: value => { type = value; return { send: value => { text = value; } }; } });
    assert.equal(type, 'text/plain');
    return text;
}

(async () => {
    const base = 'https://git.openvibe.codes';
    const official = [{ full_name: 'openvibers/fixture', description: 'A public fixture.' }, { full_name: 'openvibers/empty' }];
    for (const origin of [base, 'http://localhost:5250']) {
        const text = await documentFor(origin + '/', official);
        assert.match(text, /^# OpenVibe Git\n\n> Git for OpenVibe:/);
        assert.ok(text.includes(`- [openvibers/fixture](${origin}/openvibers/fixture): A public fixture.`));
        assert.ok(text.includes(`- [openvibers/empty](${origin}/openvibers/empty): The OpenVibe projects.`));
        assert.ok(text.includes(agentDocs.forAgents({ baseUrl: origin }).trim()), 'preserve the existing agent block');
        assert.equal((text.match(/^## For AI agents$/gm) || []).length, 1);
        const directory = /^## The rest of OpenVibe\n([\s\S]*?)(?=^## Optional$)/m.exec(text);
        assert.ok(directory, 'the shared directory precedes Optional');
        const links = [...directory[1].matchAll(/^- \[[^\n]+?\]\((https?:\/\/[^)]+)\): [^\n]+\. Map: (https?:\/\/\S+)$/gm)];
        const expected = sites.filter(site => site.id !== 'git');
        assert.equal(links.length, expected.length, 'exactly one link for every other catalogued site');
        for (const site of expected) {
            const normalized = new URL(site.url).href;
            const map = new URL('/llms.txt', normalized).href;
            assert.equal(links.filter(([, url, target]) => new URL(url).href === normalized && target === map).length, 1, site.id);
        }
        assert.ok(!links.some(([, url]) => new URL(url).hostname === 'git.openvibe.codes'), 'Git never names itself in the directory');
        assert.equal((text.match(/^## The rest of OpenVibe$/gm) || []).length, 1);
        assert.equal((text.match(/^## What an agent can do here$/gm) || []).length, 1);
        assert.ok(text.indexOf('## Command line') < text.indexOf('## Optional'));
        assert.ok(text.includes(`- [Full text (llms-full.txt)](${origin}/llms-full.txt): each official repository's README`));
        const recipe = /## Command line\n\nPublic Git JSON and Markdown with curl and jq:\n\n```sh\n([\s\S]*?)```/.exec(text);
        assert.ok(recipe, 'the original fenced code block remains text');
        assert.deepEqual(recipe[1].trim().split('\n'), [
            `curl -fsS "${origin}/openapi.json" | jq '.paths | keys | length'`,
            `curl -fsS "${origin}/api/v1/repos?limit=5" | jq '.repositories | length'`,
            `curl -fsS "${origin}/docs.md" | head -20`,
        ]);
    }
    const empty = await documentFor(base, []);
    assert.ok(empty.includes('## The rest of OpenVibe'), 'an empty repository list still names the other sites');
    assert.ok(!empty.includes('openvibers/fixture'));
    console.log('llms site directory: both origins, all other sites once, original links and code text preserved');
})().catch(error => { console.error(error); process.exitCode = 1; });
