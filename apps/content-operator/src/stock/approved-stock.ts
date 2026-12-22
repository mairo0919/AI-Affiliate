/**
 * APPROVED ContentVersion stock helpers (provider-agnostic).
 * Stock = APPROVED versions not yet on WORDPRESS as PUBLISHED/DRAFT/SCHEDULED.
 * Live WP publish/future product CIDs are also treated as articled (DB may lag WP).
 */

import type { AppConfig } from "@ai-affiliate/config";
import type { DatabaseClient } from "@ai-affiliate/database";
import { normalizeProductKey } from "../daily-ops/blog-product-exclusion.js";
import {
  evaluateImagesForWordPressPublication,
  type ImagePublicationEvaluation,
} from "../publication/image-publication-eligibility.js";
import { parseArticleImages } from "../generation/article-images.js";
import { WP_SEO_META_KEYS } from "../wordpress/wordpress-seo-attach.js";

export type ApprovedStockRow = {
  contentVersionId: string;
  contentId: string;
  title: string;
  productKey: string | null;
  providerHint: string | null;
  updatedAt: Date;
  hasWordPressTarget: boolean;
  publicEligible: boolean;
  publicBlockReasons: string[];
  /** "RECOMMENDED" / "NEW_RELEASE" when written for that daily slot. */
  publicationRole: string | null;
  /** JST day (YYYY-MM-DD) whose daily slot (recommended or new-release) this version was written for. */
  recommendedForDay: string | null;
};

export const RECOMMENDED_PUBLICATION_ROLE = "RECOMMENDED";
export const NEW_RELEASE_PUBLICATION_ROLE = "NEW_RELEASE";
/** Roles written on the day they post, for one fixed hour of that day. */
export const DAILY_SLOT_ROLES: readonly string[] = [RECOMMENDED_PUBLICATION_ROLE, NEW_RELEASE_PUBLICATION_ROLE];

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** Full regenerations allowed after review rejection before the cid waits out a cooldown. */
export const MAX_REVISION_REQUIRED_GENERATIONS = 2;
/** After the rejection cap, the cid is tried again once its latest rejection is this old. */
export const REVISION_REQUIRED_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;
/** A version still REVIEWING after this long was abandoned mid-review (crash, LLM stop). */
export const STALE_REVIEWING_MS = 6 * 60 * 60 * 1000;

/**
 * APPROVED always blocks another full generation; REVIEWING blocks until it goes stale.
 * REVISION_REQUIRED blocks only after the cap, and only until the cooldown passes, so a
 * work that keeps failing is retried later instead of being dropped for good.
 * Versions without a date are treated as recent.
 */
export function productKeysBlockedByExistingVersions(
  versions: Array<{ status: string; structuredContent: unknown; createdAt?: Date; updatedAt?: Date }>,
  now: Date = new Date(),
): Set<string> {
  const keys = new Set<string>();
  const revisions = new Map<string, { count: number; latest: number }>();
  const ageMs = (date: Date | undefined) => (date ? now.getTime() - date.getTime() : 0);
  for (const version of versions) {
    const key = extractProductKeyFromStructured(version.structuredContent);
    if (!key) continue;
    if (version.status === "APPROVED") {
      keys.add(key);
      continue;
    }
    if (version.status === "REVIEWING") {
      if (ageMs(version.updatedAt ?? version.createdAt) < STALE_REVIEWING_MS) keys.add(key);
      continue;
    }
    if (version.status === "REVISION_REQUIRED") {
      const prev = revisions.get(key) ?? { count: 0, latest: Number.POSITIVE_INFINITY };
      revisions.set(key, {
        count: prev.count + 1,
        latest: Math.min(prev.latest, ageMs(version.createdAt)),
      });
    }
  }
  for (const [key, { count, latest }] of revisions) {
    if (count >= MAX_REVISION_REQUIRED_GENERATIONS && latest < REVISION_REQUIRED_COOLDOWN_MS) {
      keys.add(key);
    }
  }
  return keys;
}

