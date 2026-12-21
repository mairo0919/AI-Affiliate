import { describe, expect, it } from "vitest";
import { computeStockRefillNeed, loadStockRuntimeConfig } from "./stock-config.js";
import { newReleaseSlotTakesStock, slotQueueKind } from "./publish-slot-scheduler.js";
import { isHeldForDailySlot } from "./approved-stock.js";
import { rankNewReleaseCandidates, rankRecommendedCandidates } from "./stock-generation-worker.js";

describe("normal stock refill", () => {
  const base = { refillBelow: 9, refillTarget: 21 };

  it("does nothing while usable stock is at or above the threshold", () => {
    expect(computeStockRefillNeed({ ...base, usableStock: 9, normalGeneratedToday: 0 })).toBe(0);
    expect(computeStockRefillNeed({ ...base, usableStock: 30, normalGeneratedToday: 0 })).toBe(0);
  });

  it("refills up to the target once stock drops below the threshold", () => {
    expect(computeStockRefillNeed({ ...base, usableStock: 8, normalGeneratedToday: 0 })).toBe(13);
  });

  it("keeps refilling to the target after a refill started today", () => {
    expect(computeStockRefillNeed({ ...base, usableStock: 15, normalGeneratedToday: 3 })).toBe(6);
    expect(computeStockRefillNeed({ ...base, usableStock: 21, normalGeneratedToday: 9 })).toBe(0);
  });

  it("reads the refill and recommended settings from env", () => {
    const runtime = loadStockRuntimeConfig({
      STOCK_REFILL_BELOW: "5",
      STOCK_REFILL_TARGET: "14",
      WP_RECOMMENDED_SLOT_HOUR_JST: "21",
      RECOMMENDED_MAX_ATTEMPTS_PER_DAY: "2",
    });
    expect(runtime.stockRefillBelow).toBe(5);
    expect(runtime.stockRefillTarget).toBe(14);
    expect(runtime.recommendedSlotHourJst).toBe(21);
    expect(runtime.recommendedMaxAttemptsPerDay).toBe(2);
    const defaults = loadStockRuntimeConfig({});
    expect(defaults.stockRefillBelow).toBe(9);
    expect(defaults.stockRefillTarget).toBe(21);
    expect(defaults.recommendedSlotHourJst).toBe(22);
    expect(defaults.newReleaseSlotHourJst).toBe(21);
  });
});

describe("WordPress recommended slot", () => {
  const today = "2026-10-20";

  it("fills today's recommended hour only from the recommended queue and waits on later days", () => {
    const slot = (day: number, hour: number) => ({ year: 2026, month: 10, day, hour });
    expect(slotQueueKind(slot(20, 22), { recommendedHour: 22, todayJst: today })).toBe("recommended");
    expect(slotQueueKind(slot(21, 22), { recommendedHour: 22, todayJst: today })).toBe("wait");
    expect(slotQueueKind(slot(20, 21), { recommendedHour: 22, todayJst: today })).toBe("normal");
  });

  it("holds a recommended version for its day and releases it afterwards", () => {
    const rec = { publicationRole: "RECOMMENDED", recommendedForDay: today };
    expect(isHeldForDailySlot(rec, today)).toBe(true);
    expect(isHeldForDailySlot(rec, "2026-10-21")).toBe(false);
    expect(isHeldForDailySlot({ publicationRole: null, recommendedForDay: null }, today)).toBe(false);
  });

  it("orders recommended candidates by popular rank and ignores unranked works", () => {
    const ranked = rankRecommendedCandidates([
      { id: "b", popularRank: 7 },
      { id: "none", popularRank: null },
      { id: "a", popularRank: 2 },
    ]);
    expect(ranked.map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("WordPress new-release slot", () => {
  const today = "2026-12-22";
  const slot = (day: number, hour: number) => ({ year: 2026, month: 12, day, hour });
  const input = { recommendedHour: 22, newReleaseHour: 21, todayJst: today };

  it("fills today's new-release hour only from its own queue and waits on later days", () => {
    expect(slotQueueKind(slot(22, 21), input)).toBe("newRelease");
    expect(slotQueueKind(slot(23, 21), input)).toBe("wait");
    expect(slotQueueKind(slot(22, 22), input)).toBe("recommended");
    expect(slotQueueKind(slot(22, 23), input)).toBe("normal");
  });

  it("moves normal stock up into the new-release slot an hour before it when no new release waits", () => {
    const slotAt = new Date("2026-12-22T21:00:00+09:00");
    const at = (hhmm: string) => new Date(`2026-12-22T${hhmm}:00+09:00`);
    expect(newReleaseSlotTakesStock({ slotAt, now: at("19:59"), newReleaseWaiting: false })).toBe(false);
    expect(newReleaseSlotTakesStock({ slotAt, now: at("20:00"), newReleaseWaiting: false })).toBe(true);
    expect(newReleaseSlotTakesStock({ slotAt, now: at("20:30"), newReleaseWaiting: true })).toBe(false);
  });

  it("holds a new-release version for its day like a recommended one", () => {
    const fresh = { publicationRole: "NEW_RELEASE", recommendedForDay: today };
    expect(isHeldForDailySlot(fresh, today)).toBe(true);
    expect(isHeldForDailySlot(fresh, "2026-12-23")).toBe(false);
  });

  it("orders new-release candidates by FANZA's new-list rank and ignores works not on it", () => {
    const ranked = rankNewReleaseCandidates([
      { id: "b", newRank: 3 },
      { id: "none", newRank: null },
      { id: "a", newRank: 1 },
    ]);
    expect(ranked.map((c) => c.id)).toEqual(["a", "b"]);
  });
});
