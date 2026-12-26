<?php
/**
 * JSON-LD: WebSite, Organization, BreadcrumbList, Article.
 * Never invent rating / review / price / availability.
 *
 * @package OtonaSelect
 */

declare(strict_types=1);

if (!defined('ABSPATH')) {
	exit;
}

function otonaselect_post_card_image(int $post_id): ?string {
	$url = trim((string) get_post_meta($post_id, OTONASELECT_META_CARD_IMAGE, true));
	return preg_match('#^https://#', $url) ? $url : null;
}

/** Official work title from the 作品名 line the Factory writes into the body. */
function otonaselect_post_work_title(int $post_id): string {
	$content = (string) get_post_field('post_content', $post_id);
	if (preg_match('#class="blog-work-title">[^<]*<a [^>]*>([^<]+)</a>#u', $content, $m)) {
		return trim(html_entity_decode($m[1], ENT_QUOTES, 'UTF-8'));
	}
	return '';
}

function otonaselect_print_json_ld(array $graph): void {
	$payload = [
		'@context' => 'https://schema.org',
		'@graph' => array_values(array_filter($graph)),
	];
	echo '<script type="application/ld+json">' .
		wp_json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES) .
		'</script>' . "\n";
}

/**
 * @return list<array{name:string,url:string}>
 */
function otonaselect_breadcrumb_items(): array {
	$items = [
		[
			'name' => 'ホーム',
			'url' => otonaselect_public_origin() . '/',
		],
	];

	if (is_singular('post')) {
		$post_id = (int) get_queried_object_id();
		$performers = get_the_terms($post_id, OTONASELECT_TAX_PERFORMER);
		if (is_array($performers) && $performers !== []) {
			$items[] = [
				'name' => '出演者',
				'url' => otonaselect_public_origin() . '/performers/',
			];
			$first = $performers[0];
			// A one-post performer archive is noindex and only repeats this post; leave it out of the trail.
			if ($first instanceof WP_Term && (int) $first->count >= OTONASELECT_MIN_INDEXED_TERM_POSTS) {
				$link = get_term_link($first);
				$items[] = [
					'name' => $first->name,
					'url' => !is_wp_error($link) ? otonaselect_replace_legacy_host($link) : otonaselect_public_origin() . '/performer/' . rawurlencode($first->slug) . '/',
				];
			}
		} else {
			$cats = get_the_category($post_id);
			if (is_array($cats) && $cats !== []) {
				$items[] = [
					'name' => 'カテゴリ',
					'url' => otonaselect_public_origin() . '/categories/',
				];
				$cat = $cats[0];
				$link = get_category_link($cat->term_id);
				$items[] = [
					'name' => $cat->name,
					'url' => is_string($link) ? otonaselect_replace_legacy_host($link) : otonaselect_public_origin() . '/',
				];
			}
		}
		$title = otonaselect_seo_title_for_post($post_id);
		$items[] = [
			'name' => $title !== '' ? $title : get_the_title($post_id),
			'url' => otonaselect_canonical_url(),
		];
		return $items;
	}

	if (is_page()) {
		$slug = get_post_field('post_name', get_queried_object_id());
		$title = get_the_title();
		$items[] = [
			'name' => is_string($title) && $title !== '' ? $title : (is_string($slug) ? $slug : 'ページ'),
			'url' => otonaselect_canonical_url(),
		];
		return $items;
	}

	if (is_tax(OTONASELECT_TAX_PERFORMER)) {
		$items[] = [
			'name' => '出演者',
			'url' => otonaselect_public_origin() . '/performers/',
		];
		$term = get_queried_object();
		if ($term instanceof WP_Term) {
			$items[] = [
				'name' => $term->name,
				'url' => otonaselect_canonical_url(),
			];
		}
		return $items;
	}

	if (is_tax(OTONASELECT_TAX_SERIES)) {
		$items[] = [
			'name' => 'シリーズ',
			'url' => otonaselect_public_origin() . '/series-list/',
		];
		$term = get_queried_object();
		if ($term instanceof WP_Term) {
			$items[] = [
				'name' => $term->name,
				'url' => otonaselect_canonical_url(),
			];
		}
		return $items;
	}

	if (is_category() || is_tag()) {
		if (is_category()) {
			$items[] = [
				'name' => 'カテゴリ',
				'url' => otonaselect_public_origin() . '/categories/',
			];
		}
		$term = get_queried_object();
		if ($term instanceof WP_Term) {
			$items[] = [
				'name' => $term->name,
				'url' => otonaselect_canonical_url(),
			];
		}
	}

	return $items;
}

function otonaselect_breadcrumb_list_ld(array $items): array {
	$elements = [];
	$pos = 1;
	foreach ($items as $item) {
		$elements[] = [
			'@type' => 'ListItem',
			'position' => $pos,
			'name' => $item['name'],
			'item' => $item['url'],
		];
		$pos++;
	}
	return [
		'@type' => 'BreadcrumbList',
		'@id' => otonaselect_canonical_url() . '#breadcrumb',
		'itemListElement' => $elements,
	];
}

