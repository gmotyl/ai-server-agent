import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

const POLL_MS = 1000
const STATUS_TIMEOUT_MS = 5000
const LOCKOUT_FALLBACK_MS = 60_000 // matches server auth lockout default
const TOKEN_REJECTED = 'Wake token rejected'
const REBOOT_WARNING = 'Reboot the SPOCK PC?\n\nAll programs and WSL sessions will be closed by force. Unsaved work will be lost.\n\nAfterwards: Wake SPOCK with the PIN, then Start WSL + panel.'
const LOCKED_OUT = 'Too many failed attempts, locked out. Wait for the countdown.'

interface Reply {
  status?: string
  message?: string
  error?: string
  retryAfterMs?: number
}

interface SpockStatus {
  windows: boolean | null
  wsl: boolean | null
  locked: boolean | null
}

// A signal value plus the time this tab first saw it (for "for Ns").
interface Signal<T> { value: T; since: number }

// Module-level so the auth lockout survives the tab unmounting; never holds the token or PIN.
let lockoutUntil = 0
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const snapshot = () => lockoutUntil

function startLockout(ms: number) {
  lockoutUntil = Date.now() + ms
  listeners.forEach(l => l())
}

export function resetWakeStore() {
  lockoutUntil = 0
  listeners.forEach(l => l())
}

