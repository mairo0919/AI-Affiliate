/**
 * Shared WordPress publication path — reusable by live CLI, batch runner, and future scheduler.
 * No LLM. Builds HTML from ContentVersion structuredContent via formatBloggerHtml + sanitize.
 */
import type { AppConfig } from "@ai-affiliate/config";
import type {
  DatabaseClient,
  LifecycleRepository,
  PublicationRecord,
} from "@ai-affiliate/database";
import type { PublisherAdapter } from "../adapters/types.js";
import { bindLlmExecutionStore } from "../adapters/llm/llm-execution-binding.js";
import { createPrismaLlmRunStore } from "../adapters/llm/llm-execution-prisma-store.js";
import { linkSafetyRuns, readLlmSafety } from "../adapters/llm/wp-article-safety.js";
import {
  createWordPressPublisherFromConfig,
  wordpressCredentialsPresent,
} from "../adapters/publisher/wordpress-api-publisher.js";
import { resolvePublicationOffer } from "../publication/offer-resolution.js";
import {
  buildKnownPublication,
  checkDuplicatePublication,
} from "../daily-blog/duplicate-gate.js";
import { evaluatePublishGate } from "../daily-blog/publish-gate.js";
import {
  buildWordPressSeoAttach,
  OTONASELECT_PRODUCTION_ORIGIN,
  type WordPressSeoAttach,
} from "./wordpress-seo-attach.js";
import {
  deriveWordPressTaxonomyFromEvidence,
  type EvidenceTaxonomyLabel,
} from "./evidence-taxonomy.js";
import {
  ADULT_TAXONOMY_DICTIONARY,
} from "./adult-taxonomy-dictionary.js";
import { adultTagStableSlug } from "./adult-taxonomy.js";
import {
  evidenceFromStructuredContent,
  evaluatePublicationMetadataQuality,
  generatePublicationMetadata,
  isGenericCidGuideTitle,
  type PublicationMetadata,
} from "./publication-metadata.js";
import { createLLMProvider } from "../adapters/llm/create-llm-provider.js";
import { preserveSeoSearchIntentFields } from "../article-pattern/seo-search-intent.js";
import { resolveWordPressPostDates } from "./wordpress-datetime.js";
import type { ArticleImage } from "../generation/article-images.js";
import { parseArticleImages, selectArticleImages } from "../generation/article-images.js";
import { sampleMovieUrlFromRaw } from "../providers/fanza/fanza-mapper.js";
import { dropDmmPlaceholderImages } from "../providers/fanza/dmm-image-placeholder.js";
import { formatBloggerHtml } from "../generation/blogger-formatter.js";
import {
  resolveArticleImagesByExternalIds,
  resolveImagesForContentVersion,
} from "../generation/resolve-article-images.js";
import {
  assertPublicBodyClean,
  sanitizePublicBody,
} from "../publication/public-body-sanitizer.js";
import {
  evaluateImagesForWordPressPublication,
} from "../publication/image-publication-eligibility.js";
import { FANZA_PROVIDER_KEY } from "../publication/provider-registry-meta.js";
import type { WordPressApiPublisher } from "../adapters/publisher/wordpress-api-publisher.js";

export type WordPressStoredArticle = {
  title?: string;
  lead?: string;
  summary?: string;
  sections?: Array<{ heading?: string | null; paragraphs?: string[]; lists?: string[] }>;
  cta?: { label?: string; url?: string | null };
  seoTitle?: string;
  metaDescription?: string;
};

export interface WordPressPublishPathDeps {
  config: AppConfig;
  lifecycle: LifecycleRepository;
  /** Inject for tests; default from config. */
  publisher?: PublisherAdapter;
  /** Prisma subset used for version lookup + duplicate queries + evidence tags */
  prisma: {
    contentVersion: {
      findUnique: (args: {
        where: { id: string };
      }) => Promise<{
        id: string;
        contentId: string;
        title: string;
        summary: string | null;
        body: string;
        status: string;
        structuredContent: unknown;
      } | null>;
    };
    publicationTarget: {
      findMany: (args: {
        where: Record<string, unknown>;
        take?: number;
      }) => Promise<
        Array<{
          id: string;
          contentVersionId: string;
          status: string;
          publishedExternalId: string | null;
          publishedUrl: string | null;
          publishedAt: Date | null;
          platformMetadata: unknown;
        }>
      >;
    };
  };
}

export interface WordPressPublishOneInput {
  contentVersionId: string;
  canonicalId?: string | null;
  /** Prefer product FANZA cid for image resolution (distinct from duplicate-gate keys). */
  productCanonicalId?: string | null;
  ctaUrl?: string | null;
  /** publish | draft | future — future requires scheduledAt and PUBLIC image gate */
  mode?: "publish" | "draft" | "future";
  /**
   * Absolute Instant for WordPress dates.
   * - mode=future (or publish with future Instant): WP status=future
   * - mode=publish with past Instant: backdated publish (initial boost)
   */
  scheduledAt?: Date;
  /** Override dry-run (no external call, no DB write of PUBLISHED when true) */
  dryRun?: boolean;
  route?: string;
  idempotencyKey?: string;
  /** Merged into PublicationTarget.platformMetadata (daily ops mix keys, etc.). */
  platformMetadata?: Record<string, unknown>;
  /**
   * When a WORDPRESS DRAFT or SCHEDULED already exists for this contentVersion,
   * rebuild HTML and PATCH the same post (promote scheduled → publish allowed).
   * Never creates a new post for a different WP id.
   */
  updateExistingDraft?: boolean;
}

export type WordPressPublishOneResult =
  | {
      ok: true;
      published: true;
      skipped: false;
      contentVersionId: string;
      contentId: string;
      canonicalId: string | null;
      publicationTargetId: string;
      publicationRecordId: string;
      externalId: string;
      url: string;
      status: string;
      publishedAt: string;
      duplicate: false;
      dryRun: false;
    }
  | {
      ok: true;
      published: false;
      skipped: true;
      reason: string;
      contentVersionId: string;
      contentId?: string;
      priorExternalId?: string | null;
      priorTargetId?: string | null;
      gateFailures?: string[];
      duplicate: boolean;
      dryRun?: boolean;
    }
  | {
      ok: false;
      published: false;
      skipped: false;
      reason: string;
      contentVersionId: string;
      error?: string;
    };

function resolveCanonicalId(
  structured: Record<string, unknown>,
  explicit?: string | null,
): string | null {
  if (explicit?.trim()) return explicit.trim().toLowerCase();
  for (const key of ["canonicalId", "cid", "externalProductId"]) {
    const v = structured[key];
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
  }
  const article = structured.article as Record<string, unknown> | undefined;
  if (article) {
    for (const key of ["canonicalId", "cid"]) {
      const v = article[key];
      if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
    }
  }
  return null;
}

function looksLikeProductExternalId(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (!v || v.length < 4 || v.length > 32) return false;
  if (v.includes("-") && /c[a-z0-9]{20,}/.test(v)) return false;
  if (/^ofje-density|^tmp-|^test-/.test(v)) return false;
  return /^[a-z][a-z0-9]{2,31}$/.test(v);
}

