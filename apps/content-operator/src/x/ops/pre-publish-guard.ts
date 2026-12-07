import type { AppConfig } from "@ai-affiliate/config";
import { xBodyBlocksFanzaDirect } from "../../adapters/affiliate/fanza-affiliate-provider.js";
import {
  blockedDestinationDetail,
  isNormalOfficialCtaBody,
  isWordPressArticleCtaBody,
} from "../x-normal-destination.js";
import type {
  ContentRepository,
  PublicationWithPosts,
  XOpsRepository,
  XOptimizationRepository,
  XPublicationRepository,
} from "@ai-affiliate/database";
import { findPublicationBodyDuplicate, hashProductKey } from "@ai-affiliate/database";
import { XCharacterCounter } from "../character-counter.js";
import { tokyoParts } from "../optimization/feature-extractor.js";

export interface PrePublishIssue {
  code: string;
  message: string;
  blocking: boolean;
}

export interface PrePublishContext {
  publication: PublicationWithPosts;
  productKey: string;
  candidateType?: string | null;
  recommendationId?: string | null;
  applicationId?: string | null;
  accountId?: string | null;
  phase: "create" | "schedule" | "publish" | "retry";
  actorType?: "SYSTEM" | "ADMIN" | "SCHEDULER" | "CLI";
  cooldownOverrideReason?: string | null;
  /** Migration canary only. Scheduler publish stays blocked while PUBLISHING_PAUSED is set. */
  allowWhilePublishingPaused?: boolean;
}

export interface PrePublishResult {
  ok: boolean;
  issues: PrePublishIssue[];
  dryRun: boolean;
  skipProvider: boolean;
  releaseMode: AppConfig["xReleaseMode"];
  killSwitch: boolean;
}

export interface XPrePublishGuardDeps {
  config: AppConfig;
  contents: ContentRepository;
  publications: XPublicationRepository;
  ops: XOpsRepository;
  optimization?: XOptimizationRepository;
  now?: () => Date;
}

/**
 * #PR is not the required token. A plain-text "PR" label, or 広告 / アフィリエイト,
 * is a clear ad disclosure. Legacy #PR still counts, but new copy must not emit it.
 */
