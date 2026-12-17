'use strict';

const { createClient } = require('openvibe-sdk/core');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { validOwner } = require('../git/refs');

const USER = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const missing = () => Object.assign(new Error('An active OpenVibe account is required.'), { status: 403 });
const unavailable = () => Object.assign(new Error('OpenVibe identity is temporarily unavailable.'), { status: 503 });

function createRepoOwner(config, fetchImpl) {
    if (!config.oauth.clientSecret) return async () => { throw unavailable(); };
    const tokenProvider = createServiceTokenClient({
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        network: config.networkInternalUrl,
        scope: { 'openvibe.network': 'identity.subject.resolve' },
        fetch: fetchImpl,
    });
    const client = createClient({ tokenProvider, fetch: fetchImpl, baseUrls: { network: config.networkInternalUrl } });
    return async (subject) => {
        if (!USER.test(subject || '')) throw missing();
        let out;
        try {
            out = await client.json({ service: 'network', audience: 'openvibe.network', path: '/internal/identity/resolve',
                query: { subject_id: subject }, retries: 0, timeoutMs: 3000 });
        } catch (err) {
            if (err.status === 404 && err.code === 'identity.subject_not_found') throw missing();
            throw unavailable();
        }
        const username = String(out?.username || '').toLowerCase();
        if (out?.subject?.id !== subject || out.subject.type !== 'user' || out.banned || out.deleted || !validOwner(username)) throw missing();
        return { subject, username };
    };
}

module.exports = { createRepoOwner };