function resolveProductCanonicalId(input: {
  structured: Record<string, unknown>;
  explicit?: string | null;
  fallbackCanonicalId?: string | null;
  platformMetadata?: unknown;
}): string | null {
  if (input.explicit?.trim() && looksLikeProductExternalId(input.explicit)) {
    return input.explicit.trim().toLowerCase();
  }
  for (const key of ["productCanonicalId", "canonicalId", "cid", "externalProductId"]) {
    const v = input.structured[key];
    if (typeof v === "string" && looksLikeProductExternalId(v)) {
      return v.trim().toLowerCase();
    }
  }
  const meta =
    input.platformMetadata &&
    typeof input.platformMetadata === "object" &&
    !Array.isArray(input.platformMetadata)
      ? (input.platformMetadata as Record<string, unknown>)
      : null;
  if (meta) {
    for (const key of ["productCanonicalId", "canonicalId", "cid"]) {
      const v = meta[key];
      if (typeof v === "string" && looksLikeProductExternalId(v)) {
        return v.trim().toLowerCase();
      }
    }
  }
  if (input.fallbackCanonicalId && looksLikeProductExternalId(input.fallbackCanonicalId)) {
    return input.fallbackCanonicalId.trim().toLowerCase();
  }
  return null;
}

async function resolveImagesForWordPressPublish(input: {
  deps: WordPressPublishPathDeps;
  contentVersionId: string;
  structured: Record<string, unknown>;
  productCanonicalId: string | null;
  persistResolved: boolean;
}): Promise<{
  imagesForEval: ArticleImage[];
  structuredWithImages: Record<string, unknown>;
  imageRefreshMeta: Record<string, unknown> & { notes: string[] };
}> {
  const notes: string[] = [];
  const stored = parseArticleImages(input.structured.images);
  let images = stored;
  let source: string = stored.length > 0 ? "structured" : "empty";

  // Re-select stored images so underscore CIDs / size variants collapse to max official URL.
  if (images.length > 0) {
    const reselected = selectArticleImages({
      researchImages: images.map((img, idx) => ({
        id: img.researchImageId ?? `structured-${idx}`,
        imageType: img.imageType,
        sourceUrl: img.sourceUrl,
        usageStatus: img.usageStatus,
      })),
      options: { allowRequiresConfirmationForDisplay: true },
    });
    if (reselected.length > 0 && reselected.length < images.length) {
      notes.push(`image_variant_collapse_${images.length}_to_${reselected.length}`);
      images = reselected;
      source = "structured_reselected";
    } else if (reselected.length > 0) {
      const changed = reselected.some((img, i) => img.sourceUrl !== images[i]?.sourceUrl);
      if (changed || reselected.length !== images.length) {
        images = reselected;
        source = "structured_reselected";
        notes.push("image_max_variant_reselected");
      }
    }
  }
  if (images.length === 0) {
    try {
      const refreshed = await resolveImagesForContentVersion(
        input.deps.lifecycle,
        input.contentVersionId,
        { refresh: true },
      );
      if (refreshed.images.length > 0) {
        images = refreshed.images;
        source = `resolved:${String(refreshed.source)}`;
        notes.push(`image_refresh_from_topic_or_structured=${images.length}`);
      }
    } catch {
      notes.push("image_refresh_topic_lookup_failed");
    }
  }

  if (images.length === 0 && input.productCanonicalId) {
    try {
      const byCid = await resolveArticleImagesByExternalIds(
        input.deps.lifecycle,
        [input.productCanonicalId],
      );
      if (byCid.images.length > 0) {
        images = byCid.images;
        source = "resolved:productCanonicalId";
        notes.push(`image_refresh_from_productCanonicalId=${images.length}`);
      }
    } catch {
      notes.push("image_refresh_productCanonicalId_failed");
    }
  }

  const structuredWithImages: Record<string, unknown> = {
    ...input.structured,
    images,
    imageMeta: {
      ...((input.structured.imageMeta as Record<string, unknown> | undefined) ?? {}),
      displayMode: "url_reference",
      researchImageCount: images.length,
      refreshedAtPublish: source !== "structured" && source !== "empty",
      refreshSource: source,
      productCanonicalId: input.productCanonicalId,
    },
  };

  if (
    input.persistResolved &&
    images.length > 0 &&
    stored.length === 0 &&
    typeof input.deps.lifecycle.updateContentVersionStructuredContent === "function"
  ) {
    await input.deps.lifecycle.updateContentVersionStructuredContent(
      input.contentVersionId,
      structuredWithImages,
    );
    notes.push("persisted_structuredContent.images_for_draft_preview");
  }

  return {
    imagesForEval: images,
    structuredWithImages,
    imageRefreshMeta: { source, count: images.length, notes },
  };
}

export function buildWordPressHtmlFromVersion(input: {
  title: string;
  summary: string | null;
  structuredContent: unknown;
  ctaUrl: string;
  workTitle?: string | null;
  sampleMovieUrl?: string | null;
}): {
  title: string;
  lead: string;
  excerpt: string;
  html: string;
  article: WordPressStoredArticle;
} {
  const structured = (input.structuredContent ?? {}) as Record<string, unknown>;
  const article = (structured.article ?? {}) as WordPressStoredArticle;
  const images = Array.isArray(structured.images)
    ? (structured.images as ArticleImage[])
    : undefined;
  const title = article.title || input.title || "";
  // Legacy-only lead. New writes must not invent lead from summary.
  const legacyLead =
    typeof article.lead === "string" && article.lead.trim() ? article.lead.trim() : "";
  const sections = (article.sections ?? []).map((s) => ({
    heading: s.heading ?? null,
    paragraphs: s.paragraphs ?? [],
    lists: s.lists ?? [],
  }));
  const bodyParas = sections.flatMap((s) => s.paragraphs ?? []).filter((p) => p.trim());
  if (!title || bodyParas.length === 0) {
    throw new Error("stored article incomplete for WordPress publish");
  }
  const html = formatBloggerHtml({
    title,
    lead: legacyLead || null,
    sections,
    cta: {
      label: article.cta?.label || "商品ページを見る",
      url: article.cta?.url || input.ctaUrl,
    },
    workTitle: input.workTitle,
    images,
    sampleMovieUrl: input.sampleMovieUrl,
  });
  const excerpt = bodyParas.find((p) => p.trim().length >= 28) ?? article.summary ?? input.summary ?? bodyParas[0] ?? "";
  return { title, lead: legacyLead, excerpt, html, article };
}

/**
 * The body a post of this version gets today: same image eligibility, formatter, and
 * sanitizer as a new publish. Used to bring older posts onto the current layout.
 */
