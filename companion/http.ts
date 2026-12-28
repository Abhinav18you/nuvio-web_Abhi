import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 64 * 1024;
export function writeJson(
	res: ServerResponse,
	status: number,
	body: unknown,
	headers: Record<string, string>,
): void {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		...headers,
		"content-type": "application/json; charset=utf-8",
		"cache-control": "no-store",
	});
	res.end(payload);
}

export function readJsonBody(
	req: IncomingMessage,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.byteLength;
			if (size > MAX_BODY_BYTES) {
				req.destroy();
				reject(new Error("Request body too large"));
				return;
			}
			chunks.push(chunk);
		});
		req.once("error", reject);
		req.once("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				const parsed = raw ? JSON.parse(raw) : {};
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					reject(new Error("JSON body must be an object"));
					return;
				}
				resolve(parsed as Record<string, unknown>);
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
	});
}
