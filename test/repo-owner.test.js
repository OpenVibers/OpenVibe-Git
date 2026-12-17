'use strict';
const assert = require('node:assert/strict');
const { createRepoOwner } = require('../server/auth/repo-owner');

(async () => {
    const subject = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const calls = [];
    let banned = false;
    const config = { oauth: { clientId: 'git', clientSecret: 'fixture' }, networkInternalUrl: 'https://network.invalid' };
    const fetchImpl = async (input, init) => {
        const url = new URL(input);
        calls.push(url.pathname);
        if (url.pathname === '/oauth/token') {
            const body = new URLSearchParams(init.body);
            assert.match(body.get('scope'), /identity\.subject\.resolve/);
            return Response.json({ access_token: 'fixture_token', expires_in: 120, token_type: 'Bearer' });
        }
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture_token');
        assert.equal(url.searchParams.get('subject_id'), subject);
        return Response.json({ subject: { type: 'user', id: subject }, username: 'NewName', banned });
    };
    const resolve = createRepoOwner(config, fetchImpl);
    assert.deepEqual(await resolve(subject), { subject, username: 'newname' });
    banned = true;
    await assert.rejects(resolve(subject), { status: 403 });
    await assert.rejects(resolve('newname'), { status: 403 });
    assert.deepEqual(calls, ['/oauth/token', '/internal/identity/resolve', '/internal/identity/resolve']);
    await assert.rejects(createRepoOwner({ ...config, oauth: {} }, fetchImpl)(subject), { status: 503 });
    console.log('repo owner: ok');
})().catch((err) => { console.error(err); process.exit(1); });