export async function renderCurrentWordPressBody(input: {
  deps: WordPressPublishPathDeps;
  version: { id: string; title: string; summary: string | null; structuredContent: unknown };
  productCanonicalId: string | null;
  ctaUrl: string;
  workTitle: string | null;
}): Promise<{ ok: true; html: string } | { ok: false; reason: string }> {
  const structured = (input.version.structuredContent ?? {}) as Record<string, unknown>;
  const { imagesForEval, structuredWithImages } = await resolveImagesForWordPressPublish({
    deps: input.deps,
    contentVersionId: input.version.id,
    structured,
    productCanonicalId: input.productCanonicalId,
    persistResolved: false,
  });
  const imageEval = evaluateImagesForWordPressPublication({ images: imagesForEval, mode: "publish" });
  if (!imageEval.pass) return { ok: false, reason: `IMAGE_PUBLIC_ELIGIBILITY:${imageEval.failureCodes.join(",")}` };
  const article = (structuredWithImages.article ?? {}) as WordPressStoredArticle;
  let built: ReturnType<typeof buildWordPressHtmlFromVersion>;
  try {
    built = buildWordPressHtmlFromVersion({
      title: input.version.title,
      summary: input.version.summary,
      structuredContent: {
        ...structuredWithImages,
        images: imageEval.imagesForHtml,
        article: { ...article, cta: { label: article.cta?.label || "詳細を確認", url: input.ctaUrl } },
      },
      ctaUrl: input.ctaUrl,
      workTitle: input.workTitle,
    });
  } catch (e) {
    return { ok: false, reason: `FORMATTER_FAIL:${e instanceof Error ? e.message : String(e)}` };
  }
  assertPublicBodyClean(built.html);
  return { ok: true, html: sanitizePublicBody(built.html).body };
}

export function createDefaultWordPressPublisher(config: AppConfig): PublisherAdapter {
  return createWordPressPublisherFromConfig({
    wordpressMode: config.wordpressMode,
    wordpressAllowExternalRequests: config.wordpressAllowExternalRequests,
    wordpressAllowDirectPublish: config.wordpressAllowDirectPublish,
    wordpressDefaultPublishMode: config.wordpressDefaultPublishMode,
    wordpressBaseUrl: config.wordpressBaseUrl,
    wordpressUsername: config.wordpressUsername,
    wordpressApplicationPassword: config.wordpressApplicationPassword,
    wordpressApiNamespace: config.wordpressApiNamespace,
  });
}

/**
 * Resolve WordPress publish mode for CLI / callers.
 * Priority: explicit → defaultPublishMode → draft.
 * Never promote to publish solely because a live confirm flag is set.
 */
export function resolveWordPressPublishMode(input: {
  explicitMode?: "publish" | "draft" | null;
  defaultPublishMode?: string | null;
}): "publish" | "draft" {
  if (input.explicitMode === "publish" || input.explicitMode === "draft") {
    return input.explicitMode;
  }
  const fallback = (input.defaultPublishMode ?? "").trim().toLowerCase();
  if (fallback === "publish" || fallback === "draft") {
    return fallback;
  }
  return "draft";
}

/**
 * Live CLI may only send status=publish when all three are true:
 * - WORDPRESS_PUBLISH_MODE=publish (explicit)
 * - WORDPRESS_ALLOW_DIRECT_PUBLISH=true
 * - WORDPRESS_LIVE_CONFIRM=1
 */
