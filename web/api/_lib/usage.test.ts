// The cost meter: UsageCounter keeps billed readings and free requests apart, and monthUsage turns
// a month of api_usage rows into what Settings shows (the credit, and a pace only after 3 days).

import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { MONTHLY_CREDIT, monthUsage, UsageCounter } from "./tesla.js";

interface Query { table: string; op: string; columns?: string; values?: Record<string, unknown>; options?: unknown; filters: string[] }

function fakeDb(handler: (q: Query) => { data: unknown; error: { message: string } | null }) {
  const queries: Query[] = [];
  const db = {
    from(table: string) {
      const q: Query = { table, op: "select", filters: [] };
      queries.push(q);
      const builder = {
        select(columns: string) { q.columns = columns; return builder; },
        upsert(values: Record<string, unknown>, options: unknown) { q.op = "upsert"; q.values = { ...values }; q.options = options; return builder; },
        eq(column: string, value: unknown) { q.filters.push(`${column}=${String(value)}`); return builder; },
        maybeSingle() { return builder; },
        then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) { return Promise.resolve().then(() => handler(q)).then(resolve, reject); },
      };
      return builder;
    },
  };
  return { db: db as unknown as SupabaseClient, queries };
}

describe("UsageCounter", () => {
  it("counts billed readings and free requests in their own columns, skipping 5xx answers", async () => {
    const counter = new UsageCounter();
    counter.add(2, "user-1", { status: 200, kind: "free" }); // status check
    counter.add(2, "user-1", { status: 200, kind: "free" });
    counter.add(2, "user-1", { status: 200, kind: "data" }); // vehicle_data
    counter.add(2, "user-1", { status: 408, kind: "data" }); // asleep: still billed
    counter.add(2, "user-1", { status: 503, kind: "data" }); // not billed
    counter.add(2, "user-1", { status: 502, kind: "free" });
    const { db, queries } = fakeDb((q) => q.op === "select" ? { data: { data_requests: 10, free_requests: 5, wake_requests: 1 }, error: null } : { data: null, error: null });
    await counter.flush(db, 2);
    expect(queries[0]).toMatchObject({ table: "api_usage", op: "select", columns: "*", filters: ["vehicle_id=2", expect.stringMatching(/^day=\d{4}-\d{2}-\d{2}$/)] });
    expect(queries[1]).toMatchObject({ table: "api_usage", op: "upsert", options: { onConflict: "vehicle_id,day" } });
    // Only the columns it counted: a wake counted elsewhere isn't written back over.
    expect(queries[1].values).toEqual({ user_id: "user-1", vehicle_id: 2, day: expect.any(String), data_requests: 12, free_requests: 7 });
  });

  it("writes a car that only slept (free checks alone), and nothing for a car with no answers", async () => {
    const counter = new UsageCounter();
    counter.add(1, "user-1", { status: 200, kind: "free" });
    counter.add(3, "user-1", { status: 500, kind: "data" });
    const { db, queries } = fakeDb((q) => q.op === "select" ? { data: null, error: null } : { data: null, error: null });
    await counter.flush(db);
    expect(queries.filter((q) => q.op === "upsert").map((q) => q.values)).toEqual([
      { user_id: "user-1", vehicle_id: 1, day: expect.any(String), free_requests: 1 },
    ]);
  });

  it("flushes only the car asked for, and forgets what it wrote", async () => {
    const counter = new UsageCounter();
    counter.add(1, "user-1", { status: 200, kind: "data" });
    counter.add(2, "user-1", { status: 200, kind: "data" });
    const { db, queries } = fakeDb(() => ({ data: null, error: null }));
    await counter.flush(db, 1);
    await counter.flush(db, 1);
    expect(queries.filter((q) => q.op === "upsert").map((q) => q.values?.vehicle_id)).toEqual([1]);
    await counter.flush(db);
    expect(queries.filter((q) => q.op === "upsert").map((q) => q.values?.vehicle_id)).toEqual([1, 2]);
  });

  it("keeps the billed count when the database doesn't have free_requests yet", async () => {
    const counter = new UsageCounter();
    counter.add(2, "user-1", { status: 200, kind: "free" });
    counter.add(2, "user-1", { status: 200, kind: "data" });
    const { db, queries } = fakeDb((q) => {
      if (q.op === "select") return { data: { data_requests: 4 }, error: null };
      return "free_requests" in (q.values ?? {}) ? { data: null, error: { message: "Could not find the 'free_requests' column of 'api_usage' in the schema cache" } } : { data: null, error: null };
    });
    await counter.flush(db, 2);
    const upserts = queries.filter((q) => q.op === "upsert");
    expect(upserts).toHaveLength(2);
    expect(upserts[1].values).toEqual({ user_id: "user-1", vehicle_id: 2, day: expect.any(String), data_requests: 5 });
  });

  it("still reports any other failure to save", async () => {
    const counter = new UsageCounter();
    counter.add(2, "user-1", { status: 200, kind: "data" });
    const { db } = fakeDb((q) => q.op === "select" ? { data: null, error: null } : { data: null, error: { message: "permission denied" } });
    await expect(counter.flush(db, 2)).rejects.toThrow("permission denied");
  });
});

