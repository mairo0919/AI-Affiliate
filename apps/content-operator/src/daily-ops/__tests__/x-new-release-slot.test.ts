import { describe, expect, it } from "vitest";
import { demandSupplementContentIds } from "../candidate-pool.js";
import {
  buildWorkEvidenceSurface,
  compareDemandPriority,
  FANZA_API_NEW,
  FANZA_API_POPULAR,
  priorityFieldsForWork,
  type DemandObservationDraft,
} from "../demand-signal.js";
import {
  allocateXPostSlots,
  buildXPostSlotsForDay,
  countWaitingRecommendedSlots,
  listUpcomingXPostSlots,
  planXPostScheduleHorizon,
  type XScheduleCandidate,
} from "../x-post-schedule.js";

// Production (2026-12-21): X posts at 18:00 and 23:00, WordPress new-release article at 21:00.
const HOURS = [18, 23];
const NEW_RELEASE = { hour: 23, wpHour: 21 };
const DAY = "2026-12-22";

function row(source: string, contentId: string, rank: number): DemandObservationDraft {
  return {
    source,
    scope: "video",
    contentId,
    keyword: null,
    rank,
    semanticType: null,
    provenance: "test",
    observedAt: new Date("2026-12-21T15:10:00.000Z"),
  };
}

function pass(cid: string, rank: number, day: string | null = null, role: string | null = null): XScheduleCandidate {
  return { canonicalId: cid, contentVersionId: `cv-${cid}`, pass: true, rank, recommendedForDay: day, dailySlotRole: role };
}

describe("FANZA new list for the daily new-release slot", () => {
  it("adds the newest works to the pool after recommended and popular ones", () => {
    const ids = demandSupplementContentIds(
      [
        row(FANZA_API_NEW, "new-2", 2),
        row(FANZA_API_POPULAR, "pop-1", 1),
        row(FANZA_API_NEW, "new-1", 1),
        row(FANZA_API_NEW, "new-11", 11),
      ],
      new Set(),
    );
    expect(ids).toEqual(["pop-1", "new-1", "new-2"]);
  });

  it("carries the new-list rank without changing demand order", () => {
    const rows = [row(FANZA_API_NEW, "new-1", 1), row(FANZA_API_POPULAR, "pop-9", 9)];
    const surface = (cid: string) => buildWorkEvidenceSurface({ contentId: cid, titles: [cid] });
    const fresh = priorityFieldsForWork("new-1", rows, surface("new-1"));
    expect(fresh.newRank).toBe(1);
    expect(fresh.popularRank).toBeNull();
    const popular = priorityFieldsForWork("pop-9", rows, surface("pop-9"));
    expect(compareDemandPriority({ ...fresh, totalScore: 50 }, { ...popular, totalScore: 50 })).toBeGreaterThan(0);
    expect(compareDemandPriority({ ...fresh, totalScore: 60 }, { newRank: null, totalScore: 60 })).toBe(0);
  });
});

describe("X new-release slot", () => {
  it("does not book 23:00 before the new-release article can exist", () => {
    const plan = planXPostScheduleHorizon({
      now: new Date(`${DAY}T10:00:00+09:00`),
      candidates: ["a", "b", "c", "d", "e"].map((cid, i) => pass(cid, i)),
      maxStandardPostsPerDay: 2,
      hours: HOURS,
      mainHour: 23,
      dayCount: 3,
      newRelease: NEW_RELEASE,
    });
    const assigned = plan.filter((a) => a.status === "ASSIGNED");
    expect(assigned.map((a) => a.hour)).toEqual([18, 18, 18]);
    const today23 = plan.find((a) => a.dayKey === DAY && a.hour === 23)!;
    expect(today23.reason).toBe("new_release_not_ready");
  });

  it("puts the day's new release at 23:00 ahead of better-ranked normal works", () => {
    const plan = allocateXPostSlots({
      slots: buildXPostSlotsForDay({ dayKey: DAY, hours: [23], mainHour: 23 }),
      candidates: [pass("a", 0), pass("fresh", 5, DAY, "NEW_RELEASE")],
      maxStandardPostsPerDay: 2,
      dayKey: DAY,
      newReleaseHour: 23,
      newReleaseSlotOpen: true,
    });
    expect(plan[0]!.candidate?.canonicalId).toBe("fresh");
  });

  it("takes a normal work at 23:00 when the day has no new release", () => {
    const plan = allocateXPostSlots({
      slots: buildXPostSlotsForDay({ dayKey: DAY, hours: [23], mainHour: 23 }),
      candidates: [pass("a", 0), pass("rec", 1, DAY, "RECOMMENDED")],
      maxStandardPostsPerDay: 2,
      dayKey: DAY,
      newReleaseHour: 23,
      newReleaseSlotOpen: true,
    });
    expect(plan[0]!.candidate?.canonicalId).toBe("a");
  });

  it("keeps the day's new release out of 18:00", () => {
    const plan = allocateXPostSlots({
      slots: buildXPostSlotsForDay({ dayKey: DAY, hours: [18], mainHour: 23 }),
      candidates: [pass("fresh", 0, DAY, "NEW_RELEASE"), pass("a", 1)],
      maxStandardPostsPerDay: 2,
      dayKey: DAY,
      newReleaseHour: 23,
      newReleaseSlotOpen: true,
    });
    expect(plan[0]!.candidate?.canonicalId).toBe("a");
  });

  it("counts new-release slots as waiting until an hour after the WordPress slot", () => {
    const slots = (now: Date) => listUpcomingXPostSlots({ now, dayCount: 3, hours: HOURS, mainHour: 23 });
    const morning = new Date(`${DAY}T10:00:00+09:00`);
    expect(countWaitingRecommendedSlots(slots(morning), 22, DAY, { ...NEW_RELEASE, now: morning })).toBe(3);
    const night = new Date(`${DAY}T22:05:00+09:00`);
    expect(countWaitingRecommendedSlots(slots(night), 22, DAY, { ...NEW_RELEASE, now: night })).toBe(2);
  });
});
