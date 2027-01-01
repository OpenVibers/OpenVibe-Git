'use strict';
/**
 * A mirror's page names its real GitHub source and its last sync, to an anon as much as to its owner, and never shows
 * the mirror as the original (plan 295; 01-01: the sync time only reached the owner's panel, and the source only came
 * with the GitHub card, which a refused or slow GitHub leaves out). What this proves:
 *   - an official mirror's page and its folders say "Copy of github.com/<owner>/<name>, the original" and when it
 *     last synced (the stored time, not now), with GitHub answering 503: the line does not wait on the card;
 *   - the chip says "official mirror", and the page's JSON-LD names GitHub as the code repository;
 *   - a failed last sync says so and keeps the older copy's time, without the error text;
 *   - a mirror made before any sync finished (no sync time) says it is not copied yet, not "synced never";
 *   - a repository that is not a mirror has no such line and names itself;
 *   - a private mirror is still 404 to an anon, with no GitHub name in it.
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');

(async () => {
    let githubCalls = 0;
    const fetchImpl = async (url, opts) => {
        if (!String(url).startsWith('https://api.github.com/')) return globalThis.fetch(url, opts);
        githubCalls += 1;
        return new Response('{}', { status: 503 });
    };
    const t = await boot({ fetchImpl });
    let checks = 0;
    const ok = (cond, msg) => { assert.ok(cond, msg); checks += 1; };
    try {
        const owner = t.asUser('sam');
        const mirror = async (name, source, { official = true, state = 'ready', syncedSql = "now() - interval '5 minutes'", error = null, visibility = 'public' } = {}) => {
            await t.ctx.repos.create({ actor: owner, name, description: 'A copy.', starter: 'app', visibility });
            await t.store.execute(
                `UPDATE git_repos SET official = ?, github_full_name = ?, mirror_url = ?, mirror_state = ?, mirror_error = ?,
                     mirror_last_synced_at = ${syncedSql} WHERE name = ?`,
                [official, source, `https://github.com/${source}.git`, state, error, name],
            );
        };
        const jsonLd = (text) => {
            const m = /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/.exec(text);
            const all = m ? [].concat(JSON.parse(m[1])) : [];
            return all.find((x) => x && x['@type'] === 'SoftwareSourceCode') || null;
        };
        const sourceLine = (text) => (/<p class="git-forked git-source" data-mirror-source>([\s\S]*?)<\/p>/.exec(text) || [])[1] || null;

        // An official mirror, GitHub refusing: an anon still reads where it comes from and when it last matched.
        await mirror('openvibe.live', 'OpenVibers/OpenVibe.Live');
        const pageRes = await t.get('/sam/openvibe.live');
        ok(pageRes.status === 200, `the mirror's page answers (${pageRes.status})`);
        ok(githubCalls > 0, 'the page asked GitHub for its card, and GitHub refused');
        ok(!pageRes.text.includes('git-gh-card'), 'no GitHub card: GitHub refused it');
        const line = sourceLine(pageRes.text);
        ok(line, 'the page has the mirror line without the card');
        ok(line.includes('Copy of <a href="https://github.com/OpenVibers/OpenVibe.Live" rel="noopener">github.com/OpenVibers/OpenVibe.Live</a>, the original.'), `it names the real source as the original: ${line}`);
        ok(/Synced <time datetime="[^"]+">5 min ago<\/time>\./.test(line), `it says the stored sync time, not now: ${line}`);
        ok(pageRes.text.includes('<span class="git-chip">official mirror</span>'), 'the chip says official mirror');
        ok(!pageRes.text.includes('<span class="git-chip">official</span>'), 'never a bare "official" chip on a mirror');
        const ld = jsonLd(pageRes.text);
        ok(ld && ld.codeRepository === 'https://github.com/OpenVibers/OpenVibe.Live', `JSON-LD names GitHub as the code repository: ${ld && ld.codeRepository}`);

        // Its folders say the same.
        const folder = await t.get('/sam/openvibe.live/tree?path=server');
        ok(folder.status === 200, `a folder of the mirror answers (${folder.status})`);
        ok((sourceLine(folder.text) || '').includes('github.com/OpenVibers/OpenVibe.Live</a>, the original'), 'a folder names the source too');

        // A failed last sync keeps the older copy and says so, but never the error text.
        await mirror('openvibe.chat', 'OpenVibers/OpenVibe.Chat', { state: 'error', syncedSql: "now() - interval '3 hours'", error: 'fatal: unable to access internal-host-detail' });
        const failed = await t.get('/sam/openvibe.chat');
        const failedLine = sourceLine(failed.text) || '';
        ok(/The last sync failed; this copy is from <time datetime="[^"]+">3 h ago<\/time>\./.test(failedLine), `a failed sync says so: ${failedLine}`);
        ok(!failed.text.includes('internal-host-detail'), 'the error text stays out of the page');

        // Made before any sync finished: no sync time, said plainly.
        await mirror('openvibe.codes', 'OpenVibers/OpenVibe.Codes', { state: 'syncing', syncedSql: 'NULL' });
        const fresh = sourceLine((await t.get('/sam/openvibe.codes')).text) || '';
        ok(fresh.includes('github.com/OpenVibers/OpenVibe.Codes</a>, the original. Not copied yet.'), `no sync yet is said plainly: ${fresh}`);
        ok(!/never/i.test(fresh), 'not "synced never"');

        // A person's own mirror (not official) is still a mirror.
        await mirror('is-odd', 'sindresorhus/is-odd', { official: false });
        const own = await t.get('/sam/is-odd');
        ok(own.text.includes('<span class="git-chip">mirror</span>'), 'a mirror that is not official has a mirror chip');
        ok((sourceLine(own.text) || '').includes('github.com/sindresorhus/is-odd</a>, the original'), 'and names its source');

        // Not a mirror: no line, and the page names itself.
        await t.ctx.repos.create({ actor: owner, name: 'here-first', description: 'Made here.', starter: 'app', visibility: 'public' });
        const here = await t.get('/sam/here-first');
        ok(!here.text.includes('data-mirror-source'), 'a repository made here has no mirror line');
        ok(!here.text.includes('>mirror</span>'), 'and no mirror chip');
        ok(jsonLd(here.text).codeRepository === `${t.base}/sam/here-first`, 'its JSON-LD names this site');

        // A private mirror stays 404 to an anon, with nothing of its source.
        await mirror('secret-copy', 'OpenVibers/Secret.Thing', { official: false, visibility: 'private' });
        const hidden = await t.get('/sam/secret-copy');
        ok(hidden.status === 404, `a private mirror is 404 to an anon (${hidden.status})`);
        ok(!hidden.text.includes('Secret.Thing'), 'and does not name its source');
        const mine = await t.get('/sam/secret-copy', { as: owner });
        ok((sourceLine(mine.text) || '').includes('github.com/OpenVibers/Secret.Thing</a>, the original'), 'its owner reads the source');

        console.log(`mirror-source: ${checks} checks passed`);
    } finally { await t.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
