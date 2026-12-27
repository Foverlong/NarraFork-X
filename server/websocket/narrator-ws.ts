import { ERROR_CATALOG } from "@shared/error-catalog";
import { HUMAN_ATTENTION_CHANGED_WS_TYPE } from "@shared/human-attention";
import type { CatchUpCursor } from "@shared/narrator-catch-up";
import { NOTIFICATION_CENTER_CHANGED_WS_TYPE } from "@shared/notification-center";
import {
	TEXT_DOCUMENT_PACKET_BYTES,
	TEXT_DOCUMENT_PAGE_CHARS,
} from "@shared/pretext-layout/text-document";
import type { ReasoningTranslationVisibilityReport } from "@shared/reasoning-translation";
import {
	NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
	NARRATOR_WS_SUBSCRIPTION_LIMIT_ERROR_CODE,
	type NarratorWsSubscriptionLimitError,
	RECENT_TABS_WS_BATCH_SIZE,
} from "@shared/recent-tabs";
import { UNATTENDED_CHANGED_WS_TYPE } from "@shared/unattended";
import type { ServerWebSocket } from "bun";
import {
	measureSerializedCharacters,
	queueContextCharacterRefresh,
} from "../lib/context-characters";
import { toolInputStreamSource } from "../services/tool-input-stream-source";

export const MAX_NARRATOR_SUBSCRIPTIONS_PER_CONNECTION =
	NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION;