export function assertWordPressLivePublishAllowed(input: {
  mode: "publish" | "draft";
  explicitPublishMode: boolean;
  allowDirectPublish: boolean;
  liveConfirm: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (input.mode === "draft") {
    return { ok: true };
  }
  if (!input.explicitPublishMode) {
    return {
      ok: false,
      reason: "WORDPRESS_PUBLISH_REQUIRES_EXPLICIT_MODE",
    };
  }
  if (!input.allowDirectPublish) {
    return {
      ok: false,
      reason: "WORDPRESS_PUBLISH_REQUIRES_ALLOW_DIRECT",
    };
  }
  if (!input.liveConfirm) {
    return {
      ok: false,
      reason: "WORDPRESS_PUBLISH_REQUIRES_LIVE_CONFIRM",
    };
  }
  return { ok: true };
}

/**
 * Publish one APPROVED ContentVersion to WordPress.
 * Idempotent: same contentVersionId already PUBLISHED/DRAFT on WORDPRESS → skip.
 * Non-APPROVED versions are rejected with CONTENT_VERSION_NOT_APPROVED.
 */
export async function publishContentVersionToWordPress(
  deps: WordPressPublishPathDeps,
  input: WordPressPublishOneInput,
): Promise<WordPressPublishOneResult> {
  const version = await deps.prisma.contentVersion.findUnique({
    where: { id: input.contentVersionId },
  });
  if (!version) {
    return {
      ok: false,
      published: false,
      skipped: false,
      reason: "CONTENT_VERSION_MISSING",
      contentVersionId: input.contentVersionId,
    };
  }

  if (version.status !== "APPROVED") {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "CONTENT_VERSION_NOT_APPROVED",
      contentVersionId: version.id,
      contentId: version.contentId,
      duplicate: false,
    };
  }

  const structured = (version.structuredContent ?? {}) as Record<string, unknown>;
  const canonicalId = resolveCanonicalId(structured, input.canonicalId);

  const existing = await deps.prisma.publicationTarget.findMany({
    where: {
      platform: "WORDPRESS",
      status: { in: ["PUBLISHED", "DRAFT", "SCHEDULED"] },
      OR: [
        { contentVersionId: version.id },
        ...(canonicalId
          ? [{ publishedExternalId: { not: null } }]
          : []),
      ],
    },
    take: 50,
  });

  const sameVersion = existing.find(
    (t) =>
      t.contentVersionId === version.id &&
      Boolean(t.publishedExternalId) &&
      (t.status === "PUBLISHED" || t.status === "DRAFT" || t.status === "SCHEDULED"),
  );
  const sameProduct =
    !sameVersion &&
    Boolean(input.updateExistingDraft) &&
    Boolean(canonicalId)
      ? existing.find((t) => {
          if (!t.publishedExternalId) return false;
          if (t.status !== "PUBLISHED" && t.status !== "DRAFT" && t.status !== "SCHEDULED") {
            return false;
          }
          const meta = (t.platformMetadata ?? {}) as Record<string, unknown>;
          const key = String(
            meta.productCanonicalId ?? meta.productKey ?? meta.canonicalId ?? "",
          )
            .trim()
            .toLowerCase();
          return Boolean(key) && Boolean(canonicalId) && key === canonicalId!.toLowerCase();
        })
      : undefined;
  const existingTarget = sameVersion ?? sameProduct;
  const updatingExistingDraft =
    Boolean(input.updateExistingDraft) &&
    Boolean(existingTarget) &&
    (existingTarget!.status === "DRAFT" ||
      existingTarget!.status === "SCHEDULED" ||
      existingTarget!.status === "PUBLISHED") &&
    Boolean(existingTarget!.publishedExternalId);

  if (sameVersion && (sameVersion.status === "PUBLISHED" || !updatingExistingDraft)) {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "DUPLICATE_CONTENT_VERSION",
      contentVersionId: version.id,
      contentId: version.contentId,
      priorExternalId: sameVersion.publishedExternalId,
      priorTargetId: sameVersion.id,
      duplicate: true,
    };
  }

  // Protect inventory posts 43/46: never retarget unrelated ContentVersions onto them.
  // Future promotion of the *same* linked ContentVersion is allowed.
  {
    const protectedIds = new Set([43, 46]);
    const extNum = existingTarget?.publishedExternalId
      ? Number(existingTarget.publishedExternalId)
      : NaN;
    if (
      Number.isFinite(extNum) &&
      protectedIds.has(extNum) &&
      updatingExistingDraft &&
      existingTarget &&
      existingTarget.contentVersionId !== version.id
    ) {
      return {
        ok: true,
        published: false,
        skipped: true,
        reason: "PROTECTED_WORDPRESS_POST",
        contentVersionId: version.id,
        contentId: version.contentId,
        priorExternalId: existingTarget.publishedExternalId,
        priorTargetId: existingTarget.id,
        duplicate: true,
      };
    }
  }

  const known = existing
    .filter((t) => {
      if (t.contentVersionId === version.id) return true;
      if (!canonicalId) return false;
      const meta = t.platformMetadata as { canonicalId?: string } | null;
      return Boolean(meta?.canonicalId && meta.canonicalId === canonicalId);
    })
    .map((t) =>
      buildKnownPublication({
        cid: (t.platformMetadata as { canonicalId?: string } | null)?.canonicalId ?? null,
        contentVersionId: t.contentVersionId,
        bloggerPostId: t.publishedExternalId,
        status: t.status === "PUBLISHED" || t.status === "DRAFT" ? t.status : "UNKNOWN",
        publishedAt: t.publishedAt?.toISOString() ?? null,
      }),
    );
  if (!updatingExistingDraft) {
    const dup = checkDuplicatePublication(
      { cid: canonicalId, canonicalId },
      known,
    );
    if (dup.duplicate) {
      return {
        ok: true,
        published: false,
        skipped: true,
        reason: `DUPLICATE_${dup.reason ?? "PRODUCT"}`,
        contentVersionId: version.id,
        contentId: version.contentId,
        priorExternalId: dup.prior?.bloggerPostId ?? null,
        priorTargetId: null,
        duplicate: true,
      };
    }
  }

  const productCanonicalId = resolveProductCanonicalId({
    structured,
    explicit: input.productCanonicalId,
    fallbackCanonicalId: canonicalId,
    platformMetadata: existingTarget?.platformMetadata ?? input.platformMetadata,
  });

  const offer = resolvePublicationOffer({
    providerKey: FANZA_PROVIDER_KEY,
    productId: productCanonicalId ?? canonicalId,
    affiliateUrl: input.ctaUrl?.trim() || null,
    canonicalProductUrl: (productCanonicalId ?? canonicalId)
      ? `https://video.dmm.co.jp/av/content/?id=${productCanonicalId ?? canonicalId}`
      : null,
  });
  const productUrl = offer.url;
  const ctaCheck = {
    ok: Boolean(productUrl),
    url: productUrl,
    failureCode: offer.failureCode,
    hasAffiliateIdHint: offer.affiliateLinkReady,
  };

  const mode: "publish" | "draft" | "future" =
    input.mode ??
    (deps.config.wordpressAllowDirectPublish &&
    deps.config.wordpressDefaultPublishMode === "publish"
      ? "publish"
      : "draft");

  // future/publish both require PUBLIC image eligibility (ALLOWED hero).
  const imageMode: "draft" | "publish" =
    mode === "draft" ? "draft" : "publish";

  // Ensure DRAFT can embed RC preview images even when generation left images=[].
  // Does not upgrade usageStatus to ALLOWED. PUBLIC gate stays strict.
  const { imagesForEval, imageRefreshMeta, structuredWithImages } =
    await resolveImagesForWordPressPublish({
      deps,
      contentVersionId: version.id,
      structured,
      productCanonicalId,
      persistResolved: mode === "draft",
    });

  // DMM's "NOW PRINTING" stand-ins never go on the site; a post whose images are all stand-ins
  // waits in stock until DMM puts the real ones up.
  let publicImages = imagesForEval;
  if (imageMode === "publish" && imagesForEval.length > 0) {
    const ready = await dropDmmPlaceholderImages(imagesForEval);
    if (ready.images.length === 0) {
      return {
        ok: true,
        published: false,
        skipped: true,
        reason: "IMAGE_NOT_READY",
        contentVersionId: version.id,
        contentId: version.contentId,
        gateFailures: ["DMM_NOW_PRINTING"],
        duplicate: false,
      };
    }
    publicImages = ready.images;
  }

  const imageEval = evaluateImagesForWordPressPublication({
    images: publicImages,
    mode: imageMode,
  });
  if (!imageEval.pass) {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "IMAGE_PUBLIC_ELIGIBILITY",
      contentVersionId: version.id,
      contentId: version.contentId,
      gateFailures: imageEval.failureCodes,
      duplicate: false,
    };
  }

  const structuredForHtml: Record<string, unknown> = {
    ...structuredWithImages,
    images: imageEval.imagesForHtml,
  };

  // Publication metadata layer (title/SEO/tax) — never rewrites article body sections.
  const evidencePack = await loadEvidencePackForProduct(deps, productCanonicalId);
  const evidence = evidenceFromStructuredContent({
    structured: structuredForHtml,
    versionTitle: version.title,
    evidenceLabels: evidencePack.labels,
    productCanonicalId,
    officialTitle: evidencePack.officialTitle,
    officialDescription: evidencePack.officialDescription,
  });
  let publicationMetadata =
    structuredForHtml.publicationMetadata &&
    typeof structuredForHtml.publicationMetadata === "object"
      ? (structuredForHtml.publicationMetadata as PublicationMetadata)
      : null;
  const existingQuality = publicationMetadata
    ? evaluatePublicationMetadataQuality(publicationMetadata, evidence)
    : null;
  let metadataLlmAttemptedAt =
    typeof structuredForHtml.publicationMetadataLlmAttemptedAt === "string"
      ? structuredForHtml.publicationMetadataLlmAttemptedAt
      : null;
  if (!publicationMetadata || !existingQuality?.pass) {
    if (shouldCallMetadataLlm({ existing: publicationMetadata, existingQuality, metadataLlmAttemptedAt, now: new Date() })) {
      metadataLlmAttemptedAt = new Date().toISOString();
      try {
        const prisma = deps.prisma as unknown as DatabaseClient["prisma"];
        if (typeof prisma.$transaction === "function") {
          bindLlmExecutionStore(createPrismaLlmRunStore(prisma));
        }
        const llm = createLLMProvider(deps.config);
        publicationMetadata = await generatePublicationMetadata({ evidence, llm });
      } catch {
        publicationMetadata = await generatePublicationMetadata({ evidence, llm: null });
      }
    } else {
      publicationMetadata = await generatePublicationMetadata({ evidence, llm: null });
    }
    structuredForHtml.publicationMetadata = publicationMetadata;
    const previousSeo =
      structuredForHtml.seo && typeof structuredForHtml.seo === "object"
        ? (structuredForHtml.seo as Record<string, unknown>)
        : {};
    structuredForHtml.seo = preserveSeoSearchIntentFields(previousSeo, {
      ...previousSeo,
      title: publicationMetadata.seoTitle,
      metaDescription: publicationMetadata.metaDescription,
      categories: publicationMetadata.categories,
      tags: publicationMetadata.tags,
      performers: publicationMetadata.performers,
      seriesName: publicationMetadata.seriesNames[0] ?? null,
      seriesNames: publicationMetadata.seriesNames,
    });
    if (typeof deps.lifecycle.updateContentVersionStructuredContent === "function") {
      await deps.lifecycle.updateContentVersionStructuredContent(version.id, {
        ...structuredWithImages,
        publicationMetadata,
        publicationMetadataLlmAttemptedAt: metadataLlmAttemptedAt,
        seo: structuredForHtml.seo,
      });
    }
  }

  if (
    (mode === "future" || mode === "publish") &&
    publicationMetadata &&
    !publicationMetadata.quality.pass
  ) {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "PUBLICATION_METADATA_QUALITY",
      contentVersionId: version.id,
      contentId: version.contentId,
      gateFailures: publicationMetadata.quality.failures,
      duplicate: false,
    };
  }

  // Prefer article CTA; fall back to validated product URL; never invent affiliate.
  let built: ReturnType<typeof buildWordPressHtmlFromVersion>;
  try {
    built = buildWordPressHtmlFromVersion({
      title: version.title,
      summary: version.summary,
      structuredContent: structuredForHtml,
      ctaUrl: ctaCheck.url ?? productUrl ?? "",
      workTitle: evidencePack.officialTitle,
      sampleMovieUrl: evidencePack.sampleMovieUrl,
    });
  } catch (e) {
    return {
      ok: false,
      published: false,
      skipped: false,
      reason: "FORMATTER_FAIL",
      contentVersionId: version.id,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  // WP post_title / H1: ContentVersion semantic title is SSOT.
  // Publication metadata may carry SEO/tax only — never overwrite with a regenerated title.
  const articleTitleRaw =
    structuredForHtml.article &&
    typeof structuredForHtml.article === "object" &&
    typeof (structuredForHtml.article as { title?: unknown }).title === "string"
      ? String((structuredForHtml.article as { title: string }).title).trim()
      : "";
  const versionTitleRaw =
    typeof version.title === "string" ? version.title.trim() : "";
  const canonicalWpTitle =
    (versionTitleRaw.length >= 2 && !isGenericCidGuideTitle(versionTitleRaw)
      ? versionTitleRaw
      : "") ||
    (articleTitleRaw.length >= 2 && !isGenericCidGuideTitle(articleTitleRaw)
      ? articleTitleRaw
      : "") ||
    versionTitleRaw ||
    articleTitleRaw ||
    publicationMetadata?.title ||
    built.title;
  if (publicationMetadata && publicationMetadata.title !== canonicalWpTitle) {
    publicationMetadata = {
      ...publicationMetadata,
      title: canonicalWpTitle,
      titleAuthority: "content_version",
      quality: evaluatePublicationMetadataQuality(
        {
          ...publicationMetadata,
          title: canonicalWpTitle,
          titleAuthority: "content_version",
        },
        evidence,
      ),
    };
    structuredForHtml.publicationMetadata = publicationMetadata;
  }
  built = {
    ...built,
    title: canonicalWpTitle,
    excerpt: built.excerpt,
  };

  const authPass =
    deps.config.wordpressMode === "mock" ||
    (wordpressCredentialsPresent(deps.config) && deps.config.wordpressAllowExternalRequests);

  const gate = evaluatePublishGate({
    schemaPass: true,
    defer: false,
    claimValidationPass: true,
    integrityPass: true,
    formatterPass: true,
    affiliateUrlValid: ctaCheck.ok || Boolean(built.article.cta?.url),
    imagePipelinePass: imageEval.imagePipelinePass,
    bloggerAuthPass: authPass,
    channelAuthPass: authPass,
    duplicate: false,
    dryRun: Boolean(input.dryRun),
    autoPublishEnabled: true,
    allowDirectPublish:
      mode === "draft"
        ? true
        : deps.config.wordpressAllowDirectPublish ||
          (mode === "future" && deps.config.wordpressAllowFutureSchedule),
  });

  if (gate.decision === "HOLD") {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: `GATE_${gate.decision}`,
      contentVersionId: version.id,
      contentId: version.contentId,
      gateFailures: gate.failureCodes,
      duplicate: false,
    };
  }

  if (gate.decision === "DRY_RUN_OK" || input.dryRun) {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "DRY_RUN",
      contentVersionId: version.id,
      contentId: version.contentId,
      duplicate: false,
      dryRun: true,
    };
  }

  const sanitized = sanitizePublicBody(built.html);
  assertPublicBodyClean(built.html);

  const publisher = deps.publisher ?? createDefaultWordPressPublisher(deps.config);
  const idempotencyKey =
    input.idempotencyKey ?? `wordpress:${version.id}:${mode}`;

  const seoAttach = buildSeoAttachFromStructured({
    structured: structuredForHtml,
    title: built.title,
    excerptFallback: built.excerpt,
    productCanonicalId,
    siteOrigin: deps.config.wordpressBaseUrl ?? OTONASELECT_PRODUCTION_ORIGIN,
    evidenceLabels: evidencePack.labels,
    officialTitle: evidencePack.officialTitle,
    officialDescription: evidencePack.officialDescription,
    publicationMetadata,
  });
  const seoTermIds = await resolveSeoTermIds(publisher, seoAttach);
  const wantsDated =
    Boolean(input.scheduledAt) && (mode === "future" || mode === "publish");
  const isFutureDate = Boolean(
    input.scheduledAt && input.scheduledAt.getTime() > Date.now(),
  );
  const scheduleInstant =
    wantsDated && isFutureDate && input.scheduledAt ? input.scheduledAt : null;
  const effectiveMode: "draft" | "publish" | "future" =
    scheduleInstant && mode !== "draft"
      ? "future"
      : mode === "future" && !scheduleInstant
        ? "publish"
        : mode;
  if (
    effectiveMode === "future" &&
    !deps.config.wordpressAllowDirectPublish &&
    !deps.config.wordpressAllowFutureSchedule
  ) {
    return {
      ok: true,
      published: false,
      skipped: true,
      reason: "FUTURE_SCHEDULE_DISABLED",
      contentVersionId: version.id,
      contentId: version.contentId,
      duplicate: false,
    };
  }
  const postDateSource =
    scheduleInstant ??
    (mode === "publish" && input.scheduledAt && !isFutureDate
      ? input.scheduledAt
      : new Date());
  const postDates = resolveWordPressPostDates(
    postDateSource,
    deps.config.publicationTimezone || "Asia/Tokyo",
  );

  const prepared = await publisher.prepare({
    contentVersionId: version.id,
    title: built.title,
    body: sanitized.body,
    targetFormat: "article",
    destinationRef: deps.config.wordpressBaseUrl ?? null,
    metadata: {
      mode: effectiveMode,
      status: effectiveMode,
      wpStatus: effectiveMode === "future" ? "future" : effectiveMode,
      excerpt: seoAttach.excerpt || built.excerpt,
      summary: seoAttach.excerpt || built.excerpt,
      canonicalId,
      productCanonicalId: productCanonicalId ?? undefined,
      route: input.route ?? "WORDPRESS_PATH",
      idempotencyKey,
      publicBodySanitized: sanitized.removed,
      wpSeoMeta: seoAttach.meta,
      wpTagIds: seoTermIds.tagIds,
      wpCategoryIds: seoTermIds.categoryIds,
      wpPerformerIds: seoTermIds.performerIds,
      wpSeriesIds: seoTermIds.seriesIds,
      seoAttachNotes: seoAttach.notes,
      wpDate: postDates.date,
      wpDateGmt: postDates.date_gmt,
      scheduledAt: scheduleInstant?.toISOString() ?? null,
    },
  });

  let published;
  try {
    if (updatingExistingDraft && existingTarget?.publishedExternalId && publisher.update) {
      published = await publisher.update({
        externalId: existingTarget.publishedExternalId,
        prepared,
      });
      published = {
        ...published,
        externalId: existingTarget.publishedExternalId,
        status:
          effectiveMode === "future"
            ? "SCHEDULED"
            : effectiveMode === "draft"
              ? "DRAFT"
              : "PUBLISHED",
        url: published.url ?? existingTarget.publishedUrl ?? "",
      };
    } else {
      published =
        effectiveMode === "draft" && publisher.createDraft
          ? await publisher.createDraft({ prepared })
          : await publisher.publish({ prepared });
    }
  } catch (e) {
    // Theme SEO meta / custom taxonomies may be unavailable until theme v1.5+.
    // Retry once with excerpt + standard tags/categories only (body unchanged).
    const msg = e instanceof Error ? e.message : String(e);
    const canRetrySeo =
      /rest_invalid|未知|invalid_param|performer|series|otonaselect_/i.test(msg) ||
      msg.includes("UPDATE_FAILED") ||
      msg.includes("CREATE_FAILED");
    if (canRetrySeo && publisher.update && updatingExistingDraft && existingTarget?.publishedExternalId) {
      try {
        const fallbackPrepared = await publisher.prepare({
          contentVersionId: version.id,
          title: built.title,
          body: sanitized.body,
          targetFormat: "article",
          destinationRef: deps.config.wordpressBaseUrl ?? null,
          metadata: {
            mode,
            excerpt: seoAttach.excerpt || built.excerpt,
            summary: seoAttach.excerpt || built.excerpt,
            canonicalId,
            productCanonicalId: productCanonicalId ?? undefined,
            route: input.route ?? "WORDPRESS_PATH",
            idempotencyKey: `${idempotencyKey}:seo-fallback`,
            publicBodySanitized: sanitized.removed,
            wpTagIds: seoTermIds.tagIds,
            wpCategoryIds: seoTermIds.categoryIds,
            wpDate: postDates.date,
            wpDateGmt: postDates.date_gmt,
            seoAttachNotes: [...seoAttach.notes, `seo_meta_fallback:${msg.slice(0, 160)}`],
          },
        });
        published = await publisher.update({
          externalId: existingTarget.publishedExternalId,
          prepared: fallbackPrepared,
        });
        published = {
          ...published,
          externalId: existingTarget.publishedExternalId,
          status: "DRAFT",
          url: published.url ?? existingTarget.publishedUrl ?? "",
        };
      } catch (e2) {
        return {
          ok: false,
          published: false,
          skipped: false,
          reason: "PUBLISH_FAILED",
          contentVersionId: version.id,
          error: e2 instanceof Error ? e2.message.slice(0, 400) : String(e2),
        };
      }
    } else {
      return {
        ok: false,
        published: false,
        skipped: false,
        reason: "PUBLISH_FAILED",
        contentVersionId: version.id,
        error: msg.slice(0, 400),
      };
    }
  }

  const now = new Date();
  const targetStatus =
    effectiveMode === "future"
      ? "SCHEDULED"
      : published.status === "DRAFT" || effectiveMode === "draft"
        ? "DRAFT"
        : "PUBLISHED";
  const effectivePublishedAt =
    mode === "publish" && input.scheduledAt && !isFutureDate ? input.scheduledAt : now;
  const platformMetadata = {
    canonicalId,
    productCanonicalId: productCanonicalId ?? undefined,
    route: input.route ?? "WORDPRESS_PATH",
    idempotencyKey,
    ctaUrl: ctaCheck.url ?? productUrl,
    hasAffiliateIdHint: ctaCheck.hasAffiliateIdHint,
    offerKind: offer.kind,
    monetizationStatus: offer.monetizationStatus,
    affiliateLinkReady: offer.affiliateLinkReady,
    wordpressMode: deps.config.wordpressMode,
    imageEvalNotes: [...imageEval.notes, ...(imageRefreshMeta.notes ?? [])],
    imageExcludedCount: imageEval.excluded.length,
    imageRefresh: imageRefreshMeta,
    draftOnly: effectiveMode === "draft",
    scheduledAt:
      scheduleInstant?.toISOString() ??
      (mode === "publish" && input.scheduledAt && !isFutureDate
        ? input.scheduledAt.toISOString()
        : null),
    wpDate: postDates.date,
    wpDateGmt: postDates.date_gmt,
    initialBoostBackdated: Boolean(mode === "publish" && input.scheduledAt && !isFutureDate),
    protectedWpPosts: [43, 46],
    ...(input.platformMetadata ?? {}),
  };

  if (updatingExistingDraft && existingTarget) {
    if (typeof deps.lifecycle.updatePublicationTarget === "function") {
      await deps.lifecycle.updatePublicationTarget(existingTarget.id, {
        status: targetStatus,
        contentVersionId: version.id,
        scheduledAt:
          scheduleInstant ??
          (existingTarget as { scheduledAt?: Date | null }).scheduledAt ??
          undefined,
        platformMetadata: {
          ...((existingTarget.platformMetadata as Record<string, unknown> | null) ?? {}),
          ...platformMetadata,
          updatedVia: "updateExistingDraft",
          updatedAt: now.toISOString(),
        },
        publishedUrl: published.url || existingTarget.publishedUrl,
        publishedAt: effectivePublishedAt,
      });
    }
    const record: PublicationRecord = await deps.lifecycle.createPublicationRecord({
      publicationTargetId: existingTarget.id,
      platform: "WORDPRESS",
      status: targetStatus,
      externalId: existingTarget.publishedExternalId!,
      url: published.url || existingTarget.publishedUrl,
      responseSummary: {
        ...((published.responseSummary as Record<string, unknown>) ?? {}),
        action: effectiveMode === "future" ? "scheduleExistingDraft" : "updateExistingDraft",
        imageEvalNotes: platformMetadata.imageEvalNotes,
      },
    });
    await linkSafetyRuns(readLlmSafety(version.structuredContent).runs, {
      contentVersionId: version.id,
      publicationTargetId: existingTarget.id,
      publishedExternalId: existingTarget.publishedExternalId,
    });
    return {
      ok: true,
      published: true,
      skipped: false,
      contentVersionId: version.id,
      contentId: version.contentId,
      canonicalId,
      publicationTargetId: existingTarget.id,
      publicationRecordId: record.id,
      externalId: existingTarget.publishedExternalId!,
      url: published.url || existingTarget.publishedUrl || "",
      status: targetStatus,
      publishedAt: effectivePublishedAt.toISOString(),
      duplicate: false,
      dryRun: false,
    };
  }

  const target = await deps.lifecycle.createPublicationTarget({
    contentId: version.contentId,
    contentVersionId: version.id,
    platform: "WORDPRESS",
    destinationRef: deps.config.wordpressBaseUrl ?? null,
    targetFormat: "article",
    approvalMode: "AUTOMATIC",
    status: targetStatus,
    publishedExternalId: published.externalId,
    publishedUrl: published.url,
    publishedAt: effectivePublishedAt,
    platformMetadata,
  });

  const record: PublicationRecord = await deps.lifecycle.createPublicationRecord({
    publicationTargetId: target.id,
    platform: "WORDPRESS",
    status: targetStatus,
    externalId: published.externalId,
    url: published.url,
    responseSummary: (published.responseSummary as Record<string, unknown>) ?? null,
  });
  await linkSafetyRuns(readLlmSafety(version.structuredContent).runs, {
    contentVersionId: version.id,
    publicationTargetId: target.id,
    publishedExternalId: published.externalId,
  });

  return {
    ok: true,
    published: true,
    skipped: false,
    contentVersionId: version.id,
    contentId: version.contentId,
    canonicalId,
    publicationTargetId: target.id,
    publicationRecordId: record.id,
    externalId: published.externalId,
    url: published.url,
    status: targetStatus,
    publishedAt: effectivePublishedAt.toISOString(),
    duplicate: false,
    dryRun: false,
  };
}

