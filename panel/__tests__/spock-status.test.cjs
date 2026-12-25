'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createProber, createSsh } = require('../spock-status.cjs');

// Fake clock with manual timers: fire(ms) advances time and runs due timers.
function fakeClock() {
  let t = 1_000_000;
  let timers = [];
  const c = {
    now: () => t,
    setTimeout: (fn, ms) => { const h = { at: t + ms, fn }; timers.push(h); return h; },
    clearTimeout: (h) => { timers = timers.filter((x) => x !== h); },
    advance: (ms) => {
      t += ms;
      const due = timers.filter((x) => x.at <= t);
      timers = timers.filter((x) => x.at > t);
      due.forEach((x) => x.fn());
    },
    pending: () => timers.length,
  };
  return c;
}

// Fake net: each createConnection returns a socket the test settles via `mode`
// ('connect' | 'error' | 'hang') or later by hand.
function fakeNet(mode = 'connect') {
  const n = { calls: [], sockets: [], mode };
  n.createConnection = (opts) => {
    const s = new EventEmitter();
    s.destroyed = false;
    s.destroy = () => { s.destroyed = true; };
    n.calls.push(opts);
    n.sockets.push(s);
    const m = n.mode;
    if (m === 'connect') queueMicrotask(() => s.emit('connect'));
    if (m === 'error') queueMicrotask(() => s.emit('error', new Error('ECONNREFUSED')));
    return s;
  };
  return n;
}

// Fake fetch: answers is a queue of numbers (HTTP status), Errors (throw) or 'hang'.
function fakeFetch(answers = []) {
  const f = async (url, opts) => {
    f.calls.push(url);
    const a = answers.length ? answers.shift() : 200;
    if (a instanceof Error) throw a;
    if (a === 'hang') {
      return new Promise((_, rej) => {
        opts.signal.addEventListener('abort', () => rej(new Error('aborted')));
      });
    }
    return { status: a };
  };
  f.calls = [];
  return f;
}

// Fake callback-style execFile: answers is a queue of { err, out } or 'hang' (settled by hand
// through execFile.pending). Default answer: exit 0 with `unlocked`.
function fakeExecFile(answers = []) {
  const f = (file, args, opts, cb) => {
    f.calls.push({ file, args, opts });
    const a = answers.length ? answers.shift() : { out: 'unlocked\n' };
    if (a === 'hang') { f.pending.push(cb); return; }
    queueMicrotask(() => cb(a.err || null, a.out || '', ''));
  };
  f.calls = [];
  f.pending = [];
  return f;
}

const SSH_CFG = {
  SPOCK_SSH_USER: 'greg',
  SPOCK_SSH_KEY: '/keys/spock',
  SPOCK_SSH_KNOWN_HOSTS: '/keys/known',
};

const exitErr = (code) => Object.assign(new Error(`exit ${code}`), { code });
const timeoutErr = () => Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL', code: null });

const tick = () => new Promise((r) => setImmediate(r));
const ticks = async (n = 5) => { for (let i = 0; i < n; i++) await tick(); };

// Resolves to the promise's value, or to the TIMED_OUT sentinel if it is still pending after a
// few event-loop turns (fake timers never fire on their own, so pending means blocked).
const TIMED_OUT = Symbol('timed out');
const settledSoon = (p) => Promise.race([p, ticks(10).then(() => TIMED_OUT)]);

function make(over = {}) {
  const clock = over.clock || fakeClock();
  const net = over.net || fakeNet();
  const fetch = over.fetch || fakeFetch();
  const config = { SPOCK_WIN_PROBE: '10.0.0.5:3389', SPOCK_URL: 'https://spock.test', ...over.config };
  const execFile = over.execFile || fakeExecFile();
  return { clock, net, fetch, execFile, prober: createProber({ config, net, fetch, clock, execFile }) };
}

