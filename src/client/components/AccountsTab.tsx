/** Accounts tab: provider cards, CLI tips, and pull preview. */

import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { PROVIDERS } from "../constants.ts";
import { allOfficialCliMissing, anyOfficialCliAvailable } from "../display.ts";
import {
	accountGridStyle,
	bodyStyle,
	cardStyle,
	dotStyle,
	hintStyle,
	monoStyle,
	rowStyle,
	skeletonStyle,
	statusStyle,
	titleStyle,
} from "../styles.ts";
import type {
	CodingOAuthStatus,
	GrokBuildSettingsInjected,
	LoginMethod,
	ProviderSlug,
	SourcePreview,
	SourceStatus,
	UsageView,
} from "../types.ts";
import { Badge } from "./Badge.tsx";
import { CliPullPreview } from "./CliPullPreview.tsx";
import { NoticeBanner } from "./NoticeBanner.tsx";
import { OpenCodeGoCard } from "./OpenCodeGoCard.tsx";
import { ProviderCard } from "./ProviderCard.tsx";

export interface AccountsTabProps {
	renderCapabilities?: ((scope: "codex" | "grok" | "antigravity") => ReactNode) | undefined;
	onLoadCapabilities?: (() => void) | undefined;
	onStartConversation?: (() => void) | undefined;
	t: GrokBuildSettingsInjected["t"];
	status: CodingOAuthStatus | undefined;
	remote: boolean;
	remoteTipDismissed: boolean;
	onDismissRemoteTip: () => void;
	sources: readonly SourceStatus[] | undefined;
	sourcesError: string | undefined;
	sourcesNotice: string | undefined;
	sourcesBusy: boolean;
	preview: SourcePreview | undefined;
	confirmOverwrite: boolean;
	busyProvider: ProviderSlug | undefined;
	codeInputs: Partial<Record<ProviderSlug, string>>;
	popupBlocked: Partial<Record<ProviderSlug, boolean>>;
	expandedProviders: Partial<Record<ProviderSlug, boolean>>;
	showUsage: boolean;
	usage: UsageView | undefined;
	usageError: string | undefined;
	usageLoading: boolean;
	onSignIn: (slug: ProviderSlug, method: LoginMethod, targetAccountId?: string) => void | Promise<void>;
	onClaudeBridgeSignIn?: ((targetAccountId?: string) => void | Promise<void>) | undefined;
	claudeBridgeActive?: boolean | undefined;
	onUseManualClaudeCallback?: (() => void) | undefined;
	onSignOut: (slug: ProviderSlug) => void;
	onCancelLogin: (slug: ProviderSlug) => void;
	onSubmitCode: (slug: ProviderSlug, code?: string) => void;
	onCodeChange: (slug: ProviderSlug, value: string) => void;
	onToggleExpanded: (slug: ProviderSlug) => void;
	onPreviewSource: (slug: ProviderSlug) => void;
	onSaveModels: (
		slug: ProviderSlug,
		selected: string[],
		selectionMode?: "default" | "selected",
	) => Promise<string | undefined>;
	onSetDefaultAccount: (slug: ProviderSlug, accountId: string) => void;
	onRemoveAccount: (slug: ProviderSlug, accountId: string) => Promise<boolean>;
	onRetryStatus: () => void;
	onConfirmOverwriteChange: (checked: boolean) => void;
	onCommitSource: () => void;
	onCancelSourcePreview: () => void;
	onRefreshSources: () => void;
	onDismissSourcesNotice: () => void;
}

