import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { verifyToken } from "./security.ts";

/** Only the on-demand CLI remembers pairings. Nothing is stored in the repo. */
export function savedPairingToken(
	directory = path.join(homedir(), ".nuvio-companion"),
): string {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const file = path.join(directory, "pairing-key");
	try {
		writeFileSync(file, randomBytes(32).toString("hex"), {
			flag: "wx",
			mode: 0o600,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			throw error;
		}
	}
	const token = readFileSync(file, "utf8").trim();
	if (!/^[a-f0-9]{64}$/.test(token)) {
		throw new Error("Invalid companion pairing-key file");
	}
	return token;
}

export function pairingWindow() {
	const code = randomInt(10_000_000, 100_000_000).toString();
	const until = Date.now() + 10 * 60_000;
	let attempts = 10;
	const invitations = new Map<string, number>();
	return {
		code,
		invite() {
			const key = randomBytes(16).toString("hex");
			if (invitations.size >= 16) {
				const oldest = invitations.keys().next().value;
				if (oldest) {
					invitations.delete(oldest);
				}
			}
			invitations.set(key, Date.now() + 600_000);
			return key;
		},
		accept(value: string | null) {
			if (value?.length === 32) {
				const expiry = invitations.get(value);
				invitations.delete(value);
				return expiry !== undefined && expiry > Date.now();
			}
			if (!value || Date.now() >= until || attempts <= 0) {
				return false;
			}
			attempts--;
			return verifyToken(value, code);
		},
	};
}