add_action('wp_head', static function (): void {
	if (is_admin()) {
		return;
	}

	$origin = otonaselect_public_origin();
	$site_name = get_bloginfo('name') ?: 'オトナセレクト';
	$graph = [];

	$graph[] = [
		'@type' => 'WebSite',
		'@id' => $origin . '/#website',
		'url' => $origin . '/',
		'name' => $site_name,
		// 2026-12-27: another FANZA guide uses the same name (otona-select.jp); the domain spelling helps Google tell us apart.
		'alternateName' => ['otonaselect.net', 'otonaselect'],
		'inLanguage' => 'ja-JP',
		'publisher' => ['@id' => $origin . '/#organization'],
		'potentialAction' => [
			'@type' => 'SearchAction',
			'target' => $origin . '/?s={search_term_string}',
			'query-input' => 'required name=search_term_string',
		],
	];

	$graph[] = [
		'@type' => 'Organization',
		'@id' => $origin . '/#organization',
		'name' => $site_name,
		'url' => $origin . '/',
	];

	$crumbs = otonaselect_breadcrumb_items();
	if (count($crumbs) >= 2) {
		$graph[] = otonaselect_breadcrumb_list_ld($crumbs);
	}

	if (is_singular('post')) {
		$post_id = (int) get_queried_object_id();
		$post = get_post($post_id);
		if ($post instanceof WP_Post) {
			$article = [
				'@type' => 'Article',
				'@id' => otonaselect_canonical_url() . '#article',
				'headline' => otonaselect_seo_title_for_post($post_id),
				'description' => otonaselect_seo_description_for_post($post_id),
				'datePublished' => get_the_date('c', $post) ?: null,
				// Scheduled posts are edited before their publish time; modified never precedes published.
				'dateModified' => max((string) get_the_date('c', $post), (string) get_the_modified_date('c', $post)) ?: null,
				'author' => ['@id' => $origin . '/#organization'],
				'image' => otonaselect_post_card_image($post_id),
				'mainEntityOfPage' => [
					'@type' => 'WebPage',
					'@id' => otonaselect_canonical_url(),
				],
				'isPartOf' => ['@id' => $origin . '/#website'],
				'publisher' => ['@id' => $origin . '/#organization'],
				'inLanguage' => 'ja-JP',
			];

			// Entity hints from taxonomy — no fabricated Product offers.
			$about = [];
			$performers = get_the_terms($post_id, OTONASELECT_TAX_PERFORMER);
			if (is_array($performers)) {
				foreach ($performers as $term) {
					if ($term instanceof WP_Term) {
						$link = get_term_link($term);
						$person = [
							'@type' => 'Person',
							'name' => $term->name,
						];
						if (!is_wp_error($link) && (int) $term->count >= OTONASELECT_MIN_INDEXED_TERM_POSTS) {
							$person['url'] = otonaselect_replace_legacy_host($link);
						}
						$about[] = $person;
					}
				}
			}
			$series_terms = get_the_terms($post_id, OTONASELECT_TAX_SERIES);
			if (is_array($series_terms)) {
				foreach ($series_terms as $term) {
					if ($term instanceof WP_Term) {
						$about[] = [
							'@type' => 'CreativeWorkSeries',
							'name' => $term->name,
						];
					}
				}
			}
			// The work itself: official title, package code and performers, all already on the page.
			$cid = otonaselect_post_cid($post_id);
			if ($cid !== '') {
				$code = otonaselect_package_code($cid);
				$work_title = otonaselect_post_work_title($post_id);
				$facts = otonaselect_work_facts($post_id);
				$work = array_filter([
					'@type' => 'Movie',
					'name' => $work_title !== '' ? $work_title : otonaselect_seo_title_for_post($post_id),
					'identifier' => array_values(array_unique(array_filter([$code, $cid]))),
					'actor' => array_values(array_filter($about, static fn ($n) => $n['@type'] === 'Person')),
					'image' => otonaselect_post_card_image($post_id),
					'datePublished' => $facts['released'] ?? null,
					'duration' => isset($facts['minutes']) ? 'PT' . $facts['minutes'] . 'M' : null,
					'productionCompany' => isset($facts['maker']) ? ['@type' => 'Organization', 'name' => $facts['maker']] : null,
					'director' => isset($facts['director']) ? ['@type' => 'Person', 'name' => $facts['director']] : null,
				], static fn ($v) => $v !== null && $v !== '' && $v !== []);
				$about[] = $work;
			}
			if ($about !== []) {
				$article['about'] = $about;
			}

			// Strip nulls
			$article = array_filter(
				$article,
				static fn ($v) => $v !== null && $v !== ''
			);
			$graph[] = $article;
		}
	}

	otonaselect_print_json_ld($graph);
}, 5);