export function normalizeDisclosureLabel(disclosure: string | null | undefined): string {
  const trimmed = disclosure?.trim() ?? "";
  if (/^#PR$/i.test(trimmed)) return "PR";
  return trimmed;
}

export function stripLegacyHashPr(body: string): string {
  return body
    .replace(/#PR\b/gi, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Text actually sent to createPost.
 * Frozen snapshots may still end the CTA with #PR. That hashtag is removed
 * here, and the commercial reply gets the plain PR label. ROOT copy is not
 * given a disclosure line.
 */
export function outgoingXPostText(input: {
  body: string;
  role: string;
  disclosure: string | null | undefined;
}): string {
  const cleaned = stripLegacyHashPr(input.body);
  if (isNormalOfficialCtaBody(cleaned)) return cleaned;
  const commercial = input.role === "CTA" || input.role === "HUB";
  if (!commercial) return cleaned;
  const label = normalizeDisclosureLabel(input.disclosure);
  if (!label) return cleaned;
  if (hasClearAdDisclosure(cleaned) || cleaned.includes(label)) return cleaned;
  return `${label}\n${cleaned}`.trim();
}

/** True when the text clearly says the post is an ad. Does not require the #PR hashtag. */
export function hasClearAdDisclosure(text: string): boolean {
  if (/アフィリエイト|広告/.test(text)) return true;
  if (/(?:^|[\s　\n])PR(?=$|[\s　\n])/i.test(text)) return true;
  if (/(?:^|[\s　\n])#PR(?=$|[\s　\n])/i.test(text)) return true;
  return false;
}

/**
 * Disclosure is required on the publication unit (parent + replies), not on the parent alone.
 * Returns true when no clear ad disclosure is present.
 */
export function publicationUnitDisclosureMissing(input: {
  disclosure: string | null | undefined;
  bodies: string[];
}): boolean {
  const disclosure = input.disclosure?.trim() ?? "";
  if (!disclosure || input.bodies.length === 0) return false;
  if (
    input.bodies.some((body) => isNormalOfficialCtaBody(body)) &&
    input.bodies.every((body) => blockedDestinationDetail(body) == null)
  ) {
    return false;
  }
  const unitText = input.bodies.join("\n");
  if (hasClearAdDisclosure(unitText)) return false;
  const label = normalizeDisclosureLabel(disclosure);
  if (label && label !== "PR" && unitText.includes(label)) return false;
  return true;
}

function affiliateIdFromText(text: string): string | null {
  for (const match of text.matchAll(/https?:\/\/[^\s)]+/giu)) {
    try {
      const id = new URL(match[0]).searchParams.get("af_id")?.trim();
      if (id) return id;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export class XPrePublishGuard {
  private readonly now: () => Date;
  private readonly counter: XCharacterCounter;

  constructor(private readonly deps: XPrePublishGuardDeps) {
    this.now = deps.now ?? (() => new Date());
    this.counter = new XCharacterCounter(deps.config.xUrlWeightedLength);
  }

  async evaluate(ctx: PrePublishContext): Promise<PrePublishResult> {
    const issues: PrePublishIssue[] = [];
    const releaseMode = this.deps.config.xReleaseMode;
    const envKill = this.deps.config.xGlobalKillSwitch;
    const dbKill = await this.deps.ops.isControlActive("GLOBAL_KILL_SWITCH", this.now());
    const dbPaused = await this.deps.ops.isControlActive("PUBLISHING_PAUSED", this.now());
    const killSwitch = envKill || dbKill || (dbPaused && !ctx.allowWhilePublishingPaused);
    const wpHosts = this.deps.config.wordpressBaseUrl
      ? [this.deps.config.wordpressBaseUrl]
      : [];
    // 2026-12-07 user decision: X posts only works with a published WP article, and the CTA reply
    // is the one place a WordPress URL may appear. Older reservations without it are not posted.
    const wpArticleCta = (post: { role: string; body: string }) =>
      post.role === "CTA" && isWordPressArticleCtaBody(post.body);
    if (!ctx.publication.posts.some(wpArticleCta)) {
      issues.push({
        code: "NO_PUBLISHED_WP_ARTICLE",
        message: "publication has no reply linking to a published WordPress article",
        blocking: true,
      });
    }
    for (const post of ctx.publication.posts) {
      if (!wpArticleCta(post) && xBodyBlocksFanzaDirect(post.body, wpHosts)) {
        issues.push({
          code: "LEGACY_WP_CTA",
          message: `seq=${post.sequence} wordpress destination is not allowed on X`,
          blocking: true,
        });
      }
      const destination = blockedDestinationDetail(post.body);
      if (destination) {
        issues.push({
          code: "BLOCKED_INVALID_X_DESTINATION",
          message: `seq=${post.sequence} ${destination}`,
          blocking: true,
        });
      }
      const affiliateId = affiliateIdFromText(post.body);
      const wpAffiliateId = this.deps.config.dmmAffiliateId?.trim();
      const xAffiliateId = this.deps.config.dmmXAffiliateId?.trim();
      if (affiliateId && wpAffiliateId && affiliateId === wpAffiliateId) {
        issues.push({
          code: "WP_AFFILIATE_ID_ON_X",
          message: `seq=${post.sequence} wordpress affiliate id is not allowed on X`,
          blocking: true,
        });
      }
      if (affiliateId && xAffiliateId && affiliateId !== xAffiliateId) {
        issues.push({
          code: "X_AFFILIATE_ID_MISMATCH",
          message: `seq=${post.sequence} affiliate id is not the X site id`,
          blocking: true,
        });
      }
    }

    const content = await this.deps.contents.findGeneratedContentById(
      ctx.publication.generatedContentId,
    );
    if (!content) {
      issues.push({ code: "CONTENT_MISSING", message: "generated content missing", blocking: true });
    } else {
      if (content.status !== "READY_TO_PUBLISH") {
        issues.push({
          code: "CONTENT_NOT_READY",
          message: `content status=${content.status}`,
          blocking: true,
        });
      }
      const blockingIssues = (content.validationIssues ?? []).filter(
        (i) => i.severity === "BLOCKING",
      );
      if (blockingIssues.length > 0) {
        issues.push({
          code: "VALIDATION_BLOCKING",
          message: `${blockingIssues.length} unresolved BLOCKING issues`,
          blocking: true,
        });
      }
      const affiliateUrl = content.affiliateUrl?.trim() ?? "";
      if (
        affiliateUrl &&
        !ctx.publication.posts.some((post) => post.body.includes(affiliateUrl))
      ) {
        issues.push({
          code: "AFFILIATE_URL_MISMATCH",
          message: "affiliateUrl missing from publication unit",
          blocking: true,
        });
      }
    }

    const disclosure = this.deps.config.xAffiliateDisclosure;
    if (
      publicationUnitDisclosureMissing({
        disclosure,
        bodies: ctx.publication.posts.map((post) => post.body),
      })
    ) {
      issues.push({ code: "DISCLOSURE_MISSING", message: "disclosure missing", blocking: true });
    }

    for (const post of ctx.publication.posts) {
      const weighted = this.counter.count(post.body).weightedLength;
      if (weighted > this.deps.config.xMaxWeightedLength) {
        issues.push({
          code: "WEIGHTED_LENGTH",
          message: `seq=${post.sequence} weightedLength=${weighted}`,
          blocking: true,
        });
      }
    }

    // reply refs
    const sequences = new Set(ctx.publication.posts.map((p) => p.sequence));
    for (const post of ctx.publication.posts) {
      if (post.replyToSequence != null && !sequences.has(post.replyToSequence)) {
        issues.push({
          code: "INVALID_REPLY_REF",
          message: `invalid replyToSequence=${post.replyToSequence}`,
          blocking: true,
        });
      }
    }

    if (
      ctx.publication.status === "CANCELLED" ||
      ctx.publication.status === "DELETED"
    ) {
      issues.push({
        code: "PUBLICATION_CANCELLED",
        message: `status=${ctx.publication.status}`,
        blocking: true,
      });
    }

    // product cooldown — skip when this publication is the one that reserved the product
    // (scheduled path previously set nextEligibleAt at create time, which blocked due publish).
    const state = await this.deps.ops.findProductState(ctx.productKey);
    if (state?.nextEligibleAt && state.nextEligibleAt.getTime() > this.now().getTime()) {
      const ownsReservation = state.lastPublicationId === ctx.publication.id;
      if (!ownsReservation && !ctx.cooldownOverrideReason) {
        issues.push({
          code: "PRODUCT_COOLDOWN",
          message: `nextEligibleAt=${state.nextEligibleAt.toISOString()}`,
          blocking: true,
        });
      }
    }

    if (ctx.phase === "publish" || ctx.phase === "retry" || ctx.phase === "schedule") {
      const reservation = await this.deps.ops.findReservationByPublication(
        ctx.publication.id,
      );
      if (!reservation || reservation.status !== "ACTIVE") {
        issues.push({
          code: "RESERVATION_INACTIVE",
          message: `reservation=${reservation?.status ?? "missing"}`,
          blocking: true,
        });
      } else if (reservation.expiresAt.getTime() < this.now().getTime()) {
        issues.push({
          code: "RESERVATION_EXPIRED",
          message: "reservation expired",
          blocking: true,
        });
      }
    }

    // ROOT keeps strict body identity. CTA navigation replies match on
    // destination URL, not the URL-collapsed template hash.
    const since = new Date(
      this.now().getTime() -
        this.deps.config.xPostBodyDuplicateLookbackDays * 24 * 60 * 60 * 1000,
    );
    const candidates = await this.deps.ops.listBodyDuplicateCandidates({
      since,
      excludePublicationId: ctx.publication.id,
    });
    const duplicate = findPublicationBodyDuplicate({
      publicationId: ctx.publication.id,
      scheduledAt: ctx.publication.scheduledAt,
      createdAt: ctx.publication.createdAt,
      now: this.now(),
      lookbackSince: since,
      posts: ctx.publication.posts,
      candidates,
    });
    if (duplicate) {
      issues.push({
        code: "DUPLICATE_BODY",
        message: `duplicate ${duplicate.kind} with publication=${duplicate.publicationId}`,
        blocking: true,
      });
    }

    // recommendation
    if (ctx.recommendationId && this.deps.optimization) {
      const rec = await this.deps.optimization.findRecommendationById(ctx.recommendationId);
      if (!rec || rec.status !== "APPROVED" && rec.status !== "APPLIED") {
        issues.push({
          code: "RECOMMENDATION_NOT_APPROVED",
          message: `recommendation status=${rec?.status ?? "missing"}`,
          blocking: true,
        });
      }
    }

    // release mode
    if (releaseMode === "DISABLED" && (ctx.phase === "publish" || ctx.phase === "retry")) {
      issues.push({
        code: "RELEASE_DISABLED",
        message: "X_RELEASE_MODE=DISABLED",
        blocking: true,
      });
    }

    if (releaseMode === "ALLOWLIST" || releaseMode === "LIMITED" || releaseMode === "FULL") {
      const allowedStrategies = this.deps.config.xReleaseAllowedStrategies;
      if (
        allowedStrategies.length > 0 &&
        !allowedStrategies.includes(ctx.publication.strategyType)
      ) {
        issues.push({
          code: "STRATEGY_NOT_ALLOWED",
          message: `strategy ${ctx.publication.strategyType} not in allowlist`,
          blocking: true,
        });
      }
      const allowedCandidates = this.deps.config.xReleaseAllowedCandidateTypes;
      if (
        allowedCandidates.length > 0 &&
        ctx.candidateType &&
        !allowedCandidates.includes(ctx.candidateType.toUpperCase())
      ) {
        issues.push({
          code: "CANDIDATE_TYPE_NOT_ALLOWED",
          message: `candidateType ${ctx.candidateType} not allowed`,
          blocking: true,
        });
      }
      const allowedAccounts = this.deps.config.xReleaseAllowedAccountIds;
      if (
        releaseMode === "ALLOWLIST" &&
        allowedAccounts.length > 0 &&
        ctx.accountId &&
        !allowedAccounts.includes(ctx.accountId)
      ) {
        issues.push({
          code: "ACCOUNT_NOT_ALLOWED",
          message: "account not in allowlist",
          blocking: true,
        });
      }
    }

    if (
      (releaseMode === "LIMITED" || releaseMode === "FULL" || releaseMode === "ALLOWLIST") &&
      (ctx.phase === "publish" || ctx.phase === "retry")
    ) {
      const hour = tokyoParts(this.now()).hour;
      const start = this.deps.config.xReleaseAllowedStartHourJst;
      const end = this.deps.config.xReleaseAllowedEndHourJst;
      if (hour < start || hour > end) {
        issues.push({
          code: "OUTSIDE_ALLOWED_HOURS",
          message: `hourJst=${hour} allowed=${start}-${end}`,
          blocking: true,
        });
      }

      const dayStart = tokyoDayStart(this.now());
      const hourStart = new Date(this.now());
      hourStart.setMinutes(0, 0, 0);
      const daily = await this.deps.ops.countPublishedPostsInRange({
        since: dayStart,
        until: this.now(),
        accountId: ctx.accountId,
      });
      const hourly = await this.deps.ops.countPublishedPostsInRange({
        since: hourStart,
        until: this.now(),
        accountId: ctx.accountId,
      });
      if (daily >= this.deps.config.xReleaseDailyPostLimit) {
        issues.push({
          code: "DAILY_LIMIT",
          message: `daily=${daily} limit=${this.deps.config.xReleaseDailyPostLimit}`,
          blocking: true,
        });
      }
      if (hourly >= this.deps.config.xReleaseHourlyPostLimit) {
        issues.push({
          code: "HOURLY_LIMIT",
          message: `hourly=${hourly} limit=${this.deps.config.xReleaseHourlyPostLimit}`,
          blocking: true,
        });
      }
    }

    if (killSwitch && (ctx.phase === "publish" || ctx.phase === "retry")) {
      issues.push({
        code: "KILL_SWITCH",
        message: "publishing paused by kill switch / runtime control",
        blocking: true,
      });
    }

    const policySkipCodes = new Set(["KILL_SWITCH", "RELEASE_DISABLED"]);
    const hardBlocking = issues.filter((i) => i.blocking && !policySkipCodes.has(i.code));
    const dryRun = releaseMode === "DRY_RUN";
    const policySkip =
      releaseMode === "DISABLED" ||
      (killSwitch && (ctx.phase === "publish" || ctx.phase === "retry"));
    const skipProvider = dryRun || policySkip || hardBlocking.length > 0;

    void hashProductKey;
    return {
      ok: hardBlocking.length === 0,
      issues,
      dryRun,
      skipProvider,
      releaseMode,
      killSwitch,
    };
  }
}

function tokyoDayStart(now: Date): Date {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const d = parts.find((p) => p.type === "day")?.value ?? "01";
  // JST midnight as UTC
  return new Date(`${y}-${m}-${d}T00:00:00+09:00`);
}
