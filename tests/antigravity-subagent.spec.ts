import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Context } from "@deepseek-ai/cordis";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as antigravitySubagent from "../src/antigravity-subagent.ts";
import {
	ANTIGRAVITY_DELEGATE_TOOL,
	ANTIGRAVITY_MAX_RESULT_CHARS,
	ANTIGRAVITY_OUTER_TIMEOUT_GRACE_MS,
	ANTIGRAVITY_PROMPT_MAX_LENGTH,
	type AntigravitySpawnFn,
	buildAntigravityArgs,
	buildAntigravityEnv,
	createAntigravitySubagentRunner,
	parseAntigravityOutput,
	resolveAntigravityCwd,
} from "../src/antigravity-subagent.ts";
import {
	bindCapabilityTools,
	CapabilityRuntimeState,
	type CapabilityToolRegistry,
	capabilityToolEnabled,
} from "../src/capability-runtime.ts";
import { type CapabilitySettings, DEFAULT_CAPABILITY_SETTINGS } from "../src/capability-settings.ts";
import { type CapabilityImagineClient, createCapabilityTools } from "../src/capability-tools.ts";
import type { CodexAuthSession } from "../src/codex-http.ts";
import type { CodexImageAttachmentStore } from "../src/codex-images.ts";
import { apply } from "../src/index.ts";
import { GrokBuildSession } from "../src/session.ts";

class FakeChildProcess extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly killedSignals: string[] = [];
	pid = 42_420;

	kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
		this.killedSignals.push(String(signal));
		return true;
	}
}

function fakeExec(signal: AbortSignal = new AbortController().signal, session?: unknown): ToolRunContext {
	return {
		callId: "call-agy-1" as ToolRunContext["callId"],
		rootCallId: "call-agy-1" as ToolRunContext["rootCallId"],
		name: ANTIGRAVITY_DELEGATE_TOOL,
		arguments: {},
		signal,
		token: Symbol("tool-token") as ToolRunContext["token"],
		deferContext: () => {},
		concludeTurn: () => {},
		...(session === undefined ? {} : { agent: { options: {}, session } }),
	} as unknown as ToolRunContext;
}

function unusedAuth(): CodexAuthSession {
	return {
		credential: async () => {
			throw new Error("unused auth");
		},
		refresh: async () => {
			throw new Error("unused auth");
		},
	} as unknown as CodexAuthSession;
}

function unusedAttachments(): CodexImageAttachmentStore {
	return {
		imageLimits: { maxImageBytes: 0, maxImagesPerMessage: 0, maxMessageImageBytes: 0, mediaTypes: [] },
		validateImage: async () => {
			throw new Error("unused attachments");
		},
		saveImage: async () => {
			throw new Error("unused attachments");
		},
		readImage: async () => {
			throw new Error("unused attachments");
		},
	};
}

function unusedImagine(): CapabilityImagineClient {
	return {
		generateImage: async () => {
			throw new Error("unused imagine");
		},
		startVideo: async () => {
			throw new Error("unused imagine");
		},
		videoStatus: async () => {
			throw new Error("unused imagine");
		},
	};
}

class FakeToolRegistry implements CapabilityToolRegistry {
	readonly definitions = new Map<string, ToolDefinition>();

	get names(): string[] {
		return [...this.definitions.keys()];
	}

	register(definition: ToolDefinition): () => void {
		this.definitions.set(definition.name, definition);
		return () => {
			this.definitions.delete(definition.name);
		};
	}
}

function createSpawnLatch(): { spawned: Promise<void>; notifySpawned: () => void } {
	let notifySpawned!: () => void;
	const spawned = new Promise<void>((resolveSpawn) => {
		notifySpawned = resolveSpawn;
	});
	return { spawned, notifySpawned };
}

const tempDirs: string[] = [];

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

