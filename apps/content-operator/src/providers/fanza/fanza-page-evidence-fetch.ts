/**
 * Low-cost FANZA product page fetch for evidence extraction.
 *
 * Production path:
 * 1) direct HTML text fetch (+ age-gate hop if needed)
 * 2) JSON-LD / light DOM parse
 * 3) browser fallback ONLY when JSON-LD Product missing and host is DMM/FANZA
 *
 * Browser fallback aborts media/fonts/images/analytics where possible.
 * Never downloads video binaries.
 */

import type { AppConfig } from "@ai-affiliate/config";
import {
  assertSafeOutboundUrl,
  safeFetchText,
  SafeFetchError,
} from "@ai-affiliate/shared";
import { resolveDmmAgeGate, type AgeGateSessionCookie } from "../../ops/dmm-age-gate.js";
import { isAgeCheckUrl, isDmmFanzaHost } from "../../ops/page-classification.js";
import { canonicalizeResearchUrl } from "../../ops/research-url-canonical.js";
import {
  extractFanzaPageEvidenceFromHtml,
  type FanzaPageEvidence,
  type PageBuyerReview,
} from "./fanza-page-evidence.js";

export type PageEvidenceFetchMode = "html" | "browser_fallback" | "fixture";

/** Sanitized browser outcome. Never includes HTML, cookies, or query secrets. */
export type OfficialPageCaptureClass =
  | "BROWSER_LAUNCH_FAILED"
  | "NAVIGATION_FAILED"
  | "AGE_CHECK_UNRESOLVED"
  | "CLIENT_SHELL_NO_PRODUCT"
  | "PRODUCT_EVIDENCE_PRESENT";

export function summarizeProductUrl(raw: string | null | undefined): string {
  if (!raw) return "-";
  try {
    const url = new URL(raw);
    return `${url.host}${url.pathname}`;
  } catch {
    return "invalid_url";
  }
}

export function classifyOfficialPageCapture(input: {
  launchFailed?: boolean;
  navigationFailed?: boolean;
  finalUrl?: string | null;
  title?: string | null;
  hasProductJsonLd: boolean;
  hasGallery: boolean;
}): OfficialPageCaptureClass {
  if (input.hasProductJsonLd || input.hasGallery) return "PRODUCT_EVIDENCE_PRESENT";
  if (input.launchFailed) return "BROWSER_LAUNCH_FAILED";
  if (input.navigationFailed) return "NAVIGATION_FAILED";
  const hay = `${input.finalUrl ?? ""} ${input.title ?? ""}`;
  if (/age_check|年齢認証/i.test(hay)) return "AGE_CHECK_UNRESOLVED";
  return "CLIENT_SHELL_NO_PRODUCT";
}

export type PageEvidenceFetchResult = {
  ok: boolean;
  reason?: string;
  evidence: FanzaPageEvidence | null;
  html: string | null;
  finalUrl: string;
  fetchMode: PageEvidenceFetchMode;
  browserFallbackUsed: boolean;
  captureClass?: OfficialPageCaptureClass;
  /** Approximate HTTP round-trips we initiated (not asset fan-out when aborted). */
  externalRequestCount: number;
  /** Confirmed zero video binary downloads from this path. */
  movieBinaryRequests: 0;
  bodyTextLength?: number;
  captureDetail?: string;
  /** Where the plain-HTTP hop ended and how the age gate went, before any browser (host+path only). */
  htmlStage?: string;
};

export type FetchFanzaPageEvidenceOptions = {
  url: string;
  contentIdHint?: string | null;
  confirmExternal: boolean;
  config: AppConfig;
  /** Injected HTML for tests / artifact reuse — skips network. */
  fixtureHtml?: string;
  fetchImpl?: typeof fetch;
  allowBrowserFallback?: boolean;
  browserNavigationTimeoutMs?: number;
  browserRenderTimeoutMs?: number;
};

const UA =
  "AI-Affiliate-Factory/1.0 (+page-evidence; contact=ops-local; respectful-fetcher)";

function toPlaywrightCookie(c: AgeGateSessionCookie): {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
} {
  let domain = c.domain;
  if (!domain.startsWith(".")) {
    if (/(^|\.)dmm\.co\.jp$/i.test(domain)) domain = ".dmm.co.jp";
    else if (/(^|\.)dmm\.com$/i.test(domain)) domain = ".dmm.com";
    else if (/(^|\.)fanza\.co\.jp$/i.test(domain)) domain = ".fanza.co.jp";
    else domain = `.${domain}`;
  }
  return {
    name: c.name,
    value: c.value,
    domain,
    path: c.path || "/",
    secure: c.secure,
  };
}

