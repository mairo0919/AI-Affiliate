/**
 * Front helpers: taxonomy cleanup and enlarging sample thumbnails (analytics beacons live in analytics.js only).
 * Card images are resolved server-side in presentation.php (no REST N+1).
 */
(function () {
  "use strict";

  var SYSTEM_SERIES = {
    "ベスト・総集編": 1,
    ベスト: 1,
    総集編: 1,
    デビュー作: 1,
    完全版: 1,
    周年記念: 1,
  };

  function norm(s) {
    return String(s || "")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  function cleanupTaxonomy() {
    var root = document.querySelector(".otonaselect-article-taxonomy");
    if (!root) return;
    var blocked = {};
    root.querySelectorAll(".otonaselect-row-performer a, .otonaselect-row-category a").forEach(function (a) {
      blocked[norm(a.textContent)] = 1;
    });
    Object.keys(SYSTEM_SERIES).forEach(function (k) {
      blocked[norm(k)] = 1;
    });

    var seriesRow = root.querySelector(".otonaselect-row-series");
    if (seriesRow) {
      var keep = [];
      seriesRow.querySelectorAll("a").forEach(function (a) {
        var name = (a.textContent || "").trim();
        if (!SYSTEM_SERIES[name] && !blocked[norm(name)]) keep.push(a);
      });
      if (!keep.length) seriesRow.hidden = true;
      else {
        var terms = seriesRow.querySelector(".wp-block-post-terms, .taxonomy-series");
        if (terms) {
          terms.innerHTML = keep
            .map(function (a) {
              return a.outerHTML;
            })
            .join(" · ");
        }
      }
    }

    var tagRow = root.querySelector(".otonaselect-row-tags");
    if (tagRow) {
      var seen = {};
      var keepTags = [];
      tagRow.querySelectorAll("a").forEach(function (a) {
        var key = norm(a.textContent);
        if (!key || blocked[key] || seen[key]) return;
        seen[key] = 1;
        keepTags.push(a);
      });
      var tagTerms = tagRow.querySelector(".wp-block-post-terms, .taxonomy-post_tag");
      if (tagTerms) {
        tagTerms.innerHTML = keepTags
          .map(function (a) {
            return a.outerHTML;
          })
          .join(" / ");
      }
      if (!keepTags.length) tagRow.hidden = true;
    }

    root.querySelectorAll(".otonaselect-entity-row").forEach(function (row) {
      if (row.hidden) return;
      var has = row.querySelector("a, .wp-block-post-terms:not(:empty)");
      var text = (row.textContent || "").replace(/出演者|カテゴリ|シリーズ|タグ/g, "").trim();
      if (!has && !text) row.hidden = true;
    });
  }

  function hideFalseEmptyState() {
    var query = document.querySelector(".otonaselect-home-query");
    if (!query) return;
    if (query.querySelector(".wp-block-post, .otonaselect-card")) {
      query.querySelectorAll(".wp-block-query-no-results, .otonaselect-home-no-results").forEach(function (el) {
        el.hidden = true;
        el.style.display = "none";
      });
    }
  }

  function wireSampleLightbox() {
    document.addEventListener("click", function (ev) {
      var img = ev.target.closest && ev.target.closest(".blog-sample img");
      if (!img) return;
      var box = document.createElement("div");
      box.className = "otonaselect-lightbox";
      var big = document.createElement("img");
      big.src = img.currentSrc || img.src;
      big.alt = img.alt;
      box.appendChild(big);
      function close() {
        box.remove();
        document.removeEventListener("keydown", onKey);
      }
      function onKey(e) {
        if (e.key === "Escape") close();
      }
      box.addEventListener("click", close);
      document.addEventListener("keydown", onKey);
      document.body.appendChild(box);
    });
  }

  function ready(fn) {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", fn);
    else fn();
  }

  ready(function () {
    cleanupTaxonomy();
    hideFalseEmptyState();
    wireSampleLightbox();
  });
})();
