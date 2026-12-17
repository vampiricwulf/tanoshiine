/*
 * Post Alerter: a number beside each board in the navigation, for the posts
 * made there that you have not seen yet.
 *
 * "Seen" is kept per thread in localStorage (<board>threads: {thread number:
 * replies seen}) and so shared by all tabs. It only moves on when you really
 * look: the thread you have open is seen, and so is a whole board while you
 * are on its index, but only while that tab is in front. Everything else
 * adds up until you go there, however often pages are loaded in between,
 * and going there in one tab clears the number in all of them.
 * Your own posts never count, and neither do threads you have hidden.
 *
 * What there is to see comes from the server: all thread sizes in one
 * request when the connection is made (POST_ALERT_SYNC), and a message for
 * each post after that (POST_ALERT).
 */

(function () {
	// Thread sizes as far as this tab knows: {board: {thread: replies}}
	var current = {};
	var syncedAt = 0;
	// After this long in the background, ask again on coming back: posts
	// deleted meanwhile are only learnt of this way
	var STALE = 5 * 60 * 1000;

	function enabled() {
		return !!options.get('postAlert');
	}

	function link_of(board) {
		return $('#navTop > a[href="../' + board + '/"]');
	}

	// The boards that are in the navigation
	function boards() {
		return config.BOARDS.filter(function (board) {
			return board != 'archive' && link_of(board).length;
		});
	}

	function read(key) {
		var o;
		try {
			o = JSON.parse(localStorage.getItem(key));
		}
		catch (e) {}
		return o && typeof o == 'object' ? o : null;
	}

	// Is this board's index what the page shows?
	function on_index_of(board) {
		return board == BOARD && !THREAD;
	}

	// Is anybody there to see it?
	function looking() {
		return !document.hidden;
	}

	/*
	 * Moves "seen" on to what is being looked at. A board met for the first
	 * time starts out as seen: its whole history is not news.
	 * fresh: the sizes are straight from the server, so threads that are
	 * gone can be forgotten and counts lowered to what is left after
	 * deletions. (Not otherwise: this tab may have missed posts another tab
	 * has already seen.)
	 * here: count what this page shows as seen even if nobody is looking
	 */
	function mark_seen(board, fresh, here) {
		var now = current[board];
		if (!now)
			return;
		var key = board + 'threads';
		var seen = read(key);
		var next = {};
		var watching = here || looking();
		var num;
		if (!fresh) {
			for (num in seen)
				next[num] = seen[num];
		}
		for (num in now) {
			var count = now[num];
			if (!seen || (watching && (on_index_of(board) || num == THREAD)))
				next[num] = fresh ? count : Math.max(count, next[num] || 0);
			else if (fresh && num in seen)
				next[num] = Math.min(seen[num], count);
		}
		var text = JSON.stringify(next);
		if (text !== JSON.stringify(seen)) {
			try {
				localStorage.setItem(key, text);
			}
			catch (e) {}
		}
	}

	// {posts, threads, fresh}: what is new on the board; fresh being the
	// threads among them that are new altogether
	function unseen(board) {
		var news = {posts: 0, threads: 0, fresh: 0};
		var now = current[board];
		if (!now)
			return news;
		var seen = read(board + 'threads') || {};
		var hidden = read('hide') || {};
		for (var num in now) {
			// What this very page shows is not news to it
			if (on_index_of(board) || num == THREAD || hidden[num])
				continue;
			// A thread is its opening post and its replies
			var known = num in seen;
			var posts = now[num] + 1 - (known ? seen[num] + 1 : 0);
			if (posts > 0) {
				news.posts += posts;
				news.threads++;
				if (!known)
					news.fresh++;
			}
		}
		return news;
	}

	function describe(news) {
		if (!news.posts)
			return '';
		var text = news.posts + ' new post' + (news.posts == 1 ? '' : 's');
		if (news.threads == 1)
			text += news.fresh ? ' in a new thread' : ' in one thread';
		else {
			text += ' in ' + news.threads + ' threads';
			if (news.fresh)
				text += ', ' + news.fresh + ' of them new';
		}
		return text;
	}

	function render(board) {
		var $link = link_of(board);
		if (!$link.length)
			return;
		var news = enabled() ? unseen(board) : {posts: 0};
		$link.attr('data-value', news.posts > 99 ? '99+' : news.posts || '');
		nav_note($link, 'alert', describe(news));
	}

	function render_all() {
		boards().forEach(render);
	}

	function sync() {
		if (!enabled())
			return;
		$.ajax({
			url: config.API_URL + 'sizes',
			dataType: 'json',
			success: function (sizes) {
				if (!sizes || typeof sizes != 'object')
					return;
				// Boards left out are closed to us right now
				current = sizes;
				syncedAt = Date.now();
				boards().forEach(function (board) {
					mark_seen(board, true);
					render(board);
				});
			},
		});
	}

	// A new connection: ask how things stand
	dispatcher[DEF.POST_ALERT_SYNC] = sync;

	function is_mine(num) {
		return num in ownPosts || !!(read('mine') || {})[num];
	}

	// Somebody posted: [board, number of the post], in thread `op`
	dispatcher[DEF.POST_ALERT] = function (msg, op) {
		var board = msg[0], num = msg[1];
		var now = current[board];
		// Before the first sync there is nothing to add to
		if (!enabled() || !now || !op)
			return;
		if (!(op in now))
			// A new thread; or one we did not know of, with a reply
			now[op] = num == op ? 0 : 1;
		else if (num != op)
			now[op]++;
		mark_seen(board, false, is_mine(num));
		render(board);
		// Our own post is seen, whether or not this tab is still in front.
		// (It may only become known as ours a moment after this.)
		if (!looking() && (op == THREAD || on_index_of(board))) {
			setTimeout(function () {
				if (is_mine(num)) {
					mark_seen(board, false, true);
					render(board);
				}
			}, 2000);
		}
	};

	// Another tab went somewhere, or hid a thread
	window.addEventListener('storage', function (event) {
		if (!event.key || event.key == 'hide'
				|| /threads$/.test(event.key))
			render_all();
	});

	// Coming back to this tab: what it shows is seen now
	document.addEventListener('visibilitychange', function () {
		if (!looking() || !enabled())
			return;
		if (Date.now() - syncedAt > STALE)
			return sync();
		boards().forEach(function (board) {
			mark_seen(board);
			render(board);
		});
	});

	// Hiding or unhiding a thread in this tab
	Backbone.on('hide', function () {
		setTimeout(render_all, 0);
	});

	options.on('change:postAlert', function (model, on) {
		if (on)
			sync();
		else
			render_all();
	});
})();
