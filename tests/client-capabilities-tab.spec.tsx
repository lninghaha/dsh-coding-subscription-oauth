/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CapabilitiesTab } from "../src/client/components/CapabilitiesTab.tsx";
import { AccountsTab } from "../src/client/components/AccountsTab.tsx";
import { en } from "../src/client/locales.ts";
import { emptyCapabilitySettings } from "../src/client/parsers.ts";
import type { CodingOAuthStatus } from "../src/client/types.ts";

afterEach(cleanup);

it("enables the Antigravity subagent toggle even when Codex is signed out and wires ARIA attributes", () => {
	const onPatchCapability = vi.fn(async () => true);
	const { rerender } = render(
		createElement(CapabilitiesTab, {
			t: (key) => en[key],
			capabilities: {
				value: emptyCapabilitySettings(),
				revision: 1,
				writable: true,
			},
			capabilitiesError: undefined,
			capabilitiesBusy: false,
			imagine: { configured: false, source: "none", writable: false },
			imagineError: undefined,
			codexSignedIn: false,
			onRetry: vi.fn(),
			onOpenAccounts: vi.fn(),
			onFocusDependency: vi.fn(),
			onPatchCapability,
		}),
	);

	const agySwitch = screen.getByRole("switch", { name: en.capAntigravitySubagent }) as HTMLButtonElement;
	expect(agySwitch.disabled).toBe(false);
	expect(agySwitch.getAttribute("aria-checked")).toBe("false");
	expect(agySwitch.getAttribute("aria-describedby")).toBe("cap-hint-antigravitySubagent");

	const hint = document.getElementById("cap-hint-antigravitySubagent");
	expect(hint?.textContent).toContain("sandboxed plan mode");

	const label = screen.getByText(en.capAntigravitySubagent).closest("label");
	expect(label?.getAttribute("for")).toBe(agySwitch.id);

	const allowEditsSwitch = screen.getByRole("switch", { name: en.capAntigravityAllowEdits }) as HTMLButtonElement;
	expect(allowEditsSwitch.disabled).toBe(true);
	expect(document.getElementById("cap-hint-antigravityAllowEdits")?.textContent).toBe(en.requiresAntigravitySubagent);

	fireEvent.click(agySwitch);
	expect(onPatchCapability).toHaveBeenCalledWith("antigravitySubagent", true);

	rerender(
		createElement(CapabilitiesTab, {
			t: (key) => en[key],
			capabilities: {
				value: { ...emptyCapabilitySettings(), antigravitySubagent: true },
				revision: 2,
				writable: true,
			},
			capabilitiesError: undefined,
			capabilitiesBusy: false,
			imagine: { configured: false, source: "none", writable: false },
			imagineError: undefined,
			codexSignedIn: false,
			onRetry: vi.fn(),
			onOpenAccounts: vi.fn(),
			onFocusDependency: vi.fn(),
			onPatchCapability,
		}),
	);

	const enabledAllowEditsSwitch = screen.getByRole("switch", { name: en.capAntigravityAllowEdits }) as HTMLButtonElement;
	expect(enabledAllowEditsSwitch.disabled).toBe(false);
	expect(document.getElementById("cap-hint-antigravityAllowEdits")?.textContent).toBe(en.capAntigravityAllowEditsHint);

	fireEvent.click(enabledAllowEditsSwitch);
	expect(onPatchCapability).toHaveBeenCalledWith("antigravityAllowEdits", true);
});

it("renders only Antigravity switches when scope is antigravity", () => {
	render(
		createElement(CapabilitiesTab, {
			scope: "antigravity",
			t: (key) => en[key],
			capabilities: {
				value: emptyCapabilitySettings(),
				revision: 1,
				writable: true,
			},
			capabilitiesError: undefined,
			capabilitiesBusy: false,
			imagine: { configured: false, source: "none", writable: false },
			imagineError: undefined,
			codexSignedIn: false,
			onRetry: vi.fn(),
			onOpenAccounts: vi.fn(),
			onFocusDependency: vi.fn(),
			onPatchCapability: vi.fn(async () => true),
		}),
	);

	expect(screen.getByRole("switch", { name: en.capAntigravitySubagent })).toBeTruthy();
	expect(screen.getByRole("switch", { name: en.capAntigravityAllowEdits })).toBeTruthy();
	expect(screen.queryByRole("switch", { name: en.capCodexSearch })).toBeNull();
	expect(screen.queryByText(en.imagineNotConfigured)).toBeNull();
	expect(screen.queryByText(en.capabilityLimitsTitle)).toBeNull();
});

