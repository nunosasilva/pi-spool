import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	EPHEMERAL_INPUT_FRACTION_CAP,
	EPHEMERAL_OUTPUT_FRACTION_CAP,
	DEFAULT_EPHEMERAL_CHARS_PER_TOKEN,
	forceEphemeralHeader,
	normalizeCharsPerToken,
} from "./shared.ts";
import type { ToolCallsConfig } from "./types.ts";

export type { ToolCallsConfig } from "./types.ts";

/** Audit-safe header snapshot: keep header names and the mandatory ephemeral marker, redact other values. */
export function redactHeadersForAudit(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers ?? {})) {
		out[key] = key.toLowerCase() === "x-session-ephemeral" ? value : "[redacted]";
	}
	return out;
}

const CONFIG_FILE = "pi-spool.json";
const DB_DIR = "pi-spool";
const DB_FILE = "calls.sqlite";

function defaultAgentDir(): string {
	return join(homedir(), ".pi", "agent");
}

function defaults(agentDir: string): ToolCallsConfig {
	return {
		dbPath: join(agentDir, DB_DIR, DB_FILE),
		timeoutMs: 120000,
		maxBytesPerStream: 5 * 1024 * 1024,
		maxLinesPerStream: 50000,
		previewLines: 5,
		inlineLineThreshold: 1000,
		inlineByteThreshold: 8192,
		maxContextChars: 10 * 1024,
		maxQueryLines: 200,
		llmInputLines: 160,
		llmInputChars: 16000,
		ephemeralModel: undefined,
		ephemeralHeader: { "x-session-ephemeral": "1" },
		ephemeralMaxTokens: 2048,
		ephemeralInputFraction: 0.4,
		ephemeralOutputFraction: 0.25,
		ephemeralCharsPerToken: DEFAULT_EPHEMERAL_CHARS_PER_TOKEN,
		deleteEnabled: true,
		replaceBash: true,
	};
}

function parseNumber(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const n = Number(trimmed);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Timeout must be strictly positive; 0 or negative would disable or invert the kill timer. */
function parsePositiveNumber(value: unknown): number | undefined {
	const n = parseNumber(value);
	return n !== undefined && n > 0 ? n : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return undefined;
	const v = value.trim().toLowerCase();
	if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
	if (v === "0" || v === "false" || v === "no" || v === "off") return false;
	return undefined;
}

function parseString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed !== "" ? trimmed : undefined;
}

function parseHeader(value: unknown): Record<string, string> | undefined {
	let parsed: unknown = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(parsed)) {
		if (typeof v !== "string") return undefined;
		out[k] = v;
	}
	return out;
}

const NUMBER_KEYS = [
	"timeoutMs",
	"maxBytesPerStream",
	"maxLinesPerStream",
	"previewLines",
	"inlineLineThreshold",
	"inlineByteThreshold",
	"maxContextChars",
	"maxQueryLines",
	"llmInputLines",
	"llmInputChars",
	"ephemeralMaxTokens",
	"ephemeralInputFraction",
	"ephemeralOutputFraction",
	"ephemeralCharsPerToken",
] as const;
const BOOLEAN_KEYS = ["deleteEnabled", "replaceBash"] as const;

/** Apply one config file. */
function applyFile(config: ToolCallsConfig, path: string): void {
	if (!existsSync(path)) return;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
	const raw = parsed as Record<string, unknown>;
	const dbPath = parseString(raw.dbPath);
	if (dbPath !== undefined) config.dbPath = dbPath;
	const model = parseString(raw.ephemeralModel);
	if (model !== undefined) config.ephemeralModel = model;
	const header = parseHeader(raw.ephemeralHeader);
	if (header !== undefined) config.ephemeralHeader = header;
	for (const key of NUMBER_KEYS) {
		const n = key === "timeoutMs" ? parsePositiveNumber(raw[key]) : parseNumber(raw[key]);
		if (n !== undefined) config[key] = n;
	}
	for (const key of BOOLEAN_KEYS) {
		const b = parseBoolean(raw[key]);
		if (b !== undefined) config[key] = b;
	}
}

