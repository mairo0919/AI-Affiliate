/**
 * WordPress future publish scheduler — separate from generation.
 * Slots: WP_PUBLISH_SLOTS_JST (default 21:00 / 22:00 / 23:00 JST, max 3/day).
 * The recommended hour (WP_RECOMMENDED_SLOT_HOUR_JST) only takes the version written for
 * that day's recommended slot; it is never filled from normal stock or booked ahead.
 * The new-release hour (WP_NEW_RELEASE_SLOT_HOUR_JST) works the same way for the day's newest work;
 * when no new-release version exists an hour before the slot, the next normal stock takes it.
 * Skip PUBLIC-blocked articles and continue to next eligible.
 * Never touches protected posts 43/46 except scheduling when PUBLIC-eligible.
 */

import type { AppConfig } from "@ai-affiliate/config";
import type { DatabaseClient, LifecycleRepository } from "@ai-affiliate/database";
import {
  createWordPressPublisherFromConfig,
} from "../adapters/publisher/wordpress-api-publisher.js";
import {
  publishContentVersionToWordPress,
  type WordPressPublishOneResult,
} from "../wordpress/wordpress-publish-path.js";
import {
  listUpcomingPublishSlots,
  publishSlotKeyFromWpLocalDate,
} from "../wordpress/wordpress-datetime.js";
import {
  listApprovedStock,
  evaluatePublicEligibilityFromStructured,
  extractProductKeyFromStructured,
  extractProviderHint,
  isHeldForDailySlot,
  loadWordPressPostedProductKeys,
  NEW_RELEASE_PUBLICATION_ROLE,
  readPublicationRole,
  type ApprovedStockRow,
} from "./approved-stock.js";
import { computeFutureReserveBudget, loadStockRuntimeConfig } from "./stock-config.js";
import { confirmFanzaAffiliateImageTerms } from "./confirm-fanza-image-terms.js";
import { createLogger } from "@ai-affiliate/shared";
import { loadLatestDemandSnapshot } from "../daily-ops/demand-store.js";
import {
  compareDemandPriority,
  demandPriorityReason,
  productDemandRanks,
  publicationPriorityClass,
} from "../daily-ops/demand-signal.js";

export type PublishSlotScheduleResult = {
  skipped: boolean;
  skipReason: string | null;
  slotsConsidered: Array<{ date: string; hour: number }>;
  openSlotsBeforeReserve: number;
  wpFutureFetched: number;
  wpFutureError: string | null;
  futureInventoryCount: number;
  futureTargetPosts: number;
  futureMinPosts: number;
  futureReserveBudget: number;
  unusedApprovedConsidered: number;
  publicEligibleQueued: number;
  reserved: Array<{
    slot: string;
    contentVersionId: string;
    productKey: string | null;
    externalId?: string;
    url?: string;
  }>;
  publicBlocked: Array<{ contentVersionId: string; productKey: string | null; reasons: string[] }>;
  otherSkipped: Array<{ contentVersionId: string; reason: string }>;
};

export function orderStockByPublicationPriority<
  T extends { productKey: string | null; updatedAt: Date },
>(
  rows: readonly T[],
  ranks: ReadonlyMap<string, { recommendedRank: number | null; popularRank: number | null }>,
): T[] {
  const empty = { recommendedRank: null, popularRank: null };
  return rows.slice().sort((left, right) => {
    const demand = compareDemandPriority(
      ranks.get(left.productKey ?? "") ?? empty,
      ranks.get(right.productKey ?? "") ?? empty,
    );
    if (demand !== 0) return demand;
    return left.updatedAt.getTime() - right.updatedAt.getTime();
  });
}

/** Already reserved future keys stay reserved. Only keys absent from the set are open. */
export function futureSlotsStillOpen<T extends { year: number; month: number; day: number; hour: number }>(
  slots: readonly T[],
  reservedKeys: ReadonlySet<string>,
): T[] {
  return slots.filter(
    (slot) => !reservedKeys.has(slotKey(slot.year, slot.month, slot.day, slot.hour)),
  );
}

