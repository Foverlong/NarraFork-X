import type { QueryClient } from "@tanstack/react-query";
import * as reactQuery from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { type ApiError, getAuthSnapshot, subscribeAuth } from "../lib/api/client";
import { clearCurrentUserCache, readCurrentUserCache } from "../lib/current-user-cache";

type CacheQuery = ReturnType<ReturnType<QueryClient["getQueryCache"]>["getAll"]>[number];
type CacheObserver = CacheQuery["observers"][number];
type SuspendedObserver = {
	options: CacheObserver["options"];
	enabled: CacheObserver["options"]["enabled"];
};

const meFilter = { queryKey: ["auth", "me"], exact: true };
const clients = new WeakMap<
	QueryClient,
	{
		generation: number;
		count: number;
		stop?: () => void;
		suspended: Map<CacheObserver, SuspendedObserver>;
	}
>();

function runBatched(fn: () => void): void {
	if (typeof reactQuery.notifyManager?.batch === "function") {
		reactQuery.notifyManager.batch(fn);
		return;
	}
	fn();
}

function isMeQueryKey(queryKey: unknown): boolean {
	return (
		Array.isArray(queryKey) &&
		queryKey.length === 2 &&
		queryKey[0] === "auth" &&
		queryKey[1] === "me"
	);
}

function getClientState(qc: QueryClient, generation: number) {
	let state = clients.get(qc);
	if (!state) {
		state = { generation, count: 0, suspended: new Map() };
		clients.set(qc, state);
	}
	return state;
}

/** Register the old lifetime before login persists a replacement credential. */
export function prepareSessionCache(qc: QueryClient): void {
	getClientState(qc, getAuthSnapshot().generation);
}

function refreshSessionQueries(qc: QueryClient): void {
	const { generation, hasToken, userId } = getAuthSnapshot();
	const state = getClientState(qc, generation);
	if (state.generation !== generation) {
		state.generation = generation;
		state.suspended.clear();
		runBatched(() => {
			const queries = qc.getQueryCache().getAll();
			const observers = queries.flatMap((query) => [...query.observers]);
			for (const query of queries) {
				// Cancel even transports that ignore AbortSignal, and erase the old query's
				// data before reattaching observers (including keepPreviousData observers).
				query.destroy();
				query.setState({
					data: undefined,
					dataUpdatedAt: 0,
					error: null,
					errorUpdatedAt: 0,
					status: "pending",
					fetchStatus: "idle",
				});
			}
			qc.getQueryCache().clear();
			// Removing alone leaves mounted observers attached to retired queries. Rebind
			// them to new queries without letting the previous account's `enabled: true`
			// fire requests before the replacement identity is confirmed.
			for (const observer of observers) {
				if (isMeQueryKey(observer.options.queryKey)) {
					observer.setOptions({
						...observer.options,
						initialData: undefined,
						placeholderData: undefined,
						enabled: hasToken,
					});
					continue;
				}
				const previousEnabled = observer.options.enabled;
				observer.setOptions({
					...observer.options,
					initialData: undefined,
					placeholderData: undefined,
					enabled: false,
				});
				if (hasToken && previousEnabled !== false) {
					state.suspended.set(observer, {
						options: observer.options,
						enabled: previousEnabled,
					});
				}
			}
		});
	}
	if (hasToken && userId !== null && state.suspended.size > 0) {
		const pending = [...state.suspended.entries()];
		state.suspended.clear();
		runBatched(() => {
			for (const [observer, entry] of pending) {
				// If React already re-rendered and reconfigured this observer for the new
				// user, its options object changed and must not be overwritten.
				if (observer.options !== entry.options) continue;
				observer.setOptions({
					...observer.options,
					enabled: entry.enabled,
				});
			}
		});
	}
}

function observeCurrentUser(qc: QueryClient) {
	const state = getClientState(qc, getAuthSnapshot().generation);
	if (state.count++ === 0) {
		const refresh = () => refreshSessionQueries(qc);
		state.stop = subscribeAuth(refresh);
		refresh();
	}
	return () => {
		if (--state.count !== 0) return;
		state.stop?.();
		state.stop = undefined;
	};
}

/** Seed the public query with a profile returned as part of a successful login. */
export function seedCurrentUser(
	qc: QueryClient,
	generation: number,
	user: Awaited<ReturnType<typeof api.me>>,
): void {
	if (getAuthSnapshot().generation !== generation) return;
	refreshSessionQueries(qc);
	void qc.cancelQueries(meFilter);
	qc.setQueryData(meFilter.queryKey, user);
}

/** Read-only identity query: no login flows or language initialization dependencies. */
export function useCurrentUser() {
	const qc = reactQuery.useQueryClient();
	prepareSessionCache(qc);
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	// Infer the profile from the endpoint, not the lazy placeholder function.
	const query = reactQuery.useQuery<Awaited<ReturnType<typeof api.me>>>({
		queryKey: meFilter.queryKey,
		queryFn: async ({ signal }) => {
			const { generation } = getAuthSnapshot();
			try {
				const user = await api.me({ signal });
				signal.throwIfAborted();
				if (getAuthSnapshot().generation !== generation) {
					throw new DOMException("Session changed", "AbortError");
				}
				return user;
			} catch (error) {
				if ((error as ApiError)?.status === 401 && getAuthSnapshot().generation === generation) {
					clearCurrentUserCache();
				}
				throw error;
			}
		},
		enabled: auth.hasToken,
		// A persisted profile can paint the initial shell without becoming auth evidence
		// (or being restored as initial query data during a credential change).
		placeholderData: () => (auth.hasToken ? readCurrentUserCache() : undefined),
		refetchOnMount: auth.userId ? true : "always",
		retry: (failureCount, error) => {
			// 401 = token invalid/expired; 404 = user deleted while token still valid.
			const status = (error as ApiError)?.status;
			if (status === 401 || status === 404) return false;
			return failureCount < 3;
		},
		staleTime: 30_000,
	});
	useEffect(() => observeCurrentUser(qc), [qc]);
	return query;
}
