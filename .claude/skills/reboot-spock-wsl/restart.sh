#!/usr/bin/env bash
# Recover a hung spock-wsl: ESP keyboard runs `wsl --shutdown`, then SSH starts the StartWSL task.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"; cd "$REPO"
WIN=100.70.41.116; WSL=100.106.176.55
SSH_USER=$(sed -n 's/^SPOCK_SSH_USER="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' config/agent.conf)
[ -n "$SSH_USER" ] || { echo "SPOCK_SSH_USER not set in config/agent.conf"; exit 2; }
SSH=(ssh -i data/spock-ssh-key -p 2222 -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=data/spock-ssh-known-hosts "$SSH_USER@$WIN")
up() { timeout 4 bash -c "</dev/tcp/$WSL/3010" 2>/dev/null; }

if up; then echo "spock-wsl already up"; exit 0; fi
state=$(timeout 20 "${SSH[@]}" lock-state) || { echo "Windows host unreachable over SSH: ESP/WSL steps cannot help"; exit 2; }
echo "Windows: $state"
if [ "$state" != "unlocked" ]; then echo "Windows is locked: wake with PIN first (panel Wake button), then rerun"; exit 3; fi

node .claude/skills/reboot-spock-wsl/esp-type.cjs "wsl --shutdown" || exit 4
sleep 15
timeout 60 "${SSH[@]}" start-wsl; echo "start-wsl exit=$?"
for i in $(seq 1 15); do sleep 10; up && { echo "spock-wsl UP after ~$((i*10))s"; exit 0; }; done
echo "spock-wsl still down after 2.5 min"; exit 1
