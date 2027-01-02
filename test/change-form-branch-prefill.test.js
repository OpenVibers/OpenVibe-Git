'use strict';

const assert = require('node:assert/strict');
const { form } = require('../server/views/review');
const repo = { owner_username: 'fixture', name: 'sample', default_branch: 'main' };
const branch = 'openvibe-codes/fix-menu';
const query = { head_ref: branch, base_ref: 'release' };
const actual = form(repo, 'change', query);
assert.ok(actual.includes('name="head_ref" value="' + branch + '"'), 'from the pushed branch');
assert.ok(actual.includes('name="base_ref" value="release"'), 'into the selected base');
assert.ok(actual.includes('name="source_repo" value="fixture/sample"'), 'same repository as before');
assert.ok(form(repo, 'change').includes('name="head_ref" value=""'), 'blank form still works');
assert.ok(form(repo, 'change').includes('name="base_ref" value="main"'), 'default base is unchanged');
assert.ok(form(repo, 'change', { head_ref: ['one', 'two'], base_ref: '' }).includes('name="head_ref" value=""'));
assert.ok(form(repo, 'change', { base_ref: ['one', 'two'] }).includes('name="base_ref" value="main"'));
assert.ok(!form(repo, 'issue', query).includes('name="head_ref"'), 'not an issue field');
console.log('change-form-branch-prefill: 8 passed');