export interface WordPressBatchInput {
  contentVersionIds: string[];
  /** Max to attempt this run (not a permanent product limit). */
  limit?: number;
  mode?: "publish" | "draft";
  dryRun?: boolean;
  route?: string;
  resolveCanonicalId?: (contentVersionId: string) => string | null | undefined;
  resolveCtaUrl?: (contentVersionId: string) => string | null | undefined;
  /** Optional per-version Instant (past = backdate publish, future = schedule). */
  resolveScheduledAt?: (contentVersionId: string) => Date | null | undefined;
  updateExistingDraft?: boolean;
}

export interface WordPressBatchResult {
  attempted: number;
  published: number;
  skipped: number;
  failed: number;
  results: WordPressPublishOneResult[];
}

/**
 * Continuous auto-publish entry — processes many ContentVersions sequentially.
 * Failures do not abort the rest of the batch.
 */
export async function runWordPressPublicationBatch(
  deps: WordPressPublishPathDeps,
  input: WordPressBatchInput,
): Promise<WordPressBatchResult> {
  const limit = Math.max(1, input.limit ?? input.contentVersionIds.length);
  const ids = input.contentVersionIds.slice(0, limit);
  const results: WordPressPublishOneResult[] = [];
  let published = 0;
  let skipped = 0;
  let failed = 0;

  for (const contentVersionId of ids) {
    const one = await publishContentVersionToWordPress(deps, {
      contentVersionId,
      canonicalId: input.resolveCanonicalId?.(contentVersionId) ?? null,
      ctaUrl: input.resolveCtaUrl?.(contentVersionId) ?? null,
      mode: input.mode,
      scheduledAt: input.resolveScheduledAt?.(contentVersionId) ?? undefined,
      updateExistingDraft: input.updateExistingDraft,
      dryRun: input.dryRun,
      route: input.route ?? "WORDPRESS_BATCH",
    });
    results.push(one);
    if (one.ok && one.published) published += 1;
    else if (one.ok && one.skipped) skipped += 1;
    else failed += 1;
  }

  return {
    attempted: results.length,
    published,
    skipped,
    failed,
    results,
  };
}

