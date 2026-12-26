import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const THEME = resolve(HERE, "../../../../wordpress-theme/otonaselect");

function read(rel: string): string {
  return readFileSync(resolve(THEME, rel), "utf8");
}

describe("otonaselect SEO foundation contracts", () => {
  it("ships theme 1.6.26 with rewrite flush version gate", () => {
    expect(read("style.css")).toMatch(/Version:\s*1\.6\.26/);
    const tax = read("inc/taxonomies.php");
    expect(tax).toContain("otonaselect-tax-rewrite-1.6.7");
    expect(tax).toContain("flush_rewrite_rules");
    expect(read("inc/site-pages.php")).toContain("/flush-rewrites");
    expect(read("inc/site-pages.php")).toContain("otonaselect-tax-rewrite-1.6.7");
  });

  it("names the site and what it is on the home page, apart from a same-name site", () => {
    const head = read("inc/seo-head.php");
    expect(head).toContain("$site . '｜FANZA作品の見どころと出演女優を毎日紹介'");
    expect(head).toContain("オトナセレクト（otonaselect.net）は");
    expect(read("inc/json-ld.php")).toContain("'alternateName' => ['otonaselect.net', 'otonaselect']");
    expect(read("templates/front-page.html")).toContain(">オトナセレクトは、FANZAの作品や出演者の情報を");
  });

  it("marks affiliate links in post content as sponsored nofollow", () => {
    const info = read("inc/work-info.php");
    expect(info).toContain("function otonaselect_mark_affiliate_links");
    expect(info).toContain("'sponsored', 'nofollow'");
    expect(info).toContain("add_filter('render_block_core/post-content', 'otonaselect_mark_affiliate_links', 20, 1);");
  });

  it("ships taxonomy hub pages and header nav to dedicated listings", () => {
    expect(read("parts/header.html")).toContain("/performers/");
    expect(read("parts/header.html")).toContain("/categories/");
    expect(read("parts/header.html")).toContain("/series-list/");
    expect(read("inc/taxonomy-hubs.php")).toContain("otonaselect_render_performer_hub");
    expect(read("inc/reading.php")).toContain("otonaselect_reading_kana");
    expect(read("templates/page-performers.html")).toContain("otonaselect-performer-hub-slot");
    expect(read("templates/page-categories.html")).toContain("otonaselect-category-hub-slot");
    expect(read("templates/page-series-list.html")).toContain("otonaselect-series-hub-slot");
  });

  it("lists home latest posts by post_date DESC with 9/page and /page/N/ pagination", () => {
    const front = read("templates/front-page.html");
    expect(front).toMatch(/"perPage":9/);
    expect(front).toContain("otonaselect-home-nav");
    expect(front).not.toContain("otonaselect-home-sidebar");
    expect(front).not.toContain('"slug":"sponsor"');
    expect(front).toContain("/categories/");
    expect(front).toContain("otonaselect-home-performers-slot");
    expect(front).toMatch(/"order":"desc"/);
    expect(front).toMatch(/"orderBy":"date"/);
    expect(front).toMatch(/"inherit":true/);
    expect(front).toMatch(/"sticky":"exclude"/);
    expect(front).toContain("wp:query-pagination");
    expect(front).toContain("otonaselect-home-pagination");
    expect(front).not.toContain('href="/latest/"');
    expect(front).not.toContain("新着記事をすべて見る");
    expect(read("style.css")).toContain(".otonaselect-home .otonaselect-section-heading");
    expect(read("style.css")).toContain("font-size: 32px");
    expect(read("style.css")).toContain("font-size: 26px");
    expect(read("style.css")).toContain("font-size: 20px");
    expect(read("style.css")).toContain("font-size: 15px");
    const latest = read("templates/page-latest.html");
    expect(latest).toMatch(/"perPage":12/);
    expect(latest).toMatch(/"order":"desc"/);
    expect(latest).toMatch(/"orderBy":"date"/);
    expect(latest).toContain("wp:query-pagination");
    expect(latest).toContain("otonaselect-archive");
    expect(latest).toContain("新着記事");
    expect(latest).not.toContain("otonaselect-home-nav");
    expect(read("templates/archive.html")).toContain("wp:query-pagination");
    expect(read("templates/taxonomy-performer.html")).toContain("wp:query-pagination");
    expect(read("templates/taxonomy-series.html")).toContain("wp:query-pagination");
    expect(read("templates/search.html")).toContain("wp:query-pagination");
    expect(read("templates/single.html")).toContain('contentSize":"40rem"');

    const homeQuery = read("inc/home-query.php");
    expect(homeQuery).toContain("pre_get_posts");
    expect(homeQuery).toContain("$is_blog_front ? 9 : 12");
    expect(read("inc/presentation.php")).toContain("otonaselect_render_popular_posts_section(6)");
    expect(read("inc/taxonomy-hubs.php")).toContain("otonaselect_render_home_performer_cloud(8)");
    expect(homeQuery).toContain("ignore_sticky_posts");
    expect(homeQuery).toContain("orderby', 'date'");
    expect(homeQuery).toContain("order', 'DESC'");
    expect(homeQuery).toContain("set_404");
    expect(homeQuery).not.toContain("query-70-page");
    expect(homeQuery).not.toContain("/latest/");

    const seo = read("inc/seo-head.php");
    expect(seo).toContain("/page/");
    expect(seo).toContain("get_query_var('paged')");
  });

  it("discloses adult rating on HTML only — never on sitemap responses", () => {
    const seo = read("inc/seo-head.php");
    expect(seo).toContain('name="rating" content="adult"');
    expect(seo).toContain("RTA-ACCT-000041-RTA");
    expect(seo).toContain("otonaselect_is_technical_crawl_surface");
    expect(seo).toContain("wp-sitemap");
    expect(seo).toContain("www.otonaselect.net");
    expect(seo).toContain("hide_empty");
    expect(seo).toContain("is_author()");
    expect(seo).toContain("robots_txt");
    const ld = read("inc/json-ld.php");
    expect(ld).toContain("Never invent rating");
    expect(ld).not.toMatch(/aggregateRating|priceCurrency|"offers"/);
  });

  it("keeps one-post archives out of the index and the sitemap with one threshold", () => {
    const seo = read("inc/seo-head.php");
    expect(seo).toContain("define('OTONASELECT_MIN_INDEXED_TERM_POSTS', 2)");
    expect(seo.match(/\$term->count < OTONASELECT_MIN_INDEXED_TERM_POSTS/g)).toHaveLength(2);
    expect(seo).toContain("$args['exclude'] = $thin");
    expect(seo).toMatch(/wp_sitemaps_taxonomies_query_args[\s\S]*?\}, 10, 2\);/);
  });

  it("lays sample images out as tappable thumbnails, not one tall image per row", () => {
    const css = read("style.css");
    expect(css).toMatch(/\.blog-sample \{\s*display: inline-block;[\s\S]*?width: calc\(25% - 0\.5em\)/);
    expect(css).toContain("width: calc(33.333% - 0.5em)");
    expect(css).toMatch(/\.single \.wp-block-post-content \{\s*display: grid;\s*grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
    expect(css).toContain(".otonaselect-lightbox");
    expect(css).not.toContain("aspect-ratio: 1;");
    expect(read("assets/front-enhance.js")).toContain('closest(".blog-sample img")');
  });

  it("does not breadcrumb to non-existent taxonomy roots", () => {
    const ld = read("inc/json-ld.php");
    expect(ld).not.toMatch(/'name'\s*=>\s*'出演者'[\s\S]{0,80}'\/performer\/'/);
    expect(ld).not.toMatch(/'name'\s*=>\s*'シリーズ'[\s\S]{0,80}'\/series\/'/);
  });

  it("keeps related priority performer → series → category → tag", () => {
    const related = read("inc/related.php");
    expect(related).toMatch(/performer[\s\S]*series[\s\S]*category[\s\S]*tag/i);
  });

  it("counts each view once and ranks popular posts by the last 30 days", () => {
    expect(read("assets/front-enhance.js")).not.toContain("page_view");
    expect(read("assets/analytics.js")).toContain('type: "page_view"');
    const analytics = read("inc/analytics.php");
    expect(analytics).toContain("OTONASELECT_POPULAR_WINDOW_DAYS = 30");
    expect(analytics).toContain("$store['postDays'][$day][$post_key]");
  });

  it("keeps the home popular section filled from all-time views while the 30-day window is thin", () => {
    const analytics = read("inc/analytics.php");
    expect(analytics).toContain("otonaselect_popular_posts($limit, 3, true)");
    expect(analytics).toContain("$window += $all_time;");
    expect(analytics).toContain("otonaselect_popular_posts(10, 1)");
  });
});
