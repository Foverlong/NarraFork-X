import { ActionIcon, Box, Button, Group, Text, Tooltip } from "@mantine/core";
import { useDocumentVisibility } from "@mantine/hooks";
import { IconPlus } from "@tabler/icons-react";
import { useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useTerminalCapability } from "../../hooks/usePlatform";
import {
	useCanOpenTerminals,
	useCreateNarratorTerminal,
	useDeleteNarratorTerminal,
	useNarratorTerminals,
	useRenameTerminal,
} from "../../hooks/useTerminals";
import { useTerminalViewState } from "../../hooks/useTerminalViewState";
import type { SshHostSummary } from "../../lib/api/ssh-hosts";
import { LayoutSelector, type TerminalLayout } from "./LayoutSelector";
import { SshTerminalMenu } from "./SshTerminalMenu";
import { TerminalGrid } from "./TerminalGrid";
import { TerminalTabBar } from "./TerminalTabBar";

interface NarratorTerminalProps {
	narratorId: string;
	/** Dock visibility, not keyboard focus. Hidden terminals must not read or connect. */
	visible?: boolean;
	onSendToChat?: (text: string) => void;
	onExit?: (code: number) => void;
}

/** Extract saved tab order from panelAssignments JSON */
function getSavedOrder(
	panelAssignments: Record<string, string | string[]> | null | undefined,
): string[] | null {
	const pa = panelAssignments;
	if (pa?.tabOrder && Array.isArray(pa.tabOrder)) return pa.tabOrder;
	return null;
}

/** Sort terminals by a saved order, appending any new ones at the end */
function applyOrder(
	terminals: { id: string; name: string }[],
	savedOrder: string[] | null,
): { id: string; name: string }[] {
	if (!savedOrder || savedOrder.length === 0) return terminals;
	const ordered: { id: string; name: string }[] = [];
	const termMap = new Map(terminals.map((t) => [t.id, t]));
	for (const id of savedOrder) {
		const t = termMap.get(id);
		if (t) ordered.push(t);
	}
	for (const t of terminals) {
		if (!savedOrder.includes(t.id)) ordered.push(t);
	}
	return ordered;
}

const LAYOUT_PANEL_COUNT: Record<TerminalLayout, number> = {
	single: 1,
	"split-h": 2,
	"split-v": 2,
	triple: 3,
	quad: 4,
};

export function NarratorTerminal({ visible = true, ...props }: NarratorTerminalProps) {
	const documentVisibility = useDocumentVisibility();
	const canOpen = useCanOpenTerminals(props.narratorId);
	// PTY state remains on the server; unmounting releases xterm/WS and in-flight list reads.
	return visible &&
		documentVisibility === "visible" &&
		typeof document !== "undefined" &&
		document.visibilityState === "visible" &&
		canOpen === true ? (
		<NarratorTerminalContent {...props} />
	) : null;
}

