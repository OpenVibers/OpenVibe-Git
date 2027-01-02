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

// ── A changed line beside the one it replaced (the way openvibe-publishing's ':::change' pairs them, #593) ──
const WORD = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const LONG = 2000;   // a longer line (minified code) is the change as a whole

/** The longest run two lists of words keep, as ops [kind, text]: '=' kept, '-' only in a, '+' only in b; null past the budget. */
function wordOps(a, b, budget) {
    let s = 0, e = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const x = a.slice(s, a.length - e), y = b.slice(s, b.length - e), w = y.length + 1;
    if ((x.length + 1) * w > budget.cells) return null;
    budget.cells -= (x.length + 1) * w;
    const L = new Uint16Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) L[i * w + j] = x[i] === y[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
    const ops = a.slice(0, s).map((t) => ['=', t]);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
        if (i < x.length && j < y.length && x[i] === y[j]) { ops.push(['=', x[i++]]); j++; } else if (j < y.length && (i === x.length || L[i * w + j + 1] >= L[(i + 1) * w + j])) ops.push(['+', y[j++]]); else ops.push(['-', x[i++]]);
    }
    return ops.concat(a.slice(a.length - e).map((t) => ['=', t]));
}

/**
 * A removed line and an added one: the words that differ, as [from, to] places in each ([old ranges, new ranges]), or
 * null when too little stayed (then the whole line is the change). A place is a UTF-16 unit, so an emoji counts two.
 */
function wordsBetween(was, now, budget = { cells: 4e6 }) {
    was = String(was).replace(/\r/g, ''); now = String(now).replace(/\r/g, '');
    if (was.length > LONG || now.length > LONG) return null;
    const ops = wordOps(was.match(WORD) || [], now.match(WORD) || [], budget), bare = (t) => t.replace(/\s+/g, '').length;
    if (!ops) return null;
    const kept = ops.reduce((n, [k, t]) => n + (k === '=' ? bare(t) : 0), 0);
    if (kept < 0.4 * Math.max(bare(was), bare(now))) return null;
    const at = { '-': 0, '+': 0 }, put = { '-': [], '+': [] }, line = { '-': was, '+': now };
    for (const [k, t] of ops) {
        for (const side of k === '=' ? ['-', '+'] : [k]) {
            const from = at[side] + t.length - t.trimStart().length, to = at[side] + t.trimEnd().length, list = put[side], last = list[list.length - 1];
            // Words changed with only spaces between them are one mark.
            if (k !== '=' && to > from) { if (last && !line[side].slice(last[1], from).trim()) last[1] = to; else list.push([from, to]); }
            at[side] += t.length;
        }
    }
    return [put['-'], put['+']];
}

/**
 * A diff's rows ({ side, text } as diffLines reads them) → for each row null, or { pair, marks }: each removed line is
 * paired, in order, with the first added line close enough to it, looking a few lines on; marks are the words that
 * changed in it. Pairing stops when the budget of work is spent, so a large diff is never slow: its lines stay whole.
 */
function pairs(rows, budget = { cells: 4e6 }) {
    const out = rows.map(() => null);
    let gone = [], come = [];
    const flush = () => {
        let j = 0;
        for (const g of gone) {
            for (let k = j; k < Math.min(come.length, j + 8); k++) {
                const m = wordsBetween(rows[g].text, rows[come[k]].text, budget);
                if (m) { out[g] = { pair: come[k], marks: m[0] }; out[come[k]] = { pair: g, marks: m[1] }; j = k + 1; break; }
            }
        }
        gone = []; come = [];
    };
    rows.forEach((r, i) => {
        if (r.side === 'old') { if (come.length) flush(); gone.push(i); } else if (r.side === 'new') come.push(i); else flush();
    });
    flush();
    return out;
}

/** The words of a coloured line in <mark>, by their places in its text, over the coloured pieces they cross. */
function markWords(inner, ranges, cls) {
    if (!ranges || !ranges.length) return inner;
    const on = `<mark class="${cls}">`;
    let at = 0, r = 0, open = false, out = '';
    const step = () => { while (r < ranges.length && (open ? ranges[r][1] : ranges[r][0]) === at) { out += open ? '</mark>' : on; if (open) r++; open = !open; } };
    for (const part of String(inner).split(/(<[^>]*>|&#?\w{1,8};)/)) {
        if (!part) continue;
        if (part[0] === '<') { out += open ? `</mark>${part}${on}` : part; continue; }
        const entity = part[0] === '&' && part.length > 1;
        for (const unit of entity ? [part] : part) { step(); out += unit; at += entity ? 1 : unit.length; }   // an emoji is two places
    }
    step();
    return (open ? `${out}</mark>` : out).split(`${on}</mark>`).join('');
}

/** A fenced block in Markdown: ov-code's frame (language, Copy, Wrap, line numbers from 7 lines). */
const fence = (code, lang) => OVCode.block(code, { lang });

/** True when a page's HTML has ov-code's marks, so the layout links its look. */
const hasCode = (html) => /\bclass="[^"]*\b(?:ovcd|tk-[a-z]+)\b/.test(String(html || ''));

module.exports = { langOf, languageName, lines, diffLines, diffRowsOf, colourDiff, wordsBetween, pairs, markWords, fence, hasCode };
