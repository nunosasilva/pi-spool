import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, statSync } from "node:fs";
import { join as joinPath, resolve as resolvePath } from "node:path";
import { constants as osConstants, homedir } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import type { ExpectedEc, LineInput, RunCommandOptions, RunCommandResult, StreamName } from "./types.ts";

const BATCH_LINES = 100;
const BATCH_MS = 100;
const KILL_GRACE_MS = 2000;
/** Hard fallback after SIGKILL if an escaped grandchild still holds stdout/stderr write ends. */
const KILL_FALLBACK_MS = KILL_GRACE_MS + 250;
/** Drain grace after the direct child exits before treating still-open pipes as escaped. */
const EXIT_DRAIN_GRACE_MS = 1000;
const MAX_STORED_LINE_BYTES = 64 * 1024;
const DEFAULT_MAX_BYTES_PER_STREAM = 5 * 1024 * 1024;
const DEFAULT_MAX_LINES_PER_STREAM = 50000;
const MAX_PENDING_ESCAPE_CHARS = 4096;
/** setTimeout delays > 2**31 - 1 overflow to 1ms in Node; clamp effective timeouts into [1, MAX]. */
const MAX_TIMEOUT_MS = 2147483647;

const SIGNAL_NUMBERS = osConstants.signals as unknown as Record<string, number>;

/** Runner result extended with diagnostic fields not part of the shared CallRecord contract. */
export type RunCommandResultWithExtras = RunCommandResult & {
	/** SQLite/filesystem storage failure; strictly distinct from pipe/stdio stream errors. */
	dbError?: string;
	/** Error reading a piped stdout/stderr stream; does not indicate a storage failure. */
	streamError?: string;
	binaryDetected?: boolean;
	ansiStripped?: boolean;
};

function signalExitCode(signal: NodeJS.Signals): number {
	return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
}

/** Clip UTF-8 text to at most `maxBytes` without splitting a multibyte character. */
function clipUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

function stripCr(text: string, terminated: boolean): string {
	return terminated && text.endsWith("\r") ? text.slice(0, -1) : text;
}

function escapeControlText(text: string, state: { binaryDetected: boolean }): string {
	let out = text;
	if (out.includes("\0") || out.includes("\uFFFD")) {
		state.binaryDetected = true;
		out = out.replace(/\0/g, "\\0").replace(/\uFFFD/g, "\\uFFFD");
	}
	if (out.includes("\x1b") || out.includes("\x07")) {
		out = out.replace(/\x1b/g, "\\x1b").replace(/\x07/g, "\\x07");
	}
	return out;
}

function isTwoByteEscape(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return (code >= 0x40 && code <= 0x5a) || (code >= 0x5c && code <= 0x5f);
}

/**
 * Per-stream ANSI/OSC stripper that carries incomplete escape sequences across chunks.
 * Strips CSI (ESC [ params @-~), OSC (ESC ] ... BEL or ST=ESC \), and 2-byte ESC sequences,
 * and escapes NUL and StringDecoder's U+FFFD invalid-UTF-8 marker for safe storage.
 */
class OutputSanitizer {
	private pending = "";
	binaryDetected = false;
	ansiStripped = false;

	private hold(fragment: string): string {
		if (fragment.length > MAX_PENDING_ESCAPE_CHARS) {
			// Pathological unterminated escape: emit literally instead of buffering forever.
			return escapeControlText(fragment, this);
		}
		this.pending = fragment;
		return "";
	}

