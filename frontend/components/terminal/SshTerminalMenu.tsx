import { ActionIcon, Menu, Text } from "@mantine/core";
import { IconServer } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import { api } from "../../lib/api";
import type { SshHostSummary } from "../../lib/api/ssh-hosts";

/**
 * "Open an SSH session here" — a menu of the saved SSH hosts.
 *
 * Renders nothing for non-admins: the host list is infrastructure inventory and its routes are
 * admin-only, so a visible-but-empty menu would just be a dead control.
 */
export function SshTerminalMenu({
	onPick,
	disabled,
	pending,
}: {
	onPick: (host: SshHostSummary) => void;
	disabled?: boolean;
	pending?: boolean;
}) {
	const { t } = useTranslation("terminal");
	const { data: currentUser } = useCurrentUser();
	const isAdmin = currentUser?.role === "admin";
	const hostsQuery = useQuery({
		queryKey: ["sshHosts", "terminal-menu"],
		queryFn: () => api.listSshHosts(),
		enabled: isAdmin === true,
		staleTime: 60_000,
	});
	const hosts = hostsQuery.data?.hosts ?? [];
	if (!isAdmin || hosts.length === 0) return null;

	return (
		<Menu position="bottom-end" withinPortal>
			<Menu.Target>
				<ActionIcon
					variant="light"
					aria-label={t("sshMenuLabel")}
					disabled={disabled}
					loading={pending}
				>
					<IconServer size={16} />
				</ActionIcon>
			</Menu.Target>
			<Menu.Dropdown>
				<Menu.Label>{t("sshMenuLabel")}</Menu.Label>
				{hosts.map((host) => (
					<Menu.Item key={host.id} onClick={() => onPick(host)}>
						<Text size="sm">{host.name}</Text>
						<Text size="xs" c="dimmed">
							{host.username ? `${host.username}@` : ""}
							{host.host}:{host.port}
						</Text>
					</Menu.Item>
				))}
			</Menu.Dropdown>
		</Menu>
	);
}
