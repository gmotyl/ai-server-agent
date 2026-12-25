'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const wake = require('../spock-wake.cjs');

const vec = require('./fixtures/frame-v1.json');
const KEY_HEX = vec.keyHex;
const TOKEN = 'a'.repeat(48);
const PIN = '482915';

function open(frame, keyHex) {
  const hdr = frame.subarray(0, 9);
  const nonce = Buffer.concat([Buffer.alloc(4), hdr.subarray(1)]);
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), nonce);
  d.setAAD(hdr);
  d.setAuthTag(frame.subarray(frame.length - 16));
  return Buffer.concat([d.update(frame.subarray(9, frame.length - 16)), d.final()]);
}

function fakeFs(files = {}) {
  const f = { files: { ...files }, writes: [] };
  f.readFileSync = (p) => { if (!(p in f.files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return f.files[p]; };
  f.ops = [];
  f.writeFileSync = (p, d) => { f.writes.push(p); f.files[p] = String(d); };
  f.openSync = (p) => { f.ops.push(`open ${p}`); if (!(p in f.files)) f.files[p] = ''; return { p }; };
  f.writeSync = (fd, d) => { f.ops.push(`write ${fd.p}`); f.writes.push(fd.p); f.files[fd.p] += String(d); };
  f.fsyncSync = (fd) => { f.ops.push(`fsync ${fd.p}`); };
  f.closeSync = () => {};
  f.renameSync = (a, b) => { f.ops.push(`rename ${b}`); f.files[b] = f.files[a]; delete f.files[a]; };
  f.mkdirSync = () => {};
  return f;
}

function fakeEnv(over = {}) {
  const sent = [];
  const logs = [];
  let t = 1_000_000;
  const probes = { answers: [], calls: 0 };
  const env = {
    sent, logs, probes,
    clock: { now: () => t, advance: (ms) => { t += ms; } },
    config: { FRAME_KEY: KEY_HEX, ESP_IP: '192.168.1.50', SPOCK_COUNTER_FILE: '/data/ctr', ...over.config },
    dgram: {
      createSocket: () => ({
        send: (buf, port, ip, cb) => { sent.push({ buf: Buffer.from(buf), port, ip }); cb(over.sendError || null); },
        close: () => {},
      }),
    },
    fetch: async (url) => {
      probes.calls++;
      probes.url = url;
      const ans = probes.answers.length ? probes.answers.shift() : (over.defaultAnswer ?? false);
      if (ans instanceof Error) throw ans;
      // false = no HTTP reply (asleep); true = 200; a number = that HTTP status
      if (ans === false) throw new Error('timeout');
      const status = ans === true ? 200 : ans;
      return { ok: status >= 200 && status < 300, status };
    },
    sleep: async (ms) => { env.sleeps.push(ms); t += ms; },
    sleeps: [],
    fs: over.fs || fakeFs(),
    log: (...a) => logs.push(a.join(' ')),
  };
  env.waker = wake.createWaker(env);
  return env;
}

function fakeReq({ method = 'POST', headers = {}, body = '', ip = '10.0.0.9', url = '/api/spock/wake' } = {}) {
  const r = Readable.from(body ? [Buffer.from(body)] : []);
  r.method = method;
  r.url = url;
  r.headers = { host: 'foundation1:3000', origin: 'https://foundation1:3000', 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...headers };
  r.socket = { remoteAddress: ip };
  return r;
}

function fakeRes() {
  const res = {
    status: 0, headers: {}, body: '',
    setHeader(k, v) { res.headers[k.toLowerCase()] = v; },
    writeHead(s, h = {}) { res.status = s; for (const k of Object.keys(h)) res.headers[k.toLowerCase()] = h[k]; },
    end(b = '') { res.body += b; res.done = true; },
  };
  return res;
}

function handlerFor(env, over = {}) {
  return wake.createWakeHandler({
    waker: env.waker, token: TOKEN, allowedHosts: ['foundation1:3000'], now: env.clock.now, ...over,
  });
}

// fixture ops: tap F15, pause 500, tap Escape, Win+L, pause 1200, type "12ab"
const VEC_STEPS = [{ key: 0x6a }, { pause: 500 }, { key: 0x29 }, { gui: 0x0f }, { pause: 1200 }, { text: '12ab' }];

test('seals frame decodable by the shared vector', () => {
  const pt = wake.encodeSteps(VEC_STEPS);
  assert.equal(pt.toString('hex'), vec.plaintextHex);
  const frame = wake.sealFrame(Buffer.from(vec.keyHex, 'hex'), BigInt(vec.counter), pt);
  assert.equal(frame.toString('hex'), vec.frameHex);
  assert.equal(open(frame, vec.keyHex).toString('hex'), vec.plaintextHex);
});

test('PIN wake seals Space, 1.5 s pause, PIN, Enter', async () => {
  const pinHex = Buffer.from(PIN).toString('hex');
  // Space, pause 1500 (0x05dc), PIN text, Enter
  const expected = `012c0205dc0306${pinHex}0128`;
  assert.equal(wake.encodeSteps(wake.DEFAULT_PIN_STEPS, PIN).toString('hex'), expected);
  const env = fakeEnv();
  const r = await env.waker.wake({ pin: PIN });
  assert.deepEqual(r, { status: 'sent' });
  assert.equal(env.sent.length, 1);
  assert.equal(open(env.sent[0].buf, KEY_HEX).toString('hex'), expected);
});

test('rejects steps without exactly one of key/gui/pause/text', () => {
  for (const s of [{}, { key: 1, text: '$PIN' }, { gui: 1, pause: 5 }, { key: 1, gui: 2 }, { foo: 1 }, { key: 300 }, { key: -1 }, { gui: 1.5 }]) {
    assert.throws(() => wake.encodeSteps([s], PIN), undefined, JSON.stringify(s));
  }
  // a mixed step would hide $PIN from the guard: config is refused entirely
  const env = fakeEnv({ config: { SPOCK_STEPS_JSON: JSON.stringify([{ key: 0x2c, text: '$PIN' }]) } });
  assert.equal(env.waker.ready, false);
});

test('wake without PIN seals Space only', async () => {
  const env = fakeEnv();
  const r = await env.waker.wake({});
  assert.deepEqual(r, { status: 'sent' });
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].ip, '192.168.1.50');
  assert.equal(env.sent[0].port, 9);
  assert.equal(open(env.sent[0].buf, KEY_HEX).toString('hex'), '012c');
});

