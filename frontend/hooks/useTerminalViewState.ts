import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { api } from "../lib/api";
import { getAuthSnapshot } from "../lib/api/client";
import { useNarratorUiScope } from "./useNarratorUiSummary";

const TERMINAL_VIEW_STATE_QUERY_GC_TIME_MS = 60_000;

interface ViewState {
	layout: string;
	activeTabId: string | null;
	panelAssignments: Record<string, string | string[]> | null;
}

type ViewKey = readonly ["terminalViewState", { narratorId?: string }, number];
interface ViewSave {
	key: ViewKey;
	patch: Partial<ViewState>;
}

function requireGeneration(generation: number) {
	if (getAuthSnapshot().generation !== generation)
		throw new DOMException("Session changed", "AbortError");
}

export function useTerminalViewState({ narratorId }: { narratorId?: string }) {
	const qc = useQueryClient();
	const { generation, hasToken } = useNarratorUiScope();
	const queryKey = useMemo<ViewKey>(
		() => ["terminalViewState", { narratorId }, generation],
		[narratorId, generation],
	);
	const batch = useRef<{
		key: ViewKey;
		patch?: Partial<ViewState>;
		timer?: ReturnType<typeof setTimeout>;
	} | null>(null);

	const query = useQuery<ViewState>({
		queryKey,
		queryFn: () => {
			requireGeneration(generation);
			return api.getTerminalViewState({ narratorId });
		},
		enabled: hasToken && !!narratorId,
		gcTime: TERMINAL_VIEW_STATE_QUERY_GC_TIME_MS,
	});

	const { mutate } = useMutation({
		mutationKey: queryKey,
		// Serialize consecutive batches; the last edit must win even on a slow connection.
		scope: { id: JSON.stringify(queryKey) },
		mutationFn: ({ key, patch }: ViewSave) => {
			requireGeneration(key[2]);
			return api.updateTerminalViewState({ ...key[1], ...patch });
		},
		onSuccess: (_result, { key }) => {
			// Don't read an earlier save over a newer optimistic edit.
			if (
				getAuthSnapshot().generation !== key[2] ||
				(batch.current?.key === key && batch.current.patch) ||
				qc.isMutating({ mutationKey: key, exact: true }) > 1
			)
				return;
			return qc.invalidateQueries({ queryKey: key, exact: true });
		},
	});

	const flush = useCallback(() => {
		const draft = batch.current;
		if (!draft?.patch) return;
		clearTimeout(draft.timer);
		const { key, patch } = draft;
		draft.patch = undefined;
		if (getAuthSnapshot().generation === key[2]) mutate({ key, patch });
	}, [mutate]);

	useEffect(() => {
		batch.current = { key: queryKey };
		return () => {
			// Save the departing narrator's edits, never replay them under a new login.
			flush();
			batch.current = null;
		};
	}, [queryKey, flush]);

	const update = useCallback(
		(data: Partial<ViewState>) => {
			const draft = batch.current;
			if (
				draft?.key !== queryKey ||
				!hasToken ||
				!narratorId ||
				getAuthSnapshot().generation !== generation
			)
				return;
			void qc.cancelQueries({ queryKey, exact: true });
			qc.setQueryData<ViewState>(queryKey, (old) => ({
				...(old ?? { layout: "single", activeTabId: null, panelAssignments: null }),
				...data,
			}));
			draft.patch = { ...draft.patch, ...data };
			clearTimeout(draft.timer);
			draft.timer = setTimeout(flush, 500);
		},
		[queryKey, hasToken, narratorId, generation, qc, flush],
	);

	return {
		data: query.data,
		isLoading: query.isLoading,
		isFetching: query.isFetching,
		isError: query.isError,
		refetch: query.refetch,
		update,
	};
}
