import {
	ActionIcon,
	Badge,
	Box,
	Button,
	Card,
	Divider,
	Group,
	SegmentedControl,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
	Title,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	DEFAULT_REDACTION_SETTINGS,
	PERSONAL_REDACTION_KINDS,
	type RedactionHit,
	type RedactionRule,
	type RedactionSettings,
} from "@shared/redaction";
import { IconCheck, IconPlus, IconShieldLock, IconTrash } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";

interface RuleRow {
	id: string;
	kind: string;
	mode: "prefix" | "regex";
	value: string;
}

function toRuleRows(rules: readonly RedactionRule[]): RuleRow[] {
	return rules.map((r, index) => ({
		id: `rule-${index}-${r.kind}`,
		kind: r.kind,
		mode: r.regex ? "regex" : "prefix",
		value: r.regex ?? r.prefix ?? "",
	}));
}

function fromRuleRows(rows: readonly RuleRow[]): RedactionRule[] {
	return rows
		.map(
			(row): RedactionRule => ({
				kind: row.kind.trim() || "CUSTOM",
				...(row.mode === "regex" ? { regex: row.value.trim() } : { prefix: row.value.trim() }),
			}),
		)
		.filter((rule) => (rule.prefix ?? rule.regex ?? "").length > 0);
}

export function RedactionSection({
	initialSettings,
	settingsReady = initialSettings !== undefined,
}: {
	initialSettings?: Partial<RedactionSettings>;
	settingsReady?: boolean;
}) {
	const { t } = useTranslation("settings");
	const queryClient = useQueryClient();
	const dirty = useRef(false);
	const revision = useRef(0);
	const saving = useRef(false);
	const edit = <T,>(setter: Dispatch<SetStateAction<T>>, value: SetStateAction<T>) => {
		dirty.current = true;
		revision.current++;
		setter(value);
	};

	const [enabled, setEnabled] = useState(
		initialSettings?.enabled ?? DEFAULT_REDACTION_SETTINGS.enabled,
	);
	const [secrets, setSecrets] = useState(
		initialSettings?.secrets ?? DEFAULT_REDACTION_SETTINGS.secrets,
	);
	const [personal, setPersonal] = useState(
		initialSettings?.personal ?? DEFAULT_REDACTION_SETTINGS.personal,
	);
	const [personalKinds, setPersonalKinds] = useState({
		...DEFAULT_REDACTION_SETTINGS.personalKinds,
		...initialSettings?.personalKinds,
	});
	const [wordsText, setWordsText] = useState((initialSettings?.words ?? []).join("\n"));
	const [wordsAnyCase, setWordsAnyCase] = useState(
		initialSettings?.wordsAnyCase ?? DEFAULT_REDACTION_SETTINGS.wordsAnyCase,
	);
	const [wordsWhole, setWordsWhole] = useState(
		initialSettings?.wordsWhole ?? DEFAULT_REDACTION_SETTINGS.wordsWhole,
	);
	const [allowText, setAllowText] = useState((initialSettings?.allow ?? []).join("\n"));
	const [ruleRows, setRuleRows] = useState<RuleRow[]>(() =>
		toRuleRows(initialSettings?.rules ?? []),
	);

	const [sampleText, setSampleText] = useState("");
	const [testResult, setTestResult] = useState<{
		masked: string;
		restored: string;
		roundtripOk: boolean;
		hits: RedactionHit[];
	} | null>(null);

	useEffect(() => {
		if (!initialSettings || dirty.current || saving.current) return;
		setEnabled(initialSettings.enabled ?? DEFAULT_REDACTION_SETTINGS.enabled);
		setSecrets(initialSettings.secrets ?? DEFAULT_REDACTION_SETTINGS.secrets);
		setPersonal(initialSettings.personal ?? DEFAULT_REDACTION_SETTINGS.personal);
		setPersonalKinds({
			...DEFAULT_REDACTION_SETTINGS.personalKinds,
			...initialSettings.personalKinds,
		});
		setWordsText((initialSettings.words ?? []).join("\n"));
		setWordsAnyCase(initialSettings.wordsAnyCase ?? DEFAULT_REDACTION_SETTINGS.wordsAnyCase);
		setWordsWhole(initialSettings.wordsWhole ?? DEFAULT_REDACTION_SETTINGS.wordsWhole);
		setAllowText((initialSettings.allow ?? []).join("\n"));
		setRuleRows(toRuleRows(initialSettings.rules ?? []));
	}, [initialSettings]);

	const buildPayload = (): RedactionSettings => ({
		enabled,
		secrets,
		personal,
		personalKinds,
		words: wordsText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
		wordsAnyCase,
		wordsWhole,
		rules: fromRuleRows(ruleRows),
		allow: allowText
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean),
	});

	const saveMutation = useMutation({
		mutationFn: async ({ payload }: { payload: RedactionSettings; revision: number }) => {
			await queryClient.cancelQueries({ queryKey: ["settings"] });
			return api.updateSettings({ redaction: payload });
		},
		onSuccess: (data, submitted) => {
			if (revision.current === submitted.revision) dirty.current = false;
			queryClient.setQueryData(["settings"], data);
			void queryClient.invalidateQueries({ queryKey: ["settings"] });
			notifications.show({ message: t("redaction.saved"), color: "green" });
		},
		onSettled: () => {
			saving.current = false;
		},
		onError: (err) => {
			notifications.show({
				message: err instanceof Error ? err.message : String(err),
				color: "red",
			});
		},
	});

	const testMutation = useMutation({
		mutationFn: async () => api.testRedaction({ text: sampleText, config: buildPayload() }),
		onSuccess: (data) => {
			setTestResult(data);
		},
		onError: (err) => {
			notifications.show({
				message: err instanceof Error ? err.message : String(err),
				color: "red",
			});
		},
	});

	const addRuleRow = () => {
		edit(setRuleRows, (prev): RuleRow[] => [
			...prev,
			{ id: `rule-${Date.now()}-${prev.length}`, kind: "CUSTOM", mode: "prefix", value: "" },
		]);
	};

	const updateRuleRow = (id: string, patch: Partial<RuleRow>) => {
		edit(setRuleRows, (prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
	};

	const removeRuleRow = (id: string) => {
		edit(setRuleRows, (prev) => prev.filter((row) => row.id !== id));
	};

	return (
		<Stack gap="lg">
			<Group gap="xs">
				<IconShieldLock size={22} />
				<Title order={3}>{t("redaction.title")}</Title>
			</Group>
			<Text size="sm" c="dimmed">
				{t("redaction.description")}
			</Text>

			<Card withBorder padding="md">
				<Stack gap="md">
					<Switch
						label={t("redaction.enabled")}
						description={t("redaction.enabledDesc")}
						checked={enabled}
						onChange={(e) => edit(setEnabled, e.currentTarget.checked)}
					/>

					<Divider />

					<Switch
						label={t("redaction.secrets")}
						description={t("redaction.secretsDesc")}
						checked={secrets}
						onChange={(e) => edit(setSecrets, e.currentTarget.checked)}
					/>

					<Stack gap="xs">
						<Switch
							label={t("redaction.personal")}
							description={t("redaction.personalDesc")}
							checked={personal}
							onChange={(e) => edit(setPersonal, e.currentTarget.checked)}
						/>
						{personal && (
							<Group gap="md" pl="md">
								{PERSONAL_REDACTION_KINDS.map((kind) => (
									<Switch
										key={kind}
										size="xs"
										label={t(`redaction.personalKinds.${kind}`)}
										checked={personalKinds[kind]}
										onChange={(e) =>
											edit(setPersonalKinds, (prev) => ({
												...prev,
												[kind]: e.currentTarget.checked,
											}))
										}
									/>
								))}
							</Group>
						)}
					</Stack>
				</Stack>
			</Card>

			<Card withBorder padding="md">
				<Stack gap="md">
					<Textarea
						label={t("redaction.wordsLabel")}
						placeholder={t("redaction.wordsPlaceholder")}
						minRows={3}
						autosize
						value={wordsText}
						onChange={(e) => edit(setWordsText, e.currentTarget.value)}
					/>
					<Group gap="lg">
						<Switch
							size="sm"
							label={t("redaction.wordsAnyCase")}
							checked={wordsAnyCase}
							onChange={(e) => edit(setWordsAnyCase, e.currentTarget.checked)}
						/>
						<Switch
							size="sm"
							label={t("redaction.wordsWhole")}
							checked={wordsWhole}
							onChange={(e) => edit(setWordsWhole, e.currentTarget.checked)}
						/>
					</Group>

					<Textarea
						label={t("redaction.allowLabel")}
						placeholder={t("redaction.allowPlaceholder")}
						minRows={2}
						autosize
						value={allowText}
						onChange={(e) => edit(setAllowText, e.currentTarget.value)}
					/>
				</Stack>
			</Card>

			<Card withBorder padding="md">
				<Stack gap="sm">
					<Group justify="space-between">
						<Box>
							<Text fw={600} size="sm">
								{t("redaction.rulesTitle")}
							</Text>
							<Text size="xs" c="dimmed">
								{t("redaction.rulesDesc")}
							</Text>
						</Box>
						<Button
							size="xs"
							variant="light"
							leftSection={<IconPlus size={14} />}
							onClick={addRuleRow}
							disabled={ruleRows.length >= 32}
						>
							{t("redaction.addRule")}
						</Button>
					</Group>

					{ruleRows.map((row) => (
						<Group key={row.id} align="flex-end" wrap="wrap" gap="xs">
							<TextInput
								label={t("redaction.ruleKind")}
								value={row.kind}
								onChange={(e) => updateRuleRow(row.id, { kind: e.currentTarget.value })}
								w={160}
							/>
							<SegmentedControl
								size="xs"
								value={row.mode}
								onChange={(v) => updateRuleRow(row.id, { mode: v as "prefix" | "regex" })}
								data={[
									{ label: t("redaction.ruleModePrefix"), value: "prefix" },
									{ label: t("redaction.ruleModeRegex"), value: "regex" },
								]}
							/>
							<TextInput
								label={t("redaction.ruleValue")}
								value={row.value}
								onChange={(e) => updateRuleRow(row.id, { value: e.currentTarget.value })}
								style={{ flex: 1, minWidth: 180 }}
							/>
							<ActionIcon
								color="red"
								variant="subtle"
								aria-label={t("redaction.removeRule")}
								onClick={() => removeRuleRow(row.id)}
							>
								<IconTrash size={16} />
							</ActionIcon>
						</Group>
					))}
				</Stack>
			</Card>

			<Group justify="flex-end">
				<Button
					loading={saveMutation.isPending}
					disabled={!settingsReady}
					onClick={() => {
						if (!settingsReady || saving.current) return;
						saving.current = true;
						saveMutation.mutate({ payload: buildPayload(), revision: revision.current });
					}}
				>
					{t("redaction.save")}
				</Button>
			</Group>

			<Card withBorder padding="md">
				<Stack gap="sm">
					<Box>
						<Text fw={600} size="sm">
							{t("redaction.testTitle")}
						</Text>
						<Text size="xs" c="dimmed">
							{t("redaction.testDesc")}
						</Text>
					</Box>
					<Textarea
						placeholder={t("redaction.testPlaceholder")}
						minRows={3}
						autosize
						value={sampleText}
						onChange={(e) => setSampleText(e.currentTarget.value)}
					/>
					<Group justify="flex-end">
						<Button
							variant="light"
							loading={testMutation.isPending}
							disabled={!sampleText.trim()}
							onClick={() => testMutation.mutate()}
						>
							{t("redaction.testRun")}
						</Button>
					</Group>

					{testResult && (
						<Stack gap="xs">
							{testResult.hits.length === 0 ? (
								<Text size="xs" c="dimmed">
									{t("redaction.testNoHits")}
								</Text>
							) : (
								<>
									<Group gap="xs">
										<Text size="xs" fw={600}>
											{t("redaction.testHits", { count: testResult.hits.length })}
										</Text>
										{testResult.roundtripOk && (
											<Badge
												size="xs"
												color="green"
												variant="light"
												leftSection={<IconCheck size={12} />}
											>
												{t("redaction.testRoundtripOk")}
											</Badge>
										)}
									</Group>
									<Group gap={6}>
										{Array.from(
											new Map(
												testResult.hits.map((hit) => [`${hit.kind}:${hit.placeholder}`, hit]),
											).values(),
										).map((hit) => (
											<Badge key={`${hit.kind}:${hit.placeholder}`} size="xs" variant="outline">
												{hit.kind}: {hit.placeholder}
											</Badge>
										))}
									</Group>
								</>
							)}
							<Textarea
								label={t("redaction.testMasked")}
								value={testResult.masked}
								readOnly
								autosize
								minRows={2}
							/>
							<Textarea
								label={t("redaction.testRestored")}
								value={testResult.restored}
								readOnly
								autosize
								minRows={2}
							/>
						</Stack>
					)}
				</Stack>
			</Card>
		</Stack>
	);
}
