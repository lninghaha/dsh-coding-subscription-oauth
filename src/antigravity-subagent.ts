/**
 * ToS-compliant Antigravity subagent delegation runner.
 *
 * Invokes the unmodified local `agy` CLI (`agy -p`) as a child process without
 * extracting OAuth tokens or proxying raw model endpoints.
 * @module dsh-coding-subscription-oauth/antigravity-subagent
 */

import { type ChildProcess, spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { safeMessage } from "./redact.ts";

export const ANTIGRAVITY_DELEGATE_TOOL = "antigravity_delegate";
export const ANTIGRAVITY_PROMPT_MAX_LENGTH = 32_000;
export const ANTIGRAVITY_MODES = ["plan", "accept-edits", "auto"] as const;
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const ANTIGRAVITY_DEFAULT_MODE = "plan" as const;
export const ANTIGRAVITY_DEFAULT_SANDBOX = true;
export const ANTIGRAVITY_TIMEOUT_MS_MIN = 10_000;
export const ANTIGRAVITY_TIMEOUT_MS_MAX = 1_800_000;
export const ANTIGRAVITY_TIMEOUT_MS_DEFAULT = 300_000;
export const ANTIGRAVITY_OUTER_TIMEOUT_GRACE_MS = 15_000;
export const ANTIGRAVITY_MAX_RESULT_CHARS = 65_536;

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_FLAG_VALUE_LENGTH = 256;
const SIGKILL_GRACE_MS = 2_000;
const TRUNCATED_SUFFIX = `\n… [truncated to ${String(ANTIGRAVITY_MAX_RESULT_CHARS)} characters]`;

const ALLOWED_ENV_EXACT = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"TMPDIR",
	"LANG",
	"NO_COLOR",
	"FORCE_COLOR",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
	"no_proxy",
]);

const ALLOWED_ENV_PREFIXES = ["LC_", "XDG_", "ANTIGRAVITY_", "AGY_"] as const;

export type AntigravityMode = (typeof ANTIGRAVITY_MODES)[number];
export type AntigravityEffort = (typeof ANTIGRAVITY_EFFORTS)[number];

export interface AntigravityDelegateInput {
	readonly prompt: string;
	readonly model?: string;
	readonly mode?: AntigravityMode;
	readonly effort?: AntigravityEffort;
	readonly conversationId?: string;
	readonly timeoutMs?: number;
	readonly sandbox?: boolean;
	readonly cwd?: string;
	readonly allowedRoot?: string;
}

export interface AntigravityDelegateResult {
	readonly text: string;
	readonly conversationId?: string;
}

export interface AntigravitySubagentRunner {
	run(input: AntigravityDelegateInput, signal?: AbortSignal): Promise<AntigravityDelegateResult>;
	abortActive(): void;
	abortActiveEdits(): void;
	dispose(): void;
}

export type AntigravitySpawnFn = (
	command: string,
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly env: Record<string, string>;
		readonly detached: boolean;
		readonly stdio: ["ignore", "pipe", "pipe"];
		readonly shell: false;
	},
) => ChildProcess;

export interface AntigravitySubagentRunnerOptions {
	readonly binary?: string;
	readonly spawn?: AntigravitySpawnFn;
	readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
	readonly baseEnv?: NodeJS.ProcessEnv;
}

function validateFlagToken(value: string, field: string): string {
	const trimmed = value.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_FLAG_VALUE_LENGTH || trimmed.includes("\0")) {
		throw new LlmError(
			`${field} must be a non-empty string of at most ${String(MAX_FLAG_VALUE_LENGTH)} characters`,
			"INVALID_ARGS",
		);
	}
	if (trimmed.startsWith("-")) {
		throw new LlmError(`${field} must not start with '-'`, "INVALID_ARGS");
	}
	return trimmed;
}

function validatePathString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
		throw new LlmError(`${field} must be a non-empty path without NUL bytes`, "INVALID_ARGS");
	}
	return value;
}

