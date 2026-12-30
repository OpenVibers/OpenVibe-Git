'use strict';
/**
 * Link reports a clone's steps over HTTP, and two reports can be in flight at once: a slow "cloning 97%" and the
 * "done" right after it, or "approved" and "refused" from two Link windows. Each report moves the request only from
 * the state it read; a report that lost the race answers with what the request now is and changes nothing. Both
 * routes are checked: the `openvibe-link clone` link and the computer's own watch.
 *
 * The race is made exact: the store holds the slow report's write until the other report has been written, so the
 * slow one read the request before the other changed it.
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');

const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

(async () => {
    let nowMs = Date.now();
    const t = await boot({ now: () => nowMs });
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'demo', description: 'A demo.', starter: 'empty', visibility: 'public' });
        // Hold the next state write to `state` (a clone step, or the two-minute 'expired') until `release()`;
        // `reached` settles once it is held. Several holds can be armed at once.
        const store = t.ctx.store;
        const plainExecute = store.execute;
        const holds = [];
        store.execute = async (q, v) => {
            const target = typeof q === 'string' && q.startsWith('UPDATE git_clone_requests SET state = ')
                ? (q.startsWith("UPDATE git_clone_requests SET state = 'expired'") ? 'expired' : v && v[0]) : null;
            const i = target ? holds.findIndex((h) => h.state === target) : -1;
            if (i >= 0) {
                const [h] = holds.splice(i, 1);
                h.reached();
                await h.gate;
            }
            return plainExecute(q, v);
        };
        const hold = (state) => {
            const h = { state };
            h.gate = new Promise((r) => { h.release = r; });
            const at = new Promise((r) => { h.reached = r; });
            holds.push(h);
            return { reached: at, release: () => h.release() };
        };
        const tokenRevoked = async () => {
            const row = await t.ctx.store.maybe("SELECT revoked_at FROM git_tokens WHERE label = 'clone sam/demo' ORDER BY created_at DESC LIMIT 1");
            return Boolean(row && row.revoked_at);
        };

        // ── The clone link (`openvibe-link clone`) ──────────
        {
            const made = await t.get('/api/v1/clone-requests', { as: sam, json: { repo: 'sam/demo' } });
            const { request, link } = made.json();
            const page = async () => (await t.get(`/api/v1/clone-requests/${request.id}`, { as: sam })).json().request;
            assert.equal((await post(link.url, { state: 'approved' })).status, 200);
            assert.equal((await post(link.url, { state: 'cloning', progress: { percent: 10, line: 'Receiving objects: 10%' } })).status, 200);

            // A late progress line read the request before "done" was written, and writes after it.
            const slow = hold('cloning');
            const lateLine = post(link.url, { state: 'cloning', progress: { percent: 97, line: 'Receiving objects: 97%' } });
            await slow.reached;
            const done = await post(link.url, { state: 'done', path: '/home/sam/OpenVibe/demo' });
            assert.equal((await done.json()).request.state, 'done');
            slow.release();
            const lateAnswer = await lateLine;
            assert.equal(lateAnswer.status, 200);
            assert.equal((await lateAnswer.json()).request.state, 'done', 'the late report is told the clone is done');
            const after = await page();
            assert.equal(after.state, 'done', 'a late progress line does not bring a finished clone back to cloning');
            assert.equal(after.path, '/home/sam/OpenVibe/demo');
            assert.ok(await tokenRevoked(), 'the read token is revoked once the clone is done');
            const late = await (await fetch(link.url)).json();
            assert.equal(late.clone_url, undefined, 'a finished request never hands the clone URL out again');

            // "approved" from one Link window and "refused" from another: the refusal written first stands.
            const second = (await t.get('/api/v1/clone-requests', { as: sam, json: { repo: 'sam/demo' } })).json();
            const slowYes = hold('approved');
            const yes = post(second.link.url, { state: 'approved' });
            await slowYes.reached;
            const no = await post(second.link.url, { state: 'refused', reason: 'Not now.' });
            assert.equal((await no.json()).request.state, 'refused');
            slowYes.release();
            assert.equal((await (await yes).json()).request.state, 'refused', 'the approval that lost is told the request was refused');
            const final = (await t.get(`/api/v1/clone-requests/${second.request.id}`, { as: sam })).json().request;
            assert.equal(final.state, 'refused', 'a refusal is not undone by an approval sent at the same moment');
            assert.equal(final.reason, 'Not now.');
            assert.equal((await (await fetch(second.link.url)).json()).clone_url, undefined, 'a refused request hands no clone URL out');
        }

        // ── A computer's own watch ──────────────────────────
        {
            const madeMine = await t.get('/api/v1/machines', { as: sam, json: { name: 'sam-laptop' } });
            const mineURL = madeMine.json().link.url;
            const helloURL = new URL(mineURL); helloURL.pathname += '/hello';
            await post(helloURL, { name: 'sam-laptop', os: 'linux', repos: [] });
            const made = await t.get('/api/v1/repos/sam/demo/clone-to-machine', { as: sam, json: { machine: madeMine.json().machine.id } });
            const request = made.json().request;
            const reportURL = new URL(mineURL); reportURL.pathname += `/clone-requests/${request.id}`;
            const page = async () => (await t.get(`/api/v1/repos/sam/demo/clone-to-machine/${request.id}`, { as: sam })).json().request;
            assert.equal((await post(reportURL, { state: 'waiting' })).status, 200);
            assert.equal((await post(reportURL, { state: 'approved' })).status, 200);
            assert.equal((await post(reportURL, { state: 'cloning', progress: { percent: 40, line: 'Receiving objects: 40%' } })).status, 200);

            const slow = hold('cloning');
            const lateLine = post(reportURL, { state: 'cloning', progress: { percent: 97, line: 'Receiving objects: 97%' } });
            await slow.reached;
            const done = await post(reportURL, { state: 'done', path: '/home/sam/OpenVibe/demo', progress: { percent: 100, line: 'Cloned into demo' } });
            assert.equal((await done.json()).request.state, 'done');
            slow.release();
            const lateAnswer = await lateLine;
            assert.equal(lateAnswer.status, 200);
            assert.equal((await lateAnswer.json()).request.state, 'done', 'the late report is told the clone is done');
            const after = await page();
            assert.equal(after.state, 'done', 'the page shows the clone finished, not stuck at a late percentage');
            assert.equal(after.progress.percent, 100);
            assert.ok(await tokenRevoked());
        }

        // ── The two minutes run out while Link starts the clone ──
        {
            const made = (await t.get('/api/v1/clone-requests', { as: sam, json: { repo: 'sam/demo' } })).json();
            const id = made.request.id;
            nowMs += 60_000;
            assert.equal((await post(made.link.url, { state: 'approved' })).status, 200);
            // Link read the request in its last second and its "cloning" is on the way; the page's poll lands just
            // after the deadline and reads the request as still approved.
            nowMs += 59_000;
            const slowStart = hold('cloning');
            const starting = post(made.link.url, { state: 'cloning', progress: { percent: 1, line: 'Counting objects: 1%' } });
            await slowStart.reached;
            nowMs += 2_000;
            const slowExpiry = hold('expired');
            const poll = t.get(`/api/v1/clone-requests/${id}`, { as: sam });
            await slowExpiry.reached;
            slowStart.release();
            assert.equal((await (await starting).json()).request.state, 'cloning');
            slowExpiry.release();
            const seen = (await poll).json().request;
            assert.equal(seen.state, 'cloning', 'the page shows the clone that started, not "expired"');
            assert.equal(seen.progress.percent, 1);
            assert.equal(await tokenRevoked(), false, 'the running clone keeps its read token');
            assert.equal((await post(made.link.url, { state: 'done', path: '/home/sam/OpenVibe/demo' })).status, 200);
            assert.equal((await t.get(`/api/v1/clone-requests/${id}`, { as: sam })).json().request.state, 'done');
            assert.equal(await tokenRevoked(), true);
        }

        process.stdout.write('clone-report-race: ok\n');
    } finally {
        await t.close();
    }
})().catch((err) => { process.stderr.write(`${err && err.stack || err}\n`); process.exit(1); });
