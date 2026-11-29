import type {
	SshAuthType,
	SshHostSummary,
	SshHostsSnapshot,
	SshKnownHostState,
	SshProbeResult,
	SshProxyType,
} from "@shared/ssh-hosts";
import { request } from "./client";

export type { SshAuthType, SshHostSummary, SshHostsSnapshot, SshKnownHostState, SshProbeResult };

export interface SshProxyInput {
	type?: SshProxyType;
	url?: string;
	port?: number;
	username?: string;
	password?: string;
	useSystemProxy?: boolean;
}

export interface CreateSshHostInput {
	name: string;
	description?: string;
	host: string;
	port?: number;
	username?: string;
	authType?: SshAuthType;
	password?: string;
	privateKey?: string;
	privateKeyPath?: string;
	privateKeyPassphrase?: string;
	proxy?: SshProxyInput;
}

/**
 * Secret fields are optional and an absent value means "keep what is stored"; erasing is
 * the explicit `clear*` flag. A settings form that only knows `passwordConfigured` cannot
 * resend a password it never received.
 */
export interface UpdateSshHostInput extends Partial<CreateSshHostInput> {
	clearPassword?: boolean;
	clearPrivateKey?: boolean;
	clearPrivateKeyPassphrase?: boolean;
}

export const sshHostsApi = {
	listSshHosts: () => request<SshHostsSnapshot>("/ssh-hosts"),
	createSshHost: (input: CreateSshHostInput) =>
		request<SshHostSummary>("/ssh-hosts", { method: "POST", body: JSON.stringify(input) }),
	updateSshHost: (id: string, input: UpdateSshHostInput) =>
		request<SshHostSummary>(`/ssh-hosts/${id}`, { method: "PATCH", body: JSON.stringify(input) }),
	deleteSshHost: (id: string) => request<{ ok: boolean }>(`/ssh-hosts/${id}`, { method: "DELETE" }),
	setSshProjectAssociations: (associations: Record<string, string[]>) =>
		request<{ associations: Record<string, string[]> }>("/ssh-hosts/associations", {
			method: "PUT",
			body: JSON.stringify({ associations }),
		}),
	testSshHost: (id: string, timeoutMs?: number) =>
		request<SshProbeResult>(`/ssh-hosts/${id}/test`, {
			method: "POST",
			body: JSON.stringify(timeoutMs ? { timeoutMs } : {}),
		}),
	getSshKnownHost: (id: string) => request<SshKnownHostState>(`/ssh-hosts/${id}/known-host`),
	scanSshKnownHost: (id: string) =>
		request<SshKnownHostState>(`/ssh-hosts/${id}/known-host/scan`, {
			method: "POST",
			body: JSON.stringify({}),
		}),
	trustSshKnownHost: (id: string) =>
		request<SshKnownHostState>(`/ssh-hosts/${id}/known-host/trust`, {
			method: "POST",
			body: JSON.stringify({}),
		}),
	resetSshKnownHost: (id: string) =>
		request<SshKnownHostState>(`/ssh-hosts/${id}/known-host/reset`, {
			method: "POST",
			body: JSON.stringify({}),
		}),
};
