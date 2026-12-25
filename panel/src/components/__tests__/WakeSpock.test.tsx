import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { WakeSpock, resetWakeStore } from '../WakeSpock'

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

type Reply = Response | Promise<Response>
type Handler = (init: RequestInit) => Reply

const UP = { windows: true, wsl: true, locked: false, at: 0 }
const WIN_DOWN = { windows: false, wsl: false, locked: null, at: 0 }

// Routes fetch by URL; status defaults to everything up so polling never hits the network.
function mockApi(handlers: Partial<Record<'status' | 'wake' | 'start' | 'restart' | 'reboot', Handler>> = {}) {
  const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
    if (url === '/api/spock/status') return Promise.resolve(handlers.status ? handlers.status(init) : jsonResponse(200, UP))
    if (url === '/api/spock/wake') return Promise.resolve(handlers.wake ? handlers.wake(init) : jsonResponse(200, { status: 'sent' }))
    if (url === '/api/spock/start-wsl') return Promise.resolve(handlers.start ? handlers.start(init) : jsonResponse(200, { status: 'started' }))
    if (url === '/api/spock/restart-wsl') return Promise.resolve(handlers.restart ? handlers.restart(init) : jsonResponse(202, { status: 'restarting' }))
    if (url === '/api/spock/reboot') return Promise.resolve(handlers.reboot ? handlers.reboot(init) : jsonResponse(200, { status: 'rebooting' }))
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const calls = (m: ReturnType<typeof mockApi>, url: string) =>
  m.mock.calls.filter(c => c[0] === url) as unknown as [string, RequestInit][]

function setVisibility(v: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { value: v, configurable: true })
  document.dispatchEvent(new Event('visibilitychange'))
}

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement

describe('WakeSpock', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetWakeStore()
    localStorage.clear()
    Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true })
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    mockApi()
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('renders button and a masked numeric PIN field', () => {
    render(<WakeSpock />)
    expect(button(/wake spock/i)).toBeTruthy()
    const pin = screen.getByLabelText('PIN')
    expect(pin.getAttribute('type')).toBe('password')
    expect(pin.getAttribute('inputmode')).toBe('numeric')
    expect(pin.getAttribute('autocomplete')).toBe('off')
  })

  it('polls status every second while visible', async () => {
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await tick(1000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
    await tick(1000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(3)
    for (const [, init] of calls(fetchMock, '/api/spock/status')) {
      expect(init.method ?? 'GET').toBe('GET')
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    }
  })

  it('does not poll without a token', async () => {
    const fetchMock = mockApi()
    render(<WakeSpock />)
    await tick(3000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not stack status requests when one takes longer than a second', async () => {
    let resolve!: (r: Response) => void
    const fetchMock = mockApi({ status: () => new Promise<Response>(r => { resolve = r }) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(3500)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await act(async () => { resolve(jsonResponse(200, UP)) })
    await tick(1000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
  })

  it('stops polling when hidden and resumes when visible', async () => {
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(1000)
    const before = calls(fetchMock, '/api/spock/status').length
    act(() => setVisibility('hidden'))
    await tick(5000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(before)
    act(() => setVisibility('visible'))
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(before + 1)
    await tick(1000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(before + 2)
  })

  it('renders Windows, Screen and WSL panel rows', async () => {
    let body: unknown = { windows: true, wsl: false, locked: true, at: 0 }
    mockApi({ status: () => jsonResponse(200, body) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    const row = (id: string) => screen.getByTestId(`row-${id}`).textContent ?? ''
    expect(row('windows')).toMatch(/Windows.*up.*for 0s/)
    expect(row('screen')).toMatch(/Screen.*locked/)
    expect(row('screen')).not.toMatch(/unlocked/)
    expect(row('wsl')).toMatch(/WSL panel.*down.*for 0s/)

    await tick(3000)
    expect(row('windows')).toMatch(/up.*for 3s/)

    body = { windows: true, wsl: true, locked: false, at: 0 }
    await tick(1000)
    expect(row('windows')).toMatch(/up.*for 4s/)
    expect(row('wsl')).toMatch(/up.*for 0s/)
    expect(row('screen')).toMatch(/unlocked/)

    body = WIN_DOWN
    await tick(1000)
    expect(row('windows')).toMatch(/down.*for 0s/)
    expect(row('screen')).toMatch(/unknown/)
  })

  it('stops polling on 401 until the token changes', async () => {
    const fetchMock = mockApi({ status: init =>
      (init.headers as Record<string, string>).Authorization === 'Bearer good'
        ? jsonResponse(200, UP)
        : jsonResponse(401, { error: 'Unauthorized' }) })
    localStorage.setItem('spockWakeToken', 'bad')
    render(<WakeSpock />)
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await tick(5000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    expect(screen.getByText(/token rejected/i)).toBeTruthy()

    fill('Wake token', 'good')
    // a typed token is only used once the field is left
    await tick(3000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    fireEvent.blur(screen.getByLabelText('Wake token'))
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
    await tick(1000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(3)
    expect(screen.queryByText(/token rejected/i)).toBeNull()
  })

  it('typing a token char by char does not send a request per keystroke', async () => {
    const fetchMock = mockApi()
    render(<WakeSpock />)
    await tick(0)
    const full = 'abcdefgh'
    // a slow typer: pauses longer than a second between characters; each char comes with a
    // keydown, so committing on any key (not only Enter) would send a request here
    for (let i = 1; i <= full.length; i++) {
      fireEvent.keyDown(screen.getByLabelText('Wake token'), { key: full[i - 1] })
      fill('Wake token', full.slice(0, i))
      await tick(1500)
    }
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(0)
    fireEvent.blur(screen.getByLabelText('Wake token'))
    await tick(0)
    const sent = calls(fetchMock, '/api/spock/status')
    expect(sent).toHaveLength(1)
    expect((sent[0][1].headers as Record<string, string>).Authorization).toBe('Bearer abcdefgh')
  })

  it('Enter in the token field starts polling', async () => {
    const fetchMock = mockApi()
    render(<WakeSpock />)
    fill('Wake token', 'tok')
    await tick(3000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(0)
    fireEvent.keyDown(screen.getByLabelText('Wake token'), { key: 'Enter' })
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await tick(1000)
    const sent = calls(fetchMock, '/api/spock/status')
    expect(sent).toHaveLength(2)
    for (const [, init] of sent) expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
  })

  it('clearing the token stops polling at once', async () => {
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    const first = render(<WakeSpock />)
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    // emptying the field, without leaving it
    fill('Wake token', '')
    await tick(3000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    first.unmount()

    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
    fireEvent.click(button(/forget/i))
    await tick(3000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
  })

  it('clears the status timeout once the response arrives', async () => {
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    const base = vi.getTimerCount()
    await tick(20_000)
    // answered requests leave no 5 s timeout behind, so pending timers do not pile up
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base)
    expect(calls(fetchMock, '/api/spock/status').length).toBeGreaterThanOrEqual(20)
    expect(screen.queryByText('Status request timed out')).toBeNull()
  })

  it('clears the status lockout text when the countdown ends', async () => {
    let locked = true
    mockApi({ status: () => locked
      ? jsonResponse(429, { status: 'locked_out', error: 'Too many failed attempts', retryAfterMs: 10000 })
      // after the lockout the status request never answers, so only the countdown end can clear the text
      : new Promise<Response>(() => {}) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(screen.getByText(/locked out/i)).toBeTruthy()
    locked = false
    await tick(10_500)
    expect(screen.queryByText(/requests are locked for/i)).toBeNull()
    expect(screen.queryByText(/locked out/i)).toBeNull()
  })

  it('aborts a status request that hangs and keeps polling', async () => {
    let hang = true
    const fetchMock = mockApi({ status: () => (hang ? new Promise<Response>(() => {}) : jsonResponse(200, UP)) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(4900)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await tick(100)
    // the hung request was dropped and the next poll went out
    expect(screen.getByText('Status request timed out')).toBeTruthy()
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
    hang = false
    await tick(6000)
    expect(calls(fetchMock, '/api/spock/status').length).toBeGreaterThanOrEqual(3)
    expect(screen.queryByText('Status request timed out')).toBeNull()
    expect(screen.getByTestId('row-windows').textContent).toMatch(/up/)
  })

  it('stops polling on a 429 lockout until the countdown ends', async () => {
    let locked = true
    const fetchMock = mockApi({ status: () => locked
      ? jsonResponse(429, { status: 'locked_out', error: 'Too many failed attempts', retryAfterMs: 10000 })
      : jsonResponse(200, UP) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(screen.getByText(/requests are locked for 10s/i)).toBeTruthy()
    expect(button(/wake spock/i).disabled).toBe(true)
    locked = false
    await tick(5000)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(1)
    await tick(5500)
    expect(calls(fetchMock, '/api/spock/status')).toHaveLength(2)
    expect(screen.queryByText(/requests are locked for/i)).toBeNull()
    expect(button(/wake spock/i).disabled).toBe(false)
  })

  it('wake posts pin without force and shows Sent', async () => {
    const fetchMock = mockApi()
    render(<WakeSpock />)
    fill('Wake token', 'tok')
    fill('PIN', '1234')
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    const [[url, init]] = calls(fetchMock, '/api/spock/wake')
    expect(url).toBe('/api/spock/wake')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body as string)).toEqual({ pin: '1234' })
    expect(screen.getByText('Sent')).toBeTruthy()
  })

  it('wake shows the server error text', async () => {
    mockApi({ wake: () => jsonResponse(502, { status: 'not_sent', message: 'frame not sent' }) })
    render(<WakeSpock />)
    fill('Wake token', 'tok')
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    expect(screen.getByText(/frame not sent/)).toBeTruthy()
  })

  it('shows a specific message for 503', async () => {
    mockApi({ wake: () => jsonResponse(503, { status: 'not_configured' }) })
    render(<WakeSpock />)
    fill('Wake token', 'tok')
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    expect(screen.getByText('Wake is not configured on the server')).toBeTruthy()
  })

  it('auth lockout from a wake blocks wake and start for retryAfterMs', async () => {
    mockApi({ wake: () => jsonResponse(429, { status: 'locked_out', error: 'Too many failed attempts', retryAfterMs: 45000 }) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    expect(button(/wake spock/i).disabled).toBe(true)
    expect(button(/start wsl/i).disabled).toBe(true)
    expect(screen.getByText(/requests are locked for 45s/i)).toBeTruthy()
    expect(screen.getByText(/locked out/i)).toBeTruthy()
    await tick(46000)
    expect(button(/wake spock/i).disabled).toBe(false)
    expect(screen.queryByText(/requests are locked for/i)).toBeNull()
    // the stale lockout message is cleared when the countdown ends
    expect(screen.queryByText(/locked out/i)).toBeNull()
  })

  it('start button disabled while Windows is down', async () => {
    let resolve!: (r: Response) => void
    mockApi({ status: () => new Promise<Response>(r => { resolve = r }) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    // no status yet: Windows unknown
    expect(button(/start wsl/i).disabled).toBe(true)
    await act(async () => { resolve(jsonResponse(200, WIN_DOWN)) })
    expect(button(/start wsl/i).disabled).toBe(true)
    expect(button(/wake spock/i).disabled).toBe(false)
  })

  it('start button posts start-wsl and shows Started', async () => {
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(button(/start wsl/i).disabled).toBe(false)
    await act(async () => { fireEvent.click(button(/start wsl/i)) })
    const [[, init]] = calls(fetchMock, '/api/spock/start-wsl')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(screen.getByText('Started')).toBeTruthy()
  })

  it('start button shows windows_down, failed and not configured errors', async () => {
    let reply = jsonResponse(409, { status: 'windows_down' })
    mockApi({ start: () => reply })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    await act(async () => { fireEvent.click(button(/start wsl/i)) })
    expect(screen.getByText(/windows is down/i)).toBeTruthy()
    reply = jsonResponse(502, { status: 'failed' })
    await act(async () => { fireEvent.click(button(/start wsl/i)) })
    expect(screen.getByText(/start failed/i)).toBeTruthy()
    reply = jsonResponse(503, { status: 'not_configured' })
    await act(async () => { fireEvent.click(button(/start wsl/i)) })
    expect(screen.getByText(/not configured/i)).toBeTruthy()
  })

  it('reset hung WSL confirms, posts restart-wsl and shows progress', async () => {
    const fetchMock = mockApi()
    const confirm = vi.fn(() => true)
    vi.stubGlobal('confirm', confirm)
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(button(/reset hung wsl/i).disabled).toBe(false)
    await act(async () => { fireEvent.click(button(/reset hung wsl/i)) })
    expect(confirm).toHaveBeenCalledOnce()
    const [[, init]] = calls(fetchMock, '/api/spock/restart-wsl')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok')
    expect(screen.getByText(/resetting/i)).toBeTruthy()
  })

  it('reset hung WSL does nothing when the confirm is cancelled', async () => {
    const fetchMock = mockApi()
    vi.stubGlobal('confirm', vi.fn(() => false))
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    await act(async () => { fireEvent.click(button(/reset hung wsl/i)) })
    expect(calls(fetchMock, '/api/spock/restart-wsl')).toHaveLength(0)
  })

  it('reset hung WSL is disabled while the screen is locked or Windows is down', async () => {
    let status: { windows: boolean; wsl: boolean; locked: boolean | null; at: number } = { ...UP, locked: true }
    mockApi({ status: () => jsonResponse(200, status) })
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    expect(button(/reset hung wsl/i).disabled).toBe(true)
    status = WIN_DOWN
    await tick(1000)
    expect(button(/reset hung wsl/i).disabled).toBe(true)
    status = UP
    await tick(1000)
    expect(button(/reset hung wsl/i).disabled).toBe(false)
  })

  it('reset hung WSL shows server errors', async () => {
    let reply = jsonResponse(409, { status: 'screen_locked' })
    mockApi({ restart: () => reply })
    vi.stubGlobal('confirm', vi.fn(() => true))
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(0)
    await act(async () => { fireEvent.click(button(/reset hung wsl/i)) })
    expect(screen.getByText(/screen is locked/i)).toBeTruthy()
    reply = jsonResponse(502, { status: 'not_sent' })
    await act(async () => { fireEvent.click(button(/reset hung wsl/i)) })
    expect(screen.getByText(/esp keyboard/i)).toBeTruthy()
  })

  describe('Reboot PC', () => {
    const renderReady = async () => {
      localStorage.setItem('spockWakeToken', 'tok')
      render(<WakeSpock />)
      await tick(0)
    }
    const press = () => act(async () => { fireEvent.click(button(/reboot pc/i)) })

    it('follows the Wake SPOCK button', async () => {
      await renderReady()
      expect(button(/wake spock/i).nextElementSibling).toBe(button(/reboot pc/i))
    })

    it('asks first and sends nothing when declined', async () => {
      const fetchMock = mockApi()
      const confirm = vi.fn((_text: string) => false)
      vi.stubGlobal('confirm', confirm)
      await renderReady()
      await press()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(confirm.mock.calls[0][0]).toMatch(/unsaved work will be lost/i)
      expect(calls(fetchMock, '/api/spock/reboot')).toHaveLength(0)
    })

    it('posts after confirm and shows the next steps', async () => {
      const fetchMock = mockApi()
      vi.stubGlobal('confirm', () => true)
      await renderReady()
      await press()
      const sent = calls(fetchMock, '/api/spock/reboot')
      expect(sent).toHaveLength(1)
      expect(sent[0][1].method).toBe('POST')
      expect((sent[0][1].headers as Record<string, string>).Authorization).toBe('Bearer tok')
      expect(screen.getByText(/rebooting.*wake spock.*start wsl/i)).toBeTruthy()
    })

    it('is disabled without a token and while Windows is down', async () => {
      render(<WakeSpock />)
      expect(button(/reboot pc/i).disabled).toBe(true)
      cleanup()
      mockApi({ status: () => jsonResponse(200, WIN_DOWN) })
      await renderReady()
      expect(button(/reboot pc/i).disabled).toBe(true)
    })

    it('stays enabled while the screen is locked', async () => {
      mockApi({ status: () => jsonResponse(200, { ...UP, locked: true }) })
      await renderReady()
      expect(button(/reboot pc/i).disabled).toBe(false)
    })

    it('shows errors', async () => {
      let reply = jsonResponse(409, { status: 'windows_down' })
      mockApi({ reboot: () => reply })
      vi.stubGlobal('confirm', () => true)
      await renderReady()
      await press()
      expect(screen.getByText(/windows is down/i)).toBeTruthy()
      reply = jsonResponse(502, { status: 'failed' })
      await press()
      expect(screen.getByText(/reboot not confirmed/i)).toBeTruthy()
      reply = jsonResponse(503, { status: 'not_configured' })
      await press()
      expect(screen.getByText(/reboot is not configured/i)).toBeTruthy()
    })
  })

  it('no cancel, send anyway or cooldown UI', async () => {
    // keep the wake pending so any in-flight UI (timer, cancel) would be visible
    mockApi({ wake: () => new Promise<Response>(() => {}) })
    localStorage.setItem('spockWakeToken', 'tok')
    localStorage.setItem('spockWakePin', '1234')
    render(<WakeSpock />)
    await tick(0)
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    await tick(3000)
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /send anyway/i })).toBeNull()
    expect(screen.queryByText(/waking/i)).toBeNull()
    expect(screen.queryByText(/cooldown|PIN wakes are locked|retry in/i)).toBeNull()
  })

  it('cleans up polling and the visibility listener on unmount', async () => {
    const fetchMock = mockApi()
    const remove = vi.spyOn(document, 'removeEventListener')
    localStorage.setItem('spockWakeToken', 'tok')
    const view = render(<WakeSpock />)
    await tick(0)
    view.unmount()
    const n = fetchMock.mock.calls.length
    await tick(5000)
    expect(fetchMock.mock.calls.length).toBe(n)
    expect(remove.mock.calls.some(c => c[0] === 'visibilitychange')).toBe(true)
    remove.mockRestore()
  })

  it('disables the whole wake form outside a secure context', async () => {
    Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true })
    const fetchMock = mockApi()
    localStorage.setItem('spockWakeToken', 'tok')
    render(<WakeSpock />)
    await tick(2000)
    expect(fetchMock).not.toHaveBeenCalled()
    expect((screen.getByLabelText('PIN') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Wake token') as HTMLInputElement).disabled).toBe(true)
    expect(button(/wake spock/i).disabled).toBe(true)
    expect(button(/start wsl/i).disabled).toBe(true)
    expect(screen.getByText('Wake SPOCK needs the HTTPS (tailnet) URL')).toBeTruthy()
  })

  it('never leaks PIN or token to console, cookie or URL', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}))
    const cookie = document.cookie
    const href = location.href
    mockApi({ wake: () => jsonResponse(500, { error: 'boom' }), status: () => jsonResponse(500, { error: 'boom' }) })
    render(<WakeSpock />)
    fill('Wake token', 'secret-token-xyz')
    fill('PIN', '987654')
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    await tick(2000)
    const logged = JSON.stringify(spies.flatMap(s => s.mock.calls))
    expect(logged).not.toContain('987654')
    expect(logged).not.toContain('secret-token-xyz')
    expect(document.cookie).toBe(cookie)
    expect(location.href).toBe(href)
    expect(location.hash).toBe('')
    spies.forEach(s => s.mockRestore())
  })

  it('remembers token and PIN in localStorage across remounts', async () => {
    const first = render(<WakeSpock />)
    fill('Wake token', 'tok')
    fill('PIN', '1234')
    await act(async () => { fireEvent.click(button(/wake spock/i)) })
    expect((screen.getByLabelText('PIN') as HTMLInputElement).value).toBe('1234')
    first.unmount()
    render(<WakeSpock />)
    expect((screen.getByLabelText('Wake token') as HTMLInputElement).value).toBe('tok')
    expect((screen.getByLabelText('PIN') as HTMLInputElement).value).toBe('1234')
  })

  it('forget clears saved token and PIN', () => {
    localStorage.setItem('spockWakeToken', 'tok')
    localStorage.setItem('spockWakePin', '1234')
    render(<WakeSpock />)
    fireEvent.click(button(/forget/i))
    expect(localStorage.getItem('spockWakeToken')).toBeNull()
    expect(localStorage.getItem('spockWakePin')).toBeNull()
    expect((screen.getByLabelText('Wake token') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('PIN') as HTMLInputElement).value).toBe('')
  })
})
