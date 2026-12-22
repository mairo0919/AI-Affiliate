import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@ai-affiliate/config";
import { LifecycleRepository, createDatabaseClient } from "@ai-affiliate/database";
import { listApprovedStock } from "./approved-stock.js";

loadConfig({ requireDatabaseUrl: false });

const database = createDatabaseClient();
const repo = new LifecycleRepository(database.prisma);

describe("listApprovedStock unused window", () => {
  beforeAll(async () => {
    await database.connect();
  });

  afterAll(async () => {
    await database.disconnect();
  });

  beforeEach(async () => {
    await database.prisma.publicationRecord.deleteMany();
    await database.prisma.publicationTarget.deleteMany();
    await database.prisma.contentVersion.deleteMany();
    await database.prisma.content.deleteMany();
  });

  it("finds new stock behind more used versions than the limit", async () => {
    const content = await repo.createContent({ status: "APPROVED", primaryLanguage: "ja", contentPurpose: "article" });
    for (let i = 1; i <= 3; i += 1) {
      const used = await repo.createContentVersion({
        contentId: content.id,
        versionNumber: i,
        title: `used ${i}`,
        body: "body",
        status: "APPROVED",
      });
      await repo.createPublicationTarget({
        contentId: content.id,
        contentVersionId: used.id,
        platform: "WORDPRESS",
        status: "PUBLISHED",
        publishedExternalId: String(1000 + i),
      });
    }
    const fresh = await repo.createContentVersion({
      contentId: content.id,
      versionNumber: 4,
      title: "fresh",
      body: "body",
      status: "APPROVED",
    });

    const rows = await listApprovedStock(database.prisma, { unusedOnly: true, limit: 3 });
    expect(rows.map((r) => r.contentVersionId)).toEqual([fresh.id]);
  });
});
