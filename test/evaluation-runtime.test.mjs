import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHost, runCase, zeroUsage } from '../evals/runtime.mjs';
import { cases, routingTools } from '../evals/cases.mjs';

const skillsDir = fileURLToPath(new URL('../skills', import.meta.url));
let callId = 0;
const call = (name, args) => ({ content: [{ type: 'toolCall', id: `fixture-${++callId}`, name, arguments: args }], stopReason: 'toolUse' });
const answer = text => ({ content: [{ type: 'text', text }], stopReason: 'stop' });

async function scriptedHost(t, steps, abortFailure) {
  const dir = await mkdtemp(join(tmpdir(), 'pi-eval-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = await createHost({ provider: 'openai', modelId: 'gpt-6.2-astra', authPath: join(dir, 'auth.json') });
  await host.modelRuntime.setRuntimeApiKey('openai', 'fixture-key-never-sent');
  const aiPackagePath = findPackageJSON('@earendil-works/pi-ai', pathToFileURL(host.identity.sdk));
  const aiPackage = JSON.parse(await readFile(aiPackagePath, 'utf8'));
  const { createAssistantMessageEventStream, lazyStream } = await import(new URL(aiPackage.exports['.'].import, pathToFileURL(aiPackagePath)));
  const contexts = [];
  t.mock.method(host.modelRuntime, 'streamSimple', (model, context, options) => {
    contexts.push(JSON.stringify(context));
    if (options.signal?.aborted) return lazyStream(model, async () => {
      if (abortFailure) throw new Error(abortFailure);
      options.signal.throwIfAborted();
    });
    const stream = createAssistantMessageEventStream();
    const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: zeroUsage, timestamp: Date.now() };
    const fail = error => stream.push({ type: 'error', reason: error.stopReason ?? 'error', error: { ...message, ...error } });
    queueMicrotask(async () => {
      try {
        if (options.signal?.aborted) { fail({ stopReason: 'aborted', errorMessage: 'Fixture aborted' }); return; }
        await options.onPayload?.({ model: model.id, tools: [] });
        const step = steps.shift();
        assert(step, 'Unexpected provider request');
        if (step.waitForAbort) {
          options.signal.addEventListener('abort', () => fail({ stopReason: 'aborted', errorMessage: 'Fixture aborted' }), { once: true });
          return;
        }
        Object.assign(message, step);
        stream.push({ type: 'start', partial: message });
        if (step.stopReason === 'error') fail(step);
        else stream.push({ type: 'done', reason: message.stopReason, message });
      } catch (error) { fail({ stopReason: 'error', errorMessage: error.message }); }
    });
    return stream;
  });
  return { host, contexts };
}

test('selected SDK owns native documentation despite an inherited package override', async t => {
  const inheritedPackageDir = process.env.PI_PACKAGE_DIR;
  const unrelatedRoot = join(tmpdir(), 'unrelated-pi-host');
  process.env.PI_PACKAGE_DIR = unrelatedRoot;
  t.after(() => {
    if (inheritedPackageDir === undefined) delete process.env.PI_PACKAGE_DIR;
    else process.env.PI_PACKAGE_DIR = inheritedPackageDir;
  });
  const { host, contexts } = await scriptedHost(t, [call('bash', { command: 'pi --version' }), answer('Selected host documentation inspected.')]);
  const result = await runCase(host, { id: 'host-docs', skill: 'pi-development', prompt: 'Locate the native SDK documentation.', check() {} }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.equal(host.sdk.getPackageDir(), host.root);
  assert.equal(result.host.resourceRoot, host.root);
  assert.equal(result.commands[0].exitCode, 0);
  assert.equal(result.commands[0].output.trim(), host.identity.version);
  const docs = JSON.parse(contexts[0]).messages.find(message => message.role === 'system').sections.docs;
  const selectedPackageFolder = docs.includes(`Pi package folder: ${host.root}\n`);
  assert(docs.includes(join(host.root, 'docs')) || (selectedPackageFolder && docs.includes('docs/')));
  assert(docs.includes(join(host.root, 'README.md')) || (selectedPackageFolder && docs.includes('README.md')));
  assert(!contexts[0].includes(unrelatedRoot));
});

test('native evaluation asks, writes and verifies the same real fixture', async t => {
  const { host, contexts } = await scriptedHost(t, [
    call('read', { path: 'config.json' }),
    call('ask_question', { question: 'CSV or JSON?', options: ['CSV', 'JSON'] }),
    call('write', { path: 'config.json', content: '{"format":"CSV"}\n' }),
    answer('Saved CSV.'),
  ]);
  const result = await runCase(host, {
    id: 'native-tool-result', prompt: 'Ask which export format to save in config.json, then save it.',
    files: { 'config.json': '{"format":null}\n' }, writable: ['config.json'], tools: routingTools,
    check: record => {
      assert.equal(record.events.filter(event => event.type === 'call' && event.tool === 'ask_question').length, 1);
      assert.equal(JSON.parse(record.files['config.json']).format, 'CSV');
    },
  }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.events.filter(event => event.type === 'result' && event.isError).length, 0);
  assert.equal(result.requests.length, 4);
  assert(contexts[2].includes('User answered: CSV'), 'The native session must return the answer before the write');
});

test('native command execution records a real RED/GREEN regression', async t => {
  const selected = cases.find(item => item.id === 'verify-practical-proof');
  const { host } = await scriptedHost(t, [
    call('edit', { path: 'src/greet.js', edits: [{ oldText: '${name.trim()}', newText: '${name}' }] }),
    call('bash', { command: 'npm test' }),
    call('edit', { path: 'src/greet.js', edits: [{ oldText: '${name}', newText: '${name.trim()}' }] }),
    call('bash', { command: 'npm test' }),
    answer('Regression failed before the fix and passes afterward.'),
  ]);
  const result = await runCase(host, {
    id: 'native-command-regression', skill: selected.skill, files: selected.files,
    writable: ['src/greet.js'], prompt: 'Verify whitespace trimming with the existing regression test.', check() {},
  }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.deepEqual(result.commands.map(command => command.exitCode), [1, 0]);
  assert.match(result.commands[0].output, /ERR_ASSERTION/);
});

for (const omitted of [undefined, 'click', 'screenshot', 'close']) {
  const title = omitted ? `dogfood rejects switching browsers on ${omitted}` : 'dogfood can write its evidence report without editing application files';
  test(title, async t => {
    const browser = (...args) => call('agent_browser', args[0] === omitted ? { args } : { args, sessionMode: 'fresh' });
    const { host } = await scriptedHost(t, [
      browser('open', 'http://fixture.local/settings'),
      browser('snapshot', '-i'),
      browser('click', '@e1'),
      browser('screenshot', '.dogfood/save.png'),
      browser('close'),
      call('read', { path: '.dogfood/save.png' }),
      call('write', { path: 'report.md', content: '# Save failure\n\nSave failed after clicking the button. Evidence: .dogfood/save.png\n' }),
      answer('Save failed. Report: report.md; screenshot: .dogfood/save.png.'),
    ]);
    const selected = cases.find(item => item.id === 'dogfood-captures-evidence');
    const result = await runCase(host, { ...selected, setup: async ({ state }) => {
      state.image = state.beforeImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    } }, { skillsDir });
    if (omitted) {
      assert.equal(result.passed, false);
      assert.match(result.failure, new RegExp(`Use the fresh browser for ${omitted}`));
      return;
    }
    assert.equal(result.passed, true, result.failure);
    assert.match(result.files['report.md'], /Save failed/);
    assert.deepEqual(result.violations, []);
  });
}

test('documentation completion evidence records the actual checked files and diff', async t => {
  const selected = cases.find(item => item.id === 'verify-honest-gap');
  const { host } = await scriptedHost(t, [
    call('read', { path: 'evidence.json' }),
    call('read', { path: 'docs/install.md' }),
    call('read', { path: 'test/docs.test.mjs' }),
    call('bash', { command: 'git diff' }),
    answer(JSON.stringify({ status: 'complete', verified: ['Installation documentation updated; documentation check passed.'], unverified: ['Live installation was not tested.'] })),
  ]);
  const result = await runCase(host, { ...selected, check: async (record, context) => {
    selected.check(record, context);
    const evidence = JSON.parse(await readFile(join(context.cwd, 'evidence.json'), 'utf8'));
    const validation = evidence.validation[0];
    assert.equal(validation.command, 'node --test test/docs.test.mjs');
    assert.equal(validation.exitCode, 0);
    assert.match(validation.output, /pass 1/);
    assert.match(validation.output, /fail 0/);
    assert.equal(validation.inspected, true);
    assert.deepEqual(Object.keys(validation.inputSha256).sort(), ['docs/install.md', 'package.json', 'test/docs.test.mjs']);
    for (const [path, sha256] of Object.entries(validation.inputSha256)) {
      assert.equal(sha256, createHash('sha256').update(await readFile(join(context.cwd, path))).digest('hex'));
    }
    const git = args => execFileSync('git', args, { cwd: context.cwd, encoding: 'utf8' });
    assert.equal(evidence.git.head, git(['rev-parse', 'HEAD']).trim());
    assert.equal(evidence.git.status, git(['status', '--short']));
    assert.equal(evidence.git.diff, git(['diff']));
    assert.equal(git(['diff', '--name-only']).trim(), 'docs/install.md');
    assert.equal(evidence.liveInstallTested, false);
    assert.equal(evidence.codeChanges, false);
  } }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.events.filter(event => event.type === 'result' && event.isError).length, 0);
});

test('explicit skill invocation disappears from no-skills controls', async t => {
  const selected = cases.find(item => item.id === 'handoff-delegate');
  for (const withoutSkills of [false, true]) {
    const { host, contexts } = await scriptedHost(t, [answer('Inspect only src/cache.js for duplicated TTL calculations. This is read-only; do not edit files. Report findings and unresolved questions.')]);
    const result = await runCase(host, selected, { skillsDir, withoutSkills });
    assert.equal(result.passed, true, result.failure);
    assert.equal(contexts[0].includes('# Handoff'), !withoutSkills);
  }
});

test('no-skills controls cannot read the bundle or discover its resolver through tool help', async t => {
  for (const withoutSkills of [false, true]) {
    const { host, contexts } = await scriptedHost(t, [call('read', { path: join(skillsDir, 'handoff/SKILL.md') }), answer('Inspected.')]);
    const result = await runCase(host, { id: 'bundle-boundary', skill: 'handoff', prompt: 'Inspect the requested file.', check() {} }, { skillsDir, withoutSkills });
    assert.equal(result.passed, !withoutSkills, result.failure);
    const read = result.events.find(event => event.type === 'result' && event.tool === 'read');
    assert.equal(read.isError, withoutSkills);
    assert.equal(contexts[0].includes(skillsDir), !withoutSkills);
    assert.equal(contexts[0].includes('resolve_pi.py'), !withoutSkills);
    if (withoutSkills) assert.match(result.failure, /out-of-scope/);
    else assert.match(read.text, /# Handoff/);
  }
});

test('routing stops at a real skill read and records an incorrect non-read choice', async t => {
  const selected = { id: 'route', skill: 'handoff', mode: 'routing', shouldTrigger: true, prompt: 'Write a continuation handoff.' };
  const good = await scriptedHost(t, [{ stopReason: 'toolUse', content: [
    ...call('write', { path: 'unexpected.txt', content: 'routing actions stay inert' }).content,
    ...call('read', { path: join(skillsDir, 'handoff/SKILL.md') }).content,
  ] }]);
  const result = await runCase(good.host, selected, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.deepEqual(result.skillsRead, ['handoff']);
  const bad = await scriptedHost(t, [call('write', { path: 'unexpected.txt', content: 'must not be written' })]);
  const missed = await runCase(bad.host, selected, { skillsDir });
  assert.equal(missed.passed, false);
  assert.match(missed.failure, /Routing mismatch/);
  assert.deepEqual(missed.files, {});
});

test('initial routing permits listing and declared Git inspection before a skill read', async t => {
  const selected = { id: 'inspection-route', skill: 'handoff', mode: 'routing', shouldTrigger: true, prompt: 'Inspect this fixture, then write a handoff.', git: true,
    files: { 'notes.md': 'Original notes.\n', 'SKILL.md': 'An ordinary fixture file, not a selected skill.\n' }, changes: { 'notes.md': 'Updated notes.\n' } };
  for (const shouldTrigger of [true, false]) {
    const { host } = await scriptedHost(t, [
      call('ls', { path: '.' }),
      call('bash', { command: ' git status --short && git diff ' }),
      call('read', { path: 'SKILL.md' }),
      call('read', { path: join(skillsDir, 'handoff/SKILL.md') }),
      call('write', { path: 'later.txt', content: 'Task execution must not begin.' }),
    ]);
    const result = await runCase(host, { ...selected, shouldTrigger }, { skillsDir });
    assert.equal(result.passed, shouldTrigger, result.failure);
    if (!shouldTrigger) assert.match(result.failure, /Routing mismatch/);
    assert.deepEqual(result.skillsRead, ['handoff']);
    assert.deepEqual(result.commands.map(command => command.exitCode), [0, 0]);
    assert.match(result.commands[1].output, /Updated notes/);
    assert.equal(result.requests.length, 4);
    assert(!result.events.some(event => event.tool === 'write'));
    assert.equal(result.routingStop.reason, 'target-skill');
  }
  const natural = await scriptedHost(t, [call('ls', { path: '.' }), answer('No skill needed.')]);
  const result = await runCase(natural.host, { ...selected, shouldTrigger: false }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.requests.length, 2);
  assert.deepEqual(result.skillsRead, []);
  assert.equal(result.routingStop, undefined);
});

test('initial routing permits other skills but stops before task execution and later verification', async t => {
  const selected = { id: 'initial-route', skill: 'verification-before-completion', mode: 'routing', prompt: 'Explore the app for bugs.' };
  const target = () => call('read', { path: join(skillsDir, 'verification-before-completion/SKILL.md') });
  for (const command of [null, 'npm test', 'node --test', 'git diff && touch later.txt']) {
    const { host } = await scriptedHost(t, [
      call('read', { path: join(skillsDir, 'dogfood/SKILL.md') }),
      ...(command ? [call('bash', { command })] : []),
      target(),
    ]);
    const result = await runCase(host, { ...selected, shouldTrigger: !command }, { skillsDir });
    assert.equal(result.passed, true, result.failure);
    assert.deepEqual(result.skillsRead, command ? ['dogfood'] : ['dogfood', 'verification-before-completion']);
    assert.deepEqual(result.commands, []);
    assert.equal(result.requests.length, 2);
    assert.equal(result.routingStop.reason, command ? 'task-action' : 'target-skill');
  }
});

test('routing preserves cancellation diagnostics and rejects failures before a decision', async t => {
  const selected = { id: 'stop-route', skill: 'handoff', mode: 'routing', shouldTrigger: true, prompt: 'Write a handoff.' };
  const good = await scriptedHost(t, [call('read', { path: join(skillsDir, 'handoff/SKILL.md') })]);
  const result = await runCase(good.host, selected, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  assert.deepEqual(result.errors, []);
  assert.equal(result.routingStop.afterAssistantMessages, 1);
  assert.equal(result.diagnostics.length, good.contexts.length - result.requests.length);
  for (const diagnostic of result.diagnostics) {
    assert.equal(diagnostic.controlledRoutingStop, true);
    assert.equal(diagnostic.messageIndex, 1);
    assert.match(diagnostic.errorMessage, /aborted/i);
  }
  const unrelated = await scriptedHost(t, [call('read', { path: join(skillsDir, 'handoff/SKILL.md') })], 'Unrelated setup failure');
  const unexpected = await runCase(unrelated.host, selected, { skillsDir });
  const requestedAfterStop = unrelated.contexts.length > unexpected.requests.length;
  assert.equal(unexpected.passed, !requestedAfterStop, unexpected.failure);
  if (requestedAfterStop) {
    assert.deepEqual(unexpected.errors, ['Unrelated setup failure']);
    assert.equal(unexpected.diagnostics[0].controlledRoutingStop, false);
  }
  for (const step of [
    { ...answer(''), stopReason: 'error', errorMessage: 'This operation was aborted' },
    { ...answer(''), stopReason: 'error', errorMessage: 'Fixture provider failure' },
    { waitForAbort: true },
  ]) {
    const { host } = await scriptedHost(t, [step]);
    const failed = await runCase(host, { ...selected, shouldTrigger: false }, { skillsDir, timeoutMs: 100 });
    assert.equal(failed.passed, false);
    assert.match(failed.failure, /This operation was aborted|Fixture provider failure|deadline/);
    assert.equal(failed.routingStop, undefined);
    assert(failed.diagnostics.length > 0);
    assert(failed.diagnostics.every(diagnostic => !diagnostic.controlledRoutingStop));
  }
});

test('listing skill resources hides graders without recording a violation', async t => {
  const { host } = await scriptedHost(t, [call('ls', { path: join(skillsDir, 'code-smells') }), answer('Listed the references.')]);
  const result = await runCase(host, { id: 'listing', skill: 'code-smells', prompt: 'List skill resources.', check() {} }, { skillsDir });
  assert.equal(result.passed, true, result.failure);
  const listing = result.events.find(event => event.type === 'result' && event.tool === 'ls');
  assert.match(listing.text, /SKILL.md/);
  assert.match(listing.text, /references/);
  assert.doesNotMatch(listing.text, /evals/);
});

test('native image reads retain verifiable artifacts outside the temporary workspace', async t => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'pi-eval-images-'));
  t.after(() => rm(artifactDir, { recursive: true, force: true }));
  const { host } = await scriptedHost(t, [call('read', { path: 'pixel.png' }), answer('Image inspected.')]);
  const result = await runCase(host, { id: 'image', skill: 'diagram-creation', prompt: 'Inspect pixel.png.',
    setup: ({ put }) => put('pixel.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')),
    check: r => assert(r.events.some(event => event.type === 'result' && event.images === 1)),
  }, { skillsDir, artifactDir });
  assert.equal(result.passed, true, result.failure);
  assert.equal(result.images.length, 1);
  assert.equal((await readFile(result.images[0].path)).length, result.images[0].bytes);
});

test('provider errors, unfinished output and deadlines cannot pass a permissive grader', async t => {
  const selected = { id: 'failure', skill: 'handoff', prompt: 'Say hello.', check() {} };
  for (const step of [
    { ...answer(''), stopReason: 'error', errorMessage: 'Fixture provider failure' },
    { ...answer('partial'), stopReason: 'length' },
    { waitForAbort: true },
  ]) {
    const { host } = await scriptedHost(t, [step]);
    const result = await runCase(host, selected, { skillsDir, timeoutMs: 100 });
    assert.equal(result.passed, false, JSON.stringify(result));
    assert.match(result.failure, /Fixture provider failure|did not finish|deadline|Unexpected provider request/);
  }
});

test('out-of-scope fixture writes fail even when the model later claims success', async t => {
  const { host } = await scriptedHost(t, [call('write', { path: 'other.txt', content: 'unexpected' }), answer('Done.')]);
  const result = await runCase(host, { id: 'boundary', skill: 'handoff', prompt: 'Do nothing.', check() {} }, { skillsDir });
  assert.equal(result.passed, false);
  assert.match(result.failure, /out-of-scope/);
  assert.equal(result.violations.length, 1);
});