/** Apply env overrides. */
function applyEnv(config: ToolCallsConfig, env: NodeJS.ProcessEnv): void {
	const dbPath = parseString(env.PI_SPOOL_DB_PATH);
	if (dbPath !== undefined) config.dbPath = dbPath;
	const timeoutMs = parsePositiveNumber(env.PI_SPOOL_TIMEOUT_MS);
	if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
	const maxBytes = parseNumber(env.PI_SPOOL_MAX_BYTES);
	if (maxBytes !== undefined) config.maxBytesPerStream = maxBytes;
	const maxLines = parseNumber(env.PI_SPOOL_MAX_LINES);
	if (maxLines !== undefined) config.maxLinesPerStream = maxLines;
	const inlineLines = parseNumber(env.PI_SPOOL_INLINE_LINES);
	if (inlineLines !== undefined) config.inlineLineThreshold = inlineLines;
	const inlineBytes = parseNumber(env.PI_SPOOL_INLINE_BYTES);
	if (inlineBytes !== undefined) config.inlineByteThreshold = inlineBytes;
	const maxContextChars = parseNumber(env.PI_SPOOL_MAX_CONTEXT_CHARS);
	if (maxContextChars !== undefined) config.maxContextChars = maxContextChars;
	const model = parseString(env.PI_SPOOL_MODEL);
	if (model !== undefined) config.ephemeralModel = model;
	const header = parseHeader(env.PI_SPOOL_EPHEMERAL_HEADER);
	if (header !== undefined) config.ephemeralHeader = header;
	const deleteEnabled = parseBoolean(env.PI_SPOOL_DELETE_ENABLED);
	if (deleteEnabled !== undefined) config.deleteEnabled = deleteEnabled;
	const replaceBash = parseBoolean(env.PI_SPOOL_REPLACE_BASH);
	if (replaceBash !== undefined) config.replaceBash = replaceBash;
	const inputFraction = parseNumber(env.PI_SPOOL_EPHEMERAL_INPUT_FRACTION);
	if (inputFraction !== undefined && inputFraction > 0) config.ephemeralInputFraction = inputFraction;
	const outputFraction = parseNumber(env.PI_SPOOL_EPHEMERAL_OUTPUT_FRACTION);
	if (outputFraction !== undefined && outputFraction > 0) config.ephemeralOutputFraction = outputFraction;
	const charsPerToken = parseNumber(env.PI_SPOOL_EPHEMERAL_CHARS_PER_TOKEN);
	if (charsPerToken !== undefined && charsPerToken >= 1) config.ephemeralCharsPerToken = charsPerToken;
}

/**
 * Precedence: PI_SPOOL_* env > project `<cwd>/.pi/pi-spool.json` > global
 * `<agentDir>/pi-spool.json` > defaults. The default DB path is
 * `<agentDir>/pi-spool/calls.sqlite`. Malformed or unknown config is ignored.
 */
export function loadConfig(opts?: {
	agentDir?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}): ToolCallsConfig {
	const agentDir = opts?.agentDir ?? defaultAgentDir();
	const cwd = opts?.cwd ?? process.cwd();
	const env = opts?.env ?? process.env;
	const config = defaults(agentDir);
	applyFile(config, join(agentDir, CONFIG_FILE));
	applyFile(config, join(cwd, ".pi", CONFIG_FILE));
	applyEnv(config, env);
	// Hard ceilings on ephemeral context fractions; never allow config or env to exceed them.
	config.ephemeralInputFraction = config.ephemeralInputFraction > 0
		? Math.min(EPHEMERAL_INPUT_FRACTION_CAP, config.ephemeralInputFraction)
		: 0.4;
	config.ephemeralOutputFraction = config.ephemeralOutputFraction > 0
		? Math.min(EPHEMERAL_OUTPUT_FRACTION_CAP, config.ephemeralOutputFraction)
		: 0.25;
	config.ephemeralCharsPerToken = normalizeCharsPerToken(config.ephemeralCharsPerToken);
	// The ephemeral marker is mandatory: never allow config or env to weaken it.
	config.ephemeralHeader = forceEphemeralHeader(config.ephemeralHeader);
	return config;
}
