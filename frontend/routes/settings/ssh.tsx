import {
	ActionIcon,
	Alert,
	Badge,
	Box,
	Button,
	Card,
	Checkbox,
	Code,
	Divider,
	Group,
	Loader,
	Modal,
	NumberInput,
	PasswordInput,
	Select,
	Stack,
	Switch,
	Text,
	Textarea,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { formatSshTunnelEndpoint } from "@shared/ssh-tunnels";
import { IconInfoCircle, IconPlus, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfirmDialog } from "../../components/common/confirm-dialog-context";
import { SshRemoteBrowser } from "../../components/ssh/SshRemoteBrowser";
import { useCurrentUser } from "../../hooks/useAuth";
import { api } from "../../lib/api";
import type {
	CreateSshHostInput,
	SshAuthType,
	SshHostSummary,
	SshProbeResult,
	SshTunnelSummary,
	UpdateSshHostInput,
} from "../../lib/api/ssh-hosts";

export const Route = createFileRoute("/settings/ssh")({
	component: SettingsSshPage,
});

const AUTH_TYPES: SshAuthType[] = ["password", "privateKey", "keyboardInteractive"];

/**
 * Probe outcomes carry hyphens (`auth-failed`); i18n keys cannot, so the wire name is
 * translated here. Every `SshProbeOutcome` needs an entry — the fallback is `error`.
 */
const PROBE_MESSAGE_KEYS: Record<string, string> = {
	ok: "sshProbe_ok",
	unreachable: "sshProbe_unreachable",
	"auth-failed": "sshProbe_authFailed",
	"passphrase-required": "sshProbe_passphraseRequired",
	"host-key-untrusted": "sshProbe_hostKeyUntrusted",
	"interactive-required": "sshProbe_interactiveRequired",
	timeout: "sshProbe_timeout",
	"ssh-missing": "sshProbe_sshMissing",
	error: "sshProbe_error",
};

function showError(error: unknown) {
	notifications.show({
		color: "red",
		message: error instanceof Error ? error.message : String(error),
	});
}

function SettingsSshPage() {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const confirm = useConfirmDialog();
	const { data: currentUser } = useCurrentUser();
	const isAdmin = currentUser?.role === "admin";
	const [createOpen, setCreateOpen] = useState(false);
	const [editing, setEditing] = useState<SshHostSummary | null>(null);
	const [probes, setProbes] = useState<Record<string, SshProbeResult>>({});
	const [assocPath, setAssocPath] = useState("");
	const [assocHost, setAssocHost] = useState<string | null>(null);

	const capabilitiesQuery = useQuery({
		queryKey: ["sshCapabilities"],
		queryFn: () => api.getSshCapabilities(),
		enabled: isAdmin,
		staleTime: 60_000,
	});
	const hostsQuery = useQuery({
		queryKey: ["sshHosts"],
		queryFn: () => api.listSshHosts(),
		enabled: isAdmin,
	});

	const createMut = useMutation({
		mutationFn: (input: CreateSshHostInput) => api.createSshHost(input),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["sshHosts"] });
			setCreateOpen(false);
			notifications.show({ color: "green", message: t("sshCreated") });
		},
		onError: showError,
	});
	const updateMut = useMutation({
		mutationFn: ({ id, input }: { id: string; input: UpdateSshHostInput }) =>
			api.updateSshHost(id, input),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["sshHosts"] });
			setEditing(null);
			notifications.show({ color: "green", message: t("sshUpdated") });
		},
		onError: showError,
	});
	const deleteMut = useMutation({
		mutationFn: (id: string) => api.deleteSshHost(id),
		onSuccess: (_, id) => {
			qc.invalidateQueries({ queryKey: ["sshHosts"] });
			qc.removeQueries({ queryKey: ["sshKnownHost", id] });
			notifications.show({ color: "green", message: t("sshDeleted") });
		},
		onError: showError,
	});
	const testMut = useMutation({
		mutationFn: (id: string) => api.testSshHost(id),
		onSuccess: (result, id) => setProbes((current) => ({ ...current, [id]: result })),
		onError: showError,
	});
	const knownHostMut = useMutation({
		mutationFn: ({
			id,
			action,
			expectedFingerprint,
		}: {
			id: string;
			action: "scan" | "trust" | "reset";
			expectedFingerprint?: string;
		}) =>
			action === "trust"
				? api.trustSshKnownHost(id, expectedFingerprint ?? "")
				: action === "reset"
					? api.resetSshKnownHost(id)
					: api.scanSshKnownHost(id),
		onSuccess: (state, variables) => {
			qc.setQueryData(["sshKnownHost", variables.id], state);
			// A GET only returns persisted trust; keep the scanned fingerprint visible for confirmation.
			if (variables.action !== "scan")
				qc.invalidateQueries({ queryKey: ["sshKnownHost", variables.id] });
		},
		onError: showError,
	});
	const assocMut = useMutation({
		mutationFn: (associations: Record<string, string[]>) =>
			api.setSshProjectAssociations(associations),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["sshHosts"] });
			setAssocPath("");
			setAssocHost(null);
		},
		onError: showError,
	});

	const snapshot = hostsQuery.data;
	const hosts = snapshot?.hosts ?? [];
	const associations = snapshot?.projectHostAssociations ?? {};
	const hostNames = useMemo(() => new Map(hosts.map((host) => [host.id, host.name])), [hosts]);

	const writeAssociations = (next: Record<string, string[]>) => {
		assocMut.mutate(next);
	};

	if (!isAdmin) {
		return <Alert color="yellow">{t("sshAdminOnly")}</Alert>;
	}

	return (
		<Box maw={980}>
			<Group justify="space-between" mb="md">
				<Title order={3}>{t("sshSection")}</Title>
				<Button leftSection={<IconPlus size={16} />} onClick={() => setCreateOpen(true)}>
					{t("sshAddButton")}
				</Button>
			</Group>
			<Text c="dimmed" size="sm" mb="lg">
				{t("sshDescription")}
			</Text>
			{capabilitiesQuery.data && !capabilitiesQuery.data.available ? (
				<Alert color="red" variant="light" mb="md" title={t("sshCapabilityMissingTitle")}>
					{t("sshCapabilityMissingBody")}
				</Alert>
			) : null}
			{capabilitiesQuery.data?.version ? (
				<Text size="xs" c="dimmed" mb="md">
					{t("sshCapabilityVersion", { version: capabilitiesQuery.data.version })}
				</Text>
			) : null}

			{hostsQuery.isLoading ? (
				<Loader />
			) : hosts.length === 0 ? (
				<Alert color="gray">{t("sshEmpty")}</Alert>
			) : (
				<Stack>
					{hosts.map((host) => (
						<SshHostCard
							key={host.id}
							host={host}
							probe={probes[host.id]}
							testing={testMut.isPending && testMut.variables === host.id}
							knownHostBusy={knownHostMut.isPending && knownHostMut.variables?.id === host.id}
							onTest={() => testMut.mutate(host.id)}
							onEdit={() => setEditing(host)}
							onKnownHostAction={(action, expectedFingerprint) =>
								knownHostMut.mutate({ id: host.id, action, expectedFingerprint })
							}
							onDelete={async () => {
								const ok = await confirm({
									title: t("sshDeleteConfirmTitle"),
									message: t("sshDeleteConfirmMessage", { name: host.name }),
									confirmLabel: t("sshDeleteButton"),
									confirmColor: "red",
								});
								if (ok) deleteMut.mutate(host.id);
							}}
						/>
					))}
				</Stack>
			)}

			<Card withBorder mt="lg" padding="md">
				<Stack gap="sm">
					<Text fw={600}>{t("sshAssociationsTitle")}</Text>
					<Text size="sm" c="dimmed">
						{t("sshAssociationsHint")}
					</Text>
					{Object.keys(associations).length === 0 ? (
						<Text size="sm" c="dimmed">
							{t("sshAssociationsEmpty")}
						</Text>
					) : (
						<Stack gap="xs">
							{Object.entries(associations).map(([path, ids]) => (
								<Group key={path} justify="space-between" wrap="nowrap">
									<Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
										<Code>{path}</Code>
										<Group gap={4} wrap="wrap">
											{ids.map((id) => (
												<Badge key={id} variant="light">
													{hostNames.get(id) ?? id}
												</Badge>
											))}
										</Group>
									</Group>
									<Tooltip label={t("sshAssociationsRemove")}>
										<ActionIcon
											color="red"
											variant="subtle"
											onClick={() => {
												const next = { ...associations };
												delete next[path];
												writeAssociations(next);
											}}
										>
											<IconTrash size={16} />
										</ActionIcon>
									</Tooltip>
								</Group>
							))}
						</Stack>
					)}
					<Divider />
					<Group align="flex-end" wrap="wrap">
						<TextInput
							label={t("sshAssociationsProjectPath")}
							placeholder="D:\\work\\repo"
							value={assocPath}
							onChange={(event) => setAssocPath(event.currentTarget.value)}
							style={{ flex: 1, minWidth: 240 }}
						/>
						<Select
							label={t("sshAssociationsHost")}
							data={hosts.map((host) => ({ value: host.id, label: host.name }))}
							value={assocHost}
							onChange={setAssocHost}
							style={{ minWidth: 200 }}
						/>
						<Button
							loading={assocMut.isPending}
							disabled={!assocPath.trim() || !assocHost}
							onClick={() => {
								if (!assocHost) return;
								const existing = Object.entries(associations).find(
									([path]) => path.toLowerCase() === assocPath.trim().toLowerCase(),
								);
								const next = { ...associations };
								if (existing) {
									const [path, ids] = existing;
									next[path] = [...new Set([...ids, assocHost])];
								} else {
									next[assocPath.trim()] = [assocHost];
								}
								writeAssociations(next);
							}}
						>
							{t("sshAssociationsAdd")}
						</Button>
					</Group>
				</Stack>
			</Card>

			<SshHostModal
				opened={createOpen}
				host={null}
				loading={createMut.isPending}
				onClose={() => setCreateOpen(false)}
				onSubmit={(input) => createMut.mutate(input)}
			/>
			<SshHostModal
				opened={!!editing}
				host={editing}
				loading={updateMut.isPending}
				onClose={() => setEditing(null)}
				onSubmit={(input) => {
					if (editing) updateMut.mutate({ id: editing.id, input });
				}}
			/>
		</Box>
	);
}