function buildSeoAttachFromStructured(input: {
  structured: Record<string, unknown>;
  title: string;
  excerptFallback: string;
  productCanonicalId: string | null;
  siteOrigin: string;
  evidenceLabels?: EvidenceTaxonomyLabel[];
  officialTitle?: string | null;
  officialDescription?: string | null;
  publicationMetadata?: PublicationMetadata | null;
}): WordPressSeoAttach {
  const article =
    input.structured.article && typeof input.structured.article === "object"
      ? (input.structured.article as Record<string, unknown>)
      : {};
  const seoBlock =
    input.structured.seo && typeof input.structured.seo === "object"
      ? (input.structured.seo as Record<string, unknown>)
      : {};
  const pub = input.publicationMetadata;

  const performers: Array<{ name: string; ascii?: string | null }> = [];
  const pushPerformer = (name: string, ascii?: string | null) => {
    const n = name.trim();
    if (!n) return;
    if (performers.some((p) => p.name.replace(/\s+/g, "") === n.replace(/\s+/g, ""))) return;
    performers.push({ name: n, ascii: ascii ?? null });
  };

  for (const raw of [
    ...(pub?.performers ?? []),
    ...(Array.isArray(input.structured.performers) ? input.structured.performers : []),
    ...(Array.isArray(seoBlock.performers) ? seoBlock.performers : []),
    ...(Array.isArray(article.performers) ? article.performers : []),
  ]) {
    if (typeof raw === "string") pushPerformer(raw);
    else if (raw && typeof raw === "object" && typeof (raw as { name?: unknown }).name === "string") {
      const row = raw as { name: string; ascii?: string };
      pushPerformer(row.name, row.ascii);
    }
  }

  const seriesNameFromStructured =
    pub?.seriesNames?.[0] ||
    (typeof input.structured.seriesName === "string" && input.structured.seriesName.trim()) ||
    (typeof seoBlock.seriesName === "string" && seoBlock.seriesName.trim()) ||
    (typeof article.seriesName === "string" && article.seriesName.trim()) ||
    null;

  const structuredCategories = [
    ...(pub?.categories ?? []),
    ...(Array.isArray(seoBlock.categories) ? seoBlock.categories : []),
    ...(Array.isArray(article.categories) ? article.categories : []),
  ]
    .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    .map((c) => c.trim());

  const structuredTags = [
    ...(pub?.tags ?? []),
    ...(Array.isArray(seoBlock.tags) ? seoBlock.tags : []),
    ...(Array.isArray(article.tags) ? article.tags : []),
  ]
    .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    .map((t) => t.trim());

  const derived = deriveWordPressTaxonomyFromEvidence({
    labels: input.evidenceLabels ?? [],
    title: input.officialTitle?.trim() || input.title,
    officialDescription: input.officialDescription ?? null,
    extraPerformers: performers.map((p) => p.name),
    extraSeriesName: seriesNameFromStructured,
    extraSeriesNames: pub?.seriesNames,
    allowCategoryFallback: true,
    excludePerformersFromTags: true,
  });

  // Evidence-derived categories are SSOT for format buckets; drop catch-all when real ones exist.
  let categories = [...new Set([...(derived.categories), ...structuredCategories, ...(pub?.categories ?? [])])];
  if (categories.some((c) => c !== "作品紹介")) {
    categories = categories.filter((c) => c !== "作品紹介");
  }
  if (!derived.categoryFallbackUsed && derived.categories.length > 0) {
    categories = derived.categories;
  }
  const tags = [...new Set([...(pub?.tags ?? derived.tags), ...structuredTags])];

  const structuredImages = parseArticleImages(input.structured.images);
  const cardImage =
    structuredImages.find((img) => img.role === "hero")?.sourceUrl ??
    structuredImages[0]?.sourceUrl ??
    null;

  const attach = buildWordPressSeoAttach({
    title: input.title,
    // The search result shows the post's own headline and opening, not a catalog line
    // (「シリーズ『…』作品情報」「品番…から内容を確認したい方に向けた情報」, 2026-11-14).
    seoTitle: input.title,
    metaDescription: input.excerptFallback,
    summary: input.excerptFallback,
    performers: (pub?.performers ?? derived.performers).map((name) => {
      const hit = performers.find((p) => p.name.replace(/\s+/g, "") === name.replace(/\s+/g, ""));
      return { name, ascii: hit?.ascii ?? null };
    }),
    seriesNames: pub?.seriesNames ?? derived.seriesNames,
    seriesName: pub?.seriesNames?.[0] ?? derived.seriesName,
    categories,
    tags,
    productCanonicalId: input.productCanonicalId,
    safeOgImageUrl: null,
    cardImageUrl: cardImage,
    siteOrigin: input.siteOrigin,
  });
  return {
    ...attach,
    notes: [...attach.notes, ...derived.notes],
  };
}

