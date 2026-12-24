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

  // 2026-12-25: the user had to close the zoomed image to see the next one; it now steps through
  // the post's sample images with buttons, arrow keys, or a swipe.
  function wireSampleLightbox() {
    document.addEventListener("click", function (ev) {
      var img = ev.target.closest && ev.target.closest(".blog-sample img");
      if (!img) return;
      var root = img.closest(".wp-block-post-content") || document;
      var imgs = Array.prototype.slice.call(root.querySelectorAll(".blog-sample img"));
      var index = Math.max(0, imgs.indexOf(img));
      var box = document.createElement("div");
      box.className = "otonaselect-lightbox";
      var big = document.createElement("img");
      var count = document.createElement("div");
      count.className = "otonaselect-lightbox-count";
      box.appendChild(big);
      box.appendChild(count);
      function show(i) {
        index = (i + imgs.length) % imgs.length;
        big.src = imgs[index].currentSrc || imgs[index].src;
        big.alt = imgs[index].alt;
        count.textContent = index + 1 + " / " + imgs.length;
      }
      function button(cls, label, text, step) {
        var el = document.createElement("button");
        el.type = "button";
        el.className = "otonaselect-lightbox-nav " + cls;
        el.setAttribute("aria-label", label);
        el.textContent = text;
        el.addEventListener("click", function (e) {
          e.stopPropagation();
          show(index + step);
        });
        box.appendChild(el);
      }
      if (imgs.length > 1) {
        button("is-prev", "前の画像", "‹", -1);
        button("is-next", "次の画像", "›", 1);
      } else {
        count.hidden = true;
      }
      function close() {
        box.remove();
        document.removeEventListener("keydown", onKey);
      }
      function onKey(e) {
        if (e.key === "Escape") close();
        else if (e.key === "ArrowLeft") show(index - 1);
        else if (e.key === "ArrowRight") show(index + 1);
      }
      var startX = null;
      var swiped = false;
      box.addEventListener("touchstart", function (e) {
        startX = e.touches[0].clientX;
        swiped = false;
      }, { passive: true });
      box.addEventListener("touchend", function (e) {
        if (startX === null || imgs.length < 2) return;
        var dx = e.changedTouches[0].clientX - startX;
        startX = null;
        if (Math.abs(dx) < 40) return;
        swiped = true;
        show(index + (dx < 0 ? 1 : -1));
      });
      big.addEventListener("click", function (e) {
        e.stopPropagation();
        if (swiped) {
          swiped = false;
          return;
        }
        if (imgs.length > 1) show(index + 1);
        else close();
      });
      box.addEventListener("click", function () {
        if (swiped) {
          swiped = false;
          return;
        }
        close();
      });
      document.addEventListener("keydown", onKey);
      show(index);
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
