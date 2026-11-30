import { describe, expect, it } from "vitest";
import { createTestUser, testDb } from "./setup";

const describeWithDatabase =
  process.env.SUPABASE_URL_TEST && process.env.SUPABASE_SERVICE_ROLE_KEY_TEST
    ? describe
    : describe.skip;

async function createTestPick(userId: string, legType: "single" | "parlay") {
  const { data, error } = await testDb
    .from("picks")
    .insert({ user_id: userId, leg_type: legType, market: "hr", selection: "Test home run" })
    .select("id")
    .single();
  if (error) throw error;
  return data.id as string;
}

describeWithDatabase("transactional pick grade ledger", () => {
  it("records a settled void and skips a legacy quarantine void", async () => {
    const user = await createTestUser();
    try {
      const settledPick = await createTestPick(user.id, "single");
      const quarantinedPick = await createTestPick(user.id, "parlay");
      const settle = await testDb.from("picks")
        .update({ status: "void", settled_units: 0 }).eq("id", settledPick);
      const quarantine = await testDb.from("picks")
        .update({ status: "void" }).eq("id", quarantinedPick);
      expect(settle.error).toBeNull();
      expect(quarantine.error).toBeNull();

      const ledger = await testDb.from("trust_ledger_events")
        .select("pick_id, metadata").eq("user_id", user.id).eq("event_type", "GRADE");
      expect(ledger.error).toBeNull();
      expect(ledger.data).toEqual([{
        pick_id: settledPick,
        metadata: { status: "void", outcome: "void", settled_units: 0 },
      }]);
    } finally {
      await testDb.auth.admin.deleteUser(user.id);
    }
  });

  it("records one grade for concurrent pending-only single-pick updates and permits pick deletion", async () => {
    const user = await createTestUser();
    try {
      const pickId = await createTestPick(user.id, "single");
      const gradePending = () =>
        testDb.from("picks")
          .update({ status: "won", settled_units: 2, graded_at: new Date().toISOString() })
          .eq("id", pickId)
          .eq("status", "pending")
          .select("id");

      const results = await Promise.all([gradePending(), gradePending()]);
      expect(results.map(({ error }) => error)).toEqual([null, null]);
      expect(results.flatMap(({ data }) => data ?? [])).toEqual([{ id: pickId }]);

      const ledger = await testDb.from("trust_ledger_events")
        .select("pick_id, parlay_id, trust_delta, metadata")
        .eq("pick_id", pickId)
        .eq("event_type", "GRADE");
      expect(ledger.error).toBeNull();
      expect(ledger.data).toEqual([{
        pick_id: pickId,
        parlay_id: null,
        trust_delta: 25,
        metadata: { status: "won", outcome: "won", settled_units: 2 },
      }]);

      const projection = await testDb.from("trust_projections")
        .select("grade_count, graded_wins").eq("user_id", user.id).single();
      expect(projection.error).toBeNull();
      expect(projection.data).toEqual({ grade_count: 1, graded_wins: 1 });

      const deletion = await testDb.from("picks").delete().eq("id", pickId);
      expect(deletion.error).toBeNull();
      const retainedEvent = await testDb.from("trust_ledger_events")
        .select("pick_id, parlay_id").eq("user_id", user.id).eq("event_type", "GRADE").single();
      expect(retainedEvent.error).toBeNull();
      expect(retainedEvent.data).toEqual({ pick_id: null, parlay_id: null });
    } finally {
      await testDb.auth.admin.deleteUser(user.id);
    }
  });

  it("rolls back a parlay packet when the ledger insert fails and settles once on retry", async () => {
    const user = await createTestUser();
    try {
      const pickId = await createTestPick(user.id, "parlay");
      const leg = await testDb.from("pick_legs")
        .insert({ pick_id: pickId, leg_index: 0, market: "hr", selection: "Test home run" });
      expect(leg.error).toBeNull();

      // Reserve the ledger key using the legacy parlay reference to force a
      // real database constraint error during settlement.
      const conflict = await testDb.from("trust_ledger_events")
        .insert({ user_id: user.id, event_type: "GRADE", parlay_id: pickId })
        .select("id").single();
      expect(conflict.error).toBeNull();

      const settle = () => testDb.rpc("settle_parlay_packet", {
        p_pick_id: pickId,
        p_status: "lost",
        p_settled_units: -1,
        p_learning_note: null,
        p_game_date: null,
        p_leg_results: [{ leg_index: 0, status: "lost" }],
      });

      expect((await settle()).error?.code).toBe("23505");
      const pick = await testDb.from("picks").select("status, graded_at, settled_units").eq("id", pickId).single();
      const pickLeg = await testDb.from("pick_legs").select("status, graded_at").eq("pick_id", pickId).single();
      expect(pick.data).toEqual({ status: "pending", graded_at: null, settled_units: null });
      expect(pickLeg.data).toEqual({ status: "pending", graded_at: null });

      const removed = await testDb.from("trust_ledger_events").delete().eq("id", conflict.data!.id);
      expect(removed.error).toBeNull();
      const first = await settle();
      const retry = await settle();
      expect(first.error).toBeNull();
      expect(first.data).toMatchObject({ ok: true, updated_leg_count: 1 });
      expect(retry.error).toBeNull();
      expect(retry.data).toMatchObject({ ok: false, reason: "pick_not_pending_or_grading" });

      const ledger = await testDb.from("trust_ledger_events")
        .select("pick_id, parlay_id, trust_delta, metadata").eq("parlay_id", pickId).eq("event_type", "GRADE");
      expect(ledger.error).toBeNull();
      expect(ledger.data).toEqual([{
        pick_id: pickId,
        parlay_id: pickId,
        trust_delta: -15,
        metadata: { status: "lost", outcome: "lost", settled_units: -1 },
      }]);
    } finally {
      await testDb.auth.admin.deleteUser(user.id);
    }
  });
});
