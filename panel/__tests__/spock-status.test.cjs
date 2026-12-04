'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createProber } = require('../spock-status.cjs');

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

const tick = () => new Promise((r) => setImmediate(r));

function make(over = {}) {
  const clock = over.clock || fakeClock();
  const net = over.net || fakeNet();
  const fetch = over.fetch || fakeFetch();
  const config = { SPOCK_WIN_PROBE: '10.0.0.5:3389', SPOCK_URL: 'https://spock.test', ...over.config };
  return { clock, net, fetch, prober: createProber({ config, net, fetch, clock }) };
}

test('windows up on TCP connect, down on timeout', async () => {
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

test('wsl up on 200 or 401, down on 5xx and errors', async () => {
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

test('overlapping status calls share one probe', async () => {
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