/** Validate and normalize a delegation input before building CLI flags. */
export function validateAntigravityInput(input: AntigravityDelegateInput): AntigravityDelegateInput {
	if (typeof input.prompt !== "string" || input.prompt.trim().length === 0) {
		throw new LlmError("antigravity_delegate requires a non-empty prompt", "INVALID_ARGS");
	}
	if (input.prompt.length > ANTIGRAVITY_PROMPT_MAX_LENGTH) {
		throw new LlmError(
			`antigravity_delegate prompt cannot exceed ${String(ANTIGRAVITY_PROMPT_MAX_LENGTH)} characters`,
			"INVALID_ARGS",
		);
	}
	const model = input.model === undefined ? undefined : validateFlagToken(input.model, "model");
	if (input.mode !== undefined && !(ANTIGRAVITY_MODES as readonly string[]).includes(input.mode)) {
		throw new LlmError(`mode must be one of ${ANTIGRAVITY_MODES.join(", ")}`, "INVALID_ARGS");
	}
	if (input.effort !== undefined && !(ANTIGRAVITY_EFFORTS as readonly string[]).includes(input.effort)) {
		throw new LlmError(`effort must be one of ${ANTIGRAVITY_EFFORTS.join(", ")}`, "INVALID_ARGS");
	}
	const conversationId =
		input.conversationId === undefined ? undefined : validateFlagToken(input.conversationId, "conversationId");
	if (input.timeoutMs !== undefined) {
		if (
			typeof input.timeoutMs !== "number" ||
			!Number.isFinite(input.timeoutMs) ||
			!Number.isInteger(input.timeoutMs) ||
			input.timeoutMs < ANTIGRAVITY_TIMEOUT_MS_MIN ||
			input.timeoutMs > ANTIGRAVITY_TIMEOUT_MS_MAX
		) {
			throw new LlmError(
				`timeoutMs must be an integer between ${String(ANTIGRAVITY_TIMEOUT_MS_MIN)} and ${String(ANTIGRAVITY_TIMEOUT_MS_MAX)}`,
				"INVALID_ARGS",
			);
		}
	}
	if (input.sandbox !== undefined && typeof input.sandbox !== "boolean") {
		throw new LlmError("sandbox must be a boolean", "INVALID_ARGS");
	}
	const mode = input.mode ?? ANTIGRAVITY_DEFAULT_MODE;
	const sandbox = input.sandbox ?? ANTIGRAVITY_DEFAULT_SANDBOX;
	if (mode !== "plan" && !sandbox) {
		throw new LlmError("Non-plan Antigravity modes require sandbox to remain enabled", "INVALID_ARGS");
	}
	const cwd = input.cwd === undefined ? undefined : validatePathString(input.cwd, "cwd");
	const allowedRoot =
		input.allowedRoot === undefined ? undefined : validatePathString(input.allowedRoot, "allowedRoot");
	return {
		prompt: input.prompt,
		...(model === undefined ? {} : { model }),
		mode,
		...(input.effort === undefined ? {} : { effort: input.effort }),
		...(conversationId === undefined ? {} : { conversationId }),
		...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
		sandbox,
		...(cwd === undefined ? {} : { cwd }),
		...(allowedRoot === undefined ? {} : { allowedRoot }),
	};
}

/** Build the exact CLI argument vector for `agy -p`. */
export function buildAntigravityArgs(input: AntigravityDelegateInput): string[] {
	const validated = validateAntigravityInput(input);
	const mode = validated.mode ?? ANTIGRAVITY_DEFAULT_MODE;
	const sandbox = validated.sandbox ?? ANTIGRAVITY_DEFAULT_SANDBOX;
	const timeoutMs = validated.timeoutMs ?? ANTIGRAVITY_TIMEOUT_MS_DEFAULT;
	const args = [
		"-p",
		validated.prompt,
		"--output-format",
		"json",
		"--mode",
		mode,
		"--print-timeout",
		`${String(Math.ceil(timeoutMs / 1_000))}s`,
	];
	if (validated.model !== undefined) args.push("--model", validated.model);
	if (validated.effort !== undefined) args.push("--effort", validated.effort);
	if (validated.conversationId !== undefined) args.push("--conversation", validated.conversationId);
	if (sandbox) args.push("--sandbox");
	return args;
}

/** Build an allowlisted environment object so host provider keys do not leak to `agy`. */
export function buildAntigravityEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (typeof value !== "string") continue;
		if (ALLOWED_ENV_EXACT.has(key) || ALLOWED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			env[key] = value;
		}
	}
	return env;
}

