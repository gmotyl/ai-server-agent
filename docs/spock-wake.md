# Wake SPOCK

The panel's **Wake SPOCK** tab wakes the Windows PC SPOCK through an ESP32 BLE keyboard,
optionally types the Windows PIN, shows SPOCK's live status and can start WSL + the SPOCK panel
or reboot the PC over SSH. It works only over HTTPS (the NAS's `tailscale serve` URL) or localhost; see
*HTTPS only*.

Code: `panel/spock-wake.cjs` (waker + HTTP handler), `panel/spock-status.cjs` (probes + SSH
client), wired in `panel/server.cjs`; UI in `panel/src/components/WakeSpock.tsx`.

## Routes

All routes share the same guards (token, allowed `Host`, same origin, HTTPS only, failed-token
lockout; see below). Each accepts one method; another method is 405, an unknown path under
`/api/spock/` is 404, and an empty `SPOCK_WAKE_TOKEN` makes every route answer 503.

| Route | Answers |
|---|---|
| `POST /api/spock/wake` | `200 {"status":"sent"}`; `400` invalid JSON or invalid PIN; `413` body over 1024 bytes; `415` `Content-Type` not `application/json`; `500 steps_missing_pin` (PIN given, steps have no `$PIN`); `502 not_sent` (sealing or sending failed); `503 not_configured` |
| `GET /api/spock/status` | `200 {"windows":bool,"wsl":bool,"locked":true\|false\|null,"at":ms}` |
| `POST /api/spock/start-wsl` | `200 started`; `409 windows_down`; `502 failed`; `503 not_configured` |
| `POST /api/spock/restart-wsl` | `202 restarting`; `409 windows_down` / `screen_locked`; `502 not_sent`; `503 not_configured` |
| `POST /api/spock/reboot` | `200 rebooting`; `409 windows_down`; `502 failed`; `503 not_configured` |

### Wake (send-and-forget)

`POST /api/spock/wake` with Bearer `SPOCK_WAKE_TOKEN` and JSON body `{}` or `{"pin":"…"}`:

1. Check the config (`FRAME_KEY`, `ESP_IP`, valid steps); missing → `503 not_configured`.
2. Seal the step list into an AES-256-GCM frame (nonce = 4 zero bytes ‖ 8-byte BE counter) with
   the next counter and send it by UDP to `ESP_IP:ESP_PORT`.
3. Answer `sent`. The panel does not wait for Windows Hello, the screen or the WSL panel; watch
   the status rows instead.

With a PIN the waker plays **Space → 1.5 s pause → PIN → Enter**; without a PIN just **Space**.
Two quick presses send two frames; the counter keeps them ordered and the waker plays both.

### Status

`GET /api/spock/status` (no body). The UI polls it every second while the tab is visible. A
token typed into the tab starts polling once you leave the field or press Enter (a token saved on
the device applies at once), so typing never sends a failed attempt per pause.

| Field | How | Cache |
|---|---|---|
| `windows` | TCP connect to `SPOCK_WIN_PROBE`, 900 ms timeout | 1 s |
| `wsl` | `GET ${SPOCK_URL}/api/health`, 200 or 401 = up, 900 ms timeout; `false` when `SPOCK_URL` is empty | 1 s |
| `locked` | `ssh … lock-state` → `locked` / `unlocked`; only while `windows` is true | 5 s |

Each probe is single-flight, so many tabs cost one probe. A probe error is `false` / `null`, never
a 500. `locked` is `null` (unknown) when Windows is down, SSH is not configured, or the SSH call
fails or times out.

`locked` never blocks the status answer: it is served from the last known value while a refresh
runs in the background, at most once every 5 s counted from when the previous run finished (not
when it started). So it is `null` on the first poll after the panel starts or after Windows was
down, and shows the new value on a later poll. A run that started before Windows went down is
discarded, and a new run starts only once it settles, so after Windows returns `null` can last
until that older in-flight run ends (up to the 10 s SSH timeout) plus the fresh run.

### Start WSL + panel

`POST /api/spock/start-wsl` (body ignored): SSH not configured → `503 not_configured`; Windows
down (cached probe) → `409 windows_down`; otherwise `ssh … start-wsl` → `started` on exit 0,
`502 failed` otherwise. It does not wait for the WSL panel; the **WSL panel** row shows when it
is up.

### Reset hung WSL

`POST /api/spock/restart-wsl` (body ignored) handles a hung WSL VM, where `start-wsl` returns 0
but WSL never comes back (it drops out of Tailscale). It needs `FRAME_KEY`/`ESP_IP` and the prober.
Windows down → `409 windows_down`. Screen locked (`locked === true`) → `409 screen_locked`, because
the keystrokes would land on the lock screen. If the lock state is unknown, it goes ahead.
Otherwise the ESP types Win+R, `wsl --shutdown`, Enter (`WSL_SHUTDOWN_STEPS`: the text is fixed in
the server, never taken from the request). It answers `202 restarting` once the frame is sent, and
runs `start-wsl` 15 s later (its result is only logged). Frame send error → `502 not_sent`. The
panel button is **Reset hung WSL** and asks for confirmation first.

### Reboot PC

`POST /api/spock/reboot` (body ignored) runs `ssh … reboot`, a forced Windows restart after 5 s
(`shutdown /r /t 5 /f`): every program and WSL session is closed and unsaved work is lost. It works
on a locked screen. The button asks for confirmation first; the route itself does not. `rebooting`
means Windows accepted the restart; `502 failed` can also mean the SSH call timed out, so check the
**Windows** row before retrying. WSL does not start by itself afterwards: wake SPOCK with the PIN,
then press **Start WSL + panel**.

The verb needs the current `docs/spock-ctl.ps1` on SPOCK; an older copy rejects it (`502 failed`).

### SSH client

The panel runs the `ssh` binary (the Docker image installs `openssh-client`; a bare-metal
host needs `ssh` on `PATH`) via `execFile` (no shell) with `-i SPOCK_SSH_KEY -p SPOCK_SSH_PORT
-o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=yes
-o UserKnownHostsFile=SPOCK_SSH_KNOWN_HOSTS SPOCK_SSH_USER@SPOCK_SSH_HOST <verb>`, killed after
10 s. The verb is a constant (`lock-state`, `start-wsl` or `reboot`) chosen by the server, never user input.

## Configuration

Set in `config/agent.conf` (or the environment; the config file wins). In
`config/agent.conf.example` these lines are commented out so that `start.sh` sourcing a copied
example never overrides values set only in the environment: uncomment and fill the ones you
keep in the config file.

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `SPOCK_WAKE_TOKEN` | yes | — | Bearer token for all `/api/spock/*` routes. Empty: every route answers 503. |
| `SPOCK_ALLOWED_HOSTS` | yes | — | Comma-separated `Host` values allowed to call the routes. Empty: every call is **403** (fail-closed). |
| `FRAME_KEY` | wake | — | 64 hex chars, AES-256 key shared with the ESP32 firmware. |
| `ESP_IP` | wake | — | ESP32 waker IP. |
| `ESP_PORT` | no | `9` | ESP32 UDP port. Non-numeric or ≤ 0 falls back to the default. |
| `SPOCK_STEPS_JSON` | no | built-in | JSON step list for PIN wakes (see *Steps*). Invalid JSON/steps: wake reports `not_configured`. |
| `SPOCK_COUNTER_FILE` | no | `$AGENT_HOME/data/spock-wake-counter` | Last frame counter used (see *Counter*). Must be readable and writable; if not, nothing is sent. |
| `SPOCK_URL` | no | — | SPOCK's WSL panel base URL; feeds only the **WSL panel** status row (`/api/health`). Not needed for the wake. |
| `SPOCK_WIN_PROBE` | no | `100.70.41.116:445` | `host:port` probed by TCP connect for the **Windows** row. Invalid values fall back to the default. |
| `SPOCK_SSH_HOST` | no | host part of `SPOCK_WIN_PROBE` | SSH host on SPOCK (Windows OpenSSH). |
| `SPOCK_SSH_PORT` | no | `2222` | SSH port (22 is WSL's forward). |
| `SPOCK_SSH_USER` | SSH | — | Windows account that signs in on SPOCK and owns the `StartWSL` task; it gets the forced command. Empty: SSH off (`locked` is `null`, start-wsl 503). |
| `SPOCK_SSH_KEY` | no | `$AGENT_HOME/data/spock-ssh-key` | Path to the private ed25519 key (0600, never in git). |
| `SPOCK_SSH_KNOWN_HOSTS` | no | `$AGENT_HOME/data/spock-ssh-known-hosts` | Path to the pinned host key file (`StrictHostKeyChecking=yes`). |

The wake answers 503 when `FRAME_KEY` or `ESP_IP` is missing or the steps are invalid.
`SPOCK_URL` is not part of wake readiness.

**Removed** (ignored if still set): `SPOCK_WAKE_TIMEOUT_MS` and `SPOCK_PIN_COOLDOWN_MS`. The wake
no longer probes, polls for "awake" or applies a PIN cooldown; the `force` flag, **Send anyway**,
and the `busy`, `already_awake`, `awake`, `timeout` and `cooldown` results are gone too.

### `SPOCK_ALLOWED_HOSTS`

The `Host` header must match an entry exactly, or match it after dropping the port. List every
address the panel is opened from, e.g.:

```
SPOCK_ALLOWED_HOSTS="foundation1.tailXXXX.ts.net"
```

- the tailnet name served by `tailscale serve` (HTTPS, port 443 implied);
- the LAN address `192.168.10.155:3000` only if you reach the panel there through an HTTPS proxy
  (plain HTTP is refused, see below);
- `localhost:5173` when testing through the Vite dev server.

A missing entry gives **403 Forbidden**. Requests with an `Origin` header must also be same-origin.

### Steps

Each step is an object with **exactly one** of:

| Step | Wire op | Meaning |
|---|---|---|
| `{"key": n}` | `0x01 n` | tap HID usage `n` (0–255) |
| `{"gui": n}` | `0x04 n` | Win + HID usage `n` |
| `{"pause": ms}` | `0x02 hi lo` | wait 0–65535 ms |
| `{"text": "…"}` | `0x03 len …` | type ASCII (≤ 255 bytes); `"$PIN"` is replaced by the PIN |

A PIN-less wake always sends just Space. The default PIN flow is
`[{"key":44},{"pause":1500},{"text":"$PIN"},{"key":40}]` (Space, pause 1500, `$PIN`, Enter).
`SPOCK_STEPS_JSON` overrides it; custom steps without a `{"text":"$PIN"}` step refuse PIN wakes.

## HTTPS only

The wake token (and PIN) must never cross the LAN in cleartext, so every request needs an
`Origin` of `https://…` or a localhost origin (`http://localhost`, `127.0.0.1`, `[::1]`);
otherwise the route answers **403 `{"error":"https_required"}`**. A missing `Origin` is refused
for POST (scripts must send one). Browsers omit `Origin` on a same-origin GET, so
`GET /api/spock/status` without `Origin` is accepted only when it carries both
`Sec-Fetch-Site: same-origin` and a `Referer` whose origin passes the same check as `Origin`
would (`https://` or localhost, and the request's own `Host`); fetch metadata alone does not
prove the page was served over HTTPS. The panel sets no `Referrer-Policy`, so the browser default
sends the full URL on same-origin requests. The UI disables the whole form when the page is
not a secure context ("Wake SPOCK needs the HTTPS (tailnet) URL").

Serve the panel over HTTPS on the tailnet from the NAS:

```
tailscale serve --bg 3000
```

Then open `https://<nas>.<tailnet>.ts.net/` and add that hostname to `SPOCK_ALLOWED_HOSTS`.

## Rate limits

5 bad tokens from one IP (a streak resets after 60 s without failures) lock that IP out for
60 s: **429 `{"status":"locked_out","retryAfterMs":…}`** on every route. The UI counts down from
`retryAfterMs` and pauses status polling meanwhile; polling also stops on 401 until the token
changes, so a wrong token does not keep counting failures.

## Counter

The frame counter is the GCM nonce, so it must never repeat for a given `FRAME_KEY`. The
panel uses `max(Date.now(), last persisted + 1)` and writes it to `SPOCK_COUNTER_FILE`
before sending (temp file, fsync, rename, directory fsync), so restarts, crashes and clock steps
backwards do not reuse a nonce. A missing file is a fresh start; an unreadable file or one that
is not a plain non-negative integer blocks sending (`not_sent`, logged) until fixed.

**`FRAME_KEY` must have exactly one sender.** Two panels (or tools) sharing a key can produce
the same counter, which breaks AES-GCM. Give each sender its own key.

## SPOCK setup

One-time, manual setup on SPOCK (Windows) and foundation1 for the **Screen** row and **Start WSL
+ panel**. The wake itself needs only the ESP32 waker.

1. **OpenSSH Server.** Enable the *OpenSSH Server* optional feature (Settings → System →
   Optional features) and start the `sshd` service (startup type Automatic). Set `Port 2222` in
   `C:\ProgramData\ssh\sshd_config` (22 is WSL's forward). Add an inbound firewall rule for TCP
   2222 limited to the Tailscale interface only.
2. **Key.** On foundation1, generate an ed25519 key into `data/spock-ssh-key` (the
   `SPOCK_SSH_KEY` path), mode 0600, never committed:
   `ssh-keygen -t ed25519 -N "" -C panel-spock -f data/spock-ssh-key`. Put the **public** key
   (`data/spock-ssh-key.pub`) in `C:\ProgramData\ssh\administrators_authorized_keys` if the
   account is an administrator (Windows OpenSSH then ignores `~/.ssh/authorized_keys`), or in
   the user's `%USERPROFILE%\.ssh\authorized_keys` otherwise. sshd ignores
   `administrators_authorized_keys` unless only Administrators and SYSTEM can access it, so in an
   elevated prompt run:
   `icacls C:\ProgramData\ssh\administrators_authorized_keys /inheritance:r /grant Administrators:F /grant SYSTEM:F`.
3. **Forced command.** Add to `sshd_config` (at the end) and restart `sshd`:

   ```
   Match User <user>
       ForceCommand powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\spock\spock-ctl.ps1
       PermitTTY no
       AllowTcpForwarding no
   ```

   `-ExecutionPolicy Bypass` is required: the Windows client default policy (`Restricted`)
   refuses to run any `.ps1`. Set `SPOCK_SSH_USER=<user>` in `config/agent.conf`. `<user>` is
   the Windows account that signs in on SPOCK and owns the `StartWSL` task (WSL distributions
   are per user), not a separate service account.
4. **Script.** Copy [`docs/spock-ctl.ps1`](spock-ctl.ps1) to `C:\spock\spock-ctl.ps1`. It reads
   `$env:SSH_ORIGINAL_COMMAND`: `start-wsl` → `schtasks /run /tn StartWSL`; `lock-state` →
   `locked` if `LogonUI.exe` runs, else `unlocked`; anything else → exit 2 without running
   anything.
5. **Task.** Signed in as `<user>`, create task `StartWSL` in Task Scheduler whose action runs
   the existing WSL + panel shortcut command, with "Run only when user is logged on" (it runs
   in that user's session, where their WSL lives) and "Run with highest privileges" (no UAC
   prompt), and no trigger (it runs on demand only).
6. **Host key.** On foundation1, record SPOCK's host key into the `SPOCK_SSH_KNOWN_HOSTS` path.
   `<host>` must be exactly the host the panel connects to (`SPOCK_SSH_HOST`, default the host
   part of `SPOCK_WIN_PROBE`) and the port 2222, so the stored `[<host>]:2222` entry matches:
   `ssh-keyscan -t ed25519 -p 2222 <host> > data/spock-ssh-known-hosts`.
   `ssh-keyscan` does not authenticate the key, so verify it out of band before trusting it:
   at SPOCK's local console run
   `ssh-keygen -lf C:\ProgramData\ssh\ssh_host_ed25519_key.pub` and compare its `SHA256:…`
   fingerprint with `ssh-keygen -lf data/spock-ssh-known-hosts` on foundation1. If they differ,
   delete the file and stop. Alternatively, copy `ssh_host_ed25519_key.pub` from SPOCK over a
   channel you trust and write the line `[<host>]:2222 ssh-ed25519 AAAA…` into the file by hand.
   Then check it once with
   `ssh -i data/spock-ssh-key -p 2222 -o UserKnownHostsFile=data/spock-ssh-known-hosts <user>@<host> lock-state`.

`data/` is relative to `$AGENT_HOME`; if you set `SPOCK_SSH_KEY` / `SPOCK_SSH_KNOWN_HOSTS`
yourself, use absolute paths (the panel does not expand `$VAR`s in `agent.conf`). The token,
the frame key and the SSH key are referenced here only by their `agent.conf` keys or file
paths; never paste their values into docs or git.

## Known limitation: reachability is not Windows sign-in

**Windows** up means SPOCK answers a TCP connect on the probe port; it says nothing about the
screen. **WSL panel** up means SPOCK's panel answered `/api/health` with 200 or 401; WSL and the
panel can run before sign-in or in Modern Standby. The **Screen** row (`LogonUI.exe` over SSH) is
the sign-in signal: after a PIN wake, watch it turn "unlocked". It is unknown while Windows is
down or SSH is not set up.

## Saved token and PIN

The Wake SPOCK tab saves the wake token and the PIN in the browser's `localStorage` for the HTTPS origin, so the installed phone app wakes with one tap. "Forget token & PIN" clears both. Anyone who can open the panel in that browser can wake and unlock SPOCK, so rely on the phone's own lock screen.
