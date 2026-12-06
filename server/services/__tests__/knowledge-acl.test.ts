/**
 * Unit tests for the knowledge-base ACL decision logic.
 *
 * Focuses on the SYNCHRONOUS, pure decision functions (canWriteMain / canReview)
 * which gate the write + review paths hardened in phase 1. These take fully
 * resolved caps + entry shapes and touch no database, so they are deterministic.
 *
 * The dual-axis canRead + fail-closed rankOf path depends on the DB-backed level
 * map and is covered by integration-level checks elsewhere; here we assert the
 * capability primitives that the route/service guards rely on.
 */
import { describe, expect, test } from "bun:test";
import { type AclEntry, canReview, canWriteMain, type PrincipalCaps } from "../knowledge-acl";

function caps(overrides: Partial<PrincipalCaps> = {}): PrincipalCaps {
	return {
		userId: "u1",
		role: "user",
		isAdmin: false,
		clearanceRank: 0,
		grantedTagIds: new Set(),
		hasWriteGrant: false,
		reviewTagIds: new Set(),
		...overrides,
	};
}

function entry(overrides: Partial<AclEntry> = {}): AclEntry {
	return {
		id: "e1",
		collectionId: "c1",
		ownerUserId: null,
		classificationLevel: null,
		controlledTagsJson: null,
		reviewTagsJson: null,
		...overrides,
	};
}

describe("canWriteMain", () => {
	test("admin may always write main", () => {
		expect(canWriteMain(caps({ isAdmin: true }), entry())).toBe(true);
	});

	test("owner may write their own entry", () => {
		expect(canWriteMain(caps({ userId: "owner" }), entry({ ownerUserId: "owner" }))).toBe(true);
	});

	test("holder of a write grant may write main", () => {
		expect(canWriteMain(caps({ hasWriteGrant: true }), entry())).toBe(true);
	});

	test("a plain reader (no grant, not owner) is denied direct main writes", () => {
		expect(canWriteMain(caps(), entry({ ownerUserId: "someone-else" }))).toBe(false);
	});
});

describe("canReview", () => {
	test("admin may review anything", () => {
		expect(canReview(caps({ isAdmin: true }), entry({ reviewTagsJson: ["t1"] }))).toBe(true);
	});

	test("owner may review their own entry", () => {
		expect(canReview(caps({ userId: "owner" }), entry({ ownerUserId: "owner" }))).toBe(true);
	});

	test("entry with NO review tags is reviewable only by admin/owner (conservative)", () => {
		// A non-owner non-admin user, however privileged, cannot review an entry
		// that has no review tags configured.
		expect(
			canReview(caps({ reviewTagIds: new Set(["t1", "t2"]) }), entry({ reviewTagsJson: [] })),
		).toBe(false);
	});

	test("reviewer must hold EVERY review tag (compartment AND semantics)", () => {
		const e = entry({ reviewTagsJson: ["t1", "t2"] });
		// Holds only one of the two required review tags → denied.
		expect(canReview(caps({ reviewTagIds: new Set(["t1"]) }), e)).toBe(false);
		// Holds both → allowed.
		expect(canReview(caps({ reviewTagIds: new Set(["t1", "t2"]) }), e)).toBe(true);
	});
});

describe("getEntryAccessibleUsers", () => {
	test("does not list entry owner when collection classification denies them", async () => {
		const { db } = await import("@server/db");
		const { knowledgeCollections, knowledgeEntries, knowledgeLevels, users } = await import(
			"@server/db/schema"
		);
		const { eq } = await import("drizzle-orm");
		const { knowledgeAcl } = await import("../knowledge-acl");
		const now = new Date().toISOString();
		const uid = "acl-owner-denied-user";
		const colId = "acl-owner-denied-col";
		const entryId = "acl-owner-denied-entry";
		const lvlId = "acl-owner-denied-level";
		await db.insert(users).values({
			id: uid,
			username: uid,
			passwordHash: "unused",
			role: "user",
			createdAt: now,
		});
		await db.insert(knowledgeLevels).values({
			id: lvlId,
			name: "top-secret-test",
			rank: 99,
			createdAt: now,
		});
		await db.insert(knowledgeCollections).values({
			id: colId,
			name: colId,
			slug: colId,
			classificationLevel: "top-secret-test",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(knowledgeEntries).values({
			id: entryId,
			collectionId: colId,
			slug: entryId,
			title: "owned entry",
			currentContent: "secret",
			ownerUserId: uid,
			createdAt: now,
			updatedAt: now,
		});
		try {
			knowledgeAcl.invalidateLevelCache();
			const accessible = await knowledgeAcl.getEntryAccessibleUsers(entryId);
			expect(accessible.some((u) => u.userId === uid)).toBe(false);
		} finally {
			await db.delete(knowledgeEntries).where(eq(knowledgeEntries.id, entryId));
			await db.delete(knowledgeCollections).where(eq(knowledgeCollections.id, colId));
			await db.delete(knowledgeLevels).where(eq(knowledgeLevels.id, lvlId));
			await db.delete(users).where(eq(users.id, uid));
			knowledgeAcl.invalidateLevelCache();
		}
	});
});
