'use strict';
// Plan-analytics-1219 P1: Git counts its own requests through the SDK collector and only when both env
// values are set. A service never fails to boot over counting.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { createAnalyticsCollector } = require('../server/analytics');

const CONFIG = { baseUrl: 'https://git.openvibe.codes', oauth: { clientId: 'git', clientSecret: 'shh' }, networkInternalUrl: 'http://network.test' };

(async () => {
    assert.strictEqual(createAnalyticsCollector({ config: CONFIG, env: {}, fetchImpl: () => { throw new Error('no fetch'); } }), null, 'no ANALYTICS_INGEST_URL means no collector');
    const warnings = [];
    assert.strictEqual(createAnalyticsCollector({
        config: CONFIG, log: { warn: (m) => warnings.push(m) }, fetchImpl: () => { throw new Error('no fetch'); },
        env: { ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest' },
    }), null, 'half-configured is off');
    assert.strictEqual(warnings.length, 1, 'one warning for half-configured');

    const noCredsWarnings = [];
    const ingestEnv = { ANALYTICS_INGEST_URL: 'https://network.test/api/v1/analytics/ingest', ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 23).toString('base64url') };
    assert.strictEqual(createAnalyticsCollector({
        config: { ...CONFIG, oauth: { clientId: 'git', clientSecret: '' } }, fetchImpl: () => { throw new Error('no fetch'); },
        env: ingestEnv, log: { warn: (m) => noCredsWarnings.push(m) },
    }), null, 'missing OAuth secret: no collector mounted');
    assert.strictEqual(noCredsWarnings.length, 1, 'one warning for missing service credentials');
    assert.strictEqual(createAnalyticsCollector({
        config: { ...CONFIG, networkInternalUrl: '' }, fetchImpl: () => { throw new Error('no fetch'); },
        env: ingestEnv, log: { warn() {} },
    }), null, 'missing Network internal URL: no collector mounted');

    const seen = { tokens: [], batches: [] };
    const fakeNetwork = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks).toString();
        if (req.url === '/oauth/token') {
            seen.tokens.push(new URLSearchParams(body).get('scope'));
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ access_token: 'svc-token-1', token_type: 'Bearer', expires_in: 3600 }));
        }
        if (req.url === '/api/v1/analytics/ingest') {
            seen.batches.push({ auth: req.headers.authorization, type: req.headers['content-type'], body: JSON.parse(body) });
            res.writeHead(202, { 'content-type': 'application/json' });
            return res.end('{"accepted":1}');
        }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => fakeNetwork.listen(0, '127.0.0.1', r));
    const networkUrl = `http://127.0.0.1:${fakeNetwork.address().port}`;
    const collector = createAnalyticsCollector({
        config: { ...CONFIG, networkInternalUrl: networkUrl }, fetchImpl: fetch,
        env: { ANALYTICS_INGEST_URL: `${networkUrl}/api/v1/analytics/ingest`, ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 23).toString('base64url') },
    });
    assert.ok(collector, 'configured collector mounts');
    const app = express();
    app.use(collector);
    app.get('/api/v1/repos/:owner/:name', (_req, res) => res.json({ ok: true }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const r = await fetch(`${base}/api/v1/repos/sam/scroll-demo?utm_source=menu`, { headers: { 'user-agent': 'test-ua', 'x-forwarded-for': '203.0.113.9' } });
        assert.strictEqual(r.status, 200);
        await collector.flush();
        await collector.stop();
        assert.strictEqual(seen.batches.length, 1, 'one event batch reached the Network ingest');
        assert.strictEqual(seen.tokens[0], 'network.analytics.ingest');
        assert.strictEqual(seen.batches[0].auth, 'Bearer svc-token-1');
        assert.match(seen.batches[0].type, /^application\/json/);
        const ev = seen.batches[0].body.events[0];
        assert.strictEqual(ev.site, 'git.openvibe.codes');
        assert.strictEqual(ev.route, '/api/v1/repos/:owner/:name');
        assert.strictEqual(ev.method, 'GET');
        assert.strictEqual(ev.status, 200);
        assert.match(ev.visitor, /^[a-f0-9]{64}$/);
        assert.strictEqual(ev.account, null);
        assert.ok(!JSON.stringify(seen.batches[0].body).includes('203.0.113.9'), 'the raw address is never sent');
    } finally {
        await new Promise((r) => server.close(r));
        await new Promise((r) => fakeNetwork.close(r));
    }
    console.log('analytics-collect: env-gated, scoped token, one hashed event, no raw address');
})().catch((e) => { console.error(e); process.exit(1); });
