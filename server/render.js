var caps = require('./caps'),
    common = require('../common'),
    config = require('../config'),
    db = require('../db'),
    imager = require('../imager'),
    STATE = require('./state'),
    web = require('./web');

var RES = STATE.resources;
var escape = common.escape_html;


exports.write_thread_html = function (reader, req, out, opts) {
	var cookies = web.parse_cookie(req.headers.cookie);
	var mineSet = new Set();
	if(cookies.mine && cookies.mine.split)
		cookies.mine.split(',').map(n => {mineSet.add(parseInt(n, 10))});
	function tamashii(num) {
		var op = db.OPs[num];
		if (op && caps.can_access_thread(this.ident, op)){
			var desc = mineSet.has(num) && '(You)';
			this.callback(this.post_ref(num, op, desc));
		}
		else
			this.callback('>>' + num);
	}
	var oneeSama = new common.OneeSama(tamashii);
	oneeSama.tz_offset = req.tz_offset;

	opts.ident = req.ident;
	caps.augment_oneesama(oneeSama, opts);

	if (cookies.spoil == 'true')
		oneeSama.spoilToggle = (cookies.spoil == 'true');
  if (cookies.sauce == 'true')
    oneeSama.sauceToggle = true;
	if (cookies.agif == 'true')
		oneeSama.autoGif = true;
	if (cookies.rTime == 'true')
		oneeSama.rTime = true;
	if (cookies.linkify == 'true')
		oneeSama.eLinkify = true;
	if (common.thumbStyles.indexOf(cookies.thumb) >= 0)
		oneeSama.thumbStyle = cookies.thumb;
	var lastN = cookies.lastn && parseInt(cookies.lastn, 10);
	if (!lastN || !common.reasonable_last_n(lastN))
		lastN = STATE.hot.THREAD_LAST_N;
	oneeSama.lastN = lastN;

	var hidden = {};
	if (cookies.hide && !caps.can_moderate(req.ident)) {
		cookies.hide.slice(0, 200).split(',').forEach(function (num) {
			num = parseInt(num, 10);
			if (num)
				hidden[num] = null;
		});
	}

	var write_see_all_link;

	reader.on('thread', function (op_post, omit, image_omit) {
		if (op_post.num in hidden)
			return;
		op_post.omit = omit;
		var full = oneeSama.full = !!opts.fullPosts;
		oneeSama.op = opts.fullLinks ? false : op_post.num;
		var first = oneeSama.monomono(op_post, full && 'full');
		first.pop();
		out.write(first.join(''));

		write_see_all_link = omit && function (first_reply_num) {
			var o = common.abbrev_msg(omit, image_omit);
			if (opts.loadAllPostsLink) {
				var url = '' + op_post.num;
				if (first_reply_num)
					url += '#' + first_reply_num;
				o += ' '+common.action_link_html(url,
						'See all');
			}
			out.write('\t<span class="omit">'+o+'</span>\n');
		};

		reader.once('endthread', close_section);
	});


	reader.on('post', function (post) {
		if (post.num in hidden || post.op in hidden)
			return;
		if (write_see_all_link) {
			write_see_all_link(post.num);
			write_see_all_link = null;
		}
		out.write(oneeSama.mono(post));
	});

	function close_section() {
		out.write('</section><hr class="sectionHr">\n');
	}
};

function make_link_rels(board, bits) {
	var path = imager.config.MEDIA_URL + 'css/',
		// Object of CSS versions
		css = STATE.hot.css;

	bits.push(['stylesheet', path + css['base.css']]);

	var theme_css = css[STATE.hot.BOARD_CSS[board] + '.css'];
	bits.push(['stylesheet', path + theme_css, 'theme']);

	return bits.map(function (p) {
		var html = '\t<link rel="'+p[0]+'" href="'+p[1]+'"';
		if (p[2])
			html += ' id="' + p[2] + '"';
		return html + '>\n';
	}).join('');
}

exports.write_board_head = function (out, board, nav) {
	var indexTmpl = RES.indexTmpl;
	var title = STATE.hot.TITLES[board] || escape(board);
	var metaDesc = "Real-time imageboard";

	var i = 0;
	out.write(indexTmpl[i++]);
	out.write(title);
	out.write(indexTmpl[i++]);
	out.write(escape(metaDesc));
	out.write(indexTmpl[i++]);
	out.write(make_board_meta(board, nav));
	out.write(indexTmpl[i++]);
	if (RES.navigationHtml)
		out.write(RES.navigationHtml);
	out.write(indexTmpl[i++]);
	out.write(title);
	out.write(indexTmpl[i++]);
};

exports.write_board_title = function(out, board){
	var title = STATE.hot.TITLES[board] || escape(board);
	out.write('<h1>'+title+'</h1>');
};

