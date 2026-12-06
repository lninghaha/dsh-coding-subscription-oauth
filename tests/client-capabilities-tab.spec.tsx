/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { CapabilitiesTab } from "../src/client/components/CapabilitiesTab.tsx";
import { en } from "../src/client/locales.ts";
import { emptyCapabilitySettings } from "../src/client/parsers.ts";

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
