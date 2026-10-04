'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = __dirname;
const CHILD_FLAG = 'MODEL_GATEWAY_OFFLINE_TEST_CHILD';
const GROUP_FILE = path.join(ROOT, 'tests', 'test-groups.json');
const SAFE_LOOPBACK_TESTS = new Set(['test-server-integration.js', 'test-stream-lifecycle.js']);
// 含进程边界调用（child_process 或扫描正则的 exec 形态）的测试：显式登记以便审计
const CONTROLLED_PROCESS_TESTS = new Set(['test-windows-acl.js', 'test-regex-equivalence.js']);

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'model-gateway-gates-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function discoverTestFiles(root) {
  return fs.readdirSync(root)
    .filter((name) => /^test-.*\.js$/.test(name))
    .sort();
}

function loadTestGroups() {
  const config = JSON.parse(fs.readFileSync(GROUP_FILE, 'utf8'));
  if (config.schemaVersion !== 1 || !config.groups || typeof config.groups !== 'object' || Array.isArray(config.groups)) {
    throw new Error('invalid test group configuration');
  }
  return config;
}

function validateTestGroups(config, discovered) {
  const errors = [];
  const assigned = new Map();
  const names = Object.keys(config.groups).sort();
  const required = ['browser', 'governance', 'integration', 'offline', 'ui', 'unit'];
  for (const name of required) {
    if (!config.groups[name]) errors.push(`missing group: ${name}`);
  }
  for (const name of names) {
    const group = config.groups[name];
    const hasFiles = Object.prototype.hasOwnProperty.call(group, 'files');
    const hasIncludes = Object.prototype.hasOwnProperty.call(group, 'include');
    if (hasFiles === hasIncludes) {
      errors.push(`${name}: define exactly one of files or include`);
      continue;
    }
    if (hasIncludes) {
      if (!Array.isArray(group.include) || !group.include.length) {
        errors.push(`${name}: include must be a non-empty array`);
        continue;
      }
      for (const included of group.include) {
        if (!config.groups[included]) errors.push(`${name}: unknown included group ${included}`);
        if (included === name) errors.push(`${name}: cannot include itself`);
      }
      continue;
    }
    if (!Array.isArray(group.files)) {
      errors.push(`${name}: files must be an array`);
      continue;
    }
    if (name === 'browser' && group.files.length) errors.push('browser: checklist-only group must not execute files');
    for (const file of group.files) {
      if (typeof file !== 'string' || !/^test-.*\.js$/.test(file)) {
        errors.push(`${name}: invalid test file ${String(file)}`);
        continue;
      }
      if (assigned.has(file)) errors.push(`${file}: assigned to both ${assigned.get(file)} and ${name}`);
      else assigned.set(file, name);
    }
  }
  for (const file of discovered) {
    if (!assigned.has(file)) errors.push(`${file}: not assigned to an executable group`);
  }
  for (const file of assigned.keys()) {
    if (!discovered.includes(file)) errors.push(`${file}: grouped test file does not exist`);
  }
  const selected = expandTestGroup('offline', config).sort();
  if (JSON.stringify(selected) !== JSON.stringify(discovered)) {
    errors.push('offline group must resolve to every discovered test-*.js file');
  }
  return { valid: errors.length === 0, errors };
}

function expandTestGroup(name, config, stack = []) {
  if (stack.includes(name)) throw new Error(`test group include cycle: ${[...stack, name].join(' -> ')}`);
  const group = config.groups[name];
  if (!group) throw new Error(`unknown test group: ${name}`);
  if (Array.isArray(group.files)) return [...group.files];
  return [...new Set(group.include.flatMap((included) => expandTestGroup(included, config, [...stack, name])))];
}

