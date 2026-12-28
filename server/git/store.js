'use strict';

/**
 * Repositories on disk. A repository is a bare git repository at DATA_DIR/repos/<owner>/<name>.git; this
 * module is the only place that knows that path, and it reads it with plumbing only:
 *
 *   rev-parse --verify      a ref to a commit
 *   ls-tree                 a directory
 *   cat-file --batch        a blob (one process per hot repository, ./cat-file.js)
 *   log --format            history, contributors, commits per week
 *   show / diff-tree        one commit and its diff
 *
 * Every argument array begins with the command and a `--` or `--end-of-options` before anything a request
 * chose. Refs and paths are validated first (./refs.js), then git checks the ref again.
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { runGit, runText, configEnv, spawnGit } = require('./run');
const { validOwner, validName, validRef, validPath, checkRefWithGit } = require('./refs');
const { createCatFilePool } = require('./cat-file');
const { REPOS_DIR, HOOKS_DIR, TMP_DIR, CACHE_DIR } = require('../paths');

const REC = '\x1e';
const catFiles = createCatFilePool();

const repoDir = (owner, name) => path.join(REPOS_DIR, owner, `${name}.git`);

async function ensureDataDirs() {
    await fs.mkdir(REPOS_DIR, { recursive: true });
    await fs.mkdir(HOOKS_DIR, { recursive: true });
    await fs.mkdir(TMP_DIR, { recursive: true });
}

async function repoExists(owner, name) {
    try { return (await fs.stat(repoDir(owner, name))).isDirectory(); } catch { return false; }
}

async function dirBytes(dir) {
    let total = 0;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) total += await dirBytes(p);
        else if (e.isFile()) total += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
    }
    return total;
}

const repoBytes = (owner, name) => dirBytes(repoDir(owner, name));

/** A bare repository with our settings: no hooks but an empty directory, fsck on push, our size cap. */
async function initRepo(owner, name, { defaultBranch = 'main', maxPushBytes } = {}) {
    await ensureDataDirs();
    const dir = repoDir(owner, name);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    if (!(await repoExists(owner, name))) {
        await runGit(['init', '--bare', '--initial-branch', defaultBranch, dir], { timeoutMs: 30_000 });
        await setRepoConfig(dir, { maxPushBytes });
    }
    return dir;
}

async function setRepoConfig(dir, { maxPushBytes } = {}) {
    const pairs = {
        'receive.fsckObjects': 'true',
        'transfer.fsckObjects': 'true',
        'core.hooksPath': HOOKS_DIR,
        'receive.denyDeleteCurrent': 'ignore',
        'gc.auto': '0',
    };
    if (maxPushBytes) pairs['receive.maxInputSize'] = String(maxPushBytes);
    // -c on every call rather than writing config: the values cannot be edited by a repository.
    await runGit(['config', 'receive.fsckObjects', 'true'], { cwd: dir });
    await runGit(['config', 'transfer.fsckObjects', 'true'], { cwd: dir });
    await runGit(['config', 'core.hooksPath', HOOKS_DIR], { cwd: dir });
    await runGit(['config', 'gc.auto', '0'], { cwd: dir });
    if (maxPushBytes) await runGit(['config', 'receive.maxInputSize', String(maxPushBytes)], { cwd: dir });
}

async function setRemote(dir, url) {
    await runGit(['remote', 'remove', 'origin'], { cwd: dir, allowFailure: true });
    await runGit(['remote', 'add', 'origin', url], { cwd: dir });
}

/**
 * The commit a ref names, or null. Asked of the repository's running cat-file (a ref is read from disk on every
 * question, so a push shows at once): a new git process costs about 0.15 s on git.openvibe.codes (2026-12-28), more
 * than the rest of a page. rev-parse answers when cat-file cannot.
 */
async function resolveCommit(owner, name, ref) {
    if (!validRef(ref)) return null;
    const dir = repoDir(owner, name);
    if (!(await repoExists(owner, name))) return null;
    try {
        const obj = await catFiles.read(dir, `${ref}^{commit}`);
        return obj && obj.type === 'commit' ? obj.sha : null;
    } catch { /* cat-file is not running: ask rev-parse */ }
    try {
        const out = await runText(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], { cwd: dir });
        return out.trim() || null;
    } catch { return null; }
}

