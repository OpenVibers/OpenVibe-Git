'use strict';

/**
 * Code in the network's colours (openvibe-shared/ov-code, 2027-01-02): the file view, a diff's two sides, blame, search
 * hits and README code. The colours come with the page; ov-code escapes every character, so code is never markup. Past
 * ov-code's budget (200 KB) it answers with plain text at once. Its look is /shared/ov-code.css, linked by the layout
 * only on a page that has code.
 */
const OVCode = require('openvibe-shared/ov-code');

/** The language ov-code knows a file by ('text' when none). */
const langOf = (path) => OVCode.langOf(path) || 'text';

/** The language's name for people ("JavaScript", "Text"). */
const languageName = (lang) => (lang && lang !== 'text' && OVCode.LANGS[lang]) || 'Text';

/**
 * Lines of text → the coloured HTML of each line, one for each of git's lines. A carriage return is not a line of its
 * own to git, so it is not one here either: the numbers stay the ones blame, grep and links use.
 */
function lines(list, lang) {
    const text = list.map((l) => String(l == null ? '' : l).replace(/\r/g, '')).join('\n');
    const out = OVCode.html(text, lang).split('\n');
    return out.length === list.length ? out : list.map((l) => OVCode.html(String(l == null ? '' : l).replace(/\r/g, ''), 'text'));
}

/**
 * A diff's lines coloured by the file's language. Each row says which side it stands on: 'old' (removed), 'new'
 * (added), 'both' (unchanged) or null (a hunk's head, git's own lines). Each side is read as the code it was, so a
 * string or a comment over several lines keeps its colour; a row with null starts a new piece.
 * Returns the HTML of each row's text; a null row comes back escaped, in no colour. An unchanged line can read differently on
 * each side (a comment opened above it was taken away): the answer is the new file's, and answer.old[i] the old file's.
 */
function diffLines(rows, lang) {
    const html = rows.map((r) => OVCode.html(r.text, 'text'));
    html.old = html.slice();
    let old = [], now = [];
    const paint = () => {
        const a = lines(old.map((i) => rows[i].text), lang), b = lines(now.map((i) => rows[i].text), lang);
        old.forEach((i, j) => { html.old[i] = a[j]; if (rows[i].side === 'old') html[i] = a[j]; });
        now.forEach((i, j) => { html[i] = b[j]; });
        old = []; now = [];
    };
    rows.forEach((r, i) => {
        if (!r.side) { paint(); return; }
        if (r.side !== 'new') old.push(i);
        if (r.side !== 'old') now.push(i);
    });
    paint();
    return html;
}

/**
 * A unified diff's text → rows: each line's side and text without its sign, and the file (b/ path) it belongs to. A
 * hunk's head says how many lines each side has, so a removed "-- comment" is a line of code, never git's "--- a/…".
 */
function diffRowsOf(diff) {
    let path = '', old = 0, now = 0;
    return String(diff || '').split('\n').map((line) => {
        const sign = line[0];
        if (old > 0 || now > 0) {
            const side = sign === '+' ? 'new' : sign === '-' ? 'old' : sign === ' ' || line === '' ? 'both' : null;
            if (side) { if (side !== 'new') old--; if (side !== 'old') now--; return { line, path, side, text: line.slice(1) }; }
        }
        const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
        if (hunk) { old = hunk[1] == null ? 1 : +hunk[1]; now = hunk[2] == null ? 1 : +hunk[2]; }
        const head = /^diff --git a\/.* b\/(.*)$/.exec(line) || /^\+\+\+ b\/(.*)$/.exec(line);
        if (head) path = head[1];
        return { line, path, side: null, text: line };
    });
}

/** A whole unified diff coloured: the HTML of each row's text (without its sign), file by file in its own language; .old as diffLines. */
function colourDiff(rows) {
    const html = new Array(rows.length); html.old = new Array(rows.length);
    for (let i = 0; i < rows.length;) {
        let j = i;
        while (j < rows.length && rows[j].path === rows[i].path) j++;
        const part = diffLines(rows.slice(i, j), langOf(rows[i].path));
        part.forEach((h, k) => { html[i + k] = h; html.old[i + k] = part.old[k]; });
        i = j;
    }
    return html;
}

/** A fenced block in Markdown: ov-code's frame (language, Copy, Wrap, line numbers from 7 lines). */
const fence = (code, lang) => OVCode.block(code, { lang });

/** True when a page's HTML has ov-code's marks, so the layout links its look. */
const hasCode = (html) => /\bclass="[^"]*\b(?:ovcd|tk-[a-z]+)\b/.test(String(html || ''));

module.exports = { langOf, languageName, lines, diffLines, diffRowsOf, colourDiff, fence, hasCode };
