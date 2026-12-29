/**
 * Stock generation worker: Analysis → Selection → Canonical Pipeline → APPROVED stock.
 * Does NOT publish to WordPress. Batch-limited. Provider-agnostic candidate pool.
 */

import type { AppConfig } from "@ai-affiliate/config";
import type { DatabaseClient, LifecycleRepository } from "@ai-affiliate/database";
import { AnalysisRepository, P6Repository, ResearchRepository } from "@ai-affiliate/database";
import { createLogger } from "@ai-affiliate/shared";
import { AnalysisEngine } from "../analysis/analysis-engine.js";
import { bindLlmExecutionStore, bindLlmTick } from "../adapters/llm/llm-execution-binding.js";
import { loadLlmSafetyLimits } from "../adapters/llm/llm-safety-limits.js";
import { requireApiLLMProvider } from "../adapters/llm/create-llm-provider.js";
import { createPrismaLlmRunStore } from "../adapters/llm/llm-execution-prisma-store.js";
import { ContentGenerationService } from "../generation/content-generation-service.js";
import { runCanonicalArticlePipeline } from "../generation/canonical-article-pipeline.js";
import { seedP45Prompts } from "../generation/p45-service.js";
import { ContentReviewService } from "../admin/content-review-service.js";
import { loadDailyCandidatePool } from "../daily-ops/candidate-pool.js";
import { loadDailyMultiChannelConfig } from "../daily-ops/config.js";
import { planDailyChannels } from "../daily-ops/channel-selection.js";
import {
  loadChannelPublicationHistory,
  loadRecentMixHistory,
  loadRecentBlogActressKeys,
} from "../daily-ops/publication-history.js";
import { tokyoDateString } from "../daily-blog/idempotency.js";
import { validateFanzaAffiliateUrl, withWordPressAffiliateId } from "../daily-blog/affiliate-url.js";
import { buildFanzaCanonicalProductUrl } from "../adapters/affiliate/fanza-affiliate-provider.js";
import { normalizeProductKey } from "../daily-ops/blog-product-exclusion.js";
import {
  countUnusedApprovedStock,
  listUsableNormalStock,
  loadArticledProductKeys,
  NEW_RELEASE_PUBLICATION_ROLE,
  RECOMMENDED_PUBLICATION_ROLE,
} from "./approved-stock.js";
import { isUsableOfficialPageEvidence, readPageEvidenceFromDocMetadata } from "./ensure-official-enrichment.js";
import { computeStockRefillNeed, loadStockRuntimeConfig } from "./stock-config.js";
import type { DailyCandidateScore } from "../daily-blog/selection.js";
import {
  buildRawDataAfterStockFailure,
  buildRawDataAfterStockSuccess,
  isStockAttemptEligibleNow,
  isSystemStopReason,
  readStockAttemptLedger,
} from "./stock-attempt-ledger.js";
import { confirmFanzaAffiliateImageTerms } from "./confirm-fanza-image-terms.js";
import { evaluateStockArticleQualityGate } from "./stock-quality-gate.js";
import { demandPriorityReason, publicationPriorityClass } from "../daily-ops/demand-signal.js";
import { dmmWorkImagesNotReady } from "../providers/fanza/dmm-image-placeholder.js";

export { evaluateStockArticleQualityGate } from "./stock-quality-gate.js";

function fanzaImageTermsVerifiedFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return ["1", "true", "yes", "on"].includes(
    (env.FANZA_AFFILIATE_IMAGE_TERMS_VERIFIED ?? "").trim().toLowerCase(),
  );
}

function asStoredJson(value: Record<string, unknown>): object {
  return JSON.parse(JSON.stringify(value)) as object;
}

/**
 * When no new release has official-page evidence yet, the new-release slot alone does not start
 * a generation run again (loading analysis and the pool) until this much later. The Mac capture
 * runs at 08:10 and 20:10 JST.
 */
const NEW_RELEASE_EVIDENCE_RECHECK_MS = 30 * 60_000;
let newReleaseWaitUntil = 0;