const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}` })

async function readJson(res: Response): Promise<Reply> {
  try { return ((await res.json()) ?? {}) as Reply } catch { return {} }
}

// Shared mapping for responses every route can give before reaching its handler.
function commonError(res: Response, data: Reply): string | null {
  if (res.status === 401) return TOKEN_REJECTED
  if (res.status === 429 && data.status === 'locked_out') {
    startLockout(data.retryAfterMs ?? LOCKOUT_FALLBACK_MS)
    return LOCKED_OUT
  }
  if (res.status === 403 && data.error === 'https_required') return 'Wake SPOCK needs the HTTPS (tailnet) URL'
  return null
}

const fallback = (res: Response, data: Reply) => data.message ?? data.error ?? `Request failed (${res.status})`
const secs = (ms: number) => `${Math.max(0, Math.floor(ms / 1000))}s`
const countdown = (ms: number) => `${Math.max(0, Math.ceil(ms / 1000))}s`

// Token and PIN are remembered in this device's localStorage (HTTPS origin only) so the phone app is one tap.
const TOKEN_KEY = 'spockWakeToken'
const PIN_KEY = 'spockWakePin'

function load(key: string): string {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

function save(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch { /* storage unavailable: keep in memory only */ }
}

const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'

function track<T>(prev: Signal<T> | null, value: T, at: number): Signal<T> {
  return prev && prev.value === value ? prev : { value, since: at }
}

export function WakeSpock() {
  const lockout = useSyncExternalStore(subscribe, snapshot)
  const [token, setTokenState] = useState(() => load(TOKEN_KEY))
  const [pin, setPinState] = useState(() => load(PIN_KEY))
  // Token value polling uses: the stored token applies at once, a typed one only when the field is
  // left or Enter is pressed, so typing (however slowly) never sends a failed status attempt per pause.
  const [committedToken, setCommittedToken] = useState(token)
  const setToken = (v: string) => {
    setTokenState(v)
    save(TOKEN_KEY, v)
    if (!v) setCommittedToken('') // clearing the token stops polling at once
  }
  const commitToken = () => setCommittedToken(token)
  const setPin = (v: string) => { setPinState(v); save(PIN_KEY, v) }
  const forget = () => { setToken(''); setPin('') }
  const [now, setNow] = useState(() => Date.now())
  const [visible, setVisible] = useState(isVisible)
  // Committed token that got a 401 on a status poll: polling stays off until a different one is committed.
  const [rejectedToken, setRejectedToken] = useState<string | null>(null)
  const [windows, setWindows] = useState<Signal<boolean | null> | null>(null)
  const [wsl, setWsl] = useState<Signal<boolean | null> | null>(null)
  const [screenLock, setScreenLock] = useState<Signal<boolean | null> | null>(null)
  const [statusError, setStatusError] = useState('')
  const [wakeMsg, setWakeMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [startMsg, setStartMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [waking, setWaking] = useState(false)
  const [starting, setStarting] = useState(false)
  const [restartMsg, setRestartMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [rebootMsg, setRebootMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [rebooting, setRebooting] = useState(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  const secure = typeof window !== 'undefined' && !!window.isSecureContext
  const locked = lockout > now
  const polling = secure && visible && !!committedToken && !locked && rejectedToken !== committedToken

  useEffect(() => {
    const onVis = () => setVisible(isVisible())
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  // Tick the countdown while locked out; the effect re-runs (and polling resumes) when it ends.
  useEffect(() => {
    if (!locked) return
    setNow(Date.now())
    const id = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(id)
  }, [locked])

  // When the lockout ends, drop the lockout text it left behind.
  useEffect(() => {
    if (locked) return
    setStatusError(e => (e === LOCKED_OUT ? '' : e))
    setWakeMsg(m => (m?.text === LOCKED_OUT ? null : m))
    setStartMsg(m => (m?.text === LOCKED_OUT ? null : m))
    setRestartMsg(m => (m?.text === LOCKED_OUT ? null : m))
    setRebootMsg(m => (m?.text === LOCKED_OUT ? null : m))
  }, [locked])

  const applyStatus = useCallback((s: SpockStatus) => {
    const at = Date.now()
    setNow(at)
    setWindows(p => track(p, s.windows ?? null, at))
    setWsl(p => track(p, s.wsl ?? null, at))
    setScreenLock(p => track(p, s.locked ?? null, at))
  }, [])

  useEffect(() => {
    if (!polling) return
    const ctrl = new AbortController()
    let inFlight = false
    const poll = async () => {
      if (inFlight) return // one request at a time, never stack
      inFlight = true
      // Per-request abort: unmount/restart aborts it, and so does a timeout, so a hung request
      // cannot keep inFlight set and block polling forever.
      const req = new AbortController()
      const onStop = () => req.abort()
      ctrl.signal.addEventListener('abort', onStop)
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { req.abort(); reject(new Error('timeout')) }, STATUS_TIMEOUT_MS)
      })
      try {
        const { res, data } = await Promise.race([
          (async () => {
            const res = await fetch('/api/spock/status', { method: 'GET', headers: authHeaders(committedToken), signal: req.signal })
            return { res, data: await readJson(res) }
          })(),
          timedOut,
        ])
        if (ctrl.signal.aborted) return
        if (res.ok) {
          setStatusError('')
          setRejectedToken(null)
          applyStatus(data as unknown as SpockStatus)
          return
        }
        const common = commonError(res, data)
        if (res.status === 401) setRejectedToken(committedToken)
        else if (res.status === 429) setNow(Date.now())
        setStatusError(common ?? (res.status === 503 ? 'Status is not configured on the server' : fallback(res, data)))
      } catch (err) {
        if (ctrl.signal.aborted) return
        setStatusError(err instanceof Error && err.message === 'timeout' ? 'Status request timed out' : 'Status request failed')
      } finally {
        clearTimeout(timer)
        ctrl.signal.removeEventListener('abort', onStop)
        inFlight = false
      }
    }
    void poll()
    const id = setInterval(() => { void poll() }, POLL_MS)
    return () => { clearInterval(id); ctrl.abort() }
  }, [polling, committedToken, applyStatus])

  const wake = async () => {
    if (!secure || !token) return
    setWaking(true)
    setWakeMsg(null)
    try {
      const res = await fetch('/api/spock/wake', {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(pin ? { pin } : {}),
      })
      const data = await readJson(res)
      if (!mounted.current) return
      setNow(Date.now())
      if (res.ok && data.status === 'sent') setWakeMsg({ ok: true, text: 'Sent' })
      else if (res.status === 503) setWakeMsg({ ok: false, text: 'Wake is not configured on the server' })
      else if (res.status === 500 && data.error === 'steps_missing_pin') setWakeMsg({ ok: false, text: 'Configured steps contain no $PIN text step' })
      else setWakeMsg({ ok: false, text: commonError(res, data) ?? fallback(res, data) })
    } catch {
      if (mounted.current) setWakeMsg({ ok: false, text: 'Request failed' })
    } finally {
      if (mounted.current) setWaking(false)
    }
  }

  const startWsl = async () => {
    if (!secure || !token) return
    setStarting(true)
    setStartMsg(null)
    try {
      const res = await fetch('/api/spock/start-wsl', { method: 'POST', headers: authHeaders(token) })
      const data = await readJson(res)
      if (!mounted.current) return
      setNow(Date.now())
      if (res.ok && data.status === 'started') setStartMsg({ ok: true, text: 'Started' })
      else if (res.status === 409 || data.status === 'windows_down') setStartMsg({ ok: false, text: 'Windows is down' })
      else if (res.status === 502 || data.status === 'failed') setStartMsg({ ok: false, text: 'Start failed' })
      else if (res.status === 503) setStartMsg({ ok: false, text: 'Start WSL is not configured on the server' })
      else setStartMsg({ ok: false, text: commonError(res, data) ?? fallback(res, data) })
    } catch {
      if (mounted.current) setStartMsg({ ok: false, text: 'Request failed' })
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  // ESP types `wsl --shutdown` into Win+R, then the server runs StartWSL ~15 s later.
  const restartWsl = async () => {
    if (!secure || !token) return
    if (!window.confirm('Reset hung WSL on SPOCK? This runs wsl --shutdown (stops every WSL distro) via the ESP keyboard, then starts WSL again.')) return
    setRestarting(true)
    setRestartMsg(null)
    try {
      const res = await fetch('/api/spock/restart-wsl', { method: 'POST', headers: authHeaders(token) })
      const data = await readJson(res)
      if (!mounted.current) return
      setNow(Date.now())
      if (res.ok && data.status === 'restarting') setRestartMsg({ ok: true, text: 'Resetting: WSL should be back in about 30s' })
      else if (data.status === 'windows_down') setRestartMsg({ ok: false, text: 'Windows is down' })
      else if (data.status === 'screen_locked') setRestartMsg({ ok: false, text: 'Screen is locked: wake with PIN first' })
      else if (res.status === 502) setRestartMsg({ ok: false, text: 'Could not reach the ESP keyboard' })
      else if (res.status === 503) setRestartMsg({ ok: false, text: 'Reset WSL is not configured on the server' })
      else setRestartMsg({ ok: false, text: commonError(res, data) ?? fallback(res, data) })
    } catch {
      if (mounted.current) setRestartMsg({ ok: false, text: 'Request failed' })
    } finally {
      if (mounted.current) setRestarting(false)
    }
  }

  const reboot = async () => {
    if (!secure || !token) return
    if (!window.confirm(REBOOT_WARNING)) return
    setRebooting(true)
    setRebootMsg(null)
    try {
      const res = await fetch('/api/spock/reboot', { method: 'POST', headers: authHeaders(token) })
      const data = await readJson(res)
      if (!mounted.current) return
      setNow(Date.now())
      if (res.ok && data.status === 'rebooting') setRebootMsg({ ok: true, text: 'Rebooting. When Windows is back up: Wake SPOCK with the PIN, then Start WSL + panel.' })
      else if (data.status === 'windows_down') setRebootMsg({ ok: false, text: 'Windows is down' })
      else if (data.status === 'failed') setRebootMsg({ ok: false, text: 'Reboot not confirmed: watch the Windows row before trying again' })
      else if (data.status === 'not_configured') setRebootMsg({ ok: false, text: 'Reboot is not configured on the server' })
      else setRebootMsg({ ok: false, text: commonError(res, data) ?? fallback(res, data) })
    } catch {
      if (mounted.current) setRebootMsg({ ok: false, text: 'Request failed: watch the Windows row before trying again' })
    } finally {
      if (mounted.current) setRebooting(false)
    }
  }

  const wakeDisabled = !secure || !token || locked || waking
  // Windows unknown (no status yet) counts as not up.
  const startDisabled = !secure || !token || locked || starting || windows?.value !== true
  // Keystrokes need an unlocked screen; unknown lock state is allowed (server re-checks).
  const restartDisabled = !secure || !token || locked || restarting || windows?.value !== true || screenLock?.value === true
  const rebootDisabled = !secure || !token || locked || rebooting || windows?.value !== true

  const upDown = (s: Signal<boolean | null> | null) =>
    !s || s.value === null ? 'unknown' : `${s.value ? 'up' : 'down'} for ${secs(now - s.since)}`
  const screenText = !screenLock || screenLock.value === null
    ? 'unknown'
    : `${screenLock.value ? 'locked' : 'unlocked'} for ${secs(now - screenLock.since)}`

  const rows: [string, string, string][] = [
    ['windows', 'Windows', upDown(windows)],
    ['screen', 'Screen', screenText],
    ['wsl', 'WSL panel', upDown(wsl)],
  ]

  const msgClass = (ok: boolean) => ok ? 'text-[0.8rem] text-emerald' : 'text-[0.8rem] text-amber-400'

  return (
    <section>
      <div className="mb-4">
        <h2 className="font-display font-bold text-xl tracking-tight">Wake SPOCK</h2>
      </div>

      <div className="bg-surface border border-brd rounded-[10px] p-4 flex flex-col gap-3">
        <div className="form-row">
          <label className="form-label" htmlFor="wk-token">Wake token</label>
          <input
            id="wk-token"
            aria-label="Wake token"
            className="form-input"
            type="password"
            autoComplete="off"
            value={token}
            disabled={!secure}
            onChange={e => setToken(e.target.value)}
            onBlur={commitToken}
            onKeyDown={e => { if (e.key === 'Enter') commitToken() }}
            placeholder="SPOCK_WAKE_TOKEN (saved on this device)"
          />
        </div>
        <div className="form-row">
          <label className="form-label" htmlFor="wk-pin">PIN (optional)</label>
          <input
            id="wk-pin"
            aria-label="PIN"
            className="form-input"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            value={pin}
            disabled={!secure}
            onChange={e => setPin(e.target.value)}
            placeholder="Windows PIN (saved on this device)"
          />
        </div>
        {!secure && (
          <div className="text-[0.75rem] text-txt-3">
            Wake SPOCK needs the HTTPS (tailnet) URL
          </div>
        )}

        <dl className="font-mono text-[0.8rem] grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
          {rows.map(([id, label, text]) => (
            <div key={id} data-testid={`row-${id}`} className="contents">
              <dt className="text-txt-3">{label}</dt>
              <dd className="text-txt-2">{text}</dd>
            </div>
          ))}
        </dl>
        {statusError && <div className="text-[0.75rem] text-amber-400">{statusError}</div>}

        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => { void wake() }} disabled={wakeDisabled} className="btn-primary">Wake SPOCK</button>
          <button onClick={() => { void reboot() }} disabled={rebootDisabled} className="btn-ghost text-danger disabled:opacity-50 disabled:cursor-not-allowed">Reboot PC</button>
          <button onClick={() => { void startWsl() }} disabled={startDisabled} className="btn-ghost">Start WSL + panel</button>
          <button onClick={() => { void restartWsl() }} disabled={restartDisabled} className="btn-ghost">Reset hung WSL</button>
          {(token || pin) && (
            <button onClick={forget} className="btn-ghost">Forget token &amp; PIN</button>
          )}
        </div>

        {wakeMsg && <div className={msgClass(wakeMsg.ok)}>{wakeMsg.text}</div>}
        {startMsg && <div className={msgClass(startMsg.ok)}>{startMsg.text}</div>}
        {restartMsg && <div className={msgClass(restartMsg.ok)}>{restartMsg.text}</div>}
        {rebootMsg && <div className={msgClass(rebootMsg.ok)}>{rebootMsg.text}</div>}
        {locked && (
          <div className="text-[0.75rem] text-txt-3">
            All requests are locked for {countdown(lockout - now)} after failed token attempts.
          </div>
        )}
      </div>
    </section>
  )
}
