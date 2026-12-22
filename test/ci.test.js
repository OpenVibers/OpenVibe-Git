'use strict';
/**
 * Forge CI: a branch push by a repository's own writer queues a run; a non-member, a fork and a pull request do
 * not. One live run per branch, the newer push supersedes the older; pull request branches are claimed first. The runner claims, writes a log, reports a
 * verdict and that verdict is the commit status. A run left running past its limit is reaped and reported red.
 */
const assert = require('assert');
const { boot } = require('./helpers/boot');
const { parsePushCommands } = require('../server/git/http-backend');

const TOKEN = 'test-forge-runner-token-0123456789';
const ok = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

(async () => {
    const calls = [];
    const realFetch = globalThis.fetch;
    const fetchImpl = async (url, init) => {
        const u = String(url);
        if (!u.startsWith('https://api.github.com/')) return realFetch(url, init);
        if (u.includes('/collaborators/')) {
            const login = decodeURIComponent(u.split('/collaborators/')[1].split('/')[0]);
            calls.push(login);
            return login.toLowerCase() === 'mallory' ? { ok: false, status: 404, json: async () => ({}) } : ok({ permission: 'write' });
        }
        throw new Error(`unexpected GitHub call: ${u}`);
    };
    const t = await boot({ fetchImpl, env: { GIT_CI_RUNNER_TOKEN: TOKEN } });
    try {
        const owner = t.asUser('openvibers');
        const make = async (name) => {
            await t.ctx.repos.create({ actor: { username: 'openvibers', subject: null }, name, starter: 'static', visibility: 'public' }, { system: true });
            const row = await t.ctx.repos.getRow('openvibers', name);
            const full = `OpenVibers/${name}`;
            await t.store.execute('UPDATE git_repos SET github_full_name = ?, mirror_url = ?, owner_subject = ? WHERE id = ?', [full, `https://github.com/${full}.git`, owner.subject, row.id]);
            const head = await t.ctx.git.resolveCommit('openvibers', name, 'main');
            const fresh = await t.ctx.repos.getRow('openvibers', name);
            await t.ctx.ci.registerRepos([{ full_name: full, install_command: 'npm ci --no-audit --no-fund', test_command: 'npm test', timeout_seconds: 60 }]);
            return { row: fresh, head, full };
        };
        const push = (sha, pusher, full, extra = {}) => ({
            ref: 'refs/heads/main', after: sha, pusher: { name: pusher },
            repository: { full_name: full, fork: false, owner: { login: full.split('/')[0] } },
            ...extra,
        });
        const live = await make('live');

        // The runner registers the repository; a session cannot, and neither can a wrong token.
        assert.equal((await t.get('/api/v1/ci/repos', { json: { repos: [{ full_name: 'openvibers/live' }] } })).status, 401);
        assert.equal((await t.get('/api/v1/ci/repos', { bearer: 'not-the-token', json: { repos: [{ full_name: 'openvibers/live' }] } })).status, 401);
        const reg = await t.get('/api/v1/ci/repos', {
            bearer: TOKEN,
            json: { repos: [{ full_name: 'openvibers/live', install_command: 'npm ci --no-audit --no-fund', test_command: 'npm test', timeout_seconds: 60 }] },
        });
        assert.equal(reg.status, 200, reg.text);
        assert.equal(reg.json().repositories[0].full_name, 'openvibers/live');

        // The owner's account is a member without a GitHub call; the run is queued and the status pends.
        const member = await t.ctx.ci.onGithubPush(live.row, push(live.head, 'OpenVibers', live.full));
        assert.equal(member.run.state, 'queued', JSON.stringify(member));
        assert.equal(calls.length, 0, 'the owning account costs no GitHub call');
        let statuses = await t.get(`/api/v1/repos/openvibers/live/commits/${live.head}/statuses`);
        assert.deepStrictEqual(statuses.json().statuses.map((s) => [s.context, s.state]), [['forge/test', 'pending']]);
        assert.match(statuses.json().statuses[0].target_url, /\/openvibers\/live\/ci\/cir_/);

        // A collaborator with write runs only after GitHub says so; the same answer is cached for ten minutes.
        const friend = await make('friend');
        const friendRun = await t.ctx.ci.onGithubPush(friend.row, push(friend.head, 'Friend', friend.full));
        assert.equal(friendRun.run.state, 'queued');
        assert.deepStrictEqual(calls, ['Friend']);
        assert.equal((await t.ctx.ci.onGithubPush(friend.row, push(friend.head, 'Friend', friend.full))).skipped, 'duplicate');
        assert.deepStrictEqual(calls, ['Friend'], 'the second check is cached');

        // A non-member, a fork, a tag and a pull request never run.
        const stranger = await make('stranger');
        const denied = await t.ctx.ci.onGithubPush(stranger.row, push(stranger.head, 'Mallory', stranger.full));
        assert.equal(denied.skipped, 'not-member');
        const forked = await t.ctx.ci.onGithubPush(stranger.row, push(stranger.head, 'Mallory', stranger.full, { repository: { full_name: stranger.full, fork: true, owner: { login: 'OpenVibers' } } }));
        assert.equal(forked.skipped, 'fork');
        assert.equal((await t.ctx.ci.onGithubPush(stranger.row, push(stranger.head, 'OpenVibers', stranger.full, { ref: 'refs/tags/v1' }))).skipped, 'not-a-branch');
        assert.equal((await t.ctx.ci.onGithubPush(stranger.row, push(stranger.head, 'OpenVibers', 'OpenVibers/SomewhereElse'))).skipped, 'not-this-repository');
        assert.equal((await t.ctx.ci.runsFor(stranger.row)).length, 0);

        // A reviewed head may be removed from the queue only by its owner or the forge service.
        const obsolete = await t.ctx.ci.enqueue(stranger.row, {
            sha: stranger.head, branch: 'cx-old-review', pusher: 'openvibers',
        });
        const skip = `/api/v1/ci/runs/${obsolete.run.id}/skip`;
        const identity = { repo: 'openvibers/stranger', branch: obsolete.run.branch, sha: obsolete.run.sha,
            reason: 'Reviewer requested changes' };
        assert.equal((await t.get(skip, { json: identity })).status, 401, 'signed-out request cannot skip a run');
        assert.equal((await t.get(skip, { as: t.asUser('someone-else'), json: identity })).status, 403);
        assert.equal((await t.get(skip, { bearer: TOKEN, json: { ...identity, repo: 'openvibers/live' } })).status, 404);
        assert.equal((await t.get(skip, { bearer: TOKEN, json: { ...identity, branch: 'other' } })).status, 404);
        assert.equal((await t.get(skip, { bearer: TOKEN, json: { ...identity, sha: '1'.repeat(40) } })).status, 404);
        assert.equal((await t.get(skip, { as: owner, json: { ...identity, reason: '' } })).status, 422);
        const skipped = await t.get(skip, { as: owner, json: identity });
        assert.equal(skipped.status, 200, skipped.text);
        assert.equal(skipped.json().run.state, 'superseded');
        assert.ok(skipped.json().run.finished_at);
        assert.match(skipped.json().run.description, /Reviewer requested changes/);
        assert.ok(!(await t.get('/api/v1/ci/board')).json().queued.some(run => run.id === obsolete.run.id));
        const skippedChecks = await t.get(`/api/v1/repos/openvibers/stranger/commits/${stranger.head}/statuses`);
        assert.equal(skippedChecks.json().state, 'pending', 'skipping supplies no passing check');
        assert.equal((await t.get(skip, { as: owner, json: identity })).status, 409);
        const secondObsolete = await t.ctx.ci.enqueue(stranger.row, {
            sha: stranger.head, branch: 'cx-second-review', pusher: 'openvibers',
        });
        const serviceSkip = await t.get(`/api/v1/ci/runs/${secondObsolete.run.id}/skip`, {
            bearer: TOKEN, json: { ...identity, branch: secondObsolete.run.branch },
        });
        assert.equal(serviceSkip.status, 200);
        assert.equal(serviceSkip.json().run.state, 'superseded');

        // Claim hands out the repository, the clone URL and the commands; a claim is one at a time.
        const claimed = await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} });
        assert.equal(claimed.status, 200, claimed.text);
        const job = claimed.json();
        assert.equal(job.repo.full_name, 'openvibers/live');
        assert.match(job.repo.clone_url, /\/openvibers\/live\.git$/);
        assert.equal(job.command.test, 'npm test');
        assert.equal(job.limits.timeout_seconds, 60);
        assert.equal((await t.get(`/api/v1/ci/runs/${job.run.id}/heartbeat`, { bearer: TOKEN })).json().state, 'running');
        const skipActive = `/api/v1/ci/runs/${job.run.id}/skip`;
        const activeIdentity = { ...identity, repo: job.repo.full_name, sha: job.run.sha, branch: job.run.branch };
        assert.equal((await t.get(skipActive, { bearer: TOKEN, json: activeIdentity })).status, 409, 'runner already claimed it');


        // Log chunks reach the run and its page; the verdict becomes the commit status.
        assert.equal((await t.get(`/api/v1/ci/runs/${job.run.id}/log`, { bearer: TOKEN, json: { chunk: 'installing…\n' } })).status, 200);
        assert.equal((await t.get(`/api/v1/ci/runs/${job.run.id}/log`, { bearer: TOKEN, json: { chunk: '47 tests passed\n' } })).status, 200);
        const done = await t.get(`/api/v1/ci/runs/${job.run.id}/status`, { bearer: TOKEN, json: { state: 'success', description: 'Forge runner passed in 9s', exit_code: 0, duration_ms: 9000 } });
        assert.equal(done.status, 200, done.text);
        assert.equal(done.json().run.state, 'success');
        assert.equal((await t.get(skipActive, { as: owner, json: activeIdentity })).status, 409, 'the run already finished');

        statuses = await t.get(`/api/v1/repos/openvibers/live/commits/${live.head}/statuses`);
        assert.equal(statuses.json().state, 'success');
        const page = await t.get(`/openvibers/live/ci/${job.run.id}`);
        assert.match(page.text, /47 tests passed/);
        assert.match(page.text, /Forge runner passed in 9s/);
        const apiRun = await t.get(`/api/v1/repos/openvibers/live/ci/runs/${job.run.id}`);
        assert.equal(apiRun.json().log, 'installing…\n47 tests passed\n');
        assert.equal((await t.get(`/api/v1/ci/runs/${job.run.id}/status`, { bearer: TOKEN, json: { state: 'failure' } })).status, 409, 'a finished run cannot be changed');

        // The same files again (here: the same commit pushed as another branch, like a pull request merged onto an
        // unmoved main): the passed run answers it, nothing is queued, the commit status is green at once.
        const again = await t.ctx.ci.enqueue(await t.ctx.repos.getRow('openvibers', 'live'), { sha: live.head, branch: 'merged-main', pusher: 'openvibers' });
        assert.equal(again.run.state, 'success', JSON.stringify(again));
        assert.match(again.run.description, /^Same files as [0-9a-f]{12} \(/);
        assert.equal(again.same_as, job.run.id);
        assert.equal(again.run.runner, 'forge (same files)');

        // The board: every public repository's runs in one place, the finished one among the latest.
        const board = (await t.get('/api/v1/ci/board')).json();
        assert.ok(board.recent.some((r) => r.id === job.run.id && r.state === 'success' && r.repo === 'openvibers/live'), 'the verdict is on the board');
        assert.ok(Array.isArray(board.running) && Array.isArray(board.queued));
        assert.ok(board.day.verdicts >= 1 && board.day.passed >= 1);
        assert.ok(!('log' in board.recent[0]), 'no logs on the board');
        const boardPage = await t.get('/ci');
        assert.equal(boardPage.status, 200);
        assert.match(boardPage.text, new RegExp(`/openvibers/live/ci/${job.run.id}`), 'the page links the run');
        assert.match(boardPage.text, /Forge runner passed in 9s/);

        // The collaborator's queued run is drained too, so the next queue is the supersede case alone.
        const friendClaim = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(friendClaim.run.id, friendRun.run.id);
        assert.equal((await t.get(`/api/v1/ci/runs/${friendClaim.run.id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 200);

        // The supersede rule: a newer push cancels the live one, and the runner's heartbeat says so.
        const live2 = await make('live2');
        await t.get('/api/v1/ci/repos', { bearer: TOKEN, json: { repos: [{ full_name: 'openvibers/live2', timeout_seconds: 60 }] } });
        const first = await t.ctx.ci.onGithubPush(live2.row, push(live2.head, 'OpenVibers', live2.full));
        const claimedFirst = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedFirst.run.id, first.run.id);
        const nextHead = await t.ctx.git.commitFiles('openvibers', 'live2', {
            branch: 'main', base: 'main', message: 'A newer push', files: [{ path: 'new.txt', content: 'new\n' }],
            author: { name: 'OpenVibers', email: 'contact@openvibe.network' },
        });
        const second = await t.ctx.ci.onGithubPush(live2.row, push(nextHead.sha, 'OpenVibers', live2.full));
        assert.equal(second.run.state, 'queued');
        assert.equal(second.run.sha, nextHead.sha);
        assert.equal((await t.get(`/api/v1/ci/runs/${claimedFirst.run.id}/heartbeat`, { bearer: TOKEN })).json().superseded, true);
        assert.equal((await t.get(`/api/v1/ci/runs/${claimedFirst.run.id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 409);
        // A runner that names its repositories (runner config claimOnly) is handed only those (12-18: a 2 GB node took Live).
        assert.equal((await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: { repos: ['openvibers/not-this-one'] } })).status, 204, 'nothing for a runner that does not take live2');
        const claimedSecond = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: { repos: ['OpenVibers/Live2'] } })).json();
        assert.equal(claimedSecond.run.id, second.run.id);

        // A runner that disappeared: past its limit, the next sweep times it out and reports it red.
        await t.store.execute("UPDATE git_ci_runs SET started_at = now() - interval '3 minutes' WHERE id = ?", [claimedSecond.run.id]);
        await t.ctx.ci.reap();
        const reaped = await t.ctx.ci.runFor(live2.row, claimedSecond.run.id);
        assert.equal(reaped.state, 'timed_out');
        const reapedStatus = await t.get(`/api/v1/repos/openvibers/live2/commits/${nextHead.sha}/statuses`);
        assert.equal(reapedStatus.json().statuses[0].state, 'failure');
        assert.match(reapedStatus.json().statuses[0].description, /timed out after 1 minutes/);

        // One live run per branch, and a pull request's branch is claimed before a check of main: a push to main, then
        // one to a feature branch; the feature branch is claimed first and main's run is not superseded by it.
        const author = { name: 'OpenVibers', email: 'contact@openvibe.network' };
        const mainHead = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'main', base: 'main', message: 'Main again', files: [{ path: 'm.txt', content: 'm\n' }], author });
        const mainRun = await t.ctx.ci.onGithubPush(live2.row, push(mainHead.sha, 'OpenVibers', live2.full));
        const featureHead = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'feature', base: 'main', message: 'A feature', files: [{ path: 'f.txt', content: 'f\n' }], author });
        const featureRun = await t.ctx.ci.onGithubPush(live2.row, { ...push(featureHead.sha, 'OpenVibers', live2.full), ref: 'refs/heads/feature' });
        assert.equal(featureRun.run.state, 'queued');
        assert.equal((await t.ctx.ci.runFor(live2.row, mainRun.run.id)).state, 'queued', 'a push to another branch leaves main\'s run alone');
        // A pin bot branch queued before the feature still waits for it (12-18: a pin round must not hold people's PRs).
        const pinHead = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'pin-bump/openvibe-shared-v9.9.9', base: 'main', message: 'openvibe-shared v9.9.9', files: [{ path: 'p.txt', content: 'p\n' }], author });
        const pinRun = await t.ctx.ci.onGithubPush(live2.row, { ...push(pinHead.sha, 'OpenVibers', live2.full), ref: 'refs/heads/pin-bump/openvibe-shared-v9.9.9' });
        assert.equal(pinRun.run.state, 'queued');
        const claimedFeature = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedFeature.run.id, featureRun.run.id, 'the pull request branch first, though main was queued earlier');
        const claimedPin = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedPin.run.id, pinRun.run.id, 'then the pin bot, before main');
        const claimedMain = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedMain.run.id, mainRun.run.id);
        for (const id of [claimedFeature.run.id, claimedPin.run.id, claimedMain.run.id]) {
            assert.equal((await t.get(`/api/v1/ci/runs/${id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 200);
        }
        // While main is red, a pin branch ranks with people's pull requests (12-18: the fix for a red main often rides a
        // pin PR): a pin run queued before a feature is claimed first.
        await t.store.execute("UPDATE git_ci_runs SET state = 'failure' WHERE id = ?", [claimedMain.run.id]);
        const pin2Head = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'pin-bump/openvibe-sdk-v9.9.9', base: 'main', message: 'openvibe-sdk v9.9.9', files: [{ path: 'p2.txt', content: 'p2\n' }], author });
        const pin2Run = await t.ctx.ci.onGithubPush(live2.row, { ...push(pin2Head.sha, 'OpenVibers', live2.full), ref: 'refs/heads/pin-bump/openvibe-sdk-v9.9.9' });
        const feature2Head = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'feature2', base: 'main', message: 'Another feature', files: [{ path: 'f2.txt', content: 'f2\n' }], author });
        const feature2Run = await t.ctx.ci.onGithubPush(live2.row, { ...push(feature2Head.sha, 'OpenVibers', live2.full), ref: 'refs/heads/feature2' });
        const claimedPin2 = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedPin2.run.id, pin2Run.run.id, 'main is red: the earlier pin run first');
        const claimedFeature2 = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
        assert.equal(claimedFeature2.run.id, feature2Run.run.id);
        for (const id of [claimedPin2.run.id, claimedFeature2.run.id]) {
            assert.equal((await t.get(`/api/v1/ci/runs/${id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 200);
        }
        // Library priority applies only within the ordinary PR tier, not to healthy pin jobs or default branches.
        const lib = await make('openvibe.shared');
        const queue = async (repo, branch, label) => {
            const head = await t.ctx.git.commitFiles('openvibers', repo.row.name, {
                branch, base: 'main', message: label, files: [{ path: 'ci-order.txt', content: label + '\n' }], author,
            });
            return (await t.ctx.ci.onGithubPush(repo.row, {
                ...push(head.sha, 'OpenVibers', repo.full), ref: `refs/heads/${branch}`,
            })).run;
        };
        // Keep both main jobs queued while the other branches are classified using the last completed main result.
        const appMain = await queue(live2, 'main', 'older app main');
        const appPin = await queue(live, 'pin-bump/sdk-healthy', 'older healthy app pin');
        const repairPin = await queue(live2, 'pin-bump/sdk-repair', 'red-main app repair pin');
        const appFeature = await queue(live2, 'feature3', 'ordinary app PR');
        const libMain = await queue(lib, 'main', 'newer library main');
        const libPin = await queue(lib, 'pin-bump/sdk-healthy', 'newer healthy library pin');
        const libFeature = await queue(lib, 'lib-change', 'priority library PR');
        for (const [expected, reason] of [
            [libFeature, 'library PR first even when an app PR was queued earlier'],
            [repairPin, 'red-main pin stays in the ordinary PR tier and keeps its FIFO position'],
            [appFeature, 'ordinary app PR ahead of healthy pins, including library pins'],
            [appPin, 'healthy pins stay FIFO across repos'],
            [libPin, 'library healthy pin before main, not before ordinary PRs'],
            [appMain, 'main jobs stay FIFO across repos'],
            [libMain, 'newer library main last'],
        ]) {
            const result = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
            assert.equal(result.run.id, expected.id, reason);
            assert.equal((await t.get(`/api/v1/ci/runs/${result.run.id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 200);
        }
        // An approved commit's run goes before every tier, even main's; in the order they were moved, and asking twice keeps
        // the place. Only the owner or the forge service may, and only while it is queued.
        const early = await queue(lib, 'early-library', 'an earlier library PR');
        const approvedMain = await queue(live2, 'main', 'approved, on main');
        const approvedPin = await queue(live, 'pin-bump/sdk-approved', 'approved pin');
        const toFront = (run, repo, as = { bearer: TOKEN }) => t.get(`/api/v1/ci/runs/${run.id}/first`, { ...as, json: { repo, branch: run.branch, sha: run.sha } });
        assert.equal((await toFront(approvedPin, live.full, {})).status, 401);
        assert.equal((await toFront(approvedPin, live.full, { as: t.asUser('someone-else') })).status, 403);
        assert.equal((await toFront({ ...approvedPin, sha: '1'.repeat(40) }, live.full)).status, 404);
        const moved = await toFront(approvedPin, live.full);
        assert.equal(moved.status, 200, moved.text);
        assert.equal(moved.json().run.state, 'queued');
        assert.ok(moved.json().run.first_at);
        assert.equal((await toFront(approvedMain, live2.full, { as: owner })).status, 200);
        assert.equal((await toFront(approvedPin, live.full)).json().run.first_at, moved.json().run.first_at);
        // The clock says nothing about the order: here the first one moved reads as the later, then both as the same moment.
        await t.store.execute("UPDATE git_ci_runs SET first_at = now() + interval '1 hour' WHERE id = ?", [approvedPin.id]);
        assert.deepStrictEqual((await t.get('/api/v1/ci/board')).json().queued.slice(0, 2).map((r) => r.id), [approvedPin.id, approvedMain.id]);
        await t.store.execute('UPDATE git_ci_runs SET first_at = now() WHERE id IN (?, ?)', [approvedPin.id, approvedMain.id]);
        // A queue longer than the page leaves the running runs on it.
        await t.store.execute(
            `INSERT INTO git_ci_runs (id, repo_id, sha, branch, source, state, description, first_seq, first_at, created_at)
             SELECT 'cir_long' || n, ?, ?, 'long-' || n, 'github', 'queued', 'x', 1000000 + n, now(), now() FROM generate_series(1, 210) n`, [lib.row.id, lib.head]);
        await t.store.execute("UPDATE git_ci_runs SET state = 'running', started_at = now() WHERE id = 'cir_long210'");
        const long = (await t.get('/api/v1/ci/board')).json();
        assert.deepStrictEqual([long.running.map((r) => r.id), long.queued.length], [['cir_long210'], 200]);
        await t.store.execute("DELETE FROM git_ci_runs WHERE id LIKE 'cir_long%'");
        assert.deepStrictEqual((await t.get('/api/v1/ci/board')).json().queued.slice(0, 3).map((r) => r.id), [approvedPin.id, approvedMain.id, early.id]);
        for (const expected of [approvedPin, approvedMain, early]) {
            const result = (await t.get('/api/v1/ci/runs/claim', { bearer: TOKEN, json: {} })).json();
            assert.equal(result.run.id, expected.id, expected.branch);
            assert.equal((await toFront(expected, result.repo.full_name)).status, 409, 'a runner has it');
            assert.equal((await t.get(`/api/v1/ci/runs/${result.run.id}/status`, { bearer: TOKEN, json: { state: 'success' } })).status, 200);
        }
        // A deleted branch (a pull request merged with --delete-branch): its queued run stops, and the commit's status
        // says it was not run instead of staying pending.
        const goneHead = await t.ctx.git.commitFiles('openvibers', 'live2', { branch: 'gone', base: 'main', message: 'Soon merged', files: [{ path: 'g.txt', content: 'g\n' }], author: { name: 'OpenVibers', email: 'contact@openvibe.network' } });
        const goneRun = await t.ctx.ci.onGithubPush(live2.row, push(goneHead.sha, 'OpenVibers', live2.full, { ref: 'refs/heads/gone' }));
        assert.equal(goneRun.run.state, 'queued');
        const deleted = await t.ctx.ci.onGithubPush(live2.row, push('0'.repeat(40), 'OpenVibers', live2.full, { ref: 'refs/heads/gone', deleted: true }));
        assert.deepStrictEqual(deleted.stopped, [goneRun.run.id]);
        const goneState = await t.ctx.ci.runFor(live2.row, goneRun.run.id);
        assert.equal(goneState.state, 'superseded');
        assert.match(goneState.description, /the branch was deleted/);
        const goneStatus = await t.get(`/api/v1/repos/openvibers/live2/commits/${goneHead.sha}/statuses`);
        assert.equal(goneStatus.json().statuses[0].state, 'error');
        assert.equal((await t.ctx.ci.onGithubPush(live2.row, push('0'.repeat(40), 'OpenVibers', live2.full, { ref: 'refs/tags/v9', deleted: true }))).skipped, 'deleted', 'a deleted tag stops nothing');

        // A push that lands on the forge itself: the network's own service token may run it, a person's token
        // may not (the forge knows an OpenVibe account, not the GitHub login the member rule is about).
        const pkt = (line) => `${(Buffer.byteLength(line) + 4).toString(16).padStart(4, '0')}${line}`;
        const pack = Buffer.from(`${pkt(`0000000000000000000000000000000000000000 ${stranger.head} refs/heads/main\u0000 report-status\n`)}0000PACK`);
        assert.deepStrictEqual(parsePushCommands(pack).map((c) => [c.new, c.ref]), [[stranger.head, 'refs/heads/main']]);
        const forgeRun = await t.ctx.ci.onForgePush(stranger.row, { actor_type: 'service', subject: 'svc:release', scopes: new Set(['git.repo.write']) }, { ref: 'refs/heads/main', sha: stranger.head });
        assert.equal(forgeRun.run.state, 'queued');
        assert.equal((await t.ctx.ci.onForgePush(live.row, { actor_type: 'user', subject: 'usr_x', scopes: new Set(['git.repo.write']) }, { ref: 'refs/heads/main', sha: live.head })).skipped, 'not-a-service');

        // A manual run by the owner starts the head; a stranger cannot start one.
        const manual = await t.get('/api/v1/repos/openvibers/live/ci/runs', { as: owner, json: {} });
        assert.equal(manual.status, 201, manual.text);
        assert.equal(manual.json().run.source, 'manual');
        assert.equal(manual.json().run.state, 'queued', 'a run started by hand runs even when the same files passed');
        assert.equal((await t.get('/api/v1/repos/openvibers/live/ci/runs', { as: t.asUser('mallory'), json: {} })).status, 403);
        assert.ok(!t.logs().join('\n').includes(TOKEN), 'the runner token is never logged');

        console.log('ci: member, non-member, fork, supersede, claim, log, status intake and timeout passed');
    } finally { await t.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
