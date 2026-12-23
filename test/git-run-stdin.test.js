'use strict';
// A git command that exits before reading stdin closes the pipe under the write. That must be ignored so
// close reports the real result, not an uncaught EPIPE from server/git/run.js.
const assert = require('assert');
const { runGit, GitError } = require('../server/git/run');

(async () => {
    const input = Buffer.alloc(16 * 1024 * 1024);
    const version = await runGit(['--version'], { cwd: process.cwd(), input });
    assert.equal(version.code, 0);
    assert.match(version.stdout.toString('utf8'), /^git version /);

    await assert.rejects(
        () => runGit(['rev-parse', '--verify', '--quiet', 'refs/heads/no-such-branch-from-test'], { cwd: process.cwd(), input }),
        (err) => err instanceof GitError && err.code !== 0,
        'the early exit still surfaces as a GitError',
    );
    console.log('git run stdin: early exit with input rejects cleanly and never crashes with EPIPE');
})().catch((err) => { console.error(err); process.exit(1); });