/** Resolve and validate `cwd` confined inside `allowedRoot` before spawning. */
export async function resolveAntigravityCwd(cwd?: string, allowedRoot?: string): Promise<string> {
	if (allowedRoot === undefined) {
		throw new LlmError("allowedRoot is required for Antigravity workspace confinement", "INVALID_ARGS");
	}
	let realRoot: string;
	try {
		realRoot = await realpath(allowedRoot);
		const rootInfo = await stat(realRoot);
		if (!rootInfo.isDirectory()) {
			throw new LlmError("Session working directory is not a directory", "INVALID_ARGS");
		}
	} catch (error: unknown) {
		if (error instanceof LlmError) throw error;
		throw new LlmError("Session working directory does not exist or is not accessible", "INVALID_ARGS");
	}
	const requested = cwd === undefined ? realRoot : resolve(realRoot, cwd);
	let realTarget: string;
	try {
		realTarget = await realpath(requested);
		const targetInfo = await stat(realTarget);
		if (!targetInfo.isDirectory()) {
			throw new LlmError("cwd must be a directory", "INVALID_ARGS");
		}
	} catch (error: unknown) {
		if (error instanceof LlmError) throw error;
		throw new LlmError("cwd does not exist or is not a directory", "INVALID_ARGS");
	}
	const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
	if (realTarget !== realRoot && !realTarget.startsWith(rootPrefix)) {
		throw new LlmError("cwd must be inside the current session working directory", "INVALID_ARGS");
	}
	return realTarget;
}

function extractTextField(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (Array.isArray(value)) {
		const parts: string[] = [];
		for (const item of value) {
			if (typeof item === "string" && item.trim().length > 0) {
				parts.push(item.trim());
			} else if (typeof item === "object" && item !== null) {
				const blockText = (item as Record<string, unknown>)["text"];
				if (typeof blockText === "string" && blockText.trim().length > 0) {
					parts.push(blockText.trim());
				}
			}
		}
		return parts.length > 0 ? parts.join("\n") : undefined;
	}
	return undefined;
}

function extractConversationId(parsed: Record<string, unknown>): string | undefined {
	for (const key of ["conversation_id", "conversationId", "session_id"]) {
		const candidate = parsed[key];
		if (typeof candidate === "string" && candidate.trim().length > 0) {
			return candidate.trim();
		}
	}
	return undefined;
}

function truncateModelText(text: string): string {
	if (text.length <= ANTIGRAVITY_MAX_RESULT_CHARS) return text;
	return `${text.slice(0, ANTIGRAVITY_MAX_RESULT_CHARS)}${TRUNCATED_SUFFIX}`;
}

function recordErrorToLlmError(record: Record<string, unknown>): LlmError | undefined {
	const status = typeof record["status"] === "string" ? record["status"].trim() : undefined;
	const finishedReason = typeof record["finished_reason"] === "string" ? record["finished_reason"].trim() : undefined;
	const isError = record["is_error"] === true;
	const explicitError = extractTextField(record["error"]);
	const statusFailed = status !== undefined && status !== "SUCCESS";

	if (finishedReason === "print_timeout") {
		return new LlmError("Antigravity CLI timed out before completing the response", "TIMEOUT");
	}
	if (statusFailed || isError || explicitError !== undefined) {
		const rawError = explicitError ?? (status !== "SUCCESS" ? extractTextField(record["message"]) : undefined);
		const reason = rawError !== undefined ? safeMessage(rawError) : status ? safeMessage(status) : "unknown error";
		return new LlmError(`Antigravity CLI reported an error: ${reason}`, "SERVER");
	}
	return undefined;
}

/** Extract structured error info from stdout when `agy` exits non-zero. */
export function extractAntigravityError(stdout: string): LlmError | undefined {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return recordErrorToLlmError(parsed as Record<string, unknown>);
		}
	} catch {
		// Fall through to sanitized plain-text error.
	}
	return new LlmError(`Antigravity CLI error: ${safeMessage(trimmed)}`, "SERVER");
}

/** Parse JSON or plain-text stdout emitted by `agy -p --output-format json`. */
export function parseAntigravityOutput(stdout: string): AntigravityDelegateResult {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) {
		throw new LlmError("Antigravity CLI returned an empty response", "EMPTY_RESPONSE");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { text: truncateModelText(trimmed) };
	}
	if (typeof parsed === "string") {
		const text = parsed.trim();
		if (text.length === 0) throw new LlmError("Antigravity CLI returned an empty response", "EMPTY_RESPONSE");
		return { text: truncateModelText(text) };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new LlmError("Antigravity CLI returned an unexpected JSON payload", "SERVER");
	}
	const record = parsed as Record<string, unknown>;
	const structuredError = recordErrorToLlmError(record);
	if (structuredError !== undefined) {
		throw structuredError;
	}
	const conversationId = extractConversationId(record);
	const text =
		extractTextField(record["result"]) ??
		extractTextField(record["text"]) ??
		extractTextField(record["response"]) ??
		extractTextField(record["content"]) ??
		extractTextField(record["output"]);
	if (text !== undefined) {
		return {
			text: truncateModelText(text),
			...(conversationId === undefined ? {} : { conversationId }),
		};
	}
	throw new LlmError("Antigravity CLI returned an empty response", "EMPTY_RESPONSE");
}

function defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
	if (process.platform === "win32") {
		process.kill(pid, signal);
		return;
	}
	process.kill(-pid, signal);
}

/** Construct a runner that executes the local unmodified `agy` binary. */
export function createAntigravitySubagentRunner(
	options: AntigravitySubagentRunnerOptions = {},
): AntigravitySubagentRunner {
	const binary = options.binary ?? "agy";
	const spawnFn: AntigravitySpawnFn =
		options.spawn ??
		((command, args, spawnOptions) =>
			spawn(command, args, {
				...(spawnOptions.cwd === undefined ? {} : { cwd: spawnOptions.cwd }),
				env: spawnOptions.env,
				detached: spawnOptions.detached,
				stdio: spawnOptions.stdio,
				shell: false,
			}));
	const killProcessGroup = options.killProcessGroup ?? defaultKillProcessGroup;

	let lifecycleController = new AbortController();
	let editLifecycleController = new AbortController();
	let disposed = false;

	return {
		abortActive(): void {
			lifecycleController.abort();
			lifecycleController = new AbortController();
			editLifecycleController.abort();
			editLifecycleController = new AbortController();
		},
		abortActiveEdits(): void {
			editLifecycleController.abort();
			editLifecycleController = new AbortController();
		},
		dispose(): void {
			disposed = true;
			lifecycleController.abort();
			editLifecycleController.abort();
		},
		async run(input: AntigravityDelegateInput, signal?: AbortSignal): Promise<AntigravityDelegateResult> {
			if (disposed) {
				throw new LlmError("Antigravity subagent runner has been disposed", "ABORTED");
			}
			const validated = validateAntigravityInput(input);
			const activeLifecycle = lifecycleController.signal;
			const activeEditLifecycle = validated.mode !== "plan" ? editLifecycleController.signal : undefined;
			if (signal?.aborted || activeLifecycle.aborted || activeEditLifecycle?.aborted) {
				throw new LlmError("Antigravity CLI invocation was aborted", "ABORTED");
			}

			const resolvedCwd = await resolveAntigravityCwd(validated.cwd, validated.allowedRoot);
			if (disposed || signal?.aborted || activeLifecycle.aborted || activeEditLifecycle?.aborted) {
				throw new LlmError("Antigravity CLI invocation was aborted", "ABORTED");
			}

			const args = buildAntigravityArgs(validated);
			const env = buildAntigravityEnv(options.baseEnv ?? process.env);
			const detached = process.platform !== "win32";
			const innerTimeoutMs = validated.timeoutMs ?? ANTIGRAVITY_TIMEOUT_MS_DEFAULT;
			const outerTimeoutMs = innerTimeoutMs + ANTIGRAVITY_OUTER_TIMEOUT_GRACE_MS;

			return new Promise<AntigravityDelegateResult>((resolvePromise, rejectPromise) => {
				let settled = false;
				let terminating = false;
				let terminationError: LlmError | undefined;
				let stdoutBytes = 0;
				const stdoutChunks: Buffer[] = [];
				let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
				let killHandle: ReturnType<typeof setTimeout> | undefined;

				let child: ChildProcess;
				try {
					child = spawnFn(binary, args, {
						...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
						env,
						detached,
						stdio: ["ignore", "pipe", "pipe"],
						shell: false,
					});
				} catch (error: unknown) {
					const code = (error as NodeJS.ErrnoException | undefined)?.code;
					if (code === "ENOENT") {
						rejectPromise(
							new LlmError(
								"Antigravity CLI (agy) was not found on PATH. Install the Antigravity CLI and sign in first.",
								"NO_ADAPTER",
							),
						);
						return;
					}
					rejectPromise(new LlmError(`Antigravity CLI failed to start (${safeMessage(error)})`, "TRANSPORT"));
					return;
				}

				const signalProcessGroupBestEffort = (sig: NodeJS.Signals): void => {
					const pid = child.pid;
					if (typeof pid !== "number" || pid <= 0) return;
					try {
						killProcessGroup(pid, sig);
					} catch {
						// Ignore ESRCH or already-exited process group.
					}
				};

				const sendSignal = (sig: NodeJS.Signals): void => {
					const pid = child.pid;
					if (typeof pid === "number" && pid > 0) {
						try {
							killProcessGroup(pid, sig);
							return;
						} catch {
							// Fall back to child.kill below when group signal fails.
						}
					}
					try {
						child.kill(sig);
					} catch {
						// Process already exited.
					}
				};

				const beginTermination = (error: LlmError): void => {
					if (settled || terminating) return;
					terminating = true;
					terminationError = error;
					sendSignal("SIGTERM");
					// Keep the escalation timer referenced while the child is still alive so work reaches quiescence.
					killHandle = setTimeout(() => {
						sendSignal("SIGKILL");
					}, SIGKILL_GRACE_MS);
				};

				const cleanup = (): void => {
					if (timeoutHandle !== undefined) {
						clearTimeout(timeoutHandle);
						timeoutHandle = undefined;
					}
					if (killHandle !== undefined) {
						clearTimeout(killHandle);
						killHandle = undefined;
					}
					signal?.removeEventListener("abort", onAbort);
					activeLifecycle.removeEventListener("abort", onAbort);
					activeEditLifecycle?.removeEventListener("abort", onAbort);
				};

				const onAbort = (): void => {
					beginTermination(new LlmError("Antigravity CLI invocation was aborted", "ABORTED"));
				};

				signal?.addEventListener("abort", onAbort, { once: true });
				activeLifecycle.addEventListener("abort", onAbort, { once: true });
				activeEditLifecycle?.addEventListener("abort", onAbort, { once: true });

				timeoutHandle = setTimeout(() => {
					beginTermination(new LlmError(`Antigravity CLI timed out after ${String(outerTimeoutMs)}ms`, "TIMEOUT"));
				}, outerTimeoutMs);

				child.stdout?.on("data", (chunk: Buffer | string) => {
					if (settled || terminating) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					stdoutBytes += buf.byteLength;
					if (stdoutBytes > MAX_OUTPUT_BYTES) {
						beginTermination(new LlmError("Antigravity CLI output exceeded the size limit", "SERVER"));
						return;
					}
					stdoutChunks.push(buf);
				});

				// Drain stderr without buffering unbounded data or retaining sensitive output.
				child.stderr?.on("data", () => undefined);

				child.once("error", (error: NodeJS.ErrnoException) => {
					if (settled) return;
					settled = true;
					cleanup();
					if (terminationError !== undefined) {
						rejectPromise(terminationError);
						return;
					}
					if (error.code === "ENOENT") {
						rejectPromise(
							new LlmError(
								"Antigravity CLI (agy) was not found on PATH. Install the Antigravity CLI and sign in first.",
								"NO_ADAPTER",
							),
						);
						return;
					}
					rejectPromise(new LlmError(`Antigravity CLI failed (${safeMessage(error)})`, "TRANSPORT"));
				});

				child.once("close", (code, closeSignal) => {
					if (settled) return;
					settled = true;
					// Note: there is a tiny OS-level PID-reuse window if the pgid was already recycled between child exit and close;
					// signalling synchronously here keeps that window minimal, and ESRCH is ignored when the group is already gone.
					if (terminating) {
						signalProcessGroupBestEffort("SIGKILL");
					} else {
						signalProcessGroupBestEffort("SIGTERM");
					}
					cleanup();
					if (terminationError !== undefined) {
						rejectPromise(terminationError);
						return;
					}
					const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
					if (code !== 0) {
						const parsedError = extractAntigravityError(stdoutText);
						if (parsedError !== undefined) {
							rejectPromise(parsedError);
							return;
						}
						const reason = code !== null ? `code ${String(code)}` : `signal ${String(closeSignal)}`;
						rejectPromise(new LlmError(`Antigravity CLI exited with ${reason}`, "SERVER"));
						return;
					}
					try {
						resolvePromise(parseAntigravityOutput(stdoutText));
					} catch (error: unknown) {
						rejectPromise(
							error instanceof LlmError
								? error
								: new LlmError(`Antigravity CLI returned unreadable output (${safeMessage(error)})`, "SERVER"),
						);
					}
				});
			});
		},
	};
}