exports.write_thread_head = function (out, board, op, opts) {
	var indexTmpl = RES.indexTmpl;
	var title = '/'+escape(board)+'/ - ';
	if (opts.subject)
		title += escape(opts.subject) + ' (#' + op + ')';
	else
		title += '#' + op;
	var metaDesc = "Real-time imageboard thread";

	var i = 0;
	out.write(indexTmpl[i++]);
	out.write(title);
	out.write(indexTmpl[i++]);
	out.write(escape(metaDesc));
	out.write(indexTmpl[i++]);
	out.write(make_thread_meta(board, op, opts.abbrev));
	out.write(indexTmpl[i++]);
	if (RES.navigationHtml)
		out.write(RES.navigationHtml);
	out.write(indexTmpl[i++]);
	out.write('Thread #' + op);
	out.write(indexTmpl[i++]);
	out.write(common.action_link_html('#bottom', 'Bottom'));
  out.write(' ');
	out.write(common.action_link_html('', 'Expand Images', 'expandImages'));
	out.write('<hr class="sectionHr">\n');
};

exports.write_thread_title = function(out, board, op, opts){
	var title = '/'+escape(board)+'/';
	if (opts.subject)
		title += ' - ' + escape(opts.subject) + ' (#' + op + ')';
	else
		title += ' - #' + op;
	out.write('<h1>'+title+'</h1>');
	out.write(common.action_link_html('#bottom', 'Bottom'));
  out.write(' ');
	out.write(common.action_link_html('', 'Expand Images', 'expandImages'));
	out.write('<hr class="sectionHr">\n');
};

function make_board_meta(board, info) {
	var bits = [];
	if (info.cur_page >= 0)
		bits.push(['index', '.']);
	return make_link_rels(board, bits);
}

function make_thread_meta(board, num, abbrev) {
	var bits = [['index', '.']];
	if (abbrev)
		bits.push(['canonical', num]);
	return make_link_rels(board, bits);
}

exports.make_pagination_html = function (info) {
	var bits = ['<nav class="pagination act">'], cur = info.cur_page;
	if (cur >= 0)
		bits.push('<a href=".">live</a>');
	else
		bits.push('<strong>live</strong>');
	var start = 0, end = info.pages, step = 1;
	if (info.ascending) {
		start = end - 1;
		end = step = -1;
	}
	for (var i = start; i != end; i += step) {
		if (i != cur)
			bits.push('<a href="page' + i + '">' + i + '</a>');
		else
			bits.push('<strong>' + i + '</strong>');
	}
	bits.push('] [<a class="catalogLink">Catalog</a>');
	bits.push('</nav>');
	return bits.join('');
};

var returnHTML = common.action_link_html('.', 'Return').replace(
		'span', 'span id="bottom"').replace('</span>', '] [<a href="#">Top</a></span>');

// Shown to staff whose session ran out, in place of the mod tools just
// silently vanishing. Dismissing it forgets the dead login cookie.
var staleLoginHtml = '<div id="staleLogin" style="position:fixed;right:1em;'
	+ 'bottom:1em;z-index:999;padding:.5em .8em;background:#282a2e;'
	+ 'color:#c5c8c6;border:1px solid #cc6666;border-radius:3px">'
	+ 'Staff session expired. <a id="staleLoginLink" href="/login">'
	+ 'Log in again</a> <a id="staleLoginDismiss" href="#" '
	+ 'title="Dismiss">&times;</a></div>\n<script>(function () {\n'
	+ 'var link = document.getElementById("staleLoginLink");\n'
	+ 'link.href = "/login?next="\n'
	+ '	+ encodeURIComponent(location.pathname + location.search);\n'
	// In place, where the staff panel (client/staff.js) is there to do it
	+ 'link.onclick = function (e) {\n	if (!window.staffPanel)\n'
	+ '		return;\n	e.preventDefault();\n	e.stopPropagation();\n'
	+ '	staffPanel.open();\n};\n'
	+ 'document.getElementById("staleLoginDismiss").onclick = '
	+ 'function (e) {\n	e.preventDefault();\n'
	+ '	var gone = "a=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT";\n'
	+ '	var host = location.hostname.split(".");\n'
	+ '	document.cookie = gone;\n'
	+ '	for (var i = 0; i < host.length - 1; i++)\n'
	+ '		document.cookie = gone + "; domain=" + host.slice(i).join(".");\n'
	+ '	document.getElementById("staleLogin").remove();\n};\n'
	+ '})();</script>\n';

exports.write_page_end = function (out, ident, returnLink, min) {
	if (returnLink)
		out.write(returnHTML);
	var last = RES.indexTmpl.length - 1;
	if (!min)
		out.write(RES.indexTmpl[last]);
	if (ident && !min) {
		if (caps.can_administrate(ident))
			out.write('<script src="../admin.js"></script>\n');
		else if (caps.can_moderate(ident))
			out.write('<script src="../mod.js"></script>\n');
		else if (ident.staleLogin)
			out.write(staleLoginHtml);
	}
};