import type { GitWorkspaceClientMessage } from "@shared/git-workspace-events";
import { and, count as countFn, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db";
import { narrators, narratorToolCalls, terminals, users } from "../db/schema";
import { updateBashTimeout } from "../lib/agent/tools/bash";
import { listSessions as listBrowserSessions } from "../lib/browser/session";
import { AppError, ForbiddenError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { hotOnce, hotSafe } from "../lib/hot-safe";
import { logger } from "../lib/logger";
import { parseSubstatus } from "../lib/narrator-utils";
import { nugAvailabilityPoller } from "../lib/nug-availability-poller";
import { getUserLanguage } from "../lib/prompt-i18n";
import { getSettingsRevision, subscribeSettingsChanges } from "../lib/settings";
import { narratorWsMessageSchema } from "../lib/validators";
import type {
	BlockAllSkillsResult,
	BlockSkillResult,
	LoadToolNotFound,
	LoadToolResult,
	UnblockAllSkillsResult,
	UnblockSkillResult,
	UnloadToolNotFound,
	UnloadToolResult,
} from "../services/command-service";
import { resolveCommand } from "../services/command-service";
import { editorFileSubscriptions } from "../services/editor-file-subscription";
import { canReadNarrator, canWriteNarrator, NARRATOR_ACL_COLUMNS } from "../services/narrator-acl";
import { getStreamingSnapshot, getSubagentOutputCounts } from "../services/narrator-event-handler";
import {
	handleBlockAllSkillsCommand,
	handleBlockSkillCommand,
	handleLoadToolCommand,
	handleUnblockAllSkillsCommand,
	handleUnblockSkillCommand,
	handleUnloadToolCommand,
	narratorService,
} from "../services/narrator-service";
import {
	clearBufferedMessageSoftStopIfIdle,
	clearBufferedMessages,
	getBufferedMessagesAsync,
	isRefusedOutlineGoal,
	pushBufferedMessage,
	removeBufferedMessage,
	resolveDecisionNarratorId,
	resolvePermissionOrDangerReflection,
	toBufferSummary,
	updateBufferedMessage,
} from "../services/narrator-session";
import {
	committedNarratorStatusPatch,
	type NarratorStatusVersion,
	narratorStatusPatchColumns,
	nextNarratorStatusVersion,
} from "../services/narrator-status-version";
import { addStatsSubscriber, removeStatsSubscriber } from "../services/output-stats";
import { permissionPolicyChanges } from "../services/permission-rule-service";
import type { PublicShareConnectionLease } from "../services/public-narrator-share-connections";
import {
	isPublicToolSourceAllowed,
	projectPublicNarratorEvent as projectPublicNarratorPayloadEvent,
	rememberPublicToolIdentity,
} from "../services/public-narrator-share-gen-ui";
import {
	onPublicShareRevoked,
	revalidatePublicShare,
	type VerifiedPublicShare,
} from "../services/public-narrator-share-service";
import { reasoningTranslationScheduler } from "../services/reasoning-translation-runtime";
import { readDecisionTarget, recordTeamPersonDecision } from "../services/teams/team-decisions";
import {
	bufferRealtimeMessage,
	type CatchUpBuffer,
	collectMessageIds,
	createCatchUpBuffer,
	drainCatchUpBuffer,
} from "./catch-up-buffer";
import { handleEditorFileMessage, releaseEditorFileSubscriptions } from "./editor-file-ws";
import { registerExecutionDeviceChangeBroadcast } from "./execution-device-events";
import { handleGitWorkspaceMessage, releaseGitWorkspaceSubscriptions } from "./git-workspace-ws";
import { projectNarratorActivityEvent } from "./narrator-activity-projection";
import {
	toBlockCatchUp,
	toBlockFrames,
	toBlockSnapshot,
	toolOpened,
} from "./narrator-block-protocol";
import {
	handleCommunicationMessage,
	releaseCommunicationSubscriptions,
} from "./narrator-communication-ws";
import {
	createCodexQuotaOverviewWsMessage,
	type NarratorListStateSnapshotItem,
	type NarratorServerMessage,
} from "./narrator-ws-types";
import { releaseOutlineLive } from "./outline-live-ws";
import { handleOutlinePageMessage, releaseOutlinePageSubscriptions } from "./outline-page-ws";
import type { WSData } from "./ws-handler";

// Re-export the type so existing `import { NarratorServerMessage } from "../websocket/narrator-ws"` keeps working
export type { NarratorServerMessage } from "./narrator-ws-types";

// === Types ===

export interface NarratorWSData {
	connectedAt: number;
	lastPongAt: number;
	subscribedNarrators: Set<string>;
	/**
	 * Subset of `subscribedNarrators` watched only at activity level: they receive
	 * the {@link projectNarratorActivityEvent} projection instead of the full stream.
	 * The client owns the level (it ref-counts its handles): an `activity` subscribe
	 * sets it, any other kind clears it.
	 */
	activityOnlyNarrators?: Set<string>;
	subscribedStats?: boolean;
	/** narratorId → number of in-flight catch-up queries buffering realtime frames. */
	catchingUpNarrators: Map<string, number>;
	catchUpBuffers: Map<string, CatchUpBuffer>;
	/**
	 * Chat rooms this connection receives live messages for.
	 *
	 * Kept on the narrator channel rather than a new endpoint: this socket already
	 * carries the user identity, heartbeat and session-expiry eviction that a chat
	 * channel would otherwise have to reimplement.
	 */
	subscribedChatRooms: Set<string>;
	userId?: string;
	sessionId?: string;
	sessionExp?: number;
	username?: string;
	avatarColor?: string | null;
	avatarImageId?: string | null;
	/**
	 * Live role, for the admin short-circuit in narrator authorization. Captured at
	 * upgrade and refreshed whenever the user's authorization changes (see
	 * `revalidateSessionSockets`). Absent on connections whose user row could not be
	 * resolved, which are treated as non-admin.
	 */
	userRole?: string;
	/**
	 * Anonymous public-share reader. When present the connection carries NO user
	 * identity: narrator subscribe is scoped to exactly this share's narrator,
	 * chat subscribe to exactly its discussion room, and write frames stay
	 * refused by the existing `!userId` guard (read-only by construction).
	 * Revalidated at subscribe time; a revocation closes the socket.
	 */
	publicShare?: VerifiedPublicShare;
	publicShareConnectionLease?: PublicShareConnectionLease;
}

type NarratorSubscriptionKind = "list" | "panel" | "messages" | "activity";

// Client → Server messages
export type NarratorClientMessage =
	| GitWorkspaceClientMessage
	| ReasoningTranslationVisibilityReport
	| import("@shared/editor-file-events").EditorFileClientMessage
	| import("@shared/outline-page-events").OutlinePageClientMessage
	| import("@shared/narrator-communication").CommunicationClientMessage
	| { type: "pong" }
	| {
			type: "subscribe";
			narratorIds: string[];
			catchUpCursor?: CatchUpCursor;
			kind?: NarratorSubscriptionKind;
			requestId?: string;
			version?: number;
			/** `activity` only: lower narrators already streamed in full (see subscribe). */
			downgrade?: boolean;
	  }
	| { type: "unsubscribe"; narratorIds: string[] }
	| {
			type: "permission_decision";
			requestId: string;
			decision: "allow" | "deny";
			message?: string;
			answers?: Record<string, string>;
			feedbackText?: string;
			compactAfter?: boolean;
			updatedPlan?: string;
	  }
	| { type: "buffer_message"; narratorId: string; text: string }
	| { type: "cancel_buffer"; narratorId: string }
	| { type: "update_buffer"; narratorId: string; messageId: string; text: string }
	| { type: "remove_buffer"; narratorId: string; messageId: string }
	| { type: "presence_join"; narratorId: string }
	| { type: "presence_leave"; narratorId: string }
	| { type: "chat_subscribe"; roomIds: string[]; requestId?: string }
	| { type: "chat_unsubscribe"; roomIds: string[] }
	| { type: "subscribe_stats" }
	| { type: "unsubscribe_stats" }
	| {
			type: "sync_check";
			narratorId: string;
			version: number;
			catchUpCursor?: CatchUpCursor;
			kind?: "messages";
			requestId?: string;
	  }
	| { type: "update_timeout"; narratorId: string; toolUseId: string; timeoutMs: number };

// === Connection registry ===

type NarratorWS = ServerWebSocket<WSData & { channel: "narrator" }>;

const translationHolders = new WeakMap<NarratorWS, Map<string, { narratorId: string }>>();

function releaseTranslationDemand(ws: NarratorWS, narratorId?: string): void {
	const holders = translationHolders.get(ws);
	for (const [id, holder] of holders ?? []) {
		if (narratorId && holder.narratorId !== narratorId) continue;
		reasoningTranslationScheduler.replace(holder, []);
		holders?.delete(id);
	}
}

function setTranslationDemand(ws: NarratorWS, report: ReasoningTranslationVisibilityReport): void {
	const { narratorId, visibilityId, targets } = report;
	const userId = ws.data.userId;
	const current = subscriptionCurrent(ws, narratorId);
	if (!userId || !current() || ws.data.activityOnlyNarrators?.has(narratorId)) return;
	const holders = translationHolders.get(ws) ?? new Map<string, { narratorId: string }>();
	const previous = holders.get(visibilityId);
	if (previous && previous.narratorId !== narratorId) return;
	if (!targets.length) {
		if (previous) reasoningTranslationScheduler.replace(previous, []);
		holders.delete(visibilityId);
		return;
	}
	if (!previous && holders.size >= 8) return;
	const holder = previous ?? { narratorId };
	holders.set(visibilityId, holder);
	translationHolders.set(ws, holders);
	const viewer = {
		narratorId,
		userId,
		authorize: async (owner: string) => {
			const user = await db.query.users.findFirst({
				where: eq(users.id, userId),
				columns: { role: true },
			});
			if (!user) return false;
			const principal = { userId, isAdmin: user.role === "admin" };
			return (
				(await authorizeNarratorId(narratorId, principal, "write")) &&
				(owner === narratorId || (await authorizeNarratorId(owner, principal, "write")))
			);
		},
	};
	reasoningTranslationScheduler.replace(
		holder,
		targets.map((target) => ({
			viewer,
			target,
			publish: (patch) => {
				broadcastToNarrator(narratorId, patch);
				if (patch.ownerNarratorId !== narratorId)
					broadcastToNarrator(patch.ownerNarratorId, {
						...patch,
						narratorId: patch.ownerNarratorId,
					});
			},
		})),
		({ target }, status) =>
			queueMicrotask(() => {
				if (!current() || ws.data.activityOnlyNarrators?.has(narratorId)) return;
				safeSend(ws, {
					type: "reasoning_translation_status",
					narratorId,
					visibilityId,
					target,
					status,
				});
			}),
	);
}

type ViewerInfo = {
	userId: string;
	username: string;
	avatarColor: string | null;
	avatarImageId: string | null;
};

const connections = hotSafe("narrafork.narratorWs.connections", () => new Set<NarratorWS>());
const connectionsByUserId = hotSafe(
	"narrafork.narratorWs.connectionsByUserId",
	() => new Map<string, Set<NarratorWS>>(),
);

// A revoked share link drops its open sockets immediately rather than waiting
// for the next revalidation: the revoke listener fires post-commit, and closing
// here is the only place that sees the live connection set.
const shareRevocationBridge = hotSafe<{ dispose?: () => void }>(
	"narrafork.narratorWs.shareRevocationBridge",
	() => ({}),
);
shareRevocationBridge.dispose?.();
shareRevocationBridge.dispose = onPublicShareRevoked((shareId) => {
	for (const ws of connections) {
		if (ws.data.publicShare?.shareId !== shareId) continue;
		// Retire both subscriptions and any pending ACKs before the close callback arrives.
		removeConnection(ws, 4001);
	}
});

function addConnection(ws: NarratorWS): void {
	connections.add(ws);
	const userId = ws.data.userId;
	if (!userId || ws.data.publicShare) return;
	let userConnections = connectionsByUserId.get(userId);
	if (!userConnections) {
		userConnections = new Set();
		connectionsByUserId.set(userId, userConnections);
	}
	userConnections.add(ws);
}

function removeConnection(ws: NarratorWS, shareCloseCode = 1001): void {
	const removed = connections.delete(ws);
	narratorSubscriptionStates.delete(ws);
	if (ws.data.subscribedStats) {
		ws.data.subscribedStats = false;
		removeStatsSubscriber();
	}
	removeAllPresence(ws);
	ws.data.subscribedNarrators.clear();
	ws.data.activityOnlyNarrators?.clear();
	ws.data.catchingUpNarrators.clear();
	ws.data.catchUpBuffers.clear();
	releaseTranslationDemand(ws);
	toolInputLaneSender.close(ws);
	ws.data.publicShareConnectionLease?.release();
	removeAllChatSubscriptions(ws);
	releaseGitWorkspaceSubscriptions(ws);
	releaseEditorFileSubscriptions(ws);
	releaseOutlinePageSubscriptions(ws);
	releaseCommunicationSubscriptions(ws);
	releaseOutlineLive(ws);
	if (removed && ws.data.publicShare) {
		try {
			ws.close(
				shareCloseCode,
				shareCloseCode === 4001 ? "Share link revoked" : "Share connection closed",
			);
		} catch {
			/* Already closed. */
		}
	}
	const userId = ws.data.userId;
	if (!userId || ws.data.publicShare) return;
	const userConnections = connectionsByUserId.get(userId);
	if (!userConnections) return;
	userConnections.delete(ws);
	if (userConnections.size === 0) connectionsByUserId.delete(userId);
}

// === Chat room subscriptions ===
//
// A reverse index so delivering one chat message walks only that room's
// subscribers instead of the whole connection set (which is what
// `broadcastToNarrator` has to do, and what makes `broadcastToAll` expensive).
//
// A discussion follows its narrator's ACL, independently of whether that narrator
// is also subscribed. DMs and bot conversations follow their own membership.
const chatRoomSubscribers = hotSafe(
	"narrafork.narratorWs.chatRoomSubscribers",
	() => new Map<string, Set<NarratorWS>>(),
);

/** Per-connection ceiling, mirroring the narrator subscription cap's intent. */
export const MAX_CHAT_ROOM_SUBSCRIPTIONS_PER_CONNECTION = 50;

// Each owner needs its own ACK. Unsubscribe cancels every pending join for a room,
// but another simultaneous subscribe must not invalidate an earlier owner's ACK.
type PendingChatJoin = { requestId?: string };
const pendingChatJoins = hotSafe(
	"narrafork.narratorWs.pendingChatJoins",
	() => new WeakMap<NarratorWS, Map<string, Set<PendingChatJoin>>>(),
);

interface ChatSubscription {
	/** null = a personal conversation, undefined = unknown (e.g. after hot reload). */
	narratorId?: string | null;
	requestId?: string;
	refreshing?: boolean;
	missed?: boolean;
}

function addChatSubscription(ws: NarratorWS, roomId: string, room: ChatSubscription): void {
	subscriptionState(ws).rooms.set(roomId, room);
	ws.data.subscribedChatRooms.add(roomId);
	let subscribers = chatRoomSubscribers.get(roomId);
	if (!subscribers) {
		subscribers = new Set();
		chatRoomSubscribers.set(roomId, subscribers);
	}
	subscribers.add(ws);
}

function removeChatSubscription(ws: NarratorWS, roomId: string): void {
	pendingChatJoins.get(ws)?.delete(roomId);
	narratorSubscriptionStates.get(ws)?.rooms?.delete(roomId);
	ws.data.subscribedChatRooms.delete(roomId);
	const subscribers = chatRoomSubscribers.get(roomId);
	if (!subscribers) return;
	subscribers.delete(ws);
	if (subscribers.size === 0) chatRoomSubscribers.delete(roomId);
}

function removeAllChatSubscriptions(ws: NarratorWS): void {
	pendingChatJoins.get(ws)?.clear();
	pendingChatJoins.delete(ws);
	for (const roomId of ws.data.subscribedChatRooms ?? []) removeChatSubscription(ws, roomId);
}

function denyChatSubscription(ws: NarratorWS, roomId: string): void {
	const pending = pendingChatJoins.get(ws)?.get(roomId);
	const requestIds = new Set([narratorSubscriptionStates.get(ws)?.rooms?.get(roomId)?.requestId]);
	for (const attempt of pending ?? []) requestIds.add(attempt.requestId);
	removeChatSubscription(ws, roomId);
	for (const requestId of requestIds) {
		if (
			requestId &&
			!safeSend(ws, { type: "chat:subscription_denied", roomId, requestId, status: 403 })
		)
			break;
	}
}

function failChatSubscription(ws: NarratorWS, roomId: string, error: unknown): void {
	if (error instanceof AppError && [403, 404].includes(error.statusCode)) {
		denyChatSubscription(ws, roomId);
		return;
	}
	// Never keep streaming on an uncertain verdict, but don't tell the client to
	// discard its local history for a transient storage error.
	removeChatSubscription(ws, roomId);
	logger.warn("Chat subscribe failed", { roomId, error: String(error) });
	safeSend(ws, { type: "error", message: "Chat subscription temporarily unavailable" });
}

function chatSubscriptionPaused(ws: NarratorWS, roomId: string, missed = false): boolean {
	const state = narratorSubscriptionStates.get(ws);
	const room = state?.rooms?.get(roomId);
	if (!state?.paused && !room?.refreshing) return false;
	if (room && missed) room.missed = true;
	return true;
}

/** Deliver a chat frame to every connection subscribed to that room. */
export function broadcastToChatRoom(roomId: string, message: NarratorServerMessage): void {
	const subscribers = chatRoomSubscribers.get(roomId);
	if (!subscribers || subscribers.size === 0) return;
	const payload = JSON.stringify(message);
	for (const ws of subscribers) {
		if (!connectionOpen(ws) || chatSubscriptionPaused(ws, roomId, true)) continue;
		if (ws.data.publicShare && ws.data.publicShare.roomId !== roomId) continue;
		try {
			ws.send(payload);
		} catch {
			removeConnection(ws);
		}
	}
}

/** User ids that currently have this room open (used to skip redundant badge pushes). */
export function getChatRoomSubscriberUserIds(roomId: string): Set<string> {
	const result = new Set<string>();
	const subscribers = chatRoomSubscribers.get(roomId);
	if (!subscribers) return result;
	for (const ws of subscribers) {
		if (ws.data.userId && connectionOpen(ws) && !chatSubscriptionPaused(ws, roomId))
			result.add(ws.data.userId);
	}
	return result;
}

// === Presence tracking ===
// Map<narratorId, Map<wsInstance, ViewerInfo>>
const presenceMap = new Map<string, Map<NarratorWS, ViewerInfo>>();

function addPresence(ws: NarratorWS, narratorId: string) {
	if (!ws.data.userId) return;
	let viewers = presenceMap.get(narratorId);
	if (!viewers) {
		viewers = new Map();
		presenceMap.set(narratorId, viewers);
	}
	viewers.set(ws, {
		userId: ws.data.userId,
		username: ws.data.username ?? "",
		avatarColor: ws.data.avatarColor ?? null,
		avatarImageId: ws.data.avatarImageId ?? null,
	});
	broadcastPresence(narratorId);
}

function removePresence(ws: NarratorWS, narratorId: string) {
	const viewers = presenceMap.get(narratorId);
	if (!viewers?.delete(ws)) return;
	if (viewers.size === 0) presenceMap.delete(narratorId);
	broadcastPresence(narratorId);
}

function removeAllPresence(ws: NarratorWS) {
	for (const [narratorId, viewers] of presenceMap) {
		if (!viewers.delete(ws)) continue;
		if (viewers.size === 0) presenceMap.delete(narratorId);
		broadcastPresence(narratorId);
	}
}

function broadcastPresence(narratorId: string) {
	const viewers = presenceMap.get(narratorId);
	const uniqueViewers = new Map<string, ViewerInfo>();
	if (viewers) {
		for (const v of viewers.values()) {
			uniqueViewers.set(v.userId, v);
		}
	}
	broadcastToNarrator(narratorId, {
		type: "presence_update",
		narratorId,
		viewers: [...uniqueViewers.values()],
	});
}

/** Get current viewers for a narrator (used by REST API). */
export function getNarratorPresence(narratorId: string): ViewerInfo[] {
	const viewers = presenceMap.get(narratorId);
	if (!viewers) return [];
	const unique = new Map<string, ViewerInfo>();
	for (const v of viewers.values()) unique.set(v.userId, v);
	return [...unique.values()];
}

/** Get presence for multiple narrators at once (batch). */
/** Return the set of narrator IDs that currently have at least one viewer. */
export function getNarratorIdsWithPresence(): Set<string> {
	return new Set(presenceMap.keys());
}

export function getNarratorPresenceBatch(narratorIds: string[]): Map<string, ViewerInfo[]> {
	const result = new Map<string, ViewerInfo[]>();
	for (const id of narratorIds) {
		const viewers = getNarratorPresence(id);
		if (viewers.length > 0) result.set(id, viewers);
	}
	return result;
}

/** Expose connections for heartbeat iteration. */
export function getNarratorConnections(): Set<NarratorWS> {
	return connections;
}

// === Event bus → WebSocket broadcast ===

// === Public API for services to push messages directly ===

type ToolInputChunkMessage = Extract<NarratorServerMessage, { type: "tool_use_chunk" }>;

/** Split only the recoverable tool-input lane; the raw UTF16 offset, not JSON chars, advances. */
export function* toolInputFrames(message: ToolInputChunkMessage): Generator<string> {
	const update = message.inputDocument;
	if (!update) {
		yield JSON.stringify(message);
		return;
	}
	const field = message.streamingField;
	const delta = field?.delta ?? "";
	const { preview: _preview, ...ref } = update.ref;
	// This lane carries source identity/progress plus a bounded path label, never a second body preview.
	const base = {
		type: message.type,
		narratorId: message.narratorId,
		toolCallId: message.toolCallId,
		toolUseId: message.toolUseId,
		toolName: message.toolName,
		inputCharsTotal: message.inputCharsTotal,
		...(message.parentToolUseId ? { parentToolUseId: message.parentToolUseId } : {}),
		...(message.subagentNarratorId ? { subagentNarratorId: message.subagentNarratorId } : {}),
		...(message.extractedFilePath
			? { extractedFilePath: message.extractedFilePath.slice(0, 4096) }
			: {}),
		...(message.contentCharsReceived != null
			? { contentCharsReceived: message.contentCharsReceived }
			: {}),
		...(message.extractedFields?.file_path
			? { extractedFields: { file_path: message.extractedFields.file_path.slice(0, 4096) } }
			: {}),
	};
	let at = 0;
	do {
		let count = Math.min(TEXT_DOCUMENT_PAGE_CHARS, delta.length - at);
		let payload: string;
		while (true) {
			const last = at + count === delta.length;
			const offset = update.offset + at;
			payload = JSON.stringify({
				...base,
				inputDocument: { ref: { ...ref, complete: last && ref.complete }, offset },
				...(field
					? {
							streamingField: {
								...field,
								delta: delta.slice(at, at + count),
								offset,
								startsField: at === 0 && field.startsField,
								complete: last && field.complete,
							},
						}
					: {}),
			});
			if (
				Buffer.byteLength(payload) <= TEXT_DOCUMENT_PACKET_BYTES &&
				(count > 0 || delta.length === 0)
			)
				break;
			if (!count) throw new Error("Tool input metadata exceeds packet budget");
			count = Math.floor(count / 2);
		}
		yield payload;
		at += count;
	} while (at < delta.length);
}

type InputLaneSocket = Pick<NarratorWS, "send" | "close" | "getBufferedAmount">;
const INPUT_LANE_BACKLOG_BYTES = 256 * 1024;

/** What a `/goal` queued over this socket for an outline subagent is answered with (English, as the
 * socket's other errors; the HTTP admission carries the localized catalog code). */
const OUTLINE_GOAL_REFUSAL = ERROR_CATALOG.GOAL_IN_OUTLINE_SESSION.en;

export interface ToolInputFrameIdentity {
	narratorId: string;
	refId: string;
	epoch: string;
}
interface QueuedToolInputFrame {
	payload: string;
	identity?: ToolInputFrameIdentity;
	bytes: number;
}
interface ToolInputSocketQueue {
	frames: QueuedToolInputFrame[];
	bytes: number;
	blocked: boolean;
	flushing: boolean;
	blockedAt?: number;
	timer?: ReturnType<typeof setTimeout>;
}

/** Bun send(-1) has ALREADY enqueued that frame. Only later unsent frames enter our bounded queue. */
export class ToolInputLaneSender {
	private readonly states = new WeakMap<InputLaneSocket, ToolInputSocketQueue>();
	constructor(
		private readonly maxBytes = INPUT_LANE_BACKLOG_BYTES,
		private readonly revalidate: (
			ws: InputLaneSocket,
			identity: ToolInputFrameIdentity,
		) => boolean | Promise<boolean> = () => true,
	) {}

	close(ws: InputLaneSocket): void {
		const state = this.states.get(ws);
		if (state?.timer) clearTimeout(state.timer);
		this.states.delete(ws);
	}

	clearNarrator(ws: InputLaneSocket, narratorId: string): void {
		const state = this.states.get(ws);
		if (!state) return;
		state.frames = state.frames.filter((frame) => frame.identity?.narratorId !== narratorId);
		state.bytes = state.frames.reduce((bytes, frame) => bytes + frame.bytes, 0);
	}

	private recover(ws: InputLaneSocket): false {
		this.close(ws);
		try {
			ws.close(1013, "Tool input recovery required");
		} catch {
			/* Already closed. */
		}
		return false;
	}

	send(ws: InputLaneSocket, payload: string, identity?: ToolInputFrameIdentity): boolean {
		let state = this.states.get(ws);
		if (!state) {
			state = { frames: [], bytes: 0, blocked: false, flushing: false };
			this.states.set(ws, state);
		}
		const bytes = Buffer.byteLength(payload);
		if (ws.getBufferedAmount() + state.bytes + bytes > this.maxBytes) return this.recover(ws);
		if (state.blocked || state.flushing || state.frames.length) {
			state.frames.push({ payload, identity, bytes });
			state.bytes += bytes;
		} else {
			try {
				const result = ws.send(payload);
				if (result === 0) return this.recover(ws);
				state.blocked = result === -1;
				if (state.blocked) state.blockedAt = Date.now();
			} catch {
				return this.recover(ws);
			}
		}
		this.schedule(ws, state);
		return true;
	}

	private schedule(ws: InputLaneSocket, state: ToolInputSocketQueue): void {
		if (state.flushing || state.timer || (!state.blocked && !state.frames.length)) return;
		state.timer = setTimeout(() => {
			state.timer = undefined;
			void this.flush(ws, state);
		}, 16);
		state.timer.unref?.();
	}

	private async flush(ws: InputLaneSocket, state: ToolInputSocketQueue): Promise<void> {
		if (this.states.get(ws) !== state || state.flushing) return;
		if (state.blockedAt != null && Date.now() - state.blockedAt >= 10_000) {
			this.recover(ws);
			return;
		}
		state.flushing = true;
		try {
			if (ws.getBufferedAmount() !== 0) return;
			state.blocked = false;
			while (state.frames.length && !state.blocked) {
				const frame = state.frames[0];
				if (!frame) break;
				const allowed = !frame.identity || (await this.revalidate(ws, frame.identity));
				if (this.states.get(ws) !== state) return;
				// clearNarrator may have retired this frame while its check awaited.
				if (state.frames[0] !== frame) continue;
				state.frames.shift();
				state.bytes -= frame.bytes;
				if (!allowed) continue;
				const result = ws.send(frame.payload);
				if (result === 0) {
					this.recover(ws);
					return;
				}
				state.blocked = result === -1;
				if (state.blocked) state.blockedAt = Date.now();
			}
		} catch {
			this.recover(ws);
		} finally {
			state.flushing = false;
			if (this.states.get(ws) === state) this.schedule(ws, state);
		}
	}
}
export async function revalidateQueuedToolInputFrame(
	socket: InputLaneSocket,
	identity: ToolInputFrameIdentity,
): Promise<boolean> {
	const ws = socket as NarratorWS;
	const subscribed = subscriptionCurrent(ws, identity.narratorId);
	const current = () =>
		subscribed() &&
		toolInputStreamSource.isCurrentInputLane(identity.narratorId, identity.refId, identity.epoch);
	if (!current()) return false;
	if (ws.data.publicShare) {
		if (ws.data.publicShare.narratorId !== identity.narratorId) return false;
		try {
			revalidatePublicShare(ws.data.publicShare);
			const source = toolInputStreamSource.descriptor(identity.refId).source;
			const toolUseId = (source as { toolUseId?: string } | undefined)?.toolUseId;
			if (!toolUseId || !isPublicToolSourceAllowed(identity.narratorId, { toolUseId }))
				return false;
		} catch {
			return false;
		}
		return current();
	}
	if (!ws.data.userId) return false;
	const allowed = await authorizeNarratorId(
		identity.narratorId,
		{
			userId: ws.data.userId,
			isAdmin: ws.data.userRole === "admin",
		},
		"read",
	);
	// ACL lookup is async: subscription, connection and occurrence may change while it runs.
	return allowed && current();
}
const toolInputLaneSender = hotSafe(
	"toolInputLaneSender",
	() => new ToolInputLaneSender(INPUT_LANE_BACKLOG_BYTES, revalidateQueuedToolInputFrame),
);

function sendToolInputLane(ws: NarratorWS, message: ToolInputChunkMessage): boolean {
	try {
		if (!message.inputDocument) return false;
		const ref = toolInputStreamSource.descriptor(message.inputDocument.ref.id);
		if (ref.source?.narratorId !== message.narratorId) return false;
		const identity = { narratorId: message.narratorId, refId: ref.id, epoch: ref.epoch };
		if (
			!toolInputStreamSource.isCurrentInputLane(identity.narratorId, identity.refId, identity.epoch)
		)
			return true;
		if (ws.data.publicShare) {
			revalidatePublicShare(ws.data.publicShare);
			if (
				!isPublicToolSourceAllowed(message.narratorId, {
					toolUseId: message.toolUseId,
					toolName: message.toolName,
				})
			)
				return true;
		}
		for (const payload of toolInputFrames(message)) {
			if (!toolInputLaneSender.send(ws, payload, identity)) return false;
		}
		return true;
	} catch {
		// Never claim an unavailable source is recoverable, or send an oversized packet.
		return false;
	}
}

export function broadcastToNarrator(narratorId: string, message: NarratorServerMessage): void {
	if (
		["workspace_context_changed", "workspace_paths_changed", "permission_policy_changed"].includes(
			message.type,
		)
	)
		editorFileSubscriptions.hint(narratorId);
	if (
		"toolUseId" in message &&
		typeof message.toolUseId === "string" &&
		"toolName" in message &&
		typeof message.toolName === "string"
	) {
		rememberPublicToolIdentity(narratorId, {
			toolUseId: message.toolUseId,
			toolName: message.toolName,
		});
	}
	if (message.type === "tool_use_chunk" && message.inputDocument) {
		let opened: string | null | undefined;
		for (const ws of connections) {
			if (ws.data.publicShare && ws.data.publicShare.narratorId !== narratorId) continue;
			if (!narratorSubscriptionLive(ws, narratorId)) continue;
			if (ws.data.activityOnlyNarrators?.has(narratorId)) continue;
			if (ws.data.publicShare && !projectPublicNarratorEvent(narratorId, message)) continue;
			if (opened === undefined) {
				const frame = toolOpened(message as unknown as Record<string, unknown> & { type: string });
				opened = frame ? JSON.stringify(frame) : null;
			}
			if (opened && !sendPayload(ws, opened)) continue;
			if (!sendToolInputLane(ws, message)) removeConnection(ws);
		}
		eventBus.emit({ type: "narrator:message_broadcast", narratorId, message });
		return;
	}
	let publicMessage: NarratorServerMessage | null | undefined;
	let activityMessage: NarratorServerMessage | null | undefined;
	let activityPayload: string | undefined;
	// Protocol v2 frames (§8.2), built once per broadcast for each audience that needs them.
	let blockFrames: Array<[NarratorServerMessage, string]> | undefined;
	let publicBlockFrames: Array<[NarratorServerMessage, string]> | undefined;
	const inBlockProtocol = (
		frame: NarratorServerMessage,
	): Array<[NarratorServerMessage, string]> => {
		try {
			return toBlockFrames(frame).map((item) => [item, JSON.stringify(item)]);
		} catch (error) {
			// A broadcast never fails its emitter; the v2 client reloads what it missed.
			logger.warn("Message protocol v2 frame failed; asking the client to reload", {
				narratorId,
				type: frame.type,
				error: String(error),
			});
			const reload: NarratorServerMessage = { type: "full_reload", narratorId };
			return [[reload, JSON.stringify(reload)]];
		}
	};
	for (const ws of connections) {
		if (ws.data.publicShare && ws.data.publicShare.narratorId !== narratorId) continue;
		if (!narratorSubscriptionLive(ws, narratorId)) continue;
		if (ws.data.activityOnlyNarrators?.has(narratorId)) {
			if (activityMessage === undefined) activityMessage = projectNarratorActivityEvent(message);
			if (!activityMessage) continue;
			activityPayload ??= JSON.stringify(activityMessage);
			try {
				ws.send(activityPayload);
			} catch {
				removeConnection(ws);
			}
			continue;
		}
		let frames: Array<[NarratorServerMessage, string]>;
		if (ws.data.publicShare) {
			if (publicMessage === undefined)
				publicMessage = projectPublicNarratorEvent(narratorId, message);
			if (!publicMessage) continue;
			publicBlockFrames ??= inBlockProtocol(publicMessage);
			frames = publicBlockFrames;
		} else {
			blockFrames ??= inBlockProtocol(message);
			frames = blockFrames;
		}
		if (ws.data.catchingUpNarrators.has(narratorId)) {
			const buffer = ws.data.catchUpBuffers.get(narratorId);
			if (buffer) {
				for (const [frame, framePayload] of frames)
					bufferRealtimeMessage(buffer, frame, framePayload.length);
				continue;
			}
		}
		for (const [, framePayload] of frames) if (!sendPayload(ws, framePayload)) break;
	}
	eventBus.emit({ type: "narrator:message_broadcast", narratorId, message });
}

// Replace the callback on hot reload; a hotOnce listener would retain the old emitter.
const permissionPolicyBridge = hotSafe<{ dispose?: () => void }>(
	"narrafork.permissionPolicyWsBridge",
	() => ({}),
);
permissionPolicyBridge.dispose?.();
permissionPolicyBridge.dispose = permissionPolicyChanges.on((event) => {
	broadcastToNarrator(event.narratorId, event);
});

/** Status details are account-only; keep public broadcasts and snapshots on one whitelist. */
function projectPublicNarratorEvent<T extends { type: string }>(
	narratorId: string,
	message: T,
): T | null {
	if (message.type !== "status_change" && message.type !== "substatus_change")
		return projectPublicNarratorPayloadEvent(narratorId, message);
	const source = message as Record<string, unknown>;
	const projected: Record<string, unknown> = {};
	for (const key of [
		"type",
		"narratorId",
		"status",
		"substatus",
		"turnStartedAt",
		"updatedAt",
		"messageCount",
		"statusEpoch",
		"statusRevision",
		"backgroundWorkActive",
	]) {
		if (Object.hasOwn(source, key)) projected[key] = source[key];
	}
	return projected as T;
}

function withSubscriptionRequestId<T extends Record<string, unknown>>(
	message: T,
	subscriptionRequestId?: string,
): T & { subscriptionRequestId?: string } {
	return subscriptionRequestId ? { ...message, subscriptionRequestId } : message;
}

/** Send one serialized frame; a failed send drops the connection. */
function sendPayload(ws: NarratorWS, payload: string): boolean {
	try {
		ws.send(payload);
		return true;
	} catch {
		removeConnection(ws);
		return false;
	}
}

/**
 * Send one frame to one connection, projected for a public-share reader. `inProtocol`
 * maps the (projected) frame for a connection that negotiated message protocol v2.
 */
function safeSend(
	ws: NarratorWS,
	message: Record<string, unknown>,
	inProtocol?: (frame: Record<string, unknown> & { type: string }) => Record<string, unknown>,
): boolean {
	let outgoing = message;
	if (ws.data.publicShare) {
		if (typeof message.type !== "string") return true;
		const projected = projectPublicNarratorEvent(
			ws.data.publicShare.narratorId,
			message as Record<string, unknown> & { type: string },
		);
		if (!projected) return true;
		outgoing = projected;
	}
	if (inProtocol) outgoing = inProtocol(outgoing as Record<string, unknown> & { type: string });
	if (outgoing.type === "tool_use_chunk" && outgoing.inputDocument)
		return sendToolInputLane(ws, outgoing as unknown as ToolInputChunkMessage);
	try {
		ws.send(JSON.stringify(outgoing));
		return true;
	} catch {
		removeConnection(ws);
		return false;
	}
}

/** Both actor types expose the same persistent user mailbox projection. */
async function broadcastBufferQueueForNarrator(narratorId: string): Promise<void> {
	const messages = toBufferSummary(await getBufferedMessagesAsync(narratorId));
	broadcastToNarrator(narratorId, { type: "buffer_set", narratorId, messages });
}

/**
 * The subset of `narratorIds` this connection's user may read, telling the client
 * about each rejection.
 *
 * Already-subscribed ids are re-checked rather than trusted: a share can be
 * revoked while the socket is open, and this is the cheapest point to notice.
 * Ids the user cannot see are reported as `subscribe_denied` — the same shape
 * whether the narrator is private or absent, so the frame cannot be used to test
 * for existence.
 *
 * A lookup failure denies. Errors here are database problems, and answering "sure,
 * subscribe" on a failed authorization check is the one outcome that must never
 * happen.
 */
async function authorizeReadableNarrators(
	ws: NarratorWS,
	narratorIds: string[],
	requestId: string | undefined,
	isCurrent: (id: string) => boolean,
): Promise<string[]> {
	const userId = ws.data.userId;
	if (!userId) {
		// Public-share reader: the share itself is the grant, scoped to exactly one
		// narrator. Revalidated synchronously so a revoked link cannot hold a
		// subscription; anything else is denied in the same indistinguishable shape.
		const share = ws.data.publicShare;
		if (!share) {
			for (const narratorId of narratorIds) {
				safeSend(ws, { type: "subscribe_denied", narratorId, requestId });
			}
			return [];
		}
		let liveShare: VerifiedPublicShare;
		try {
			liveShare = revalidatePublicShare(share);
		} catch {
			for (const narratorId of narratorIds) {
				safeSend(ws, { type: "subscribe_denied", narratorId, requestId });
			}
			return [];
		}
		const allowed: string[] = [];
		for (const narratorId of new Set(narratorIds)) {
			if (narratorId === liveShare.narratorId) {
				allowed.push(narratorId);
			} else {
				removeNarratorSubscription(ws, narratorId);
				safeSend(ws, { type: "subscribe_denied", narratorId, requestId });
			}
		}
		return allowed;
	}
	const principal = { userId, isAdmin: ws.data.userRole === "admin" };
	const allowed: string[] = [];
	for (const narratorId of new Set(narratorIds)) {
		if (!isCurrent(narratorId)) continue;
		let ok = false;
		try {
			const row = await db.query.narrators.findFirst({
				where: eq(narrators.id, narratorId),
				columns: NARRATOR_ACL_COLUMNS,
			});
			ok = row ? await canReadNarrator(row, principal) : false;
			if (ok && row && isCurrent(narratorId)) {
				subscriptionGeneration(ws, narratorId).rootId =
					row.type === "subagent" ? (row.aclRootNarratorId ?? undefined) : row.id;
			}
		} catch (err) {
			logger.warn("Narrator subscribe authorization failed", {
				narratorId,
				error: String(err),
			});
			ok = false;
		}
		if (!isCurrent(narratorId)) continue;
		if (ok) {
			allowed.push(narratorId);
		} else {
			removeNarratorSubscription(ws, narratorId);
			safeSend(ws, { type: "subscribe_denied", narratorId, requestId });
		}
	}
	return allowed;
}

/**
 * Per-frame authorization for the single-narrator client messages.
 *
 * Returns false when the frame must be dropped. Silent on refusal: unlike
 * `subscribe`, these frames have no UI state waiting on an answer, and a reply
 * would only tell a prober which ids exist.
 */
const NARRATOR_FRAME_WRITE_TYPES = new Set([
	"buffer_message",
	"cancel_buffer",
	"update_buffer",
	"remove_buffer",
	// Changing a running tool's timeout alters how another user's session behaves and
	// echoes a `timeout_updated` frame to its subscribers, so it is a write.
	"update_timeout",
]);
const NARRATOR_FRAME_READ_TYPES = new Set(["presence_join", "presence_leave"]);

/**
 * Frames that act on a narrator without naming it: the owner is found by looking the
 * request id up in the pending-decision registries.
 *
 * These cannot be authorized by `narratorId` because they deliberately carry none —
 * the client answers a request it was told about, not a session it names. Skipping
 * the lookup left them authorized by nothing but knowledge of the request id, which
 * is broadcast to every reader of the session: a user holding read-only access
 * through `visibility = 'public'` could approve someone else's tool call.
 */
const NARRATOR_FRAME_INDIRECT_WRITE_TYPES = new Set(["permission_decision"]);

async function authorizeNarratorFrame(
	ws: NarratorWS,
	msg: NarratorClientMessage,
): Promise<boolean> {
	const needsWrite = NARRATOR_FRAME_WRITE_TYPES.has(msg.type);
	const needsRead = NARRATOR_FRAME_READ_TYPES.has(msg.type);
	const needsIndirectWrite = NARRATOR_FRAME_INDIRECT_WRITE_TYPES.has(msg.type);
	if (!needsWrite && !needsRead && !needsIndirectWrite) return true;

	const userId = ws.data.userId;
	if (!userId) return false;
	const principal = { userId, isAdmin: ws.data.userRole === "admin" };

	if (needsIndirectWrite) {
		const requestId = (msg as { requestId?: string }).requestId;
		if (!requestId) return false;
		try {
			const ownerNarratorId = await resolveDecisionNarratorId(requestId);
			// An unknown request id is refused rather than passed through: the handler
			// would only report "not found", and returning true here would mean a future
			// registry that this resolver does not know about is silently unauthorized.
			if (!ownerNarratorId) return false;
			return await authorizeNarratorId(ownerNarratorId, principal, "write");
		} catch (err) {
			logger.warn("Narrator WS decision frame authorization failed", {
				requestId,
				frame: msg.type,
				error: String(err),
			});
			return false;
		}
	}

	const narratorId = (msg as { narratorId?: string }).narratorId;
	if (!narratorId) return true;

	try {
		return await authorizeNarratorId(narratorId, principal, needsWrite ? "write" : "read");
	} catch (err) {
		// Fail closed: a failed check must never be read as approval.
		logger.warn("Narrator WS frame authorization failed", {
			narratorId,
			frame: msg.type,
			error: String(err),
		});
		return false;
	}
}

/** Load the ACL columns for one narrator and apply the read or write verdict. */
async function authorizeNarratorId(
	narratorId: string,
	principal: { userId: string; isAdmin: boolean },
	need: "read" | "write",
): Promise<boolean> {
	const row = await db.query.narrators.findFirst({
		where: eq(narrators.id, narratorId),
		columns: NARRATOR_ACL_COLUMNS,
	});
	if (!row) return false;
	return need === "write"
		? await canWriteNarrator(row, principal)
		: await canReadNarrator(row, principal);
}

interface NarratorSubscriptionGeneration {
	pending: number;
	rootId?: string;
	refreshing?: boolean;
}
interface NarratorSubscriptionState {
	epoch: symbol;
	/** Only a trusted session read may lift this pause. */
	paused: boolean;
	/** A sharing change may supersede a verdict, but never a session pause. */
	accessEpoch?: symbol;
	refresh?: Promise<void>;
	generations: Map<string, NarratorSubscriptionGeneration>;
	rooms: Map<string, ChatSubscription>;
}
const narratorSubscriptionStates = hotSafe(
	"narrafork.narratorSubscriptionStates",
	() => new WeakMap<NarratorWS, NarratorSubscriptionState>(),
);
function subscriptionState(ws: NarratorWS): NarratorSubscriptionState {
	let state = narratorSubscriptionStates.get(ws);
	if (!state) {
		state = { epoch: Symbol(), paused: false, generations: new Map(), rooms: new Map() };
		narratorSubscriptionStates.set(ws, state);
	}
	state.rooms ??= new Map(); // Connections can predate a hot reload.
	return state;
}
function connectionOpen(ws: NarratorWS): boolean {
	return connections.has(ws) && (ws.readyState === undefined || ws.readyState === 1);
}
function narratorSubscriptionLive(ws: NarratorWS, id: string): boolean {
	const state = narratorSubscriptionStates.get(ws);
	return (
		connectionOpen(ws) &&
		ws.data.subscribedNarrators.has(id) &&
		!state?.paused &&
		!state?.generations.get(id)?.refreshing
	);
}
function subscriptionGeneration(ws: NarratorWS, id: string): NarratorSubscriptionGeneration {
	const state = subscriptionState(ws);
	let generation = state.generations.get(id);
	if (!generation) {
		generation = { pending: 0 };
		state.generations.set(id, generation);
	}
	return generation;
}

/** Pin identity and authorization epoch across every async subscription read. */
function subscriptionIdentityCurrent(ws: NarratorWS): () => boolean {
	const data = ws.data;
	const state = subscriptionState(ws);
	const epoch = state.epoch;
	const { userId, userRole, sessionId, sessionUserId } = data;
	return () =>
		connectionOpen(ws) &&
		ws.data === data &&
		narratorSubscriptionStates.get(ws) === state &&
		state.epoch === epoch &&
		data.userId === userId &&
		data.userRole === userRole &&
		data.sessionId === sessionId &&
		data.sessionUserId === sessionUserId;
}
function subscriptionCurrent(ws: NarratorWS, id: string): () => boolean {
	const state = subscriptionState(ws);
	const generation = ws.data.subscribedNarrators.has(id)
		? subscriptionGeneration(ws, id)
		: undefined;
	const identityCurrent = subscriptionIdentityCurrent(ws);
	return () =>
		generation !== undefined &&
		!generation.refreshing &&
		identityCurrent() &&
		!state.paused &&
		state.generations.get(id) === generation &&
		ws.data.subscribedNarrators.has(id);
}

/** Reserve pending ids as well as live ids before yielding to ACL queries. */
function reserveNarratorSubscriptions(ws: NarratorWS, ids: string[]) {
	const state = subscriptionState(ws);
	if (!connectionOpen(ws) || state.paused) return null;
	const occupied = new Set([...ws.data.subscribedNarrators, ...state.generations.keys(), ...ids]);
	if (occupied.size > NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION) {
		const error = {
			type: "error",
			code: NARRATOR_WS_SUBSCRIPTION_LIMIT_ERROR_CODE,
			message: `Narrator subscription limit exceeded (${NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION})`,
			maxSubscriptions: NARRATOR_WS_MAX_SUBSCRIPTIONS_PER_CONNECTION,
		} satisfies NarratorWsSubscriptionLimitError;
		safeSend(ws, error);
		return null;
	}
	const generations = new Map(
		[...new Set(ids)].map((id) => {
			const generation = subscriptionGeneration(ws, id);
			generation.pending++;
			return [id, generation] as const;
		}),
	);
	const identityCurrent = subscriptionIdentityCurrent(ws);
	return {
		current: (id: string) =>
			identityCurrent() && !state.paused && generations.get(id) === state.generations.get(id),
		release() {
			for (const [id, generation] of generations) {
				if (state.generations.get(id) !== generation) continue;
				generation.pending--;
				if (generation.pending === 0 && !ws.data.subscribedNarrators.has(id))
					state.generations.delete(id);
			}
		},
	};
}

function removeNarratorSubscription(ws: NarratorWS, narratorId: string): void {
	narratorSubscriptionStates.get(ws)?.generations.delete(narratorId);
	releaseTranslationDemand(ws, narratorId);
	ws.data.subscribedNarrators.delete(narratorId);
	ws.data.activityOnlyNarrators?.delete(narratorId);
	ws.data.catchingUpNarrators.delete(narratorId);
	ws.data.catchUpBuffers.delete(narratorId);
	toolInputLaneSender.clearNarrator(ws, narratorId);
	removePresence(ws, narratorId);
}

/** Stop output immediately, before the trusted session lookup has completed. */
export function pauseNarratorSubscriptions(ws: NarratorWS, invalidate = false): void {
	if (ws.data.publicShare || !connections.has(ws)) return;
	const state = subscriptionState(ws);
	if (state.paused && !invalidate) return;
	state.epoch = Symbol();
	state.paused = true;
	for (const id of state.generations.keys()) {
		if (!ws.data.subscribedNarrators.has(id)) {
			state.generations.delete(id);
			safeSend(ws, { type: "subscribe_denied", narratorId: id });
		}
	}
	state.refresh = undefined;
	for (const id of ws.data.subscribedNarrators) {
		const rootId = state.generations.get(id)?.rootId;
		state.generations.set(id, { pending: 0, rootId, refreshing: true });
	}
	for (const id of ws.data.subscribedChatRooms ?? []) {
		state.rooms.set(id, { ...state.rooms.get(id), refreshing: true });
	}
	ws.data.catchingUpNarrators.clear();
	ws.data.catchUpBuffers.clear();
	toolInputLaneSender.close(ws);
	releaseTranslationDemand(ws);
}

/** Called only after the session reader applied a trusted current identity. */
export async function revalidateNarratorSubscriptions(
	ws: NarratorWS,
	isCurrent: () => boolean,
): Promise<void> {
	if (ws.data.publicShare || !isCurrent() || !connectionOpen(ws)) return;
	pauseNarratorSubscriptions(ws);
	await refreshSubscriptions(ws, isCurrent);
}

/** A session pause owns the whole socket. Resource changes only fence the affected
 * generations. Each new access event supersedes any verdict still in flight. */
async function refreshSubscriptions(ws: NarratorWS, sessionCurrent?: () => boolean): Promise<void> {
	const state = subscriptionState(ws);
	const identityCurrent = subscriptionIdentityCurrent(ws);
	const current = () => identityCurrent() && (sessionCurrent ? sessionCurrent() : !state.paused);
	const principal = { userId: ws.data.userId ?? "", isAdmin: ws.data.userRole === "admin" };
	while (current()) {
		const epoch = state.accessEpoch;
		const changed = () => !current() || state.accessEpoch !== epoch;
		const checked = new Map<string, NarratorSubscriptionGeneration>();
		const rooms = new Map<string, ChatSubscription>();
		for (const [id, generation] of [...state.generations]) {
			if (changed()) break;
			if (!generation.refreshing || state.generations.get(id) !== generation) continue;
			let allowed = false;
			try {
				allowed = !!principal.userId && (await authorizeNarratorId(id, principal, "read"));
			} catch (error) {
				logger.warn("Narrator subscription revalidation failed", {
					narratorId: id,
					error: String(error),
				});
			}
			if (changed()) break;
			if (state.generations.get(id) !== generation || !ws.data.subscribedNarrators.has(id))
				continue;
			if (allowed) checked.set(id, generation);
			else {
				removeNarratorSubscription(ws, id);
				safeSend(ws, { type: "subscribe_denied", narratorId: id });
			}
		}
		for (const [roomId, room] of [...state.rooms]) {
			if (changed()) break;
			if (!room.refreshing || state.rooms.get(roomId) !== room) continue;
			try {
				const { assertCanRead } = await import("../services/chat-service");
				if (changed()) break;
				if (!principal.userId) throw new ForbiddenError("Discussion unavailable");
				const access = await assertCanRead(roomId, principal.userId);
				if (changed()) break;
				if (state.rooms.get(roomId) !== room) continue;
				room.narratorId = access.room.kind === "narrator" ? access.room.narratorId : null;
				rooms.set(roomId, room);
			} catch (error) {
				if (changed()) break;
				if (state.rooms.get(roomId) !== room) continue;
				failChatSubscription(ws, roomId, error);
			}
		}
		if (changed()) continue;
		if (sessionCurrent) state.paused = false;
		for (const [id, generation] of checked) {
			if (changed()) break;
			if (state.generations.get(id) !== generation) continue;
			generation.refreshing = false;
			safeSend(ws, { type: "full_reload", narratorId: id });
		}
		for (const [roomId, room] of rooms) {
			if (changed()) break;
			if (state.rooms.get(roomId) !== room) continue;
			room.refreshing = false;
			// The client joins again and reads its own ceiling; never replay old frames.
			if (room.missed && room.narratorId) {
				room.missed = false;
				safeSend(ws, {
					type: "narrator_access_changed",
					narratorId: room.narratorId,
					reason: "grant_changed",
				});
			}
		}
		if (!changed()) return;
	}
}

type NarratorStatusRow = {
	id: string;
	status: string;
	substatus: string | null;
	turnStartedAt: string | null;
} & NarratorStatusVersion;

function loadStatusRows(narratorIds: string[]): NarratorStatusRow[] {
	if (narratorIds.length === 0) return [];
	const version = nextNarratorStatusVersion();
	return db
		.select({
			id: narrators.id,
			status: narrators.status,
			substatus: narrators.substatus,
			turnStartedAt: narrators.turnStartedAt,
		})
		.from(narrators)
		.where(inArray(narrators.id, narratorIds))
		.all()
		.map((row) => ({ ...row, ...version }));
}

function toListStateSnapshotItem(row: NarratorStatusRow): NarratorListStateSnapshotItem {
	return {
		narratorId: row.id,
		status: row.status,
		substatus: parseSubstatus(row.substatus),
		turnStartedAt: row.turnStartedAt ?? undefined,
		statusEpoch: row.statusEpoch,
		statusRevision: row.statusRevision,
	};
}

// Panel snapshots retain the existing per-narrator status_change behavior.
async function sendStatusSnapshot(ws: NarratorWS, narratorIds: string[]): Promise<void> {
	if (narratorIds.length === 0) return;
	const current = new Map(narratorIds.map((id) => [id, subscriptionCurrent(ws, id)]));
	// Allocate before the synchronous read, never after the occupancy await below.
	const version = nextNarratorStatusVersion();
	// Panel-only detail columns: high-cardinality list snapshots must stay lightweight.
	const rows = db
		.select({
			id: narrators.id,
			...narratorStatusPatchColumns,
		})
		.from(narrators)
		.where(inArray(narrators.id, narratorIds))
		.all()
		.map((row) => ({ ...row, ...version }));
	// Replay the done-transition suppression flag: an idle+unread narrator whose
	// background work is still running must not re-trigger the client's sound/PWA
	// on (re)subscribe. Consumed by RecentTabs' shared-connection listener, which
	// also sees panel snapshot frames for narrators in its window. Materialized
	// read only — a snapshot path never flushes.
	let workActiveIds: Set<string> | undefined;
	try {
		const { backgroundOccupancyStore } = await import("../services/background-occupancy-store");
		if (backgroundOccupancyStore.isReady) {
			workActiveIds = new Set(
				rows
					.filter((row) => backgroundOccupancyStore.countActiveWakeWork(row.id) > 0)
					.map((row) => row.id),
			);
		}
	} catch {
		// Occupancy may be incomplete during startup: omit the flag, notify as usual.
	}
	for (const row of rows) {
		if (!connections.has(ws)) return;
		const patch = await committedNarratorStatusPatch(row.id, row);
		if (!current.get(row.id)?.()) continue;
		const item = toListStateSnapshotItem(row);
		const backgroundWorkActive =
			item.status === "idle" &&
			item.substatus?.includes("unread") &&
			workActiveIds?.has(row.id) === true;
		if (
			!safeSend(ws, {
				type: "status_change",
				...item,
				...patch,
				...(backgroundWorkActive ? { backgroundWorkActive } : {}),
			})
		)
			return;
	}
}

// List subscriptions are a high-cardinality RecentTabs window. Send bounded
// batches rather than one status_change frame per narrator. These state frames
// intentionally remain unscoped so wildcard list listeners receive reconnects.
/** Max tool rows an activity card shows; the snapshot sends no more than that. */
const ACTIVITY_SNAPSHOT_TOOL_CALLS = 4;

async function sendActivitySnapshot(
	ws: NarratorWS,
	narratorIds: string[],
	requestId?: string,
): Promise<void> {
	const current = new Map(narratorIds.map((id) => [id, subscriptionCurrent(ws, id)]));
	for (let offset = 0; offset < narratorIds.length; offset += RECENT_TABS_WS_BATCH_SIZE) {
		if (!connections.has(ws)) return;
		const batchIds = narratorIds.slice(offset, offset + RECENT_TABS_WS_BATCH_SIZE);
		let toolCalls: Awaited<
			ReturnType<typeof import("../services/narrator-messages").loadRecentToolCallActivity>
		>;
		try {
			const { loadRecentToolCallActivity } = await import("../services/narrator-messages");
			toolCalls = await loadRecentToolCallActivity(batchIds, ACTIVITY_SNAPSHOT_TOOL_CALLS);
		} catch (err) {
			logger.warn("Failed to load narrator activity snapshot", {
				count: batchIds.length,
				error: err instanceof Error ? err.message : String(err),
			});
			return;
		}
		for (const narratorId of batchIds) {
			// Unsubscribe/re-subscribe and auth changes invalidate the old snapshot.
			if (!current.get(narratorId)?.()) continue;
			safeSend(
				ws,
				withSubscriptionRequestId(
					{
						type: "activity_snapshot",
						narratorId,
						toolCalls: (toolCalls.get(narratorId) ?? []).map((call) => ({
							toolUseId: call.toolUseId,
							toolName: call.toolName,
							status: call.status,
							createdAt: call.createdAt,
							...(call.inputSummary ? { inputSummary: call.inputSummary } : {}),
						})),
					},
					requestId,
				),
			);
		}
	}
}

async function sendListStateSnapshot(ws: NarratorWS, narratorIds: string[]): Promise<void> {
	const current = new Map(narratorIds.map((id) => [id, subscriptionCurrent(ws, id)]));
	for (let offset = 0; offset < narratorIds.length; offset += RECENT_TABS_WS_BATCH_SIZE) {
		if (!connections.has(ws)) return;
		const batchIds = narratorIds.slice(offset, offset + RECENT_TABS_WS_BATCH_SIZE);
		const rows = await loadStatusRows(batchIds);
		// Load counts after status so an idle snapshot also carries the background
		// occupancy signal. Use the same bounded count semantics as the runtime API.
		let counts:
			| Map<string, import("@shared/background-task-list").BackgroundTaskActiveCounts>
			| undefined;
		const freshCountIds = new Set<string>();
		const wakeWorkActiveIds = new Set<string>();
		try {
			const { backgroundTaskService } = await import("../services/background-task-service");
			const { backgroundOccupancyStore } = await import("../services/background-occupancy-store");
			const versionsAtRead = new Map(
				rows.map((row) => [row.id, backgroundTaskService.getListVersion(row.id)]),
			);
			counts = await backgroundTaskService.countActiveKindsByParentBatch(rows.map((row) => row.id));
			// The batch count read flushed the store, so the wake-work read below is
			// materialized and free. Wake-work (bash tasks + subagents) is a STRICTER
			// set than the badge's work count: transfers count as work but never wake
			// the parent, so they must not suppress the notification.
			for (const row of rows) {
				if (backgroundOccupancyStore.countActiveWakeWork(row.id) > 0) wakeWorkActiveIds.add(row.id);
			}
			// List subscriptions are already live. A count frame delivered during
			// this read must win over the older snapshot, independently per narrator.
			for (const row of rows) {
				if (versionsAtRead.get(row.id) === backgroundTaskService.getListVersion(row.id)) {
					freshCountIds.add(row.id);
				}
			}
		} catch (err) {
			// Occupancy can be incomplete; do not lose basic status or invent zeros.
			logger.warn("Failed to load background counts for narrator list snapshot", {
				count: rows.length,
				error: err instanceof Error ? err.message : String(err),
			});
		}
		if (!connections.has(ws)) return;
		const rowsById = new Map(rows.map((row) => [row.id, row]));
		const items = batchIds.flatMap((id) => {
			if (!current.get(id)?.()) return [];
			const row = rowsById.get(id);
			if (!row) return [];
			const item = toListStateSnapshotItem(row);
			const freshCounts = counts && freshCountIds.has(id) ? counts.get(id) : undefined;
			return [
				{
					...item,
					...(freshCounts
						? {
								activeBackgroundTaskCount: freshCounts.activeCount,
								activeBackgroundWorkCount: freshCounts.activeWorkCount,
								activeBackgroundServiceCount: freshCounts.activeServiceCount,
							}
						: {}),
					// Snapshot replay of the done-transition flag (see sendStatusSnapshot).
					// The flag comes from the flushed wake-work read above. It must not
					// depend on the badge counts being fresh: a list-version bump during
					// this read correctly drops the counts (a newer count frame wins),
					// but nothing else carries the suppression flag. Dropping it here
					// makes a resubscribe play sound/PWA for a done that is still waiting
					// on wake-capable background work.
					...(counts &&
					wakeWorkActiveIds.has(id) &&
					item.status === "idle" &&
					item.substatus?.includes("unread")
						? { backgroundWorkActive: true }
						: {}),
				},
			];
		});
		if (items.length > 0 && !safeSend(ws, { type: "list_state_snapshot", items })) return;
	}
}

function sendRuntimeSnapshot(ws: NarratorWS, narratorIds: string[], requestId?: string): void {
	for (const id of narratorIds) {
		const snap = getStreamingSnapshot(id);
		// Always sync queue state: a reconnect may have missed the clear event.
		if (
			!safeSend(
				ws,
				withSubscriptionRequestId(
					{
						type: "queue_status",
						narratorId: id,
						position: snap?.queuePosition ?? (snap?.queueMessage ? undefined : 0),
						queueDepth: snap?.queueDepth ?? 0,
						queueMessage: snap?.queueMessage,
					},
					requestId,
				),
			)
		) {
			return;
		}

		const browserCount = listBrowserSessions(id).length;
		if (browserCount > 0) {
			if (
				!safeSend(
					ws,
					withSubscriptionRequestId(
						{
							type: "browser_session_count",
							narratorId: id,
							activeBrowserSessions: browserCount,
						},
						requestId,
					),
				)
			) {
				return;
			}
		}
	}
}

function sendStreamingSnapshot(ws: NarratorWS, narratorIds: string[], requestId?: string): void {
	for (const id of narratorIds) {
		const snap = getStreamingSnapshot(id);
		if (
			!safeSend(
				ws,
				withSubscriptionRequestId(
					{
						type: "streaming_snapshot",
						narratorId: id,
						model: snap?.model,
						provider: snap?.provider,
						streamingBlocks: snap?.streamingBlocks ?? [],
						toolChunks: [...(snap?.toolChunks.values() ?? [])],
						subagentOutputCounts: getSubagentOutputCounts(id),
					},
					requestId,
				),
				toBlockSnapshot,
			)
		) {
			return;
		}
	}
}

function beginCatchUp(ws: NarratorWS, narratorId: string): void {
	const depth = ws.data.catchingUpNarrators.get(narratorId) ?? 0;
	ws.data.catchingUpNarrators.set(narratorId, depth + 1);
	if (!ws.data.catchUpBuffers.has(narratorId)) {
		ws.data.catchUpBuffers.set(narratorId, createCatchUpBuffer());
	}
}

/**
 * Decrement the catch-up refcount for this narrator. When the last in-flight
 * catch-up completes, flush buffered realtime frames (skipping ids already sent
 * via catch_up) and clear the buffer. Returns true when overflow forced a reload.
 */
function endCatchUp(ws: NarratorWS, narratorId: string, requestId?: string): boolean {
	const depth = ws.data.catchingUpNarrators.get(narratorId) ?? 0;
	if (depth > 1) {
		ws.data.catchingUpNarrators.set(narratorId, depth - 1);
		return false;
	}
	ws.data.catchingUpNarrators.delete(narratorId);
	const buffer = ws.data.catchUpBuffers.get(narratorId);
	ws.data.catchUpBuffers.delete(narratorId);
	if (!buffer) return false;
	// The client may have unsubscribed while the DB catch-up query was in flight.
	// In that case drop the buffered realtime frames instead of resurrecting the
	// subscription or sending events to a listener that no longer exists.
	if (!ws.data.subscribedNarrators.has(narratorId)) return false;
	const drained = drainCatchUpBuffer(buffer);
	if (drained.overflow) {
		safeSend(ws, withSubscriptionRequestId({ type: "full_reload", narratorId }, requestId));
		return true;
	}
	for (const message of drained.messages) {
		if (!safeSend(ws, message as unknown as Record<string, unknown>)) return false;
	}
	return false;
}

function markCatchUpSent(ws: NarratorWS, narratorId: string, ids: Set<string>): void {
	const buffer = ws.data.catchUpBuffers.get(narratorId);
	if (!buffer) return;
	for (const id of ids) buffer.sentMessageIds.add(id);
}

/**
 * Force this narrator's catch-up window to resolve with a single `full_reload`.
 * Used when catch-up itself hits the limit — endCatchUp then emits exactly one
 * reload and drops buffered realtime frames (the client reloads from scratch),
 * avoiding a redundant reload + stale buffered frames racing the refetch.
 */
function markCatchUpOverflow(ws: NarratorWS, narratorId: string): void {
	const buffer = ws.data.catchUpBuffers.get(narratorId);
	if (buffer) buffer.overflowed = true;
}

const narratorWsReads = new Set<Promise<unknown>>();
let narratorWsReadsStopped = false;
let narratorWsReadsFailed = false;
export function quiesceNarratorWsReadTasks(): void {
	narratorWsReadsStopped = true;
	for (const timer of pendingTerminalBroadcasts.values()) clearTimeout(timer);
	pendingTerminalBroadcasts.clear();
}
export function hasPendingNarratorWsReadTasks(): boolean {
	return narratorWsReads.size > 0;
}
function trackNarratorWsRead<T>(work: () => Promise<T>): Promise<T> {
	if (narratorWsReadsStopped) return Promise.reject(new Error("WebSocket reads are stopped"));
	const promise = Promise.resolve().then(work);
	narratorWsReads.add(promise);
	void promise.then(
		() => narratorWsReads.delete(promise),
		() => {
			if (narratorWsReadsStopped) narratorWsReadsFailed = true;
			narratorWsReads.delete(promise);
		},
	);
	return promise;
}
export async function drainNarratorWsReadTasks(options: {
	deadlineAt: number;
	signal?: AbortSignal;
}): Promise<void> {
	while (narratorWsReads.size) {
		options.signal?.throwIfAborted();
		const remaining = options.deadlineAt - Date.now();
		if (remaining <= 0) throw new Error("WebSocket reads did not drain");
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;
		try {
			await Promise.race([
				Promise.allSettled([...narratorWsReads]),
				new Promise<never>((_, reject) => {
					onAbort = () =>
						reject(options.signal?.reason ?? new Error("WebSocket read drain aborted"));
					options.signal?.addEventListener("abort", onAbort, { once: true });
					timer = setTimeout(() => reject(new Error("WebSocket reads did not drain")), remaining);
				}),
			]);
		} finally {
			clearTimeout(timer);
			if (onAbort) options.signal?.removeEventListener("abort", onAbort);
		}
	}
	if (narratorWsReadsFailed) throw new Error("WebSocket read work failed");
}

function sendCatchUpForAnchor(
	...args: Parameters<typeof sendCatchUpForAnchorUntracked>
): ReturnType<typeof sendCatchUpForAnchorUntracked> {
	const current = subscriptionCurrent(args[0], args[1]);
	return trackNarratorWsRead(() =>
		current() ? sendCatchUpForAnchorUntracked(...args) : Promise.resolve(),
	);
}

async function sendCatchUpForAnchorUntracked(
	ws: NarratorWS,
	narratorId: string,
	anchor: CatchUpCursor,
	requestId?: string,
	opts: { emptyResult: "sync_ok" | "full_reload" } = { emptyResult: "sync_ok" },
): Promise<void> {
	// The caller already committed this subscription. A late query never recreates it.
	const current = subscriptionCurrent(ws, narratorId);
	if (!current()) return;
	beginCatchUp(ws, narratorId);
	try {
		const [catchUpResult, version] = await Promise.all([
			narratorService.getMessagesAfter(narratorId, anchor),
			narratorService.getMessageVersion(narratorId),
		]);
		if (!current()) return;

		const { topLevel, orphanChildren, subagentActivities, hitLimit, cursor } = catchUpResult;
		if (hitLimit) {
			markCatchUpOverflow(ws, narratorId);
			endCatchUp(ws, narratorId, requestId);
			return;
		}

		const sentMessageIds = new Set<string>();
		collectMessageIds(topLevel, sentMessageIds);
		collectMessageIds(orphanChildren, sentMessageIds);
		markCatchUpSent(ws, narratorId, sentMessageIds);

		if (topLevel.length === 0 && orphanChildren.length === 0 && subagentActivities.length === 0) {
			if (opts.emptyResult === "full_reload") {
				safeSend(ws, withSubscriptionRequestId({ type: "full_reload", narratorId }, requestId));
				endCatchUp(ws, narratorId, requestId);
				return;
			}
			safeSend(ws, withSubscriptionRequestId({ type: "sync_ok", narratorId, version }, requestId));
		} else {
			safeSend(
				ws,
				withSubscriptionRequestId(
					{
						type: "catch_up",
						narratorId,
						orphanChildren,
						topLevel,
						subagentActivities,
						cursor,
						messageVersion: version,
					},
					requestId,
				),
				toBlockCatchUp,
			);
		}

		try {
			const latestVersion = await narratorService.getMessageVersion(narratorId);
			if (current() && latestVersion !== version && cursor) {
				const delta = await narratorService.getMessagesAfter(narratorId, cursor);
				if (current()) {
					if (delta.hitLimit) {
						markCatchUpOverflow(ws, narratorId);
					} else if (
						delta.topLevel.length > 0 ||
						delta.orphanChildren.length > 0 ||
						delta.subagentActivities.length > 0
					) {
						const deltaIds = new Set<string>();
						collectMessageIds(delta.topLevel, deltaIds);
						collectMessageIds(delta.orphanChildren, deltaIds);
						markCatchUpSent(ws, narratorId, deltaIds);
						safeSend(
							ws,
							withSubscriptionRequestId(
								{
									type: "catch_up",
									narratorId,
									orphanChildren: delta.orphanChildren,
									topLevel: delta.topLevel,
									subagentActivities: delta.subagentActivities,
									cursor: delta.cursor,
									messageVersion: latestVersion,
								},
								requestId,
							),
							toBlockCatchUp,
						);
					}
				}
			}
		} catch {
			// Non-critical — buffered realtime frames and future sync_check will reconcile.
		}

		if (current()) endCatchUp(ws, narratorId, requestId);
	} catch (err) {
		if (current()) endCatchUp(ws, narratorId, requestId);
		logger.warn("Failed to send catch-up messages", { error: String(err) });
	}
}

/** Fence all sockets synchronously. Subagents follow the root read at subscribe time.
 * Project links can change independently of the connection, and a room can be joined
 * without a narrator subscription, so never infer their ACL from a recent-tab list. */
function refreshAfterAccessChange(narratorId?: string): Promise<void> {
	const tasks = new Set<Promise<void>>();
	for (const ws of connections) {
		if (ws.data.publicShare || !connectionOpen(ws)) continue;
		const state = subscriptionState(ws);
		state.accessEpoch = Symbol(); // Also fences uncommitted subscriptions and chat ACKs.
		if (state.paused) continue; // The session round will re-check the latest epoch.
		let affected = false;
		for (const id of ws.data.subscribedNarrators) {
			const rootId = state.generations.get(id)?.rootId;
			if (narratorId && rootId && id !== narratorId && rootId !== narratorId) continue;
			affected = true;
			state.generations.set(id, { pending: 0, rootId, refreshing: true });
			ws.data.catchingUpNarrators.delete(id);
			ws.data.catchUpBuffers.delete(id);
			toolInputLaneSender.clearNarrator(ws, id);
			releaseTranslationDemand(ws, id);
		}
		for (const roomId of ws.data.subscribedChatRooms ?? []) {
			const room = state.rooms.get(roomId);
			if (room?.narratorId === null) continue;
			const rootId = room?.narratorId && state.generations.get(room.narratorId)?.rootId;
			// For a chat-only join the governing root may be unknown. Recheck rather
			// than assuming the room belongs to a primary session.
			if (narratorId && rootId && room?.narratorId !== narratorId && rootId !== narratorId)
				continue;
			affected = true;
			state.rooms.set(roomId, { ...room, refreshing: true });
		}
		if (!affected) continue;
		if (!state.refresh) {
			const current = subscriptionIdentityCurrent(ws);
			const refresh: Promise<void> = trackNarratorWsRead(async () => {
				try {
					while (current() && !state.paused) {
						const epoch = state.accessEpoch;
						await refreshSubscriptions(ws);
						if (epoch === state.accessEpoch) break;
					}
				} finally {
					if (state.refresh === refresh) state.refresh = undefined;
				}
			});
			state.refresh = refresh;
		}
		tasks.add(state.refresh);
	}
	editorFileSubscriptions.hint(); // A root change also affects delegated file observers.
	return Promise.all([...tasks]).then(() => {});
}

export function dropNarratorSubscriptionsForUnauthorizedUsers(narratorId: string): Promise<void> {
	return refreshAfterAccessChange(narratorId);
}

if (hotOnce("narrafork.narratorWs.accessListeners")) {
	eventBus.on("narrator:access_changed", ({ narratorId, reason }) => {
		// Anonymous links have their own grant and synchronous revoke callback.
		if (reason === "public_share_created" || reason === "public_share_revoked") return;
		return dropNarratorSubscriptionsForUnauthorizedUsers(narratorId);
	});
	eventBus.on("project:access_changed", () => refreshAfterAccessChange());
}

/** Broadcast a typed message to every narrator WS connection belonging to one user. */
export function broadcastToUser(userId: string, data: NarratorServerMessage): void {
	const userConnections = connectionsByUserId.get(userId);
	if (!userConnections) return;
	const msg = JSON.stringify(data);
	for (const ws of userConnections) {
		try {
			ws.send(msg);
		} catch {
			removeConnection(ws);
		}
	}
}

// Kept separate so hot-loading this bridge into an existing server registers it once.
if (hotOnce("narrafork.userPreferencesWs.listenersRegistered")) {
	eventBus.on("user_preferences:changed", ({ userId }) => {
		broadcastToUser(userId, { type: "user_preferences_changed" });
	});
}

let humanAttentionBroadcastTimer: ReturnType<typeof setTimeout> | undefined;
/** When the pending wake-up fires (epoch ms). */
let humanAttentionDueAt = 0;
/** People a coalesced wake-up concerns; null: everyone (an untargeted change came in). */
let humanAttentionTargets: Set<string> | null = new Set();
/** Wake-ups for outline pending changes: coalesced over a longer window (review S10). */
const OUTLINE_PENDING_ATTENTION_MS = 1_000;

/**
 * A bounded, data-free wake-up for inboxes, including sessions absent from RecentTabs. With
 * `userIds` (an outline question's recipients) only those people's sockets are told; any
 * untargeted change in the same window tells everyone. A wake-up due sooner than the pending one
 * brings it forward (review N-c): an open outline-pending window never delays a permission
 * request or a question past its own short delay.
 */
function scheduleHumanAttentionBroadcast(event?: { userIds?: string[] }, delayMs = 50): void {
	if (event?.userIds) {
		if (humanAttentionTargets) for (const id of event.userIds) humanAttentionTargets.add(id);
	} else humanAttentionTargets = null;
	const due = Date.now() + delayMs;
	if (humanAttentionBroadcastTimer) {
		if (due >= humanAttentionDueAt) return;
		clearTimeout(humanAttentionBroadcastTimer);
	}
	humanAttentionDueAt = due;
	humanAttentionBroadcastTimer = setTimeout(() => {
		humanAttentionBroadcastTimer = undefined;
		const targets = humanAttentionTargets;
		humanAttentionTargets = new Set();
		const payload = JSON.stringify({ type: HUMAN_ATTENTION_CHANGED_WS_TYPE });
		for (const ws of connections) {
			if (!ws.data.userId) continue;
			if (targets && !targets.has(ws.data.userId)) continue;
			try {
				ws.send(payload);
			} catch {
				removeConnection(ws);
			}
		}
	}, delayMs);
}

// A separate key also registers the new bridge when an older WS module was hot-loaded.
if (hotOnce("narrafork.humanAttentionWs.listenersRegistered")) {
	eventBus.on("human_attention:changed", (event) => scheduleHumanAttentionBroadcast(event));
	// A change waiting for a locker's confirmation is in their inbox (outline P2 PR 7). The event
	// does not name the locker, so everyone reads again, coalesced over a second.
	eventBus.on("outline:pending", () =>
		scheduleHumanAttentionBroadcast(undefined, OUTLINE_PENDING_ATTENTION_MS),
	);
	// Deleting history can cascade-delete an async question without calling its
	// decision service. The frame is emitted after the history change commits.
	eventBus.on("narrator:message_broadcast", ({ message }) => {
		if (message.type === "messages_deleted") scheduleHumanAttentionBroadcast();
	});
}

/**
 * Per-user coalescing for notification-center frames.
 *
 * Fan-out can insert many rows for one user in a burst (DM + permission offer).
 * The client is required to treat the frame as "stale", not as data — so we
 * collapse bursts to one wake-up per user per flush window instead of one frame
 * per row.
 */
const NOTIFICATION_CENTER_FLUSH_MS = 50;
const notificationCenterPending = hotSafe(
	"narrafork.notificationCenterWs.pending",
	() =>
		new Map<
			string,
			{
				kinds?: Set<"chat_message" | "permission_request">;
				timer?: ReturnType<typeof setTimeout>;
			}
		>(),
);

function flushNotificationCenterBroadcast(userId: string): void {
	const pending = notificationCenterPending.get(userId);
	if (!pending) return;
	notificationCenterPending.delete(userId);
	if (pending.timer !== undefined) clearTimeout(pending.timer);
	const frame: Extract<
		NarratorServerMessage,
		{ type: typeof NOTIFICATION_CENTER_CHANGED_WS_TYPE }
	> = {
		type: NOTIFICATION_CENTER_CHANGED_WS_TYPE,
	};
	if (pending.kinds && pending.kinds.size > 0) {
		frame.kinds = [...pending.kinds];
	}
	broadcastToUser(userId, frame);
}

function scheduleNotificationCenterBroadcast(
	userId: string,
	kinds?: Array<"chat_message" | "permission_request">,
): void {
	if (!userId) return;
	let pending = notificationCenterPending.get(userId);
	if (!pending) {
		pending = {};
		notificationCenterPending.set(userId, pending);
	}
	if (kinds?.length) {
		if (!pending.kinds) pending.kinds = new Set();
		for (const kind of kinds) pending.kinds.add(kind);
	}
	if (pending.timer !== undefined) return;
	pending.timer = setTimeout(() => {
		flushNotificationCenterBroadcast(userId);
	}, NOTIFICATION_CENTER_FLUSH_MS);
}

if (hotOnce("narrafork.notificationCenterWs.listenersRegistered")) {
	eventBus.on(NOTIFICATION_CENTER_CHANGED_WS_TYPE, (event) => {
		scheduleNotificationCenterBroadcast(event.userId, event.kinds);
	});
}

/** Deployment-wide frames are for authenticated sessions, NEVER anonymous share readers. */
export function broadcastToAll(message: Record<string, unknown>): void {
	const payload = JSON.stringify(message);
	for (const ws of connections) {
		if (ws.data.publicShare) continue;
		try {
			ws.send(payload);
		} catch {
			removeConnection(ws);
		}
	}
}

// A revision-only hint: clients re-read their own bounded projections after authorization.
if (hotOnce("narrafork.settingsRuntimeWs.listenersRegistered")) {
	subscribeSettingsChanges(() => {
		broadcastToAll({ type: "settings_runtime_changed", revision: getSettingsRevision() });
	});
}

// A separate hot-reload key activates this bridge in already-running development modules.
if (hotOnce("narrafork.fastModeWs.listenersRegistered")) {
	eventBus.on("narrator:imported", () => {
		broadcastToAll({ type: "fast_mode_changed" });
	});
	eventBus.on("narrator:fast_mode_changed", () => {
		broadcastToAll({ type: "fast_mode_changed" });
	});
	eventBus.on("narrator:execution_principal_changed", () => {
		broadcastToAll({ type: "fast_mode_changed" });
	});
	eventBus.on("user:fast_mode_default_changed", ({ userId }) => {
		broadcastToAll({ type: "fast_mode_changed" });
		broadcastToUser(userId, { type: "fast_mode_changed", refreshPreferences: true });
	});
}

/**
 * Broadcast only to admin connections. For frames that only an admin can act on
 * (plugin permission prompts): sending them to everyone leaks which plugins ask
 * for which capabilities and relies on each client to filter by role.
 */
export function broadcastToAdmins(message: Record<string, unknown>): void {
	const payload = JSON.stringify(message);
	for (const ws of connections) {
		if (
			ws.data.publicShare ||
			ws.data.userRole !== "admin" ||
			narratorSubscriptionStates.get(ws)?.paused
		)
			continue;
		try {
			ws.send(payload);
		} catch {
			removeConnection(ws);
		}
	}
}

// === Terminal count change listener ===
// When a terminal is created or exits, compute the new running count for its narrator
// and broadcast to subscribers. Debounced per-narrator to avoid redundant queries
// when multiple terminals change rapidly (e.g. batch cleanup).

const pendingTerminalBroadcasts = new Map<string, ReturnType<typeof setTimeout>>();

async function broadcastTerminalCount(narratorId: string | null) {
	if (!narratorId) return;
	const row = await db
		.select({ count: countFn() })
		.from(terminals)
		.where(
			and(
				eq(terminals.narratorId, narratorId),
				eq(terminals.status, "running"),
				isNull(terminals.worktreeResourceId),
			),
		)
		.get();
	broadcastToNarrator(narratorId, {
		type: "terminal_count_changed",
		narratorId,
		activeTerminalCount: row?.count ?? 0,
	});
}

function debouncedTerminalCount(narratorId: string | null) {
	if (narratorWsReadsStopped) return;
	if (!narratorId) return;
	const existing = pendingTerminalBroadcasts.get(narratorId);
	if (existing) clearTimeout(existing);
	pendingTerminalBroadcasts.set(
		narratorId,
		setTimeout(() => {
			pendingTerminalBroadcasts.delete(narratorId);
			trackNarratorWsRead(() => broadcastTerminalCount(narratorId)).catch(() => {});
		}, 100),
	);
}

// === Browser session count change listener ===

const pendingBrowserBroadcasts = new Map<string, ReturnType<typeof setTimeout>>();

function broadcastBrowserSessionCount(narratorId: string) {
	const count = listBrowserSessions(narratorId).length;
	broadcastToNarrator(narratorId, {
		type: "browser_session_count",
		narratorId,
		activeBrowserSessions: count,
	});
}

function debouncedBrowserSessionCount(narratorId: string) {
	const existing = pendingBrowserBroadcasts.get(narratorId);
	if (existing) clearTimeout(existing);
	pendingBrowserBroadcasts.set(
		narratorId,
		setTimeout(() => {
			pendingBrowserBroadcasts.delete(narratorId);
			broadcastBrowserSessionCount(narratorId);
		}, 100),
	);
}

// === Browser session visual change listener ===

const pendingBrowserVisualBroadcasts = new Map<string, ReturnType<typeof setTimeout>>();

function debouncedBrowserVisualChange(narratorId: string, sessionId: string) {
	const key = `${narratorId}:${sessionId}`;
	const existing = pendingBrowserVisualBroadcasts.get(key);
	if (existing) clearTimeout(existing);
	pendingBrowserVisualBroadcasts.set(
		key,
		setTimeout(() => {
			pendingBrowserVisualBroadcasts.delete(key);
			broadcastToNarrator(narratorId, {
				type: "browser_session_visual_change",
				narratorId,
				sessionId,
			});
		}, 300),
	);
}

// === Event bus listeners ===
// Guard against duplicate registration during Bun --hot reloads.
// The eventBus singleton survives reloads (via hotSafe in event-bus.ts),
// but this module re-executes, so without a guard each reload appends
// duplicate handlers — causing N× DB queries and WS broadcasts.

if (hotOnce("narrafork.narratorWs.listenersRegistered")) {
	registerExecutionDeviceChangeBroadcast(broadcastToAll);

	eventBus.on("terminal:created", (event) => {
		debouncedTerminalCount(event.narratorId);
	});

	eventBus.on("terminal:exited", (event) => {
		debouncedTerminalCount(event.narratorId);
	});

	eventBus.on("browser:session_created", (event) => {
		debouncedBrowserSessionCount(event.narratorId);
	});

	eventBus.on("browser:session_closed", (event) => {
		debouncedBrowserSessionCount(event.narratorId);
	});

	eventBus.on("browser:session_updated", (event) => {
		debouncedBrowserSessionCount(event.narratorId);
	});

	eventBus.on("browser:session_visual_change", (event) => {
		debouncedBrowserVisualChange(event.narratorId, event.sessionId);
	});

	// === Narrator WS broadcast (peripheral services emit this to decouple) ===
	eventBus.on("narrator:ws_broadcast", (event) => {
		broadcastToNarrator(event.narratorId, event.message);
	});

	// No coordinator diagnostics cross the global channel; HTTP retains role checks.
	eventBus.on("system:lifecycle_changed", () => {
		broadcastToAll({ type: "system_lifecycle_changed" });
	});
	eventBus.on("system:unattended_changed", () => {
		broadcastToAll({ type: UNATTENDED_CHANGED_WS_TYPE });
	});

	// Plugin lifecycle is global host state. Broadcast only an invalidation marker;
	// clients must refetch the authenticated, bounded contribution snapshot instead
	// of trusting a potentially stale payload carried over WS.
	eventBus.on("plugin:contributions_changed", (event) => {
		broadcastToAll({
			type: "plugin_contributions_changed",
			revision: event.revision,
			reason: event.reason,
		});
	});

	eventBus.on("plugin:provider_models_changed", (event) => {
		broadcastToAll({
			type: "plugin_provider_models_changed",
			pluginId: event.pluginId,
			providerInstanceId: event.providerInstanceId,
		});
	});

	// === Codex quota overview broadcast ===
	eventBus.on("codex:quota_overview_updated", (event) => {
		broadcastToAll(createCodexQuotaOverviewWsMessage(event.overview));
	});

	// === NUG model availability change broadcast ===
	// When the shared availability poller refreshes a provider's model list
	// (while a narrator waits for a model to recover), notify all clients with a
	// lightweight signal so model pickers can re-fetch and update their
	// disabled/available state. The heavy models+pricing payload is NOT
	// broadcast — clients re-query the `nug/models` endpoint on demand.
	nugAvailabilityPoller.setAvailabilityChangeListener((providerId) => {
		broadcastToAll({ type: "nug_model_availability_changed", providerId });
	});

	// === Recent tabs title sync ===
	// Keep the actual JSON read-modify-write in user-preferences-service so every
	// recent-tabs writer shares the same per-user lock.
	eventBus.on("narrator:title_updated", async (event) => {
		try {
			const { syncNarratorTitleToRecentTabs } = await import(
				"../services/user-preferences-service"
			);
			await syncNarratorTitleToRecentTabs(event.narratorId, event.title);
		} catch (err) {
			logger.error("Failed to sync recent tabs after title update", {
				narratorId: event.narratorId,
				error: String(err),
			});
		}
	});
} // end of hot-reload guard

// === WebSocket handlers ===

export const handleNarratorWS = {
	open(ws: NarratorWS) {
		const lease = ws.data.publicShareConnectionLease;
		if (
			lease &&
			!lease.open(() => {
				removeConnection(ws);
				try {
					ws.close(1001, "Share connection expired");
				} catch {
					/* Already closed. */
				}
			})
		) {
			ws.close(1008, "Share connection reservation expired");
			return;
		}
		ws.data.lastPongAt = Date.now();
		addConnection(ws);
		if (ws.data.userId && !ws.data.publicShare) {
			// Close the initial HTTP -> WS gap without forcing a second GET when the
			// already-returned bounded projection is at this revision.
			safeSend(ws, {
				type: "settings_runtime_changed",
				revision: getSettingsRevision(),
				initial: true,
			});
		}
	},

	async message(ws: NarratorWS, parsed: NarratorClientMessage) {
		const result = narratorWsMessageSchema.safeParse(parsed);
		if (!result.success) {
			logger.warn("Invalid narrator WS message", {
				error: result.error.message,
				parsed,
			});
			safeSend(ws, { type: "error", message: "Invalid message format" });
			return;
		}
		const msg = result.data;

		// Anonymous grants permit only the transcript/room protocol and heartbeat.
		// In particular, output-stats sends directly from the connection registry.
		if (
			ws.data.publicShare &&
			![
				"pong",
				"subscribe",
				"unsubscribe",
				"sync_check",
				"chat_subscribe",
				"chat_unsubscribe",
			].includes(msg.type)
		)
			return;

		// Update heartbeat timestamp on any valid message
		ws.data.lastPongAt = Date.now();

		// Frames that act on one narrator are authorized here, once, instead of in each
		// case. Queueing or editing buffered input is indistinguishable from sending a
		// message, so it needs write access; presence announces "I am looking at this",
		// so read is enough. Decision frames (`permission_decision`)
		// name only a request/session id, so their owner is resolved first — see
		// `authorizeNarratorFrame`. `subscribe` authorizes itself (it takes a list, and
		// reports per-id denials), and `sync_check` is covered transitively because it
		// requires an already-authorized subscription.
		if (!(await authorizeNarratorFrame(ws, msg))) return;

		switch (msg.type) {
			case "communication_subscribe":
			case "communication_unsubscribe":
				handleCommunicationMessage(ws, msg);
				break;
			case "reasoning_translation_visibility":
				setTranslationDemand(ws, msg);
				break;
			case "editor_file_subscribe":
			case "editor_file_unsubscribe":
				await handleEditorFileMessage(ws, msg);
				break;
			case "git_workspace_subscribe":
			case "git_workspace_unsubscribe":
			case "git_workspace_refresh":
				await handleGitWorkspaceMessage(ws, msg);
				break;
			case "outline_page_subscribe":
			case "outline_page_unsubscribe":
				await handleOutlinePageMessage(ws, msg);
				break;
			case "pong":
				// Heartbeat response — lastPongAt already updated above
				break;
			case "subscribe": {
				// Public-share readers get the share's own filtered stream; the activity
				// projection is not share-aware, so it is never offered to them.
				const kind =
					msg.kind === "activity" && ws.data.publicShare ? "list" : (msg.kind ?? "messages");
				const requestId = msg.requestId;
				const reservation = reserveNarratorSubscriptions(ws, msg.narratorIds);
				if (!reservation) break;
				try {
					// Authorize BEFORE anything is added to the subscription set. This socket
					// carries a user identity but the ids come from the client, so without this
					// any authenticated user could stream a private narrator's whole timeline by
					// guessing (or observing) its id — the catch-up path below happily replays
					// history to whoever is subscribed.
					const state = subscriptionState(ws);
					let allowedIds: string[];
					// A first join has no known root yet. Never commit a batch whose ACL
					// epoch changed between the first lookup and the final commit.
					for (;;) {
						const epoch = state.accessEpoch;
						const current = (id: string) => epoch === state.accessEpoch && reservation.current(id);
						if (
							state.refresh &&
							msg.narratorIds.some((id) => state.generations.get(id)?.refreshing)
						)
							await state.refresh;
						allowedIds = (
							await authorizeReadableNarrators(ws, msg.narratorIds, requestId, current)
						).filter(current);
						if (epoch === state.accessEpoch || !msg.narratorIds.some(reservation.current)) break;
					}
					if (allowedIds.length === 0) break;

					const messageNarratorId =
						kind === "messages" && allowedIds.length === 1 ? allowedIds[0] : undefined;
					const catchUpAnchor = messageNarratorId ? msg.catchUpCursor : undefined;

					// An activity frame lowers only what it newly subscribes, or what the client
					// explicitly downgrades after its last full handle went away; otherwise it
					// just asks for the activity snapshot of a narrator streamed in full.
					const activityLevelIds =
						kind === "activity"
							? allowedIds.filter(
									(id) => msg.downgrade === true || !ws.data.subscribedNarrators.has(id),
								)
							: [];
					// Reserve the full accepted set before any async snapshot/version work so
					// concurrent subscribe frames cannot race past the per-connection limit.
					for (const id of allowedIds) ws.data.subscribedNarrators.add(id);
					if (kind === "activity") {
						ws.data.activityOnlyNarrators ??= new Set();
						for (const id of activityLevelIds) {
							releaseTranslationDemand(ws, id);
							ws.data.activityOnlyNarrators.add(id);
						}
					} else {
						for (const id of allowedIds) ws.data.activityOnlyNarrators?.delete(id);
					}

					if (kind === "activity") {
						await sendListStateSnapshot(ws, allowedIds);
						await sendActivitySnapshot(ws, allowedIds.filter(reservation.current), requestId);
						break;
					}

					if (kind === "list") {
						await sendListStateSnapshot(ws, allowedIds);
					}
					if (kind === "panel") {
						await sendStatusSnapshot(ws, allowedIds);
						sendRuntimeSnapshot(ws, allowedIds.filter(reservation.current), requestId);
					}
					if (kind === "messages") sendStreamingSnapshot(ws, allowedIds, requestId);

					if (messageNarratorId && msg.version != null) {
						// The version belongs to the REST snapshot used by THIS subscription,
						// not necessarily the shared connection's latest optimistic state. Check
						// it even for an empty snapshot with no cursor: if the first message
						// landed between REST and subscribe, the body must reload rather than
						// accepting a misleading sync_ok.
						const serverVersion = await narratorService
							.getMessageVersion(messageNarratorId)
							.catch(() => null);
						if (!reservation.current(messageNarratorId)) break;
						if (serverVersion != null && serverVersion === msg.version) {
							safeSend(
								ws,
								withSubscriptionRequestId(
									{ type: "sync_ok", narratorId: messageNarratorId, version: serverVersion },
									requestId,
								),
							);
							break;
						}
						if (!catchUpAnchor) {
							safeSend(
								ws,
								withSubscriptionRequestId(
									{ type: "full_reload", narratorId: messageNarratorId },
									requestId,
								),
							);
							break;
						}
					}

					if (messageNarratorId && catchUpAnchor) {
						sendCatchUpForAnchor(ws, messageNarratorId, catchUpAnchor, requestId).catch((err) => {
							logger.warn("Failed to send catch-up messages", { error: String(err) });
						});
					}
				} finally {
					reservation.release();
				}
				break;
			}
			case "unsubscribe": {
				for (const id of msg.narratorIds) removeNarratorSubscription(ws, id);
				break;
			}
			case "permission_decision": {
				logger.debug("WS permission_decision received", {
					requestId: msg.requestId,
					decision: msg.decision,
					hasFeedback: !!msg.feedbackText,
					hasAnswers: !!msg.answers,
				});
				// Read before deciding: the team's record of who decided (M1) needs the call,
				// which deciding takes out of the live registries.
				await readDecisionTarget(msg.requestId)
					.then(async (target) => {
						const resolved = await resolvePermissionOrDangerReflection(
							msg.requestId,
							msg.decision,
							{
								// Checked again inside the decision (after any restart-recovery wait):
								// access revoked since the frame was authorized refuses it.
								assertStillAllowed: async () => {
									if (!(await authorizeNarratorFrame(ws, msg)))
										throw new Error("Permission request not found");
								},
								denyMessage: msg.message,
								answers: msg.answers,
								feedbackText: msg.feedbackText,
								compactAfter: msg.compactAfter,
								updatedPlan: msg.updatedPlan,
								userId: ws.data.userId,
								decidedBy: "user",
							},
						);
						if (resolved && target)
							recordTeamPersonDecision({
								requestId: msg.requestId,
								target,
								userId: ws.data.userId,
								decision: msg.decision,
								answered: !!msg.answers,
							});
						return resolved;
					})
					.then((resolved) => {
						if (resolved) return;
						logger.warn("Permission request not found", {
							requestId: msg.requestId,
							decision: msg.decision,
						});
						safeSend(ws, {
							type: "error",
							message: "Permission request not found",
						});
					})
					.catch((err) => {
						logger.error("Failed to resolve permission", { error: String(err) });
						safeSend(ws, {
							type: "error",
							message: `Failed to resolve permission: ${String(err)}`,
						});
					});

				break;
			}
			case "buffer_message": {
				// Resolve slash commands before buffering
				let bufferText = msg.text;
				let commandText: string | null = null;
				let preBashCommand: string | null = null;
				const userId = ws.data.userId;
				if (userId) {
					try {
						const cmdResult = await resolveCommand(bufferText, msg.narratorId, userId);
						if (
							cmdResult.resolved &&
							("loadTool" in cmdResult || "loadToolNotFound" in cmdResult)
						) {
							const locale = await getUserLanguage(userId);
							await handleLoadToolCommand(
								msg.narratorId,
								cmdResult as LoadToolResult | LoadToolNotFound,
								locale,
								userId,
							);
							return;
						}
						if (
							cmdResult.resolved &&
							("unloadTool" in cmdResult || "unloadToolNotFound" in cmdResult)
						) {
							const locale = await getUserLanguage(userId);
							await handleUnloadToolCommand(
								msg.narratorId,
								cmdResult as UnloadToolResult | UnloadToolNotFound,
								locale,
								userId,
							);
							return;
						}
						if (cmdResult.resolved && "blockSkill" in cmdResult) {
							const locale = await getUserLanguage(userId);
							await handleBlockSkillCommand(msg.narratorId, cmdResult as BlockSkillResult, locale);
							return;
						}
						if (cmdResult.resolved && "blockAllSkills" in cmdResult) {
							const locale = await getUserLanguage(userId);
							await handleBlockAllSkillsCommand(
								msg.narratorId,
								cmdResult as BlockAllSkillsResult,
								locale,
							);
							return;
						}
						if (cmdResult.resolved && "unblockSkill" in cmdResult) {
							const locale = await getUserLanguage(userId);
							await handleUnblockSkillCommand(
								msg.narratorId,
								cmdResult as UnblockSkillResult,
								locale,
							);
							return;
						}
						if (cmdResult.resolved && "unblockAllSkills" in cmdResult) {
							const locale = await getUserLanguage(userId);
							await handleUnblockAllSkillsCommand(
								msg.narratorId,
								cmdResult as UnblockAllSkillsResult,
								locale,
							);
							return;
						}
						if (cmdResult.resolved && "expandedPrompt" in cmdResult) {
							commandText = msg.text;
							bufferText = cmdResult.expandedPrompt;
							if ("bashCommand" in cmdResult && cmdResult.bashCommand) {
								preBashCommand = cmdResult.bashCommand;
							}
						}
					} catch (err) {
						logger.warn("Failed to resolve command in buffer message", {
							narratorId: msg.narratorId,
							error: String(err),
						});
					}
				} else {
					logger.warn("Buffer message without userId, skipping command resolution", {
						narratorId: msg.narratorId,
					});
				}
				// An outline subagent has no tasks of its own to add a /goal to: refused before
				// anything is queued, as the HTTP admission refuses it.
				if (await isRefusedOutlineGoal(msg.narratorId, bufferText, commandText)) {
					safeSend(ws, { type: "error", message: OUTLINE_GOAL_REFUSAL });
					break;
				}
				let { ok } = await pushBufferedMessage(
					msg.narratorId,
					bufferText,
					undefined,
					commandText,
					userId,
					undefined,
					undefined,
					undefined,
					preBashCommand,
				);
				// No live session to queue behind: the ordinary admission of any session
				// (queues behind an owner, or starts a run that adopts the input).
				if (!ok) {
					try {
						const { acceptUserMessage } = await import("../services/narrator-session");
						await acceptUserMessage(msg.narratorId, bufferText, {
							locale: userId ? await getUserLanguage(userId) : "en",
							commandText,
							userId,
							preBashCommand,
						});
						ok = true;
					} catch (err) {
						logger.warn("Failed to admit buffered message", {
							narratorId: msg.narratorId,
							error: String(err),
						});
					}
				}
				if (ok) {
					broadcastToNarrator(msg.narratorId, {
						type: "buffer_set",
						narratorId: msg.narratorId,
						messages: toBufferSummary(await getBufferedMessagesAsync(msg.narratorId)),
					});
				} else {
					safeSend(ws, {
						type: "error",
						message: "Failed to buffer message: narrator is not active",
					});
				}
				break;
			}
			case "cancel_buffer": {
				await clearBufferedMessages(msg.narratorId);
				// Cancelling queued input must also drop a pending post-tool soft stop,
				// otherwise the running turn ends at the next tool boundary with nothing
				// to resume.
				await clearBufferedMessageSoftStopIfIdle(msg.narratorId);
				broadcastToNarrator(msg.narratorId, {
					type: "buffer_cleared",
					narratorId: msg.narratorId,
					reason: "cancelled",
				});
				break;
			}
			case "update_buffer": {
				if (await isRefusedOutlineGoal(msg.narratorId, msg.text)) {
					safeSend(ws, { type: "error", message: OUTLINE_GOAL_REFUSAL });
					break;
				}
				const ok = await updateBufferedMessage(msg.narratorId, msg.messageId, msg.text);
				if (ok) await broadcastBufferQueueForNarrator(msg.narratorId);
				break;
			}
			case "remove_buffer": {
				const ok = await removeBufferedMessage(msg.narratorId, msg.messageId);
				if (ok) {
					await clearBufferedMessageSoftStopIfIdle(msg.narratorId);
					await broadcastBufferQueueForNarrator(msg.narratorId);
				}
				break;
			}
			case "presence_join": {
				addPresence(ws, msg.narratorId);
				break;
			}
			case "presence_leave": {
				removePresence(ws, msg.narratorId);
				break;
			}
			case "chat_subscribe": {
				if (!connectionOpen(ws)) break;
				const state = subscriptionState(ws);
				const identityCurrent = subscriptionIdentityCurrent(ws);
				if (state.paused) break;
				let pending = pendingChatJoins.get(ws);
				if (!pending) {
					pending = new Map();
					pendingChatJoins.set(ws, pending);
				}
				// Pending owners must not grow without bound while a read is outstanding.
				const ids = [...new Set(msg.roomIds)];
				let waiting = ids.length;
				for (const tokens of pending.values()) waiting += tokens.size;
				if (
					waiting > MAX_CHAT_ROOM_SUBSCRIPTIONS_PER_CONNECTION ||
					new Set([...ws.data.subscribedChatRooms, ...pending.keys(), ...ids]).size >
						MAX_CHAT_ROOM_SUBSCRIPTIONS_PER_CONNECTION
				) {
					safeSend(ws, {
						type: "error",
						message: "Too many chat room subscriptions on one connection",
					});
					break;
				}
				const intents = ids.map((roomId) => {
					const token: PendingChatJoin = { requestId: msg.requestId };
					let tokens = pending.get(roomId);
					if (!tokens) {
						tokens = new Set();
						pending.set(roomId, tokens);
					}
					tokens.add(token);
					return { roomId, token };
				});
				for (const { roomId, token } of intents) {
					const current = () =>
						identityCurrent() && !state.paused && pending.get(roomId)?.has(token);
					try {
						while (current()) {
							const epoch = state.accessEpoch;
							try {
								// A second owner rejoining during a refresh must not unpause the room
								// before the existing subscriptions have been reconciled.
								if (state.rooms.get(roomId)?.refreshing && state.refresh) await state.refresh;
								if (!current()) break;
								const { assertCanRead, readChatTailSeq } = await import("../services/chat-service");
								if (!current()) break;
								let narratorId: string | null;
								if (ws.data.userId) {
									const { room } = await assertCanRead(roomId, ws.data.userId);
									narratorId = room.kind === "narrator" ? room.narratorId : null;
								} else {
									const share = ws.data.publicShare;
									if (!share || revalidatePublicShare(share).roomId !== roomId)
										throw new ForbiddenError("Discussion unavailable");
									narratorId = share.narratorId;
								}
								if (!current()) break;
								if (epoch !== state.accessEpoch) continue;
								addChatSubscription(ws, roomId, {
									narratorId,
									requestId: msg.requestId ?? state.rooms.get(roomId)?.requestId,
								});
								if (msg.requestId) {
									// Always read a fresh recovery ceiling after an authorized join.
									const tailSeq = await readChatTailSeq(roomId);
									if (!current()) break;
									if (epoch !== state.accessEpoch) continue;
									safeSend(ws, {
										type: "chat:subscribed",
										roomId,
										requestId: msg.requestId,
										tailSeq,
									});
								}
							} catch (error) {
								if (!current()) break;
								if (epoch !== state.accessEpoch) continue;
								failChatSubscription(ws, roomId, error);
							}
							break;
						}
					} finally {
						const tokens = pending.get(roomId);
						tokens?.delete(token);
						if (tokens?.size === 0) pending.delete(roomId);
					}
				}
				break;
			}
			case "chat_unsubscribe": {
				for (const roomId of msg.roomIds) removeChatSubscription(ws, roomId);
				break;
			}
			case "subscribe_stats": {
				if (!ws.data.subscribedStats) {
					ws.data.subscribedStats = true;
					addStatsSubscriber();
				}
				break;
			}
			case "unsubscribe_stats": {
				if (ws.data.subscribedStats) {
					ws.data.subscribedStats = false;
					removeStatsSubscriber();
				}
				break;
			}
			case "sync_check": {
				const narratorId = msg.narratorId;
				const current = subscriptionCurrent(ws, narratorId);
				if (!current()) break;
				const requestId = msg.requestId;
				const serverVersion = await narratorService
					.getMessageVersion(narratorId)
					.catch((err: unknown) => {
						logger.warn("sync_check failed", { error: String(err) });
						return null;
					});
				if (serverVersion == null || !current()) return;
				if (serverVersion === msg.version) {
					safeSend(
						ws,
						withSubscriptionRequestId(
							{ type: "sync_ok", narratorId, version: serverVersion },
							requestId,
						),
					);
					break;
				}
				const catchUpAnchor = msg.catchUpCursor;
				if (catchUpAnchor) {
					// Empty catch-up result (version bumped but no new top-level/child
					// message since the anchor — e.g. a tool result written into an
					// existing message) resolves with sync_ok, not full_reload: the
					// connection is still subscribed and any structural change (delete /
					// compact) already arrives via its own realtime broadcast. A truly
					// unresolvable anchor still falls back to full_reload via the hitLimit
					// path inside sendCatchUpForAnchor. getMessagesAfter also reports hitLimit
					// for a compact marker inserted below the anchor while disconnected.
					sendCatchUpForAnchor(ws, narratorId, catchUpAnchor, requestId).catch((err: unknown) =>
						logger.warn("sync_check catch-up failed", { error: String(err) }),
					);
				} else {
					safeSend(ws, withSubscriptionRequestId({ type: "full_reload", narratorId }, requestId));
				}
				break;
			}
			case "update_timeout": {
				// Only Bash execution has an editable live timeout. Watch already returned.
				const newMs = updateBashTimeout(msg.toolUseId, msg.timeoutMs);
				if (newMs != null) {
					broadcastToNarrator(msg.narratorId, {
						type: "timeout_updated",
						narratorId: msg.narratorId,
						toolUseId: msg.toolUseId,
						timeoutMs: newMs,
					});
					// Persist the updated timeout into the tool call's inputJson
					// so it survives page refresh.
					try {
						const row = db
							.select({
								id: narratorToolCalls.id,
								messageId: narratorToolCalls.messageId,
								inputJson: narratorToolCalls.inputJson,
							})
							.from(narratorToolCalls)
							.where(eq(narratorToolCalls.toolUseId, msg.toolUseId))
							.get();
						if (row) {
							const input = row.inputJson && typeof row.inputJson === "object" ? row.inputJson : {};
							db.update(narratorToolCalls)
								.set({
									inputJson: { ...input, timeout: newMs },
									inputChars: measureSerializedCharacters({ ...input, timeout: newMs }),
								})
								.where(eq(narratorToolCalls.id, row.id))
								.run();
							queueContextCharacterRefresh(msg.narratorId, row.messageId);
						}
					} catch (err) {
						logger.warn("Failed to persist updated timeout", {
							toolUseId: msg.toolUseId,
							error: String(err),
						});
					}
				}
				break;
			}
		}
	},

	close(ws: NarratorWS) {
		removeConnection(ws);
	},
};