	sanitize(input: string): string {
		const text = this.pending + input;
		this.pending = "";
		let out = "";
		let i = 0;
		while (i < text.length) {
			if (text[i] !== "\x1b") {
				const nextEsc = text.indexOf("\x1b", i);
				const end = nextEsc === -1 ? text.length : nextEsc;
				out += escapeControlText(text.slice(i, end), this);
				i = end;
				continue;
			}
			const next = text[i + 1];
			if (next === undefined) {
				out += this.hold(text.slice(i));
				break;
			}
			if (next === "[") {
				let j = i + 2;
				while (j < text.length && text.charCodeAt(j) >= 0x20 && text.charCodeAt(j) <= 0x3f) j++;
				if (j >= text.length) {
					out += this.hold(text.slice(i));
					break;
				}
				const final = text[j];
				if (final >= "@" && final <= "~") {
					this.ansiStripped = true;
					i = j + 1;
					continue;
				}
				out += escapeControlText("\x1b", this);
				i++;
				continue;
			}
			if (next === "]") {
				let j = i + 2;
				let terminatedAt = -1;
				let nextIndex = -1;
				let hitLineBreak = false;
				while (j < text.length) {
					const ch = text[j];
					if (ch === "\x07") {
						terminatedAt = j;
						nextIndex = j + 1;
						break;
					}
					if (ch === "\x1b") {
						if (j + 1 >= text.length) {
							out += this.hold(text.slice(i));
							terminatedAt = -2;
							break;
						}
						if (text[j + 1] === "\\") {
							terminatedAt = j;
							nextIndex = j + 2;
							break;
						}
					}
					// Never swallow a line break inside an unterminated OSC sequence.
					if (ch === "\n" || ch === "\r") {
						hitLineBreak = true;
						break;
					}
					j++;
				}
				if (terminatedAt === -2) break;
				if (terminatedAt >= 0) {
					this.ansiStripped = true;
					i = nextIndex;
					continue;
				}
				if (!hitLineBreak) {
					// OSC continues in the next chunk; carry the whole escape instead of leaking ESC.
					out += this.hold(text.slice(i));
					break;
				}
				out += escapeControlText("\x1b", this);
				i++;
				continue;
			}
			if (isTwoByteEscape(next)) {
				this.ansiStripped = true;
				i += 2;
				continue;
			}
			out += escapeControlText("\x1b", this);
			i++;
		}
		return out;
	}

	/** Flush a trailing incomplete escape plus decoder.end() bytes at end of stream. */
	finish(tail: string): string {
		const text = this.pending + tail;
		this.pending = "";
		return escapeControlText(text, this);
	}
}

/** Whether an actual exit code satisfies the expected EC spec. */
export function matchesExpectedEc(actualEc: number, expected: ExpectedEc): boolean {
	if (expected === "any") return true;
	if (Array.isArray(expected)) return expected.includes(actualEc);
	return actualEc === expected;
}

/** Compact human-readable rendering of an expected EC spec (e.g. `any`, `0|1`, `0`). */
export function formatExpectedEc(expected: ExpectedEc): string {
	if (expected === "any") return "any";
	if (Array.isArray(expected)) return expected.length > 0 ? expected.map(String).join("|") : "none";
	return String(expected);
}

/** `YYYYMMDD_HHMMSS_ms_<8-char hex>` (UTC timestamp + pid + random entropy). */
export function generateCallId(now = new Date()): string {
	const pad = (n: number, width = 2) => String(n).padStart(width, "0");
	const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}_${pad(
		now.getUTCHours(),
	)}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}_${pad(now.getUTCMilliseconds(), 3)}`;
	const hex = createHash("sha256")
		.update(`${now.getTime()}:${process.pid}:${randomBytes(8).toString("hex")}`)
		.digest("hex")
		.slice(0, 8);
	return `${stamp}_${hex}`;
}

/** Shell + args used to spawn a command, plus Pi's optional command prefix and transport. */
export interface ShellConfigLike {
	shell: string;
	args: string[];
	commandPrefix?: string;
	/** How the command reaches the shell; defaults to argv (command appended to args). */
	commandTransport?: "env" | "stdin";
}

/** Environment variable Pi's Git Bash wrapper reads when `commandTransport === "env"`. */
const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

function loadPiGetShellConfig(): ((shellPath?: string) => ShellConfigLike) | undefined {
	try {
		// jiti's `require` honors virtualModules/aliases and resolves the installed Pi package.
		if (typeof require === "function") {
			const pi = require("@earendil-works/pi-coding-agent");
			return typeof pi?.getShellConfig === "function" ? pi.getShellConfig : undefined;
		}
	} catch {
		// Pi package is not installed in isolated test harnesses; use the fallback below.
	}
	return undefined;
}

/** Match Pi's Unix shell lookup when `@earendil-works/pi-coding-agent` is unavailable. */
function fallbackShellConfig(shellPath?: string): ShellConfigLike {
	if (shellPath) {
		if (!existsSync(shellPath)) throw new Error(`Custom shell path not found: ${shellPath}`);
		return { shell: shellPath, args: ["-c"] };
	}
	if (process.platform !== "win32") {
		if (existsSync("/bin/bash")) return { shell: "/bin/bash", args: ["-c"] };
		try {
			const found = spawnSync("which", ["bash"], { encoding: "utf8", timeout: 5000 });
			const bash = found.status === 0 ? found.stdout?.trim().split(/\r?\n/)[0] : undefined;
			if (bash) return { shell: bash, args: ["-c"] };
		} catch {
			// Fall through to sh.
		}
	}
	return { shell: "sh", args: ["-c"] };
}

/** Match Pi's `SettingsManager.getShellPath()` normalization (`~` and `file://` URLs). */
function normalizeShellPath(shellPath: string): string {
	let normalized = shellPath;
	const home = homedir();
	if (normalized === "~") normalized = home;
	else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		normalized = joinPath(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) {
		try {
			normalized = fileURLToPath(normalized);
		} catch {
			// Leave invalid file:// URLs untouched so getShellConfig reports "Custom shell path not found".
		}
	}
	return normalized;
}

