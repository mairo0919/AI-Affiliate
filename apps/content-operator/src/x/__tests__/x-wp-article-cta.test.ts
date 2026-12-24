import { describe, expect, it } from "vitest";
import { publishedWordPressArticleUrl } from "../canonical-x-source.js";
import { outgoingXPostText, publicationUnitDisclosureMissing } from "../ops/pre-publish-guard.js";
import {
  assertWordPressArticleXDestination,
  blockedDestinationDetail,
  composeWordPressArticleCtaBody,
  isNormalOfficialCtaBody,
  isWordPressArticleCtaBody,
} from "../x-normal-destination.js";
import { composeXThreadPublication } from "../x-thread-publication.js";

const ARTICLE = "https://otonaselect.net/?p=1614";

describe("X reply links to the published WordPress article (2026-12-07)", () => {
  it("accepts only an article on our host and moves the legacy host to the public one", () => {
    expect(assertWordPressArticleXDestination(ARTICLE)).toEqual({ ok: true, url: ARTICLE });
    expect(assertWordPressArticleXDestination("http://otonaselect.mixh.jp/?p=1614")).toEqual({ ok: true, url: ARTICLE });
    expect(assertWordPressArticleXDestination("https://otonaselect.net/").ok).toBe(false);
    expect(assertWordPressArticleXDestination("https://video.dmm.co.jp/av/content/?id=abc00001").ok).toBe(false);
    expect(assertWordPressArticleXDestination("https://otonaselect.net/?p=1&af_id=example").ok).toBe(false);
  });

  it("gives a URL only for a published article", () => {
    expect(publishedWordPressArticleUrl({ wpStatus: "publish", publishedBlogUrl: ARTICLE })).toBe(ARTICLE);
    expect(publishedWordPressArticleUrl({ wpStatus: "future", publishedBlogUrl: ARTICLE })).toBeNull();
    expect(publishedWordPressArticleUrl({ wpStatus: "publish", publishedBlogUrl: null })).toBeNull();
    expect(publishedWordPressArticleUrl(null)).toBeNull();
  });

  it("keeps ROOT URL-free and puts the PR-labelled article link in the reply", () => {
    const posts = composeXThreadPublication({
      strategy: "WP_ARTICLE",
      parentBody: "本文です https://example.com/x",
      wpUrl: ARTICLE,
      fanzaUrl: null,
    });
    expect(posts).toHaveLength(2);
    expect(posts[0]).toMatchObject({ role: "ROOT", body: "本文です", linkKind: "none" });
    expect(posts[1]).toMatchObject({ role: "CTA", replyToSequence: 1, linkKind: "wp" });
    expect(posts[1]!.body).toBe(`PR\n詳しい紹介はこちら\n${ARTICLE}`);
    expect(isWordPressArticleCtaBody(posts[1]!.body)).toBe(true);
    expect(composeXThreadPublication({ strategy: "WP_ARTICLE", parentBody: "本文", wpUrl: null, fanzaUrl: null })).toEqual([]);
  });

  it("recognizes only the exact article reply and leaves its text and disclosure as they are", () => {
    const body = composeWordPressArticleCtaBody(ARTICLE);
    expect(isWordPressArticleCtaBody(`${body}\nhttps://al.dmm.co.jp/?af_id=example`)).toBe(false);
    expect(isWordPressArticleCtaBody(`詳しい紹介はこちら\n${ARTICLE}`)).toBe(false);
    expect(isWordPressArticleCtaBody(`PR\n詳しいレビューはこちら\n${ARTICLE}`)).toBe(true);
    expect(isNormalOfficialCtaBody(body)).toBe(false);
    expect(blockedDestinationDetail(body)).toBeNull();
    expect(outgoingXPostText({ body, role: "CTA", disclosure: "PR" })).toBe(body);
    expect(publicationUnitDisclosureMissing({ disclosure: "PR", bodies: ["本文", body] })).toBe(false);
  });
});
