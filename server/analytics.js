'use strict';

/**
 * Server request analytics (plan-analytics-1219 P1): Git's requests counted by openvibe-sdk/analytics and
 * delivered to Network's P1 ingest (POST /api/v1/analytics/ingest, the network.analytics.ingest cap).
 * Env-gated and created once at boot: unset ANALYTICS_INGEST_URL (tests, drills, not yet turned on) → null
 * and nothing is mounted. Configured but half-set (no 32-byte ANALYTICS_VISITOR_KEY, or no service token) →
 * null with one warning: a service never fails to boot over counting. The collector never throws into a
 * request, hashes visitors with the daily-rotating key (never a raw address) and names no account on its own.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    try {
        const tokens = config.oauth.clientSecret && config.networkInternalUrl
            ? serviceAuth.createTokenClient({
                tokenUrl: `${config.networkInternalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.network',
                scope: 'network.analytics.ingest', fetchImpl,
            })
            : null;
        if (!tokens) {
            log.warn('[OpenVibe.Git] analytics collector off: no service credentials (OV_OAUTH_CLIENT_SECRET / Network internal URL) for network.analytics.ingest');
            return null;
        }
        let site = 'git.openvibe.codes';
        try { site = new URL(config.baseUrl).hostname || site; } catch { /* keep the canonical Git host */ }
        return collect({
            ingestUrl, site, fetch: fetchImpl,
            visitorKey: env.ANALYTICS_VISITOR_KEY,
            getServiceToken: async () => {
                if (!tokens) throw new Error('Git has no service token (OV_OAUTH_CLIENT_SECRET / Network internal URL), so analytics cannot be sent');
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[OpenVibe.Git] analytics collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector };
