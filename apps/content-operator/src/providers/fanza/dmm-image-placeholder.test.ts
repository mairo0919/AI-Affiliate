import { describe, expect, it } from "vitest";
import type { ArticleImage } from "../../generation/article-images.js";
import {
  dmmWorkImagesNotReady,
  dropDmmPlaceholderImages,
  isDmmPlaceholderImage,
} from "./dmm-image-placeholder.js";

const NP = "https://imgsrc.dmm.com/pics/mono/movie/n/now_printing/now_printing.jpg?w=800";

function fakeFetch(placeholders: string[], fail: string[] = []) {
  return async (url: string) => {
    if (fail.some((f) => url.includes(f))) throw new Error("network");
    const np = placeholders.some((p) => url.includes(p));
    return { status: np ? 302 : 200, headers: new Headers(np ? { location: NP } : {}) };
  };
}

function img(role: ArticleImage["role"], file: string): ArticleImage {
  return {
    role,
    sourceUrl: `https://pics.dmm.co.jp/digital/video/abc00001/${file}`,
    imageType: role === "hero" ? "main_large" : "sample",
    alt: file,
    researchImageId: null,
    usageStatus: "ALLOWED",
    provenance: "research_image",
    displayMode: "url_reference",
  };
}

describe("DMM NOW PRINTING images", () => {
  it("counts only a redirect to now_printing", async () => {
    expect(await isDmmPlaceholderImage("https://x/abcpl.jpg", fakeFetch(["abcpl"]))).toBe(true);
    expect(await isDmmPlaceholderImage("https://x/abcjp-1.jpg", fakeFetch(["abcpl"]))).toBe(false);
    expect(await isDmmPlaceholderImage("https://x/abcpl.jpg", fakeFetch([], ["abcpl"]))).toBe(false);
  });

  it("makes the first real sample the hero when the package is a stand-in", async () => {
    const out = await dropDmmPlaceholderImages(
      [img("hero", "abc00001pl.jpg"), img("auxiliary", "abc00001jp-1.jpg"), img("auxiliary", "abc00001jp-2.jpg")],
      fakeFetch(["pl.jpg"]),
    );
    expect(out.dropped).toBe(1);
    expect(out.images.map((i) => [i.role, i.alt])).toEqual([
      ["hero", "abc00001jp-1.jpg"],
      ["auxiliary", "abc00001jp-2.jpg"],
    ]);
  });

  it("leaves nothing when every image is a stand-in", async () => {
    const out = await dropDmmPlaceholderImages(
      [img("hero", "abc00001pl.jpg"), img("auxiliary", "abc00001jp-1.jpg")],
      fakeFetch(["abc00001"]),
    );
    expect(out.images).toEqual([]);
  });

  it("holds a work only when both package and first sample are stand-ins", async () => {
    expect(await dmmWorkImagesNotReady("vrkm02018", fakeFetch(["vrkm02018"]))).toBe(true);
    expect(await dmmWorkImagesNotReady("tsds43136", fakeFetch(["tsds43136pl"]))).toBe(false);
  });
});