test('windows up on TCP connect, down on timeout', { timeout: 3000 }, async () => {
  const up = make();
  assert.equal(await up.prober.windowsUp(), true);
  assert.deepEqual(up.net.calls[0], { host: '10.0.0.5', port: 3389 });
  assert.equal(up.net.sockets[0].destroyed, true);

  const err = make({ net: fakeNet('error') });
  assert.equal(await err.prober.windowsUp(), false);
  assert.equal(err.net.sockets[0].destroyed, true);

  const hang = make({ net: fakeNet('hang') });
  const p = hang.prober.windowsUp();
  await tick();
  hang.clock.advance(899);
  await tick();
  assert.equal(hang.net.sockets[0].destroyed, false);
  hang.clock.advance(1);
  assert.equal(await p, false);
  assert.equal(hang.net.sockets[0].destroyed, true);
});

test('wsl up on 200 or 401, down on 5xx and errors', { timeout: 3000 }, async () => {
  const cases = [[200, true], [401, true], [500, false], [503, false], [404, false], [new Error('ECONNREFUSED'), false]];
  for (const [ans, want] of cases) {
    const e = make({ fetch: fakeFetch([ans]) });
    const s = await e.prober.status();
    assert.equal(s.wsl, want, `answer ${ans}`);
    assert.equal(e.fetch.calls[0], 'https://spock.test/api/health');
  }

  const hang = make({ fetch: fakeFetch(['hang']) });
  const p = hang.prober.status();
  await tick();
  hang.clock.advance(900);
  const s = await p;
  assert.equal(s.wsl, false);

  const unset = make({ config: { SPOCK_URL: '' } });
  assert.equal((await unset.prober.status()).wsl, false);
  assert.equal(unset.fetch.calls.length, 0);
});

test('probes are cached for 1 s', async () => {
  const e = make();
  const s1 = await e.prober.status();
  assert.deepEqual(s1, { windows: true, wsl: true, locked: null, at: 1_000_000 });
  e.clock.advance(999);
  await e.prober.status();
  await e.prober.windowsUp();
  assert.equal(e.net.calls.length, 1);
  assert.equal(e.fetch.calls.length, 1);
  e.clock.advance(1);
  const s2 = await e.prober.status();
  assert.equal(e.net.calls.length, 2);
  assert.equal(e.fetch.calls.length, 2);
  assert.equal(s2.at, 1_001_000);
});

test('overlapping status calls share one probe', { timeout: 3000 }, async () => {
  const e = make({ net: fakeNet('hang'), fetch: fakeFetch(['hang']) });
  const a = e.prober.status();
  const b = e.prober.status();
  await tick();
  assert.equal(e.net.calls.length, 1);
  assert.equal(e.fetch.calls.length, 1);
  e.net.sockets[0].emit('connect');
  e.clock.advance(900);
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, rb);
  assert.equal(ra.windows, true);
  assert.equal(ra.wsl, false);
  assert.equal(e.net.calls.length, 1);
  assert.equal(e.fetch.calls.length, 1);
});

test('default Windows probe target', async () => {
  const e = make({ config: { SPOCK_WIN_PROBE: undefined } });
  await e.prober.windowsUp();
  assert.deepEqual(e.net.calls[0], { host: '100.70.41.116', port: 445 });
});