test('wake returns sent without probing', async () => {
  const env = fakeEnv({ defaultAnswer: true });
  for (const args of [{}, { pin: PIN }]) {
    assert.equal((await env.waker.wake(args)).status, 'sent');
  }
  assert.equal(env.sent.length, 2, 'frame sent even though SPOCK would answer');
  assert.equal(env.probes.calls, 0, 'no health probe');
  assert.deepEqual(env.sleeps, [], 'no wait');
});

test('never logs or returns the PIN', async () => {
  const env = fakeEnv();
  const r = await env.waker.wake({ pin: PIN });
  const pt = open(env.sent[0].buf, KEY_HEX);
  assert.ok(pt.includes(Buffer.from(PIN)), 'PIN is sealed into the frame');
  assert.ok(env.logs.length > 0, 'the send is logged');
  assert.ok(!JSON.stringify(r).includes(PIN));
  assert.ok(!env.logs.join('\n').includes(PIN));
  // handler path: response and logs stay PIN-free, even when logging an error containing it
  const env2 = fakeEnv({ sendError: new Error(`boom ${PIN}`) });
  const h = handlerFor(env2);
  const res = fakeRes();
  await h(fakeReq({ body: JSON.stringify({ pin: PIN }) }), res);
  assert.equal(res.status, 502);
  assert.ok(!res.body.includes(PIN));
  assert.ok(!env2.logs.join('\n').includes(PIN));
});

test('send failure returns not_sent (502)', async () => {
  const env = fakeEnv({ sendError: new Error('EHOSTUNREACH') });
  const r = await env.waker.wake({});
  assert.equal(r.status, 'not_sent');
  assert.equal(typeof r.message, 'string');
  const res = fakeRes();
  await handlerFor(env)(fakeReq({ body: '{}' }), res);
  assert.equal(res.status, 502);
  assert.equal(JSON.parse(res.body).status, 'not_sent');
});

test('force in the body is ignored', async () => {
  for (const force of [true, 'yes', 1]) {
    const env = fakeEnv();
    const res = fakeRes();
    await handlerFor(env)(fakeReq({ body: JSON.stringify({ force }) }), res);
    assert.equal(res.status, 200, JSON.stringify(force));
    assert.deepEqual(JSON.parse(res.body), { status: 'sent' });
    assert.equal(env.sent.length, 1);
    assert.equal(env.probes.calls, 0);
  }
});