/** The tree a commit points at, or null (the commit is not here yet, or the name is not a commit). */
async function resolveTree(owner, name, sha) {
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(String(sha || ''))) return null;
    if (!(await repoExists(owner, name))) return null;
    try {
        const out = await runText(['rev-parse', '--verify', '--quiet', '--end-of-options', `${sha}^{tree}`], { cwd: repoDir(owner, name) });
        return out.trim() || null;
    } catch { return null; }
}

async function defaultRef(owner, name, branch = 'main') {
    return resolveCommit(owner, name, branch) ? branch : null;
}

function parseLsTree(text) {
    const out = [];
    for (const rec of text.split('\x00')) {
        if (!rec) continue;
        const m = /^(\d{6}) (\w+) ([0-9a-f]+)\s+(\d+|-)\t(.*)$/s.exec(rec);
        if (!m) continue;
        out.push({ mode: m[1], type: m[2], sha: m[3], size: m[4] === '-' ? null : Number(m[4]), name: m[5] });
    }
    return out;
}

/**
 * The last commit that touched each entry of a directory at a commit, from one history walk: `git log <sha> -- <dir>`
 * newest first with the paths each commit changed; the first commit naming an entry is its last one, and the walk
 * stops as soon as every entry has one. Was one `git log -1` per entry, one after another, and without the ref (so a
 * branch's tree showed the default branch's history): git.openvibe.codes tree pages took 0.86 s on average and 4.7 s
 * at p95 (2026-11-19). A commit's tree never changes, so the answer is kept by commit and directory: in memory, and
 * on disk per repository (DATA_DIR/cache/<owner>/<name>.git.json, its newest ON_DISK answers) for a restart. Two
 * readers of the same new commit share one walk; a commit on top of a known one walks only the commits since it.
 */
function bounded(max) {   // a Map that drops the longest unused key past `max`
    const m = new Map();
    return {
        get(k) { const v = m.get(k); if (v !== undefined) { m.delete(k); m.set(k, v); } return v; },
        set(k, v) { m.delete(k); m.set(k, v); if (m.size > max) m.delete(m.keys().next().value); },
        clear: () => m.clear(),
    };
}
const ON_DISK = 32;
const lastCommitsKept = bounded(2000);   // `${dir}\0${sha}\0${dirPath}` → Map(name → last commit)
const onDisk = bounded(200);              // dir → Promise<Map(`${sha}:${dirPath}` → { name: last commit })>
const walking = new Map();
const keptFile = (dir) => path.join(CACHE_DIR, `${path.relative(REPOS_DIR, dir)}.json`);
function diskFor(dir) {
    let m = onDisk.get(dir);
    if (!m) {
        m = fs.readFile(keptFile(dir), 'utf8').then((text) => new Map(Object.entries(JSON.parse(text)))).catch(() => new Map());
        onDisk.set(dir, m);
    }
    return m;
}
async function keepOnDisk(dir, sha, dirPath, found) {
    const m = await diskFor(dir);
    m.delete(`${sha}:${dirPath}`);
    m.set(`${sha}:${dirPath}`, Object.fromEntries(found));
    while (m.size > ON_DISK) m.delete(m.keys().next().value);
    const file = keptFile(dir);
    const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    try {
        await fs.writeFile(tmp, JSON.stringify(Object.fromEntries(m)));
        await fs.rename(tmp, file);
    } finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
}
async function knownLastCommits(dir, sha, dirPath) {
    const key = `${dir}\0${sha}\0${dirPath}`;
    let kept = lastCommitsKept.get(key);
    if (!kept) {
        const stored = (await diskFor(dir)).get(`${sha}:${dirPath}`);
        if (stored) lastCommitsKept.set(key, kept = new Map(Object.entries(stored)));
    }
    return kept || null;
}
async function lastCommitsFor(dir, sha, dirPath, names, { timeoutMs = 15_000 } = {}) {
    const key = `${dir}\0${sha}\0${dirPath}`;
    const kept = await knownLastCommits(dir, sha, dirPath);
    if (kept && names.every((n) => kept.has(n))) return kept;
    if (walking.has(key)) return walking.get(key);
    const work = (async () => {
        const walk = await sinceKnown(dir, sha, dirPath, names, timeoutMs) || await walkLastCommits(dir, [sha], dirPath, names, timeoutMs);
        if (walk.complete && walk.found.size === new Set(names).size) {   // a timed-out walk is asked again
            lastCommitsKept.set(key, walk.found);
            keepOnDisk(dir, sha, dirPath, walk.found).catch(() => {});
        }
        return walk.found;
    })().finally(() => walking.delete(key));
    walking.set(key, work);
    return work;
}
/**
 * A commit on top of a known one, through single-parent commits only (at most 32 back, their parents read through
 * cat-file): each of them changes only what it names, so `git log <sha> ^<known>` and the known answer for the rest
 * is the whole walk's answer. A merge on the way walks from the start.
 */
