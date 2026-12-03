# Windows Host Stack Startup & Lifecycle

Authoritative startup and lifecycle ownership on the Windows host:

| Component | Authoritative Owner | Binding / Endpoint | Notes |
|---|---|---|---|
| **Ollama** | `Ollama.lnk` -> `ollama app.exe` | `[::]:11434` (firewall-restricted to host/Mac/WSL2) | Manages `ollama.exe serve`, GPU acceleration, rotating logs, and updates. Never spawn raw `ollama.exe serve` directly. |
| **Atlas Intelligence** | `LocalAI Atlas` scheduled task | `http://127.0.0.1:8765/health` | Runs from `C:\LocalAI\atlas` with `RestartCount=5`. Never launch a second copy on `0.0.0.0`. |
| **LocalAI Appliance** | Docker Compose (`local-ai-appliance`, `local-ai-https`) | `http://127.0.0.1:3080/healthz`, Caddy `:80/:443` | Managed by Docker Desktop (`LocalAI-DockerDesktop`) and `LocalAI Safe Deploy`. |
| **Startup Coordinator** | `Local AI Stack.lnk` -> `Start-LocalAI.ps1` | Bounded readiness & recovery | Waits for the independent `Ollama.lnk` and Atlas task at logon. Explicit coordinated `-RecoverOllama` uses the app launcher under a named mutex; Atlas recovery uses its scheduled task. |

## Installation & Traceability

Install or update the host startup script from a reviewed checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\host\windows-stack\Install-LocalAI-Startup.ps1
```

This copies `host/windows-stack/Start-LocalAI.ps1` to `C:\LocalAI\Start-LocalAI.ps1`, updates `Local AI Stack.lnk` in the user Startup folder, and records the source revision (only if the installed bytes match the Git blob), source verification state and SHA-256 hash in `C:\LocalAI\.deploy\startup-script.json`.

Normal logon never launches Ollama independently of its own shortcut. If that shortcut fails, startup returns an error. For manual recovery, after confirming logon is complete and workloads are released, run `Start-LocalAI.ps1 -RecoverOllama`. The recovery mutex serializes coordinator invocations; it cannot serialize an independently launched shortcut or other manual launcher. A LocalAI health failure also returns a nonzero exit. Treat `modified` or `unverified` installer provenance as not release-accepted.

## Regression Tests

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\Test-StartLocalAI.ps1
```

## Coordinated Cold-Boot & Recovery Acceptance Checklist

Execute only during a coordinated window when the Mac (`10.0.0.82`) is not running active inference:

1. **Cold Boot & Sign-In Startup Ordering**: Reboot Windows (`AutoAdminLogon` signs in user; `LocalAI Lock After Sign-in` locks after 2m). Verify `C:\LocalAI\logs\start-localai.log` shows `Ollama READY`, `Atlas READY`, `Local AI READY` with exit code `0`.
2. **Absence of Duplicate Processes**: Confirm exactly one `ollama app.exe` -> `ollama.exe serve` chain and one `LocalAI Atlas` `python.exe` (`--host 127.0.0.1 --port 8765`), and zero `0.0.0.0:8765` bindings.
3. **Ollama API Readiness & GPU Acceleration**: Verify `http://127.0.0.1:11434/api/version` and `/api/tags`, and confirm `CUDA0 NVIDIA GeForce GTX 1660 SUPER` in `$env:LOCALAPPDATA\Ollama\server.log`.
4. **Log Growth Check**: Confirm `0` `ollama exited` errors in `$env:LOCALAPPDATA\Ollama\app.log` and `0` `bind: Only one usage` errors in `server.log` across boot and after 3 repeated runs of `C:\LocalAI\Start-LocalAI.ps1`.
5. **Atlas & LocalAI Health**: Verify `http://127.0.0.1:8765/health`, `http://127.0.0.1:3080/healthz`, `http://127.0.0.1:3080/api/atlas/summary`, and Caddy HTTPS (`https://localhost/api/atlas/summary`, `https://10.0.0.81/api/atlas/summary`).
6. **Docker Startup**: Verify all `local-ai-*` containers report `healthy` in `docker ps`.
7. **Authorized Mac Connectivity**: From `10.0.0.82`, verify `http://10.0.0.81:11434/api/tags` succeeds and unauthorized LAN clients remain blocked by Windows Firewall (`Ollama - Mac and this PC only`).
8. **Scheduled-Task & Authoritative Recovery**: Stop `LocalAI Atlas` (`Stop-ScheduledTask`) and exit `ollama app.exe` (with empty GPU queue), run `C:\LocalAI\Start-LocalAI.ps1 -RecoverOllama` only after confirming logon and compute handoff, and confirm recovery via `ollama app.exe` and `Start-ScheduledTask -TaskName 'LocalAI Atlas'` with no duplicate processes.
