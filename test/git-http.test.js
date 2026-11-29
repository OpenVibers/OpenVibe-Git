'use strict';
const assert = require('assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { boot } = require('./helpers/boot');
const { mintToken } = require('../server/auth/git-auth');

(async () => {
    const t = await boot();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-git-http-'));
    try {
        const sam = t.asUser('sam');
        await t.ctx.repos.create({ actor: sam, name: 'clone-me', description: 'Clone this.', starter: 'static', visibility: 'public' });
        await t.ctx.repos.create({ actor: sam, name: 'only-me', description: 'Private.', starter: 'static', visibility: 'private' });

        // A public clone works with no password.
        const publicDir = path.join(work, 'public');
        await t.git(['clone', '--quiet', t.cloneUrl('sam', 'clone-me'), publicDir]);
        assert.ok(fs.existsSync(path.join(publicDir, 'index.html')), 'the file is there');

        // A private clone needs the owner's token.
        await assert.rejects(() => t.git(['clone', '--quiet', t.cloneUrl('sam', 'only-me'), path.join(work, 'no')]));

        const readToken = await mintToken(t.store, { subject: sam.subject, scopes: ['git.repo.read'], hours: 1 });
        const privateDir = path.join(work, 'private');
        await t.git(['clone', '--quiet', t.cloneUrl('sam', 'only-me', readToken.token), privateDir]);
        assert.ok(fs.existsSync(path.join(privateDir, 'README.md')));

        // The page's own address clones too, without ".git" (2026-11-19: Actor hands Codes the page address of the
        // repository it made, and every such clone was answered "Repository not found", token or not).
        const page = (owner, name, token) => t.cloneUrl(owner, name, token).replace(/\.git$/, '');
        await t.git(['clone', '--quiet', page('sam', 'clone-me'), path.join(work, 'public-page')]);
        assert.ok(fs.existsSync(path.join(work, 'public-page', 'index.html')), 'a public repository from its page address');
        await assert.rejects(() => t.git(['clone', '--quiet', page('sam', 'only-me'), path.join(work, 'no-page')]), 'a private one still needs a token');
        await t.git(['clone', '--quiet', page('sam', 'only-me', readToken.token), path.join(work, 'private-page')]);
        assert.ok(fs.existsSync(path.join(work, 'private-page', 'README.md')), 'a private repository from its page address, with the token');

        // A push changes the repository.
        const writeToken = await mintToken(t.store, { subject: sam.subject, scopes: ['git.repo.read', 'git.repo.write'], hours: 1 });
        await t.git(['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'checkout', '-b', 'phone'], publicDir);
        fs.writeFileSync(path.join(publicDir, 'phone.txt'), 'a phone-first change\n');
        await t.git(['add', 'phone.txt'], publicDir);
        await t.git(['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'commit', '-q', '-m', 'Add a phone note'], publicDir);
        await t.git(['push', '--quiet', t.cloneUrl('sam', 'clone-me', writeToken.token), 'phone'], publicDir);
        await t.git(['push', '--quiet', t.cloneUrl('sam', 'clone-me', writeToken.token).replace(/\.git$/, ''), 'phone:phone-page'], publicDir);
        assert.ok(await t.ctx.git.readBlob('sam', 'clone-me', 'phone-page', 'phone.txt'), 'a push to the page address lands too');
        const pushed = await t.ctx.git.readBlob('sam', 'clone-me', 'phone', 'phone.txt');
        assert.equal(pushed.text, 'a phone-first change\n');

        // A typed Network token with git.repo.write works the same way.
        const typed = t.network.gitToken({ subject: sam.subject, caps: ['git.repo.read', 'git.repo.write'] });
        fs.writeFileSync(path.join(publicDir, 'typed.txt'), 'typed\n');
        await t.git(['add', 'typed.txt'], publicDir);
        await t.git(['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'commit', '-q', '-m', 'Add a typed note'], publicDir);
        await t.git(['push', '--quiet', t.cloneUrl('sam', 'clone-me', typed), 'phone'], publicDir);
        assert.equal((await t.ctx.git.readBlob('sam', 'clone-me', 'phone', 'typed.txt')).text, 'typed\n');

        // A read-only token may not push; an anonymous push is refused.
        const readOnly = await mintToken(t.store, { subject: sam.subject, scopes: ['git.repo.read'], hours: 1 });
        fs.writeFileSync(path.join(publicDir, 'more.txt'), 'no\n');
        await t.git(['add', 'more.txt'], publicDir);
        await t.git(['-c', 'user.name=Sam', '-c', 'user.email=sam@example.com', 'commit', '-q', '-m', 'Nope'], publicDir);
        await assert.rejects(() => t.git(['push', '--quiet', t.cloneUrl('sam', 'clone-me', readOnly.token), 'phone'], publicDir));
        await assert.rejects(() => t.git(['push', '--quiet', t.cloneUrl('sam', 'clone-me'), 'phone'], publicDir));

        // The clone count went up (info/refs was served), and the push is in the activity feed.
        const insights = await t.ctx.repos.insightsFor(await t.ctx.repos.byId((await t.ctx.repos.getRow('sam', 'clone-me')).id));
        assert.ok(insights.clones >= 1, 'clones counted');
        const events = await t.ctx.repos.activity(20);
        assert.ok(events.some((e) => e.type === 'push'));

        // An OpenVibe username with an underscore owns repositories that clone and push (2026-11-29: the git route's
        // owner rule had no underscore, so every such clone was "repository not found", token or not), and an address
        // typed in another case reaches the same repository.
        const under = t.asUser('probe_keep');
        await t.ctx.repos.create({ actor: under, name: 'mine', description: 'Private.', starter: 'static', visibility: 'private' });
        await assert.rejects(() => t.git(['clone', '--quiet', t.cloneUrl('probe_keep', 'mine'), path.join(work, 'under-no')]), 'still private');
        const underToken = await mintToken(t.store, { subject: under.subject, scopes: ['git.repo.read', 'git.repo.write'], hours: 1 });
        const underDir = path.join(work, 'under');
        await t.git(['clone', '--quiet', t.cloneUrl('probe_keep', 'mine', underToken.token), underDir]);
        assert.ok(fs.existsSync(path.join(underDir, 'README.md')), 'an underscored owner clones its private repository');
        fs.writeFileSync(path.join(underDir, 'note.txt'), 'from a job\n');
        await t.git(['add', 'note.txt'], underDir);
        await t.git(['-c', 'user.name=P', '-c', 'user.email=p@example.com', 'commit', '-q', '-m', 'A note'], underDir);
        await t.git(['push', '--quiet', t.cloneUrl('probe_keep', 'mine', underToken.token), 'HEAD:refs/heads/job'], underDir);
        assert.equal((await t.ctx.git.readBlob('probe_keep', 'mine', 'job', 'note.txt')).text, 'from a job\n', 'and pushes to it');
        await t.git(['clone', '--quiet', t.cloneUrl('Probe_Keep', 'Mine', underToken.token), path.join(work, 'under-case')]);
        assert.ok(fs.existsSync(path.join(work, 'under-case', 'README.md')), 'an address in another case reaches it');

        // Git's own advertisement refuses a bogus service rather than passing it on.
        const bogus = await t.get('/sam/clone-me.git/info/refs?service=git-nonsense');
        assert.equal(bogus.status, 400);

        console.log('git-http: 22 checks passed');
    } finally {
        await t.close();
        fs.rmSync(work, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exit(1); });
