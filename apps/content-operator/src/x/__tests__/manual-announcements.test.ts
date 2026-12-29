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
  it("waits for the article, then posts the images by URL and the link reply", async () => {
    const entry: ManualAnnouncement = {
      id: "r", postAt: "2026-12-31T03:00:00Z", text: "root", status: "PENDING",
      imageUrls: ["https://pics/a.jpg", "https://pics/b.jpg", "https://pics/c.jpg"],
      reply: "PR\n詳しい紹介はこちら\nhttps://otonaselect.net/x/", waitForUrl: "https://otonaselect.net/x/",
    };
    const prisma = fakePrisma([entry]);
    let n = 0;
    const poster = {
      uploadMedia: vi.fn(async () => ({ mediaId: `m${++n}` })),
      createPost: vi.fn(async (req: { replyToPostId?: string }) => ({ postId: req.replyToPostId ? "p2" : "p1" })),
    };
    const run = (live: boolean) =>
      runDueManualAnnouncement({
        prisma: prisma as never, config: {} as never, logger, now: new Date("2026-12-31T03:01:00Z"), poster,
        pageCheck: async () => live,
      });
    await run(false);
    expect(poster.createPost).not.toHaveBeenCalled();
    expect(prisma.value[0]!.status).toBe("PENDING");
    await run(true);
    expect(poster.createPost.mock.calls[0]![0]).toMatchObject({ text: "root", mediaIds: ["m1", "m2", "m3"] });
    expect(poster.createPost.mock.calls[1]![0]).toMatchObject({ replyToPostId: "p1" });
    expect(prisma.value[0]).toMatchObject({ status: "POSTED", postId: "p1", replyStatus: "POSTED", replyPostId: "p2" });
  });

  it("retries only the reply when it failed after the root went up", async () => {
    const prisma = fakePrisma([
      { id: "r", postAt: "2026-12-31T03:00:00Z", text: "root", status: "POSTED", postId: "p1", reply: "PR", replyStatus: "PENDING", replyAttempts: 1 },
    ]);
    const poster = { uploadMedia: vi.fn(), createPost: vi.fn(async () => ({ postId: "p2" })) };
    await runDueManualAnnouncement({
      prisma: prisma as never, config: {} as never, logger, now: new Date("2026-12-31T03:05:00Z"), poster: poster as never,
    });
    expect(poster.createPost).toHaveBeenCalledTimes(1);
    expect(poster.createPost.mock.calls[0]![0]).toMatchObject({ text: "PR", replyToPostId: "p1" });
    expect(prisma.value[0]).toMatchObject({ replyStatus: "POSTED", replyAttempts: 2 });
  });
});