export async function fetchFanzaPageEvidence(
  options: FetchFanzaPageEvidenceOptions,
): Promise<PageEvidenceFetchResult> {
  const url = canonicalizeResearchUrl(options.url);
  assertSafeOutboundUrl(url);

  if (options.fixtureHtml) {
    const evidence = extractFanzaPageEvidenceFromHtml({
      html: options.fixtureHtml,
      contentIdHint: options.contentIdHint,
    });
    return {
      ok: evidence.extractMode !== "empty",
      reason: evidence.extractMode === "empty" ? "no_page_evidence_in_fixture" : undefined,
      evidence,
      html: options.fixtureHtml,
      finalUrl: url,
      fetchMode: "fixture",
      browserFallbackUsed: false,
      externalRequestCount: 0,
      movieBinaryRequests: 0,
    };
  }

  const allow =
    options.confirmExternal && options.config.researchAllowExternalRequests;
  if (!allow) {
    return {
      ok: false,
      reason: "external_fetch_denied",
      evidence: null,
      html: null,
      finalUrl: url,
      fetchMode: "html",
      browserFallbackUsed: false,
      externalRequestCount: 0,
      movieBinaryRequests: 0,
    };
  }

  let externalRequestCount = 0;
  let html = "";
  let finalUrl = url;

  try {
    const fetched = await safeFetchText(url, {
      userAgent: UA,
      redirect: "follow",
      timeoutMs: options.config.researchFetchTimeoutMs ?? 15_000,
      maxBytes: options.config.researchFetchMaxBytes ?? 512_000,
    });
    externalRequestCount += 1;
    html = fetched.text;
    finalUrl = fetched.finalUrl || url;
  } catch (e) {
    const msg = e instanceof SafeFetchError ? e.code : "fetch_failed";
    return {
      ok: false,
      reason: msg,
      evidence: null,
      html: null,
      finalUrl: url,
      fetchMode: "html",
      browserFallbackUsed: false,
      externalRequestCount,
      movieBinaryRequests: 0,
    };
  }

  let sessionCookies: AgeGateSessionCookie[] = [];
  const firstFinalUrl = finalUrl;
  let ageGate = "none";

  if (isAgeCheckUrl(finalUrl) || /年齢認証|age_check/i.test(html.slice(0, 2000))) {
    ageGate = "unresolved";
    try {
      const resolved = await resolveDmmAgeGate({
        ageCheckUrl: finalUrl,
        html,
        timeoutMs: options.config.researchFetchTimeoutMs ?? 15_000,
        maxBytes: options.config.researchFetchMaxBytes ?? 512_000,
        fetchImpl: options.fetchImpl,
      });
      if (!resolved.ok) ageGate = resolved.reason;
      if (resolved.ok) {
        ageGate = "resolved";
        externalRequestCount += resolved.redirectCount || 1;
        html = resolved.fetched.text;
        finalUrl = resolved.fetched.finalUrl || finalUrl;
        sessionCookies = resolved.sessionCookies;
      }
    } catch {
      ageGate = "error";
      /* keep current html */
    }
  }
  const htmlStage = `${summarizeProductUrl(firstFinalUrl)}>${ageGate}>${summarizeProductUrl(finalUrl)}`;

  let evidence = extractFanzaPageEvidenceFromHtml({
    html,
    contentIdHint: options.contentIdHint,
  });

  const needsBrowser =
    options.allowBrowserFallback === true &&
    evidence.extractMode === "empty" &&
    isDmmFanzaHost(new URL(finalUrl).hostname);

  if (needsBrowser) {
    const browserHtml = await fetchRenderedHtmlLowCost({
      url: finalUrl,
      navigationTimeoutMs: options.browserNavigationTimeoutMs ?? 30_000,
      renderTimeoutMs: options.browserRenderTimeoutMs ?? 25_000,
      sessionCookies,
    });
    externalRequestCount += browserHtml.requestEstimate;
    if (browserHtml.html) {
      html = browserHtml.html;
      if (browserHtml.finalUrl) finalUrl = browserHtml.finalUrl;
      evidence = {
        ...extractFanzaPageEvidenceFromHtml({
          html,
          contentIdHint: options.contentIdHint,
        }),
        buyerReviews: browserHtml.buyerReviews,
      };
      const captureClass =
        browserHtml.captureClass ??
        classifyOfficialPageCapture({
          hasProductJsonLd: evidence.extractMode === "jsonld" || evidence.extractMode === "jsonld+gallery",
          hasGallery: evidence.extractMode === "gallery_dom" || evidence.extractMode === "jsonld+gallery",
          finalUrl,
          title: browserHtml.title,
        });
      return {
        ok: evidence.extractMode !== "empty" && captureClass !== "AGE_CHECK_UNRESOLVED",
        reason:
          captureClass === "AGE_CHECK_UNRESOLVED"
            ? "age_check_unresolved"
            : evidence.extractMode === "empty"
              ? "browser_no_evidence"
              : undefined,
        evidence,
        html,
        finalUrl,
        fetchMode: "browser_fallback",
        browserFallbackUsed: true,
        captureClass,
        captureDetail: browserHtml.captureDetail,
        bodyTextLength: browserHtml.bodyTextLength,
        htmlStage,
        externalRequestCount,
        movieBinaryRequests: 0,
      };
    }
    return {
      ok: false,
      reason: browserHtml.captureClass ?? "BROWSER_LAUNCH_FAILED",
      evidence: null,
      html: null,
      finalUrl,
      fetchMode: "browser_fallback",
      browserFallbackUsed: true,
      captureClass: browserHtml.captureClass ?? "BROWSER_LAUNCH_FAILED",
      captureDetail: browserHtml.captureDetail,
      htmlStage,
      externalRequestCount,
      movieBinaryRequests: 0,
    };
  }

  return {
    ok: evidence.extractMode !== "empty",
    reason: evidence.extractMode === "empty" ? "no_page_evidence" : undefined,
    evidence,
    html,
    finalUrl,
    fetchMode: "html",
    browserFallbackUsed: false,
    externalRequestCount,
    movieBinaryRequests: 0,
  };
}

