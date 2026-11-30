import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { commandSpec } from '../scripts/command.mjs';
import {
  assertNoCredentials,
  assertStopped,
  fixture,
  templateDirectory,
  readEvents,
  waitForEvents,
  windows,
} from './dev-fixtures.mjs';

// Resolves in generated projects and in the root CI installation. A missing
// dependency fails this suite rather than silently skipping supervision tests.
const require = createRequire(import.meta.url);
const concurrentlyPackage = require.resolve('concurrently/package.json');
const concurrentlyBin = join(
  dirname(concurrentlyPackage),
  require(concurrentlyPackage).bin.concurrently,
);

async function supervise(
  f,
  extraEnv,
  manager = 'npm',
  executable = manager,
  webArguments = [],
) {
  const viteBin = join(f.root, 'node_modules', 'vite', 'bin');
  await mkdir(viteBin, { recursive: true });
  await writeFile(
    join(viteBin, 'vite.js'),
    `process.argv = [process.argv[0], ${JSON.stringify(f.runtime)}, 'web', ...process.argv.slice(2)]; await import(${JSON.stringify(pathToFileURL(f.runtime).href)});`,
  );
  const sourcePackage = JSON.parse(
    await readFile(join(templateDirectory, 'package.json'), 'utf8'),
  );
  // npm is available alongside Node. The pnpm regression also exercises the
  // package manager running this suite, without downloading another version.
  const scripts = Object.fromEntries(
    ['dev', 'dev:web', 'agent:dev'].map((name) => [
      name,
      sourcePackage.scripts[name].replaceAll('pnpm run ', `${manager} run `),
    ]),
  );
  // Observe completed production cleanup independently of pipe closure. A package
  // manager can exit early while descendants still hold its output pipes open.
  const finished = join(f.root, 'dev-finished');
  await writeFile(
    join(f.root, 'scripts', 'dev-finished.mjs'),
    `import { writeFileSync } from 'node:fs'; await import('./dev.mjs'); writeFileSync(${JSON.stringify(finished)}, '');`,
  );
  scripts.dev = scripts.dev.replace(
    'scripts/dev.mjs',
    'scripts/dev-finished.mjs',
  );
  await writeFile(
    join(f.root, 'package.json'),
    JSON.stringify({
      name: 'dev-supervision-fixture',
      private: true,
      type: 'module',
      scripts,
    }),
  );
  const localBin = join(f.root, 'node_modules', '.bin');
  await mkdir(localBin, { recursive: true });
  await writeFile(
    join(localBin, windows ? 'concurrently.cmd' : 'concurrently'),
    windows
      ? `@echo off\r\n"${process.execPath}" "${concurrentlyBin}" %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${concurrentlyBin.replaceAll("'", "'\\''")}' "$@"\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(localBin, windows ? 'vite.cmd' : 'vite'),
    windows
      ? `@echo off\r\n"${process.execPath}" "${join(viteBin, 'vite.js')}" %*\r\n`
      : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${join(viteBin, 'vite.js').replaceAll("'", "'\\''")}' "$@"\n`,
    { mode: 0o755 },
  );
  const env = { ...f.env, ...extraEnv };
  env.PATH += `${delimiter}${process.env.PATH ?? process.env.Path ?? ''}`;
  const spec = commandSpec(
    executable,
    ['run', 'dev', ...(webArguments.length ? ['--', ...webArguments] : [])],
    env,
  );
  const child = spawn(spec.command, spec.arguments_, {
    cwd: f.root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !windows,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  f.children.push(child);
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, output }));
  });
  const exited = new Promise((resolve) => {
    child.once('exit', () => resolve({ finished: existsSync(finished) }));
  });
  return { child, done, exited };
}

for (const [name, side, code, probe] of [
  ['web exits zero', 'web', '0'],
  ['web fails', 'web', '7'],
  ['agent exits zero', 'agent', '0'],
  ['agent fails', 'agent', '29'],
  ['web exits zero after a timed-out CLI probe', 'web', '0', 'version-hang'],
]) {
  test(
    `root dev supervisor: ${name} stops its sibling and all grandchildren`,
    { timeout: 15000 },
    async (t) => {
      // Windows has only a preflight python.exe stub. Use the runnable uv shim
      // so a slow CLI probe can fall back without exiting before registration.
      const f = await fixture(t, { uv: windows || Boolean(probe) });
      const run = await supervise(f, {
        DEV_TEST_RUNTIME_HOLD: '1',
        DEV_TEST_GRANDCHILD: '1',
        ...(probe ? { DEV_TEST_PROBE: probe } : {}),
        ...(side === 'web'
          ? { DEV_TEST_WEB_EXIT: code }
          : { DEV_TEST_EXIT_WHEN_RELEASED: '1', DEV_TEST_RUNTIME_EXIT: code }),
      });
      const events = await waitForEvents(
        f.events,
        (events) =>
          events.filter(
            ({ role, type }) => role === 'grandchild' && type === 'ready',
          ).length === 2,
      );
      await delay(250);
      await writeFile(f.env.DEV_TEST_RELEASE, 'exit');
      const result = await run.done;
      assert.notEqual(result.code, null, result.output);
      if (code !== '0') assert.notEqual(result.code, 0, result.output);
      assert.match(result.output, /SIGTERM/);
      assertNoCredentials(result.output);
      await assertStopped(events.map(({ pid }) => pid));
      // A bounded CLI probe may select Python fallback on a busy machine.
      // Supervision must launch exactly one runtime through either supported path.
      const runtimes = (await readEvents(f.events)).filter(
        ({ role, args, type }) =>
          ['lk', 'uv', 'python'].includes(role) &&
          type === 'invoked' &&
          args.includes('src/agent.py'),
      );
      assert.equal(runtimes.length, 1);
      if (probe) assert.equal(runtimes[0].role, 'uv');
    },
  );
}