test('ssh argv is fixed and the verb is last', async () => {
  const execFile = fakeExecFile([{ out: 'locked\n' }, { out: '' }]);
  const ssh = createSsh({ config: { SPOCK_WIN_PROBE: '10.0.0.5:3389', ...SSH_CFG }, execFile });
  assert.equal(ssh.configured, true);
  assert.deepEqual(await ssh.run('lock-state'), { ok: true, out: 'locked\n' });
  await ssh.run('start-wsl');
  const base = ['-i', '/keys/spock', '-p', '2222', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/keys/known', 'greg@10.0.0.5'];
  assert.deepEqual(execFile.calls[0], { file: 'ssh', args: [...base, 'lock-state'], opts: { timeout: 10000, killSignal: 'SIGKILL' } });
  assert.deepEqual(execFile.calls[1].args, [...base, 'start-wsl']);

  // Explicit host and port win over the probe host.
  const ex2 = fakeExecFile();
  const ssh2 = createSsh({ config: { ...SSH_CFG, SPOCK_SSH_HOST: 'spock.lan', SPOCK_SSH_PORT: '2200' }, execFile: ex2 });
  await ssh2.run('lock-state');
  assert.deepEqual(ex2.calls[0].args.slice(2, 4), ['-p', '2200']);
  assert.equal(ex2.calls[0].args.at(-2), 'greg@spock.lan');

  // Anything but the two verbs is refused without running ssh.
  for (const bad of ['whoami', 'lock-state; rm -rf /', '', undefined]) {
    await assert.rejects(ssh2.run(bad));
  }
  assert.equal(ex2.calls.length, 1);
});

test('locked maps locked/unlocked output, else null', async () => {
  const cases = [
    [{ out: 'locked\r\n' }, true],
    [{ out: '  unlocked\n' }, false],
    [{ out: 'LOCKED' }, null],
    [{ out: 'maybe' }, null],
    [{ out: 'locked', err: exitErr(2) }, null],
    [{ err: timeoutErr() }, null],
  ];
  for (const [ans, want] of cases) {
    const e = make({ config: SSH_CFG, execFile: fakeExecFile([ans]) });
    // The first poll starts lock-state in the background; a later poll reports its value.
    await e.prober.status();
    await ticks();
    const s = await e.prober.status();
    assert.equal(s.windows, true);
    assert.equal(s.locked, want, JSON.stringify(ans));
    assert.equal(e.execFile.calls[0].args.at(-1), 'lock-state');
  }
});

test('lock-state runs at most every 5 s', async () => {
  const e = make({ config: SSH_CFG });
  await e.prober.status();
  await ticks();
  for (let i = 0; i < 5; i++) {
    assert.equal((await e.prober.status()).locked, false);
    e.clock.advance(1000);
  }
  assert.equal(e.execFile.calls.length, 1);
  await e.prober.status();
  assert.equal(e.execFile.calls.length, 2);

  // Overlapping calls share one in-flight run.
  const h = make({ config: SSH_CFG, execFile: fakeExecFile(['hang']) });
  const a = h.prober.status();
  const b = h.prober.status();
  await ticks();
  assert.equal(h.execFile.calls.length, 1);
  h.execFile.pending[0](null, 'locked\n', '');
  await Promise.all([a, b]);
  await ticks();
  assert.equal((await h.prober.status()).locked, true);
  assert.equal(h.execFile.calls.length, 1);
});

test('status does not wait for a slow lock-state', { timeout: 3000 }, async () => {
  const e = make({ config: SSH_CFG, execFile: fakeExecFile(['hang', 'hang']) });
  // No value yet: the first poll answers at once with locked null.
  const s1 = await settledSoon(e.prober.status());
  assert.notEqual(s1, TIMED_OUT, 'first status blocked on lock-state');
  assert.equal(s1.windows, true);
  assert.equal(s1.locked, null);
  assert.equal(e.execFile.calls.length, 1);
  e.execFile.pending[0](null, 'locked\n', '');
  await ticks();
  assert.equal((await e.prober.status()).locked, true);

  // Expired value: the poll serves the last known value while a refresh runs.
  e.clock.advance(5000);
  const s2 = await settledSoon(e.prober.status());
  assert.notEqual(s2, TIMED_OUT, 'status blocked on a lock-state refresh');
  assert.equal(s2.locked, true);
  assert.equal(e.execFile.calls.length, 2);
  e.execFile.pending[1](null, 'unlocked\n', '');
  await ticks();
  assert.equal((await e.prober.status()).locked, false);
  assert.equal(e.execFile.calls.length, 2);
});

test('lock value is dropped while Windows is down', async () => {
  const e = make({ config: SSH_CFG, execFile: fakeExecFile([{ out: 'locked\n' }, 'hang']) });
  await e.prober.status();
  await ticks();
  assert.equal((await e.prober.status()).locked, true);

  e.net.mode = 'error';
  e.clock.advance(1000);
  const down = await e.prober.status();
  assert.equal(down.windows, false);
  assert.equal(down.locked, null);

  // Windows is back within the 5 s lock cache: the old "locked" is not served again.
  e.net.mode = 'connect';
  e.clock.advance(1000);
  const back = await e.prober.status();
  assert.equal(back.windows, true);
  assert.equal(back.locked, null);
  assert.equal(e.execFile.calls.length, 2);
});

test('lock-state run started before Windows went down is discarded', { timeout: 3000 }, async () => {
  const e = make({ config: SSH_CFG, execFile: fakeExecFile(['hang', 'hang']) });
  // Windows up: a lock-state run starts and hangs.
  assert.equal((await e.prober.status()).locked, null);
  assert.equal(e.execFile.calls.length, 1);

  // Windows goes down while that run is still in flight.
  e.net.mode = 'error';
  e.clock.advance(1000);
  const down = await e.prober.status();
  assert.equal(down.windows, false);
  assert.equal(down.locked, null);

  // The old run now answers "locked"; it began before the outage, so it must not be kept.
  e.execFile.pending[0](null, 'locked\n', '');
  await ticks();

  // Windows is back: the stale value is not served; a fresh run starts instead.
  e.net.mode = 'connect';
  e.clock.advance(1000);
  const back = await e.prober.status();
  assert.equal(back.windows, true);
  assert.equal(back.locked, null);
  assert.equal(e.execFile.calls.length, 2);
  assert.equal((await e.prober.status()).locked, null);

  // Only the fresh run's answer is reported.
  e.execFile.pending[1](null, 'unlocked\n', '');
  await ticks();
  assert.equal((await e.prober.status()).locked, false);
});

test('no ssh call while Windows is down', async () => {
  const e = make({ config: SSH_CFG, net: fakeNet('error') });
  const s = await e.prober.status();
  assert.equal(s.windows, false);
  assert.equal(s.locked, null);
  assert.equal(e.execFile.calls.length, 0);
});

test('unconfigured ssh gives null lock and not_configured start', async () => {
  for (const drop of ['SPOCK_SSH_USER', 'SPOCK_SSH_KEY', 'SPOCK_SSH_KNOWN_HOSTS']) {
    const cfg = { ...SSH_CFG, [drop]: '' };
    assert.equal(createSsh({ config: cfg, execFile: fakeExecFile() }).configured, false, drop);
    const e = make({ config: cfg });
    assert.equal((await e.prober.status()).locked, null);
    assert.deepEqual(await e.prober.startWsl(), { status: 'not_configured' });
    assert.equal(e.execFile.calls.length, 0);
  }
});

test('startWsl returns windows_down, started or failed', async () => {
  const down = make({ config: SSH_CFG, net: fakeNet('error') });
  assert.deepEqual(await down.prober.startWsl(), { status: 'windows_down' });
  assert.equal(down.execFile.calls.length, 0);

  const ok = make({ config: SSH_CFG, execFile: fakeExecFile([{ out: '' }]) });
  assert.deepEqual(await ok.prober.startWsl(), { status: 'started' });
  assert.equal(ok.execFile.calls.length, 1);
  assert.equal(ok.execFile.calls[0].args.at(-1), 'start-wsl');

  const fail = make({ config: SSH_CFG, execFile: fakeExecFile([{ err: exitErr(1) }]) });
  assert.deepEqual(await fail.prober.startWsl(), { status: 'failed' });

  const slow = make({ config: SSH_CFG, execFile: fakeExecFile([{ err: timeoutErr() }]) });
  assert.deepEqual(await slow.prober.startWsl(), { status: 'failed' });
});

test('reboot returns windows_down, rebooting or failed', async () => {
  const down = make({ config: SSH_CFG, net: fakeNet('error') });
  assert.deepEqual(await down.prober.reboot(), { status: 'windows_down' });
  assert.equal(down.execFile.calls.length, 0);

  const ok = make({ config: SSH_CFG, execFile: fakeExecFile([{ out: '' }]) });
  assert.deepEqual(await ok.prober.reboot(), { status: 'rebooting' });
  assert.equal(ok.execFile.calls.length, 1);
  assert.equal(ok.execFile.calls[0].args.at(-1), 'reboot');

  const fail = make({ config: SSH_CFG, execFile: fakeExecFile([{ err: exitErr(2) }]) });
  assert.deepEqual(await fail.prober.reboot(), { status: 'failed' });
});

test('reboot without SSH config is not_configured', async () => {
  const e = make({ config: {} });
  assert.deepEqual(await e.prober.reboot(), { status: 'not_configured' });
  assert.equal(e.execFile.calls.length, 0);
});