export function extractProductKeyFromStructured(structured: unknown): string | null {
  const sc = asRecord(structured);
  const raw =
    (typeof sc.productCanonicalId === "string" && sc.productCanonicalId) ||
    (typeof sc.canonicalId === "string" && sc.canonicalId) ||
    (typeof sc.externalId === "string" && sc.externalId) ||
    null;
  return normalizeProductKey(raw);
}

export function extractProviderHint(structured: unknown): string | null {
  const sc = asRecord(structured);
  if (typeof sc.providerKey === "string" && sc.providerKey.trim()) return sc.providerKey.trim();
  if (typeof sc.affiliateProvider === "string" && sc.affiliateProvider.trim()) {
    return sc.affiliateProvider.trim();
  }
  if (typeof sc.sourceProvider === "string" && sc.sourceProvider.trim()) {
    return sc.sourceProvider.trim();
  }
  return null;
}

export function evaluatePublicEligibilityFromStructured(structured: unknown): {
  eligible: boolean;
  evaluation: ImagePublicationEvaluation;
} {
  const images = parseArticleImages(asRecord(structured).images);
  const evaluation = evaluateImagesForWordPressPublication({
    images,
    mode: "publish",
  });
  return { eligible: evaluation.pass, evaluation };
}

/** Published, drafted, or scheduled WordPress targets are not free stock. */
export function wordpressTargetBlocksReuse(
  targets: readonly { status: string; publishedExternalId?: string | null }[],
): boolean {
  return targets.some((target) => Boolean(target.publishedExternalId) || target.status === "SCHEDULED");
}

/**
 * List APPROVED versions. Optionally only unused stock (no WP draft/publish/schedule).
 */
export async function listApprovedStock(
  prisma: DatabaseClient["prisma"],
  options?: { unusedOnly?: boolean; limit?: number },
): Promise<ApprovedStockRow[]> {
  const limit = Math.max(1, Math.min(options?.limit ?? 200, 500));
  // Used versions stay APPROVED, so they are excluded in the query; filtered after `take`, the oldest
  // used ones filled the window and new stock was never seen (2026-12-22 new-release article).
  const versions = await prisma.contentVersion.findMany({
    where: {
      status: "APPROVED",
      ...(options?.unusedOnly
        ? {
            publicationTargets: {
              none: {
                platform: "WORDPRESS",
                status: { in: ["PUBLISHED", "DRAFT", "SCHEDULED", "AWAITING_APPROVAL"] },
                OR: [{ publishedExternalId: { not: null } }, { status: "SCHEDULED" }],
              },
            },
          }
        : {}),
    },
    orderBy: { updatedAt: "asc" },
    take: limit,
    select: {
      id: true,
      contentId: true,
      title: true,
      structuredContent: true,
      updatedAt: true,
    },
  });

  const rows: ApprovedStockRow[] = [];
  for (const v of versions) {
    const targets = await prisma.publicationTarget.findMany({
      where: {
        contentVersionId: v.id,
        platform: "WORDPRESS",
        status: { in: ["PUBLISHED", "DRAFT", "SCHEDULED", "AWAITING_APPROVAL"] },
      },
      select: { id: true, status: true, publishedExternalId: true },
      take: 5,
    });
    const hasWordPressTarget = wordpressTargetBlocksReuse(targets);
    if (options?.unusedOnly && hasWordPressTarget) continue;

    const pub = evaluatePublicEligibilityFromStructured(v.structuredContent);
    rows.push({
      contentVersionId: v.id,
      contentId: v.contentId,
      title: v.title,
      productKey: extractProductKeyFromStructured(v.structuredContent),
      providerHint: extractProviderHint(v.structuredContent),
      updatedAt: v.updatedAt,
      hasWordPressTarget,
      publicEligible: pub.eligible,
      publicBlockReasons: pub.eligible ? [] : pub.evaluation.failureCodes,
      ...readPublicationRole(v.structuredContent),
    });
  }
  return rows;
}

export function readPublicationRole(structured: unknown): {
  publicationRole: string | null;
  recommendedForDay: string | null;
} {
  const sc = asRecord(structured);
  return {
    publicationRole: typeof sc.publicationRole === "string" ? sc.publicationRole : null,
    recommendedForDay: typeof sc.recommendedForDay === "string" ? sc.recommendedForDay : null,
  };
}