test('refuses unauthenticated request', async () => {
  const env = fakeEnv();
  const h = handlerFor(env);
  for (const headers of [{ authorization: '' }, { authorization: 'Bearer wrong' }, { authorization: `Bearer ${'b'.repeat(48)}` }, { authorization: 'Basic x' }, { authorization: 'Bearer zz' }]) {
    const res = fakeRes();
    await h(fakeReq({ headers, body: '{}' }), res);
    assert.equal(res.status, 401);
  }
  assert.equal(env.sent.length, 0);
  // lockout after repeated failures, even with the right token
  const res = fakeRes();
  await h(fakeReq({ body: '{}' }), res);
  assert.equal(res.status, 429);
  assert.equal(env.sent.length, 0);
  // disabled when token unset; cross-origin and unknown host refused
  const off = fakeRes();
  await handlerFor(env, { token: '' })(fakeReq({ body: '{}' }), off);
  assert.equal(off.status, 503);
  const xo = fakeRes();
  await handlerFor(env)(fakeReq({ headers: { origin: 'http://evil.example' }, body: '{}' }), xo);
  assert.equal(xo.status, 403);
  const bh = fakeRes();
  await handlerFor(env)(fakeReq({ headers: { host: 'evil.example' }, body: '{}' }), bh);
  assert.equal(bh.status, 403);
  const big = fakeRes();
  await handlerFor(env)(fakeReq({ body: JSON.stringify({ pin: 'x'.repeat(4000) }), ip: '10.0.0.10' }), big);
  assert.equal(big.status, 413);
  assert.equal(env.sent.length, 0);
});

test('concurrent wakes both send with increasing counters', async () => {
  const env = fakeEnv();
  // the send callback fires on a later tick, so both wakes are in flight together
  const sync = env.dgram.createSocket;
  env.dgram = { createSocket: () => { const s = sync(); const o = s.send; s.send = (...a) => setImmediate(() => o(...a)); return s; } };
  env.waker = wake.createWaker(env);
  const [a, b] = await Promise.all([env.waker.wake({}), env.waker.wake({ pin: PIN })]);
  assert.equal(a.status, 'sent');
  assert.equal(b.status, 'sent');
  assert.equal(env.sent.length, 2);
  const ctrs = env.sent.map((x) => x.buf.readBigUInt64BE(1)).sort((x, y) => (x < y ? -1 : 1));
  assert.ok(ctrs[0] < ctrs[1]);
});

test('no wildcard CORS on the route', async () => {
  const env = fakeEnv();
  const h = handlerFor(env);
  const pre = fakeRes();
  await h(fakeReq({ method: 'OPTIONS', headers: { origin: 'http://evil.example' } }), pre);
  assert.equal(pre.status, 204);
  assert.ok(!Object.keys(pre.headers).some((k) => k.startsWith('access-control-')));
  const ok = fakeRes();
  await h(fakeReq({ body: '{}' }), ok);
  assert.equal(ok.status, 200);
  assert.ok(!Object.keys(ok.headers).some((k) => k.startsWith('access-control-')));
  assert.equal(ok.headers['cache-control'], 'no-store');
  // server routes the wake path before the global CORS block
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.cjs'), 'utf8');
  assert.ok(src.indexOf('isWakePath(pathname)') > 0);
  assert.ok(src.indexOf('isWakePath(pathname)') < src.indexOf("'Access-Control-Allow-Origin'"));
});

test('refuses PIN wake when steps have no $PIN text step', async () => {
  const env = fakeEnv({ config: { SPOCK_STEPS_JSON: JSON.stringify([{ key: 0x6a }, { pause: 100 }]) } });
  const r = await env.waker.wake({ pin: PIN });
  assert.equal(r.status, 'steps_missing_pin');
  assert.equal(env.sent.length, 0);
  const res = fakeRes();
  await handlerFor(env)(fakeReq({ body: JSON.stringify({ pin: PIN }) }), res);
  assert.equal(res.status, 500);
  assert.match(res.body, /steps_missing_pin/);
  assert.ok(!res.body.includes(PIN));
  assert.equal(env.sent.length, 0);
  // no PIN: Space still works
  assert.equal((await env.waker.wake({})).status, 'sent');
});

test('failed-auth map is bounded', async () => {
  const env = fakeEnv();
  const h = handlerFor(env);
  for (let i = 0; i < 1500; i++) {
    await h(fakeReq({ headers: { authorization: 'Bearer wrong' }, body: '{}', ip: `10.1.${i >> 8}.${i & 255}` }), fakeRes());
  }
  assert.ok(h._failsSize() <= 1000, `size ${h._failsSize()}`);
  env.clock.advance(10 * 60_000);
  await h(fakeReq({ headers: { authorization: 'Bearer wrong' }, body: '{}', ip: '10.9.9.9' }), fakeRes());
  assert.equal(h._failsSize(), 1);
});