async function sinceKnown(dir, sha, dirPath, names, timeoutMs) {
    let at = sha;
    for (let i = 0; i < 32; i += 1) {
        const obj = await catFiles.read(dir, at).catch(() => null);
        if (!obj || obj.type !== 'commit') return null;
        const head = obj.data.toString('utf8').split('\n\n')[0];
        const parents = [...head.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map((m) => m[1]);
        if (parents.length !== 1) return null;
        [at] = parents;
        const base = await knownLastCommits(dir, at, dirPath);
        if (base) {
            const walk = await walkLastCommits(dir, [sha, `^${at}`], dirPath, names, timeoutMs);
            for (const n of names) if (!walk.found.has(n) && base.has(n)) walk.found.set(n, base.get(n));
            return walk;
        }
    }
    return null;
}
/** { found: Map(name → last commit), complete: the walk saw every commit it had to, or found every entry }. */
function walkLastCommits(dir, revs, dirPath, names, timeoutMs) {
    const want = new Set(names);
    const found = new Map();
    if (!want.size) return Promise.resolve({ found, complete: true });
    const prefix = dirPath ? `${dirPath}/` : '';
    const args = ['log', '--format=%x1e%H%x00%s%x00%cI%x00%an', '--name-only', '-z', '--no-renames', ...revs, '--'];
    if (dirPath) args.push(dirPath);
    return new Promise((resolve) => {
        let child;
        try { child = spawnGit(args, { cwd: dir, timeoutMs }); } catch { resolve({ found, complete: false }); return; }
        let buf = '';
        let done = false;
        const finish = (complete) => {
            if (done) return;
            done = true;
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
            resolve({ found, complete: complete || found.size >= want.size });
        };
        const take = (record) => {
            const parts = record.split('\0');
            const [commit, message, date, author] = parts;
            if (!/^[0-9a-f]{40,64}$/.test(commit || '')) return;
            const last = { sha: commit, message: message || '', date, author_name: author || '' };
            for (let i = 4; i < parts.length; i += 1) {
                const file = parts[i].replace(/^\n/, '');
                if (!file || !file.startsWith(prefix)) continue;
                const entry = file.slice(prefix.length).split('/')[0];
                if (want.has(entry) && !found.has(entry)) found.set(entry, last);
            }
        };
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            buf += chunk;
            let end;
            while ((end = buf.indexOf('\x1e', 1)) > 0) {
                take(buf.slice(1, end));
                buf = buf.slice(end);
                if (found.size >= want.size) return finish(true);
            }
        });
        child.stdout.on('error', () => finish(false));
        child.on('error', () => finish(false));
        child.on('close', (code) => { if (buf.startsWith('\x1e')) take(buf.slice(1)); finish(code === 0); });
    });
}