/** A daily-slot version stays reserved for its own day; after that day it is ordinary stock. */
export function isHeldForDailySlot(
  row: Pick<ApprovedStockRow, "publicationRole" | "recommendedForDay">,
  todayJst: string,
): boolean {
  return (
    row.publicationRole != null &&
    DAILY_SLOT_ROLES.includes(row.publicationRole) &&
    row.recommendedForDay != null &&
    row.recommendedForDay >= todayJst
  );
}

/**
 * Product keys that already have a WordPress post (published, draft or future) through any version.
 * An APPROVED re-generation of such a product can never be scheduled (duplicate gate), so it is not stock.
 */
export async function loadWordPressPostedProductKeys(
  prisma: DatabaseClient["prisma"],
): Promise<Set<string>> {
  const targets = await prisma.publicationTarget.findMany({
    where: {
      platform: "WORDPRESS",
      status: { in: ["PUBLISHED", "DRAFT", "SCHEDULED"] },
      publishedExternalId: { not: null },
    },
    select: { platformMetadata: true },
    take: 2000,
  });
  const keys = new Set<string>();
  for (const t of targets) {
    const meta = asRecord(t.platformMetadata);
    const raw =
      (typeof meta.productCanonicalId === "string" && meta.productCanonicalId) ||
      (typeof meta.canonicalId === "string" && meta.canonicalId) ||
      (typeof meta.productKey === "string" && meta.productKey) ||
      null;
    const key = normalizeProductKey(raw);
    if (key) keys.add(key);
  }
  return keys;
}

/** Unused stock that the slot scheduler could actually place in a normal slot today. */
export async function listUsableNormalStock(
  prisma: DatabaseClient["prisma"],
  todayJst: string,
): Promise<ApprovedStockRow[]> {
  const [rows, posted] = await Promise.all([
    listApprovedStock(prisma, { unusedOnly: true, limit: 500 }),
    loadWordPressPostedProductKeys(prisma),
  ]);
  return rows.filter(
    (row) =>
      row.publicEligible &&
      !(row.productKey && posted.has(row.productKey)) &&
      !isHeldForDailySlot(row, todayJst),
  );
}

export async function countUnusedApprovedStock(
  prisma: DatabaseClient["prisma"],
): Promise<number> {
  const rows = await listApprovedStock(prisma, { unusedOnly: true, limit: 500 });
  return rows.length;
}

/**
 * Product keys already used by draft/published/future/APPROVED stock for normal articles.
 * When `config` is provided, also unions live WordPress publish+future CIDs so Railway DB
 * drift cannot re-article products already on production WP.
 */
export async function loadArticledProductKeys(
  prisma: DatabaseClient["prisma"],
  options?: { config?: AppConfig },
): Promise<Set<string>> {
  const keys = new Set<string>();

  const blogTargets = await prisma.publicationTarget.findMany({
    where: {
      platform: { in: ["WORDPRESS", "BLOGGER"] },
      status: { in: ["PUBLISHED", "DRAFT", "SCHEDULED", "AWAITING_APPROVAL"] },
    },
    select: { platformMetadata: true, contentVersionId: true },
    take: 1000,
  });
  for (const t of blogTargets) {
    const meta = asRecord(t.platformMetadata);
    const raw =
      (typeof meta.productCanonicalId === "string" && meta.productCanonicalId) ||
      (typeof meta.canonicalId === "string" && meta.canonicalId) ||
      (typeof meta.productKey === "string" && meta.productKey) ||
      null;
    const k = normalizeProductKey(raw);
    if (k) keys.add(k);
  }

  const versions = await prisma.contentVersion.findMany({
    where: { status: { in: ["APPROVED", "REVIEWING", "REVISION_REQUIRED"] } },
    select: { status: true, structuredContent: true, createdAt: true, updatedAt: true },
    orderBy: { createdAt: "desc" },
    take: 2000,
  });
  for (const key of productKeysBlockedByExistingVersions(versions)) keys.add(key);

  // Also mark ResearchItems that already have GeneratedContent / ContentCandidate linkage
  // via externalId when present on structured content is covered above; Research externalIds
  // that map to WP live posts are covered by WP fetch below.

  if (options?.config) {
    const live = await loadWordPressLiveProductKeys(options.config);
    for (const k of live.keys) keys.add(k);
  }

  return keys;
}