describe("buildAntigravityArgs", () => {
	it("defaults to sandboxed plan mode with default print-timeout and forwards optional flags", () => {
		expect(buildAntigravityArgs({ prompt: "Summarize the diff" })).toEqual([
			"-p",
			"Summarize the diff",
			"--output-format",
			"json",
			"--mode",
			"plan",
			"--print-timeout",
			"300s",
			"--sandbox",
		]);
		expect(
			buildAntigravityArgs({
				prompt: "Fix tests",
				model: "claude-sonnet-4-6",
				mode: "accept-edits",
				effort: "high",
				conversationId: "conv-123",
				timeoutMs: 45_000,
				sandbox: true,
			}),
		).toEqual([
			"-p",
			"Fix tests",
			"--output-format",
			"json",
			"--mode",
			"accept-edits",
			"--print-timeout",
			"45s",
			"--model",
			"claude-sonnet-4-6",
			"--effort",
			"high",
			"--conversation",
			"conv-123",
			"--sandbox",
		]);
		expect(buildAntigravityArgs({ prompt: "Read only", mode: "plan", sandbox: false })).toEqual([
			"-p",
			"Read only",
			"--output-format",
			"json",
			"--mode",
			"plan",
			"--print-timeout",
			"300s",
		]);
	});

	it("rejects unsafe modes without sandbox, empty/oversized prompts, leading-dash flags, and invalid timeouts", () => {
		expect(() => buildAntigravityArgs({ prompt: "edit", mode: "accept-edits", sandbox: false })).toThrowError(
			/require sandbox/,
		);
		expect(() => buildAntigravityArgs({ prompt: "auto", mode: "auto", sandbox: false })).toThrowError(
			/require sandbox/,
		);
		expect(() => buildAntigravityArgs({ prompt: "   " })).toThrowError(LlmError);
		expect(() => buildAntigravityArgs({ prompt: "x".repeat(ANTIGRAVITY_PROMPT_MAX_LENGTH + 1) })).toThrowError(
			/cannot exceed/,
		);
		expect(() => buildAntigravityArgs({ prompt: "ok", model: "--dangerously-skip-permissions" })).toThrowError(
			/must not start with '-'/,
		);
		expect(() => buildAntigravityArgs({ prompt: "ok", conversationId: "-evil" })).toThrowError(
			/must not start with '-'/,
		);
		expect(() => buildAntigravityArgs({ prompt: "ok", timeoutMs: 1_000 })).toThrowError(/timeoutMs/);
	});
});

describe("parseAntigravityOutput", () => {
	it("parses real agy SUCCESS JSON, content arrays, and plain-text fallbacks, truncating above 64 KB", () => {
		expect(
			parseAntigravityOutput(
				JSON.stringify({
					conversation_id: "conv-42",
					status: "SUCCESS",
					response: "Done.",
				}),
			),
		).toEqual({
			text: "Done.",
			conversationId: "conv-42",
		});
		expect(
			parseAntigravityOutput(
				JSON.stringify({
					content: [
						{ type: "text", text: "Part 1" },
						{ type: "text", text: "Part 2" },
					],
				}),
			),
		).toEqual({ text: "Part 1\nPart 2" });
		expect(parseAntigravityOutput("Plain text answer")).toEqual({ text: "Plain text answer" });

		const huge = "a".repeat(ANTIGRAVITY_MAX_RESULT_CHARS + 500);
		const truncated = parseAntigravityOutput(JSON.stringify({ status: "SUCCESS", response: huge }));
		expect(truncated.text.length).toBeLessThan(ANTIGRAVITY_MAX_RESULT_CHARS + 64);
		expect(truncated.text).toContain(`[truncated to ${String(ANTIGRAVITY_MAX_RESULT_CHARS)} characters]`);
	});

	it("ignores message on SUCCESS status and surfaces message when status is not SUCCESS", () => {
		expect(
			parseAntigravityOutput(
				JSON.stringify({
					status: "SUCCESS",
					response: "Done.",
					message: "Informational notice",
				}),
			),
		).toEqual({ text: "Done." });

		expect(() =>
			parseAntigravityOutput(
				JSON.stringify({
					status: "ERROR",
					message: "bad request",
				}),
			),
		).toThrowError(expect.objectContaining({ code: "SERVER", message: expect.stringContaining("bad request") }));
	});

	it("fails on print_timeout with partial output, ERROR status, and empty responses", () => {
		expect(() =>
			parseAntigravityOutput(
				JSON.stringify({
					status: "ERROR",
					finished_reason: "print_timeout",
					response: "1\n2\n3",
				}),
			),
		).toThrowError(expect.objectContaining({ code: "TIMEOUT" }));

		expect(() =>
			parseAntigravityOutput(
				JSON.stringify({
					status: "ERROR",
					error: 'conversation "bad" not found',
				}),
			),
		).toThrowError(expect.objectContaining({ code: "SERVER", message: expect.stringContaining("not found") }));

		expect(() => parseAntigravityOutput("   ")).toThrowError(expect.objectContaining({ code: "EMPTY_RESPONSE" }));
	});
});