function slotDay(slot: { year: number; month: number; day: number }): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${slot.year}-${p(slot.month)}-${p(slot.day)}`;
}

/** Which queue may fill a slot: the day's recommended or new-release version, normal stock, or nothing yet. */
export function slotQueueKind(
  slot: { year: number; month: number; day: number; hour: number },
  input: { recommendedHour: number; newReleaseHour?: number | null; todayJst: string },
): "recommended" | "newRelease" | "normal" | "wait" {
  const kind =
    slot.hour === input.recommendedHour
      ? "recommended"
      : input.newReleaseHour != null && slot.hour === input.newReleaseHour
        ? "newRelease"
        : null;
  if (!kind) return "normal";
  // Daily-slot works are written on the day they post; later days stay open until then.
  return slotDay(slot) === input.todayJst ? kind : "wait";
}

/** How long before the slot today's new-release hour waits for its own article before taking stock. */
export const NEW_RELEASE_STOCK_FALLBACK_LEAD_MS = 60 * 60 * 1000;

/** Today's new-release slot takes normal stock once it is near and no new-release version waits for it. */
export function newReleaseSlotTakesStock(input: {
  slotAt: Date;
  now: Date;
  newReleaseWaiting: boolean;
}): boolean {
  return (
    !input.newReleaseWaiting &&
    input.now.getTime() >= input.slotAt.getTime() - NEW_RELEASE_STOCK_FALLBACK_LEAD_MS
  );
}

function slotKey(year: number, month: number, day: number, hour: number): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${year}-${p(month)}-${p(day)}T${p(hour)}:00:00+09:00`;
}

async function loadReservedSlotKeysFromDb(
  prisma: DatabaseClient["prisma"],
): Promise<Set<string>> {
  const rows = await prisma.publicationTarget.findMany({
    where: {
      platform: "WORDPRESS",
      status: { in: ["SCHEDULED", "PUBLISHED", "DRAFT"] },
    },
    select: { platformMetadata: true },
    take: 2_000,
  });
  const keys = new Set<string>();
  for (const r of rows) {
    const meta = (r.platformMetadata ?? {}) as Record<string, unknown>;
    if (typeof meta.publishSlotKey === "string" && meta.publishSlotKey) {
      keys.add(meta.publishSlotKey);
    }
    if (typeof meta.scheduledAt === "string" && meta.scheduledAt) {
      keys.add(meta.scheduledAt);
    }
  }
  return keys;
}

/**
 * Operator DB may lag WP (e.g. past boost wrote futures without PublicationTarget rows).
 * Treat live WP `future` dates as reserved so we never double-book 12/21/23 slots.
 */
async function loadReservedSlotKeysFromWordPress(config: AppConfig): Promise<{
  keys: Set<string>;
  fetched: number;
  error: string | null;
}> {
  const keys = new Set<string>();
  const base = config.wordpressBaseUrl?.replace(/\/$/, "");
  const user = config.wordpressUsername;
  const pass = config.wordpressApplicationPassword;
  if (!base || !user || !pass || !config.wordpressAllowExternalRequests) {
    return { keys, fetched: 0, error: null };
  }
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  let page = 1;
  let fetched = 0;
  try {
    while (page <= 20) {
      const url = `${base}/wp-json/wp/v2/posts?status=future&per_page=100&page=${page}&orderby=date&order=asc&_fields=id,date`;
      const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
      if (!res.ok) {
        return { keys, fetched, error: `wp_future_http_${res.status}` };
      }
      const rows = (await res.json()) as Array<{ id?: number; date?: string }>;
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        fetched += 1;
        if (typeof row.date === "string") {
          const key = publishSlotKeyFromWpLocalDate(row.date);
          if (key) keys.add(key);
        }
      }
      const totalPages = Number(res.headers.get("x-wp-totalpages") || "1");
      if (page >= totalPages || rows.length < 100) break;
      page += 1;
    }
    return { keys, fetched, error: null };
  } catch (e) {
    return {
      keys,
      fetched,
      error: e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160),
    };
  }
}

