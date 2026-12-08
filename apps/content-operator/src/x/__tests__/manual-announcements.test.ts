import { describe, expect, it, vi } from "vitest";
import {
  pickDueAnnouncement,
  runDueManualAnnouncement,
  type ManualAnnouncement,
} from "../manual-announcements.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function fakePrisma(list: ManualAnnouncement[]) {
  let value: unknown = list;
  return {
    get value() {
      return value as ManualAnnouncement[];
    },
    systemSetting: {
      findUnique: async () => ({ value: JSON.parse(JSON.stringify(value)) }),
      update: async ({ data }: { data: { value: unknown } }) => {
        value = JSON.parse(JSON.stringify(data.value));
      },
    },
  };
}

const base = (id: string, postAt: string): ManualAnnouncement => ({
  id,
  postAt,
  text: `text ${id}`,
  image: { mimeType: "image/jpeg", base64: Buffer.from("img").toString("base64") },
  status: "PENDING",
});

describe("manual announcements", () => {
  it("picks the earliest due pending post only", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const list = [base("b", "2026-12-10T12:00:00Z"), base("a", "2026-12-09T12:00:00Z")];
    expect(pickDueAnnouncement(list, now)?.id).toBe("a");
    expect(pickDueAnnouncement([{ ...list[1]!, status: "POSTING" }], now)).toBeNull();
  });

  it("posts one due entry with its image and records the post", async () => {
    const prisma = fakePrisma([base("a", "2026-12-09T12:00:00Z"), base("b", "2026-12-09T12:00:00Z")]);
    const poster = {
      uploadMedia: vi.fn(async () => ({ mediaId: "m1" })),
      createPost: vi.fn(async () => ({ postId: "p1", postUrl: "https://x.com/i/status/p1" })),
    };
    const result = await runDueManualAnnouncement({
      prisma: prisma as never, config: {} as never, logger, now: new Date("2026-12-09T12:01:00Z"), poster,
    });
    expect(result.posted).toBe("a");
    expect(poster.createPost).toHaveBeenCalledTimes(1);
    expect(poster.createPost.mock.calls[0]![0]).toMatchObject({ text: "text a", mediaIds: ["m1"] });
    expect(prisma.value[0]).toMatchObject({ status: "POSTED", postId: "p1", image: null });
    expect(prisma.value[1]!.status).toBe("PENDING");
  });

  it("returns a failed attempt to PENDING until the attempt cap", async () => {
    const prisma = fakePrisma([{ ...base("a", "2026-12-09T12:00:00Z"), attempts: 2 }]);
    const poster = {
      uploadMedia: vi.fn(async () => ({ mediaId: "m1" })),
      createPost: vi.fn(async () => {
        throw new Error("503");
      }),
    };
    await runDueManualAnnouncement({
      prisma: prisma as never, config: {} as never, logger, now: new Date("2026-12-09T12:01:00Z"), poster,
    });
    expect(prisma.value[0]).toMatchObject({ status: "FAILED", attempts: 3 });
  });
});
