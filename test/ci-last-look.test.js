'use strict';
// After a red suite the forge runs what failed once more, one file at a time (runner/last-look.js, 2026-12-28): which runs
// get that look, the exact command, what counts as passed, and one whole run in the real sandbox where there is one.
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planOf, stillRed, few, MOST } = require('../runner/last-look');
const { loadConfig } = require('../runner/config');
const { detectEngine } = require('../runner/sandbox');
const { createRunner } = require('../runner/run');

const RED = ['✓ a.test.js                       12ms', '✗ b-chrome.test.js              60001ms', '○ c.test.js                       3ms  SKIPPED — no ffmpeg', '✗ sub/d.test.js                   99ms  required Chrome test skipped',
    '', '── b-chrome.test.js (exit 1) ──', 'Error: no answer in 60000 ms', '', '1/4 test files passed, 1 skipped (c.test.js: no ffmpeg)'].join('\n');
const npm = { test: 'npm test', testScript: 'node test/run.js' };

const plan = planOf(RED, { ...npm, scale: 3 });
assert.deepStrictEqual(plan.files, ['b-chrome.test.js', 'sub/d.test.js']);
assert.match(plan.script, /OV_TEST_PARALLEL=1 OV_SERIAL_PARALLEL=1 OV_TEST_CACHE=off OV_TEST_TIMEOUT_SCALE=6\n/);
assert.match(plan.script, /\nnode test\/run\.js b-chrome\.test\.js sub\/d\.test\.js$/);
assert.match(planOf(RED, { ...npm, scale: 9 }).script, /SCALE=10\n/, 'never more than ten times');
assert.match(planOf(RED, { test: 'npm test', testScript: 'node test/run.js --index && node scripts/report.js' }).script,
    /\nnode test\/run\.js --index b-chrome\.test\.js sub\/d\.test\.js && node scripts\/report\.js$/, 'what follows the suite still runs');