function SshHostCard({
	host,
	probe,
	testing,
	knownHostBusy,
	onTest,
	onEdit,
	onKnownHostAction,
	onDelete,
}: {
	host: SshHostSummary;
	probe?: SshProbeResult;
	testing: boolean;
	knownHostBusy: boolean;
	onTest: () => void;
	onEdit: () => void;
	onKnownHostAction: (action: "scan" | "trust" | "reset", expectedFingerprint?: string) => void;
	onDelete: () => void;
}) {
	const { t } = useTranslation("settings");
	const knownHost = useQuery({
		queryKey: ["sshKnownHost", host.id],
		queryFn: () => api.getSshKnownHost(host.id),
	});
	const state = knownHost.data;
	const statusColor =
		state?.status === "known" ? "green" : state?.status === "changed" ? "red" : "gray";
	const target = `${host.username ? `${host.username}@` : ""}${host.host}:${host.port}`;

	return (
		<Card withBorder padding="md">
			<Stack gap="sm">
				<Group justify="space-between" align="flex-start" wrap="wrap">
					<Stack gap={4} style={{ minWidth: 0 }}>
						<Group gap="xs" wrap="wrap">
							<Text fw={600}>{host.name}</Text>
							<Badge variant="outline">{t(`sshAuth_${host.authType}`)}</Badge>
							<Badge color={statusColor} variant="light">
								{state ? t(`sshKnownHostStatus_${state.status}`) : "…"}
							</Badge>
							{host.passwordConfigured ? (
								<Badge variant="light">{t("sshBadgePasswordStored")}</Badge>
							) : null}
							{host.privateKeyConfigured ? (
								<Badge variant="light">{t("sshBadgeKeyStored")}</Badge>
							) : null}
						</Group>
						<Text size="sm" c="dimmed">
							<Code>{target}</Code>
						</Text>
						{host.description ? (
							<Text size="sm" c="dimmed">
								{host.description}
							</Text>
						) : null}
						{host.privateKeyPath ? (
							<Text size="xs" c="dimmed">
								{t("sshPrivateKeyPathLabel")}: <Code>{host.privateKeyPath}</Code>
							</Text>
						) : null}
						{state?.fingerprint ? (
							<Text size="xs" c="dimmed">
								{t("sshKnownHostFingerprint")}: <Code>{state.fingerprint}</Code>
							</Text>
						) : null}
					</Stack>
					<Group gap="xs" justify="flex-end">
						<Button size="xs" variant="light" loading={testing} onClick={onTest}>
							{t("sshTestButton")}
						</Button>
						<Button
							size="xs"
							variant="subtle"
							loading={knownHostBusy}
							disabled={
								!state?.observedFingerprint || state.host !== host.host || state.port !== host.port
							}
							onClick={() => onKnownHostAction("trust", state?.observedFingerprint ?? undefined)}
						>
							{t("sshKnownHostTrust")}
						</Button>
						<Button size="xs" variant="subtle" onClick={onEdit}>
							{t("sshEditButton")}
						</Button>
						<Button size="xs" variant="subtle" color="red" onClick={onDelete}>
							{t("sshDeleteButton")}
						</Button>
					</Group>
				</Group>
				<SshTunnelsSection host={host} />
				<SshRemoteBrowser hostId={host.id} />
				{probe ? (
					<Alert
						color={
							probe.outcome === "ok"
								? "green"
								: probe.outcome === "interactive-required"
									? "blue"
									: "red"
						}
						variant="light"
						py="xs"
					>
						<Text size="xs">
							{t(PROBE_MESSAGE_KEYS[probe.outcome] ?? "sshProbe_error")} · {probe.elapsedMs} ms
							{probe.message ? ` · ${probe.message}` : ""}
						</Text>
					</Alert>
				) : null}
				{state && state.status !== "known" ? (
					<Group gap="xs">
						<Button
							size="compact-xs"
							variant="default"
							loading={knownHostBusy}
							onClick={() => onKnownHostAction("scan")}
						>
							{t("sshKnownHostScan")}
						</Button>
						{state.observedFingerprint ? (
							<Text size="xs" c="dimmed">
								{t("sshKnownHostObserved")}: <Code>{state.observedFingerprint}</Code>
							</Text>
						) : null}
					</Group>
				) : null}
				{state && state.status !== "unknown" ? (
					<Button
						size="compact-xs"
						variant="subtle"
						color="red"
						loading={knownHostBusy}
						onClick={() => onKnownHostAction("reset")}
					>
						{t("sshKnownHostReset")}
					</Button>
				) : null}
			</Stack>
		</Card>
	);
}