test('counter strictly increases within the same millisecond', async () => {
  const env = fakeEnv();
  const w = env.waker;
  for (let i = 0; i < 3; i++) {
    assert.equal((await w.wake({})).status, 'sent');
  }
  const ctrs = env.sent.map((s) => s.buf.readBigUInt64BE(1));
  assert.equal(ctrs.length, 3);
  assert.ok(ctrs[0] < ctrs[1] && ctrs[1] < ctrs[2]);
});

test('counter persists across restarts and beats a lagging clock', async () => {
  const fs1 = fakeFs({ '/data/ctr': '5000000\n' });
  const env = fakeEnv({ fs: fs1 });
  assert.equal((await env.waker.wake({})).status, 'sent');
  const c1 = env.sent[0].buf.readBigUInt64BE(1);
  assert.equal(c1, 5000001n, 'persisted+1 wins over Date.now()');
  assert.equal(fs1.files['/data/ctr'].trim(), '5000001');
  // new waker instance (restart) on the same file
  const env2 = fakeEnv({ fs: fs1 });
  await env2.waker.wake({});
  assert.equal(env2.sent[0].buf.readBigUInt64BE(1), 5000002n);
});

test('counter is written before the frame is sent; unwritable counter blocks send', async () => {
  const fs1 = fakeFs();
  const env = fakeEnv({ fs: fs1 });
  let persistedAtSend;
  const send = env.dgram.createSocket;
  env.dgram.createSocket = () => { const s = send(); const o = s.send; s.send = (...a) => { persistedAtSend = fs1.files['/data/ctr']; o(...a); }; return s; };
  env.waker = wake.createWaker(env);
  await env.waker.wake({});
  assert.equal(persistedAtSend.trim(), String(env.sent[0].buf.readBigUInt64BE(1)));
  const bad = fakeFs();
  bad.openSync = () => { throw new Error('EROFS'); };
  const env2 = fakeEnv({ fs: bad });
  const r = await env2.waker.wake({});
  assert.equal(r.status, 'not_sent');
  assert.equal(env2.sent.length, 0);
});

test('counter write fsyncs the temp file before rename and the directory after', async () => {
  const fs1 = fakeFs({ '/data': '' });
  const env = fakeEnv({ fs: fs1 });
  await env.waker.wake({});
  assert.deepEqual(fs1.ops, ['open /data/ctr.tmp', 'write /data/ctr.tmp', 'fsync /data/ctr.tmp', 'rename /data/ctr', 'open /data', 'fsync /data']);
  // directory fsync is best effort
  const fs2 = fakeFs();
  const open = fs2.openSync;
  fs2.openSync = (p, ...a) => { if (p === '/data') throw new Error('EISDIR'); return open(p, ...a); };
  const env2 = fakeEnv({ fs: fs2 });
  assert.equal((await env2.waker.wake({})).status, 'sent');
});

test('unreadable or invalid counter file blocks the send; missing file is a fresh start', async () => {
  for (const content of ['garbage', '', '12x', '-5']) {
    const env = fakeEnv({ fs: fakeFs({ '/data/ctr': content }) });
    const r = await env.waker.wake({});
    assert.equal(r.status, 'not_sent', JSON.stringify(content));
    assert.equal(env.sent.length, 0);
    assert.match(env.logs.join('\n'), /not sent/);
  }
  const eacces = fakeFs();
  eacces.readFileSync = () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
  const env = fakeEnv({ fs: eacces });
  assert.equal((await env.waker.wake({})).status, 'not_sent');
  assert.equal(env.sent.length, 0);
  const fresh = fakeEnv({ fs: fakeFs() });
  assert.equal((await fresh.waker.wake({})).status, 'sent');
});

test('socket close throwing on error still settles', async () => {
  const env = fakeEnv();
  let closes = 0;
  env.dgram = {
    createSocket: () => {
      const s = new EventEmitter();
      s.send = () => { setImmediate(() => s.emit('error', new Error('EADDRINUSE'))); };
      s.close = () => { closes++; throw new Error('Not running'); };
      return s;
    },
  };
  env.waker = wake.createWaker(env);
  assert.equal((await env.waker.wake({})).status, 'not_sent');
  assert.ok(closes >= 1);
  assert.equal((await env.waker.wake({})).status, 'not_sent', 'a second wake settles too');
});

