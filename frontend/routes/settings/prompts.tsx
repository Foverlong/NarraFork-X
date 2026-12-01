import {
	ActionIcon,
	Alert,
	Autocomplete,
	Badge,
	Button,
	Card,
	Group,
	Stack,
	Switch,
	Text,
	Textarea,
	Title,
	Tooltip,
} from "@mantine/core";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PromptTextImport } from "../../components/settings/PromptTextImport";
import { useAllModels } from "../../hooks/useModels";
import { api } from "../../lib/api";

export const Route = createFileRoute("/settings/prompts")({
	component: SettingsPromptsPage,
});

interface PromptRow {
	/** Stable client identity; never sent to the server. */
	key: string;
	model: string;
	prompt: string;
	enabled: boolean;
}

let nextRowKey = 1;
const SETTINGS_QUERY_GC_TIME_MS = 60_000;
const MAX_MODEL_ROWS = 200;
const MAX_MODEL_NAME_LENGTH = 200;
const DEFAULT_TARGET = "default";

function toRows(value: unknown): PromptRow[] {
	if (!Array.isArray(value)) return [];
	const rows: PromptRow[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const row = entry as Record<string, unknown>;
		if (typeof row.model !== "string" || typeof row.prompt !== "string") continue;
		rows.push({
			key: `row-${nextRowKey++}`,
			model: row.model,
			prompt: row.prompt,
			enabled: row.enabled !== false,
		});
	}
	return rows;
}

/** Preserve order: the server resolves the first matching model entry. */
function fromRows(rows: PromptRow[]) {
	return rows.map((row) => ({
		model: row.model.trim(),
		prompt: row.prompt,
		...(row.enabled ? {} : { enabled: false }),
	}));
}

