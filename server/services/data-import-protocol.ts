import type { CommunicationImportReport } from "@shared/narrator-communication";
export interface TransferSelection {
	requests: boolean;
	sessions: boolean;
	providers: boolean;
}
export type ConflictDecision = "overwrite" | "skip";
export type CommunicationImportResult = CommunicationImportReport;
export interface ImportOptions {
	conflictDefault?: ConflictDecision;
	conflictById?: Record<string, ConflictDecision>;
	include?: Partial<TransferSelection>;
	passphrase?: string;
	importingUserId?: string;
	signal?: AbortSignal;
	requireAdministrator?: boolean;
}
export interface ImportResult {
	requestsInserted: number;
	sessionsInserted: number;
	sessionsOverwritten: number;
	sessionsSkipped: number;
	sessionsRejected: number;
	providersAdded: number;
	providersRenamed: number;
	keysImported: number;
	keysFailed: number;
	communication: CommunicationImportResult;
}

export interface DataImportRequest {
	databasePath: string;
	snapshotPath: string;
	options: Omit<ImportOptions, "signal" | "passphrase">;
	prefixEntries: Array<[string, string]>;
	deadlineAt: number;
}
export type DataImportCommand =
	| { action: "ping" }
	| { action: "prepare"; requestId: string; request: DataImportRequest }
	| { action: "commit"; requestId: string };
export type DataImportResponse =
	| { ready: true }
	| { requestId: string; phase: "prepared"; result: ImportResult }
	| { requestId: string; phase: "committed"; result: ImportResult }
	| {
			requestId: string;
			phase: "failed";
			error: string;
			code: string;
			statusCode: number;
			outcomeUnknown?: boolean;
	  };
export class DataImportError extends Error {
	constructor(
		message: string,
		readonly code = "IMPORT_FAILED",
		readonly statusCode = 500,
		readonly outcomeUnknown = false,
	) {
		super(message);
		this.name = "DataImportError";
	}
}