test('garbage ESP_PORT falls back to the default', async () => {
  const env = fakeEnv({ config: { ESP_PORT: 'NaN' } });
  assert.equal((await env.waker.wake({})).status, 'sent');
  assert.equal(env.sent[0].port, 9);
});

test('socket error (bind failure) settles the send', async () => {
  const env = fakeEnv();
  let closed = 0;
  env.dgram = {
    createSocket: () => {
      const s = new EventEmitter();
      s.send = () => { setImmediate(() => s.emit('error', new Error('EADDRINUSE'))); };
      s.close = () => { closed++; };
      return s;
    },
  };
  env.waker = wake.createWaker(env);
  const r = await env.waker.wake({});
  assert.equal(r.status, 'not_sent');
  assert.equal(closed, 1);
  assert.equal((await env.waker.wake({})).status, 'not_sent', 'a second wake settles too');
  assert.equal(closed, 2);
});

test('every wake requires an https or localhost Origin', async () => {
  for (const origin of ['http://foundation1:3000', undefined]) {
    for (const body of [JSON.stringify({ pin: PIN }), '{}']) {
      const env = fakeEnv();
      const res = fakeRes();
      const headers = origin ? { origin, host: 'foundation1:3000' } : { origin: undefined };
      await handlerFor(env)(fakeReq({ headers, body }), res);
      assert.equal(res.status, 403, `${origin} ${body}`);
      assert.equal(JSON.parse(res.body).error, 'https_required');
      assert.equal(env.sent.length, 0);
      assert.equal(env.probes.calls, 0);
    }
  }
  for (const [origin, host] of [['https://foundation1:3000', 'foundation1:3000'], ['http://localhost:5173', 'localhost:5173'], ['http://127.0.0.1:3000', '127.0.0.1:3000']]) {
    const env = fakeEnv();
    const res = fakeRes();
    await handlerFor(env, { allowedHosts: [host] })(fakeReq({ headers: { origin, host }, body: JSON.stringify({ pin: PIN }) }), res);
    assert.equal(res.status, 200, origin);
  }
});

test('stale failed-auth record is reset before counting', async () => {
  const env = fakeEnv();
  const h = handlerFor(env);
  const bad = () => h(fakeReq({ headers: { authorization: 'Bearer wrong' }, body: '{}' }), fakeRes());
  for (let i = 0; i < 4; i++) await bad();
  env.clock.advance(60_001);
  for (let i = 0; i < 4; i++) await bad();
  const res = fakeRes();
  await h(fakeReq({ body: '{}' }), res);
  assert.equal(res.status, 200);
});

test('lockout response carries retryAfterMs', async () => {
  const env = fakeEnv();
  const h = handlerFor(env);
  for (let i = 0; i < 5; i++) await h(fakeReq({ headers: { authorization: 'Bearer wrong' }, body: '{}' }), fakeRes());
  env.clock.advance(10_000);
  const locked = fakeRes();
  await h(fakeReq({ body: '{}' }), locked);
  assert.equal(locked.status, 429);
  assert.equal(JSON.parse(locked.body).retryAfterMs, 50_000);
  assert.equal(JSON.parse(locked.body).status, 'locked_out');
  assert.equal(env.sent.length, 0);
});

test('oversized body: client receives 413 over a real socket', async () => {
  const env = fakeEnv();
  const h = handlerFor(env, { allowedHosts: ['127.0.0.1'] });
  const srv = http.createServer((req, res) => { h(req, res); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const body = JSON.stringify({ pin: 'x'.repeat(200_000) });
    const got = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/api/spock/wake',
        headers: { 'content-type': 'application/json', origin: `https://127.0.0.1:${port}`, authorization: `Bearer ${TOKEN}`, 'content-length': Buffer.byteLength(body) },
      }, (res) => {
        let b = '';
        res.on('data', (c) => { b += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
      });
      req.on('error', reject);
      req.end(body);
    });
    assert.equal(got.status, 413);
    assert.equal(got.headers.connection, 'close');
    assert.match(got.body, /too large/i);
    assert.equal(env.sent.length, 0);
  } finally {
    srv.close();
  }
});

// --- Status and start-wsl routes ---

function fakeProber({ status, start, reboot } = {}) {
  const p = { statusCalls: 0, startCalls: 0, rebootCalls: 0 };
  p.status = async () => { p.statusCalls++; return status || { windows: true, wsl: false, locked: false, at: 123 }; };
  p.startWsl = async () => { p.startCalls++; return { status: start || 'started' }; };
  p.reboot = async () => { p.rebootCalls++; return { status: reboot || 'rebooting' }; };
  return p;
}