describe("monthUsage", () => {
  const at = (iso: string) => new Date(iso);

  it("prices billed readings, wakes and commands, and leaves free requests unpriced", () => {
    const u = monthUsage([
      { day: "2026-12-01", data_requests: 1000, free_requests: 300, wake_requests: 2, command_requests: 10 },
      { day: "2026-12-01", data_requests: 500, free_requests: 96 },
    ], at("2026-12-01T18:00:00Z"));
    expect(u).toMatchObject({ dataRequests: 1500, freeRequests: 396, wakeRequests: 2, commandRequests: 10 });
    expect(u.estimatedCost).toBeCloseTo(1500 * 0.002 + 2 * 0.02 + 10 * 0.001, 10);
    expect(u.monthlyCredit).toBe(MONTHLY_CREDIT);
  });

  it("the $10 credit is shared by all the cars: the rest after it, never below zero", () => {
    const cheap = monthUsage([{ day: "2026-12-05", data_requests: 1000 }], at("2026-12-05T12:00:00Z"));
    expect(cheap.costAfterCredit).toBe(0);
    const twoCars = monthUsage([
      { day: "2026-12-05", data_requests: 4000 }, // car 1: $8
      { day: "2026-12-05", data_requests: 2500 }, // car 2: $5
    ], at("2026-12-05T12:00:00Z"));
    expect(twoCars.estimatedCost).toBeCloseTo(13, 10);
    expect(twoCars.costAfterCredit).toBeCloseTo(3, 10);
  });

  it("projects the month only after 3 days of counts, paced from the first day counted", () => {
    // Counting started on the 1st; 2.5 days in, too soon.
    const early = monthUsage([{ day: "2026-12-01", data_requests: 500 }, { day: "2026-12-02", data_requests: 500 }], at("2026-12-03T12:00:00Z"));
    expect(early.daysOfData).toBeCloseTo(2.5, 10);
    expect(early.projection).toBeNull();
    expect(early.projectionAfterCredit).toBeNull();
    // Older apps still get a number: the cost so far.
    expect(early.projectedCost).toBeCloseTo(2, 10);

    // 10 days in at $1 a day, 21 days left in December: $31 for the month.
    const rows = Array.from({ length: 10 }, (_, i) => ({ day: `2026-12-${String(i + 1).padStart(2, "0")}`, data_requests: 500 }));
    const later = monthUsage(rows, at("2026-12-11T00:00:00Z"));
    expect(later.daysOfData).toBeCloseTo(10, 10);
    expect(later.projection).toBeCloseTo(31, 6);
    expect(later.projectionAfterCredit).toBeCloseTo(21, 6);
    expect(later.projectedCost).toBeCloseTo(31, 6);
  });

  it("a car linked mid-month is paced from its first day, not the 1st", () => {
    const u = monthUsage([
      { day: "2026-11-30", data_requests: 9999 }, // last month: ignored
      { day: "2026-12-20", data_requests: 500 },
      { day: "2026-12-21", data_requests: 500 },
      { day: "2026-12-22", data_requests: 500 },
    ], at("2026-12-23T00:00:00Z"));
    expect(u.dataRequests).toBe(1500);
    expect(u.daysOfData).toBeCloseTo(3, 10);
    // $1 a day for the 9 days left: $3 + $9.
    expect(u.projection).toBeCloseTo(12, 6);
  });

  it("an empty month costs nothing and has no projection", () => {
    const u = monthUsage([], at("2026-12-15T00:00:00Z"));
    expect(u).toMatchObject({ dataRequests: 0, freeRequests: 0, estimatedCost: 0, costAfterCredit: 0, daysOfData: 0, projection: null, projectedCost: 0 });
  });

  it("doesn't know the free requests while rows have no free_requests column (before the migration)", () => {
    const u = monthUsage([{ day: "2026-12-01", data_requests: 10, wake_requests: 0, command_requests: null }], at("2026-12-01T06:00:00Z"));
    expect(u.freeRequests).toBeNull(); // the poller drops them until the column exists: not 0
    expect(u.dataRequests).toBe(10);
    expect(u.commandRequests).toBe(0);
    // Once the column exists, an empty count is 0.
    expect(monthUsage([{ day: "2026-12-01", data_requests: 10, free_requests: null }], at("2026-12-01T06:00:00Z")).freeRequests).toBe(0);
  });
});