const no = (output, opts, why) => { const p = planOf(output, opts); assert.ok(!p.files, why); assert.match(p.why, /./); return p.why; };
no(RED, { test: 'pnpm test', testScript: npm.testScript }, 'a command we do not know');
no(RED, { test: 'npm test', testScript: 'node --test test/*.test.js' }, 'another runner');
no(RED, { test: 'npm test', testScript: 'node test/run.js $(cat x)' }, 'a script with more in it than names');
no(RED.replace(/\n1\/4.*$/, ''), npm, 'killed before its summary');
no(RED.replace('1/4', '0/4'), npm, 'the count and the names disagree');
no('✓ a.test.js  1ms\n\n1/1 test files passed', npm, 'nothing failed: something else was red');
const many = (n) => `${Array.from({ length: n }, (_, i) => `✗ t${i}.test.js  1ms`).join('\n')}\n\n0/${n} test files passed`;
assert.strictEqual(planOf(many(MOST), npm).files.length, MOST);
assert.match(no(many(MOST + 1), npm, 'one too many'), /the change, not the machine/);
assert.ok(!/[;&|`$<>]/.test(planOf(`✗ x.test.js;rm\n${RED}`, npm).why || ''), 'a name is only a name');

assert.deepStrictEqual(stillRed('✓ b-chrome.test.js  1ms\n✓ sub/d.test.js  1ms', plan.files), []);
assert.deepStrictEqual(stillRed('✓ b-chrome.test.js  1ms\n✗ sub/d.test.js  1ms', plan.files), ['sub/d.test.js']);
assert.deepStrictEqual(stillRed('✓ b-chrome.test.js  1ms', plan.files), ['sub/d.test.js'], 'not run = not passed');
assert.deepStrictEqual(stillRed('✓ b-chrome.test.js  1ms\n○ sub/d.test.js  1ms  SKIPPED — no Chrome', plan.files), ['sub/d.test.js'], 'skipped = not passed');
assert.strictEqual(few(['a.test.js', 'b.test.js', 'c.test.js'], 2), 'a, b and 1 more');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-last-look-'));
    try {
        const tokenFile = path.join(dir, 'token'), conf = path.join(dir, 'ci.json');
        fs.writeFileSync(tokenFile, 'x'.repeat(40), { mode: 0o600 });
        const load = (o) => { fs.writeFileSync(conf, JSON.stringify({ tokenFile, engine: 'auto', workRoot: path.join(dir, 'work'), ...o })); return loadConfig({ GIT_CI_CONFIG: conf }); };
        assert.strictEqual(load({}).lastLook, true, 'on by itself');
        assert.strictEqual(load({ lastLook: false }).lastLook, false);

        let engine = null;
        try { engine = detectEngine('auto'); } catch { engine = null; }
        if (process.env.OV_SANDBOX_OFFLINE === '1' || !engine || engine.kind !== 'bwrap') {
            console.log('ci-last-look: no sandbox of its own here; the whole run is left out');
        } else {
            // A suite in the runner's own words: `busy` fails unless it runs alone, `broken` always, by what the commit says.
            const run = `const alone = process.env.OV_TEST_PARALLEL === '1', only = process.argv.slice(2), broken = ${'BROKEN'};
const all = [['fine.test.js', true], ['busy.test.js', alone], ...(broken ? [['broken.test.js', false]] : [])].filter(([n]) => !only.length || only.includes(n));
for (const [n, ok] of all) console.log((ok ? '✓ ' : '✗ ') + n + '    5ms');
const good = all.filter(([, ok]) => ok).length;
console.log('\\n' + good + '/' + all.length + ' test files passed');
process.exit(good === all.length ? 0 : 1);
`;
            const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            const verdictOf = async (name, broken, o = {}) => {
                const src = path.join(dir, name), bare = path.join(dir, `${name}.git`);
                fs.mkdirSync(path.join(src, 'test'), { recursive: true }); git('init', '--quiet', '-b', 'main', src);
                fs.writeFileSync(path.join(src, 'package.json'), JSON.stringify({ name, scripts: { test: 'node test/run.js' } }));
                fs.writeFileSync(path.join(src, 'test', 'run.js'), run.replace('BROKEN', String(broken)));
                git('-C', src, 'add', '.'); git('-C', src, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '-m', 'first');
                git('clone', '--quiet', '--bare', src, bare);
                let verdict = null, log = '';
                const api = { log: async (_i, t) => { log += t; return { ok: true }; }, heartbeat: async () => ({ found: true, state: 'running', superseded: false }), finish: async (_i, v) => { verdict = v; return { ok: true }; } };
                await createRunner({ cfg: load(o), api, log: { log() {}, warn() {} } }).runJob({
                    run: { id: `cir_${name}`, sha: git('-C', src, 'rev-parse', 'HEAD').trim(), branch: 'main' }, repo: { full_name: `openvibers/${name}`, clone_url: `file://${bare}`, default_branch: 'main' },
                    image: 'docker.io/library/node:22-bookworm', command: { install: 'true', test: 'npm test' }, limits: { timeout_seconds: 90, cpus: 1, memory_mb: 1024 },
                });
                return { ...verdict, log };
            };
            const busy = await verdictOf('busy', false);
            assert.strictEqual(busy.state, 'success', busy.description + busy.log);
            assert.match(busy.description, /passed only on their own: busy\)/);
            assert.match(busy.log, /last look: 1 failed file once more, one at a time/);
            const broken = await verdictOf('broken', true);
            assert.strictEqual(broken.state, 'failure');
            assert.match(broken.description, /red on their own too: broken\)/);
            const off = await verdictOf('off', false, { lastLook: false });
            assert.strictEqual(off.state, 'failure');
            assert.doesNotMatch(off.log, /last look/);
        }
        console.log('ci-last-look: who gets the last look, its command, what counts as passed');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
