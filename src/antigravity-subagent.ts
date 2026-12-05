/**
 * ToS-compliant Antigravity subagent delegation runner.
 *
 * Invokes the unmodified local `agy` CLI (`agy -p`) as a child process without
 * extracting OAuth tokens or proxying raw model endpoints.
 * @module dsh-coding-subscription-oauth/antigravity-subagent
 */

import { type ChildProcess, spawn } from "node:child_process";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { safeMessage } from "./redact.ts";

export const ANTIGRAVITY_DELEGATE_TOOL = "antigravity_delegate";
export const ANTIGRAVITY_PROMPT_MAX_LENGTH = 32_000;
export const ANTIGRAVITY_MODES = ["plan", "accept-edits", "auto"] as const;
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const ANTIGRAVITY_TIMEOUT_MS_MIN = 10_000;
export const ANTIGRAVITY_TIMEOUT_MS_MAX = 1_800_000;
export const ANTIGRAVITY_TIMEOUT_MS_DEFAULT = 300_000;

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_FLAG_VALUE_LENGTH = 256;
const SIGKILL_GRACE_MS = 2_000;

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
}

export interface AntigravityDelegateResult {
	readonly text: string;
	readonly conversationId?: string;
}

export interface AntigravitySubagentRunner {
	run(input: AntigravityDelegateInput, signal?: AbortSignal): Promise<AntigravityDelegateResult>;
}

export type AntigravitySpawnFn = (
	command: string,
	args: readonly string[],
	options: {
		readonly cwd?: string;
		readonly stdio: ["ignore", "pipe", "pipe"];
		readonly shell: false;
	},
) => ChildProcess;

export interface AntigravitySubagentRunnerOptions {
	readonly binary?: string;
	readonly spawn?: AntigravitySpawnFn;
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
	let cwd: string | undefined;
	if (input.cwd !== undefined) {
		if (typeof input.cwd !== "string" || input.cwd.trim().length === 0 || input.cwd.includes("\0")) {
			throw new LlmError("cwd must be a non-empty path without NUL bytes", "INVALID_ARGS");
		}
		cwd = input.cwd;
	}
	return {
		prompt: input.prompt,
		...(model === undefined ? {} : { model }),
		...(input.mode === undefined ? {} : { mode: input.mode }),
		...(input.effort === undefined ? {} : { effort: input.effort }),
		...(conversationId === undefined ? {} : { conversationId }),
		...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
		...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
		...(cwd === undefined ? {} : { cwd }),
	};
}

/** Build the exact CLI argument vector for `agy -p`. */
export function buildAntigravityArgs(input: AntigravityDelegateInput): string[] {
	const validated = validateAntigravityInput(input);
	const args = ["-p", validated.prompt, "--output-format", "json"];
	if (validated.model !== undefined) args.push("--model", validated.model);
	if (validated.mode !== undefined) args.push("--mode", validated.mode);
	if (validated.effort !== undefined) args.push("--effort", validated.effort);
	if (validated.conversationId !== undefined) args.push("--conversation", validated.conversationId);
	if (validated.timeoutMs !== undefined) {
		args.push("--print-timeout", `${String(Math.ceil(validated.timeoutMs / 1_000))}s`);
	}
	if (validated.sandbox === true) args.push("--sandbox");
	return args;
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
		return { text: trimmed };
	}
	if (typeof parsed === "string") {
		const text = parsed.trim();
		if (text.length === 0) throw new LlmError("Antigravity CLI returned an empty response", "EMPTY_RESPONSE");
		return { text };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new LlmError("Antigravity CLI returned an unexpected JSON payload", "SERVER");
	}
	const record = parsed as Record<string, unknown>;
	const conversationId = extractConversationId(record);
	const text =
		extractTextField(record["result"]) ??
		extractTextField(record["text"]) ??
		extractTextField(record["response"]) ??
		extractTextField(record["content"]) ??
		extractTextField(record["output"]);
	if (text !== undefined) {
		return {
			text,
			...(conversationId === undefined ? {} : { conversationId }),
		};
	}
	if (record["is_error"] === true || typeof record["error"] === "string") {
		const reason = typeof record["error"] === "string" ? safeMessage(record["error"]) : "unknown error";
		throw new LlmError(`Antigravity CLI reported an error: ${reason}`, "SERVER");
	}
	throw new LlmError("Antigravity CLI returned an empty response", "EMPTY_RESPONSE");
}

