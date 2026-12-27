'use strict';

/** Recover one public repository's mis-split browse address, never widening the normal ref/path validators. */
const { validRef, validPath } = require('../git/refs');

function joined(ref, path) {
    return path ? `${ref}/${path}` : ref;
}

/** Choose the longest named ref at a component boundary. A branch and tag with the same name are ambiguous. */
function namedAddress(address, refs) {
    if (!validPath(address) || !address) return null;
    const matches = [];
    for (const full of refs.keys()) {
        const name = full.startsWith('refs/heads/') ? full.slice(11) : full.startsWith('refs/tags/') ? full.slice(10) : '';
        if (!validRef(name) || (address !== name && !address.startsWith(name + '/'))) continue;
        matches.push(name);
    }
    matches.sort((a, b) => b.length - a.length);
    const ref = matches[0];
    if (!ref || matches[1] === ref) return null;
    const path = address.slice(ref.length + (address === ref ? 0 : 1));
    return validPath(path) ? { ref, path } : null;
}

function decodedOnce(s) {
    if (!s.includes('%')) return s;
    try { return decodeURIComponent(s); } catch { return null; }
}

/**
 * The page has already checked repository visibility and tried its exact ref/path. Only public repositories
 * get a repaired address. Read object metadata, not file contents, and at most one extra decoding pass.
 */
async function browseCorrection(git, row, { ref, path, slash }) {
    if (row.visibility !== 'public') return null;
    const tried = new Set();
    let refs;
    const read = async (candidate) => {
        if (!candidate || !validRef(candidate.ref) || !validPath(candidate.path)) return null;
        if (refs && refs.has('refs/heads/' + candidate.ref) && refs.has('refs/tags/' + candidate.ref)) return null;
        const key = JSON.stringify([candidate.ref, candidate.path]);
        if (tried.has(key)) return null;
        tried.add(key);
        const type = await git.browseType(row.owner_username, row.name, candidate.ref, candidate.path);
        return type === 'tree' || type === 'blob' ? { ...candidate, type } : null;
    };

    const original = slash == null ? joined(ref, path) : slash;
    if (!validPath(original) || !original) return null;
    try { refs = await git.localRefs(row.owner_username, row.name); } catch { return null; }
    if (slash == null) {
        const exact = await read({ ref, path });
        if (exact) return exact;
    }
    let found = await read(namedAddress(original, refs));
    if (found) return found;

    const decoded = decodedOnce(original);
    if (!decoded || decoded === original || !validPath(decoded)) return null;
    if (slash == null) {
        const nextRef = decodedOnce(ref), nextPath = decodedOnce(path);
        found = await read({ ref: nextRef, path: nextPath });
        if (found) return found;
    }
    return read(namedAddress(decoded, refs));
}

function browseLocation(row, at, plain = false) {
    const q = new URLSearchParams({ ref: at.ref });
    if (at.path) q.set('path', at.path);
    if (at.type === 'blob' && plain) q.set('plain', '1');
    return `/${encodeURIComponent(row.owner_username)}/${encodeURIComponent(row.name)}/${at.type}?${q}`;
}

module.exports = { browseCorrection, browseLocation };
