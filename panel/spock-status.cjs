'use strict';
// SPOCK status: is Windows reachable (TCP connect) and is the WSL panel up (HTTP health)?
// Each probe is cached and single-flight, so many polling tabs cost one probe.
// Deps (net/fetch/ssh/clock) are injected for tests.

const DEFAULT_WIN_PROBE = '100.70.41.116:445';
const PROBE_TIMEOUT_MS = 900;
const FAST_CACHE_MS = 1000;
// Lock-state cache for the SSH probe (Task 3).
const LOCK_CACHE_MS = 5000;

// "host:port" -> { host, port }; garbage falls back to the default target.
function parseTarget(v) {
  const m = /^\[?([^\]\s]+?)\]?:(\d{1,5})$/.exec(String(v || '').trim());
  const port = m ? parseInt(m[2], 10) : 0;
  if (!m || port < 1 || port > 65535) return parseTarget(DEFAULT_WIN_PROBE);
  return { host: m[1], port };
}

// Cached single-flight runner: a call within ttl of the last settle reuses its value;
// a call while a run is in flight awaits the same promise.
function cached(fn, ttl, now) {
  let value;
  let at = -Infinity;
  let inflight = null;
  return () => {
    if (inflight) return inflight;
    if (now() - at < ttl) return Promise.resolve(value);
    inflight = Promise.resolve()
      .then(fn)
      .then((v) => { value = v; at = now(); return v; })
      .finally(() => { inflight = null; });
    return inflight;
  };
}

function createProber(deps) {
  const cfg = deps.config || {};
  const net = deps.net || require('net');
  const fetchFn = deps.fetch || globalThis.fetch;
  const clock = deps.clock || {};
  const now = clock.now || Date.now;
  const setT = clock.setTimeout || setTimeout;
  const clearT = clock.clearTimeout || clearTimeout;
  const target = parseTarget(cfg.SPOCK_WIN_PROBE || DEFAULT_WIN_PROBE);
  const healthUrl = cfg.SPOCK_URL ? `${String(cfg.SPOCK_URL).replace(/\/+$/, '')}/api/health` : '';

  // TCP connect within PROBE_TIMEOUT_MS = up; the socket is always destroyed.
  function probeWindows() {
    return new Promise((resolve) => {
      let sock;
      let timer;
      const done = (up) => {
        clearT(timer);
        if (sock) sock.destroy();
        resolve(up);
      };
      timer = setT(() => done(false), PROBE_TIMEOUT_MS);
      try {
        sock = net.createConnection({ host: target.host, port: target.port });
      } catch {
        return done(false);
      }
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
  }

  // GET health within PROBE_TIMEOUT_MS; 200 or 401 (panel up, token required) = up.
  async function probeWsl() {
    if (!healthUrl) return false;
    const ac = new AbortController();
    const timer = setT(() => ac.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetchFn(healthUrl, { signal: ac.signal, redirect: 'manual' });
      return res.status === 200 || res.status === 401;
    } catch {
      return false;
    } finally {
      clearT(timer);
    }
  }

  const windowsUp = cached(probeWindows, FAST_CACHE_MS, now);
  const wslUp = cached(probeWsl, FAST_CACHE_MS, now);

  async function status() {
    const [windows, wsl] = await Promise.all([windowsUp(), wslUp()]);
    // Lock state via SSH arrives in Task 3; unknown until then.
    return { windows, wsl, locked: null, at: now() };
  }

  async function startWsl() {
    // SSH start-wsl arrives in Task 3.
    return { status: 'not_configured' };
  }

  return { status, windowsUp, startWsl };
}

module.exports = { createProber, DEFAULT_WIN_PROBE, PROBE_TIMEOUT_MS, FAST_CACHE_MS, LOCK_CACHE_MS };