const STATUS = '/api/spock/status';
const START = '/api/spock/start-wsl';
const REBOOT = '/api/spock/reboot';

test('wake without key or ESP_IP is not_configured (503)', async () => {
  for (const config of [{ FRAME_KEY: '' }, { ESP_IP: '' }]) {
    const env = fakeEnv({ config });
    assert.equal((await env.waker.wake({})).status, 'not_configured');
    const res = fakeRes();
    await handlerFor(env)(fakeReq({ body: '{}' }), res);
    assert.equal(res.status, 503, JSON.stringify(config));
    assert.equal(JSON.parse(res.body).status, 'not_configured');
    assert.equal(env.sent.length, 0);
  }
});

test('status route returns the prober result', async () => {
  const env = fakeEnv();
  const prober = fakeProber({ status: { windows: true, wsl: true, locked: null, at: 42 } });
  const res = fakeRes();
  // no body and no Content-Type required
  await handlerFor(env, { prober })(fakeReq({ method: 'GET', url: STATUS, headers: { 'content-type': undefined } }), res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { windows: true, wsl: true, locked: null, at: 42 });
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(prober.statusCalls, 1);
  assert.equal(env.sent.length, 0);
  // same-origin GET without Origin is accepted on Sec-Fetch-Site + https Referer evidence
  const so = fakeRes();
  await handlerFor(env, { prober })(fakeReq({ method: 'GET', url: `${STATUS}?t=1`, headers: { origin: undefined, 'sec-fetch-site': 'same-origin', referer: 'https://foundation1:3000/', 'content-type': undefined } }), so);
  assert.equal(so.status, 200);
  // no prober wired: 503 not_configured, no crash
  const none = fakeRes();
  await handlerFor(env)(fakeReq({ method: 'GET', url: STATUS }), none);
  assert.equal(none.status, 503);
  assert.equal(JSON.parse(none.body).status, 'not_configured');
});

test('start-wsl maps prober results to 200/409/502/503', async () => {
  for (const [start, code] of [['started', 200], ['windows_down', 409], ['failed', 502], ['not_configured', 503]]) {
    const env = fakeEnv();
    const prober = fakeProber({ start });
    const res = fakeRes();
    await handlerFor(env, { prober })(fakeReq({ url: START, headers: { 'content-type': undefined } }), res);
    assert.equal(res.status, code, start);
    assert.equal(JSON.parse(res.body).status, start);
    assert.equal(prober.startCalls, 1);
    assert.equal(env.sent.length, 0);
  }
  const env = fakeEnv();
  const none = fakeRes();
  await handlerFor(env)(fakeReq({ url: START }), none);
  assert.equal(none.status, 503);
  assert.equal(JSON.parse(none.body).status, 'not_configured');
});

test('wrong methods get 405', async () => {
  const env = fakeEnv();
  const prober = fakeProber();
  const h = handlerFor(env, { prober });
  for (const [method, url] of [['GET', '/api/spock/wake'], ['GET', START], ['POST', STATUS], ['PUT', STATUS], ['DELETE', START]]) {
    // a bad token too: 405 answers first and never counts toward the lockout
    for (let i = 0; i < 6; i++) {
      const res = fakeRes();
      await h(fakeReq({ method, url, headers: { authorization: 'Bearer wrong' }, body: method === 'GET' ? '' : '{}' }), res);
      assert.equal(res.status, 405, `${method} ${url}`);
    }
  }
  assert.equal(prober.statusCalls + prober.startCalls, 0);
  assert.equal(env.sent.length, 0);
  const ok = fakeRes();
  await h(fakeReq({ method: 'GET', url: STATUS }), ok);
  assert.equal(ok.status, 200);
});

test('bad token on status counts toward the shared lockout', async () => {
  const env = fakeEnv();
  const prober = fakeProber();
  const h = handlerFor(env, { prober });
  const bad = (method, url) => {
    const res = fakeRes();
    return h(fakeReq({ method, url, headers: { authorization: 'Bearer wrong' }, body: method === 'POST' ? '{}' : '' }), res).then(() => res);
  };
  // failures mixed across the three routes add up to one streak
  for (const [m, u] of [['GET', STATUS], ['GET', STATUS], ['POST', START], ['POST', '/api/spock/wake']]) {
    assert.equal((await bad(m, u)).status, 401);
  }
  assert.equal(prober.statusCalls + prober.startCalls, 0);
  assert.equal((await bad('GET', STATUS)).status, 401);
  // now locked: all three routes answer 429, even with the right token
  for (const [method, url] of [['GET', STATUS], ['POST', START], ['POST', '/api/spock/wake']]) {
    const res = fakeRes();
    await h(fakeReq({ method, url, body: method === 'POST' ? '{}' : '' }), res);
    assert.equal(res.status, 429, url);
    assert.equal(JSON.parse(res.body).status, 'locked_out');
  }
  assert.equal(prober.statusCalls + prober.startCalls, 0);
  assert.equal(env.sent.length, 0);
});

