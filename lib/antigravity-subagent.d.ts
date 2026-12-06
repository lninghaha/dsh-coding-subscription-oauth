/**
 * ToS-compliant Antigravity subagent delegation runner.
 *
 * Invokes the unmodified local `agy` CLI (`agy -p`) as a child process without
 * extracting OAuth tokens or proxying raw model endpoints.
 * @module dsh-coding-subscription-oauth/antigravity-subagent
 */
import { type ChildProcess } from "node:child_process";
import { LlmError } from "@deepseek-ai/dsh-llm";
export declare const ANTIGRAVITY_DELEGATE_TOOL = "antigravity_delegate";
export declare const ANTIGRAVITY_PROMPT_MAX_LENGTH = 32000;
export declare const ANTIGRAVITY_MODES: readonly ["plan", "accept-edits", "auto"];
export declare const ANTIGRAVITY_EFFORTS: readonly ["low", "medium", "high", "xhigh", "max"];
export declare const ANTIGRAVITY_DEFAULT_MODE: "plan";
export declare const ANTIGRAVITY_DEFAULT_SANDBOX = true;
export declare const ANTIGRAVITY_TIMEOUT_MS_MIN = 10000;
export declare const ANTIGRAVITY_TIMEOUT_MS_MAX = 1800000;
export declare const ANTIGRAVITY_TIMEOUT_MS_DEFAULT = 300000;
export declare const ANTIGRAVITY_OUTER_TIMEOUT_GRACE_MS = 15000;
export declare const ANTIGRAVITY_MAX_RESULT_CHARS = 65536;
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
    dispose(): void;
}
export type AntigravitySpawnFn = (command: string, args: readonly string[], options: {
    readonly cwd?: string;
    readonly env: Record<string, string>;
    readonly detached: boolean;
    readonly stdio: ["ignore", "pipe", "pipe"];
    readonly shell: false;
}) => ChildProcess;
export interface AntigravitySubagentRunnerOptions {
    readonly binary?: string;
    readonly spawn?: AntigravitySpawnFn;
    readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
    readonly baseEnv?: NodeJS.ProcessEnv;
}
/** Validate and normalize a delegation input before building CLI flags. */
export declare function validateAntigravityInput(input: AntigravityDelegateInput): AntigravityDelegateInput;
/** Build the exact CLI argument vector for `agy -p`. */
export declare function buildAntigravityArgs(input: AntigravityDelegateInput): string[];
/** Build an allowlisted environment object so host provider keys do not leak to `agy`. */
export declare function buildAntigravityEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string>;
/** Resolve and validate `cwd` (and confine it inside `allowedRoot` when supplied) before spawning. */
export declare function resolveAntigravityCwd(cwd?: string, allowedRoot?: string): Promise<string | undefined>;
/** Extract structured error info from stdout when `agy` exits non-zero. */
export declare function extractAntigravityError(stdout: string): LlmError | undefined;
/** Parse JSON or plain-text stdout emitted by `agy -p --output-format json`. */
export declare function parseAntigravityOutput(stdout: string): AntigravityDelegateResult;
/** Construct a runner that executes the local unmodified `agy` binary. */
export declare function createAntigravitySubagentRunner(options?: AntigravitySubagentRunnerOptions): AntigravitySubagentRunner;
//# sourceMappingURL=antigravity-subagent.d.ts.map