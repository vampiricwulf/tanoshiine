var saku, postForm;
var UPLOADING_MSG = 'Uploading...';

connSM.on('synced', postSM.feeder('sync'));
connSM.on('dropped', postSM.feeder('desync'));
connSM.on('desynced', postSM.feeder('desync'));

postSM.act('* + desync -> none', function () {
	if (postForm) {
		postForm.$el.removeClass('editing');
		postForm.$input.val('');
		postForm.finish();
	}
	$('aside').remove();
});

postSM.act('none + sync, draft, alloc + done -> ready', function () {
	if (postForm) {
		postForm.remove();
		postForm = null;
		saku = null;
	}
	insert_pbs();

	var m = window.location.hash.match(/^#q(\d+)$/);
	if (m) {
		var id = parseInt(m[1], 10);
		if ($('#' + id).hasClass('highlight')) {
			window.location.hash = '#' + id;
			open_post_box(id);
			postForm.add_ref(id);
		}
	}
});

postSM.act('ready + new -> draft', function (aside) {
	var op = null;
	var $sec = aside.closest('section');
	if ($sec.length) {
		op = extract_num($sec);
	}
	else {
		$sec = $('<section/>');
	}
	saku = new Saku({op: op});
	postForm = new ComposerView({model: saku, dest: aside, thread: $sec});
});

postSM.preflight('draft', function (aside) {
	return aside.is('aside');
});

postSM.act('draft + alloc -> alloc', function (msg) {
	postForm.on_allocation(msg);
});

$DOC.on('click', 'aside a', _.wrap(function () {
	postSM.feed('new', $(this).parent());
}, with_dom));

$DOC.on('keydown', handle_shortcut);

function handle_shortcut(event) {
	if (!event.altKey)
		return;
	if (event.key && String.fromCharCode(event.which).toUpperCase() !== event.key.toUpperCase())
		return;

	var used = false;
	switch (event.which) {
		case shortcutKeys['new']:
			if (!shortcutKeys.newc)
				return;
			var $aside = THREAD ? $('aside') : $ceiling.next();
			if ($aside.is('aside') && $aside.length == 1) {
				with_dom(function () {
					postSM.feed('new', $aside);
				});
				used = true;
			}
			break;
		case shortcutKeys.togglespoiler:
			if (!shortcutKeys.togglespoilerc)
				return;
			if (postForm) {
				postForm.on_toggle(event);
				used = true;
			}
			break;
		case shortcutKeys.done:
			if (!shortcutKeys.donec)
				return;
			if (postForm) {
				if (!postForm.submit.attr('disabled')) {
					postForm.finish_wrapped();
					used = true;
				}
			}
			break;
		// Insert text spoiler
		case shortcutKeys.textSpoiler:
			if (!shortcutKeys.textSpoilerc)
				return;
			if (postForm) {
				var $input = this.$input;
				var state = this.imouto.state2.spoiler;
				// Was spoiler already started?
				var sp = (state?'[/':' [')+'spoiler]';
				this.imouto.state2.spoiler = !state;
				$input.val($input.val()+sp);
				used = true;
			}
			break;
		case shortcutKeys.expandAll:
			if (!shortcutKeys.expandAllc)
				return;
			massExpander.set('expand', !massExpander.get('expand'));
			used = true;
			break;
	}

	if (used) {
		event.stopImmediatePropagation();
		event.preventDefault();
	}
}

function open_post_box(num) {
	var a = $('#' + num);
	postSM.feed('new', a.is('section')
			? a.children('aside') : a.siblings('aside'));
}

function make_reply_box() {
	return $('<aside class="act"><a>Reply</a></aside>');
}

function insert_pbs() {
	if (config.READ_ONLY || readOnly.indexOf(BOARD) >= 0)
		return;
	if (THREAD ? $('aside').length : $ceiling.next().is('aside'))
		return;
	make_reply_box().appendTo('section');
	if (!nashi.upload && BUMP)
		$ceiling.after('<aside class="act"><a>New thread</a></aside>');
}

function get_nonces() {
	var nonces;
	if (window.localStorage) {
		try {
			nonces = JSON.parse(localStorage.postNonces);
		}
		catch (e) {}
	}
	else {
		nonces = ComposerView.nonces;
	}
	return nonces || {};
}

function save_nonces(nonces) {
	if (window.localStorage)
		localStorage.postNonces = JSON.stringify(nonces);
	else
		ComposerView.nonces = nonces;
}

function today_id() {
	return Math.floor(new Date().getTime() / (1000*60*60*24));
}

function create_nonce() {
	var nonces = get_nonces();
	var nonce = random_id();
	nonces[nonce] = {
		tab: TAB_ID,
		day: today_id(),
	};
	save_nonces(nonces);
	return nonce;
}

function expire_nonces() {
	if (!window.localStorage)
		return;
	// we need a lock on postNonces really
	var nonces = get_nonces();

	// people messing with their system clock will mess with expiry, doh
	var changed = false;
	var yesterday = today_id() - 1;
	for (var nonce in nonces) {
		if (nonces[nonce].day >= yesterday)
			continue;
		delete nonces[nonce];
		changed = true;
	}

	if (changed)
		save_nonces(nonces);
}
setTimeout(expire_nonces, Math.floor(Math.random()*5000));

function destroy_nonce(nonce) {
	var nonces = get_nonces();
	if (!nonces[nonce])
		return;
	delete nonces[nonce];
	save_nonces(nonces);
}

var Saku = Backbone.Model.extend({
	idAttribute: 'num',
});

var ComposerView = Backbone.View.extend({
	events: {
		'input #subject': model_link('subject'),
		'keydown #trans': 'on_key_down',
		'click #done': 'finish_wrapped',
		'click #toggle': 'on_toggle',
		'click #selfspoil' : 'on_selfspoil',
	},

	initialize: function (dest) {

		this.listenTo(this.model, 'change', this.render_buttons);
		this.listenTo(this.model, 'change:spoiler', this.render_spoiler_pane);
		this.listenTo(options, 'change:noplaceholdertoggle', this.render_placeholder);
		this.listenTo(options, 'change:noselfspoilbutton', this.render_selfspoilbutton);

		var attrs = this.model.attributes;
		var op = attrs.op;
		var post = op ? $('<article/>') : dest.thread;
		this.setElement(post[0]);

		this.buffer = $('<p/>');
		this.line_buffer = $('<p/>');
		this.meta = $('<header><a class="nope"><b/></a> <time/></header>');
		this.$input = $('<textarea/>', {
			name: 'body',
			id: 'trans',
			rows: '1',
			"class": 'themed',
			autocomplete: 'off',
		});
		this.submit = $('<input>', {
			id: 'done', type: 'button', value: 'Done',
		});
		this.$selfspoil = $('<input>', {
			type: 'button', id: 'selfspoil', value: 'Spoil Image', tabindex: "-1", hidden: options.get("noselfspoilbutton")
		});		
		this.$subject = $('<input/>', {
			id: 'subject',
			'class': 'themed',
			maxlength: hotConfig.SUBJECT_MAX_LENGTH,
			width: '80%',
		});
		this.$captcha = $("<div id='threadCaptcha'>Loading...</div>");
		this.captchaID;
		this.showCaptcha = (hotConfig.POST_PASS_NEEDED && !options.get("postPassword") && hotConfig.POST_PASS_CAPTCHA && (!hotConfig.POST_PASS_THREADONLY || !op));
		this.blockquote = $('<blockquote/>');
		this.$sizer = $('<pre/>').appendTo('body');
		this.pending = '';
		this.line_count = 1;
		this.char_count = 0;
		this.imouto = new OneeSama(function (num) {
			var $s = $('#' + num);
			if (!$s.is('section'))
				$s = $s.closest('section');
			if ($s.is('section'))
				this.callback(this.post_ref(num, extract_num($s)));
			else
				this.callback(safe('<a class="nope">&gt;&gt;' + num
						+ '</a>'));
		});
		this.imouto.callback = inject;
		this.imouto.op = THREAD;
		this.imouto.state = [DEF.S_BOL, 0];
		// TODO: Convert current OneeSama.state array to more flexible object
		this.imouto.state2 = {spoiler: 0};
		this.imouto.buffer = this.buffer;
		this.imouto.eLinkify = oneeSama.eLinkify;
		this.imouto.hook('spoilerTag', touchable_spoiler_tag);
		oneeSama.trigger('imouto', this.imouto);

		shift_replies(dest.thread);
		this.blockquote.append(this.buffer, this.line_buffer, this.$input);
		post.append(this.meta, this.blockquote);
		if(this.showCaptcha)
			post.append('<label for="captcha">Captcha Status: </label>', this.$captcha);
		if (!op) {
			post.append('<label for="subject">Subject: </label>',
					this.$subject);
			this.blockquote.hide();
		}
		this.uploadForm = this.make_upload_form();
		post.append(this.uploadForm);
		oneeSama.trigger('draft', post);

		this.propagate_ident();
		dest.dest.replaceWith(post);

		this.$input.input(this.on_input.bind(this, undefined));

		if(this.showCaptcha)
			this.request_new_captcha();
		if (op) {
			this.resize_input();
			this.$input.focus();
		}
		else {
			post.after('<hr class="sectionHr"/>');
			this.$subject.focus();
		}
		$('aside').remove();
		this.render_placeholder(options, options.get('noplaceholdertoggle'));
		preload_panes();
	},

	propagate_ident: function () {
		if (this.model.get('num'))
			return;
		var parsed = parse_name($name.val().trim());
		var haveTrip = parsed[1] || parsed[2];
		var meta = this.meta;
		var $b = meta.find('b');
		if (parsed[0])
			$b.text(parsed[0] + ' ');
		else
			$b.text(haveTrip ? '' : DEF.ANON);
		if (haveTrip)
			$b.append($.parseHTML(' <code>!?</code>'));
		oneeSama.trigger('fillMyName', $b);
		var email = $email.val().trim();
		if (is_noko(email))
			email = '';
		var tag = meta.children('a:first');
		if (email)
			tag.attr({href: 'mailto:' + email, target: '_blank',
					'class': 'email'});
		else
			tag.removeAttr('href').removeAttr('target').attr('class',
					'nope');
	},

	on_allocation: function (msg) {
		var num = msg.num;
		ownPosts[num] = true;
		this.model.set({num: num});
		this.flush_pending();
		var header = $(flatten(oneeSama.atama(msg)).join(''));
		this.meta.replaceWith(header);
		this.meta = header;
		var op = this.model.get('op');
		if (op)
			this.$el.addClass('editing');
		else
			spill_page();
		this.$el.attr('id', num);

		if (msg.image)
			this.insert_uploaded(msg.image);

		if (this.uploadForm)
			this.uploadForm.append(this.submit);
		else
			this.blockquote.after(this.submit);
		if (!op) {
			this.$subject.siblings('label').andSelf().remove();
			this.blockquote.show();
			this.resize_input();
			this.$input.focus();
		}
		if(this.showCaptcha)
			this.$captcha.siblings('label').andSelf().remove();

		window.onbeforeunload = function () {
			return "You have an unfinished post.";
		};
	},

	on_image_alloc: function (msg) {
		var attrs = this.model.attributes;
		if (attrs.cancelled)
			return;
		if (!attrs.num && !attrs.sentAllocRequest) {
			send([DEF.INSERT_POST, this.make_alloc_request(null, msg)]);
			this.model.set({sentAllocRequest: true});
		}
		else {
			send([DEF.INSERT_IMAGE, msg]);
		}
	},

	entry_scroll_lock: function () {
		/* NOPE */
		if (lockTarget == PAGE_BOTTOM) {
			/* Special keyup<->down case */
			var height = $DOC.height();
			if (height > lockKeyHeight)
				window.scrollBy(0, height - lockKeyHeight + 1);
		}
	},

	on_key_down: function (event) {
		if (lockTarget == PAGE_BOTTOM) {
			lockKeyHeight = $DOC.height();
			_.defer($.proxy(this, 'entry_scroll_lock'));
		}
		switch (event.which) {
			case 13:
				event.preventDefault();
				/* fall-through */
			case 32:
				var c = event.which == 13 ? '\n' : ' ';
				// predict result
				var input = this.$input[0];
				var val = this.$input.val();
				val = val.slice(0, input.selectionStart) + c +
						val.slice(input.selectionEnd);
				this.on_input(val);
				break;
			default:
				handle_shortcut.bind(this)(event);
		}
	},

	on_input: function (val) {
		var $input = this.$input;
		var start = $input[0].selectionStart, end = $input[0].selectionEnd;
		if (val === undefined)
			val = $input.val();

		/* Turn YouTube links into proper refs */
		var changed = false;
		while (true) {
			var m = val.match(yt_re);
			if (!m)
				break;
			/* Substitute */
			var t = m[2] ? "#t="+m[2] : '';
			var v = '>>>/watch?v=' + m[1] + t;
			val = embedRewrite(m,v);
		}

		/* and SoundCloud links */
		while (true) {
			var m = val.match(soundcloud_url_re);
			if (!m)
				break;
			var sc = '>>>/soundcloud/' + m[1];
			val = embedRewrite(m, sc);
		}

		/* Danbooru links - To be revisited
		while (true){
		    var m = val.match(danbooru_re);
		    if (!m)
		        break;
		    var danb = '>>>/danbooru/' + m[1];
		    val = embedRewrite(m, danb);
		}*/

		// Pastebin links
		while(true){
		    var m = val.match(pastebin_re);
		    if (!m)
		        break;
		    var pbin = '>>>/pastebin/' +m[2];
		    val = embedRewrite(m, pbin);
		}

		// Tweet links
		while (true) {
			var m = val.match(tweet_re);
			if (!m)
				break;
			var tw = '>>>/tweet/' + m[2];
			val = embedRewrite(m, tw);
		}

		// Bluesky links
		while (true) {
			var m = val.match(bsky_re);
			if (!m)
				break;
			var bs = '>>>/bsky/' + m[1] + '/' + m[2];
			val = embedRewrite(m, bs);
		}
		if (changed)
			$input.val(val);

		var nl = val.lastIndexOf('\n');
		if (nl >= 0) {
			var ok = val.substr(0, nl);
			val = val.substr(nl+1);
			$input.val(val);
			if (this.model.get('sentAllocRequest') || /[^ ]/.test(ok))
				this.commit(ok + '\n');
		}
		else {
			var len = val.length;
			var rev = val.split('').reverse().join('');
			var m = rev.match(/^(\s*\S+\s+\S+)\s+(?=\S)/);
			if (m) {
				var lim = len - m[1].length;
				var destiny = val.substr(0, lim);
				this.commit(destiny);
				val = val.substr(lim);
				start -= lim;
				end -= lim;
				$input.val(val);
				$input[0].setSelectionRange(start, end);
			}
		}

		$input.attr('maxlength', DEF.MAX_POST_CHARS - this.char_count);
		this.resize_input(val);
		function embedRewrite(m, rw){
		        var old = m[0].length;
		        var newVal = val.substr(0, m.index) + rw + val.substr(m.index + old);
			changed = true;
			if (m.index < start) {
				var diff = old - rw.length;
				start -= diff;
				end -= diff;
			}
		        return newVal;
		}
	},

	on_selfspoil: function() {
		send([DEF.SPOILER_OWN_IMAGE]);
		this.$selfspoil.remove();
	},

	on_selfdeleteIMG: function() {
		send([DEF.DELETE_OWN_IMAGE]);
		this.$selfspoil.remove();
		this.remove_uploaded();
	},

		on_selfdeletePost: function() {
		send([DEF.DELETE_OWN_POST]);
		this.$selfspoil.remove();
		this.$input.remove();
	},

	add_ref: function (num, sel, selNum) {
		/* If a >>link exists, put this one on the next line */
		var $input = this.$input;
		var val = $input.val();
		if (/^>>\d+$/.test(val)) {
			$input.val(val + '\n');
			this.on_input();
			val = $input.val();
		}
		// Quote selected text automatically, if selction ends in target post
		if (sel != '' && selNum == num) {
			sel = sel.split('\n');
			// Prepend > to each line
			for (var i = 0; i < sel.length; i++) {
				sel[i] = '>' + sel[i];
			}
			num += '\n' + sel.join('\n') + '\n';
		}
		$input.val(val + '>>' + num);
		$input[0].selectionStart = $input.val().length;
		this.on_input();
		$input.focus();
	},

	resize_input: function (val) {
		var $input = this.$input;
		if (typeof val != 'string')
			val = $input.val();

		this.$sizer.text(val);
		var left = $input.offset().left - this.$el.offset().left;
		var size = this.$sizer.width() + DEF.INPUT_ROOM;
		size = Math.max(size, inputMinSize - left);
		$input.css('width', size + 'px');
	},

	dispatch: function (msg) {
		var a = msg.arg;
		switch (msg.t) {
			case 'alloc':
				this.on_image_alloc(a);
				break;
			case 'error':
				this.upload_error(a);
				break;
			case 'status':
				this.upload_status(a);
				break;
		}
	},

	upload_status: function (msg) {
		if (this.model.get('cancelled'))
			return;
		this.model.set('uploadStatus', msg);
	},

	upload_error: function (msg) {
		if (this.model.get('cancelled'))
			return;
		this.model.set({uploadStatus: msg, uploading: false});
		if (this.uploadForm)
			this.uploadForm.find('input[name=alloc]').remove();
	},

	upload_finished_fallback: function () {
		// this is just a fallback message for when we can't tell
		// if there was an error due to cross-origin restrictions
		var a = this.model.attributes;
		var stat = a.uploadStatus;
		if (!a.cancelled && a.uploading && (!stat || stat == UPLOADING_MSG))
			this.model.set('uploadStatus', 'Unknown result.');
	},

	insert_uploaded: function (info) {
		var form = this.uploadForm, op = this.model.get('op');
		insert_image(info, form.siblings('header'), !op);
		this.$imageInput.siblings('strong').andSelf().add(this.$cancel
				).remove();
		form.find('#toggle').remove();
		if(!info.spoiler)
			form.prepend(this.$selfspoil);
		this.flush_pending();
		this.model.set({uploading: false, uploaded: true,
				sentAllocRequest: true});

		/* Stop obnoxious wrap-around-image behaviour */
		var $img = this.$el.find('img');
		this.blockquote.css({
			'margin-left': $img.css('margin-right'),
			'padding-left': $img.width(),
			'max-width': 'calc(93vw - '+$img.width()+'px - 25px)',
		});

		this.resize_input();
	},

	remove_uploaded: function() {
		this.blockquote.css({
			'margin-left': '',
			'padding-left': '',
			'max-width': '',
		});
		this.resize_input();
	},

	make_alloc_request: function (text, image) {
		var msg = {nonce: create_nonce()};
		function opt(key, val) {
			if (val)
				msg[key] = val;
		}
		opt('name', $name.val().trim());
		opt('email', $email.val().trim());
		opt('subject', this.$subject.val().trim());
		opt('captchaID', this.captchaID);
		opt('postPassword', options.get('postPassword'));
		opt('frag', text);
		opt('image', image);
		opt('op', this.model.get('op'));
		return msg;
	},

	commit: function (text) {
		var lines;
		if (text.indexOf('\n') >= 0) {
			lines = text.split('\n');
			this.line_count += lines.length - 1;
			var breach = this.line_count - DEF.MAX_POST_LINES + 1;
			if (breach > 0) {
				for (var i = 0; i < breach; i++)
					lines.pop();
				text = lines.join('\n');
				this.line_count = DEF.MAX_POST_LINES;
			}
		}
		var left = DEF.MAX_POST_CHARS - this.char_count;
		if (left < text.length)
			text = text.substr(0, left);
		if (!text)
			return;
		this.char_count += text.length;

		/* Either get an allocation or send the committed text */
		var attrs = this.model.attributes;
		if (!attrs.num && !attrs.sentAllocRequest) {
			send([DEF.INSERT_POST, this.make_alloc_request(text, null)]);
			this.model.set({sentAllocRequest: true});
		}
		else if (attrs.num)
			send(text);
		else
			this.pending += text;

		/* Add it to the user's display */
		var line_buffer = this.line_buffer;
		if (lines) {
			lines[0] = line_buffer.text() + lines[0];
			line_buffer.text(lines.pop());
			for (var i = 0; i < lines.length; i++)
				this.imouto.fragment(lines[i] + '\n');
		}
		else {
			line_buffer.append(document.createTextNode(text));
			line_buffer[0].normalize();
		}
	},

	flush_pending: function () {
		if (this.pending) {
			send(this.pending);
			this.pending = '';
		}
	},

	cancel: function () {
		if (this.model.get('uploading')) {
			this.$iframe.remove();
			this.$iframe = $('<iframe></iframe>', {
				src: '', name: 'upload', id: 'hidden-upload',
			}).appendTo('body');
			this.upload_error('');
			this.model.set({cancelled: true});
		}
		else
			this.finish_wrapped();
	},

	finish: function () {
		if (this.model.get('num')) {
			this.flush_pending();
			this.commit(this.$input.val());
			this.$input.remove();
			this.submit.remove();
			if (this.uploadForm)
				this.uploadForm.remove();
			if (this.$iframe) {
				this.$iframe.remove();
				this.$iframe = null;
			}
			this.imouto.fragment(this.line_buffer.text());
			this.buffer.replaceWith(this.buffer.contents());
			this.line_buffer.remove();
			this.blockquote.css({'margin-left': '', 'padding-left': '', 'max-width': ''});
			send([DEF.FINISH_POST]);
			this.preserve = true;
		}
		postSM.feed('done');
	},

	remove: function () {
		if (!this.preserve) {
			if (!this.model.get('op'))
				this.$el.next('hr.sectionHr').remove();
			this.$el.remove();
		}
		this.$sizer.remove();
		if (this.$iframe) {
			this.$iframe.remove();
			this.$iframe = null;
		}
		this.stopListening();
		window.onbeforeunload = null;
	},

	render_buttons: function () {
		var attrs = this.model.attributes;
		var allocWait = attrs.sentAllocRequest && !attrs.num;
		var d = attrs.uploading || allocWait;
		var self = this;
		with_dom(function () {
			/* Beware of undefined! */
			self.submit.prop('disabled', !!d);
			if (attrs.uploaded)
				self.submit.css({'margin-left': '0'});
			self.$cancel.prop('disabled', !!allocWait);
			self.$cancel.toggle(!!(!attrs.num || attrs.uploading));
			self.$imageInput.prop('disabled', !!attrs.uploading);
			self.$uploadStatus.html(attrs.uploadStatus);
		});
	},

	render_placeholder: function (model, newValue) {
		if (!newValue){
			this.$input[0].placeholder = '█';
		} else {
			this.$input[0].placeholder = '';
		}
	},

	render_selfspoilbutton: function (model, newValue) {
			this.$selfspoil[0].hidden = newValue;
	},

	prep_upload: function () {
		this.model.set('uploadStatus', UPLOADING_MSG);
		this.$input.focus();
		var attrs = this.model.attributes;
		return {spoiler: attrs.spoiler, op: attrs.op || 0};
	},

	notify_uploading: function () {
		this.model.set({uploading: true, cancelled: false});
		this.$input.focus();
	},

	make_upload_form: function () {
		var accepted = '.png,.jpg,.jpeg,.jfif,.gif';
		if (imagerConfig.WEBP)
			accepted += ",.webp";
		if (imagerConfig.JXL)
			accepted += ",.jxl";
		if (imagerConfig.AVIF)
			accepted += ",.avif";
		if (imagerConfig.WEBM)
			accepted += ",.webm,.mkv,.mp4,.m4v,.mov,.ogv";
		if (imagerConfig.AUDIOFILES)
			accepted += ",.mp3,.ogg,.oga,.opus,.wav,.flac,.m4a";
		if (imagerConfig.SVG)
			accepted += ",.svg";
		if (imagerConfig.PDF)
			accepted += ",.pdf";
		var form = $('<form method="post" enctype="multipart/form-data" '
			+ 'target="upload"></form>');
		this.$cancel = $('<input>', {
			type: 'button', value: 'Cancel',
			click: $.proxy(this, 'cancel'),
		});
		this.$imageInput = $('<input>', {
			type: 'file', id: 'image', name: 'image',
			accept: accepted,
			change: $.proxy(this, 'on_image_chosen'),
		});
		this.$toggle = $('<input>', {
			type: 'button', id: 'toggle',
		});
		this.$uploadStatus = $('<strong/>');
		form.append(this.$cancel, this.$imageInput, this.$toggle, ' ',
				this.$uploadStatus);
		this.$iframe = $('<iframe></iframe>', {
			src: '', name: 'upload', id: 'hidden-upload',
		}).appendTo('body');
		if (nashi.upload) {
			this.$imageInput.hide();
			this.$toggle.hide();
		}
		this.model.set({spoiler: 0, nextSpoiler: -1});
		return form;
	},

	on_image_chosen: function () {
		if (this.model.get('uploading') || this.model.get('uploaded'))
			return;
		if (!this.$imageInput.val()) {
			this.model.set('uploadStatus', '');
			return;
		}
		var extra = this.prep_upload();
		var self = this;
		var input = this.$imageInput[0];
		this.notify_uploading();
		// If the server has this very file, there is nothing to upload
		claim_known_file(input.files && input.files[0], extra,
					function (claimed) {
			if (!claimed && postForm === self && still_uploading())
				self.submit_upload_form(extra);
		});
	},

	submit_upload_form: function (extra) {
		for (var k in extra)
			$('<input type=hidden>').attr('name', k).val(extra[k]
					).appendTo(this.uploadForm);
		this.uploadForm.prop('action', image_upload_url());
		// A disabled file input would be left out of the form
		this.$imageInput.prop('disabled', false);
		this.uploadForm.submit();
		this.$imageInput.prop('disabled', true);
		this.$iframe.load(function (event) {
			if (!postForm)
				return;
			var doc = this.contentWindow || this.contentDocument;
			if (!doc)
				return;
			try {
				var error = $(doc.document || doc).text();
				// if it's a real response, it'll postMessage to us,
				// so we don't have to do anything.
				if (/legitimate imager response/.test(error))
					return;
				// sanity check for weird browser responses
				if (error.length < 5 || error.length > 100)
					error = 'Unknown upload error.';
				postForm.upload_error(error);
			}
			catch (e) {
				// likely cross-origin restriction
				// wait before erroring in case the message shows up
				setTimeout(function () {
					postForm.upload_finished_fallback();
				}, 500);
			}
		});
	},

	on_toggle: function (event) {
		var attrs = this.model.attributes;
		if (!attrs.uploading && !attrs.uploaded) {
			event.preventDefault();
			event.stopImmediatePropagation();
			if (attrs.spoiler) {
				this.model.set({spoiler: 0});
				return;
			}
			var pick = pick_spoiler(attrs.nextSpoiler);
			this.model.set({spoiler: pick.index, nextSpoiler: pick.next});
		}
	},

	render_spoiler_pane: function (model, sp) {
		var img = sp ? spoiler_pane_url(sp) : mediaURL + 'css/ui/pane.png';
		this.$toggle.css('background-image', 'url("' + img + '")');
	},

	//thread captcha stuff
	captchaURL: '/captcha/',
	captchaTimeoutDuration: 5 * 60 * 1000,
	captchaTimeout: 0,
	request_new_captcha: function() {
		var self = this;
		$.ajax({
			url: this.captchaURL,
			success: renderCaptcha,
			error: handleLoadError,
		});

		function renderCaptcha(captcha) {
			var form = document.createElement('form');
			form.method = 'post';
			form.class = 'captchouli-width captchouli-form';
			form.style = 'font-family: Sans-Serif';
			form.innerHTML = captcha;
			self.captchaID = form['captchouli-id'].value;
			form.addEventListener('submit', handleSubmit);
			resetCaptcha();
			document.getElementById('threadCaptcha').appendChild(form);
			setTimeout(function(){
				$('.captchouli-width').width($('.captchouli-img').width()*3.2);
				$('input.captchouli-width').width($('.captchouli-img').width()*3);
			},100);
		}
		function resetCaptcha() {
			document.getElementById('threadCaptcha').innerHTML = '';
			if (self.captchaTimeout)
				clearTimeout(self.captchaTimeout);

			self.captchaTimeout = setTimeout(function () {
				self.captchaTimeout=0;
				document.getElementById('threadCaptcha').innerText = "Captcha timed out";
			}, self.captchaTimeoutDuration);
		}
		function handleLoadError() {
			document.getElementById('threadCaptcha').innerText = "Couldn\'t load captcha.";
		}
		function handleSubmitError() {
			document.getElementById('threadCaptcha').innerText = "Couldn\'t submit solution.";
		}
		function handleSubmit(event) {
			event.preventDefault();
			var formData = $(event.target).serialize();
			$.ajax({
				url: self.captchaURL,
				type: 'POST',
				data: formData,
				processData: false,
				contentType: 'application/x-www-form-urlencoded',
				success: handleResponse,
				error: handleSubmitError
			});
		}
		function handleResponse(resp) {
			var captchaDiv = document.getElementById('threadCaptcha');
			if (resp === self.captchaID) {
				captchaDiv.innerText = 'Captcha success';
			} else {
				renderCaptcha(resp);
			}
		}

	}
});

function image_upload_url(what) {
	var url = imagerConfig.UPLOAD_URL || '../upload/';
	return url + (what || '') + '?id=' + CONN_ID
}

// Is the post form still waiting on the upload that was started?
function still_uploading() {
	if (!postForm)
		return false;
	var attrs = postForm.model.attributes;
	return !!attrs.uploading && !attrs.cancelled;
}

/*
 * Before uploading a file, try to claim it: if the server has that very file
 * already and we can prove we have it too, the post is made from the
 * server's copy with nothing uploaded: the image arrives the usual way, as
 * an 'alloc' message. done(claimed); if not claimed, for whatever reason,
 * the caller uploads as usual.
 *
 * The file is told by its SHA-256. The proof is the SHA-256 of a salt the
 * server names followed by the file, which takes the file to work out.
 */
function claim_known_file(file, extra, done) {
	var subtle = window.crypto && crypto.subtle;
	if (imagerConfig.REUSE_DUPLICATES === false || !file || !subtle
			|| !window.FileReader || !window.Promise || !window.Uint8Array)
		return done(false);
	var finished = false, claiming = false;
	function finish(claimed) {
		if (finished)
			return;
		finished = true;
		clearTimeout(timer);
		done(!!claimed);
	}
	// Not worth holding the upload up for. (Once the claim is sent it is
	// waited for: giving up then could end in two images for one post.)
	var timer = setTimeout(function () {
		if (!claiming)
			finish(false);
	}, 5000);

	function hex(buffer) {
		var bytes = new Uint8Array(buffer), out = '';
		for (var i = 0; i < bytes.length; i++)
			out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
		return out;
	}
	function ask(what, body) {
		return new Promise(function (resolve, reject) {
			var xhr = new XMLHttpRequest();
			xhr.open('POST', image_upload_url(what));
			// Plain text spares a separate upload server the preflight
			xhr.setRequestHeader('Content-Type', 'text/plain');
			xhr.onload = function () {
				try {
					resolve(JSON.parse(xhr.responseText));
				}
				catch (e) {
					reject(e);
				}
			};
			xhr.onerror = reject;
			xhr.send(JSON.stringify(body));
		});
	}

	var reader = new FileReader();
	reader.onerror = function () {
		finish(false);
	};
	reader.onload = function () {
		var bytes = new Uint8Array(reader.result);
		var sha;
		subtle.digest('SHA-256', bytes).then(function (digest) {
			sha = hex(digest);
			return ask('known', {sha: sha});
		}).then(function (answer) {
			// A salt comes back whether or not the server has the file
			if (finished || !/^[0-9a-f]{32}$/.test(answer.salt))
				return false;
			var salted = new Uint8Array(16 + bytes.length);
			for (var i = 0; i < 16; i++)
				salted[i] = parseInt(answer.salt.substr(i * 2, 2), 16);
			salted.set(bytes, 16);
			return subtle.digest('SHA-256', salted).then(function (proof) {
				if (finished || !still_uploading())
					return false;
				claiming = true;
				return ask('claim', {sha: sha, proof: hex(proof),
					name: file.name, op: extra.op,
					spoiler: extra.spoiler}).then(function (answer) {
					return answer.ok;
				});
			});
		}).then(finish, function () {
			finish(false);
		});
	};
	reader.readAsArrayBuffer(file);
}

dispatcher[DEF.IMAGE_STATUS] = function (msg) {
	if (postForm)
		postForm.dispatch(msg[0]);
};

window.addEventListener('message', function (event) {
	if(!postForm || event.source !== postForm.$iframe[0].contentWindow) //Only listen to messages from the uploader
		return;
	var msg = event.data;
	if (msg == 'OK')
		return;
	else if (postForm)
		postForm.upload_error(msg);
}, false);

function spoiler_pane_url(sp) {
	return mediaURL + 'kana/spoil' + sp + '.png';
}

function preload_panes() {
	for (var i = 0; i < spoilerImages.length; i++)
		new Image().src = spoiler_pane_url(spoilerImages[i]);
}

oneeSama.hook("menuOptions", function (info) {
	if (!info.model) return; // can't interact with drafts
	if (postForm &&	postForm.model.id == info.model.id ) {
		if (info.model.attributes.image){
			if (!info.model.attributes.image.spoiler) info.options.push("Spoil Image");
			info.options.push("Delete Image");
		}
		info.options.push("Delete Post");
	}
});

menuHandlers["Spoil Image"] = function (model, $post) {
	if(postForm)
		postForm.on_selfspoil();
};

menuHandlers["Delete Image"] = function (model, $post) {
	if(postForm) 
		postForm.on_selfdeleteIMG();
};

menuHandlers["Delete Post"] = function (model, $post) {
	if(postForm) 
		postForm.on_selfdeletePost();
};

(function () {
	var CV = ComposerView.prototype;
	CV.finish_wrapped = _.wrap(CV.finish, with_dom);
})();