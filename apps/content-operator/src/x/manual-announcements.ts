/**
 * Posts that the user wrote and approved for a fixed time (e.g. the えろがる pre-release notices, 2026-12-08).
 * They live in SystemSetting `x.manualAnnouncements` so the always-on scheduler posts them, not the user's Mac.
 * Independent of X_RELEASE_MODE: each entry is an explicit one-off approval. One post per tick, never retried
 * after an attempt whose outcome is unknown (no double posts).
 */
import type { PrismaClient } from "@ai-affiliate/database";
import type { AppConfig } from "@ai-affiliate/config";
import type { Logger } from "@ai-affiliate/shared";
import { createLiveStack } from "./live/index.js";

export const MANUAL_ANNOUNCEMENTS_KEY = "x.manualAnnouncements";
const MAX_ATTEMPTS = 3;

export type ManualAnnouncement = {
  id: string;
  postAt: string;
  text: string;
  image?: { mimeType: string; base64: string } | null;
  /** Images X fetches by URL (at most 4), e.g. the package images of a round-up post. */
  imageUrls?: string[];
  /** Posted as a reply to the root, e.g. "PR\n詳しい紹介はこちら\n<article URL>". */
  reply?: string | null;
  /** Nothing is posted until this page answers 200 (the WordPress article it points to is live). */
  waitForUrl?: string | null;
  status: "PENDING" | "POSTING" | "POSTED" | "FAILED";
  replyStatus?: "PENDING" | "POSTED" | "FAILED";
  replyAttempts?: number;
  replyPostId?: string;
  attempts?: number;
  postedAt?: string;
  postId?: string;
  postUrl?: string;
  error?: string;
};

type Poster = {
  uploadMedia(request: { sourceUrl: string; bytes?: Uint8Array; mimeType?: string; idempotencyKey: string }): Promise<{ mediaId: string }>;
  createPost(request: {
    text: string;
    mediaIds?: string[];
    replyToPostId?: string;
    idempotencyKey: string;
  }): Promise<{ postId: string; postUrl?: string }>;
};

type PageCheck = (url: string) => Promise<boolean>;

const pageIsLive: PageCheck = async (url) => {
  try {
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return res.status === 200;
  } catch {
    return false;
  }
};

export function pickDueAnnouncement(list: ManualAnnouncement[], now: Date): ManualAnnouncement | null {
  return (
    list
      .filter(
        (a) =>
          (a.status === "PENDING" || (a.status === "POSTED" && a.replyStatus === "PENDING")) &&
          Date.parse(a.postAt) <= now.getTime(),
      )
      .sort((a, b) => Date.parse(a.postAt) - Date.parse(b.postAt))[0] ?? null
  );
}

export async function runDueManualAnnouncement(deps: {
  prisma: PrismaClient;
  config: AppConfig;
  logger: Logger;
  now: Date;
  poster?: Poster;
  pageCheck?: PageCheck;
}): Promise<{ posted: string | null }> {
  const row = await deps.prisma.systemSetting.findUnique({ where: { key: MANUAL_ANNOUNCEMENTS_KEY } });
  const list = Array.isArray(row?.value) ? (row.value as unknown as ManualAnnouncement[]) : [];
  const due = pickDueAnnouncement(list, deps.now);
  if (!due) return { posted: null };

  const save = () =>
    deps.prisma.systemSetting.update({
      where: { key: MANUAL_ANNOUNCEMENTS_KEY },
      data: { value: list as unknown as object },
    });
  if (due.status === "PENDING" && due.waitForUrl && !(await (deps.pageCheck ?? pageIsLive)(due.waitForUrl))) {
    deps.logger.info(`manual announcement waiting id=${due.id} page not live yet`);
    return { posted: null };
  }

  const poster =
    deps.poster ??
    createLiveStack({
      config: { ...deps.config, xReleaseMode: "LIMITED" },
      prisma: deps.prisma,
      allowWrites: true,
    }).provider;
  if (due.status === "POSTED") {
    await postReply(due, poster, save, deps.logger);
    return { posted: null };
  }

  due.status = "POSTING";
  due.attempts = (due.attempts ?? 0) + 1;
  await save();

  try {
    const mediaIds: string[] = [];
    if (due.image?.base64) {
      const media = await poster.uploadMedia({
        sourceUrl: `manual-announcement:${due.id}`,
        bytes: new Uint8Array(Buffer.from(due.image.base64, "base64")),
        mimeType: due.image.mimeType,
        idempotencyKey: `manual-announcement:${due.id}:media`,
      });
      mediaIds.push(media.mediaId);
    }
    for (const [i, url] of (due.imageUrls ?? []).slice(0, 4 - mediaIds.length).entries()) {
      const media = await poster.uploadMedia({
        sourceUrl: url,
        idempotencyKey: `manual-announcement:${due.id}:media:${i}`,
      });
      mediaIds.push(media.mediaId);
    }
    const post = await poster.createPost({
      text: due.text,
      ...(mediaIds.length ? { mediaIds } : {}),
      idempotencyKey: `manual-announcement:${due.id}`,
    });
    due.status = "POSTED";
    due.postedAt = deps.now.toISOString();
    due.postId = post.postId;
    due.postUrl = post.postUrl;
    due.image = null;
    delete due.error;
    if (due.reply) due.replyStatus = "PENDING";
    await save();
    deps.logger.info(`manual announcement posted id=${due.id} post=${post.postId}`);
    if (due.reply) await postReply(due, poster, save, deps.logger);
    return { posted: due.id };
  } catch (error) {
    due.error = String(error).slice(0, 300);
    due.status = (due.attempts ?? 0) < MAX_ATTEMPTS ? "PENDING" : "FAILED";
    await save();
    deps.logger.warn(`manual announcement failed id=${due.id} attempts=${due.attempts}: ${due.error}`);
    return { posted: null };
  }
}

/** The root is already up; a failed reply is retried on later ticks up to the attempt cap. */
async function postReply(
  due: ManualAnnouncement,
  poster: Poster,
  save: () => Promise<unknown>,
  logger: Logger,
): Promise<void> {
  if (!due.reply || !due.postId) return;
  due.replyAttempts = (due.replyAttempts ?? 0) + 1;
  try {
    const reply = await poster.createPost({
      text: due.reply,
      replyToPostId: due.postId,
      idempotencyKey: `manual-announcement:${due.id}:reply`,
    });
    due.replyStatus = "POSTED";
    due.replyPostId = reply.postId;
    delete due.error;
    logger.info(`manual announcement reply posted id=${due.id} post=${reply.postId}`);
  } catch (error) {
    due.error = String(error).slice(0, 300);
    due.replyStatus = due.replyAttempts < MAX_ATTEMPTS ? "PENDING" : "FAILED";
    logger.warn(`manual announcement reply failed id=${due.id} attempts=${due.replyAttempts}: ${due.error}`);
  }
  await save();
}