/** One directory at a ref: entries with mode, size and the last commit that touched each. A commit's listing is kept. */
const listings = bounded(1000);
async function readTree(owner, name, ref, dirPath = '', { withLastCommit = true, limit = 300 } = {}) {
    if (!validRef(ref) || !validPath(dirPath)) return null;
    const sha = await resolveCommit(owner, name, ref);
    if (!sha) return null;
    const dir = repoDir(owner, name);
    let entries = listings.get(`${dir}\0${sha}\0${dirPath}`);
    if (!entries) {
        // `<commit>:<dir>` lists the directory's children by their own names. `<commit> -- <dir>` (until 2026-11-19)
        // listed the directory itself, so every subfolder on git.openvibe.codes showed one row: the folder, at "dir/dir".
        let out;
        try {
            out = await runText(['ls-tree', '-z', '-l', dirPath ? `${sha}:${dirPath}` : sha], { cwd: dir, maxBuffer: 8 * 1024 * 1024 });
        } catch (err) {
            if (err && err.code === 128) return null;   // no such directory at this ref, or a file
            throw err;
        }
        entries = parseLsTree(out);
        if (entries.length <= 2000) listings.set(`${dir}\0${sha}\0${dirPath}`, entries);
    }
    const shown = entries.slice(0, limit).map((e) => ({ ...e }));
    for (const e of shown) e.path = dirPath ? `${dirPath}/${e.name}` : e.name;
    if (withLastCommit) {
        const last = await lastCommitsFor(dir, sha, dirPath, shown.map((e) => e.name)).catch(() => new Map());
        for (const e of shown) e.last_commit = last.get(e.name) || null;
    }
    return { ref, path: dirPath, commit: sha, entries: shown, truncated: entries.length > shown.length };
}

/** The existing browse object's type, without reading its contents. Used only after the page's visibility check. */
async function browseType(owner, name, ref, filePath = '') {
    if (!validOwner(owner) || !validName(name) || !validRef(ref) || !validPath(filePath)) return null;
    const sha = await resolveCommit(owner, name, ref);
    if (!sha) return null;
    if (!filePath) return 'tree';
    try {
        const type = (await runText(['cat-file', '-t', '--', `${sha}:${filePath}`], { cwd: repoDir(owner, name), maxBuffer: 1024 })).trim();
        return type === 'tree' || type === 'blob' ? type : null;
    } catch { return null; }
}

/** A file's bytes through the repository's cat-file process; null when it is not a blob at that ref. */
async function readBlob(owner, name, ref, filePath, { maxBytes = 2 * 1024 * 1024 } = {}) {
    if (!validRef(ref) || !validPath(filePath) || !filePath) return null;
    if (!(await resolveCommit(owner, name, ref))) return null;
    const dir = repoDir(owner, name);
    const obj = await catFiles.read(dir, `${ref}:${filePath}`);
    if (!obj || obj.type !== 'blob') return null;
    const truncated = obj.size > maxBytes;
    const data = truncated ? obj.data.subarray(0, maxBytes) : obj.data;
    const binary = data.includes(0);
    return {
        type: obj.type, size: obj.size, truncated, binary,
        text: binary ? null : data.toString('utf8'),
    };
}

async function rawBlob(owner, name, ref, filePath, { maxBytes = 16 * 1024 * 1024 } = {}) {
    const blob = await readBlob(owner, name, ref, filePath, { maxBytes });
    if (!blob) return null;
    return blob;
}

/** The raw bytes of a blob (the raw file link). */
async function blobBytes(owner, name, ref, filePath, { maxBytes = 16 * 1024 * 1024 } = {}) {
    if (!validRef(ref) || !validPath(filePath) || !filePath) return null;
    if (!(await resolveCommit(owner, name, ref))) return null;
    const obj = await catFiles.read(repoDir(owner, name), `${ref}:${filePath}`);
    if (!obj || obj.type !== 'blob') return null;
    return { size: obj.size, data: obj.data.subarray(0, maxBytes), truncated: obj.size > maxBytes };
}

/**
 * A branch and files in one request, no clone: git plumbing on a temporary index.
 * files [{ path, content, encoding?: 'utf8'|'base64' }]; base is a commit-ish or a branch (default: the
 * repository's default branch). Returns { sha, branch, tree }.
 */
