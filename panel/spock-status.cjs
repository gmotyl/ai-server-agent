'use strict';
// SPOCK status: is Windows reachable (TCP connect), is the WSL panel up (HTTP health) and is
// the screen locked (SSH `lock-state`)? Each probe is cached and single-flight, so many polling
// tabs cost one probe. The SSH lock probe is never awaited by status(): it refreshes in the
// background and status() reports the last known value (stale-while-revalidate), so a slow SSH
// call cannot hold up the Windows / WSL rows. Deps (net/fetch/execFile/ssh/clock) are injected
// for tests.

const DEFAULT_WIN_PROBE = '100.70.41.116:445';
const PROBE_TIMEOUT_MS = 900;
const FAST_CACHE_MS = 1000;
const LOCK_CACHE_MS = 5000;
const SSH_TIMEOUT_MS = 10000;
const DEFAULT_SSH_PORT = '2222';
// The verbs the panel may send; the forced-command script on SPOCK rejects anything it does not know.
const SSH_VERBS = new Set(['lock-state', 'start-wsl', 'reboot']);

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

// SSH client for the fixed verbs. Runs the ssh binary via execFile (no shell); the host
// key is pinned through UserKnownHostsFile. Resolves { ok, out }: ok = exit 0 within the timeout.
function createSsh({ config, execFile } = {}) {
  const cfg = config || {};
  const exec = execFile || require('child_process').execFile;
  const host = cfg.SPOCK_SSH_HOST || parseTarget(cfg.SPOCK_WIN_PROBE || DEFAULT_WIN_PROBE).host;
  const port = String(cfg.SPOCK_SSH_PORT || DEFAULT_SSH_PORT);
  const user = cfg.SPOCK_SSH_USER || '';
  const key = cfg.SPOCK_SSH_KEY || '';
  const knownHosts = cfg.SPOCK_SSH_KNOWN_HOSTS || '';
  const configured = Boolean(user && key && knownHosts && host);

  function run(verb) {
    if (!SSH_VERBS.has(verb)) return Promise.reject(new Error('unknown ssh verb'));
    if (!configured) return Promise.reject(new Error('ssh not configured'));
    const args = [
      '-i', key, '-p', port,
      '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHosts}`,
      `${user}@${host}`, verb,
    ];
    return new Promise((resolve) => {
      try {
        exec('ssh', args, { timeout: SSH_TIMEOUT_MS, killSignal: 'SIGKILL' }, (err, stdout) => {
          resolve({ ok: !err, out: String(stdout || '') });
        });
      } catch {
        resolve({ ok: false, out: '' });
      }
    });
  }

  return { configured, run };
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
  const ssh = deps.ssh || createSsh({ config: cfg, execFile: deps.execFile });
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

  // `locked` / `unlocked` -> true / false; anything else, a non-zero exit or a timeout -> null.
  async function probeLock() {
    const r = await ssh.run('lock-state').catch(() => null);
    if (!r || !r.ok) return null;
    const v = r.out.trim();
    if (v === 'locked') return true;
    if (v === 'unlocked') return false;
    return null;
  }

  // Last known lock value (null = unknown), when it settled, the single in-flight run, and a
  // generation bumped by dropLock() so a run started before Windows went down is discarded.
  let lockValue = null;
  let lockAt = -Infinity;
  let lockInflight = null;
  let lockGen = 0;

  // Start a background lock-state run unless one is in flight or the value is fresh (at most
  // one run per LOCK_CACHE_MS, counted from the last settle).
  function refreshLock() {
    if (lockInflight || now() - lockAt < LOCK_CACHE_MS) return;
    const gen = lockGen;
    lockInflight = probeLock()
      .then((v) => {
        if (gen !== lockGen) return;
        lockValue = v;
        lockAt = now();
      })
      .catch(() => {})
      .finally(() => { lockInflight = null; });
  }

  function dropLock() {
    lockValue = null;
    lockAt = -Infinity;
    lockGen += 1;
  }

  async function status() {
    const [windows, wsl] = await Promise.all([windowsUp(), wslUp()]);
    let locked = null;
    if (!windows) {
      // Unknown while Windows is down; forget the old value so it is not served on return.
      dropLock();
    } else if (ssh.configured) {
      refreshLock();
      locked = lockValue;
    }
    return { windows, wsl, locked, at: now() };
  }

  async function startWsl() {
    if (!ssh.configured) return { status: 'not_configured' };
    if (!(await windowsUp())) return { status: 'windows_down' };
    const r = await ssh.run('start-wsl').catch(() => null);
    return { status: r && r.ok ? 'started' : 'failed' };
  }

  // Exit 0 = Windows accepted the restart; it goes down a few seconds later.
  async function reboot() {
    if (!ssh.configured) return { status: 'not_configured' };
    if (!(await windowsUp())) return { status: 'windows_down' };
    const r = await ssh.run('reboot').catch(() => null);
    return { status: r && r.ok ? 'rebooting' : 'failed' };
  }

  return { status, windowsUp, startWsl, reboot };
}

module.exports = {
  createProber,
  createSsh,
  DEFAULT_WIN_PROBE,
  PROBE_TIMEOUT_MS,
  FAST_CACHE_MS,
  LOCK_CACHE_MS,
  SSH_TIMEOUT_MS,
};