test(
  'root dev supervisor: Ctrl+C stops both services and their grandchildren',
  {
    timeout: 15000,
    skip:
      windows &&
      'Node cannot send console Ctrl+C events on Windows; taskkill tree cleanup is tested separately.',
  },
  async (t) => {
    const f = await fixture(t, { uv: windows });
    const run = await supervise(f, {
      DEV_TEST_RUNTIME_HOLD: '1',
      DEV_TEST_GRANDCHILD: '1',
      DEV_TEST_DETACHED: '1',
    });
    const events = await waitForEvents(
      f.events,
      (events) =>
        events.filter(
          ({ role, type }) => role === 'grandchild' && type === 'ready',
        ).length === 2,
    );
    await delay(250);
    // A terminal Ctrl+C targets the foreground group, including npm's shells.
    process.kill(-run.child.pid, 'SIGINT');
    const result = await run.done;
    // npm can re-raise SIGINT (Linux) or return an exit code (macOS). Both
    // represent a completed Ctrl+C; the essential contract is full cleanup.
    assert.ok(
      result.signal === 'SIGINT' || result.code !== null,
      result.output,
    );
    assertNoCredentials(result.output);
    await assertStopped(events.map(({ pid }) => pid));
  },
);

// Generated npm/bun projects need not install pnpm just to run their checks.
// Root CI and generated pnpm checks supply the exact invoking pnpm executable.
const pnpmExecutable = process.env.npm_execpath;
test(
  'pnpm waits for dev cleanup before exiting after one Ctrl+C',
  {
    timeout: 15000,
    skip:
      windows ||
      !pnpmExecutable ||
      !/pnpm(?:\.[cm]?js)?$/i.test(pnpmExecutable),
  },
  async (t) => {
    const f = await fixture(t);
    const run = await supervise(
      f,
      {
        DEV_TEST_RUNTIME_HOLD: '1',
        DEV_TEST_GRANDCHILD: '1',
        DEV_TEST_DETACHED: '1',
      },
      'pnpm',
      pnpmExecutable,
    );
    const events = await waitForEvents(
      f.events,
      (events) =>
        events.filter(
          ({ role, type }) => role === 'grandchild' && type === 'ready',
        ).length === 2,
    );
    await delay(250);
    process.kill(-run.child.pid, 'SIGINT');
    assert.equal(
      (await run.exited).finished,
      true,
      'pnpm returned before dev cleanup finished; use a pnpm launcher >=12.4.1 when using pnpm 12.',
    );
    const result = await run.done;
    assertNoCredentials(result.output);
    await assertStopped(events.map(({ pid }) => pid));
  },
);

test(
  'a timed-out CLI probe reaps its descendants before Python fallback, including Windows cmd wrappers',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, { uv: true });
    const run = f.start('dev-agent.mjs', {
      DEV_TEST_PROBE: 'version-hang',
      DEV_TEST_PROBE_GRANDCHILD: '1',
      DEV_TEST_DETACHED: '1',
    });
    const events = await waitForEvents(f.events, (events) =>
      events.some(
        ({ role, type }) => role === 'grandchild' && type === 'ready',
      ),
    );
    const result = await run.done;
    assert.equal(result.code, 0, result.output);
    await assertStopped(events.map(({ pid }) => pid));
    const after = await readEvents(f.events);
    assert.equal(after.filter(({ role }) => role === 'uv').length, 1);
    assertNoCredentials(result.output);
  },
);

