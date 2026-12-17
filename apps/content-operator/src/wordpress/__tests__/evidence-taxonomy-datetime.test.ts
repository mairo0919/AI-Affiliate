import { describe, expect, it } from "vitest";
import {
  deriveSeriesNamesFromEvidence,
  deriveWordPressTaxonomyFromEvidence,
  normalizeTaxonomyDisplayName,
  PRODUCT_ARTICLE_CATEGORY_FALLBACK,
} from "../evidence-taxonomy.js";
import {
  isWordPressTimezoneTokyo,
  resolveWordPressPostDates,
} from "../wordpress-datetime.js";
import {
  buildWordPressSeoAttach,
  normalizeProductCanonicalId,
} from "../wordpress-seo-attach.js";

describe("evidence-taxonomy", () => {
  it("attaches multiple performers", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "共演作",
      labels: [
        { type: "actress", name: "奥田咲" },
        { type: "actress", name: "三上悠亜" },
      ],
    });
    expect(d.performers).toEqual(["奥田咲", "三上悠亜"]);
  });

  it("keeps official series and never invents attribute series", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "奥田咲とエスワンベスト第6弾",
      labels: [
        { type: "actress", name: "奥田咲" },
        { type: "series", name: "エスワン" },
        { type: "genre", name: "ベスト・総集編" },
      ],
    });
    expect(d.seriesNames).toEqual(["エスワン"]);
    expect(d.seriesNames).not.toContain("ベスト・総集編");
    expect(d.categories).toContain("ベスト・総集編");
    expect(d.tags).toEqual(expect.arrayContaining(["ベスト", "総集編"]));
    expect(d.tags).not.toContain("奥田咲");
    expect(d.performers).toContain("奥田咲");
  });

  it("normalizes BEST/ベスト/総集編 synonyms for category display", () => {
    expect(normalizeTaxonomyDisplayName("BEST")).toBe("ベスト・総集編");
    expect(normalizeTaxonomyDisplayName("ベスト盤")).toBe("ベスト・総集編");
    expect(normalizeTaxonomyDisplayName("総集編")).toBe("ベスト・総集編");
    expect(normalizeTaxonomyDisplayName("エスワン")).toBe("エスワン");
  });

  it("does not invent debut/complete as series from title alone", () => {
    expect(
      deriveSeriesNamesFromEvidence({
        title: "新人DEBUT記念",
        labels: [],
      }),
    ).toEqual([]);
    expect(
      deriveSeriesNamesFromEvidence({
        title: "完全版パッケージ",
        labels: [],
      }),
    ).toEqual([]);
    expect(
      deriveSeriesNamesFromEvidence({
        title: "作品",
        labels: [{ type: "series", name: "やっぱり女" }],
      }),
    ).toEqual(["やっぱり女"]);
  });

  it("infers 単体作品 instead of 作品紹介 when genre is missing", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "ある作品の紹介",
      labels: [{ type: "actress", name: "奥田咲" }],
    });
    expect(d.categories).toEqual(["単体作品"]);
    expect(d.categories).not.toContain(PRODUCT_ARTICLE_CATEGORY_FALLBACK);
    expect(d.notes.some((n) => n.includes("category_inferred_単体作品"))).toBe(true);
  });

  it("infers 企画 for multi-cast titles without format genre", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "厳選！街角シロウト娘 激エロ美女を大放出！20人300分",
      labels: [
        { type: "actress", name: "A" },
        { type: "actress", name: "B" },
      ],
    });
    expect(d.categories).toEqual(["企画"]);
    expect(d.categories).not.toContain(PRODUCT_ARTICLE_CATEGORY_FALLBACK);
  });

  it("prefers official genre labels for categories over title-only fallback", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "ある作品の紹介",
      labels: [
        { type: "actress", name: "奥田咲" },
        { type: "genre", name: "単体作品" },
        { type: "genre", name: "巨乳" },
      ],
    });
    expect(d.categories).toEqual(["単体作品"]);
    expect(d.categories).not.toContain(PRODUCT_ARTICLE_CATEGORY_FALLBACK);
    expect(d.tags).toEqual(expect.arrayContaining(["巨乳"]));
    expect(d.notes.some((n) => n.includes("category_from_official_genre"))).toBe(true);
  });

  it("supports multiple categories", () => {
    const multi = deriveWordPressTaxonomyFromEvidence({
      title: "VR企画",
      labels: [
        { type: "genre", name: "VR" },
        { type: "genre", name: "企画" },
      ],
    });
    expect(multi.categories).toEqual(expect.arrayContaining(["VR", "企画"]));
  });

  it("drops FANZA's parenthesized reading from tag names (2026-12-17: BAZOOKA and BAZOOKA（バズーカ）)", () => {
    const d = deriveWordPressTaxonomyFromEvidence({
      title: "作品",
      labels: [
        { type: "maker", name: "BAZOOKA（バズーカ）" },
        { type: "label", name: "million(ミリオン)" },
        { type: "genre", name: "巨乳" },
      ],
    });
    expect(d.tags).toEqual(expect.arrayContaining(["BAZOOKA", "million", "巨乳"]));
    expect(d.tags.some((t) => /[（(]/.test(t))).toBe(false);
  });

  it("does not invent from empty evidence", () => {
    const empty = deriveWordPressTaxonomyFromEvidence({ title: "", labels: [] });
    expect(empty.categories).toEqual([]);
    expect(empty.tags).toEqual([]);
    expect(empty.seriesNames).toEqual([]);
  });
});

describe("provider-agnostic product keys", () => {
  it("normalizes provider-prefixed and suffix variants to same key", () => {
    expect(normalizeProductCanonicalId("fanza:ofje00230")).toBe("ofje00230");
    expect(normalizeProductCanonicalId("OFJE00230-run1")).toBe("ofje00230");
    expect(normalizeProductCanonicalId("amazon:B0TEST123")).toBe("b0test123");
  });
});

describe("wordpress-seo-attach multi-series", () => {
  it("builds multiple seriesList entries", () => {
    const attach = buildWordPressSeoAttach({
      title: "x",
      seriesNames: ["エスワン", "ベスト・総集編"],
      performers: ["奥田咲"],
      categories: ["ベスト・総集編"],
      tags: ["奥田咲", "ベスト"],
      productCanonicalId: "fanza:ofje00230",
    });
    expect(attach.seriesList.map((s) => s.name)).toEqual(["エスワン"]);
    expect(attach.series?.name).toBe("エスワン");
    expect(attach.productCanonicalId).toBe("ofje00230");
  });
});

describe("wordpress-datetime", () => {
  it("emits Tokyo local date and UTC date_gmt without double offset", () => {
    const instant = new Date("2026-09-09T06:00:00.000Z");
    const fields = resolveWordPressPostDates(instant, "Asia/Tokyo");
    expect(fields.date).toBe("2026-09-09T15:00:00");
    expect(fields.date_gmt).toBe("2026-09-09T06:00:00");
  });

  it("detects Asia/Tokyo timezone settings", () => {
    expect(isWordPressTimezoneTokyo({ timezone: "Asia/Tokyo" })).toBe(true);
    expect(isWordPressTimezoneTokyo({ timezone_string: "", gmt_offset: 9 })).toBe(true);
  });
});