function SshTunnelsSection({ host }: { host: SshHostSummary }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [remoteHost, setRemoteHost] = useState("127.0.0.1");
	const [remotePort, setRemotePort] = useState<number | string>("");
	const [listenPort, setListenPort] = useState<number | string>("");
	const [open, setOpen] = useState(false);

	const tunnelsQuery = useQuery({
		queryKey: ["sshTunnels", host.id],
		queryFn: () => api.listSshHostTunnels(host.id),
		refetchInterval: (query) =>
			query.state.data?.tunnels.some(
				(tunnel) => tunnel.status === "starting" || tunnel.status === "running",
			)
				? 2000
				: false,
	});
	const startMut = useMutation({
		mutationFn: (input: { remoteHost: string; remotePort: number; listenPort?: number }) =>
			api.startSshTunnel(host.id, input),
		onSuccess: (tunnel) => {
			qc.setQueryData<{ tunnels: SshTunnelSummary[] }>(["sshTunnels", host.id], (current) => {
				const others = (current?.tunnels ?? []).filter((entry) => entry.id !== tunnel.id);
				return { tunnels: [tunnel, ...others] };
			});
			qc.invalidateQueries({ queryKey: ["sshTunnels", host.id] });
			notifications.show({
				color: tunnel.status === "running" ? "green" : "red",
				message:
					tunnel.status === "running"
						? t("sshTunnelStarted", { endpoint: formatSshTunnelEndpoint(tunnel) })
						: (tunnel.error ?? t("sshTunnelFailed")),
			});
		},
		onError: showError,
	});
	const stopMut = useMutation({
		mutationFn: (tunnelId: string) => api.stopSshTunnel(tunnelId),
		onSuccess: () => qc.invalidateQueries({ queryKey: ["sshTunnels", host.id] }),
		onError: showError,
	});

	const tunnels = tunnelsQuery.data?.tunnels ?? [];
	// Everything but a bare keyboard-interactive profile can authenticate without a terminal:
	// the connection is in-process, so a stored password is replayed like a key is.
	const needsTerminal = host.authType === "keyboardInteractive" && !host.passwordConfigured;

	return (
		<Card withBorder padding="sm" bg="var(--mantine-color-default-hover)">
			<Stack gap="xs">
				<Group justify="space-between">
					<Text size="sm" fw={600}>
						{t("sshTunnelsTitle")}
					</Text>
					<Button size="compact-xs" variant="subtle" onClick={() => setOpen((value) => !value)}>
						{open ? t("cancel") : t("sshTunnelCreate")}
					</Button>
				</Group>
				{needsTerminal ? (
					<Text size="xs" c="dimmed">
						{t("sshTunnelInteractiveOnly")}
					</Text>
				) : open ? (
					<Group align="flex-end" wrap="wrap">
						<TextInput
							size="xs"
							label={t("sshTunnelRemoteHost")}
							value={remoteHost}
							onChange={(event) => setRemoteHost(event.currentTarget.value)}
							style={{ minWidth: 180 }}
						/>
						<NumberInput
							size="xs"
							label={t("sshTunnelRemotePort")}
							min={1}
							max={65535}
							value={remotePort}
							onChange={setRemotePort}
							style={{ width: 120 }}
						/>
						<NumberInput
							size="xs"
							label={t("sshTunnelLocalPort")}
							description={t("sshTunnelLocalPortHint")}
							min={1}
							max={65535}
							value={listenPort}
							onChange={setListenPort}
							style={{ width: 140 }}
						/>
						<Button
							size="xs"
							loading={startMut.isPending}
							disabled={!remoteHost.trim() || !Number(remotePort)}
							onClick={() =>
								startMut.mutate({
									remoteHost: remoteHost.trim(),
									remotePort: Number(remotePort),
									...(Number(listenPort) ? { listenPort: Number(listenPort) } : {}),
								})
							}
						>
							{t("sshTunnelStart")}
						</Button>
					</Group>
				) : null}
				{tunnels.length === 0 ? (
					<Text size="xs" c="dimmed">
						{t("sshTunnelEmpty")}
					</Text>
				) : (
					<Stack gap={6}>
						{tunnels.map((tunnel) => (
							<Group key={tunnel.id} justify="space-between" wrap="nowrap" gap="xs">
								<Stack gap={0} style={{ minWidth: 0 }}>
									<Group gap={6} wrap="nowrap">
										<Badge
											size="xs"
											color={
												tunnel.status === "running"
													? "green"
													: tunnel.status === "starting"
														? "blue"
														: tunnel.status === "failed"
															? "red"
															: "gray"
											}
											variant="light"
										>
											{t(`sshTunnelStatus_${tunnel.status}`)}
										</Badge>
										<Code style={{ fontSize: 11 }}>{formatSshTunnelEndpoint(tunnel)}</Code>
									</Group>
									{tunnel.error ? (
										<Text size="xs" c="red">
											{tunnel.error}
										</Text>
									) : null}
								</Stack>
								<Group gap={4} wrap="nowrap">
									{tunnel.detail ? (
										<Tooltip label={tunnel.detail} multiline maw={420}>
											<ActionIcon size="sm" variant="subtle">
												<IconInfoCircle size={14} />
											</ActionIcon>
										</Tooltip>
									) : null}
									{tunnel.status === "running" || tunnel.status === "starting" ? (
										<Button
											size="compact-xs"
											variant="subtle"
											color="red"
											loading={stopMut.isPending && stopMut.variables === tunnel.id}
											onClick={() => stopMut.mutate(tunnel.id)}
										>
											{t("sshTunnelStop")}
										</Button>
									) : null}
								</Group>
							</Group>
						))}
					</Stack>
				)}
			</Stack>
		</Card>
	);
}