async function loadEvidencePackForProduct(
  deps: WordPressPublishPathDeps,
  productCanonicalId: string | null,
): Promise<{
  labels: EvidenceTaxonomyLabel[];
  officialTitle: string | null;
  officialDescription: string | null;
  sampleMovieUrl: string | null;
}> {
  if (!productCanonicalId?.trim()) {
    return { labels: [], officialTitle: null, officialDescription: null, sampleMovieUrl: null };
  }
  const cid = productCanonicalId.trim().toLowerCase();
  let labels: EvidenceTaxonomyLabel[] = [];
  const researchItem = (
    deps.prisma as {
      researchItem?: {
        findFirst: (args: Record<string, unknown>) => Promise<{
          title?: string | null;
          description?: string | null;
          rawData?: unknown;
          tags?: Array<{ researchTag: { type: string; name: string } }>;
        } | null>;
      };
    }
  ).researchItem;
  let officialTitle: string | null = null;
  let officialDescription: string | null = null;
  let sampleMovieUrl: string | null = null;
  if (researchItem?.findFirst) {
    try {
      const item = await researchItem.findFirst({
        where: {
          OR: [
            { externalId: { equals: cid, mode: "insensitive" } },
            { externalId: { startsWith: cid, mode: "insensitive" } },
          ],
        },
        orderBy: { collectedAt: "desc" },
        include: {
          tags: { include: { researchTag: true } },
        },
      });
      if (item?.tags?.length) {
        labels = item.tags.map((t) => ({
          type: t.researchTag.type,
          name: t.researchTag.name,
        }));
      }
      if (typeof item?.title === "string" && item.title.trim()) {
        officialTitle = item.title.trim();
      }
      if (typeof item?.description === "string" && item.description.trim()) {
        officialDescription = item.description.trim();
      }
      sampleMovieUrl = sampleMovieUrlFromRaw(item?.rawData);
    } catch {
      /* ignore */
    }
  }

  try {
    const findDoc = (
      deps.lifecycle as {
        findLatestSourceDocumentByUrlContains?: (
          needle: string,
        ) => Promise<{ metadata?: unknown } | null>;
      }
    ).findLatestSourceDocumentByUrlContains;
    if (findDoc) {
      const doc = await findDoc(cid);
      const meta =
        doc?.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata)
          ? (doc.metadata as Record<string, unknown>)
          : {};
      const pe =
        meta.pageEvidence && typeof meta.pageEvidence === "object"
          ? (meta.pageEvidence as Record<string, unknown>)
          : null;
      if (pe) {
        if (typeof pe.productName === "string" && pe.productName.trim()) {
          officialTitle = pe.productName.trim();
        }
        const desc = pe.description;
        if (desc && typeof desc === "object" && typeof (desc as { text?: unknown }).text === "string") {
          const text = String((desc as { text: string }).text).trim();
          if (text) officialDescription = text;
        }
        const catalog =
          pe.catalog && typeof pe.catalog === "object"
            ? (pe.catalog as Record<string, unknown>)
            : null;
        const pushLabel = (type: string, raw: unknown) => {
          if (!Array.isArray(raw)) return;
          for (const g of raw) {
            let name = "";
            if (typeof g === "string") name = g.trim();
            else if (g && typeof g === "object") {
              const row = g as { value?: unknown; name?: unknown };
              if (typeof row.value === "string") name = row.value.trim();
              else if (typeof row.name === "string") name = row.name.trim();
            }
            if (!name) continue;
            const exists = labels.some(
              (l) =>
                l.type.toLowerCase() === type.toLowerCase() &&
                l.name.replace(/\s+/g, "").toLowerCase() === name.replace(/\s+/g, "").toLowerCase(),
            );
            if (!exists) labels.push({ type, name });
          }
        };
        pushLabel("genre", catalog?.genres);
        pushLabel("related_tag", catalog?.relatedTags);
        pushLabel("genre", pe.officialGenres);
        pushLabel("related_tag", pe.officialRelatedTags);
      }
    }
  } catch {
    /* ignore */
  }

  return { labels, officialTitle, officialDescription, sampleMovieUrl };
}