describe("resolveAntigravityCwd and buildAntigravityEnv", () => {
	it("confines cwd inside allowedRoot and rejects missing or escaping paths with INVALID_ARGS", async () => {
		const root = await mkdtemp(join(tmpdir(), "agy-ws-"));
		const outside = await mkdtemp(join(tmpdir(), "agy-outside-"));
		tempDirs.push(root, outside);
		const sub = join(root, "sub");
		await mkdir(sub);
		const realRoot = await realpath(root);
		const realSub = await realpath(sub);

		await expect(resolveAntigravityCwd(undefined, root)).resolves.toBe(realRoot);
		await expect(resolveAntigravityCwd("sub", root)).resolves.toBe(realSub);
		await expect(resolveAntigravityCwd("../", root)).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(resolveAntigravityCwd(outside, root)).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(resolveAntigravityCwd(join(root, "missing"), root)).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(resolveAntigravityCwd(undefined, undefined)).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(resolveAntigravityCwd("/definitely/missing/dir")).rejects.toMatchObject({ code: "INVALID_ARGS" });
	});

	it("allows only safe environment variables and strips provider secrets", () => {
		const env = buildAntigravityEnv({
			PATH: "/usr/bin",
			HOME: "/home/user",
			LC_ALL: "en_US.UTF-8",
			XDG_CONFIG_HOME: "/home/user/.config",
			ANTIGRAVITY_PROFILE: "work",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			all_proxy: "socks5://127.0.0.1:1081",
			OPENAI_API_KEY: "sk-secret",
			XAI_API_KEY: "xai-secret",
			ANTHROPIC_API_KEY: "sk-ant-secret",
		});
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/home/user",
			LC_ALL: "en_US.UTF-8",
			XDG_CONFIG_HOME: "/home/user/.config",
			ANTIGRAVITY_PROFILE: "work",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			all_proxy: "socks5://127.0.0.1:1081",
		});
	});
});