/**
 * Read product CIDs from live WP publish + future posts (meta + content heuristics).
 * Does not mutate WP. Used so existing 32+17 posts block duplicate generation.
 */
export async function loadWordPressLiveProductKeys(config: AppConfig): Promise<{
  keys: Set<string>;
  publishFetched: number;
  futureFetched: number;
  error: string | null;
}> {
  const keys = new Set<string>();
  const base = config.wordpressBaseUrl?.replace(/\/$/, "");
  const user = config.wordpressUsername;
  const pass = config.wordpressApplicationPassword;
  if (!base || !user || !pass || !config.wordpressAllowExternalRequests) {
    return { keys, publishFetched: 0, futureFetched: 0, error: null };
  }
  const auth = Buffer.from(`${user}:${pass}`).toString("base64");
  let publishFetched = 0;
  let futureFetched = 0;
  try {
    for (const status of ["publish", "future"] as const) {
      let page = 1;
      while (page <= 20) {
        const url = `${base}/wp-json/wp/v2/posts?status=${status}&per_page=100&page=${page}&context=edit&_fields=id,slug,content,meta`;
        const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
        if (!res.ok) {
          return {
            keys,
            publishFetched,
            futureFetched,
            error: `wp_${status}_http_${res.status}`,
          };
        }
        const rows = (await res.json()) as Array<{
          id?: number;
          slug?: string;
          content?: { raw?: string; rendered?: string };
          meta?: Record<string, unknown>;
        }>;
        if (!Array.isArray(rows) || rows.length === 0) break;
        for (const row of rows) {
          if (status === "publish") publishFetched += 1;
          else futureFetched += 1;
          const meta = asRecord(row.meta);
          const fromMetaRaw =
            meta[WP_SEO_META_KEYS.productCid] ??
            meta.productCanonicalId ??
            meta.canonicalId ??
            null;
          const fromMeta = typeof fromMetaRaw === "string" ? fromMetaRaw : null;
          const kMeta = normalizeProductKey(fromMeta);
          if (kMeta) keys.add(kMeta);

          const body = `${row.content?.raw ?? ""}\n${row.content?.rendered ?? ""}\n${row.slug ?? ""}`;
          for (const m of body.matchAll(
            /(?:content\/\?id=|[?&]id=|cid=)([a-z0-9][a-z0-9_-]{3,40})/gi,
          )) {
            const k = normalizeProductKey(m[1] ?? "");
            if (k) keys.add(k);
          }
        }
        const totalPages = Number(res.headers.get("x-wp-totalpages") || "1");
        if (page >= totalPages || rows.length < 100) break;
        page += 1;
      }
    }
    return { keys, publishFetched, futureFetched, error: null };
  } catch (e) {
    return {
      keys,
      publishFetched,
      futureFetched,
      error: e instanceof Error ? e.message.slice(0, 160) : String(e).slice(0, 160),
    };
  }
}

/**
 * Approved daily-slot works (recommended, new-release) for today or later, keyed by product key.
 * X uses this so its daily slots carry the same works as WordPress.
 */
export async function loadDailySlotWorksByProductKey(
  prisma: DatabaseClient["prisma"],
  todayJst: string,
): Promise<Map<string, { day: string; role: string }>> {
  const versions = await prisma.contentVersion.findMany({
    where: {
      status: "APPROVED",
      OR: DAILY_SLOT_ROLES.map((role) => ({
        structuredContent: { path: ["publicationRole"], equals: role },
      })),
    },
    select: { structuredContent: true },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const out = new Map<string, { day: string; role: string }>();
  for (const v of versions) {
    const role = readPublicationRole(v.structuredContent);
    const key = extractProductKeyFromStructured(v.structuredContent);
    if (key && role.publicationRole && role.recommendedForDay && role.recommendedForDay >= todayJst && !out.has(key)) {
      out.set(key, { day: role.recommendedForDay, role: role.publicationRole });
    }
  }
  return out;
}