const commitLocks = new Map();
async function commitFiles(owner, name, { branch, message, files, base, author, committer }, { defaultBranch = 'main', maxBytes = 512 * 1024 * 1024 } = {}) {
    if (!validRef(branch)) throw Object.assign(new Error('branch is not a valid ref'), { status: 422 });
    if (!message || typeof message !== 'string' || message.length > 100000) throw Object.assign(new Error('a message is required'), { status: 422 });
    if (!Array.isArray(files) || !files.length || files.length > 200) throw Object.assign(new Error('one to 200 files are required'), { status: 422 });
    let total = 0;
    for (const f of files) {
        if (!f || !validPath(f.path) || !f.path) throw Object.assign(new Error('every file needs a safe path'), { status: 422 });
        const buf = Buffer.from(String(f.content == null ? '' : f.content), f.encoding === 'base64' ? 'base64' : 'utf8');
        total += buf.length;
        if (total > maxBytes) throw Object.assign(new Error('the files are larger than a push may be'), { status: 413 });
        f.buffer = buf;
    }
    const dir = repoDir(owner, name);
    if (!(await repoExists(owner, name))) throw Object.assign(new Error('no such repository'), { status: 404 });
    const lockKey = dir;
    const previous = commitLocks.get(lockKey) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const mine = previous.then(() => gate);
    commitLocks.set(lockKey, mine);
    try {
        await previous;
        const baseRef = base || (await resolveCommit(owner, name, branch) ? branch : defaultBranch);
        const baseSha = await resolveCommit(owner, name, baseRef);
        if (!baseSha) throw Object.assign(new Error('the base branch has no commits yet'), { status: 422 });
        const indexFile = path.join(TMP_DIR, `commit-${crypto.randomBytes(8).toString('hex')}.index`);
        const who = {
            name: (author && author.name) || 'OpenVibe Git', email: (author && author.email) || 'git@openvibe.codes',
        };
        const env = {
            GIT_INDEX_FILE: indexFile,
            GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email,
            GIT_COMMITTER_NAME: (committer && committer.name) || who.name, GIT_COMMITTER_EMAIL: (committer && committer.email) || who.email,
        };
        try {
            await runGit(['read-tree', baseSha], { cwd: dir, env });
            for (const f of files) {
                const sha = (await runGit(['hash-object', '-w', '--stdin'], { cwd: dir, input: f.buffer })).stdout.toString('utf8').trim();
                await runGit(['update-index', '--add', '--cacheinfo', '100644', sha, f.path], { cwd: dir, env });
            }
            const tree = (await runGit(['write-tree'], { cwd: dir, env })).stdout.toString('utf8').trim();
            const commit = (await runGit(['commit-tree', tree, '-p', baseSha, '-m', message], { cwd: dir, env })).stdout.toString('utf8').trim();
            const old = await resolveCommit(owner, name, branch);
            const refArgs = ['update-ref', `refs/heads/${branch}`, commit];
            if (old) refArgs.push(old);
            await runGit(refArgs, { cwd: dir });
            return { sha: commit, branch, tree, base: baseSha };
        } finally {
            release();
            if (commitLocks.get(lockKey) === mine) commitLocks.delete(lockKey);
            await fs.rm(indexFile, { force: true }).catch(() => {});
        }
    } catch (err) {
        release();
        if (commitLocks.get(lockKey) === mine) commitLocks.delete(lockKey);
        throw err;
    }
}

/** The history of a ref, optionally of one path. */
const histories = bounded(500);
async function history(owner, name, ref, { path: filePath = '', limit = 50, skip = 0 } = {}) {
    if (!validRef(ref) || !validPath(filePath)) return null;
    const sha = await resolveCommit(owner, name, ref);
    if (!sha) return null;
    const dir = repoDir(owner, name);
    const n = Math.max(1, Math.min(200, Number(limit) || 50));
    const args = ['log', `--max-count=${n}`, `--skip=${Math.max(0, Number(skip) || 0)}`, `--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%cI%x00%P${REC}`, sha];
    if (filePath) args.push('--', filePath);
    const key = `${dir}\0${args.join('\0')}`;   // the commit is in it: a page of history never changes
    let out = histories.get(key);
    if (out === undefined) {
        out = await runText(args, { cwd: dir, maxBuffer: 16 * 1024 * 1024 });
        if (out.length <= 256 * 1024) histories.set(key, out);
    }
    return out.split(REC).map((r) => r.replace(/^\n/, '')).filter(Boolean).map((rec) => {
        const [shaFull, short, subject, authorName, authorEmail, date, parents] = rec.split('\x00');
        return { sha: shaFull, short, subject, author: { name: authorName, email: authorEmail }, date, parents: parents ? parents.split(' ').filter(Boolean) : [] };
    });
}