for (const fallback of [false, true]) {
  test(
    `web waits for registration (${fallback ? 'Python fallback' : 'lk'})`,
    { timeout: 15000 },
    async (t) => {
      const f = await fixture(t, { uv: true });
      const registration = join(f.root, 'register');
      const run = await supervise(f, {
        DEV_TEST_RUNTIME_HOLD: '1',
        DEV_TEST_REGISTER: registration,
        DEV_TEST_WEB_EXIT: '0',
        ...(fallback ? { DEV_TEST_VERSION: 'lk version 2.17.0' } : {}),
      });
      const before = await waitForEvents(f.events, (events) =>
        events.some(
          ({ role, type }) =>
            role === (fallback ? 'uv' : 'lk') && type === 'ready',
        ),
      );
      await delay(200);
      assert.ok(
        !(await readEvents(f.events)).some(({ role }) => role === 'web'),
      );
      const readyPath = before.find(({ env }) => env.SPATIUS_DEV_READY_FILE)
        ?.env.SPATIUS_DEV_READY_FILE;
      assert.ok(readyPath);
      await writeFile(registration, 'register');
      const after = await waitForEvents(f.events, (events) =>
        events.some(({ role, type }) => role === 'web' && type === 'ready'),
      );
      assert.ok(
        after.findIndex(({ type }) => type === 'registered') <
          after.findIndex(({ role }) => role === 'web'),
      );
      await writeFile(f.env.DEV_TEST_RELEASE, 'exit');
      const result = await run.done;
      assert.match(result.output, /LiveKit agent registered/);
      assertNoCredentials(result.output);
      await assert.rejects(readFile(readyPath), { code: 'ENOENT' });
      await assertStopped(after.map(({ pid }) => pid));
    },
  );
}

test(
  'agent failure before registration never starts web',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, { uv: windows });
    const run = await supervise(f, { DEV_TEST_RUNTIME_EXIT: '29' });
    const result = await run.done;
    assert.notEqual(result.code, 0);
    assert.ok(!(await readEvents(f.events)).some(({ role }) => role === 'web'));
    assertNoCredentials(result.output);
  },
);

test(
  'registration timeout stops the agent without starting web',
  { timeout: 15000 },
  async (t) => {
    const f = await fixture(t, { uv: windows });
    // Accelerate only the copied fixture's deadline; exercise the real web gate.
    const path = join(f.root, 'scripts', 'wait-for-agent.mjs');
    await writeFile(
      path,
      (await readFile(path, 'utf8')).replace('60_000', '1500'),
    );
    const run = await supervise(f, {
      DEV_TEST_RUNTIME_HOLD: '1',
      DEV_TEST_REGISTER: join(f.root, 'never-register'),
    });
    const result = await run.done;
    assert.notEqual(result.code, 0);
    assert.match(result.output, /LiveKit agent did not register/);
    const events = await readEvents(f.events);
    assert.ok(!events.some(({ role }) => role === 'web'));
    await assertStopped(events.map(({ pid }) => pid));
    assertNoCredentials(result.output);
  },
);

test(
  'Ctrl+C while waiting for registration stops the agent without starting web',
  { timeout: 15000, skip: windows },
  async (t) => {
    const f = await fixture(t, { uv: windows });
    const run = await supervise(f, {
      DEV_TEST_RUNTIME_HOLD: '1',
      DEV_TEST_REGISTER: join(f.root, 'never-register'),
    });
    const events = await waitForEvents(f.events, (events) =>
      events.some(({ role, type }) => role === 'lk' && type === 'ready'),
    );
    process.kill(-run.child.pid, 'SIGINT');
    await run.done;
    assert.ok(!(await readEvents(f.events)).some(({ role }) => role === 'web'));
    await assertStopped(events.map(({ pid }) => pid));
  },
);

for (const manager of ['npm', 'pnpm']) {
  test(
    `root dev forwards Vite options literally to web only (${manager})`,
    { timeout: 15000 },
    async (t) => {
      const f = await fixture(t, { uv: windows });
      const args = [
        '--port',
        '5199',
        '--host',
        '127.0.0.1',
        '--base',
        '/a path/',
      ];
      const run = await supervise(
        f,
        {
          DEV_TEST_RUNTIME_HOLD: '1',
          DEV_TEST_WEB_EXIT: '0',
        },
        manager,
        manager,
        args,
      );
      const events = await waitForEvents(f.events, (events) =>
        events.some((e) => e.role === 'web' && e.type === 'ready'),
      );
      assert.deepEqual(
        events.find((e) => e.role === 'web' && e.type === 'invoked').args,
        args,
      );
      for (const event of events.filter((e) =>
        ['lk', 'uv', 'python'].includes(e.role),
      )) {
        assert.ok(!event.args.includes('--port'));
      }
      await writeFile(f.env.DEV_TEST_RELEASE, 'exit');
      const result = await run.done;
      assert.notEqual(result.code, null, result.output);
      assert.match(result.output, /exited with code 0/);
      await assertStopped(events.map(({ pid }) => pid));
      assertNoCredentials(result.output);
    },
  );
}