/** Count ContentVersions stamped with stockRoute on a Tokyo calendar day. */
async function countStockGenerationsOnTokyoDay(
  prisma: DatabaseClient["prisma"],
  dayKey: string,
): Promise<number> {
  const start = new Date(`${dayKey}T00:00:00+09:00`);
  const end = new Date(start.getTime() + 86_400_000);
  return prisma.contentVersion.count({
    where: {
      createdAt: { gte: start, lt: end },
      structuredContent: {
        path: ["stockRoute"],
        equals: "STOCK_GENERATION",
      },
    },
  });
}

async function countDailySlotVersionsForDay(
  prisma: DatabaseClient["prisma"],
  role: string,
  dayKey: string,
  status?: "APPROVED",
): Promise<number> {
  return prisma.contentVersion.count({
    where: {
      ...(status ? { status } : {}),
      AND: [
        { structuredContent: { path: ["publicationRole"], equals: role } },
        { structuredContent: { path: ["recommendedForDay"], equals: dayKey } },
      ],
    },
  });
}

/**
 * Today's daily slot (recommended or new-release) needs an article when the slot is still ahead,
 * nothing is booked into it, no approved version of that role waits for it, and attempts remain.
 */
async function dailySlotNeedsArticle(input: {
  prisma: DatabaseClient["prisma"];
  role: string;
  dayKey: string;
  now: Date;
  hour: number;
  slotHours: readonly number[];
  maxAttempts: number;
}): Promise<{ needed: boolean; reason: string }> {
  // No publish slot at that hour means nothing could ever post the article.
  if (!input.slotHours.includes(input.hour)) return { needed: false, reason: "NOT_A_PUBLISH_SLOT" };
  const slotKey = `${input.dayKey}T${String(input.hour).padStart(2, "0")}:00:00+09:00`;
  if (input.now.getTime() >= new Date(slotKey).getTime()) return { needed: false, reason: "SLOT_PASSED" };
  const booked = await input.prisma.publicationTarget.count({
    where: {
      platform: "WORDPRESS",
      status: { in: ["SCHEDULED", "PUBLISHED", "DRAFT"] },
      platformMetadata: { path: ["publishSlotKey"], equals: slotKey },
    },
  });
  if (booked > 0) return { needed: false, reason: "SLOT_BOOKED" };
  if ((await countDailySlotVersionsForDay(input.prisma, input.role, input.dayKey, "APPROVED")) > 0) {
    return { needed: false, reason: "APPROVED_WAITING" };
  }
  const attempts = await countDailySlotVersionsForDay(input.prisma, input.role, input.dayKey);
  if (attempts >= input.maxAttempts) return { needed: false, reason: "ATTEMPTS_EXHAUSTED" };
  return { needed: true, reason: "OPEN" };
}

/** Highest-ranked FANZA API popular works first; works without a popular rank are not candidates. */
export function rankRecommendedCandidates<T extends Pick<DailyCandidateScore, "popularRank">>(
  pool: readonly T[],
): T[] {
  return pool
    .filter((c) => typeof c.popularRank === "number" && c.popularRank > 0)
    .slice()
    .sort((a, b) => (a.popularRank as number) - (b.popularRank as number));
}

/** FANZA's newest works in its own order (ItemList sort=date); works not on that list are not candidates. */
export function rankNewReleaseCandidates<T extends Pick<DailyCandidateScore, "newRank">>(
  pool: readonly T[],
): T[] {
  return pool
    .filter((c) => typeof c.newRank === "number" && c.newRank > 0)
    .slice()
    .sort((a, b) => (a.newRank as number) - (b.newRank as number));
}