export function SettingsPromptsPage() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const {
		data: settings,
		isLoading,
		isError,
		refetch,
	} = useQuery({
		queryKey: ["settings"],
		queryFn: api.getSettings,
		gcTime: SETTINGS_QUERY_GC_TIME_MS,
	});
	const { allModels } = useAllModels();
	const [globalPrompt, setGlobalPrompt] = useState("");
	const [rows, setRows] = useState<PromptRow[]>([]);
	const [dirty, setDirty] = useState(false);
	const [saved, setSaved] = useState(false);
	const [validationAttempted, setValidationAttempted] = useState(false);
	const [operation, setOperation] = useState<string | null>(null);
	// The ref also guards events in the same render, before React updates disabled controls.
	const operationRef = useRef<string | null>(null);

	useEffect(() => {
		if (dirty || operation || !settings) return;
		setGlobalPrompt(settings.agent?.defaultSystemPrompt ?? "");
		setRows(toRows(settings.agent?.modelSystemPrompts));
	}, [settings, dirty, operation]);

	const modelSuggestions = useMemo(
		() => [
			...new Set(allModels.map((model) => model.value).filter((value): value is string => !!value)),
		],
		[allModels],
	);
	const duplicateModels = useMemo(() => {
		const names = new Map<string, number>();
		for (const row of rows) {
			const name = row.model.trim().toLowerCase();
			if (name) names.set(name, (names.get(name) ?? 0) + 1);
		}
		return new Set([...names].filter(([, count]) => count > 1).map(([name]) => name));
	}, [rows]);
	const rowErrors = useMemo(
		() =>
			new Map(
				rows.map((row) => {
					const name = row.model.trim();
					return [
						row.key,
						!name
							? t("promptsModelRequired")
							: name.length > MAX_MODEL_NAME_LENGTH
								? t("promptsModelTooLong", { max: MAX_MODEL_NAME_LENGTH })
								: undefined,
					];
				}),
			),
		[rows, t],
	);
	const invalid = rows.length > MAX_MODEL_ROWS || [...rowErrors.values()].some(Boolean);

	const markDirty = useCallback(() => {
		setDirty(true);
		setSaved(false);
	}, []);
	const finishOperation = useCallback((target: string) => {
		if (operationRef.current !== target) return;
		operationRef.current = null;
		setOperation(null);
	}, []);
	const startImport = (target: string) => {
		if (operationRef.current) return false;
		operationRef.current = target;
		setOperation(target);
		return true;
	};
	const applyImport = (target: string, prompt: string) => {
		if (operationRef.current !== target) return;
		if (target === DEFAULT_TARGET) setGlobalPrompt(prompt);
		else {
			if (!rows.some((row) => row.key === target)) return;
			setRows((current) => current.map((row) => (row.key === target ? { ...row, prompt } : row)));
		}
		markDirty();
	};

	const updateMutation = useMutation({
		mutationFn: api.updateSettings,
		onSuccess: (data) => {
			qc.setQueryData(["settings"], data);
			setDirty(false);
			setSaved(true);
			setValidationAttempted(false);
		},
		onSettled: () => finishOperation("save"),
	});
	const locked = operation !== null || updateMutation.isPending;

	function handleSave() {
		if (operationRef.current || !settings || !dirty) return;
		setValidationAttempted(true);
		if (invalid) return;
		operationRef.current = "save";
		setOperation("save");
		// Explicit empty values clear old settings; blank model rows must be fixed or removed.
		updateMutation.mutate({
			agent: {
				defaultSystemPrompt: globalPrompt,
				modelSystemPrompts: fromRows(rows),
			},
		});
	}

	function patchRow(key: string, patch: Partial<Pick<PromptRow, "model" | "prompt" | "enabled">>) {
		if (operationRef.current) return;
		setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
		markDirty();
	}

	return (
		<Stack gap="lg" maw={960} w="100%" mx="auto">
			<Group justify="space-between" align="flex-start">
				<div style={{ flex: "1 1 20rem" }}>
					<Title order={2}>{t("promptsSection")}</Title>
					<Text size="sm" c="dimmed" mt={4}>
						{t("promptsIntro")}
					</Text>
				</div>
				{settings && (
					<Group gap="sm">
						<Badge
							variant="light"
							color={dirty ? "yellow" : saved ? "green" : "gray"}
							role="status"
						>
							{t(
								updateMutation.isPending
									? "promptsSaving"
									: dirty
										? "promptsUnsaved"
										: saved
											? "promptsSaved"
											: "promptsUpToDate",
							)}
						</Badge>
						<Button
							onClick={handleSave}
							loading={updateMutation.isPending}
							disabled={!dirty || locked}
						>
							{t("promptsSave")}
						</Button>
					</Group>
				)}
			</Group>
			{isLoading && <Text role="status">{t("promptsLoading")}</Text>}
			{isError && (
				<Alert color="red" role="alert">
					<Stack gap="xs">
						<Text size="sm">{t("promptsLoadError")}</Text>
						<Button variant="light" size="xs" onClick={() => void refetch()} disabled={locked}>
							{t("promptsRetry")}
						</Button>
					</Stack>
				</Alert>
			)}
			{settings && (
				<>
					<Alert variant="light" color="indigo">
						<Text size="sm">{t("promptsPriority")}</Text>
					</Alert>
					<Card withBorder padding="lg">
						<Stack gap="sm">
							<Group justify="space-between">
								<Title order={3}>{t("promptsDefaultTitle")}</Title>
								<PromptTextImport
									targetLabel={t("promptsDefaultTitle")}
									currentValue={globalPrompt}
									disabled={locked}
									onStart={() => startImport(DEFAULT_TARGET)}
									onFinish={() => finishOperation(DEFAULT_TARGET)}
									onApply={(text) => applyImport(DEFAULT_TARGET, text)}
								/>
							</Group>
							<Text size="sm" c="dimmed">
								{t("promptsDefaultDesc")}
							</Text>
							<Textarea
								aria-label={t("promptsDefaultTitle")}
								placeholder={t("promptsDefaultPlaceholder")}
								value={globalPrompt}
								disabled={locked}
								onChange={(event) => {
									if (operationRef.current) return;
									setGlobalPrompt(event.currentTarget.value);
									markDirty();
								}}
								rows={8}
								resize="vertical"
								styles={{ input: { fontFamily: "monospace", maxHeight: "32rem" } }}
							/>
							<Text size="xs" c="dimmed" ta="right">
								{t("promptsCharCount", { count: globalPrompt.length })}
							</Text>
						</Stack>
					</Card>

					<Stack gap="sm">
						<Group justify="space-between">
							<Title order={3}>{t("promptsPerModelTitle")}</Title>
							<Button
								variant="light"
								size="xs"
								leftSection={<IconPlus size={16} />}
								disabled={locked || rows.length >= MAX_MODEL_ROWS}
								onClick={() => {
									if (operationRef.current || rows.length >= MAX_MODEL_ROWS) return;
									setRows((current) => [
										...current,
										{ key: `row-${nextRowKey++}`, model: "", prompt: "", enabled: true },
									]);
									markDirty();
								}}
							>
								{t("promptsAddRow")}
							</Button>
						</Group>
						<Text size="sm" c="dimmed">
							{t("promptsPerModelDesc")}
						</Text>
						<Text size="xs" c="dimmed">
							{t("promptsModelLimit", { count: rows.length, max: MAX_MODEL_ROWS })}
						</Text>
						{rows.length === 0 && (
							<Alert color="gray" variant="light">
								{t("promptsPerModelEmpty")}
							</Alert>
						)}
						{rows.map((row, index) => {
							const label = t("promptsModelEntry", { index: index + 1 });
							return (
								<Card key={row.key} withBorder padding="lg">
									<Stack gap="sm">
										<Group justify="space-between">
											<Text fw={600}>{label}</Text>
											<PromptTextImport
												targetLabel={row.model.trim() || label}
												currentValue={row.prompt}
												disabled={locked}
												onStart={() => startImport(row.key)}
												onFinish={() => finishOperation(row.key)}
												onApply={(text) => applyImport(row.key, text)}
											/>
										</Group>
										<Group align="flex-end">
											<Autocomplete
												label={t("promptsModelLabel")}
												placeholder={t("promptsModelPlaceholder")}
												data={modelSuggestions}
												value={row.model}
												required
												disabled={locked}
												error={
													validationAttempted || row.model || row.prompt
														? rowErrors.get(row.key)
														: undefined
												}
												onChange={(model) => patchRow(row.key, { model })}
												style={{ flex: "1 1 16rem", minWidth: 0 }}
											/>
											<Group gap="sm" mb={6}>
												<Switch
													label={t("promptsRowEnabledHint")}
													checked={row.enabled}
													disabled={locked}
													onChange={(event) =>
														patchRow(row.key, { enabled: event.currentTarget.checked })
													}
												/>
												<Tooltip label={t("promptsRemoveRow")}>
													<ActionIcon
														variant="subtle"
														color="red"
														size="lg"
														aria-label={t("promptsRemoveRow")}
														disabled={locked}
														onClick={() => {
															if (operationRef.current) return;
															setRows((current) =>
																current.filter((entry) => entry.key !== row.key),
															);
															markDirty();
														}}
													>
														<IconTrash size={16} />
													</ActionIcon>
												</Tooltip>
											</Group>
										</Group>
										{duplicateModels.has(row.model.trim().toLowerCase()) && (
											<Alert color="yellow" variant="light">
												{t("promptsModelDuplicate")}
											</Alert>
										)}
										<Textarea
											label={t("promptsModelPromptLabel")}
											placeholder={t("promptsRowPlaceholder")}
											value={row.prompt}
											disabled={locked}
											onChange={(event) => patchRow(row.key, { prompt: event.currentTarget.value })}
											rows={5}
											resize="vertical"
											styles={{ input: { fontFamily: "monospace", maxHeight: "32rem" } }}
										/>
										<Text size="xs" c="dimmed" ta="right">
											{t("promptsCharCount", { count: row.prompt.length })}
										</Text>
									</Stack>
								</Card>
							);
						})}
					</Stack>
					{((validationAttempted && invalid) || rows.length > MAX_MODEL_ROWS) && (
						<Alert color="red" role="alert">
							{t(rows.length > MAX_MODEL_ROWS ? "promptsTooManyModels" : "promptsValidationError", {
								max: MAX_MODEL_ROWS,
							})}
						</Alert>
					)}
					{updateMutation.isError && (
						<Alert color="red" role="alert">
							{t("promptsSaveError")}
						</Alert>
					)}
					<Card withBorder padding="md">
						<Group justify="space-between">
							<Text size="xs" c="dimmed" style={{ flex: "1 1 16rem" }}>
								{t("promptsScopeNote")}
							</Text>
							<Button
								onClick={handleSave}
								loading={updateMutation.isPending}
								disabled={!dirty || locked}
							>
								{t("promptsSave")}
							</Button>
						</Group>
					</Card>
				</>
			)}
		</Stack>
	);
}