describe("createAntigravitySubagentRunner", () => {
	it("runs detached with shell: false and sanitized env, returning parsed response", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-run-"));
		tempDirs.push(workspace);
		const realWorkspace = await realpath(workspace);

		const child = new FakeChildProcess();
		const { spawned, notifySpawned } = createSpawnLatch();
		const spawnMock = vi.fn<AntigravitySpawnFn>(() => {
			notifySpawned();
			return child as unknown as ChildProcess;
		});
		const killGroup = vi.fn();
		const runner = createAntigravitySubagentRunner({
			spawn: spawnMock,
			killProcessGroup: killGroup,
			baseEnv: { PATH: "/usr/bin", HOME: "/home/u", OPENAI_API_KEY: "sk-secret" },
		});

		const pending = runner.run({ prompt: "Check repo", model: "gemini-3-pro", allowedRoot: workspace });
		await spawned;
		child.stdout.end('{"conversation_id":"c-1","status":"SUCCESS","response":"All checks passed"}');
		child.emit("close", 0, null);

		await expect(pending).resolves.toEqual({ text: "All checks passed", conversationId: "c-1" });
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGTERM");
		expect(spawnMock).toHaveBeenCalledWith(
			"agy",
			[
				"-p",
				"Check repo",
				"--output-format",
				"json",
				"--mode",
				"plan",
				"--print-timeout",
				"300s",
				"--model",
				"gemini-3-pro",
				"--sandbox",
			],
			{
				cwd: realWorkspace,
				env: { PATH: "/usr/bin", HOME: "/home/u" },
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
			},
		);
	});

	it("surfaces agy JSON error message on exit code 1 and omits spawnargs cause on ENOENT", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-err-"));
		tempDirs.push(workspace);
		const failChild = new FakeChildProcess();
		const failLatch = createSpawnLatch();
		const failKillGroup = vi.fn();
		const failRunner = createAntigravitySubagentRunner({
			spawn: () => {
				failLatch.notifySpawned();
				return failChild as unknown as ChildProcess;
			},
			killProcessGroup: failKillGroup,
		});
		const failPromise = failRunner.run({ prompt: "hi", allowedRoot: workspace });
		await failLatch.spawned;
		failChild.stdout.end('{"status":"ERROR","error":"conversation \\"conv-1\\" not found"}');
		failChild.emit("close", 1, null);
		await expect(failPromise).rejects.toMatchObject({
			code: "SERVER",
			message: expect.stringContaining('conversation "conv-1" not found'),
		});
		expect(failKillGroup).toHaveBeenCalledWith(42_420, "SIGTERM");

		const missingChild = new FakeChildProcess();
		const missingLatch = createSpawnLatch();
		const missingRunner = createAntigravitySubagentRunner({
			spawn: () => {
				missingLatch.notifySpawned();
				return missingChild as unknown as ChildProcess;
			},
			killProcessGroup: vi.fn(),
		});
		const missingPromise = missingRunner.run({ prompt: "super-secret-prompt", allowedRoot: workspace });
		await missingLatch.spawned;
		const enoent = Object.assign(new Error("spawn agy ENOENT"), {
			code: "ENOENT",
			spawnargs: ["-p", "super-secret-prompt"],
		});
		missingChild.emit("error", enoent);
		try {
			await missingPromise;
			throw new Error("expected rejection");
		} catch (error) {
			expect(error).toMatchObject({ code: "NO_ADAPTER" });
			expect((error as Error).cause).toBeUndefined();
		}
	});

	it("waits for child close on AbortSignal, kills the process group, escalates SIGKILL on close, and rejects with ABORTED", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-abort-"));
		tempDirs.push(workspace);
		const abortChild = new FakeChildProcess();
		const { spawned, notifySpawned } = createSpawnLatch();
		const killGroup = vi.fn();
		const abortController = new AbortController();
		const runner = createAntigravitySubagentRunner({
			spawn: () => {
				notifySpawned();
				return abortChild as unknown as ChildProcess;
			},
			killProcessGroup: killGroup,
		});

		let settled = false;
		const promise = runner.run({ prompt: "hi", allowedRoot: workspace }, abortController.signal).finally(() => {
			settled = true;
		});
		await spawned;

		abortController.abort();
		await Promise.resolve();
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGTERM");
		expect(settled).toBe(false);

		abortChild.emit("close", null, "SIGTERM");
		await expect(promise).rejects.toMatchObject({ code: "ABORTED" });
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGKILL");
	});

	it("waits timeoutMs + grace, escalates SIGTERM to SIGKILL after 2s, and rejects with TIMEOUT after close", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-timeout-"));
		tempDirs.push(workspace);
		vi.useFakeTimers();
		const timeoutChild = new FakeChildProcess();
		const { spawned, notifySpawned } = createSpawnLatch();
		const killGroup = vi.fn();
		const runner = createAntigravitySubagentRunner({
			spawn: () => {
				notifySpawned();
				return timeoutChild as unknown as ChildProcess;
			},
			killProcessGroup: killGroup,
		});

		let settled = false;
		const promise = runner.run({ prompt: "hi", timeoutMs: 10_000, allowedRoot: workspace }).catch((error) => {
			settled = true;
			return error;
		});
		await spawned;

		await vi.advanceTimersByTimeAsync(10_000 + ANTIGRAVITY_OUTER_TIMEOUT_GRACE_MS);
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGTERM");
		expect(settled).toBe(false);

		await vi.advanceTimersByTimeAsync(2_000);
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGKILL");
		expect(settled).toBe(false);

		timeoutChild.emit("close", null, "SIGKILL");
		const err = await promise;
		expect(err).toMatchObject({ code: "TIMEOUT" });
	});

	it("terminates and rejects with SERVER when stdout exceeds 2 MiB", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-big-"));
		tempDirs.push(workspace);
		const bigChild = new FakeChildProcess();
		const { spawned, notifySpawned } = createSpawnLatch();
		const killGroup = vi.fn();
		const runner = createAntigravitySubagentRunner({
			spawn: () => {
				notifySpawned();
				return bigChild as unknown as ChildProcess;
			},
			killProcessGroup: killGroup,
		});

		const promise = runner.run({ prompt: "big", allowedRoot: workspace });
		await spawned;
		bigChild.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 1, 97));
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGTERM");
		bigChild.emit("close", null, "SIGTERM");
		await expect(promise).rejects.toMatchObject({ code: "SERVER", message: expect.stringContaining("size limit") });
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGKILL");
	});

	it("aborts in-flight invocations on abortActive() and dispose()", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-dispose-"));
		tempDirs.push(workspace);
		const child1 = new FakeChildProcess();
		const child2 = new FakeChildProcess();
		const children = [child1, child2];
		const latch1 = createSpawnLatch();
		const latch2 = createSpawnLatch();
		const latches = [latch1, latch2];
		const killGroup = vi.fn();
		const runner = createAntigravitySubagentRunner({
			spawn: () => {
				latches.shift()!.notifySpawned();
				return children.shift()! as unknown as ChildProcess;
			},
			killProcessGroup: killGroup,
		});

		const p1 = runner.run({ prompt: "first", allowedRoot: workspace });
		await latch1.spawned;
		runner.abortActive();
		expect(killGroup).toHaveBeenCalledWith(42_420, "SIGTERM");
		child1.emit("close", null, "SIGTERM");
		await expect(p1).rejects.toMatchObject({ code: "ABORTED" });

		const p2 = runner.run({ prompt: "second", allowedRoot: workspace });
		await latch2.spawned;
		runner.dispose();
		child2.emit("close", null, "SIGTERM");
		await expect(p2).rejects.toMatchObject({ code: "ABORTED" });
		await expect(runner.run({ prompt: "after dispose", allowedRoot: workspace })).rejects.toMatchObject({
			code: "ABORTED",
		});
	});

	it("abortActiveEdits() aborts only non-plan edit runs while leaving plan runs intact", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-abort-edits-"));
		tempDirs.push(workspace);
		const planChild = new FakeChildProcess();
		planChild.pid = 42_421;
		const editChild = new FakeChildProcess();
		editChild.pid = 42_422;
		const children = [planChild, editChild];
		const planLatch = createSpawnLatch();
		const editLatch = createSpawnLatch();
		const latches = [planLatch, editLatch];
		const killGroup = vi.fn();
		const runner = createAntigravitySubagentRunner({
			spawn: () => {
				latches.shift()!.notifySpawned();
				return children.shift()! as unknown as ChildProcess;
			},
			killProcessGroup: killGroup,
		});

		const planPromise = runner.run({ prompt: "read", mode: "plan", allowedRoot: workspace });
		await planLatch.spawned;
		const editPromise = runner.run({ prompt: "write", mode: "accept-edits", allowedRoot: workspace });
		await editLatch.spawned;

		runner.abortActiveEdits();
		expect(killGroup).toHaveBeenCalledWith(42_422, "SIGTERM");
		expect(killGroup).not.toHaveBeenCalledWith(42_421, "SIGTERM");

		editChild.emit("close", null, "SIGTERM");
		await expect(editPromise).rejects.toMatchObject({ code: "ABORTED" });

		planChild.stdout.end('{"status":"SUCCESS","response":"Plan completed"}');
		planChild.emit("close", 0, null);
		await expect(planPromise).resolves.toEqual({ text: "Plan completed" });
	});
});

