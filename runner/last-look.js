'use strict';
/**
 * The last look (12-28): after a red suite, the files that failed run once more, one at a time, with twice the time.
 *
 * Why: in ten hours 104 of 127 runs on the machines that share their cores were red, and nearly all of those reds were
 * waits that ran out ("no answer in 60000 ms"): two suites of eight files and six browsers on eight cores. The same files
 * passed as soon as they ran alone, so a good change and a broken one looked the same. Now a run is green when every file
 * passed, at the latest on its own, and its description names the ones that needed it; a file that fails alone too is red.
 *
 *   planOf(output, { test, testScript, scale }) → { files, script } or { why }
 *     output      what the test phase printed (openvibe-shared/test-runner: `✗ name.test.js`, `147/150 test files passed`)
 *     test        the run's test command: only `npm test` is known well enough to be asked for single files
 *     testScript  package.json's scripts.test: `node test/run.js`, with whatever follows it (it runs after the files)
 *     scale       OV_TEST_TIMEOUT_SCALE of the first round; the last look gets twice that (at most 10)
 *   stillRed(output, files) → the files of the plan that did not pass now (a file that is skipped the second time did not pass)
 *
 * Nothing runs again when the suite did not reach its summary (it was killed), when more than MOST files failed (that is
 * the change, not the machine), or when the count in the summary and the names above it disagree.
 */
const MOST = 40;
const MAX_MS = 25 * 60_000;
const FAILED = /^✗ +([A-Za-z0-9_][A-Za-z0-9_./-]*\.test\.[cm]?js)(?=\s|$)/gm;
const PASSED = /^✓ +([A-Za-z0-9_][A-Za-z0-9_./-]*\.test\.[cm]?js)(?=\s|$)/gm;
const SUMMARY = /^(\d+)\/(\d+) test files passed(?:, (\d+) skipped)?/gm;
const RUN = /^(node test\/run\.js(?: [^&|;<>`$()\n]*)?)((?:&&|;).*)?$/s;

const names = (output, re) => [...new Set([...String(output).matchAll(re)].map((m) => m[1]))];

function planOf(output, { test, testScript, scale = 1 } = {}) {
    if (!/^npm (?:test|run test)$/.test(String(test || '').trim())) return { why: 'its test command is not npm test' };
    const run = RUN.exec(String(testScript || '').trim());
    if (!run) return { why: 'its npm test does not start with node test/run.js' };
    const summary = [...String(output).matchAll(SUMMARY)].pop();
    if (!summary) return { why: 'the suite did not reach its summary' };
    const files = names(output, FAILED), failed = Number(summary[2]) - Number(summary[1]) - Number(summary[3] || 0);
    if (!failed || files.length !== failed) return { why: `${failed} files failed by the summary, ${files.length} by name` };
    if (failed > MOST) return { why: `${failed} files failed; that many are the change, not the machine` };
    const time = Math.min(10, Math.max(2, 2 * (Number(scale) || 1)));
    return {
        files,
        script: `export PATH="$PWD/node_modules/.bin:$PATH" OV_TEST_PARALLEL=1 OV_SERIAL_PARALLEL=1 OV_TEST_CACHE=off OV_TEST_TIMEOUT_SCALE=${time}\n`
            + `${run[1].trim()} ${files.join(' ')}${run[2] ? ` ${run[2]}` : ''}`,
    };
}

function stillRed(output, files) {
    const ok = new Set(names(output, PASSED));
    const bad = new Set(names(output, FAILED));
    return files.filter((f) => bad.has(f) || !ok.has(f));
}

/** A few names for a one-line description. */
const few = (files, most = 6) => `${files.slice(0, most).map((f) => f.replace(/\.test\.[cm]?js$/, '')).join(', ')}${files.length > most ? ` and ${files.length - most} more` : ''}`;

module.exports = { planOf, stillRed, few, MOST, MAX_MS };