async function readStablePageHtml(page: {
  content: () => Promise<string>;
  waitForLoadState: (state: "domcontentloaded", options: { timeout: number }) => Promise<unknown>;
}): Promise<string> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await page.content();
    } catch (error) {
      last = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!/navigating and changing the content/i.test(message)) throw error;
      await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
    }
  }
  throw last instanceof Error ? last : new Error("page_content_unavailable");
}

function sanitizeBrowserError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/https?:\/\/\S+/g, "[url]").replace(/\s+/g, " ").trim().slice(0, 140);
}

async function launchEvidenceBrowser(): Promise<{
  browser: Awaited<ReturnType<Awaited<typeof import("playwright")>["chromium"]["launch"]>>;
  launchDetail: string;
}> {
  const { chromium } = await import("playwright");
  // /dev/shm in the container is tiny and kills Chromium after the first renders.
  const shm = ["--disable-dev-shm-usage"];
  const attempts: Array<Parameters<typeof chromium.launch>[0]> = [
    { headless: true, args: shm },
    {
      channel: process.env.PLAYWRIGHT_CHANNEL || "chrome",
      headless: true,
      args: shm,
    },
    { headless: true },
  ];
  const failures: string[] = [];
  for (const options of attempts) {
    try {
      const browser = await chromium.launch(options);
      return { browser, launchDetail: failures.length ? `fallback_after=${failures.join("|")}` : "default" };
    } catch (error) {
      failures.push(sanitizeBrowserError(error));
    }
  }
  throw new Error(failures.join("|") || "browser_launch_failed");
}

