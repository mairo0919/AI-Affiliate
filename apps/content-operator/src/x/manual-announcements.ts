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
  status: "PENDING" | "POSTING" | "POSTED" | "FAILED";
  attempts?: number;
  postedAt?: string;
  postId?: string;
  postUrl?: string;
  error?: string;
};

type Poster = {
  uploadMedia(request: { sourceUrl: string; bytes: Uint8Array; mimeType: string; idempotencyKey: string }): Promise<{ mediaId: string }>;
  createPost(request: { text: string; mediaIds?: string[]; idempotencyKey: string }): Promise<{ postId: string; postUrl?: string }>;
};

export function pickDueAnnouncement(list: ManualAnnouncement[], now: Date): ManualAnnouncement | null {
  return (
    list
      .filter((a) => a.status === "PENDING" && Date.parse(a.postAt) <= now.getTime())
      .sort((a, b) => Date.parse(a.postAt) - Date.parse(b.postAt))[0] ?? null
  );
}

export async function runDueManualAnnouncement(deps: {
  prisma: PrismaClient;
  config: AppConfig;
  logger: Logger;
  now: Date;
  poster?: Poster;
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
  due.status = "POSTING";
  due.attempts = (due.attempts ?? 0) + 1;
  await save();

  const poster =
    deps.poster ??
    createLiveStack({
      config: { ...deps.config, xReleaseMode: "LIMITED" },
      prisma: deps.prisma,
      allowWrites: true,
    }).provider;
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
    await save();
    deps.logger.info(`manual announcement posted id=${due.id} post=${post.postId}`);
    return { posted: due.id };
  } catch (error) {
    due.error = String(error).slice(0, 300);
    due.status = (due.attempts ?? 0) < MAX_ATTEMPTS ? "PENDING" : "FAILED";
    await save();
    deps.logger.warn(`manual announcement failed id=${due.id} attempts=${due.attempts}: ${due.error}`);
    return { posted: null };
  }
}