function removeRequiredTestEntrypoints(root, names) {
  const selected = new Set(names);
  const removable = new Set();
  for (const name of selected) {
    const source = fs.readFileSync(path.join(root, name), 'utf8');
    for (const match of source.matchAll(/require\(\s*['"]\.\/(test-[^'"/]+\.js)['"]\s*\)/g)) {
      if (selected.has(match[1])) removable.add(match[1]);
    }
  }
  return names.filter((name) => !removable.has(name)).sort();
}

function auditOfflineSuite(root, files) {
  const findings = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative === 'test-engineering-gates.js') continue;
    const source = fs.readFileSync(file, 'utf8');
    const loopbackOnly = source.includes('127.0.0.1') && !/https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(source);
    const safeNetworkBoundary = SAFE_LOOPBACK_TESTS.has(relative);
    if (/require\(['"](?:node:)?(?:https?|tls|net|dgram)['"]\)/.test(source) && !(safeNetworkBoundary && loopbackOnly)) {
      findings.push({ path: relative, rule: 'network-module-import' });
    }
    if (/(^|[^\w$])fetch\s*\(/.test(source) && relative !== 'test-server-integration.js') {
      findings.push({ path: relative, rule: 'global-fetch-call' });
    }
    if (/child_process|\b(?:spawn|exec|execFile|fork)\s*\(/.test(source)
      && relative !== 'test-server-integration.js'
      && !CONTROLLED_PROCESS_TESTS.has(relative)) {
      findings.push({ path: relative, rule: 'process-launch' });
    }
    if (safeNetworkBoundary && (!loopbackOnly || (relative === 'test-server-integration.js' && !source.includes('MODEL_GATEWAY_DISABLE_EXTERNAL')))) {
      findings.push({ path: relative, rule: 'unsafe-integration-test-boundary' });
    }
    if (/(?:writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|createWriteStream)\s*\([^;\n]*(?:config\.json|state\.json|STATE_PATH)/.test(source)) {
      findings.push({ path: relative, rule: 'production-data-write' });
    }
    if (/(?:writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|createWriteStream)\s*\([^;\n]*(?:__dirname|\bROOT\b)[^;\n]*(?:config\.json|state\.json|metrics\.json)/.test(source)) {
      findings.push({ path: relative, rule: 'production-root-write' });
    }
  }
  return findings;
}

function printBrowserChecklist(config) {
  const group = config.groups.browser;
  console.log('Browser test checklist (IAB is not an npm dependency; no browser launched):');
  for (const [index, item] of group.checklist.entries()) console.log(`${index + 1}. ${item}`);
  return 0;
}

function runOfflineSuite(argv = process.argv.slice(2)) {
  const groups = [];
  let coverage = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--group' && argv[index + 1]) {
      groups.push(argv[index + 1]);
      index += 1;
    } else if (argument.startsWith('--group=')) {
      groups.push(argument.slice('--group='.length));
    } else if (argument === '--coverage') {
      coverage = true;
    } else {
      console.error(`unsupported argument: ${argument}`);
      return 2;
    }
  }
  if (new Set(groups).size !== groups.length) {
    console.error('duplicate --group arguments are not allowed');
    return 2;
  }

  let config;
  let discovered;
  try {
    config = loadTestGroups();
    discovered = discoverTestFiles(ROOT);
  } catch (error) {
    console.error(`test group configuration error: ${error.message}`);
    return 1;
  }
  const validation = validateTestGroups(config, discovered);
  if (!validation.valid) {
    console.error(JSON.stringify({ valid: false, findings: validation.errors }, null, 2));
    return 1;
  }
  if (groups.includes('browser')) {
    if (groups.length !== 1) {
      console.error('browser checklist cannot be combined with an executable test group');
      return 2;
    }
    return printBrowserChecklist(config);
  }

  let names;
  try {
    names = groups.length
      ? [...new Set(groups.flatMap((name) => expandTestGroup(name, config)))]
      : discovered;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
  names = removeRequiredTestEntrypoints(ROOT, names);
  const files = names.map((name) => path.join(ROOT, name));
  if (!files.length) {
    console.error('offline test suite: no test files selected');
    return 1;
  }
  const findings = auditOfflineSuite(ROOT, files);
  if (findings.length) {
    console.error(JSON.stringify({ valid: false, groups, findings }, null, 2));
    return 1;
  }
  const label = groups.length ? groups.join(',') : 'all';
  console.log(`offline test suite: group=${label} files=${files.length}`);
  const testArgs = coverage ? ['--test', '--experimental-test-coverage', ...files] : ['--test', ...files];
  const result = spawnSync(process.execPath, testArgs, {
    cwd: ROOT,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      [CHILD_FLAG]: '1',
      MODEL_GATEWAY_TESTS: 'offline',
      MODEL_GATEWAY_DISABLE_EXTERNAL: '1',
      MODEL_GATEWAY_TEST_GROUP: label,
    },
  });
  return result.status == null ? 1 : result.status;
}

if (process.env[CHILD_FLAG] !== '1') {
  process.exitCode = runOfflineSuite();
} else {
  const { test } = require('node:test');
  const assert = require('node:assert/strict');
  const { lintRoot, formatReport: formatLintReport } = require('./scripts/lint');
  const { validateConfigFile, formatReport: formatConfigReport } = require('./scripts/validate-config');
  const { scanFiles, formatReport: formatSecretReport } = require('./scripts/secret-scan');
  const {
    buildManifest,
    isForbiddenReleasePath,
    validateAllowlist,
  } = require('./scripts/build-release-manifest');

  test('package scripts separate all offline groups, browser checklist and live verifier', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const required = [
      'test', 'test:unit', 'test:ui', 'test:integration', 'test:governance', 'test:offline', 'test:browser',
      'lint', 'validate:config', 'test:acceptance', 'live', 'secret:scan', 'release:check', 'check',
    ];
    for (const name of required) assert.equal(typeof pkg.scripts[name], 'string', `${name} script required`);
    assert.equal(pkg.scripts.test, 'node test-engineering-gates.js');
    for (const group of ['unit', 'ui', 'integration', 'governance', 'offline', 'browser']) {
      assert.equal(pkg.scripts[`test:${group}`], `node test-engineering-gates.js --group ${group}`);
    }
    assert.match(pkg.scripts.live, /verify-live-launch-sources\.js/);
    for (const name of ['test', 'test:unit', 'test:ui', 'test:integration', 'test:governance', 'test:offline', 'test:browser']) {
      assert.doesNotMatch(pkg.scripts[name], /verify-live|probe-/);
    }
    assert.doesNotMatch(pkg.scripts.check, /verify-live-launch-sources\.js/);
  });

  test('lint uses syntax compilation and rejects production dynamic execution without echoing source', (t) => {
    const directory = temporaryDirectory(t);
    fs.writeFileSync(path.join(directory, 'broken.js'), 'function broken( {\n');
    fs.writeFileSync(path.join(directory, 'broken.json'), '{');
    fs.mkdirSync(path.join(directory, 'lib'));
    fs.writeFileSync(path.join(directory, 'lib', 'unsafe.js'), 'const value = eval("1 + 1");\n');
    const report = lintRoot(directory);
    const output = formatLintReport(report);
    assert.equal(report.valid, false);
    assert.ok(report.findings.some(item => item.rule === 'node --check' && item.path === 'broken.js'));
    assert.ok(report.findings.some(item => item.rule === 'JSON.parse' && item.path === 'broken.json'));
    assert.ok(report.findings.some(item => item.rule === 'direct-eval' && item.path === 'lib/unsafe.js'));
    assert.doesNotMatch(output, /function broken/);
  });

  test('config validation migrates legacy input in memory, stays read-only, and redacts credentials', (t) => {
    const directory = temporaryDirectory(t);
    const file = path.join(directory, 'config.json');
    const secret = 'provider-test-key-123456789';
    const source = {
      providers: [{ name: 'fixture', baseURL: 'https://example.test/v1', apiKey: secret, weight: 1, models: [{ id: 'model', priceIn: -1, priceOut: -1 }] }],
      chains: {}, tokens: [], aliases: {}, routeGroups: [],
    };
    const before = JSON.stringify(source, null, 2) + '\n';
    fs.writeFileSync(file, before);
    const report = validateConfigFile(file);
    const output = formatConfigReport(report);
    assert.equal(report.valid, true, output);
    assert.equal(report.mode, 'legacy-migrated-in-memory');
    assert.equal(report.unchanged, true);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.doesNotMatch(output, new RegExp(secret));
    assert.ok(!output.includes('apiKey'));
  });

  test('secret scan reports only path, field, rule and permits explicit test placeholders', (t) => {
    const directory = temporaryDirectory(t);
    const secret = 'sk-' + 'liveABCDEFGHIJKLMNOPQRSTUVWXYZ123456';
    const unsafe = path.join(directory, 'unsafe.js');
    const fixture = path.join(directory, 'test-fixture.js');
    fs.writeFileSync(unsafe, `const apiKey = '${secret}';\n`);
    fs.writeFileSync(fixture, "const apiKey = 'provider-test-key-123456789';\n");
    const report = scanFiles(directory, [unsafe, fixture]);
    const output = formatSecretReport(report);
    assert.equal(report.valid, false);
    assert.equal(report.findings.length, 1, output);
    assert.deepEqual(Object.keys(report.findings[0]).sort(), ['field', 'line', 'path', 'rule']);
    assert.equal(report.findings[0].path, 'unsafe.js');
    assert.doesNotMatch(output, new RegExp(secret));
  });

  test('release allowlist rejects runtime data and builds only declared safe files', (t) => {
    const directory = temporaryDirectory(t);
    fs.mkdirSync(path.join(directory, 'lib'));
    fs.writeFileSync(path.join(directory, 'server.js'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(directory, 'lib', 'core.js'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(directory, 'config.json'), '{"providers":[]}\n');
    fs.writeFileSync(path.join(directory, 'state.json'), '{}\n');
    const unsafe = validateAllowlist({ schemaVersion: 1, include: ['server.js', 'config.json'], exclude: ['config.json'] });
    assert.equal(unsafe.valid, false);
    assert.equal(unsafe.errors.some(item => item.rule === 'forbidden-release-path'), true);
    const allowlist = path.join(directory, 'release-files.json');
    fs.writeFileSync(allowlist, JSON.stringify({ schemaVersion: 1, include: ['server.js', 'lib'], exclude: ['config.json', 'state.json'] }));
    const report = buildManifest(directory, allowlist);
    assert.equal(report.valid, true);
    assert.deepEqual(report.files, ['lib/core.js', 'server.js']);
    assert.equal(report.files.some(file => isForbiddenReleasePath(file)), false);
  });

  test('production release policy explicitly excludes data, archives, backups, scripts and tests', () => {
    const allowlist = JSON.parse(fs.readFileSync(path.join(ROOT, 'release-files.json'), 'utf8'));
    for (const required of [
      'config.json', 'state.json', 'gateway.log', 'archives/**', 'backups/**', '.rollback/**',
      '.tmp-*', 'tests/**', 'test*.js', 'scripts/**', 'launch-*.json',
    ]) {
      assert.ok(allowlist.exclude.includes(required), `${required} exclusion required`);
    }
    assert.ok(allowlist.include.includes('lib/server'));
    assert.ok(allowlist.include.includes('public/assets'));
    const report = buildManifest(ROOT, path.join(ROOT, 'release-files.json'));
    assert.equal(report.valid, true);
    assert.equal(report.files.some(file => isForbiddenReleasePath(file)), false);
    assert.equal(report.files.includes('config.json'), false);
    assert.equal(report.files.includes('state.json'), false);
    assert.equal(report.files.some(file => file.startsWith('archives/')), false);
    assert.equal(report.files.some(file => file.startsWith('backups/')), false);
  });
}
