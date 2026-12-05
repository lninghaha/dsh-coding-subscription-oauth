import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ANTIGRAVITY_DELEGATE_TOOL,
	ANTIGRAVITY_PROMPT_MAX_LENGTH,
	type AntigravitySpawnFn,
	buildAntigravityArgs,
	createAntigravitySubagentRunner,
	parseAntigravityOutput,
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

class FakeChildProcess extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly killedSignals: string[] = [];

	kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
		this.killedSignals.push(String(signal));
		return true;
	}
}

function fakeExec(signal: AbortSignal = new AbortController().signal): ToolRunContext {
	return {
		callId: "call-agy-1" as ToolRunContext["callId"],
		rootCallId: "call-agy-1" as ToolRunContext["rootCallId"],
		name: ANTIGRAVITY_DELEGATE_TOOL,
		arguments: {},
		signal,
		token: Symbol("tool-token") as ToolRunContext["token"],
		deferContext: () => {},
		concludeTurn: () => {},
	};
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
	readonly names: string[] = [];

	register(definition: ToolDefinition): () => void {
		this.names.push(definition.name);
		return () => {
			const index = this.names.indexOf(definition.name);
			if (index >= 0) this.names.splice(index, 1);
		};
	}
}

afterEach(() => {
	vi.useRealTimers();
});

describe("buildAntigravityArgs", () => {
	it("builds required and optional agy CLI flags", () => {
		expect(buildAntigravityArgs({ prompt: "Summarize the diff" })).toEqual([
			"-p",
			"Summarize the diff",
			"--output-format",
			"json",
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
			"--model",
			"claude-sonnet-4-6",
			"--mode",
			"accept-edits",
			"--effort",
			"high",
			"--conversation",
			"conv-123",
			"--print-timeout",
			"45s",
			"--sandbox",
		]);
	});

	it("rejects empty prompts, oversized prompts, leading-dash flags, and out-of-range timeouts", () => {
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
	it("extracts text and conversation id from JSON payloads and falls back to plain text", () => {
		expect(parseAntigravityOutput('{"result":"Done.","conversation_id":"conv-42"}')).toEqual({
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
	});

	it("rejects empty output and structured error payloads", () => {
		expect(() => parseAntigravityOutput("   ")).toThrowError(/empty response/);
		expect(() => parseAntigravityOutput('{"is_error":true,"error":"quota exceeded"}')).toThrowError(/quota exceeded/);
	});
});

describe("createAntigravitySubagentRunner", () => {
	it("runs agy with shell: false and resolves parsed JSON output", async () => {
		const child = new FakeChildProcess();
		const spawnMock = vi.fn<AntigravitySpawnFn>(() => child as unknown as ChildProcess);
		const runner = createAntigravitySubagentRunner({ spawn: spawnMock });

		const pending = runner.run({ prompt: "Check repo", model: "gemini-3-pro", cwd: "/tmp/work" });
		child.stdout.end('{"result":"All checks passed","conversation_id":"c-1"}');
		child.emit("close", 0, null);

		await expect(pending).resolves.toEqual({ text: "All checks passed", conversationId: "c-1" });
		expect(spawnMock).toHaveBeenCalledWith(
			"agy",
			["-p", "Check repo", "--output-format", "json", "--model", "gemini-3-pro"],
			{ cwd: "/tmp/work", stdio: ["ignore", "pipe", "pipe"], shell: false },
		);
	});

	it("maps ENOENT to NO_ADAPTER and non-zero exit codes to SERVER", async () => {
		const missingChild = new FakeChildProcess();
		const missingRunner = createAntigravitySubagentRunner({
			spawn: () => missingChild as unknown as ChildProcess,
		});
		const missingPromise = missingRunner.run({ prompt: "hi" });
		missingChild.emit("error", Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
		await expect(missingPromise).rejects.toMatchObject({ code: "NO_ADAPTER" });

		const failChild = new FakeChildProcess();
		const failRunner = createAntigravitySubagentRunner({
			spawn: () => failChild as unknown as ChildProcess,
		});
		const failPromise = failRunner.run({ prompt: "hi" });
		failChild.emit("close", 2, null);
		await expect(failPromise).rejects.toMatchObject({ code: "SERVER" });
	});

	it("kills the child process on AbortSignal and timeout", async () => {
		const abortChild = new FakeChildProcess();
		const abortController = new AbortController();
		const abortRunner = createAntigravitySubagentRunner({
			spawn: () => abortChild as unknown as ChildProcess,
		});
		const abortPromise = abortRunner.run({ prompt: "hi" }, abortController.signal);
		abortController.abort();
		await expect(abortPromise).rejects.toMatchObject({ code: "TIMEOUT" });
		expect(abortChild.killedSignals).toContain("SIGTERM");

		vi.useFakeTimers();
		const timeoutChild = new FakeChildProcess();
		const timeoutRunner = createAntigravitySubagentRunner({
			spawn: () => timeoutChild as unknown as ChildProcess,
		});
		const timeoutPromise = timeoutRunner.run({ prompt: "hi", timeoutMs: 10_000 });
		vi.advanceTimersByTime(10_000);
		await expect(timeoutPromise).rejects.toMatchObject({ code: "TIMEOUT" });
		expect(timeoutChild.killedSignals).toContain("SIGTERM");
	});
});

describe("antigravity_delegate tool and capability binding", () => {
	it("fails closed when antigravitySubagent is disabled and delegates when enabled", async () => {
		let current: CapabilitySettings = { ...DEFAULT_CAPABILITY_SETTINGS };
		const run = vi.fn(async () => ({ text: "Delegated result", conversationId: "conv-99" }));
		const tools = await createCapabilityTools({
			current: () => current,
			auth: unusedAuth(),
			attachments: unusedAttachments(),
			imagine: unusedImagine(),
			antigravity: { run },
		});
		const delegate = tools.find((tool) => tool.name === ANTIGRAVITY_DELEGATE_TOOL);
		expect(delegate).toBeDefined();

		await expect(delegate!.execute({ prompt: "hello" }, fakeExec())).rejects.toThrowError(/disabled/);
		expect(run).not.toHaveBeenCalled();

		current = { ...DEFAULT_CAPABILITY_SETTINGS, antigravitySubagent: true };
		const output = await delegate!.execute({ prompt: "hello", mode: "plan" }, fakeExec());
		expect(output).toEqual({ text: "Delegated result", conversationId: "conv-99" });
		expect(run).toHaveBeenCalledWith({ prompt: "hello", mode: "plan" }, expect.any(AbortSignal));
		expect(delegate!.output.render({ prompt: "hello" }, output as { text: string })).toEqual([
			{ type: "text", text: "Delegated result" },
		]);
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
});