async function commitDetail(owner, name, sha, { diff = true } = {}) {
    if (!/^[0-9a-f]{7,64}$/.test(String(sha))) return null;
    if (!(await repoExists(owner, name))) return null;
    const dir = repoDir(owner, name);
    let out;
    try {
        out = await runText(['show', '-s', '--format=%H%x00%B%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%P%x00%T', sha], { cwd: dir });
    } catch { return null; }
    const [full, message, an, ae, ad, cn, ce, cd, parents, tree] = out.split('\x00');
    if (!full) return null;
    const record = {
        sha: full, message: message || '', author: { name: an, email: ae, date: ad }, committer: { name: cn, email: ce, date: cd },
        parents: parents ? parents.split(' ').filter(Boolean) : [], tree_sha: tree, date: cd,
    };
    if (diff) {
        try {
            const numstat = await runText(['show', '--format=', '--numstat', '--no-renames', full], { cwd: dir, maxBuffer: 8 * 1024 * 1024 });
            const files = [];
            let additions = 0; let deletions = 0;
            for (const line of numstat.split('\n')) {
                const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
                if (!m) continue;
                const add = m[1] === '-' ? 0 : Number(m[1]);
                const del = m[2] === '-' ? 0 : Number(m[2]);
                additions += add; deletions += del;
                files.push({ path: m[3], status: 'modified', additions: add, deletions: del, patch: null });
            }
            const patch = await runText(['show', '--format=', '--patch', '--no-color', '--no-renames', full], { cwd: dir, maxBuffer: 8 * 1024 * 1024 });
            record.stats = { files: files.length, additions, deletions };
            record.files = files;
            record.diff = patch;
        } catch {
            record.stats = { files: 0, additions: 0, deletions: 0 };
            record.files = [];
            record.diff = '';
        }
    }
    return record;
}

function parseRefs(out) {
    return out.split(REC).map((r) => r.replace(/^\n/, '')).filter(Boolean).map((rec) => {
        const [name, sha, date, subject] = rec.split('\x00');
        return { name, sha, date, subject: subject || '' };
    });
}

async function branches(owner, name) {
    if (!(await repoExists(owner, name))) return [];
    const out = await runText(['for-each-ref', 'refs/heads', `--format=%(refname:short)%00%(objectname)%00%(committerdate:iso-strict)%00%(contents:subject)${REC}`], { cwd: repoDir(owner, name) });
    return parseRefs(out);
}

async function tags(owner, name) {
    if (!(await repoExists(owner, name))) return [];
    const out = await runText(['for-each-ref', 'refs/tags', `--format=%(refname:short)%00%(objectname)%00%(creatordate:iso-strict)%00%(contents:subject)${REC}`], { cwd: repoDir(owner, name) });
    return parseRefs(out);
}

async function contributors(owner, name, ref = 'main') {
    if (!validRef(ref) || !(await resolveCommit(owner, name, ref))) return [];
    const out = await runText(['shortlog', '-sne', ref], { cwd: repoDir(owner, name), maxBuffer: 4 * 1024 * 1024 });
    const list = [];
    for (const line of out.split('\n')) {
        const m = /^\s*(\d+)\t(.+) <([^>]*)>$/.exec(line);
        if (m) list.push({ commits: Number(m[1]), name: m[2], email: m[3] });
    }
    return list;
}

/** Commits per ISO week, oldest first, for the last `weeks` weeks. */
async function commitsPerWeek(owner, name, ref = 'main', { weeks = 26 } = {}) {
    if (!validRef(ref) || !(await resolveCommit(owner, name, ref))) return [];
    const since = new Date(Date.now() - weeks * 7 * 86400_000).toISOString();
    const out = await runText(['log', `--since=${since}`, '--format=%cI', ref], { cwd: repoDir(owner, name), maxBuffer: 16 * 1024 * 1024 });
    const counts = new Map();
    const monday = (d) => {
        const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
        const day = (x.getUTCDay() + 6) % 7;
        x.setUTCDate(x.getUTCDate() - day);
        return x.toISOString().slice(0, 10);
    };
    const now = new Date();
    for (let i = weeks - 1; i >= 0; i -= 1) {
        const d = new Date(now.getTime() - i * 7 * 86400_000);
        counts.set(monday(d), 0);
    }
    for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const w = monday(new Date(line));
        if (counts.has(w)) counts.set(w, counts.get(w) + 1);
    }
    return [...counts.entries()].map(([week, commits]) => ({ week, commits }));
}

