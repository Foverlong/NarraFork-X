import {
	ActionIcon,
	Alert,
	Badge,
	Box,
	Button,
	Card,
	Code,
	Group,
	ScrollArea,
	Stack,
	Text,
	TextInput,
	Tooltip,
} from "@mantine/core";
import { IconArrowUp, IconFolder, IconLink, IconRefresh } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";

/**
 * Read-only remote directory picker for one SSH host.
 *
 * The listing comes from SFTP, so it is a single round trip and the entries already carry their
 * type — nothing here parses `ls` output. Paths are POSIX: the backend rejects anything with a
 * backslash instead of quietly joining a Windows path into something that looks valid.
 */
export function SshRemoteBrowser({ hostId }: { hostId: string }) {
	const { t } = useTranslation("settings");
	const [open, setOpen] = useState(false);
	// Empty means the login directory ("."); its children use relative paths.
	const [path, setPath] = useState("");
	const [draft, setDraft] = useState("");

	const listing = useQuery({
		// Detach from the live query when closed, cancelling only if no other picker uses it.
		queryKey: ["sshRemote", hostId, open ? path : null],
		queryFn: ({ signal }) => api.listSshRemoteDirectory(hostId, path, signal),
		enabled: open,
		retry: false,
		// A directory that disappears mid-session should not be re-fetched in a loop.
		refetchOnWindowFocus: false,
	});

	const data = listing.data;
	const join = (name: string) =>
		data?.path && data.path !== "." ? `${data.path.replace(/\/+$/, "")}/${name}` : name;
	const go = (next: string) => {
		setPath(next);
		setDraft(next);
	};

	return (
		<Card withBorder padding="sm" bg="var(--mantine-color-default-hover)">
			<Stack gap="xs">
				<Group justify="space-between">
					<Text size="sm" fw={600}>
						{t("sshRemoteTitle")}
					</Text>
					<Button
						size="compact-xs"
						variant="subtle"
						onClick={() => {
							setOpen((value) => !value);
							setDraft(path);
						}}
					>
						{open ? t("cancel") : t("sshRemoteOpen")}
					</Button>
				</Group>
				{!open ? (
					<Text size="xs" c="dimmed">
						{t("sshRemoteHint")}
					</Text>
				) : (
					<>
						<Group gap="xs" align="flex-end" wrap="wrap">
							<TextInput
								size="xs"
								label={t("sshRemotePathLabel")}
								placeholder={t("sshRemotePathPlaceholder")}
								value={draft}
								onChange={(event) => setDraft(event.currentTarget.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") go(draft.trim());
								}}
								style={{ flex: 1, minWidth: 220 }}
							/>
							<Tooltip label={t("sshRemoteGo")}>
								<ActionIcon
									size="lg"
									variant="light"
									loading={listing.isFetching}
									onClick={() => go(draft.trim())}
								>
									<IconRefresh size={16} />
								</ActionIcon>
							</Tooltip>
							<Tooltip label={t("sshRemoteUp")}>
								<ActionIcon
									size="lg"
									variant="default"
									disabled={!data?.parent}
									onClick={() => {
										if (data?.parent) go(data.parent);
									}}
								>
									<IconArrowUp size={16} />
								</ActionIcon>
							</Tooltip>
						</Group>

						{data?.path ? (
							<Text size="xs" c="dimmed">
								<Code>{data.path}</Code>
							</Text>
						) : null}

						{listing.error ? (
							<Alert color="red" variant="light" py="xs">
								<Text size="xs">{(listing.error as Error).message}</Text>
							</Alert>
						) : null}

						{data && data.entries.length === 0 ? (
							<Text size="xs" c="dimmed">
								{t("sshRemoteEmpty")}
							</Text>
						) : null}

						{data && data.entries.length > 0 ? (
							<ScrollArea.Autosize mah={260} type="auto">
								<Stack gap={2}>
									{data.entries.map((entry) => (
										<Group key={entry.name} gap="xs" wrap="nowrap">
											{entry.type === "dir" ? (
												<Button
													size="compact-xs"
													variant="subtle"
													leftSection={<IconFolder size={14} />}
													onClick={() => go(join(entry.name))}
													justify="flex-start"
													styles={{ label: { fontFamily: "var(--mantine-font-family-monospace)" } }}
												>
													{entry.name}
												</Button>
											) : (
												<Group gap="xs" wrap="nowrap" pl={6}>
													{entry.type === "link" ? <IconLink size={14} /> : <Box w={14} />}
													<Text size="xs" ff="monospace">
														{entry.name}
													</Text>
												</Group>
											)}
											{entry.type !== "file" ? (
												<Badge size="xs" variant="light" color="gray">
													{t(`sshRemoteType_${entry.type}`)}
												</Badge>
											) : null}
										</Group>
									))}
								</Stack>
							</ScrollArea.Autosize>
						) : null}

						{data?.truncated ? (
							<Text size="xs" c="dimmed">
								{t("sshRemoteTruncated")}
							</Text>
						) : null}
					</>
				)}
			</Stack>
		</Card>
	);
}