test('status GET without Origin needs an https same-origin Referer', async () => {
  const env = fakeEnv();
  const prober = fakeProber();
  const h = handlerFor(env, { prober });
  const base = { origin: undefined, 'sec-fetch-site': 'same-origin', 'content-type': undefined };
  const cases = [
    [{ referer: 'https://foundation1:3000/panel?tab=wake' }, 200],
    [{ referer: 'http://foundation1:3000/panel' }, 403, 'https_required'],
    [{}, 403, 'https_required'],
    [{ referer: 'https://evil.example/' }, 403, 'https_required'],
    [{ referer: 'https://foundation1:3000.evil.example/' }, 403, 'https_required'],
    [{ referer: 'not a url' }, 403, 'https_required'],
    // Referer alone, without fetch metadata, is not enough
    [{ 'sec-fetch-site': undefined, referer: 'https://foundation1:3000/' }, 403, 'https_required'],
  ];
  for (const [headers, status, error] of cases) {
    const res = fakeRes();
    await h(fakeReq({ method: 'GET', url: STATUS, headers: { ...base, ...headers } }), res);
    assert.equal(res.status, status, JSON.stringify(headers));
    if (error) assert.equal(JSON.parse(res.body).error, error);
  }
  // localhost over plain http stays acceptable, consistent with the Origin guard
  const local = fakeRes();
  await handlerFor(env, { prober, allowedHosts: ['localhost:3000'] })(
    fakeReq({ method: 'GET', url: STATUS, headers: { ...base, host: 'localhost:3000', referer: 'http://localhost:3000/' } }), local);
  assert.equal(local.status, 200);
  assert.equal(prober.statusCalls, 2);
});

test('new routes enforce host, origin and https', async () => {
  for (const [method, url] of [['GET', STATUS], ['POST', START]]) {
    const env = fakeEnv();
    const prober = fakeProber();
    const h = handlerFor(env, { prober });
    const cases = [
      [{ host: 'evil.example' }, 'Forbidden'],
      [{ origin: 'https://evil.example' }, 'Forbidden'],
      [{ origin: 'http://foundation1:3000' }, 'https_required'],
      [{ origin: undefined }, 'https_required'],
      [{ origin: undefined, 'sec-fetch-site': 'cross-site' }, 'https_required'],
    ];
    if (method === 'POST') cases.push([{ origin: undefined, 'sec-fetch-site': 'same-origin' }, 'https_required']);
    for (const [headers, error] of cases) {
      const res = fakeRes();
      await h(fakeReq({ method, url, headers }), res);
      assert.equal(res.status, 403, `${method} ${url} ${JSON.stringify(headers)}`);
      assert.equal(JSON.parse(res.body).error, error);
    }
    const noHosts = fakeRes();
    await handlerFor(env, { prober, allowedHosts: [] })(fakeReq({ method, url }), noHosts);
    assert.equal(noHosts.status, 403);
    const off = fakeRes();
    await handlerFor(env, { prober, token: '' })(fakeReq({ method, url }), off);
    assert.equal(off.status, 503);
    assert.equal(prober.statusCalls + prober.startCalls, 0);
  }
});

// --- restart-wsl route ---

const RESTART = '/api/spock/restart-wsl';

function restartHandler(env, prober, over = {}) {
  const jobs = [];
  const logs = [];
  const h = handlerFor(env, { prober, schedule: (fn, ms) => jobs.push({ fn, ms }), log: (...a) => logs.push(a.join(' ')), ...over });
  return { h, jobs, logs };
}

