'use strict';
// openvibe-sdk/markdown (0.178.0) is this renderer now: the consolidation of 2026-11-16 left this file to merge by hand,
// and OpenVibe.Community's copy (the richer one: pipe tables, nested lists, a heading shift, openvibe.pics embeds)
// became the SDK's. A fence that names its language is drawn by openvibe-shared/ov-code (its frame, colours and Copy);
// a fence without one stays the SDK's plain block.
const crypto = require('node:crypto');
const { renderMarkdown: render, markdownToText } = require('openvibe-sdk/markdown');
const { fence } = require('./code');

/**
 * Markdown source → safe HTML. The SDK hands each named fence to `highlight` and wraps what it returns in its own
 * <pre>; here that is a mark with this call's own key, and the whole <pre> becomes ov-code's figure afterwards. The
 * key is new on every call and the mark only counts inside the SDK's own <pre>, so nothing a person writes can forge one.
 */
function renderMarkdown(source, options = {}) {
    const codes = [], key = crypto.randomBytes(8).toString('hex');
    const highlight = (code, lang) => { codes.push([code, lang]); return { html: `ovcd${key}n${codes.length - 1}`, language: 'text' }; };
    const html = render(source, { ...options, highlight });
    if (!codes.length) return html;
    const at = new RegExp(`<pre class="md-code"><code class="hljs language-text">ovcd${key}n(\\d+)</code></pre>`, 'g');
    return html.replace(at, (_, n) => fence(codes[n][0], codes[n][1]));
}

module.exports = { renderMarkdown, markdownToText };
