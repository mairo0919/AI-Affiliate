/**
 * DMM serves "NOW PRINTING" for package/sample images that are not out yet (pre-orders) or never
 * existed (some works have samples but no package). The URL looks normal; only the redirect target
 * tells. Such images are left out of WordPress posts instead of being shown (user, 2026-12-30:
 * 「TOPに写真が載ってない。これ絶対ダメ」).
 *
 * Only a redirect to now_printing counts. A network error or any other answer keeps the image.
 */

import type { ArticleImage } from "../../generation/article-images.js";

type FetchLike = (url: string, init: RequestInit) => Promise<Pick<Response, "status" | "headers">>;

const PLACEHOLDER_RE = /\/now_printing\//i;
const CHECK_TIMEOUT_MS = 5_000;

export function isDmmPlaceholderLocation(location: string | null | undefined): boolean {
  return typeof location === "string" && PLACEHOLDER_RE.test(location);
}

export async function isDmmPlaceholderImage(
  url: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  if (PLACEHOLDER_RE.test(url)) return true;
  try {
    const res = await fetchImpl(url, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    return res.status >= 300 && res.status < 400 && isDmmPlaceholderLocation(res.headers.get("location"));
  } catch {
    return false;
  }
}

/** Package then first sample image URL of a FANZA video work. */
export function dmmWorkImageUrls(contentId: string): string[] {
  const cid = contentId.trim().toLowerCase();
  const base = `https://pics.dmm.co.jp/digital/video/${cid}/${cid}`;
  return [`${base}pl.jpg`, `${base}jp-1.jpg`];
}

/** True when neither the package nor the first sample image is out yet. */
export async function dmmWorkImagesNotReady(
  contentId: string,
  fetchImpl: FetchLike = fetch,
): Promise<boolean> {
  const checks = await Promise.all(dmmWorkImageUrls(contentId).map((u) => isDmmPlaceholderImage(u, fetchImpl)));
  return checks.every(Boolean);
}

/**
 * Leave placeholder images out. When the hero was one, the first real image becomes the hero.
 */
export async function dropDmmPlaceholderImages(
  images: ArticleImage[],
  fetchImpl: FetchLike = fetch,
): Promise<{ images: ArticleImage[]; dropped: number }> {
  const flags = await Promise.all(images.map((img) => isDmmPlaceholderImage(img.sourceUrl, fetchImpl)));
  const kept = images.filter((_, i) => !flags[i]);
  const dropped = images.length - kept.length;
  if (dropped === 0) return { images, dropped };
  if (kept.length > 0 && !kept.some((img) => img.role === "hero")) {
    kept[0] = { ...kept[0]!, role: "hero" };
  }
  return { images: kept, dropped };
}