describe.skipIf(process.platform === "win32")("POSIX real process-group cleanup (R1 & R2)", () => {
	async function waitForPidFile(pidFile: string): Promise<number> {
		let pid = 0;
		await vi.waitFor(
			async () => {
				const raw = (await readFile(pidFile, "utf8")).trim();
				const parsed = Number.parseInt(raw, 10);
				expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
				pid = parsed;
			},
			{ timeout: 3_000, interval: 25 },
		);
		return pid;
	}

	async function waitForProcessExit(pid: number): Promise<void> {
		await vi.waitFor(
			() => {
				let alive = false;
				try {
					process.kill(pid, 0);
					alive = true;
				} catch (error) {
					expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
				}
				expect(alive).toBe(false);
			},
			{ timeout: 3_000, interval: 25 },
		);
	}

	it("R1: sends SIGKILL to the process group on close after termination so SIGTERM-ignoring grandchildren die", async () => {
		const dir = await mkdtemp(join(tmpdir(), "agy-posix-r1-"));
		tempDirs.push(dir);
		const pidFile = join(dir, "grandchild.pid");
		const script = join(dir, "fake-agy-r1.sh");
		await writeFile(
			script,
			[
				"#!/bin/sh",
				`sh -c 'trap "" TERM; sleep 60' </dev/null >/dev/null 2>&1 &`,
				`echo $! > "${pidFile}"`,
				"trap 'exit 0' TERM",
				"while :; do sleep 1; done",
			].join("\n"),
			"utf8",
		);
		await chmod(script, 0o755);

		const runner = createAntigravitySubagentRunner({ binary: script });
		const controller = new AbortController();
		const pending = runner.run({ prompt: "r1", allowedRoot: dir }, controller.signal);

		let grandchildPid: number | undefined;
		try {
			grandchildPid = await waitForPidFile(pidFile);
			expect(() => process.kill(grandchildPid!, 0)).not.toThrow();

			controller.abort();
			await expect(pending).rejects.toMatchObject({ code: "ABORTED" });
			await waitForProcessExit(grandchildPid);
		} finally {
			if (grandchildPid !== undefined) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});

	it("R2: sends best-effort SIGTERM to the process group after normal close so background children do not linger", async () => {
		const dir = await mkdtemp(join(tmpdir(), "agy-posix-r2-"));
		tempDirs.push(dir);
		const pidFile = join(dir, "grandchild.pid");
		const script = join(dir, "fake-agy-r2.sh");
		await writeFile(
			script,
			[
				"#!/bin/sh",
				"sleep 60 </dev/null >/dev/null 2>&1 &",
				`echo $! > "${pidFile}"`,
				'printf \'{"status":"SUCCESS","response":"done"}\\n\'',
				"exit 0",
			].join("\n"),
			"utf8",
		);
		await chmod(script, 0o755);

		const runner = createAntigravitySubagentRunner({ binary: script });
		let grandchildPid: number | undefined;
		try {
			const result = await runner.run({ prompt: "r2", allowedRoot: dir });
			expect(result).toEqual({ text: "done" });
			grandchildPid = await waitForPidFile(pidFile);
			await waitForProcessExit(grandchildPid);
		} finally {
			if (grandchildPid !== undefined) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});
});

describe("antigravity_delegate tool, workspace binding, and plugin lifecycle", () => {
	it("fails closed when disabled, enforces session workspace, and delegates when enabled", async () => {
		let current: CapabilitySettings = { ...DEFAULT_CAPABILITY_SETTINGS };
		const run = vi.fn(async () => ({ text: "Delegated result", conversationId: "conv-99" }));
		const tools = await createCapabilityTools({
			current: () => current,
			auth: unusedAuth(),
			attachments: unusedAttachments(),
			imagine: unusedImagine(),
			antigravity: { run, abortActive: vi.fn(), abortActiveEdits: vi.fn(), dispose: vi.fn() },
			resolveAntigravityWorkspace: (exec) => (exec.agent?.session ? "/tmp/session-ws" : undefined),
		});
		const delegate = tools.find((tool) => tool.name === ANTIGRAVITY_DELEGATE_TOOL);
		expect(delegate).toBeDefined();

		await expect(delegate!.execute({ prompt: "hello" }, fakeExec())).rejects.toThrowError(/disabled/);
		expect(run).not.toHaveBeenCalled();

		current = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true };
		await expect(delegate!.execute({ prompt: "hello" }, fakeExec())).rejects.toMatchObject({ code: "INVALID_ARGS" });

		const output = await delegate!.execute({ prompt: "hello", mode: "plan" }, fakeExec(undefined, { id: "s1" }));
		expect(output).toEqual({ text: "Delegated result", conversationId: "conv-99" });
		expect(run).toHaveBeenCalledWith(
			{ prompt: "hello", mode: "plan", sandbox: true, allowedRoot: "/tmp/session-ws" },
			expect.any(AbortSignal),
		);
		expect(delegate!.output.render({ prompt: "hello" }, output as { text: string })).toEqual([
			{ type: "text", text: "Delegated result" },
		]);

		// R3: non-plan edit modes fail closed unless antigravityAllowEdits is enabled.
		await expect(
			delegate!.execute({ prompt: "edit", mode: "accept-edits" }, fakeExec(undefined, { id: "s1" })),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(
			delegate!.execute({ prompt: "auto", mode: "auto" }, fakeExec(undefined, { id: "s1" })),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		expect(run).toHaveBeenCalledTimes(1);

		current = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true, antigravityAllowEdits: true };
		await delegate!.execute({ prompt: "edit", mode: "accept-edits" }, fakeExec(undefined, { id: "s1" }));
		await delegate!.execute({ prompt: "auto", mode: "auto" }, fakeExec(undefined, { id: "s1" }));
		expect(run).toHaveBeenCalledTimes(3);

		// Fails closed when resolveAntigravityWorkspace is omitted.
		const toolsWithoutWorkspace = await createCapabilityTools({
			current: () => current,
			auth: unusedAuth(),
			attachments: unusedAttachments(),
			imagine: unusedImagine(),
			antigravity: { run, abortActive: vi.fn(), abortActiveEdits: vi.fn(), dispose: vi.fn() },
		});
		const delegateNoWs = toolsWithoutWorkspace.find((tool) => tool.name === ANTIGRAVITY_DELEGATE_TOOL);
		await expect(delegateNoWs!.execute({ prompt: "hello" }, fakeExec(undefined, { id: "s1" }))).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	});

	it("registers and unregisters dynamically as antigravitySubagent toggles", () => {
		const state = new CapabilityRuntimeState();
		const registry = new FakeToolRegistry();
		const dispose = bindCapabilityTools(state, registry, [{ name: ANTIGRAVITY_DELEGATE_TOOL } as ToolDefinition]);

		expect(capabilityToolEnabled(ANTIGRAVITY_DELEGATE_TOOL, DEFAULT_CAPABILITY_SETTINGS)).toBe(false);
		expect(registry.names).toEqual([]);

		state.set({ ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true });
		expect(registry.names).toEqual([ANTIGRAVITY_DELEGATE_TOOL]);

		state.set({ ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: false });
		expect(registry.names).toEqual([]);
		dispose();
	});

	it("registers through apply() tools inject, aborts active child on disable, and disposes on unload", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "agy-plugin-ws-"));
		tempDirs.push(workspace);
		vi.spyOn(GrokBuildSession.prototype, "loadCachedCatalog").mockResolvedValue(undefined);
		vi.spyOn(GrokBuildSession.prototype, "refreshLiveCatalog").mockResolvedValue(undefined);
		const abortActiveSpy = vi.fn();
		const abortActiveEditsSpy = vi.fn();
		const disposeSpy = vi.fn();
		const runSpy = vi.fn(async () => ({ text: "ok" }));
		vi.spyOn(antigravitySubagent, "createAntigravitySubagentRunner").mockReturnValue({
			run: runSpy,
			abortActive: abortActiveSpy,
			abortActiveEdits: abortActiveEditsSpy,
			dispose: disposeSpy,
		});

		const toolRegistry = new FakeToolRegistry();
		const toolDisposers: Array<() => void> = [];
		const ownerDisposers: Array<() => unknown> = [];
		let settingsWatcher: ((next: unknown, prev: unknown) => void) | undefined;
		let currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: false };
		const sessionObj = { id: "sess-1" };

		const toolsCtx = {
			get: vi.fn((service: string) => {
				if (service === "tools") return toolRegistry;
				if (service === "workingDirectory") return { get: (s: unknown) => (s === sessionObj ? workspace : undefined) };
				return undefined;
			}),
			effect: vi.fn((fn: () => () => void) => {
				toolDisposers.push(fn());
			}),
		};
		const settingsService = {
			writable: true,
			register: vi.fn(() => ({
				get: () => currentSettings,
				watch: (cb: (next: unknown, prev: unknown) => void) => {
					settingsWatcher = cb;
					return () => {
						settingsWatcher = undefined;
					};
				},
				update: vi.fn(),
				replace: vi.fn(),
			})),
		};
		const webServer = {
			register: vi.fn(() => vi.fn()),
		};
		let toolsInjectReady: Promise<unknown> | undefined;
		const rootCtx = {
			webServer,
			logger: () => ({ warn: vi.fn(), info: vi.fn() }),
			emit: vi.fn(),
			get: vi.fn((service: string) => (service === "webServer" ? webServer : undefined)),
			effect: vi.fn((fn: () => () => unknown) => {
				const disposer = fn();
				if (typeof disposer === "function") ownerDisposers.push(disposer);
			}),
			inject: vi.fn((services: readonly string[], cb: (ctx: unknown) => unknown) => {
				if (services.length === 0) {
					const done = Promise.resolve().then(() => cb(rootCtx));
					return { await: () => done, dispose: async () => {} };
				}
				if (services.length === 1 && services[0] === "settings") {
					cb({
						get: (s: string) => (s === "settings" ? settingsService : undefined),
						effect: (fn: () => () => void) => ownerDisposers.push(fn()),
					});
				}
				if (services.length === 1 && services[0] === "tools") {
					toolsInjectReady = Promise.resolve(cb(toolsCtx));
				}
				return { await: async () => {}, dispose: async () => {} };
			}),
		} as unknown as Context;

		apply(rootCtx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		await toolsInjectReady;
		expect(toolRegistry.names).toEqual([]);

		currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true };
		settingsWatcher?.(currentSettings, DEFAULT_CAPABILITY_SETTINGS);
		await vi.waitFor(() => expect(toolRegistry.names).toEqual([ANTIGRAVITY_DELEGATE_TOOL]));

		// Turning antigravityAllowEdits off aborts only edit-mode runs while keeping the tool registered.
		currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true, antigravityAllowEdits: true };
		settingsWatcher?.(currentSettings, { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true });
		currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true, antigravityAllowEdits: false };
		settingsWatcher?.(currentSettings, {
			...DEFAULT_CAPABILITY_SETTINGS,
			antigravitySubagent: true,
			antigravityAllowEdits: true,
		});
		expect(toolRegistry.names).toEqual([ANTIGRAVITY_DELEGATE_TOOL]);
		expect(abortActiveEditsSpy).toHaveBeenCalledOnce();
		expect(abortActiveSpy).not.toHaveBeenCalled();

		// Turning the toggle off unregisters the tool and aborts any active child.
		currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: false };
		settingsWatcher?.(currentSettings, { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true });
		expect(toolRegistry.names).toEqual([]);
		expect(abortActiveSpy).toHaveBeenCalledOnce();

		// Re-enable then unload plugin cleanly.
		currentSettings = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true };
		settingsWatcher?.(currentSettings, DEFAULT_CAPABILITY_SETTINGS);
		expect(toolRegistry.names).toEqual([ANTIGRAVITY_DELEGATE_TOOL]);

		for (const dispose of toolDisposers) dispose();
		expect(toolRegistry.names).toEqual([]);
		expect(disposeSpy).toHaveBeenCalledOnce();
		for (const dispose of ownerDisposers) await dispose();
	});
});