export type StockGenerationResult = {
  skipped: boolean;
  skipReason: string | null;
  unusedApprovedBefore: number;
  unusedApprovedAfter: number;
  minStock: number;
  batchLimit: number;
  analysisOk: boolean;
  analysisExecuted: boolean;
  analysisCandidates: number;
  generated: number;
  reviewPassed: number;
  excludedAsDuplicate: number;
  held: Array<{ canonicalId: string; reason: string }>;
  approvedVersionIds: string[];
  /** Today's recommended slot: what this run did about it. */
  recommended?: { status: string; canonicalId: string | null };
  /** Today's new-release slot: what this run did about it. */
  newRelease?: { status: string; canonicalId: string | null };
  /** Set when generation stopped for a system reason; no candidate was charged for it. */
  systemStop?: string | null;
};

export async function runStockGenerationBatch(deps: {
  database: DatabaseClient;
  lifecycle: LifecycleRepository;
  config: AppConfig;
  now?: Date;
  forceBatch?: number;
}): Promise<StockGenerationResult> {
  const runtime = loadStockRuntimeConfig();
  const now = deps.now ?? new Date();
  const daily = loadDailyMultiChannelConfig();
  const unusedBefore = await countUnusedApprovedStock(deps.database.prisma);

  if (!runtime.stockGenerationEnabled) {
    return {
      skipped: true,
      skipReason: "STOCK_GENERATION_ENABLED_FALSE",
      unusedApprovedBefore: unusedBefore,
      unusedApprovedAfter: unusedBefore,
      minStock: runtime.minApprovedStock,
      batchLimit: runtime.generationBatch,
      analysisOk: false,
      analysisExecuted: false,
      analysisCandidates: 0,
      generated: 0,
      reviewPassed: 0,
      excludedAsDuplicate: 0,
      held: [],
      approvedVersionIds: [],
    };
  }

  const dayKey = tokyoDateString(now, daily.timezone);
  const generatedToday = await countStockGenerationsOnTokyoDay(deps.database.prisma, dayKey);
  const recommendedToday = await countDailySlotVersionsForDay(
    deps.database.prisma,
    RECOMMENDED_PUBLICATION_ROLE,
    dayKey,
  );
  const newReleaseToday = await countDailySlotVersionsForDay(
    deps.database.prisma,
    NEW_RELEASE_PUBLICATION_ROLE,
    dayKey,
  );
  const normalGeneratedToday = Math.max(0, generatedToday - recommendedToday - newReleaseToday);
  const usableStock = (await listUsableNormalStock(deps.database.prisma, dayKey)).length;
  const recommendedSlot = await dailySlotNeedsArticle({
    prisma: deps.database.prisma,
    role: RECOMMENDED_PUBLICATION_ROLE,
    dayKey,
    now,
    hour: runtime.recommendedSlotHourJst,
    slotHours: runtime.publishSlotHoursJst,
    maxAttempts: runtime.recommendedMaxAttemptsPerDay,
  });
  const newReleaseSlot =
    now.getTime() < newReleaseWaitUntil
      ? { needed: false, reason: "WAITING_FOR_EVIDENCE" }
      : await dailySlotNeedsArticle({
          prisma: deps.database.prisma,
          role: NEW_RELEASE_PUBLICATION_ROLE,
          dayKey,
          now,
          hour: runtime.newReleaseSlotHourJst,
          slotHours: runtime.publishSlotHoursJst,
          maxAttempts: runtime.recommendedMaxAttemptsPerDay,
        });

  // Normal stock is generated only to refill; the daily cap is a safety net on top.
  const remainingDaily = Math.max(0, runtime.maxGenerationsPerDay - normalGeneratedToday);
  const refillNeed = computeStockRefillNeed({
    usableStock,
    refillBelow: runtime.stockRefillBelow,
    refillTarget: runtime.stockRefillTarget,
    normalGeneratedToday,
  });
  const forced = deps.forceBatch != null && Number.isFinite(deps.forceBatch);
  const toGenerate = forced
    ? Math.min(Math.max(0, Math.floor(deps.forceBatch as number)), remainingDaily)
    : Math.min(runtime.generationBatch, remainingDaily, refillNeed);
  // toGenerate is this tick's generation capacity. Demand order covers the
  // whole pool; later ticks consume the rest. X slots stay separate.

  if (toGenerate <= 0 && !recommendedSlot.needed && !newReleaseSlot.needed) {
    const skipReason =
      !forced && refillNeed <= 0
        ? `STOCK_ABOVE_REFILL_THRESHOLD:usable=${usableStock}`
        : remainingDaily <= 0
          ? "STOCK_MAX_GENERATIONS_PER_DAY"
          : "EMPTY_GENERATION_BUDGET";
    return {
      skipped: true,
      skipReason: skipReason,
      unusedApprovedBefore: unusedBefore,
      unusedApprovedAfter: unusedBefore,
      minStock: runtime.minApprovedStock,
      batchLimit: runtime.generationBatch,
      analysisOk: false,
      analysisExecuted: false,
      analysisCandidates: 0,
      generated: 0,
      reviewPassed: 0,
      excludedAsDuplicate: 0,
      held: [],
      approvedVersionIds: [],
      recommended: { status: recommendedSlot.reason, canonicalId: null },
      newRelease: { status: newReleaseSlot.reason, canonicalId: null },
    };
  }

  const analysisRepo = new AnalysisRepository(deps.database.prisma);
  const researchRepo = new ResearchRepository(deps.database.prisma);
  const analysis = new AnalysisEngine({
    logger: createLogger("info"),
    research: researchRepo,
    analysis: analysisRepo,
    config: deps.config,
  });
  let analysisOk = false;
  let analysisExecuted = false;
  let analysisCandidates = 0;
  try {
    const ar = await analysis.run({ limit: 80, now });
    analysisOk = true;
    analysisExecuted = ar.skipped !== true && Boolean(ar.analysisRunId);
    analysisCandidates = ar.selectedItemCount ?? 0;
  } catch {
    analysisOk = false;
    analysisExecuted = false;
  }

  const { pool, analysisRunId } = await loadDailyCandidatePool(deps.database.prisma, {
    releaseAge: daily.releaseAge,
    now,
  });
  const articled = await loadArticledProductKeys(deps.database.prisma, {
    config: deps.config,
  });
  let excludedAsDuplicate = 0;
  const filteredPool = pool.filter((c) => {
    const key = normalizeProductKey(c.canonicalId);
    if (key && articled.has(key)) {
      excludedAsDuplicate += 1;
      return false;
    }
    return true;
  });

  const researchIds = [...new Set(filteredPool.map((c) => c.researchItemId).filter(Boolean))];
  const researchRows =
    researchIds.length > 0
      ? await deps.database.prisma.researchItem.findMany({
          where: { id: { in: researchIds } },
          select: { id: true, rawData: true },
        })
      : [];
  const ledgerByResearchId = new Map(
    researchRows.map((r) => [r.id, readStockAttemptLedger(r.rawData)] as const),
  );
  const retryEligiblePool = filteredPool.filter((c) => {
    const ledger = ledgerByResearchId.get(c.researchItemId);
    if (!ledger) return true;
    return isStockAttemptEligibleNow(ledger, now);
  });

  const channelHistory = await loadChannelPublicationHistory(deps.database.prisma);
  const recentMix = await loadRecentMixHistory(deps.database.prisma);
  const blogRecentActressKeys = await loadRecentBlogActressKeys(deps.database.prisma);

  const held: Array<{ canonicalId: string; reason: string }> = [];
  const approvedVersionIds: string[] = [];
  let generated = 0;
  let reviewPassed = 0;
  const usedThisBatch = new Set<string>();

  await seedP45Prompts(deps.lifecycle);
  bindLlmExecutionStore(createPrismaLlmRunStore(deps.database.prisma));
  bindLlmTick({
    channel: "WORDPRESS",
    tickId: `wp-${dayKey}-${now.getTime()}`,
    newGenerationBudget: loadLlmSafetyLimits().wpArticleTickCap,
  });
  const llm = requireApiLLMProvider(deps.config);
  const generation = new ContentGenerationService(deps.lifecycle, llm, {
    generation: deps.config.llmModelGeneration,
    writer: deps.config.llmModelWriter,
    review: deps.config.llmModelReview,
    revision: deps.config.llmModelRevision,
  });
  const contentReview = new ContentReviewService(
    deps.lifecycle,
    new P6Repository(deps.database.prisma),
  );
  const logger = createLogger("info");

  // A system stop (LLM gate, budget, quota, network) ends this tick's generation and is
  // not recorded against the candidate, which stays eligible for the next tick.
  let systemStop: string | null = null;

  /** Runs one candidate through the canonical pipeline. True when a version was produced. */
  const generateOne = async (
    selected: DailyCandidateScore,
    productKey: string,
    stamp?: Record<string, unknown>,
  ): Promise<boolean> => {
    let produced = false;
    const ctaUrl = withWordPressAffiliateId(
      selected.affiliateUrl?.trim() || buildFanzaCanonicalProductUrl(selected.canonicalId),
      deps.config.dmmAffiliateId,
    );
    const affiliateCheck = validateFanzaAffiliateUrl(ctaUrl);
    if (!affiliateCheck.ok) {
      held.push({ canonicalId: selected.canonicalId, reason: "AFFILIATE_URL_INVALID" });
      return false;
    }

    try {
      const item = await deps.database.prisma.researchItem.findUnique({
        where: { id: selected.researchItemId },
      });
      if (!item) {
        held.push({ canonicalId: selected.canonicalId, reason: "RESEARCH_ITEM_MISSING" });
        return false;
      }

      const result = await runCanonicalArticlePipeline({
        lifecycle: deps.lifecycle,
        research: researchRepo,
        generation,
        contentReview,
        config: deps.config,
        logger,
        researchItemId: item.id,
        productTitle: item.title,
        productCanonicalId: selected.canonicalId,
        // Evidence ingest must use official product page URL (never affiliate wrapper).
        productUrl: buildFanzaCanonicalProductUrl(selected.canonicalId),
        rawData: item.rawData,
        ctaUrl,
        route: "STOCK_GENERATION",
        objective: "stock_blog_option_b",
        demandMatchKeywords: selected.matchedDemandKeywords,
        autoApprove: true,
        approveActor: "stock-auto-review",
        auxiliarySafetyOk: ({ title, structuredContent }) =>
          evaluateStockArticleQualityGate({
            productTitle: item.title,
            rawData: item.rawData,
            structuredContent: {
              ...structuredContent,
              title,
            },
            writerTitle: title,
          }),
      });

      if (stamp && result.contentVersionId) {
        // Stamped even on review failure so the day's recommended attempts are counted.
        const stamped = await deps.database.prisma.contentVersion.findUnique({
          where: { id: result.contentVersionId },
          select: { structuredContent: true },
        });
        await deps.lifecycle.updateContentVersionStructuredContent(result.contentVersionId, {
          ...((stamped?.structuredContent ?? {}) as Record<string, unknown>),
          ...stamp,
        });
      }

      if (!result.ok) {
        const reason = result.reason;
        held.push({ canonicalId: selected.canonicalId, reason });
        if (isSystemStopReason(reason)) {
          systemStop = reason;
          return false;
        }
        const failed = buildRawDataAfterStockFailure({
          rawData: item.rawData,
          reason,
          now,
          maxAttempts: runtime.stockMaxAttemptsBeforeDefer,
        });
        await deps.database.prisma.researchItem.update({
          where: { id: item.id },
          data: { rawData: asStoredJson(failed.rawData) },
        });
        ledgerByResearchId.set(item.id, failed.ledger);
        return false;
      }

      generated += 1;
      articled.add(productKey);
      produced = true;

      // Stamp analysis run id (canonical pipeline already set stockRoute / enrichment).
      if (result.contentVersionId && analysisRunId) {
        const cv = await deps.database.prisma.contentVersion.findUnique({
          where: { id: result.contentVersionId },
          select: { structuredContent: true },
        });
        const sc = (cv?.structuredContent ?? {}) as Record<string, unknown>;
        await deps.lifecycle.updateContentVersionStructuredContent(result.contentVersionId, {
          ...sc,
          sourceProvider: "research",
          analysisRunId,
        });
      }

      const success = buildRawDataAfterStockSuccess({ rawData: item.rawData, now });
      await deps.database.prisma.researchItem.update({
        where: { id: item.id },
        data: { rawData: asStoredJson(success.rawData) },
      });
      ledgerByResearchId.set(item.id, success.ledger);

      if (result.approved) {
        reviewPassed += 1;
        approvedVersionIds.push(result.contentVersionId);
      } else {
        held.push({
          canonicalId: selected.canonicalId,
          reason: "CANONICAL_GENERATED_NOT_APPROVED",
        });
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message.slice(0, 160) : String(e);
      held.push({ canonicalId: selected.canonicalId, reason });
      if (isSystemStopReason(reason)) {
        systemStop = reason;
        return false;
      }
      try {
        const item = await deps.database.prisma.researchItem.findUnique({
          where: { id: selected.researchItemId },
          select: { id: true, rawData: true },
        });
        if (item) {
          const failed = buildRawDataAfterStockFailure({
            rawData: item.rawData,
            reason,
            now,
            maxAttempts: runtime.stockMaxAttemptsBeforeDefer,
          });
          await deps.database.prisma.researchItem.update({
            where: { id: item.id },
            data: { rawData: asStoredJson(failed.rawData) },
          });
          ledgerByResearchId.set(item.id, failed.ledger);
        }
      } catch {
        // Ledger update must never cause ResearchItem deletion or abort the batch.
      }
    }
    return produced;
  };

  // Today's recommended slot: the top unpublished FANZA API popular work, written today.
  let recommendedStatus = recommendedSlot.reason;
  let recommendedCid: string | null = null;
  if (recommendedSlot.needed) {
    const pick = rankRecommendedCandidates(retryEligiblePool).find((c) => {
      const key = normalizeProductKey(c.canonicalId);
      return !key || !usedThisBatch.has(key);
    });
    if (!pick) {
      recommendedStatus = "NO_POPULAR_CANDIDATE";
    } else {
      const productKey = normalizeProductKey(pick.canonicalId) ?? pick.canonicalId;
      usedThisBatch.add(productKey);
      recommendedCid = pick.canonicalId;
      logger.info(
        `recommended_slot channel=WP day=${dayKey} cid=${pick.canonicalId} popularRank=${pick.popularRank}`,
      );
      const approvedBefore = approvedVersionIds.length;
      await generateOne(pick, productKey, {
        publicationRole: RECOMMENDED_PUBLICATION_ROLE,
        recommendedForDay: dayKey,
        recommendedPopularRank: pick.popularRank ?? null,
      });
      recommendedStatus = systemStop
        ? "SYSTEM_STOP"
        : approvedVersionIds.length > approvedBefore
          ? "APPROVED"
          : "NOT_APPROVED";
    }
  }

  // Today's new-release slot: FANZA's newest unpublished work, written today. Railway cannot fetch
  // the official page (DMM blocks it), so only works the Mac capture already fetched are taken;
  // the rest wait for its next run instead of failing here.
  let newReleaseStatus = newReleaseSlot.reason;
  let newReleaseCid: string | null = null;
  if (newReleaseSlot.needed && !systemStop) {
    let pick: DailyCandidateScore | null = null;
    for (const c of rankNewReleaseCandidates(retryEligiblePool)) {
      const key = normalizeProductKey(c.canonicalId);
      if (key && usedThisBatch.has(key)) continue;
      const doc = await deps.lifecycle.findLatestSourceDocumentByUrlContains(c.canonicalId);
      if (!doc || !isUsableOfficialPageEvidence(readPageEvidenceFromDocMetadata(doc.metadata))) continue;
      // Pre-orders often have only DMM's "NOW PRINTING" images; they wait until the real ones are up.
      if (await dmmWorkImagesNotReady(c.canonicalId)) continue;
      pick = c;
      break;
    }
    if (!pick) {
      newReleaseStatus = "NO_NEW_RELEASE_WITH_EVIDENCE";
      newReleaseWaitUntil = now.getTime() + NEW_RELEASE_EVIDENCE_RECHECK_MS;
    } else {
      const productKey = normalizeProductKey(pick.canonicalId) ?? pick.canonicalId;
      usedThisBatch.add(productKey);
      newReleaseCid = pick.canonicalId;
      logger.info(`new_release_slot channel=WP day=${dayKey} cid=${pick.canonicalId} newRank=${pick.newRank}`);
      const approvedBefore = approvedVersionIds.length;
      await generateOne(pick, productKey, {
        publicationRole: NEW_RELEASE_PUBLICATION_ROLE,
        recommendedForDay: dayKey,
        newReleaseRank: pick.newRank ?? null,
      });
      newReleaseStatus = systemStop
        ? "SYSTEM_STOP"
        : approvedVersionIds.length > approvedBefore
          ? "APPROVED"
          : "NOT_APPROVED";
    }
  }

  for (let i = 0; i < toGenerate && !systemStop; i++) {
    let produced = false;
    for (let attempt = 0; attempt < 8 && !produced && !systemStop; attempt++) {
      const remaining = retryEligiblePool.filter((c) => {
        const key = normalizeProductKey(c.canonicalId);
        return !key || !usedThisBatch.has(key);
      });
      if (remaining.length === 0) {
        held.push({ canonicalId: "-", reason: "EMPTY_ELIGIBLE_POOL" });
        break;
      }

      const plan = planDailyChannels({
        pool: remaining,
        mixWeights: daily.mixWeights,
        releaseAge: daily.releaseAge,
        recentBlogMix: recentMix,
        channelHistory,
        channelDuplicate: daily.channelDuplicate,
        dayKey: `${dayKey}-stock-${i}-${attempt}`,
        blogRecentActressKeys,
        minTotalScore: 20,
        minSampleImages: 3,
        minEvidenceRichness: 0.25,
        now,
      });

      const selected = plan.blog.selection.selected;
      if (!selected || plan.blog.blocked) {
        held.push({
          canonicalId: selected?.canonicalId ?? "-",
          reason: plan.blog.blockReason ?? "BLOG_BLOCKED",
        });
        break;
      }

      const productKey = normalizeProductKey(selected.canonicalId) ?? selected.canonicalId;
      usedThisBatch.add(productKey);
      logger.info(
        `publication_priority channel=WP cid=${selected.canonicalId} recommended=${publicationPriorityClass(selected) === "RECOMMENDED" ? "YES" : "NO"} class=${publicationPriorityClass(selected)} sources=${demandPriorityReason(selected)} selected=WP skip=-`,
      );

      produced = await generateOne(selected, productKey);
    }
  }

  const unusedAfter = await countUnusedApprovedStock(deps.database.prisma);

  if (fanzaImageTermsVerifiedFromEnv() && (generated > 0 || unusedAfter > 0)) {
    await confirmFanzaAffiliateImageTerms({
      prisma: deps.database.prisma,
      iConfirmChecklist: true,
      actor: "stock-generation-worker",
      contentVersionLimit: 500,
    });
  }

  return {
    skipped: false,
    skipReason: null,
    unusedApprovedBefore: unusedBefore,
    unusedApprovedAfter: await countUnusedApprovedStock(deps.database.prisma),
    minStock: runtime.minApprovedStock,
    batchLimit: runtime.generationBatch,
    analysisOk,
    analysisExecuted,
    analysisCandidates,
    generated,
    reviewPassed,
    excludedAsDuplicate,
    held,
    approvedVersionIds,
    recommended: { status: recommendedStatus, canonicalId: recommendedCid },
    newRelease: { status: newReleaseStatus, canonicalId: newReleaseCid },
    systemStop,
  };
}
