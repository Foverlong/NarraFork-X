import {
	ActionIcon,
	Alert,
	Autocomplete,
	Button,
	Divider,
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
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAllModels } from "../../hooks/useModels";
import { api } from "../../lib/api";

export const Route = createFileRoute("/settings/prompts")({
	component: SettingsPromptsPage,
});

/** One model-scoped prompt row, as the server stores it. */
interface PromptRow {
	/** Client-side identity only; never sent to the server. */
	key: string;
	model: string;
	prompt: string;
	enabled: boolean;
}

let nextRowKey = 1;

const SETTINGS_QUERY_GC_TIME_MS = 60_000;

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

/** Wire form: `enabled` is dropped when true so a stored default stays a default. */
function fromRows(rows: PromptRow[]) {
	return rows
		.filter((row) => row.model.trim() !== "")
		.map((row) => ({
			model: row.model.trim(),
			prompt: row.prompt,
			...(row.enabled ? {} : { enabled: false }),
		}));
}

/**
 * 提示词 (prompt) settings.
 *
 * Two layers, both instance-wide: one default prompt for every narrator without a prompt of its
 * own, and a list of per-model prompts that win over it when the narrator runs on that model.
 * Neither is length-capped — a prompt is prose, and a silent truncation is worse than a provider
 * telling us the prompt is too long.
 */
function SettingsPromptsPage() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const { data: settings, isLoading } = useQuery({
		queryKey: ["settings"],
		queryFn: api.getSettings,
		gcTime: SETTINGS_QUERY_GC_TIME_MS,
	});
	const { allModels } = useAllModels();

	const [globalPrompt, setGlobalPrompt] = useState("");
	const [rows, setRows] = useState<PromptRow[]>([]);
	const [dirty, setDirty] = useState(false);
	const [saved, setSaved] = useState(false);

	// Sync fetched values into local state until the user starts editing.
	useEffect(() => {
		if (dirty) return;
		setGlobalPrompt(settings?.agent?.defaultSystemPrompt ?? "");
		setRows(toRows(settings?.agent?.modelSystemPrompts));
	}, [settings?.agent?.defaultSystemPrompt, settings?.agent?.modelSystemPrompts, dirty]);

	const modelSuggestions = useMemo(
		() => allModels.map((model) => model.value).filter((value): value is string => !!value),
		[allModels],
	);

	const markDirty = useCallback(() => {
		setDirty(true);
		setSaved(false);
	}, []);

	const updateMutation = useMutation({
		mutationFn: api.updateSettings,
		onSuccess: (data) => {
			qc.setQueryData(["settings"], data);
			setDirty(false);
			setSaved(true);
		},
	});

	// `""` and `[]` are sent explicitly: JSON.stringify drops undefined, and a PATCH merge would
	// then keep the previous value instead of clearing it.
	const handleSave = useCallback(() => {
		updateMutation.mutate({
			agent: {
				defaultSystemPrompt: globalPrompt,
				modelSystemPrompts: fromRows(rows),
			},
		});
	}, [globalPrompt, rows, updateMutation]);

	const patchRow = useCallback(
		(index: number, patch: Partial<PromptRow>) => {
			setRows((current) =>
				current.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)),
			);
			markDirty();
		},
		[markDirty],
	);

	const removeRow = useCallback(
		(index: number) => {
			setRows((current) => current.filter((_, rowIndex) => rowIndex !== index));
			markDirty();
		},
		[markDirty],
	);

	if (isLoading) {
		return (
			<Text size="sm" c="dimmed">
				{t("promptsLoading")}
			</Text>
		);
	}

	return (
		<Stack>
			<Title order={3}>{t("promptsSection")}</Title>
			<Text size="xs" c="dimmed">
				{t("promptsIntro")}
			</Text>

			<Divider label={t("promptsDefaultTitle")} labelPosition="left" />
			<Text size="sm" c="dimmed">
				{t("promptsDefaultDesc")}
			</Text>
			<Textarea
				placeholder={t("promptsDefaultPlaceholder")}
				value={globalPrompt}
				onChange={(event) => {
					setGlobalPrompt(event.currentTarget.value);
					markDirty();
				}}
				autosize
				minRows={8}
				maxRows={30}
				styles={{ input: { fontFamily: "monospace", fontSize: 13 } }}
			/>
			<Text size="xs" c="dimmed" ta="right">
				{t("promptsCharCount", { count: globalPrompt.length })}
			</Text>

			<Divider label={t("promptsPerModelTitle")} labelPosition="left" />
			<Text size="sm" c="dimmed">
				{t("promptsPerModelDesc")}
			</Text>

			{rows.length === 0 ? (
				<Alert variant="light" color="gray">
					{t("promptsPerModelEmpty")}
				</Alert>
			) : (
				<Stack gap="md">
					{rows.map((row, index) => (
						<Stack key={row.key} gap="xs">
							<Group align="flex-end" wrap="nowrap">
								<Autocomplete
									label={t("promptsModelLabel")}
									placeholder={t("promptsModelPlaceholder")}
									data={modelSuggestions}
									value={row.model}
									onChange={(value) => patchRow(index, { model: value })}
									style={{ flex: 1 }}
									size="xs"
								/>
								<Tooltip label={t("promptsRowEnabledHint")}>
									<Switch
										size="sm"
										checked={row.enabled}
										onChange={(event) => patchRow(index, { enabled: event.currentTarget.checked })}
										aria-label={t("promptsRowEnabledHint")}
										mb={4}
									/>
								</Tooltip>
								<ActionIcon
									variant="subtle"
									color="red"
									size="lg"
									mb={2}
									aria-label={t("promptsRemoveRow")}
									onClick={() => removeRow(index)}
								>
									<IconTrash size={16} />
								</ActionIcon>
							</Group>
							<Textarea
								placeholder={t("promptsRowPlaceholder")}
								value={row.prompt}
								onChange={(event) => patchRow(index, { prompt: event.currentTarget.value })}
								autosize
								minRows={4}
								maxRows={20}
								styles={{ input: { fontFamily: "monospace", fontSize: 13 } }}
							/>
						</Stack>
					))}
				</Stack>
			)}

			<Group justify="space-between">
				<Button
					variant="light"
					size="xs"
					leftSection={<IconPlus size={14} />}
					onClick={() => {
						setRows((current) => [
							...current,
							{ key: `row-${nextRowKey++}`, model: "", prompt: "", enabled: true },
						]);
						markDirty();
					}}
				>
					{t("promptsAddRow")}
				</Button>
				<Group gap="xs">
					{saved && (
						<Text size="xs" c="green">
							{t("promptsSaved")}
						</Text>
					)}
					<Button
						size="xs"
						onClick={handleSave}
						loading={updateMutation.isPending}
						disabled={!dirty}
					>
						{t("promptsSave")}
					</Button>
				</Group>
			</Group>

			<Text size="xs" c="dimmed">
				{t("promptsScopeNote")}
			</Text>
		</Stack>
	);
}