/**
 * Resolve Pi's shell configuration (Bash by default on Unix), optionally adding a command prefix.
 * Delegates to `getShellConfig(shellPath)` from `@earendil-works/pi-coding-agent` when available.
 * Normalizes `shellPath` the same way `SettingsManager.getShellPath()` does (`~`, `file://`).
 */
export function resolveShellConfig(shellPath?: string, commandPrefix?: string): ShellConfigLike {
	const normalizedPath = shellPath ? normalizeShellPath(shellPath) : shellPath;
	const getShellConfig = loadPiGetShellConfig();
	const resolved = getShellConfig ? getShellConfig(normalizedPath) : fallbackShellConfig(normalizedPath);
	const base: ShellConfigLike = {
		shell: resolved.shell,
		args: [...resolved.args],
		...(resolved.commandTransport ? { commandTransport: resolved.commandTransport } : {}),
	};
	return commandPrefix ? { ...base, commandPrefix } : base;
}

export async function runCommand(opts: RunCommandOptions): Promise<RunCommandResultWithExtras> {
	const shellConfig = opts.shellConfig ?? resolveShellConfig();
	if (opts.stdinText !== undefined && shellConfig.commandTransport === "stdin") {
		throw new Error("stdinText cannot be combined with stdin commandTransport");
	}
	const startedMs = Date.now();
	opts.db.createCall({
		id: opts.id,
		pi_session_id: opts.piSessionId,
		cwd: opts.cwd,
		command: opts.command,
		expected_ec: opts.expectedEc,
		purpose: opts.purpose,
		started_at: new Date(startedMs).toISOString(),
	});

	return await new Promise<RunCommandResult>((resolve) => {
		let seq = 0;
		const lineNo: Record<StreamName, number> = { stdout: 0, stderr: 0 };
		const lineCounts: Record<StreamName, number> = { stdout: 0, stderr: 0 };
		const byteCounts: Record<StreamName, number> = { stdout: 0, stderr: 0 };
		const capped: Record<StreamName, boolean> = { stdout: false, stderr: false };
		const decoder: Record<StreamName, StringDecoder> = {
			stdout: new StringDecoder("utf8"),
			stderr: new StringDecoder("utf8"),
		};
		const partial: Record<StreamName, string> = { stdout: "", stderr: "" };
		const lineClipped: Record<StreamName, boolean> = { stdout: false, stderr: false };
		const sanitizer: Record<StreamName, OutputSanitizer> = {
			stdout: new OutputSanitizer(),
			stderr: new OutputSanitizer(),
		};
		const safeCap = (value: number, fallback: number): number =>
			Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
		const maxBytesPerStream = safeCap(opts.maxBytesPerStream, DEFAULT_MAX_BYTES_PER_STREAM);
		const maxLinesPerStream = safeCap(opts.maxLinesPerStream, DEFAULT_MAX_LINES_PER_STREAM);
		const maxLineBytes = Math.max(1, Math.min(MAX_STORED_LINE_BYTES, maxBytesPerStream));
		let batch: LineInput[] = [];
		let truncated = false;
		let killed = false;
		let timedOut = false;
		let finished = false;
		let spawnError: Error | undefined;
		let dbError: string | undefined;
		let streamError: string | undefined;
		let child: ChildProcess | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
		let exitTimer: ReturnType<typeof setTimeout> | undefined;
		let batchTimer: ReturnType<typeof setInterval> | undefined;

		const recordDbError = (op: string, error: unknown, extra = ""): void => {
			const message = error instanceof Error ? error.message : String(error);
			const detail = `[pi-spool] ${op} failed${extra}: ${message}`;
			console.error(detail);
			dbError = dbError ? `${dbError}; ${detail}` : detail;
		};

		const flushBatch = (): void => {
			if (batch.length === 0) return;
			const pending = batch;
			batch = [];
			try {
				opts.db.appendLines(opts.id, pending);
			} catch (error) {
				recordDbError("appendLines", error, ` (${pending.length} lines lost for ${opts.id})`);
			}
		};

		const emitLine = (stream: StreamName, text: string, hadNewline: boolean, wasClipped = false): void => {
			if (capped[stream]) return;
			const size = Buffer.byteLength(text) + (hadNewline ? 1 : 0);
			if (
				byteCounts[stream] + size > maxBytesPerStream ||
				lineCounts[stream] >= maxLinesPerStream
			) {
				capped[stream] = true;
				truncated = true;
				return;
			}
			byteCounts[stream] += size;
			lineCounts[stream] += 1;
			lineNo[stream] += 1;
			batch.push({ seq: ++seq, stream, line_no: lineNo[stream], text });
			if (wasClipped) truncated = true;
			if (batch.length >= BATCH_LINES) flushBatch();
		};

		const onChunk = (stream: StreamName, chunk: Buffer): void => {
			// Keep draining even after caps so the child never blocks on a full pipe.
			if (capped[stream] || finished) return;
			// Sanitize before line assembly, byte/line caps, and UTF-8 clipping.
			const decoded = sanitizer[stream].sanitize(decoder[stream].write(chunk));
			let start = 0;
			while (start < decoded.length && !capped[stream]) {
				if (lineClipped[stream]) {
					// Discard the remainder of a clipped line until its terminating newline.
					const nl = decoded.indexOf("\n", start);
					if (nl === -1) return;
					lineClipped[stream] = false;
					start = nl + 1;
					continue;
				}
				const nl = decoded.indexOf("\n", start);
				const segment = nl === -1 ? decoded.slice(start) : decoded.slice(start, nl);
				const prefix = partial[stream];
				// Check decoded byte size of partial + segment BEFORE accumulating.
				const combinedBytes = Buffer.byteLength(prefix) + Buffer.byteLength(segment);
				if (combinedBytes > maxLineBytes) {
					const clipped =
						prefix + clipUtf8(segment, Math.max(0, maxLineBytes - Buffer.byteLength(prefix)));
					emitLine(stream, stripCr(clipped, nl !== -1), nl !== -1, true);
					partial[stream] = "";
					if (nl === -1) {
						lineClipped[stream] = true;
						return;
					}
					start = nl + 1;
					continue;
				}
				if (nl === -1) {
					partial[stream] = prefix + segment;
					return;
				}
				// Normalize CRLF so stored lines never carry a trailing CR.
				emitLine(stream, stripCr(prefix + segment, true), true);
				partial[stream] = "";
				start = nl + 1;
			}
		};

		const onEnd = (stream: StreamName): void => {
			if (
				exitTimer !== undefined &&
				child?.stdout?.readableEnded &&
				child?.stderr?.readableEnded
			) {
				clearTimeout(exitTimer);
				exitTimer = undefined;
			}
			if (finished || capped[stream]) return;
			const tail = partial[stream] + sanitizer[stream].finish(decoder[stream].end());
			partial[stream] = "";
			const wasClipped = lineClipped[stream];
			lineClipped[stream] = false;
			if (wasClipped || tail.length === 0) return;
			if (Buffer.byteLength(tail) > maxLineBytes) {
				emitLine(stream, clipUtf8(tail, maxLineBytes), false, true);
			} else {
				emitLine(stream, tail, false);
			}
		};

		const killGroup = (sig: NodeJS.Signals = "SIGTERM"): void => {
			const pid = child?.pid;
			if (pid === undefined || finished) return;
			if (process.platform === "win32") {
				// process.kill(-pid) is unsupported on Windows; taskkill /t kills the whole tree.
				try {
					const taskkill = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore" });
					taskkill.on("error", () => {});
				} catch {
					// Ignore spawn failures; the force-kill fallback still settles the promise.
				}
			} else {
				try {
					process.kill(-pid, sig);
				} catch {
					// Ignore ESRCH/EPERM; the SIGKILL fallback will retry.
				}
			}
			if (sig === "SIGTERM" && killTimer === undefined) {
				killTimer = setTimeout(() => {
					if (!finished) killGroup("SIGKILL");
				}, KILL_GRACE_MS);
			}
			if (sig === "SIGKILL" && forceKillTimer === undefined) {
				// A grandchild that called setsid() escapes -pid and can keep the pipe write ends
				// open forever, so `close` never fires. Destroy our read ends and settle now.
				forceKillTimer = setTimeout(() => {
					if (finished) return;
					child?.stdout?.destroy();
					child?.stderr?.destroy();
					finish(signalExitCode("SIGKILL"));
				}, KILL_FALLBACK_MS);
			}
		};

		const onAbort = (): void => {
			killed = true;
			killGroup("SIGTERM");
		};

		const finish = (exitCode: number): void => {
			if (finished) return;
			finished = true;
			const actualEc = spawnError ? -1 : exitCode;
			const matched = matchesExpectedEc(actualEc, opts.expectedEc);
			const durationMs = Date.now() - startedMs;
			const result: RunCommandResultWithExtras = {
				id: opts.id,
				actualEc,
				expectedEc: opts.expectedEc,
				matched,
				stdoutLines: lineCounts.stdout,
				stderrLines: lineCounts.stderr,
				stdoutBytes: byteCounts.stdout,
				stderrBytes: byteCounts.stderr,
				truncated,
				killed,
				timedOut,
				durationMs,
			};
			if (sanitizer.stdout.binaryDetected || sanitizer.stderr.binaryDetected) result.binaryDetected = true;
			if (sanitizer.stdout.ansiStripped || sanitizer.stderr.ansiStripped) result.ansiStripped = true;
			if (streamError) result.streamError = streamError;
			try {
				flushBatch();
				if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
				if (killTimer !== undefined) clearTimeout(killTimer);
				if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
				if (exitTimer !== undefined) clearTimeout(exitTimer);
				if (batchTimer !== undefined) clearInterval(batchTimer);
				if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
				try {
					opts.db.finishCall(opts.id, {
						actual_ec: actualEc,
						ended_at: new Date().toISOString(),
						duration_ms: durationMs,
						stdout_lines: lineCounts.stdout,
						stderr_lines: lineCounts.stderr,
						stdout_bytes: byteCounts.stdout,
						stderr_bytes: byteCounts.stderr,
						truncated: truncated ? 1 : 0,
						killed: killed ? 1 : 0,
						timed_out: timedOut ? 1 : 0,
						expected_ec_matched: matched ? 1 : 0,
					});
				} catch (error) {
					recordDbError("finishCall", error);
				}
				if (dbError) result.dbError = dbError;
			} finally {
				// Never hang the caller, even if DB writes failed.
				resolve(result);
			}
		};

		const resolvedCommand = shellConfig.commandPrefix
			? `${shellConfig.commandPrefix}\n${opts.command}`
			: opts.command;
		// Pi's getShellConfig uses "env" for Windows Git Bash (command in PI_BASH_COMMAND, handled by
		// its WINDOWS_ENV_COMMAND_RUNNER arg which unsets the var itself) and "stdin" for legacy WSL.
		const transport = opts.scriptPath === undefined ? shellConfig.commandTransport ?? "argv" : "argv";
		const spawnArgs = opts.scriptPath !== undefined
			? [opts.scriptPath]
			: transport === "argv"
				? [...shellConfig.args, resolvedCommand]
				: [...shellConfig.args];
		const spawnEnv = transport === "env"
			? { ...(opts.env ?? process.env), [SHELL_COMMAND_ENV_VAR]: resolvedCommand }
			: opts.env ?? process.env;
		if (opts.scriptPath !== undefined) {
			// Validate up front so a missing/unreadable script produces the same EC -1 spawn-error line
			// as an ENOENT on spawn, rather than relying on the shell's stderr wording.
			const resolvedScript = resolvePath(opts.cwd, opts.scriptPath);
			try {
				const stat = statSync(resolvedScript);
				if (!stat.isFile()) throw new Error(`script is not a regular file: ${opts.scriptPath}`);
				accessSync(resolvedScript, fsConstants.R_OK);
			} catch (error) {
				spawnError = error instanceof Error ? error : new Error(String(error));
				emitLine("stderr", `[spawn error] ${spawnError.message}`, true);
				finish(-1);
				return;
			}
		}
		try {
			child = spawn(shellConfig.shell, spawnArgs, {
				cwd: opts.cwd,
				env: spawnEnv,
				detached: true,
				stdio: [transport === "stdin" || opts.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
			});
		} catch (error) {
			spawnError = error instanceof Error ? error : new Error(String(error));
			emitLine("stderr", `[spawn error] ${spawnError.message}`, true);
			finish(-1);
			return;
		}
		if (transport === "stdin") {
			// Shells like `bash -s` read the command from stdin; ignore EPIPE if it exits early.
			child.stdin?.on("error", () => {});
			child.stdin?.end(resolvedCommand);
		} else if (opts.stdinText !== undefined) {
			// The child may close stdin early (e.g. `head -1`); EPIPE is not a command failure.
			child.stdin?.on("error", () => {});
			try {
				child.stdin?.end(opts.stdinText, "utf8");
			} catch {
				// Ignore synchronous EPIPE/destroyed-stream errors from a fast-exiting child.
			}
		}

		const onStreamError = (stream: StreamName, error: Error): void => {
			// An 'error' on a piped stdio stream is otherwise unhandled and would crash Pi.
			// This is a capture/pipe failure, not a SQLite/filesystem storage failure.
			const message = error instanceof Error ? error.message : String(error);
			const detail = `[pi-spool] ${stream} stream error: ${message}`;
			console.error(detail);
			streamError = streamError ? `${streamError}; ${detail}` : detail;
			if (!finished) emitLine("stderr", `[${stream} stream error] ${message}`, true);
		};

		batchTimer = setInterval(flushBatch, BATCH_MS);
		child.stdout?.on("data", (chunk: Buffer) => onChunk("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => onChunk("stderr", chunk));
		child.stdout?.on("end", () => onEnd("stdout"));
		child.stderr?.on("end", () => onEnd("stderr"));
		child.stdout?.on("error", (error) => onStreamError("stdout", error));
		child.stderr?.on("error", (error) => onStreamError("stderr", error));

		child.on("error", (error) => {
			if (finished) return;
			spawnError = error;
			emitLine("stderr", `[spawn error] ${error.message}`, true);
			finish(-1);
		});
		child.on("exit", (code, signal) => {
			if (finished || exitTimer !== undefined) return;
			const exitCode = code !== null ? code : signal ? signalExitCode(signal) : -1;
			// `close` stays primary so pipes drain normally; this backstop settles the promise
			// if a grandchild holds stdout/stderr open after the direct child has exited.
			exitTimer = setTimeout(() => {
				if (finished) return;
				// Pipes still open past the drain grace: any output arriving after this
				// point will not be captured, so disclose incomplete capture. Kill the
				// surviving process group before settling so no untracked work continues.
				if (!child?.stdout?.readableEnded || !child?.stderr?.readableEnded) truncated = true;
				killed = true;
				killGroup("SIGKILL");
				child?.stdout?.destroy();
				child?.stderr?.destroy();
				finish(exitCode);
			}, EXIT_DRAIN_GRACE_MS);
		});
		child.on("close", (code, signal) => {
			const exitCode = code !== null ? code : signal ? signalExitCode(signal) : -1;
			finish(exitCode);
		});

		if (Number.isFinite(opts.timeoutMs)) {
			const effectiveTimeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.floor(opts.timeoutMs)));
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				killed = true;
				killGroup("SIGTERM");
			}, effectiveTimeoutMs);
		}
		if (opts.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}
