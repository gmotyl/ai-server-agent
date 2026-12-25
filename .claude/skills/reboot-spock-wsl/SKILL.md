---
name: reboot-spock-wsl
description: Recover spock-wsl (SPOCK panel / WSL on the spock Windows PC) when it is down or missing from Tailscale. Restarts WSL remotely via the ESP32 HID keyboard (`wsl --shutdown`) plus the StartWSL task over SSH; a full Windows reboot is a confirmed last resort.
---

# Restart spock-wsl

How it fits together:
- Windows host: `100.70.41.116`. SSH runs on port 2222 as `SPOCK_SSH_USER` with `data/spock-ssh-key`. The key is limited to the fixed verbs in `docs/spock-ctl.ps1`; besides `start-wsl` and `lock-state` these include `restart-wsl` (works on a locked screen) and `reboot`.
- spock-wsl: `100.106.176.55`, panel on port `3010`. If WSL is down, this whole address drops out of Tailscale.
- ESP32 waker: a USB keyboard on spock, reached by UDP frames (`panel/spock-wake.cjs`, `FRAME_KEY` / `ESP_IP` in `config/agent.conf`, counter `data/spock-wake-counter`). It can press Win+R and type commands, but only while Windows is **unlocked**.

## Steps

From a browser: the panel's **Wake SPOCK → Reset hung WSL** button (`POST /api/spock/restart-wsl`) does the same thing as `restart.sh`.

From this agent:


1. Run `.claude/skills/reboot-spock-wsl/restart.sh`. It:
   - exits right away if port 3010 already answers
   - checks `lock-state` over SSH. Exit 2 means the Windows host is unreachable. Exit 3 means it's locked: wake it with the PIN first, then run it again.
   - uses the ESP to press Win+R, type `wsl --shutdown` and press Enter, waits 15 s, then runs `start-wsl`
   - checks port 3010 for up to 2.5 min. Exit 0 means it's up.
2. Confirm it's up with `curl -s -o /dev/null -w '%{http_code}' http://100.106.176.55:3010/`, which should print 200.

Running only `start-wsl` does nothing when WSL is hung. `wsl --shutdown` has to run first.

## Last resort: reboot Windows

Do this only if the steps above fail, and **ask the user first**. It force-closes all apps on spock:

    the panel's **Reboot PC** button, or the `reboot` verb over the same SSH call as in `restart.sh`

After the reboot, Windows comes back at the lock screen. Wake it with the PIN (panel Wake button), then run `restart.sh` again.

## Notes
- `esp-type.cjs "<cmd>"` types any command into Win+R. It can't see the screen, so a fullscreen app or a UAC prompt can take the keystrokes.
- Always use the shared counter file so the ESP doesn't reject frames as replays.