async function resolveSeoTermIds(
  publisher: PublisherAdapter,
  attach: WordPressSeoAttach,
): Promise<{
  tagIds: number[];
  categoryIds: number[];
  performerIds: number[];
  seriesIds: number[];
}> {
  const ensure =
    typeof (publisher as WordPressApiPublisher).ensureTerm === "function"
      ? (publisher as WordPressApiPublisher).ensureTerm.bind(publisher)
      : null;
  if (!ensure) {
    return { tagIds: [], categoryIds: [], performerIds: [], seriesIds: [] };
  }

  const dictNames = new Set(ADULT_TAXONOMY_DICTIONARY.map((t) => t.canonicalName));
  const tagIds: number[] = [];
  for (const name of attach.tags) {
    try {
      const id = await ensure({
        taxonomyRestBase: "tags",
        name,
        slug: dictNames.has(name) ? adultTagStableSlug(name) : null,
      });
      if (id) tagIds.push(id);
    } catch {
      /* ignore */
    }
  }
  const categoryIds: number[] = [];
  for (const name of attach.categories) {
    try {
      const id = await ensure({ taxonomyRestBase: "categories", name });
      if (id) categoryIds.push(id);
    } catch {
      /* ignore */
    }
  }
  // When meaningful categories resolved, WordPress replaces Uncategorized via categories[].
  // If empty, do not invent — leave WP default (caller notes via seoAttach).
  const performerIds: number[] = [];
  for (const p of attach.performers) {
    try {
      const id = await ensure({
        taxonomyRestBase: "performer",
        name: p.name,
        slug: p.stableSlug,
        meta: p.reading
          ? { otonaselect_reading_kana: p.reading }
          : undefined,
      });
      if (id) performerIds.push(id);
    } catch {
      /* taxonomy may not exist until theme v1.5 is active */
    }
  }
  const seriesIds: number[] = [];
  for (const s of attach.seriesList.length > 0 ? attach.seriesList : attach.series ? [attach.series] : []) {
    try {
      const id = await ensure({
        taxonomyRestBase: "series",
        name: s.name,
        slug: s.stableSlug,
      });
      if (id) seriesIds.push(id);
    } catch {
      /* taxonomy may not exist until theme v1.5 is active */
    }
  }
  return { tagIds, categoryIds, performerIds, seriesIds };
}

const METADATA_LLM_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * The metadata model only writes seoTitle and metaDescription. A failure in tags, performers,
 * categories, or the title cannot be fixed by calling it again, and one attempt a day is enough.
 */
export function shouldCallMetadataLlm(input: {
  existing: PublicationMetadata | null;
  existingQuality: { failures: string[] } | null;
  metadataLlmAttemptedAt: string | null;
  now: Date;
}): boolean {
  if (input.metadataLlmAttemptedAt) {
    const at = Date.parse(input.metadataLlmAttemptedAt);
    if (Number.isFinite(at) && input.now.getTime() - at < METADATA_LLM_RETRY_AFTER_MS) return false;
  }
  if (!input.existing) return true;
  return (input.existingQuality?.failures ?? []).some((code) => /^(?:SEO_TITLE|META_DESC)_/.test(code));
}
