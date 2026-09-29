'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const GROUP_FILE = path.join(ROOT, 'tests', 'test-groups.json');
const EXECUTABLE_GROUPS = ['unit', 'ui', 'integration', 'governance'];
const config = JSON.parse(fs.readFileSync(GROUP_FILE, 'utf8'));
const discovered = fs.readdirSync(ROOT)
  .filter((name) => /^test-.*\.js$/.test(name))
  .sort();

function expand(name, stack = []) {
  const group = config.groups[name];
  assert.ok(group, `missing test group: ${name}`);
  assert.ok(!stack.includes(name), `test group cycle at ${name}`);
  if (Array.isArray(group.files)) return [...group.files];
  return [...new Set(group.include.flatMap((included) => expand(included, [...stack, name])))];
}

test('zero-dependency test groups cover every root test exactly once', () => {
  assert.equal(config.schemaVersion, 1);
  const assigned = EXECUTABLE_GROUPS.flatMap((name) => expand(name).map(file => ({ name, file })));
  const files = assigned.map(({ file }) => file).sort();
  assert.deepEqual(files, discovered, 'executable groups must be a disjoint partition of root test-*.js files');
  assert.equal(new Set(files).size, files.length, 'a root test may belong to only one executable group');
  assert.deepEqual([...expand('offline')].sort(), discovered, 'offline must include every discovered test');
});

test('admin UI compatibility entry is grouped once with its implementation', () => {
  const entry = 'test-admin-ui.js';
  const implementation = 'test-admin-assets.js';
  for (const group of EXECUTABLE_GROUPS) {
    const files = expand(group);
    if (group === 'ui') {
      assert.ok(files.includes(entry));
      assert.ok(files.includes(implementation));
    } else {
      assert.equal(files.includes(entry), false, `${entry} leaked into ${group}`);
      assert.equal(files.includes(implementation), false, `${implementation} leaked into ${group}`);
    }
  }
  const source = fs.readFileSync(path.join(ROOT, entry), 'utf8');
  assert.match(source, /require\('\.\/test-admin-assets\.js'\)/);
});

test('browser group is checklist-only and executable group commands are offline-safe', () => {
  assert.deepEqual(config.groups.browser.files, []);
  assert.ok(config.groups.browser.checklist.length >= 4);
  for (const group of [...EXECUTABLE_GROUPS, 'offline']) {
    const sourceFiles = expand(group);
    assert.ok(sourceFiles.every(file => /^test-.*\.js$/.test(file)), `${group} contains a non-test entry`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.doesNotMatch(pkg.scripts.live, /test-engineering-gates/);
  assert.doesNotMatch(pkg.scripts.test, /verify-live|probe-/);
});
