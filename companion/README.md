# Nuvio Companion Server (On-Demand)

Optional local media companion for **Nuvio Web** on macOS, Linux, and Windows.
Runs strictly on demand in your terminal — **no daemons, no startup entries, zero CPU/RAM when stopped**.

## One-time requirement

Install FFmpeg (includes `ffprobe`):

- **macOS:** `brew install ffmpeg`
- **Linux (Debian/Ubuntu):** `sudo apt install ffmpeg`
- **Linux (Fedora):** `sudo dnf install ffmpeg`
- **Linux (Arch):** `sudo pacman -S ffmpeg`
- **Windows:** `winget install Gyan.FFmpeg`

## Start on demand

- **macOS / Linux:** `./companion/start.sh` (or `bun run companion/server.ts`)
- **Windows (PowerShell):** `.\companion\start.ps1` (or `bun run companion/server.ts`)

Open the terminal link on the same trusted network or enter the 8-digit code in **Settings → Streaming Server** and select **Test Connection**. The code expires after 10 minutes or 10 attempts. Restart the server for a new code. Paired browsers reconnect using a per-user key in `~/.nuvio-companion/pairing-key`. To revoke all devices, stop the server and delete that file. Set `NUVIO_COMPANION_EPHEMERAL=1` for session-only pairing. Treat pairing links as private. Plain HTTP should only be used on a trusted LAN.

## Stop & clean up (0% background usage)

Press `Ctrl + C` in the terminal or click **Kill & Stop Server** in **Settings → Streaming Server**.
Every active `ffmpeg` / `ffprobe` child process is terminated immediately.
