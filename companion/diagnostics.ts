// FFmpeg can quote the entire signed input URL or request headers. Only
// forward diagnostic lines, never request data, to the terminal or browser.
export function mediaDetail(raw: string): string {
	return raw
		.split(/[\r\n]+/)
		.filter(
			(line) =>
				!/authorization|cookie|bearer|token|password|api[-_]?key|headers?\s*:/i.test(
					line,
				),
		)
		.map((line) =>
			line
				.replace(/(?:https?|file|ftp)(?::|%3a)\S+/gi, "[source]")
				.replace(/\S*[?&]\S+=\S*/g, "[redacted]")
				.replace(/\[\w+ @ 0x[\da-f]+\]\s*/gi, "")
				.trim(),
		)
		.filter(Boolean)
		.slice(-6)
		.join(" · ")
		.slice(0, 420);
}