function terminateChild(child: ChildProcess): void {
	try {
		child.kill("SIGTERM");
	} catch {
		return;
	}
	const killTimer = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// Process already exited.
		}
	}, SIGKILL_GRACE_MS);
	killTimer.unref?.();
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
				stdio: spawnOptions.stdio,
				shell: false,
			}));

	return {
		run(input: AntigravityDelegateInput, signal?: AbortSignal): Promise<AntigravityDelegateResult> {
			const validated = validateAntigravityInput(input);
			if (signal?.aborted) {
				return Promise.reject(new LlmError("Antigravity CLI invocation was aborted", "TIMEOUT"));
			}
			const args = buildAntigravityArgs(validated);
			const timeoutMs = validated.timeoutMs ?? ANTIGRAVITY_TIMEOUT_MS_DEFAULT;

			return new Promise<AntigravityDelegateResult>((resolve, reject) => {
				let settled = false;
				let stdoutBytes = 0;
				const stdoutChunks: Buffer[] = [];
				let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

				let child: ChildProcess;
				try {
					child = spawnFn(binary, args, {
						...(validated.cwd === undefined ? {} : { cwd: validated.cwd }),
						stdio: ["ignore", "pipe", "pipe"],
						shell: false,
					});
				} catch (error: unknown) {
					const code = (error as NodeJS.ErrnoException | undefined)?.code;
					if (code === "ENOENT") {
						reject(
							new LlmError(
								"Antigravity CLI (agy) was not found on PATH. Install the Antigravity CLI and sign in first.",
								"NO_ADAPTER",
								{ cause: error },
							),
						);
						return;
					}
					reject(
						new LlmError(`Antigravity CLI failed to start (${safeMessage(error)})`, "TRANSPORT", { cause: error }),
					);
					return;
				}

				const cleanup = (): void => {
					if (timeoutHandle !== undefined) {
						clearTimeout(timeoutHandle);
						timeoutHandle = undefined;
					}
					signal?.removeEventListener("abort", onAbort);
				};

				const fail = (error: LlmError): void => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(error);
				};

				const onAbort = (): void => {
					terminateChild(child);
					fail(new LlmError("Antigravity CLI invocation was aborted", "TIMEOUT"));
				};

				signal?.addEventListener("abort", onAbort, { once: true });

				timeoutHandle = setTimeout(() => {
					terminateChild(child);
					fail(new LlmError(`Antigravity CLI timed out after ${String(timeoutMs)}ms`, "TIMEOUT"));
				}, timeoutMs);
				timeoutHandle.unref?.();

				child.stdout?.on("data", (chunk: Buffer | string) => {
					if (settled) return;
					const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
					stdoutBytes += buf.byteLength;
					if (stdoutBytes > MAX_OUTPUT_BYTES) {
						terminateChild(child);
						fail(new LlmError("Antigravity CLI output exceeded the size limit", "SERVER"));
						return;
					}
					stdoutChunks.push(buf);
				});

				// Drain stderr without buffering unbounded data or retaining sensitive output.
				child.stderr?.on("data", () => undefined);

				child.once("error", (error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") {
						fail(
							new LlmError(
								"Antigravity CLI (agy) was not found on PATH. Install the Antigravity CLI and sign in first.",
								"NO_ADAPTER",
								{ cause: error },
							),
						);
						return;
					}
					fail(new LlmError(`Antigravity CLI failed (${safeMessage(error)})`, "TRANSPORT", { cause: error }));
				});

				child.once("close", (code, closeSignal) => {
					if (settled) return;
					if (code !== 0) {
						const reason = code !== null ? `code ${String(code)}` : `signal ${String(closeSignal)}`;
						fail(new LlmError(`Antigravity CLI exited with ${reason}`, "SERVER"));
						return;
					}
					let result: AntigravityDelegateResult;
					try {
						result = parseAntigravityOutput(Buffer.concat(stdoutChunks).toString("utf8"));
					} catch (error: unknown) {
						fail(
							error instanceof LlmError
								? error
								: new LlmError(`Antigravity CLI returned unreadable output (${safeMessage(error)})`, "SERVER", {
										cause: error,
									}),
						);
						return;
					}
					settled = true;
					cleanup();
					resolve(result);
				});
			});
		},
	};
}
