<?php
/**
 * IndexNow: tell Bing (and other IndexNow engines) the moment a post goes live (user, 2027-01-02).
 *
 * The key is public by design: engines fetch /<key>.txt to check the ping came from this site.
 * Served before the age gate, like /llms.txt.
 *
 * @package OtonaSelect
 */

declare(strict_types=1);

if (!defined('ABSPATH')) {
	exit;
}

const OTONASELECT_INDEXNOW_KEY = '5d65185f95a4b66fbe4bf351c55eed91';

add_action('parse_request', static function (WP $wp): void {
	$path = (string) wp_parse_url((string) ($_SERVER['REQUEST_URI'] ?? ''), PHP_URL_PATH);
	if ($path !== '/' . OTONASELECT_INDEXNOW_KEY . '.txt') {
		return;
	}
	status_header(200);
	header('Content-Type: text/plain; charset=utf-8');
	echo OTONASELECT_INDEXNOW_KEY;
	exit;
}, 0);

/**
 * @param list<string> $urls
 */
function otonaselect_indexnow_ping(array $urls): void {
	$urls = array_values(array_unique(array_filter($urls)));
	if ($urls === [] || wp_get_environment_type() !== 'production') {
		return;
	}
	$origin = otonaselect_public_origin();
	wp_remote_post('https://api.indexnow.org/indexnow', [
		'blocking' => false,
		'timeout' => 5,
		'headers' => ['Content-Type' => 'application/json; charset=utf-8'],
		'body' => wp_json_encode([
			'host' => (string) wp_parse_url($origin, PHP_URL_HOST),
			'key' => OTONASELECT_INDEXNOW_KEY,
			'keyLocation' => $origin . '/' . OTONASELECT_INDEXNOW_KEY . '.txt',
			'urlList' => $urls,
		]),
	]);
}

// New posts, scheduled posts going live (WP cron), and edits to live posts.
add_action('transition_post_status', static function (string $new, string $old, WP_Post $post): void {
	if ($post->post_type !== 'post' || $new !== 'publish' || wp_is_post_revision($post)) {
		return;
	}
	$urls = [(string) get_permalink($post)];
	if ($old !== 'publish') {
		$urls[] = otonaselect_public_origin() . '/';
	}
	otonaselect_indexnow_ping($urls);
}, 10, 3);