export function AccountsTab({
	renderCapabilities,
	onLoadCapabilities,
	onStartConversation,
	t,
	status,
	remote,
	remoteTipDismissed,
	onDismissRemoteTip,
	sources,
	sourcesError,
	sourcesNotice,
	sourcesBusy,
	preview,
	confirmOverwrite,
	busyProvider,
	codeInputs,
	popupBlocked,
	expandedProviders,
	showUsage,
	usage,
	usageError,
	usageLoading,
	onSignIn,
	onClaudeBridgeSignIn,
	claudeBridgeActive,
	onUseManualClaudeCallback,
	onSignOut,
	onCancelLogin,
	onSubmitCode,
	onCodeChange,
	onToggleExpanded,
	onPreviewSource,
	onSaveModels,
	onSetDefaultAccount,
	onRemoveAccount,
	onRetryStatus,
	onConfirmOverwriteChange,
	onCommitSource,
	onCancelSourcePreview,
	onRefreshSources,
	onDismissSourcesNotice,
}: AccountsTabProps) {
	const [antigravityCapabilitiesOpen, setAntigravityCapabilitiesOpen] = useState(false);
	const previousPreviewKind = useRef<ProviderSlug | undefined>(undefined);
	useEffect(() => {
		if (preview !== undefined) {
			previousPreviewKind.current = preview.kind;
			document.getElementById(`coding-oauth-source-preview-${preview.kind}`)?.focus();
			return;
		}
		const trigger = previousPreviewKind.current;
		if (trigger === undefined || sourcesBusy) return;
		previousPreviewKind.current = undefined;
		document.getElementById(`coding-oauth-source-pull-${trigger}`)?.focus();
	}, [preview, sourcesBusy]);

	if (status === undefined) {
		return (
			<div style={skeletonStyle} role="status" aria-busy="true">
				<div style={statusStyle}>
					<span aria-hidden="true" style={dotStyle("loading")} />
					{t("loadingAccount")}
				</div>
			</div>
		);
	}

	return (
		<>
			{remote && !remoteTipDismissed ? (
				<NoticeBanner
					message={t("remoteAccountsTip")}
					dismissLabel={t("remoteTipDismiss")}
					onDismiss={onDismissRemoteTip}
				/>
			) : null}
			{allOfficialCliMissing(sources) ? (
				<NoticeBanner
					message={t("sourcesAllMissingHint")}
					dismissLabel={t("sourcesCheckAgain")}
					onDismiss={() => {
						onRefreshSources();
					}}
				/>
			) : null}
			{anyOfficialCliAvailable(sources) ? <p style={hintStyle}>{t("sourcesAvailableHint")}</p> : null}
			{sourcesError === undefined ? null : (
				<p style={{ ...bodyStyle, color: "var(--dsw-alias-state-error-primary)" }} role="alert">
					{sourcesError}
				</p>
			)}
			{sourcesNotice === undefined ? null : (
				<NoticeBanner
					key={sourcesNotice}
					message={sourcesNotice}
					tone="success"
					autoHideMs={5000}
					onDismiss={onDismissSourcesNotice}
				/>
			)}
			<div style={accountGridStyle}>
				<OpenCodeGoCard t={t} fallback={status.opencodeGo} onStartConversation={onStartConversation} />
				{PROVIDERS.map((definition) => {
					const providerStatus = status.providers[definition.slug];
					const expanded = providerStatus.status === "signing-in" || expandedProviders[definition.slug] === true;
					return (
						<Fragment key={definition.slug}>
							<ProviderCard
								capabilitiesPanel={
									definition.slug === "codex" || definition.slug === "grok"
										? renderCapabilities?.(definition.slug)
										: undefined
								}
								onLoadCapabilities={onLoadCapabilities}
								t={t}
								definition={definition}
								providerStatus={providerStatus}
								busy={busyProvider === definition.slug}
								sourcesBusy={sourcesBusy}
								remote={remote}
								codeInput={codeInputs[definition.slug] ?? ""}
								popupBlocked={popupBlocked[definition.slug] === true}
								expanded={expanded}
								source={sources?.find((entry) => entry.kind === definition.slug)}
								showUsage={showUsage}
								usage={usage}
								usageError={usageError}
								usageLoading={usageLoading}
								onSignIn={(method, targetAccountId) => onSignIn(definition.slug, method, targetAccountId)}
								onBridgeSignIn={definition.slug === "claude" ? onClaudeBridgeSignIn : undefined}
								bridgeActive={definition.slug === "claude" && claudeBridgeActive === true}
								onUseManualCallback={definition.slug === "claude" ? onUseManualClaudeCallback : undefined}
								onSignOut={() => {
									onSignOut(definition.slug);
								}}
								onCancelLogin={() => {
									onCancelLogin(definition.slug);
								}}
								onSubmitCode={(code) => {
									onSubmitCode(definition.slug, code);
								}}
								onCodeChange={(value) => {
									onCodeChange(definition.slug, value);
								}}
								onToggleExpanded={() => {
									onToggleExpanded(definition.slug);
								}}
								onPreviewSource={() => {
									onPreviewSource(definition.slug);
								}}
								onSaveModels={(selected, selectionMode) => onSaveModels(definition.slug, selected, selectionMode)}
								onSetDefaultAccount={(accountId) => {
									onSetDefaultAccount(definition.slug, accountId);
								}}
								onRemoveAccount={(accountId) => onRemoveAccount(definition.slug, accountId)}
								onRetryStatus={onRetryStatus}
							/>
							{preview?.kind === definition.slug ? (
								<div style={{ gridColumn: "1 / -1", minWidth: 0 }}>
									<CliPullPreview
										t={t}
										preview={preview}
										confirmOverwrite={confirmOverwrite}
										sourcesBusy={sourcesBusy}
										onConfirmOverwriteChange={onConfirmOverwriteChange}
										onCommit={onCommitSource}
										onCancel={onCancelSourcePreview}
									/>
								</div>
							) : null}
						</Fragment>
					);
				})}
				<div style={cardStyle}>
					<div style={rowStyle}>
						<div>
							<h3 style={{ ...titleStyle, fontSize: 16 }}>{t("antigravityTitle")}</h3>
							<p style={{ ...bodyStyle, marginTop: 4 }}>{t("antigravityDescription")}</p>
							<p style={{ ...bodyStyle, marginTop: 4 }}>
								<span style={monoStyle}>{status.antigravity.route}</span>
							</p>
						</div>
						<Badge
							label={status.antigravity.installed ? t("antigravityInstalled") : t("antigravityMissing")}
							tone={status.antigravity.installed ? "success" : "neutral"}
							installed={status.antigravity.installed}
						/>
					</div>
					<p style={bodyStyle}>{t("antigravityCliHint")}</p>
					<code style={{ ...monoStyle, fontSize: 12, overflowWrap: "anywhere" }}>{t("antigravityCliCommand")}</code>
					{renderCapabilities === undefined ? null : (
						<details
							onToggle={(event) => {
								setAntigravityCapabilitiesOpen(event.currentTarget.open);
								if (event.currentTarget.open) onLoadCapabilities?.();
							}}
						>
							<summary>{t("capabilitiesTitle")}</summary>
							{antigravityCapabilitiesOpen ? renderCapabilities("antigravity") : null}
						</details>
					)}
				</div>
			</div>
		</>
	);
}
