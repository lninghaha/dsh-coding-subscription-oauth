/**
 * ToS-compliant Antigravity subagent delegation runner.
 *
 * Invokes the unmodified local `agy` CLI (`agy -p`) as a child process without
 * extracting OAuth tokens or proxying raw model endpoints.
 * @module dsh-coding-subscription-oauth/antigravity-subagent
 */
import { type ChildProcess } from "node:child_process";
export declare const ANTIGRAVITY_DELEGATE_TOOL = "antigravity_delegate";
export declare const ANTIGRAVITY_PROMPT_MAX_LENGTH = 32000;
export declare const ANTIGRAVITY_MODES: readonly ["plan", "accept-edits", "auto"];
export declare const ANTIGRAVITY_EFFORTS: readonly ["low", "medium", "high", "xhigh", "max"];
export declare const ANTIGRAVITY_TIMEOUT_MS_MIN = 10000;
export declare const ANTIGRAVITY_TIMEOUT_MS_MAX = 1800000;
export declare const ANTIGRAVITY_TIMEOUT_MS_DEFAULT = 300000;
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
export type AntigravitySpawnFn = (command: string, args: readonly string[], options: {
    readonly cwd?: string;
    readonly stdio: ["ignore", "pipe", "pipe"];
    readonly shell: false;
}) => ChildProcess;
export interface AntigravitySubagentRunnerOptions {
    readonly binary?: string;
    readonly spawn?: AntigravitySpawnFn;
}
/** Validate and normalize a delegation input before building CLI flags. */
export declare function validateAntigravityInput(input: AntigravityDelegateInput): AntigravityDelegateInput;
/** Build the exact CLI argument vector for `agy -p`. */
export declare function buildAntigravityArgs(input: AntigravityDelegateInput): string[];
/** Parse JSON or plain-text stdout emitted by `agy -p --output-format json`. */
export declare function parseAntigravityOutput(stdout: string): AntigravityDelegateResult;
/** Construct a runner that executes the local unmodified `agy` binary. */
export declare function createAntigravitySubagentRunner(options?: AntigravitySubagentRunnerOptions): AntigravitySubagentRunner;
//# sourceMappingURL=antigravity-subagent.d.ts.map