async function loadReservedSlotKeys(input: {
  prisma: DatabaseClient["prisma"];
  config: AppConfig;
}): Promise<{ keys: Set<string>; wpFutureFetched: number; wpFutureError: string | null }> {
  const keys = await loadReservedSlotKeysFromDb(input.prisma);
  const fromWp = await loadReservedSlotKeysFromWordPress(input.config);
  for (const k of fromWp.keys) keys.add(k);
  return {
    keys,
    wpFutureFetched: fromWp.fetched,
    wpFutureError: fromWp.error,
  };
}

export async function runPublishSlotScheduler(deps: {
  database: DatabaseClient;
  lifecycle: LifecycleRepository;
  config: AppConfig;
  now?: Date;
  /** Days ahead including today. */
  days?: number;
}): Promise<PublishSlotScheduleResult> {
  const runtime = loadStockRuntimeConfig();
  const now = deps.now ?? new Date();
  const logger = createLogger("info");

  const emptySkip = (skipReason: string): PublishSlotScheduleResult => ({
    skipped: true,
    skipReason,
    slotsConsidered: [],
    openSlotsBeforeReserve: 0,
    wpFutureFetched: 0,
    wpFutureError: null,
    futureInventoryCount: 0,
    futureTargetPosts: runtime.futureTargetPosts,
    futureMinPosts: runtime.futureMinPosts,
    futureReserveBudget: 0,
    unusedApprovedConsidered: 0,
    publicEligibleQueued: 0,
    reserved: [],
    publicBlocked: [],
    otherSkipped: [],
  });

  if (!runtime.stockPublishSchedulerEnabled) {
    return emptySkip("STOCK_PUBLISH_SCHEDULER_ENABLED_FALSE");
  }

  if (!deps.config.wordpressAllowFutureSchedule && !deps.config.wordpressAllowDirectPublish) {
    return emptySkip("FUTURE_SCHEDULE_DISABLED");
  }

  const horizonDays = deps.days ?? runtime.scheduleHorizonDays;
  const slots = listUpcomingPublishSlots({
    now,
    timeZone: deps.config.publicationTimezone || "Asia/Tokyo",
    hours: runtime.publishSlotHoursJst,
    days: horizonDays,
    includePastToday: false,
  });

  // Ensure APPROVED stock with trusted DMM images is PUBLIC-capable when terms verified.
  if (
    ["1", "true", "yes", "on"].includes(
      (process.env.FANZA_AFFILIATE_IMAGE_TERMS_VERIFIED ?? "").trim().toLowerCase(),
    )
  ) {
    await confirmFanzaAffiliateImageTerms({
      prisma: deps.database.prisma,
      iConfirmChecklist: true,
      actor: "wp-future-scheduler",
      contentVersionLimit: 500,
    });
  }

  const stock = await listApprovedStock(deps.database.prisma, {
    unusedOnly: true,
    limit: Math.max(300, runtime.scheduleMaxPerTick * 4),
  });
  const publicBlocked: PublishSlotScheduleResult["publicBlocked"] = [];
  const queue: Array<ApprovedStockRow & { updateExistingDraft?: boolean }> = [];
  for (const row of stock) {
    if (!row.publicEligible) {
      publicBlocked.push({
        contentVersionId: row.contentVersionId,
        productKey: row.productKey,
        reasons: row.publicBlockReasons.length
          ? row.publicBlockReasons
          : ["IMAGE_PUBLIC_ELIGIBILITY"],
      });
      continue;
    }
    queue.push(row);
  }
  const demandRanks = productDemandRanks(await loadLatestDemandSnapshot(deps.database.prisma));
  const todayJst = slotDay(
    listUpcomingPublishSlots({
      now,
      timeZone: deps.config.publicationTimezone || "Asia/Tokyo",
      hours: [0],
      days: 1,
      includePastToday: true,
    })[0]!,
  );
  const posted = await loadWordPressPostedProductKeys(deps.database.prisma);
  const otherSkipped: PublishSlotScheduleResult["otherSkipped"] = [];
  const ordered = orderStockByPublicationPriority(queue, demandRanks);
  queue.length = 0;
  const recommendedQueue: typeof queue = [];
  const newReleaseQueue: typeof queue = [];
  for (const row of ordered) {
    if (row.productKey && posted.has(row.productKey)) {
      // Re-generated versions of products already on WordPress can never be scheduled.
      otherSkipped.push({ contentVersionId: row.contentVersionId, reason: "DUPLICATE_POSTED_PRODUCT" });
      continue;
    }
    if (isHeldForDailySlot(row, todayJst)) {
      if (row.recommendedForDay === todayJst) {
        (row.publicationRole === NEW_RELEASE_PUBLICATION_ROLE ? newReleaseQueue : recommendedQueue).push(row);
      }
      continue;
    }
    queue.push(row);
  }

  // Existing WP inventory (#43/#46): keep DRAFT until PUBLIC-eligible, then promote to future.
  const protectedIds = runtime.protectedWpPostIds.map(String);
  const inventoryTargets = await deps.database.prisma.publicationTarget.findMany({
    where: {
      platform: "WORDPRESS",
      status: "DRAFT",
      publishedExternalId: { in: protectedIds },
    },
    select: {
      contentVersionId: true,
      publishedExternalId: true,
      platformMetadata: true,
    },
    take: 10,
  });
  for (const t of inventoryTargets) {
    const version = await deps.database.prisma.contentVersion.findUnique({
      where: { id: t.contentVersionId },
      select: {
        id: true,
        contentId: true,
        title: true,
        status: true,
        structuredContent: true,
        updatedAt: true,
      },
    });
    if (!version || version.status !== "APPROVED") continue;
    const pub = evaluatePublicEligibilityFromStructured(version.structuredContent);
    const row: ApprovedStockRow & { updateExistingDraft?: boolean } = {
      contentVersionId: version.id,
      contentId: version.contentId,
      title: version.title,
      productKey: extractProductKeyFromStructured(version.structuredContent),
      providerHint: extractProviderHint(version.structuredContent),
      updatedAt: version.updatedAt,
      hasWordPressTarget: true,
      publicEligible: pub.eligible,
      publicBlockReasons: pub.eligible ? [] : pub.evaluation.failureCodes,
      ...readPublicationRole(version.structuredContent),
      updateExistingDraft: true,
    };
    if (!row.publicEligible) {
      publicBlocked.push({
        contentVersionId: row.contentVersionId,
        productKey: row.productKey,
        reasons: row.publicBlockReasons,
      });
      continue;
    }
    // Prefer inventory posts early in the queue (already on production site).
    queue.unshift(row);
  }

  const publisher = createWordPressPublisherFromConfig(deps.config);
  const reserved: PublishSlotScheduleResult["reserved"] = [];
  const reservedLoad = await loadReservedSlotKeys({
    prisma: deps.database.prisma,
    config: deps.config,
  });
  const reservedKeys = reservedLoad.keys;
  if (reservedLoad.wpFutureError) {
    return {
      skipped: true,
      skipReason: `WP_FUTURE_COUNT_UNAVAILABLE:${reservedLoad.wpFutureError}`,
      slotsConsidered: slots.map((s) => ({
        date: `${s.year}-${String(s.month).padStart(2, "0")}-${String(s.day).padStart(2, "0")}`,
        hour: s.hour,
      })),
      openSlotsBeforeReserve: 0,
      wpFutureFetched: reservedLoad.wpFutureFetched,
      wpFutureError: reservedLoad.wpFutureError,
      futureInventoryCount: reservedLoad.wpFutureFetched,
      futureTargetPosts: runtime.futureTargetPosts,
      futureMinPosts: runtime.futureMinPosts,
      futureReserveBudget: 0,
      unusedApprovedConsidered: stock.length,
      publicEligibleQueued: queue.length,
      reserved: [],
      publicBlocked,
      otherSkipped: [],
    };
  }
  const futureInventoryCount = reservedLoad.wpFutureFetched;
  const inventoryBudget = computeFutureReserveBudget({
    currentFutureCount: futureInventoryCount,
    futureMinPosts: runtime.futureMinPosts,
    futureTargetPosts: runtime.futureTargetPosts,
    scheduleMaxPerTick: runtime.scheduleMaxPerTick,
  });
  // A full future inventory must not skip today's new-release slot when it is due to take stock.
  const newReleaseStockDue = futureSlotsStillOpen(slots, reservedKeys).some(
    (slot) =>
      slotQueueKind(slot, {
        recommendedHour: runtime.recommendedSlotHourJst,
        newReleaseHour: runtime.newReleaseSlotHourJst,
        todayJst,
      }) === "newRelease" &&
      newReleaseSlotTakesStock({ slotAt: slot.at, now, newReleaseWaiting: newReleaseQueue.length > 0 }),
  );
  if (
    !inventoryBudget.allow &&
    recommendedQueue.length === 0 &&
    newReleaseQueue.length === 0 &&
    !newReleaseStockDue
  ) {
    return {
      skipped: true,
      skipReason: inventoryBudget.reason ?? "FUTURE_AT_OR_ABOVE_TARGET",
      slotsConsidered: slots.map((s) => ({
        date: `${s.year}-${String(s.month).padStart(2, "0")}-${String(s.day).padStart(2, "0")}`,
        hour: s.hour,
      })),
      openSlotsBeforeReserve: 0,
      wpFutureFetched: reservedLoad.wpFutureFetched,
      wpFutureError: reservedLoad.wpFutureError,
      futureInventoryCount,
      futureTargetPosts: runtime.futureTargetPosts,
      futureMinPosts: runtime.futureMinPosts,
      futureReserveBudget: 0,
      unusedApprovedConsidered: stock.length,
      publicEligibleQueued: queue.length,
      reserved: [],
      publicBlocked,
      otherSkipped: [],
    };
  }
  // The daily slots are outside the future-inventory budget: they must post every day.
  const maxPerTick = inventoryBudget.allow ? inventoryBudget.budget : 0;
  let openSlotsBeforeReserve = 0;
  for (const slot of slots) {
    const key = slotKey(slot.year, slot.month, slot.day, slot.hour);
    if (!reservedKeys.has(key)) openSlotsBeforeReserve += 1;
  }

  const cursors = { normal: 0, recommended: 0, newRelease: 0 };
  let normalReserved = 0;
  for (const slot of futureSlotsStillOpen(slots, reservedKeys)) {
    let kind = slotQueueKind(slot, {
      recommendedHour: runtime.recommendedSlotHourJst,
      newReleaseHour: runtime.newReleaseSlotHourJst,
      todayJst,
    });
    if (kind === "wait") continue;
    // No new release today (user, 2026-12-21: 「もし新作がなかった場合はストックを繰上げして欲しい」).
    // The slot posts every day, so the moved-up stock is outside the future-inventory budget.
    const stockForNewRelease =
      kind === "newRelease" &&
      newReleaseSlotTakesStock({
        slotAt: slot.at,
        now,
        newReleaseWaiting: newReleaseQueue.length > 0,
      });
    if (stockForNewRelease) kind = "normal";
    if (kind === "normal" && !stockForNewRelease && normalReserved >= maxPerTick) continue;
    const slotQueue =
      kind === "recommended" ? recommendedQueue : kind === "newRelease" ? newReleaseQueue : queue;
    const key = slotKey(slot.year, slot.month, slot.day, slot.hour);

    let placed = false;
    while (cursors[kind] < slotQueue.length && !placed) {
      const candidate = slotQueue[cursors[kind]++]!;
      let result: WordPressPublishOneResult;
      try {
        result = await publishContentVersionToWordPress(
        {
          config: deps.config,
          lifecycle: deps.lifecycle,
          prisma: deps.database.prisma,
          publisher,
        },
        {
          contentVersionId: candidate.contentVersionId,
          canonicalId: candidate.productKey,
          productCanonicalId: candidate.productKey,
          mode: "future",
          scheduledAt: slot.at,
          updateExistingDraft: Boolean(
            (candidate as { updateExistingDraft?: boolean }).updateExistingDraft,
          ),
          route: "WP_FUTURE_SCHEDULER",
          idempotencyKey: `wordpress-future:${candidate.contentVersionId}:${key}`,
          platformMetadata: {
            publishSlotKey: key,
            scheduledAt: key,
            syncPublishStatus: true,
            protectedWpPosts: runtime.protectedWpPostIds,
            productKey: candidate.productKey,
            inventoryPromote: Boolean(
              (candidate as { updateExistingDraft?: boolean }).updateExistingDraft,
            ),
          },
        },
      );
      } catch (error) {
        otherSkipped.push({
          contentVersionId: candidate.contentVersionId,
          reason:
            error instanceof Error
              ? `PUBLISH_THROW:${error.message.slice(0, 160)}`
              : "PUBLISH_THROW",
        });
        continue;
      }

      if (result.ok && result.published) {
        const rank = demandRanks.get(candidate.productKey ?? "") ?? {
          recommendedRank: null,
          popularRank: null,
        };
        logger.info(
          `publication_priority channel=WP cid=${candidate.productKey ?? "-"} recommended=${publicationPriorityClass(rank) === "RECOMMENDED" ? "YES" : "NO"} class=${publicationPriorityClass(rank)} sources=${demandPriorityReason(rank)} selected=WP skip=-`,
        );
        reserved.push({
          slot: key,
          contentVersionId: candidate.contentVersionId,
          productKey: candidate.productKey,
          externalId: result.externalId,
          url: result.url,
        });
        reservedKeys.add(key);
        placed = true;
        if (kind === "normal" && !stockForNewRelease) normalReserved += 1;
      } else if (result.ok && result.skipped) {
        if (result.reason === "IMAGE_PUBLIC_ELIGIBILITY") {
          publicBlocked.push({
            contentVersionId: candidate.contentVersionId,
            productKey: candidate.productKey,
            reasons: result.gateFailures ?? [result.reason],
          });
        } else {
          otherSkipped.push({
            contentVersionId: candidate.contentVersionId,
            reason: result.reason,
          });
        }
      } else {
        otherSkipped.push({
          contentVersionId: candidate.contentVersionId,
          reason: !result.ok ? result.reason : "UNKNOWN",
        });
      }
    }
  }

  return {
    skipped: false,
    skipReason: null,
    slotsConsidered: slots.map((s) => ({
      date: `${s.year}-${String(s.month).padStart(2, "0")}-${String(s.day).padStart(2, "0")}`,
      hour: s.hour,
    })),
    openSlotsBeforeReserve,
    wpFutureFetched: reservedLoad.wpFutureFetched,
    wpFutureError: reservedLoad.wpFutureError,
    futureInventoryCount,
    futureTargetPosts: runtime.futureTargetPosts,
    futureMinPosts: runtime.futureMinPosts,
    futureReserveBudget: maxPerTick,
    unusedApprovedConsidered: stock.length,
    publicEligibleQueued: queue.length,
    reserved,
    publicBlocked,
    otherSkipped,
  };
}