async function fetchRenderedHtmlLowCost(input: {
  url: string;
  navigationTimeoutMs: number;
  renderTimeoutMs: number;
  sessionCookies?: AgeGateSessionCookie[];
}): Promise<{
  html: string | null;
  finalUrl?: string;
  title?: string;
  bodyTextLength?: number;
  buyerReviews?: PageBuyerReview[];
  requestEstimate: number;
  captureClass: OfficialPageCaptureClass;
  captureDetail?: string;
}> {
  // Dynamic import keeps unit tests free of Playwright unless fallback runs.
  const { chromium } = await import("playwright");
  let browser = null as Awaited<ReturnType<typeof chromium.launch>> | null;
  let requestEstimate = 1;
  try {
    const launched = await launchEvidenceBrowser();
    browser = launched.browser;
    const context = await browser.newContext({
      userAgent: UA,
      javaScriptEnabled: true,
      acceptDownloads: false,
    });
    // Inject age_check_done from declared=yes HTML hop so SPA GraphQL can render.
    if (input.sessionCookies?.length) {
      await context.addCookies(input.sessionCookies.map(toPlaywrightCookie));
    }
    await context.route("**/*", async (route) => {
      const type = route.request().resourceType();
      const u = route.request().url();
      // Abort heavy / irrelevant assets — we only need HTML+JSON-LD after JS.
      if (
        type === "image" ||
        type === "media" ||
        type === "font" ||
        /\.(mp4|m3u8|ts|webm|woff2?)(\?|$)/i.test(u) ||
        /google-analytics|googletagmanager|doubleclick|facebook|hotjar|ads\./i.test(u)
      ) {
        await route.abort();
        return;
      }
      requestEstimate += 1;
      await route.continue();
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(input.navigationTimeoutMs);
    // The page loads its buyer reviews itself once the review section scrolls into view; keep
    // what it receives (2026-11-26: the user chose buyer reviews as article material).
    const buyerReviews: PageBuyerReview[] = [];
    page.on("response", async (response) => {
      if (!response.url().includes("/graphql")) return;
      const json = (await response.json().catch(() => null)) as {
        data?: { reviews?: { items?: Array<Record<string, unknown>> } };
      } | null;
      for (const item of json?.data?.reviews?.items ?? []) {
        const comment = typeof item.comment === "string" ? item.comment.trim() : "";
        if (!comment) continue;
        buyerReviews.push({
          title: typeof item.title === "string" ? item.title.trim() || null : null,
          comment,
          rating: typeof item.rating === "number" ? item.rating : null,
          helpfulCount: typeof item.helpfulCount === "number" ? item.helpfulCount : 0,
        });
      }
    });
    await page.goto(input.url, { waitUntil: "domcontentloaded" });

    // Age gate: official affirm only (when cookies were not yet injected / still gated)
    const title = await page.title().catch(() => "");
    if (/age_check|年齢認証/i.test(`${title} ${page.url()}`)) {
      const affirm = page.locator('a[href*="declared=yes"], a:has-text("はい")').first();
      if (await affirm.count()) {
        await affirm.click({ timeout: 8_000 });
        await page.waitForLoadState("domcontentloaded");
        await page
          .waitForFunction(
            // Expression (IIFE) — a bare `() => ...` string is truthy as a Function object.
            `(() => !/age_check/i.test(location.href) && !/年齢認証/.test(document.title || ""))()`,
            { timeout: Math.min(20_000, input.renderTimeoutMs) },
          )
          .catch(() => undefined);
        requestEstimate += 1;
      }
    }

    // Wait for product JSON-LD / gallery — h1 alone is too early on the SPA shell.
    // Must be an IIFE expression string: bare `() => ...` evaluates to a truthy Function.
    await page
      .waitForFunction(
        `(() => {
          const nodes = document.querySelectorAll('script[type="application/ld+json"]');
          for (const node of nodes) {
            const t = node.textContent || "";
            if (t.includes("@type") && t.includes("Product")) return true;
          }
          return Boolean(document.querySelector('[data-e2eid="sample-image-gallery"]'));
        })()`,
        { timeout: input.renderTimeoutMs },
      )
      .catch(() => undefined);

    for (let i = 0; i < 5 && buyerReviews.length === 0; i++) {
      await page.mouse.wheel(0, 2500).catch(() => undefined);
      await page.waitForTimeout(700);
    }

    const html = await readStablePageHtml(page);
    const renderedUrl = page.url();
    const renderedTitle = await page.title().catch(() => "");
    const probe = await page
      .evaluate(`(() => {
        const nodes = document.querySelectorAll('script[type="application/ld+json"]');
        let hasProductJsonLd = false;
        for (const node of nodes) {
          const t = node.textContent || "";
          if (t.includes("@type") && t.includes("Product")) hasProductJsonLd = true;
        }
        return {
          hasProductJsonLd,
          hasGallery: Boolean(document.querySelector('[data-e2eid="sample-image-gallery"]')),
          bodyTextLength: (document.body && document.body.innerText ? document.body.innerText.length : 0),
        };
      })()`)
      .catch(() => ({ hasProductJsonLd: false, hasGallery: false, bodyTextLength: 0 }));
    const flags = probe as {
      hasProductJsonLd?: boolean;
      hasGallery?: boolean;
      bodyTextLength?: number;
    };
    await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    browser = null;
    return {
      html,
      finalUrl: renderedUrl,
      title: renderedTitle,
      bodyTextLength: flags.bodyTextLength ?? 0,
      buyerReviews,
      requestEstimate,
      captureClass: classifyOfficialPageCapture({
        finalUrl: renderedUrl,
        title: renderedTitle,
        hasProductJsonLd: Boolean(flags.hasProductJsonLd),
        hasGallery: Boolean(flags.hasGallery),
      }),
      captureDetail: launched.launchDetail,
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    const detail = sanitizeBrowserError(error);
    const navigationFailed = /timeout|net::|Navigation|navigating and changing|Target closed/i.test(detail);
    return {
      html: null,
      requestEstimate,
      captureClass: navigationFailed ? "NAVIGATION_FAILED" : "BROWSER_LAUNCH_FAILED",
      captureDetail: detail,
    };
  }
}
