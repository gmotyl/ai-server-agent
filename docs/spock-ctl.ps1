# spock-ctl.ps1 - SSH forced command on SPOCK (reference copy; install as C:\spock\spock-ctl.ps1).
#
# sshd runs this script for every login of the panel's SSH user, via the Match block in
# C:\ProgramData\ssh\sshd_config:
#
#   Match User <user>
#       ForceCommand powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\spock\spock-ctl.ps1
#       PermitTTY no
#       AllowTcpForwarding no
#
# -ExecutionPolicy Bypass is required: the Windows client default (Restricted) runs no .ps1.
#
# OpenSSH puts the command the client asked for in $env:SSH_ORIGINAL_COMMAND. Only the
# verbs below are accepted, by exact match after trimming whitespace; the value is never interpolated into
# a command. Anything else (including an empty command) exits 2 without running anything.
#
#   start-wsl   run the StartWSL scheduled task (starts WSL + the SPOCK panel with highest
#               privileges, no UAC prompt); exit code is that of schtasks
#   lock-state  print "locked" if the lock screen (LogonUI.exe) runs, else "unlocked"; exit 0
#   restart-wsl-check  show WSL and panel state, change nothing
#   restart-wsl        wsl --shutdown, then StartWSL; closes every WSL session
#               (both run %USERPROFILE%\bin\repair-spock-wsl.ps1, kept outside this repo)
#   reboot      forced Windows restart after 5 s; unsaved work is lost

$ErrorActionPreference = 'Stop'

$verb = "$env:SSH_ORIGINAL_COMMAND".Trim()

switch -CaseSensitive -Exact ($verb) {
    'start-wsl' {
        # Fixed task name; the task itself holds the WSL + panel command line.
        & schtasks.exe /run /tn StartWSL | Out-Null
        exit $LASTEXITCODE
    }
    'lock-state' {
        # LogonUI.exe runs while the lock or sign-in screen is shown.
        if (Get-Process -Name LogonUI -ErrorAction SilentlyContinue) {
            Write-Output 'locked'
        } else {
            Write-Output 'unlocked'
        }
        exit 0
    }
    'restart-wsl-check' {
        & "$env:USERPROFILE\bin\repair-spock-wsl.ps1"
        exit $LASTEXITCODE
    }
    'restart-wsl' {
        & "$env:USERPROFILE\bin\repair-spock-wsl.ps1" -Yes
        exit $LASTEXITCODE
    }
    'reboot' {
        # The delay lets this SSH call return its exit code before Windows goes down.
        & shutdown.exe /r /t 5 /f
        exit $LASTEXITCODE
    }
    default {
        exit 2
    }
}