const LANGUAGES = {
    js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript', jsx: 'JavaScript',
    css: 'CSS', scss: 'SCSS', html: 'HTML', htm: 'HTML', json: 'JSON', md: 'Markdown', sql: 'SQL', sh: 'Shell',
    yml: 'YAML', yaml: 'YAML', py: 'Python', go: 'Go', rs: 'Rust', rb: 'Ruby', php: 'PHP', java: 'Java', c: 'C',
    h: 'C', cc: 'C++', cpp: 'C++', hpp: 'C++', cs: 'C#', swift: 'Swift', kt: 'Kotlin', svg: 'SVG', png: 'Image',
    jpg: 'Image', jpeg: 'Image', gif: 'Image', webp: 'Image', woff2: 'Font', woff: 'Font', lock: 'Lockfile',
};

/** Language shares by bytes across a ref's tree (the language bar). */
async function languages(owner, name, ref = 'main') {
    if (!validRef(ref) || !(await resolveCommit(owner, name, ref))) return {};
    const out = await runText(['ls-tree', '-r', '-l', ref], { cwd: repoDir(owner, name), maxBuffer: 32 * 1024 * 1024 });
    const total = new Map();
    for (const rec of out.split('\n')) {
        const m = /^\d{6} \w+ [0-9a-f]+\s+(\d+)\t(.*)$/.exec(rec);
        if (!m) continue;
        const file = m[2];
        const ext = path.extname(file).slice(1).toLowerCase();
        const lang = LANGUAGES[ext];
        if (!lang) continue;
        total.set(lang, (total.get(lang) || 0) + Number(m[1]));
    }
    const sum = [...total.values()].reduce((a, b) => a + b, 0);
    if (!sum) return {};
    return Object.fromEntries([...total.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round((v / sum) * 1000) / 10]));
}

/** Write the first commit of a starter repository from files on disk. */
async function writeInitialCommit(owner, name, { files, message, defaultBranch = 'main' }) {
    const dir = repoDir(owner, name);
    const indexFile = path.join(TMP_DIR, `${owner}-${name}-${Date.now()}.index`);
    const env = {
        GIT_INDEX_FILE: indexFile,
        GIT_AUTHOR_NAME: 'OpenVibe Git', GIT_AUTHOR_EMAIL: 'git@openvibe.codes',
        GIT_COMMITTER_NAME: 'OpenVibe Git', GIT_COMMITTER_EMAIL: 'git@openvibe.codes',
    };
    try {
        await runGit(['read-tree', '--empty'], { cwd: dir, env });
        for (const file of files) {
            const sha = (await runGit(['hash-object', '-w', '--stdin'], { cwd: dir, input: Buffer.from(file.content, 'utf8') })).stdout.toString('utf8').trim();
            await runGit(['update-index', '--add', '--cacheinfo', '100644', sha, file.path], { cwd: dir, env });
        }
        const tree = (await runGit(['write-tree'], { cwd: dir, env })).stdout.toString('utf8').trim();
        const commit = (await runGit(['commit-tree', tree, '-m', message], { cwd: dir, env })).stdout.toString('utf8').trim();
        await runGit(['update-ref', `refs/heads/${defaultBranch}`, commit], { cwd: dir });
        return commit;
    } finally {
        await fs.rm(indexFile, { force: true }).catch(() => {});
    }
}

/** Clone a mirror for the first time (a bare mirror with refs/* as they are). */
async function cloneMirror(owner, name, url, { timeoutMs = 600_000 } = {}) {
    await ensureDataDirs();
    const dir = repoDir(owner, name);
    await fs.mkdir(path.dirname(dir), { recursive: true });
    const tmp = `${dir}.tmp-${Date.now()}`;
    try {
        await runGit(['clone', '--mirror', '--quiet', url, tmp], { timeoutMs, maxBuffer: 16 * 1024 * 1024 });
        await fs.rename(tmp, dir);
        await setRepoConfig(dir);
        return true;
    } catch (err) {
        await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
        throw err;
    }
}