it("exposes Antigravity capabilities on the Google Antigravity card in AccountsTab", () => {
	const onLoadCapabilities = vi.fn();
	const renderCapabilities = vi.fn((scope: "codex" | "grok" | "antigravity") =>
		createElement("div", { "data-testid": `caps-${scope}` }, scope),
	);
	const status: CodingOAuthStatus = {
		accessMode: "loopback",
		uiOwner: "standalone",
		compatibility: { coreAbi: "dsh-coding-oauth-core/v1", dshVersion: "0.1.1-rc.2", status: "healthy", diagnostics: [] },
		antigravity: { installed: true, route: "agy", management: "cli" },
		opencodeGo: { active: false, lastCall: "no-call", updatedAt: null },
		providers: {
			grok: { status: "signed-out", grokImportAvailable: false },
			codex: {
				provider: "codex",
				route: "codex-oauth",
				displayName: "Codex",
				loginMethods: ["browser"],
				recommendedLoginMethod: "browser",
				models: [],
				available: [],
				selected: [],
				status: "signed-out",
			},
			kimi: {
				provider: "kimi",
				route: "kimi-oauth",
				displayName: "Kimi",
				loginMethods: ["device"],
				recommendedLoginMethod: "device",
				models: [],
				available: [],
				selected: [],
				status: "signed-out",
			},
			claude: {
				provider: "claude",
				route: "claude-code-oauth",
				displayName: "Claude",
				loginMethods: ["browser"],
				recommendedLoginMethod: "browser",
				models: [],
				available: [],
				selected: [],
				status: "signed-out",
			},
		},
	};

	render(
		createElement(AccountsTab, {
			renderCapabilities,
			onLoadCapabilities,
			t: (key) => en[key],
			status,
			remote: false,
			remoteTipDismissed: false,
			onDismissRemoteTip: vi.fn(),
			sources: [],
			sourcesError: undefined,
			sourcesNotice: undefined,
			sourcesBusy: false,
			preview: undefined,
			confirmOverwrite: false,
			busyProvider: undefined,
			codeInputs: {},
			popupBlocked: {},
			expandedProviders: {},
			showUsage: false,
			usage: undefined,
			usageError: undefined,
			usageLoading: false,
			onSignIn: vi.fn(),
			onSignOut: vi.fn(),
			onCancelLogin: vi.fn(),
			onSubmitCode: vi.fn(),
			onCodeChange: vi.fn(),
			onToggleExpanded: vi.fn(),
			onPreviewSource: vi.fn(),
			onSaveModels: vi.fn(async () => undefined),
			onSetDefaultAccount: vi.fn(),
			onRemoveAccount: vi.fn(async () => true),
			onRetryStatus: vi.fn(),
			onConfirmOverwriteChange: vi.fn(),
			onCommitSource: vi.fn(),
			onCancelSourcePreview: vi.fn(),
			onRefreshSources: vi.fn(),
			onDismissSourcesNotice: vi.fn(),
		}),
	);

	const antigravityHeading = screen.getByText(en.antigravityTitle);
	const card = antigravityHeading.closest("div")?.parentElement?.parentElement;
	const details = card?.querySelector("details");
	expect(details).toBeTruthy();

	details!.open = true;
	fireEvent(details!, new Event("toggle"));

	expect(onLoadCapabilities).toHaveBeenCalledOnce();
	expect(renderCapabilities).toHaveBeenCalledWith("antigravity");
	expect(screen.getByTestId("caps-antigravity").textContent).toBe("antigravity");
});
