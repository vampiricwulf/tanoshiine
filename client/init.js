var CurThread, CATALOG;

var $DOC = $(document);
var $name = $('input[name=name]'), $email = $('input[name=email]');
var $ceiling = $('hr.sectionHr:first');

PAGE_BOTTOM = -1;
var menuOptions = ['Focus'];
var menuHandlers = {};

var syncs = {}, ownPosts = {};
var readOnly = ['archive'];

var connSM = new FSM('load');
var postSM = new FSM('none');
var TAB_ID = random_id();
var CONN_ID;

// Notes shown as the tooltip of links in the board navigation. Each kind
// ('curfew', 'alert') is set by its own feature; an empty text removes it.
function nav_note($links, kind, text) {
	$links.each(function () {
		var $link = $(this);
		var notes = $link.data('navNotes') || {};
		notes[kind] = text || '';
		$link.data('navNotes', notes);
		var all = ['curfew', 'alert'].map(function (kind) {
			return notes[kind];
		}).filter(Boolean);
		if (all.length)
			$link.attr('title', all.join(' \u2014 '));
		else
			$link.removeAttr('title');
	});
}

var isMobile = /Android|iP(?:hone|ad|od)|Windows Phone/.test(navigator.userAgent);

var oneeSama = new OneeSama(function (num) {
	var frag;
	if (this.links && num in this.links) {
		var op = this.links[num];
		var post = Threads.lookup(num, op);
		var desc = post && post.get('mine') && '(You)';
		frag = this.post_ref(num, op, desc);
	}
	else
		frag = '>>' + num;
	this.callback(frag);
});
oneeSama.full = oneeSama.op = THREAD;

// Pass relative post timestamp setting to the client-side oneeSama
if ($.cookie('rTime') == 'true')
	oneeSama.rTime = true;
// Pass linkification setting to client-side oneeSama
if ($.cookie('linkify') == 'true')
	oneeSama.eLinkify = true;