/** A fork on this disk, from one of our bare repositories (no network). */
async function cloneLocal(srcOwner, srcName, dstOwner, dstName, { timeoutMs = 120_000 } = {}) {
    await ensureDataDirs();
    const dst = repoDir(dstOwner, dstName);
    const tmp = `${dst}.tmp-${Date.now()}`;
    await fs.mkdir(path.dirname(dst), { recursive: true });
    try {
        await runGit(['clone', '--bare', '--quiet', repoDir(srcOwner, srcName), tmp], { timeoutMs, maxBuffer: 8 * 1024 * 1024 });
        await fs.rename(tmp, dst);
        await setRepoConfig(dst);
        return true;
    } catch (err) {
        await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
        throw err;
    }
}

/** Fetch a mirror's branches and tags again. */
async function fetchMirror(owner, name, { timeoutMs = 600_000 } = {}) {
    const dir = repoDir(owner, name);
    await runGit(['fetch', '--prune', '--tags', '--quiet', 'origin'], { cwd: dir, timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

function parseRefList(out, separator) {
    const refs = new Map();
    for (const line of String(out || '').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const at = trimmed.indexOf(separator);
        if (at < 0) continue;
        const sha = trimmed.slice(0, at).trim();
        const ref = trimmed.slice(at + separator.length).trim();
        if (!/^[0-9a-f]{40,64}$/.test(sha) || !ref.startsWith('refs/')) continue;
        refs.set(ref, sha);
    }
    return refs;
}

/** The heads and tags the remote advertises, read with git's own ls-refs (no REST quota). */
async function remoteRefs(owner, name, { timeoutMs = 60_000 } = {}) {
    const out = await runText(['ls-remote', '--refs', '--heads', '--tags', 'origin'], { cwd: repoDir(owner, name), timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return parseRefList(out, '\t');
}

/** The heads and tags this mirror already has. */
async function localRefs(owner, name) {
    const out = await runText(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'], { cwd: repoDir(owner, name), maxBuffer: 16 * 1024 * 1024 });
    return parseRefList(out, ' ');
}

/** Whether the remote advertises anything this mirror does not have: the poll reads refs before it fetches. */
async function mirrorChanged(owner, name, { timeoutMs = 60_000 } = {}) {
    const [remote, local] = await Promise.all([remoteRefs(owner, name, { timeoutMs }), localRefs(owner, name)]);
    if (remote.size !== local.size) return true;
    for (const [ref, sha] of remote) if (local.get(ref) !== sha) return true;
    return false;
}

/** Push a repository mirror to another URL, the token in the environment (never argv, never the log). */
async function pushMirror(owner, name, url, { token, timeoutMs = 600_000 } = {}) {
    const dir = repoDir(owner, name);
    const env = configEnv({ 'http.extraHeader': `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` });
    await runGit(['push', '--mirror', '--quiet', url], { cwd: dir, timeoutMs, env, maxBuffer: 16 * 1024 * 1024 });
}

async function removeRepo(owner, name) {
    catFiles.forget(repoDir(owner, name));
    await fs.rm(repoDir(owner, name), { recursive: true, force: true });
    onDisk.set(repoDir(owner, name), Promise.resolve(new Map()));
    await fs.rm(keptFile(repoDir(owner, name)), { force: true });   // its commit messages go with it
}

/** After a push: the branch's top folder and its last commits are worked out now, so the first reader does not wait. */
function prepare(owner, name, ref) {
    return readTree(owner, name, ref || 'main', '').then(() => true, () => false);
}

/** Tests: forget what memory keeps, as a restart does (the disk copy stays). */
function forgetKept() { for (const m of [lastCommitsKept, onDisk, listings, histories]) m.clear(); }

module.exports = {
    repoDir, ensureDataDirs, repoExists, repoBytes, initRepo, setRepoConfig, setRemote, resolveCommit, resolveTree, defaultRef,
    readTree, readBlob, rawBlob, blobBytes, browseType, history, commitDetail, branches, tags, contributors, commitsPerWeek, languages, commitFiles,
    writeInitialCommit, cloneMirror, cloneLocal, fetchMirror, pushMirror, removeRepo, parseLsTree, catFiles,
    remoteRefs, localRefs, mirrorChanged, prepare, forgetKept,
};
