'use strict';
// Added and removed colours read on light themes (12-13, UI notes #916 #917, Bright: the machine card's green sign-in
// line was --git-add #2f9e44 at 3.45:1). On a light theme --git-add/--git-del are the darker pair; each reads at 4.5:1 or
// better on every built-in light theme's page, card and input (--bg-primary, --bg-card, --bg-input). Code's colours are
// openvibe-shared/ov-code's since 2027-01-02, measured by its own test in every theme; this site keeps no copy of them.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'git.css'), 'utf8');
const light = /\[data-theme-mode="light"\] \.git \{ --git-add: (#[0-9a-f]{6}); --git-del: (#[0-9a-f]{6}); \}/.exec(css);
assert.ok(light, 'a light theme has its own added and removed colours');
assert.ok(!/hljs-|\.tk-[a-z]+ *\{[^}]*color: #/.test(css), 'no second copy of code colours');
const inks = { add: light[1], del: light[2] };

let themes = [];
try { themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES || []; } catch { themes = []; }
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const hex = (h) => { h = String(h || '').trim().replace('#', ''); return /^[0-9a-f]{6}$/i.test(h) ? [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) : null; };
const Y = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
const low = [];
let checked = 0;
for (const t of themes) {
    const v = t.variables || {};
    const page = hex(v['--bg-primary']);
    if (!page || Y(page) < 0.4) continue;   // light themes only
    for (const bgk of ['--bg-primary', '--bg-card', '--bg-input']) {
        const bg = hex(v[bgk]); if (!bg) continue;
        for (const [name, ink] of Object.entries(inks)) {
            const r = (Y(bg) + 0.05) / (Y(hex(ink)) + 0.05);
            checked++;
            if (r < 4.5) low.push(`${t.id} ${name} ${ink} on ${bgk} ${v[bgk]}: ${r.toFixed(2)}:1`);
        }
    }
}
assert.deepStrictEqual(low, [], `light-theme colours under 4.5:1:\n${low.join('\n')}`);
console.log(`light diff ink: added and removed colours read on light themes (${checked} pairs checked)`);
