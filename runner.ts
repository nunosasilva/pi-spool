import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as osConstants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import type { LineInput, RunCommandOptions, RunCommandResult, StreamName } from "./types.ts";

const BATCH_LINES = 100;
const BATCH_MS = 100;
const KILL_GRACE_MS = 2000;

const SIGNAL_NUMBERS = osConstants.signals as unknown as Record<string, number>;

function signalExitCode(signal: NodeJS.Signals): number {
	return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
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

export async function runCommand(opts: RunCommandOptions): Promise<RunCommandResult> {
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
		let batch: LineInput[] = [];
		let truncated = false;
		let killed = false;
		let timedOut = false;
		let finished = false;
		let spawnError: Error | undefined;
		let child: ChildProcess | undefined;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let batchTimer: ReturnType<typeof setInterval> | undefined;

		const flushBatch = (): void => {
			if (batch.length === 0) return;
			const pending = batch;
			batch = [];
			try {
				opts.db.appendLines(opts.id, pending);
			} catch (error) {
				console.error("[pi-tool-calls-db] appendLines failed:", error);
			}
		};

		const emitLine = (stream: StreamName, text: string, hadNewline: boolean): void => {
			if (capped[stream]) return;
			const size = Buffer.byteLength(text) + (hadNewline ? 1 : 0);
			if (
				byteCounts[stream] + size > opts.maxBytesPerStream ||
				lineCounts[stream] >= opts.maxLinesPerStream
			) {
				capped[stream] = true;
				truncated = true;
				return;
			}
			byteCounts[stream] += size;
			lineCounts[stream] += 1;
			lineNo[stream] += 1;
			batch.push({ seq: ++seq, stream, line_no: lineNo[stream], text });
			if (batch.length >= BATCH_LINES) flushBatch();
		};

		const onChunk = (stream: StreamName, chunk: Buffer): void => {
			// Keep draining even after caps so the child never blocks on a full pipe.
			if (capped[stream] || finished) return;
			const text = partial[stream] + decoder[stream].write(chunk);
			let start = 0;
			let nl = text.indexOf("\n");
			while (nl !== -1) {
				emitLine(stream, text.slice(start, nl), true);
				if (capped[stream]) {
					partial[stream] = "";
					return;
				}
				start = nl + 1;
				nl = text.indexOf("\n", start);
			}
			partial[stream] = text.slice(start);
		};

		const onEnd = (stream: StreamName): void => {
			if (finished || capped[stream]) return;
			const tail = partial[stream] + decoder[stream].end();
			partial[stream] = "";
			if (tail.length > 0) emitLine(stream, tail, false);
		};

		const killGroup = (sig: NodeJS.Signals = "SIGTERM"): void => {
			const pid = child?.pid;
			if (pid === undefined || finished) return;
			try {
				process.kill(-pid, sig);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
					// Ignore other kill errors (e.g. EPERM); the SIGKILL fallback will retry.
				}
			}
			if (sig === "SIGTERM" && killTimer === undefined) {
				killTimer = setTimeout(() => {
					if (!finished) killGroup("SIGKILL");
				}, KILL_GRACE_MS);
			}
		};

		const onAbort = (): void => {
			killed = true;
			killGroup("SIGTERM");
		};

		const finish = (exitCode: number): void => {
			if (finished) return;
			finished = true;
			flushBatch();
			if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
			if (killTimer !== undefined) clearTimeout(killTimer);
			if (batchTimer !== undefined) clearInterval(batchTimer);
			if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
			const actualEc = spawnError ? -1 : exitCode;
			const matched = actualEc === opts.expectedEc;
			const durationMs = Date.now() - startedMs;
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
			resolve({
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
			});
		};

		try {
			child = spawn("sh", ["-c", opts.command], {
				cwd: opts.cwd,
				env: opts.env ?? process.env,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			spawnError = error instanceof Error ? error : new Error(String(error));
			emitLine("stderr", `[spawn error] ${spawnError.message}`, true);
			finish(-1);
			return;
		}

		batchTimer = setInterval(flushBatch, BATCH_MS);
		child.stdout?.on("data", (chunk: Buffer) => onChunk("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => onChunk("stderr", chunk));
		child.stdout?.on("end", () => onEnd("stdout"));
		child.stderr?.on("end", () => onEnd("stderr"));

		child.on("error", (error) => {
			spawnError = error;
			emitLine("stderr", `[spawn error] ${error.message}`, true);
			finish(-1);
		});
		child.on("close", (code, signal) => {
			const exitCode = code !== null ? code : signal ? signalExitCode(signal) : -1;
			finish(exitCode);
		});

		if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				killed = true;
				killGroup("SIGTERM");
			}, opts.timeoutMs);
		}
		if (opts.signal) {
			if (opts.signal.aborted) onAbort();
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}
