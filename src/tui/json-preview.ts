function describe(value: unknown): string {
	if (Array.isArray(value)) return `${value.length} item${value.length === 1 ? "" : "s"}`;
	if (value && typeof value === "object") {
		const size = Object.keys(value).length;
		return `${size} field${size === 1 ? "" : "s"}`;
	}
	return String(value);
}

/** Only summarize complete JSON. Never pass decoded terminal controls through to Pi. */
export function jsonPreview(text: string): string | undefined {
	if (text.length > 128_000 || !/^\s*[\[{]/.test(text)) return;
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return;
	}
	if (!value || typeof value !== "object") return;
	const rows = Array.isArray(value) ? value : [value];
	const lines = rows.slice(0, 3).map((row: unknown) => {
		if (!row || typeof row !== "object" || Array.isArray(row)) return describe(row);
		const fields = Object.entries(row);
		const parts = fields.slice(0, 4).map(([key, item]) => `${key}: ${describe(item)}`);
		if (fields.length > 4) parts.push(`+${fields.length - 4} more`);
		return parts.join(" · ") || "0 fields";
	});
	if (rows.length > 3) lines.push(`… ${rows.length - 3} more`);
	return lines.map(line => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")).join("\n") || "0 items";
}