function SshHostModal({
	opened,
	host,
	loading,
	onClose,
	onSubmit,
}: {
	opened: boolean;
	host: SshHostSummary | null;
	loading: boolean;
	onClose: () => void;
	// The form always emits a complete payload; an update accepts a create payload as-is.
	onSubmit: (input: CreateSshHostInput) => void;
}) {
	const { t } = useTranslation("settings");
	const [name, setName] = useState("");
	const [hostname, setHostname] = useState("");
	const [port, setPort] = useState<number | string>(22);
	const [username, setUsername] = useState("");
	const [description, setDescription] = useState("");
	const [authType, setAuthType] = useState<SshAuthType>("password");
	const [password, setPassword] = useState("");
	const [privateKey, setPrivateKey] = useState("");
	const [privateKeyPath, setPrivateKeyPath] = useState("");
	const [passphrase, setPassphrase] = useState("");
	const [clearPassword, setClearPassword] = useState(false);
	const [clearPrivateKey, setClearPrivateKey] = useState(false);
	const [proxyType, setProxyType] = useState<"socks5" | "http">("socks5");
	const [proxyUrl, setProxyUrl] = useState("");
	const [proxyPort, setProxyPort] = useState<number | string>(0);
	const [proxyUsername, setProxyUsername] = useState("");
	const [proxyPassword, setProxyPassword] = useState("");
	const [useSystemProxy, setUseSystemProxy] = useState(false);

	useEffect(() => {
		if (!opened) return;
		setName(host?.name ?? "");
		setHostname(host?.host ?? "");
		setPort(host?.port ?? 22);
		setUsername(host?.username ?? "");
		setDescription(host?.description ?? "");
		setAuthType(host?.authType ?? "password");
		// Secret values are never returned by the API, so leave them empty: empty means
		// "keep the stored one", and erasing takes the explicit checkbox.
		setPassword("");
		setPrivateKey("");
		setPrivateKeyPath(host?.privateKeyPath ?? "");
		setPassphrase("");
		setClearPassword(false);
		setClearPrivateKey(false);
		setProxyType(host?.proxy.type ?? "socks5");
		setProxyUrl(host?.proxy.url ?? "");
		setProxyPort(host?.proxy.port ?? 0);
		setProxyUsername(host?.proxy.username ?? "");
		setProxyPassword("");
		setUseSystemProxy(host?.proxy.useSystemProxy ?? false);
	}, [opened, host]);

	const canSubmit = !!name.trim() && !!hostname.trim();
	const interactive = authType === "keyboardInteractive";

	const submit = () => {
		const proxy = {
			type: proxyType,
			url: proxyUrl.trim(),
			port: Number(proxyPort) || 0,
			username: proxyUsername.trim(),
			...(proxyPassword ? { password: proxyPassword } : {}),
			useSystemProxy,
		};
		const base: CreateSshHostInput = {
			name: name.trim(),
			host: hostname.trim(),
			port: Number(port) || 22,
			username: username.trim(),
			authType,
			description: description.trim(),
			privateKeyPath: interactive ? "" : privateKeyPath.trim(),
			...(password ? { password } : {}),
			...(privateKey ? { privateKey } : {}),
			...(passphrase ? { privateKeyPassphrase: passphrase } : {}),
			proxy,
		};
		if (!host) {
			onSubmit(base);
			return;
		}
		onSubmit({
			...base,
			...(clearPassword ? { clearPassword: true } : {}),
			...(clearPrivateKey ? { clearPrivateKey: true, privateKeyPath: "" } : {}),
		});
	};

	return (
		<Modal
			opened={opened}
			onClose={onClose}
			size="lg"
			title={host ? t("sshEditTitle") : t("sshCreateTitle")}
		>
			<Stack>
				<TextInput
					label={t("sshNameLabel")}
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					required
				/>
				<Group grow align="flex-start">
					<TextInput
						label={t("sshHostLabel")}
						placeholder="10.0.0.11"
						value={hostname}
						onChange={(event) => setHostname(event.currentTarget.value)}
						required
					/>
					<NumberInput
						label={t("sshPortLabel")}
						min={1}
						max={65535}
						value={port}
						onChange={setPort}
					/>
				</Group>
				<TextInput
					label={t("sshUsernameLabel")}
					value={username}
					onChange={(event) => setUsername(event.currentTarget.value)}
				/>
				<Textarea
					label={t("sshDescriptionLabel")}
					value={description}
					onChange={(event) => setDescription(event.currentTarget.value)}
					autosize
					minRows={2}
				/>
				<Select
					label={t("sshAuthTypeLabel")}
					data={AUTH_TYPES.map((value) => ({ value, label: t(`sshAuth_${value}`) }))}
					value={authType}
					onChange={(value) => setAuthType((value as SshAuthType) ?? "password")}
				/>
				{interactive ? (
					<Alert color="blue" variant="light">
						<Text size="sm">{t("sshKeyboardInteractiveHint")}</Text>
					</Alert>
				) : (
					<>
						<PasswordInput
							label={t("sshPasswordLabel")}
							placeholder={host?.passwordConfigured ? t("sshSecretKeepPlaceholder") : undefined}
							value={password}
							onChange={(event) => setPassword(event.currentTarget.value)}
						/>
						{host?.passwordConfigured ? (
							<Checkbox
								label={t("sshClearPassword")}
								checked={clearPassword}
								onChange={(event) => setClearPassword(event.currentTarget.checked)}
							/>
						) : null}
						<TextInput
							label={t("sshPrivateKeyPathLabel")}
							description={t("sshPrivateKeyPathHint")}
							value={privateKeyPath}
							onChange={(event) => setPrivateKeyPath(event.currentTarget.value)}
						/>
						<Textarea
							label={t("sshPrivateKeyLabel")}
							description={t("sshPrivateKeyHint")}
							placeholder={host?.privateKeyConfigured ? t("sshSecretKeepPlaceholder") : undefined}
							value={privateKey}
							onChange={(event) => setPrivateKey(event.currentTarget.value)}
							autosize
							minRows={2}
							maxRows={6}
						/>
						{host?.privateKeyConfigured ? (
							<Checkbox
								label={t("sshClearPrivateKey")}
								checked={clearPrivateKey}
								onChange={(event) => setClearPrivateKey(event.currentTarget.checked)}
							/>
						) : null}
						<PasswordInput
							label={t("sshPrivateKeyPassphraseLabel")}
							placeholder={
								host?.privateKeyPassphraseConfigured ? t("sshSecretKeepPlaceholder") : undefined
							}
							value={passphrase}
							onChange={(event) => setPassphrase(event.currentTarget.value)}
						/>
					</>
				)}
				<Divider label={t("sshProxySection")} labelPosition="center" />
				<Group grow align="flex-start">
					<Select
						label={t("sshProxyTypeLabel")}
						data={[
							{ value: "socks5", label: "SOCKS5" },
							{ value: "http", label: "HTTP" },
						]}
						value={proxyType}
						onChange={(value) => setProxyType((value as "socks5" | "http") ?? "socks5")}
					/>
					<TextInput
						label={t("sshProxyUrlLabel")}
						value={proxyUrl}
						onChange={(event) => setProxyUrl(event.currentTarget.value)}
					/>
					<NumberInput
						label={t("sshProxyPortLabel")}
						min={0}
						max={65535}
						value={proxyPort}
						onChange={setProxyPort}
					/>
				</Group>
				<Group grow align="flex-start">
					<TextInput
						label={t("sshProxyUsernameLabel")}
						value={proxyUsername}
						onChange={(event) => setProxyUsername(event.currentTarget.value)}
					/>
					<PasswordInput
						label={t("sshProxyPasswordLabel")}
						placeholder={host?.proxy.passwordConfigured ? t("sshSecretKeepPlaceholder") : undefined}
						value={proxyPassword}
						onChange={(event) => setProxyPassword(event.currentTarget.value)}
					/>
				</Group>
				<Switch
					label={t("sshProxyUseSystemLabel")}
					checked={useSystemProxy}
					onChange={(event) => setUseSystemProxy(event.currentTarget.checked)}
				/>
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose}>
						{t("cancel")}
					</Button>
					<Button loading={loading} disabled={!canSubmit} onClick={submit}>
						{host ? t("sshSaveButton") : t("sshCreateButton")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