function NarratorTerminalContent({ narratorId, onSendToChat, onExit }: NarratorTerminalProps) {
	const ctx = useMemo(() => ({ narratorId }), [narratorId]);
	const list = useNarratorTerminals(narratorId);
	const { data: terminals } = list;
	const createTerminal = useCreateNarratorTerminal(narratorId);
	const deleteTerminal = useDeleteNarratorTerminal(narratorId);
	const renameTerminal = useRenameTerminal(ctx);
	const viewState = useTerminalViewState(ctx);
	const { t } = useTranslation("terminal");
	const { t: tc } = useTranslation("common");
	const canOpen = useCanOpenTerminals(narratorId);
	const terminalCapability = useTerminalCapability();
	const terminalSupported = terminalCapability.supported;
	const terminalUnsupportedReason = terminalCapability.reason ?? t("terminalUnsupported");

	const runningTerminals = useMemo(
		() => (terminals ?? []).filter((term) => term.status === "running"),
		[terminals],
	);
	const layout = (viewState.data?.layout ?? "single") as TerminalLayout;

	// Derive tabs from running terminals, sorted by saved order
	const savedOrder = getSavedOrder(viewState.data?.panelAssignments);
	const tabs = useMemo(
		() =>
			applyOrder(
				runningTerminals.map((t: { id: string; name: string }) => ({
					id: t.id,
					name: t.name,
				})),
				savedOrder,
			),
		[runningTerminals, savedOrder],
	);

	// The optimistic view cache is the single source of truth for selection. Never
	// infer a deletion from a missing, failed, or still-refreshing snapshot.
	const terminalIds = useMemo(() => tabs.map((t) => t.id), [tabs]);
	const savedId = viewState.data?.activeTabId ?? null;
	const activeId = savedId && terminalIds.includes(savedId) ? savedId : (terminalIds[0] ?? null);
	const loaded = Array.isArray(terminals) && viewState.data != null;
	const failed = list.isError || viewState.isError;
	const refreshing = list.isFetching || viewState.isFetching;
	const { update } = viewState;
	useEffect(() => {
		if (loaded && !failed && !refreshing && activeId !== savedId) update({ activeTabId: activeId });
	}, [loaded, failed, refreshing, savedId, activeId, update]);

	const handleTabSelect = useCallback((tabId: string) => update({ activeTabId: tabId }), [update]);
	const handleCreate = useCallback(() => {
		if (!terminalSupported) return;
		const name = `Terminal ${runningTerminals.length + 1}`;
		createTerminal.mutate({ name }, { onSuccess: (term) => handleTabSelect(term.id) });
	}, [terminalSupported, runningTerminals.length, createTerminal, handleTabSelect]);

	/** Open a saved host through the server's SSH transport; authentication uses this terminal. */
	const handleCreateSsh = useCallback(
		(host: SshHostSummary) => {
			if (!terminalSupported) return;
			const user = host.username ? `${host.username}@` : "";
			createTerminal.mutate(
				{ name: `SSH: ${user}${host.host}`, sshHostId: host.id },
				{ onSuccess: (term) => handleTabSelect(term.id) },
			);
		},
		[terminalSupported, createTerminal, handleTabSelect],
	);
	const handleClose = useCallback(
		(terminalId: string) => {
			deleteTerminal.mutate(terminalId);
		},
		[deleteTerminal],
	);

	const handleExit = useCallback(
		(terminalId: string, code: number) => {
			// Only dissolve the whole terminal dock panel when the LAST running
			// terminal exits. Closing one tab among several (X button → delete →
			// process exit) must not tear down the panel while others remain.
			const remaining = runningTerminals.filter((term) => term.id !== terminalId);
			if (remaining.length === 0) onExit?.(code);
		},
		[onExit, runningTerminals],
	);

	const handleLayoutChange = useCallback(
		(newLayout: TerminalLayout) => {
			update({ layout: newLayout });
			if (!terminalSupported) return;
			const needed = LAYOUT_PANEL_COUNT[newLayout] - runningTerminals.length;
			for (let i = 0; i < needed; i++) {
				createTerminal.mutate({ name: `Terminal ${runningTerminals.length + i + 1}` });
			}
		},
		[update, terminalSupported, runningTerminals.length, createTerminal],
	);

	const handleReorder = useCallback(
		(ids: string[]) => update({ panelAssignments: { tabOrder: ids } }),
		[update],
	);

	// A read-only viewer cannot open or create terminals: say so instead of an empty panel.
	if (canOpen === false) {
		return (
			<Group justify="center" align="center" h="100%" px="md" data-testid="terminal-read-only">
				<Text size="sm" c="dimmed" ta="center">
					{t("readOnlyNotice")}
				</Text>
			</Group>
		);
	}

	if (!loaded) {
		return (
			<Group justify="center" align="center" h="100%" gap="xs">
				{failed ? (
					<>
						<Text role="alert" size="sm">
							{tc("operationFailed")}
						</Text>
						<Button
							size="compact-sm"
							variant="light"
							onClick={() => {
								if (list.isError) void list.refetch();
								if (viewState.isError) void viewState.refetch();
							}}
						>
							{tc("retry")}
						</Button>
					</>
				) : (
					<Text size="sm" c="dimmed">
						{tc("loading")}
					</Text>
				)}
			</Group>
		);
	}

	if (runningTerminals.length === 0) {
		return (
			<Group justify="center" align="center" h="100%" gap="xs">
				<Text size="sm" c="dimmed">
					{terminalSupported ? t("noTerminals") : terminalUnsupportedReason}
				</Text>
				<Tooltip label={terminalSupported ? t("newTerminal") : terminalUnsupportedReason}>
					<ActionIcon
						variant="light"
						onClick={handleCreate}
						loading={createTerminal.isPending}
						disabled={!terminalSupported}
					>
						<IconPlus size={16} />
					</ActionIcon>
				</Tooltip>
				<SshTerminalMenu
					onPick={handleCreateSsh}
					disabled={!terminalSupported}
					pending={createTerminal.isPending}
				/>
			</Group>
		);
	}

	return (
		<Box style={{ height: "100%", display: "flex", flexDirection: "column" }}>
			<Group gap={4} px={4} py={2} wrap="nowrap" style={{ flexShrink: 0 }}>
				<TerminalTabBar
					tabs={tabs}
					activeTabId={activeId}
					onSelect={handleTabSelect}
					onClose={handleClose}
					onCreate={handleCreate}
					onRename={(id, name) => renameTerminal.mutate({ id, name })}
					onReorder={handleReorder}
					createPending={createTerminal.isPending}
					createDisabled={!terminalSupported}
					createDisabledReason={terminalUnsupportedReason}
				/>
				<Box style={{ flexShrink: 0 }}>
					<LayoutSelector value={layout} onChange={handleLayoutChange} />
				</Box>
				<Box style={{ flexShrink: 0 }}>
					<SshTerminalMenu
						onPick={handleCreateSsh}
						disabled={!terminalSupported}
						pending={createTerminal.isPending}
					/>
				</Box>
			</Group>
			<Box style={{ flex: 1, minHeight: 0 }}>
				<TerminalGrid
					layout={layout}
					terminalIds={terminalIds}
					activeTerminalId={activeId}
					onSendToChat={onSendToChat}
					onExit={handleExit}
				/>
			</Box>
		</Box>
	);
}
