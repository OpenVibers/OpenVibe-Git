'use strict';
// server/render/markdown.js is openvibe-sdk/markdown (0.178.0) with openvibe-shared/ov-code for its fences (the
// consolidation's hand merge of 2026-11-17; ov-code since 2027-01-02): what a forum post may say is escaped, headings are
// demoted, code is coloured by ov-code, and pipe tables (new with the SDK's renderer) draw as a scrolling region.
//   node test/markdown.test.js
const assert = require('assert');
const { renderMarkdown: md, markdownToText } = require('../server/render/markdown');

assert.strictEqual(md('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>', 'raw HTML is text');
assert.strictEqual(md('# Title'), '<h3>Title</h3>', 'headings demoted two levels: the page keeps one h1');
assert.ok(md('```js\nconst a = 1;\n```').includes('<span class="tk-k">const</span>'), 'code through ov-code');
assert.ok(!md('```html\n<script>alert(1)</script>\n```').includes('<script>'), 'code is never markup');
assert.ok(md('| a | b |\n|---|---|\n| 1 | 2 |').includes('<table><thead><tr><th>a</th><th>b</th></tr></thead>'), 'pipe tables');
assert.ok(!md('[x](javascript:alert(1))').includes('href="javascript'), 'only safe links');
assert.strictEqual(markdownToText('**Bold** and `code`'), 'Bold and code');
console.log('markdown: openvibe-sdk/markdown with ov-code; escaped, demoted, tables, safe links');
