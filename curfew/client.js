(function () {

function game_over() {
	setTimeout(function () {
		location.reload(true);
	}, 2000);
	$DOC.children().remove();
}

function shut_down_everything() {
	var $threads = $('section');
	if (!$threads.length)
		return setTimeout(game_over, 1000);
	pick_random($threads, 0.2).remove();
	pick_random($('hr.sectionHr, aside, h1, fieldset'), 0.2).remove();
	setTimeout(shut_down_everything, 500);
}

function shut_down_something() {
	var $posts = $('article');
	if (!$posts.length)
		return setTimeout(shut_down_everything, 500);
	var $posts = pick_random($posts, 0.1);
	$posts.each(function () {
		var $post = $(this);
		var $section = $post.closest('section');
		try {
			var thread = Threads.get(extract_num($section));
			var replies = thread.get('replies');
			var num = extract_num($post);
			clear_post_links(replies.get(num), replies);
		}
		catch (e) {}
	});
	$posts.remove();
	if (Math.random() < 0.2)
		pick_random($('figure, blockquote, b'), 0.002).remove();
	setTimeout(shut_down_something, 500);
}

var tearingDown = false;
dispatcher[DEF.TEARDOWN] = function () {
	if (tearingDown)
		return;
	tearingDown = true;
	window.onbeforeunload = null;
	shut_down_something();
};

function pick_random($items, proportion) {
	var len = $items.length;
	var origLen = len;
	var toDelete = Math.max(1, Math.min(len, Math.ceil(len * proportion)));
	var $picked = $();
	for (; len > 0 && toDelete > 0; toDelete--) {
		var i = Math.floor(Math.random() * len);
		$picked = $picked.add($items[i]);
		$items.splice(i, 1);
		len = $items.length;
	}
	return $picked;
}

/*
 * Boards under curfew are only open during certain hours (CURFEW_HOURS, in
 * UTC). Their link in the navigation shows which it is right now, and says
 * when that changes.
 */

// {open: boolean, changes: Date or null}, at the time `now` (ms)
function curfew_state(hours, now) {
	var date = new Date(now);
	var open = hours.indexOf(date.getUTCHours()) >= 0;
	// The top of the first coming hour in which it is the other way round
	var top = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(),
			date.getUTCDate(), date.getUTCHours());
	for (var i = 1; i <= 24; i++) {
		var then = new Date(top + i * 3600 * 1000);
		if ((hours.indexOf(then.getUTCHours()) >= 0) != open)
			return {open: open, changes: then};
	}
	return {open: open, changes: null};
}

function clock_time(date) {
	var m = date.getMinutes();
	return date.getHours() + ':' + (m < 10 ? '0' : '') + m;
}

function mark_curfew_links() {
	var hours = config.CURFEW_HOURS, boards = config.CURFEW_BOARDS;
	if (!hours || !boards || !boards.length)
		return;
	var now = Date.now();
	// By the server's clock, once we know how far off ours is
	if (typeof serverTimeOffset == 'number' && serverTimeOffset)
		now += serverTimeOffset;
	var state = curfew_state(hours, now);
	var when = state.changes ? clock_time(state.changes) : null;
	var title = state.open
		? 'Open' + (when ? ' until ' + when : '')
		: 'Closed' + (when ? ', opens at ' + when : '');
	boards.forEach(function (board) {
		var $link = $('#navTop > a[href="../' + board + '/"]')
			.toggleClass('curfewOpen', state.open)
			.toggleClass('curfewClosed', !state.open);
		nav_note($link, 'curfew', title);
	});
	// Again when it changes, and now and then in case the clock was off
	var wait = state.changes ? state.changes.getTime() - now + 1000
			: 3600 * 1000;
	setTimeout(mark_curfew_links, Math.max(1000, Math.min(wait, 600 * 1000)));
}

$(mark_curfew_links);

})();
