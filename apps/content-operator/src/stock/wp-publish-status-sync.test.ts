import { describe, expect, it } from "vitest";
import {
  classifyLiveWordPressStatus,
  promoteDueWordPressSchedules,
  readScheduledInstant,
  shouldSyncInternalPublished,
} from "./wp-publish-status-sync.js";

describe("wordpress publish status sync", () => {
  it("syncs only a live publish status", () => {
    expect(classifyLiveWordPressStatus({ httpStatus: 200, liveStatus: "publish" })).toBe(
      "WP_PUBLISHED_INTERNAL_SCHEDULED",
    );
    expect(shouldSyncInternalPublished("WP_PUBLISHED_INTERNAL_SCHEDULED")).toBe(true);
  });

  it("keeps future, draft, and missing rows scheduled", () => {
    expect(classifyLiveWordPressStatus({ httpStatus: 200, liveStatus: "future" })).toBe(
      "WP_FUTURE_INTERNAL_SCHEDULED",
    );
    expect(classifyLiveWordPressStatus({ httpStatus: 200, liveStatus: "draft" })).toBe(
      "WP_DRAFT_INTERNAL_SCHEDULED",
    );
    expect(classifyLiveWordPressStatus({ httpStatus: 200, liveStatus: "pending" })).toBe(
      "WP_DRAFT_INTERNAL_SCHEDULED",
    );
    expect(classifyLiveWordPressStatus({ httpStatus: 404, liveStatus: null })).toBe("WP_MISSING");
    expect(classifyLiveWordPressStatus({ httpStatus: 500, liveStatus: null })).toBe("OTHER");
    expect(shouldSyncInternalPublished("WP_FUTURE_INTERNAL_SCHEDULED")).toBe(false);
    expect(shouldSyncInternalPublished("WP_DRAFT_INTERNAL_SCHEDULED")).toBe(false);
    expect(shouldSyncInternalPublished("WP_MISSING")).toBe(false);
    expect(shouldSyncInternalPublished("OTHER")).toBe(false);
  });

  it("is idempotent: only the publish class is eligible to change", () => {
    const again = classifyLiveWordPressStatus({ httpStatus: 200, liveStatus: "publish" });
    expect(shouldSyncInternalPublished(again)).toBe(true);
    expect(shouldSyncInternalPublished("WP_FUTURE_INTERNAL_SCHEDULED")).toBe(false);
  });

  it("reads the slot key when the column is empty", () => {
    const instant = readScheduledInstant({
      scheduledAt: null,
      platformMetadata: { publishSlotKey: "2026-10-05T12:00:00+09:00" },
    });
    expect(instant?.toISOString()).toBe("2026-10-05T03:00:00.000Z");
  });

  it("asks WordPress only about posts whose time has come", async () => {
    const now = new Date("2026-12-15T12:30:00.000Z");
    const row = (id: string, scheduledAt: string) => ({
      id,
      scheduledAt: new Date(scheduledAt),
      publishedAt: null,
      publishedExternalId: id,
      platformMetadata: {},
    });
    const prisma = {
      publicationTarget: {
        findMany: async () => [row("101", "2026-12-15T12:00:00.000Z"), row("102", "2026-12-16T12:00:00.000Z")],
        updateMany: async () => ({ count: 1 }),
      },
    };
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify({ status: "publish" }), { status: 200 });
    }) as unknown as typeof fetch;
    const result = await promoteDueWordPressSchedules({
      prisma: prisma as never,
      config: {
        wordpressBaseUrl: "https://example.test",
        wordpressUsername: "u",
        wordpressApplicationPassword: "p",
        wordpressAllowExternalRequests: true,
      } as never,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
      now,
      fetchImpl,
    });
    expect(asked).toEqual(["https://example.test/wp-json/wp/v2/posts/101?_fields=id,status"]);
    expect(result).toMatchObject({ checked: 1, promoted: 1 });
  });
});
