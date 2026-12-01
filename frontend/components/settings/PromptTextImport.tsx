import { Alert, Button, FileButton, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import { IconFileImport } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	appendPromptText,
	PROMPT_FILE_ACCEPT,
	type PromptFileErrorCode,
	PromptFileImportError,
	readPromptFile,
} from "../../lib/prompt-file-import";

interface PromptTextImportProps {
	targetLabel: string;
	currentValue: string;
	disabled: boolean;
	/** Acquire the page's import/save lock synchronously, before starting the read. */
	onStart: () => boolean;
	onFinish: () => void;
	onApply: (text: string) => void;
}

interface Preview {
	name: string;
	text?: string;
	error?: PromptFileErrorCode;
}

export function PromptTextImport({
	targetLabel,
	currentValue,
	disabled,
	onStart,
	onFinish,
	onApply,
}: PromptTextImportProps) {
	const { t } = useTranslation("settings");
	const [preview, setPreview] = useState<Preview | null>(null);
	const resetRef = useRef<() => void>(null);
	const generation = useRef(0);
	const active = useRef(false);
	const finishRef = useRef(onFinish);
	useEffect(() => {
		finishRef.current = onFinish;
	}, [onFinish]);
	useEffect(
		() => () => {
			// A deleted target or an unmounted page must never receive a late read.
			generation.current++;
			if (active.current) {
				active.current = false;
				finishRef.current();
			}
		},
		[],
	);

	function close() {
		generation.current++;
		setPreview(null);
		resetRef.current?.();
		if (active.current) {
			active.current = false;
			onFinish();
		}
	}

	async function selectFile(file: File | null) {
		// FileButton keeps a hidden input value; reset it so the same file can be selected again.
		resetRef.current?.();
		if (!file || disabled || !onStart()) return;
		active.current = true;
		const request = ++generation.current;
		setPreview({ name: file.name });
		try {
			const text = await readPromptFile(file);
			if (generation.current === request) setPreview({ name: file.name, text });
		} catch (error) {
			if (generation.current === request) {
				setPreview({
					name: file.name,
					error: error instanceof PromptFileImportError ? error.code : "read",
				});
			}
		}
	}

	function apply(mode: "replace" | "append") {
		if (!active.current || preview?.text === undefined) return;
		onApply(mode === "append" ? appendPromptText(currentValue, preview.text) : preview.text);
		close();
	}

	return (
		<>
			<FileButton
				onChange={selectFile}
				accept={PROMPT_FILE_ACCEPT}
				resetRef={resetRef}
				disabled={disabled}
				inputProps={{ "aria-label": t("promptsImportFor", { target: targetLabel }) }}
			>
				{(props) => (
					<Button
						{...props}
						variant="light"
						size="xs"
						disabled={disabled}
						leftSection={<IconFileImport size={16} />}
						aria-label={t("promptsImportFor", { target: targetLabel })}
					>
						{t("promptsImport")}
					</Button>
				)}
			</FileButton>
			<Modal opened={preview !== null} onClose={close} title={t("promptsImportTitle")} size="lg">
				{preview && (
					<Stack gap="md">
						<div>
							<Text fw={600} style={{ overflowWrap: "anywhere" }}>
								{preview.name}
							</Text>
							<Text size="sm" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{t("promptsImportTarget", { target: targetLabel })}
							</Text>
						</div>
						<Text size="xs" c="dimmed">
							{t("promptsImportHint")}
						</Text>
						{preview.error ? (
							<Alert color="red" role="alert">
								{t(`promptsImportError_${preview.error}`)}
							</Alert>
						) : preview.text === undefined ? (
							<Text size="sm" role="status">
								{t("promptsImportReading")}
							</Text>
						) : (
							<>
								<Textarea
									label={t("promptsImportPreview")}
									value={preview.text}
									readOnly
									rows={10}
									resize="vertical"
									styles={{ input: { maxHeight: "50vh", fontFamily: "monospace" } }}
								/>
								<Text size="xs" c="dimmed" ta="right">
									{t("promptsCharCount", { count: preview.text.length })}
								</Text>
							</>
						)}
						<Group justify="flex-end" gap="xs">
							<Button variant="default" onClick={close}>
								{t("promptsImportCancel")}
							</Button>
							<Button
								variant="light"
								disabled={preview.text === undefined}
								onClick={() => apply("append")}
							>
								{t("promptsImportAppend")}
							</Button>
							<Button disabled={preview.text === undefined} onClick={() => apply("replace")}>
								{t("promptsImportReplace")}
							</Button>
						</Group>
					</Stack>
				)}
			</Modal>
		</>
	);
}
