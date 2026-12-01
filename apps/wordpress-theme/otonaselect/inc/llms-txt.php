<?php
/**
 * /llms.txt: a plain-text map of the site for AI answer engines (llmstxt.org shape).
 *
 * 2026-12-01: the URL returned the age gate with HTTP 200. Served before the gate, like robots.txt.
 *
 * @package OtonaSelect
 */

declare(strict_types=1);

if (!defined('ABSPATH')) {
	exit;
}

function otonaselect_llms_txt(): string {
	$origin = otonaselect_public_origin();
	$lines = [
		'# オトナセレクト',
		'',
		'> FANZA（DMM）の成人向け動画作品を、出演者・あらすじ・品番とあわせて日本語の記事で紹介するサイトです。18歳未満の方は対象外です。',
		'',
		'各記事には作品名、品番（例: SONE-615）、出演者、作品の内容が書かれています。作品の購入・視聴はFANZAの商品ページで行われます。',
		'',
		'## 一覧',
		'',
		'- [新着記事](' . $origin . '/latest/): 新しい順の記事一覧',
		'- [出演者一覧](' . $origin . '/performers/): 出演者ごとの作品一覧',
		'- [シリーズ一覧](' . $origin . '/series-list/): シリーズごとの作品一覧',
		'- [カテゴリ一覧](' . $origin . '/categories/): VRなどカテゴリごとの作品一覧',
		'- [サイトマップ](' . $origin . '/wp-sitemap.xml): 全URL',
		'',
		'## 新着記事',
		'',
	];
	$posts = get_posts(['post_type' => 'post', 'post_status' => 'publish', 'posts_per_page' => 30, 'no_found_rows' => true]);
	foreach ($posts as $post) {
		$cid = otonaselect_post_cid($post->ID);
		$code = $cid !== '' ? otonaselect_package_code($cid) : '';
		$title = otonaselect_seo_title_for_post($post->ID) . ($code !== '' ? '【' . $code . '】' : '');
		$lines[] = '- [' . $title . '](' . otonaselect_replace_legacy_host((string) get_permalink($post)) . ')';
	}
	$lines[] = '';
	$lines[] = '## サイトについて';
	$lines[] = '';
	$lines[] = '- [運営者情報](' . $origin . '/about/)';
	return implode("\n", $lines) . "\n";
}

add_action('parse_request', static function (WP $wp): void {
	$path = (string) wp_parse_url((string) ($_SERVER['REQUEST_URI'] ?? ''), PHP_URL_PATH);
	if ($path !== '/llms.txt') {
		return;
	}
	status_header(200);
	header('Content-Type: text/plain; charset=utf-8');
	header('Cache-Control: public, max-age=3600');
	echo otonaselect_llms_txt();
	exit;
}, 0);
