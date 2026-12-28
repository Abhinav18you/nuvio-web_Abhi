import type { CompanionOs } from "./types.ts";

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function osLabel(os: CompanionOs): string {
	if (os === "macos") {
		return "macOS";
	}
	if (os === "windows") {
		return "Windows";
	}
	return "Linux";
}

export interface LandingPageInput {
	os: CompanionOs;
	ffmpeg: boolean;
	ffprobe: boolean;
	activeJobs: number;
	version: string;
	companionUrl: string;
	webUrl: string;
	error?: string | null;
}

/**
 * Friendly HTML landing page served on `GET /` (never exposes the pairing
 * token). Lets any device on the LAN confirm the companion is online and
 * 1-tap redirect straight into Nuvio Web with its pairing token.
 */
export function renderLandingPage(input: LandingPageInput): string {
	const errorHtml = input.error
		? `<div class="error">${escapeHtml(input.error)}</div>`
		: "";
	const ffmpegBadge = input.ffmpeg
		? `<span class="badge ok">FFmpeg OK</span>`
		: `<span class="badge bad">FFmpeg Missing</span>`;
	const ffprobeBadge = input.ffprobe
		? `<span class="badge ok">FFprobe OK</span>`
		: `<span class="badge bad">FFprobe Missing</span>`;

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Nuvio Companion Server</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100svh; display: grid; place-items: center; padding: 24px;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: radial-gradient(circle at top, #172554 0%, #09090b 60%);
    color: #f4f4f5;
  }
  .card {
    width: 100%; max-width: 440px; padding: 28px; border-radius: 20px;
    background: rgba(24, 24, 27, 0.85); border: 1px solid rgba(255,255,255,0.12);
    box-shadow: 0 24px 60px rgba(0,0,0,0.45); backdrop-filter: blur(18px);
  }
  .title { display: flex; align-items: center; gap: 10px; font-size: 20px; font-weight: 700; margin: 0 0 6px; }
  .dot { width: 10px; height: 10px; border-radius: 999px; background: #10b981; box-shadow: 0 0 12px #10b981; }
  .sub { margin: 0 0 18px; color: #a1a1aa; font-size: 13px; line-height: 1.5; }
  .badges { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
  .badge { font-size: 12px; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.12); }
  .badge.ok { background: rgba(16,185,129,0.15); border-color: rgba(16,185,129,0.4); color: #6ee7b7; }
  .badge.bad { background: rgba(239,68,68,0.15); border-color: rgba(239,68,68,0.4); color: #fca5a5; }
  label { display: block; font-size: 12px; font-weight: 600; color: #d4d4d8; margin: 14px 0 6px; }
  input {
    width: 100%; padding: 11px 12px; border-radius: 12px; font-size: 14px;
    font-family: ui-monospace, SFMono-Regular, monospace;
    background: #09090b; color: #f4f4f5; border: 1px solid rgba(255,255,255,0.16);
  }
  input:focus { outline: 2px solid #3b82f6; border-color: transparent; }
  button {
    margin-top: 16px; width: 100%; padding: 12px 16px; border: 0; border-radius: 12px;
    background: #2563eb; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: #1d4ed8; }
  .meta { margin-top: 16px; padding-top: 14px; border-top: 1px solid rgba(255,255,255,0.1); font-size: 12px; color: #a1a1aa; line-height: 1.6; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; color: #e4e4e7; }
  .error {
    margin-bottom: 14px; padding: 10px 12px; border-radius: 12px; font-size: 13px;
    background: rgba(239,68,68,0.15); border: 1px solid rgba(239,68,68,0.4); color: #fecaca;
  }
</style>
</head>
<body>
  <main class="card">
    <h1 class="title"><span class="dot"></span> Nuvio Companion Online</h1>
    <p class="sub">This server is running and reachable from this device. Paste the 8-digit pairing code from your computer's terminal to connect Nuvio Web in one tap.</p>
    <div class="badges">
      <span class="badge">${escapeHtml(osLabel(input.os))}</span>
      ${ffmpegBadge}
      ${ffprobeBadge}
      <span class="badge">${escapeHtml(String(input.activeJobs))} active jobs</span>
      <span class="badge">v${escapeHtml(input.version)}</span>
    </div>
    ${errorHtml}
    <form method="GET" action="/pair">
      <label for="token">Pairing code</label>
      <input id="token" name="token" type="password" required autocomplete="off" placeholder="Enter code from terminal" />
      <label for="web">Nuvio Web URL</label>
      <input id="web" name="web" type="url" value="${escapeHtml(input.webUrl)}" required />
      <button type="submit">Connect Nuvio Web</button>
    </form>
    <div class="meta">
      Server URL: <code>${escapeHtml(input.companionUrl)}</code><br />
      Tip: Open the <strong>Pair Link</strong> printed in your terminal to skip typing the token completely.
    </div>
  </main>
</body>
</html>`;
}