test('restart-wsl types wsl --shutdown via the ESP, then schedules start-wsl', async () => {
  const env = fakeEnv();
  const prober = fakeProber();
  const { h, jobs, logs } = restartHandler(env, prober);
  const res = fakeRes();
  await h(fakeReq({ url: RESTART, headers: { 'content-type': undefined } }), res);
  assert.equal(res.status, 202);
  assert.equal(JSON.parse(res.body).status, 'restarting');
  assert.equal(env.sent.length, 1);
  const pt = open(env.sent[0].buf, KEY_HEX);
  assert.deepEqual(pt, wake.encodeSteps(wake.WSL_SHUTDOWN_STEPS));
  assert.match(pt.toString('latin1'), /wsl --shutdown/);
  // start-wsl only after the delay
  assert.equal(prober.startCalls, 0);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].ms, 15000);
  jobs[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(prober.startCalls, 1);
  assert.ok(logs.some((l) => /start-wsl started/.test(l)));
});

test('restart-wsl refuses when Windows is down or the screen is locked', async () => {
  for (const [status, want] of [[{ windows: false, wsl: false, locked: null }, 'windows_down'], [{ windows: true, wsl: false, locked: true }, 'screen_locked']]) {
    const env = fakeEnv();
    const prober = fakeProber({ status });
    const { h, jobs } = restartHandler(env, prober);
    const res = fakeRes();
    await h(fakeReq({ url: RESTART }), res);
    assert.equal(res.status, 409, want);
    assert.equal(JSON.parse(res.body).status, want);
    assert.equal(env.sent.length, 0);
    assert.equal(jobs.length, 0);
  }
});

test('restart-wsl: not configured or frame not sent', async () => {
  const none = fakeRes();
  await handlerFor(fakeEnv())(fakeReq({ url: RESTART }), none);
  assert.equal(none.status, 503);

  const noKey = fakeEnv({ config: { FRAME_KEY: '' } });
  const r1 = restartHandler(noKey, fakeProber());
  const res1 = fakeRes();
  await r1.h(fakeReq({ url: RESTART }), res1);
  assert.equal(res1.status, 503);
  assert.equal(r1.jobs.length, 0);

  const failing = fakeEnv({ sendError: new Error('net down') });
  const r2 = restartHandler(failing, fakeProber());
  const res2 = fakeRes();
  await r2.h(fakeReq({ url: RESTART }), res2);
  assert.equal(res2.status, 502);
  assert.equal(JSON.parse(res2.body).status, 'not_sent');
  assert.equal(r2.jobs.length, 0);
});

test('restart-wsl needs token, POST and https', async () => {
  const env = fakeEnv();
  const prober = fakeProber();
  const { h, jobs } = restartHandler(env, prober);
  for (const [req, code] of [
    [{ method: 'GET', url: RESTART }, 405],
    [{ url: RESTART, headers: { authorization: 'Bearer wrong' } }, 401],
    [{ url: RESTART, headers: { origin: 'http://foundation1:3000' } }, 403],
    [{ url: RESTART, headers: { host: 'evil.example' } }, 403],
  ]) {
    const res = fakeRes();
    await h(fakeReq(req), res);
    assert.equal(res.status, code, JSON.stringify(req));
  }
  assert.equal(env.sent.length, 0);
  assert.equal(jobs.length, 0);
  assert.equal(prober.statusCalls, 0);
});

test('reboot maps prober results to 200/409/502/503', async () => {
  for (const [reboot, code] of [['rebooting', 200], ['windows_down', 409], ['failed', 502], ['not_configured', 503]]) {
    const env = fakeEnv();
    const prober = fakeProber({ reboot });
    const res = fakeRes();
    await handlerFor(env, { prober })(fakeReq({ url: REBOOT, headers: { 'content-type': undefined } }), res);
    assert.equal(res.status, code, reboot);
    assert.equal(JSON.parse(res.body).status, reboot);
    assert.equal(prober.rebootCalls, 1);
    assert.equal(prober.startCalls, 0);
    assert.equal(env.sent.length, 0);
  }
  const none = fakeRes();
  await handlerFor(fakeEnv())(fakeReq({ url: REBOOT }), none);
  assert.equal(none.status, 503);
});

test('reboot enforces method, token, host and https', async () => {
  const prober = fakeProber();
  const h = handlerFor(fakeEnv(), { prober });
  for (const [req, code] of [
    [{ method: 'GET' }, 405],
    [{ headers: { authorization: 'Bearer wrong' } }, 401],
    [{ headers: { host: 'evil.example' } }, 403],
    [{ headers: { origin: 'https://evil.example' } }, 403],
    [{ headers: { origin: 'http://foundation1:3000' } }, 403],
    [{ headers: { origin: undefined } }, 403],
  ]) {
    const res = fakeRes();
    await h(fakeReq({ url: REBOOT, ...req }), res);
    assert.equal(res.status, code, JSON.stringify(req));
  }
  assert.equal(prober.rebootCalls, 0);
});
