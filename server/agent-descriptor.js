'use strict';

// This is the Git forge, not Codes' agent runtime. Git has no native inbound MCP server.
function descriptor(config) {
    return {
        id: 'git',
        name: 'OpenVibe Git',
        purpose: 'Host and browse Git repositories, inspect files and commit history, download tagged archives, mirror repositories, and report checks.',
        home: new URL('/', config.baseUrl).href,
        api: '/api/v1/repos',
        docs: '/docs',
        openapi: '/openapi.json',
        policy: { auth: ['anonymous for public repositories', 'OpenVibe account or scoped Git credential for changes'] },
    };
}

function forAgents(config) {
    const base = new URL('/', config.baseUrl).href;
    return [
        '## For AI agents',
        '',
        '- [Git API reference](' + new URL('docs', base).href + ')',
        '- [OpenAPI JSON](' + new URL('openapi.json', base).href + ')',
        '- [Git agent descriptor](' + new URL('.well-known/agent.json', base).href + ')',
        '- Public repository reads do not require sign-in. Private reads and writes require a principal with access; never send a credential to another site.',
        '',
    ].join('\n');
}

const title = 'OpenVibe Git API';
const guideBody = [
    'Use Git to browse or host code under the signed-in OpenVibe account. For the typed routes, see the [OpenAPI document](/openapi.json).',
    '',
    '# Read public repositories',
    '',
    '- List and search with GET /api/v1/repos.',
    '- Read repository metadata, tree, blob or commit history under /api/v1/repos/{owner}/{name}.',
    '- Download a ref with GET /api/v1/repos/{owner}/{name}/archive/{ref}.tar.gz.',
    '',
    '# Work as a user',
    '',
    'Private repository access and changes require appropriate repository permissions and authenticated credentials. A read path does not grant permission to write.',
    '',
    '- With the appropriate access, POST /api/v1/repos creates a repository and POST /api/v1/repos/{owner}/{name}/commits writes files on a branch.',
    '- A check publisher with git.checks.write can report a commit status at /api/v1/repos/{owner}/{name}/commits/{sha}/statuses.',
    '- Keep bearer tokens out of links and logs. Use the site’s Git credentials for Git over HTTPS.',
    '',
].join('\n');

const guide = '# ' + title + '\n\n' + guideBody.replace(/^# /gm, '## ');
module.exports = { descriptor, forAgents, title, guideBody, guide };
