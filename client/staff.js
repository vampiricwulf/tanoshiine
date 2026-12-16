/*
 * Staff login and account panel, without leaving the board.
 *
 * Nothing on the page shows it exists. It opens by holding down the
 * feedback button (the mail icon of the banner, or the "Feedback" link when
 * the banner is off: the same #feedback element either way), with
 * Alt+Shift+L, or from the mod toolbox. Its layout is in less/base.less.
 * Logged out it offers the login, logged in the account: passkeys,
 * sessions, password. The standalone /login and /account pages do the
 * same and keep working; both talk to the routes in server/login.js.
 *
 * Being unlisted is a courtesy to regular users, not a secret. Logging in
 * is what guards the tools.
 */

var staffPanel = (function () {
	var HOLD = 600; // ms the mail button has to be held down for

	var panel, content, note;
	// AbortController of a passkey prompt that is waiting on the user
	var waiting;

	/* HELPERS */

	// el('a', {href: '#', textContent: 'x'}, [children or strings])
	function el(tag, props, kids) {
		var node = document.createElement(tag);
		for (var key in props) {
			if (key == 'style')
				node.style.cssText = props[key];
			else if (key == 'attrs') {
				for (var name in props.attrs)
					node.setAttribute(name, props.attrs[name]);
			}
			else
				node[key] = props[key];
		}
		(kids || []).forEach(function (kid) {
			node.appendChild(typeof kid == 'string'
					? document.createTextNode(kid) : kid);
		});
		return node;
	}

	function request(method, url, data) {
		var options = {method: method, credentials: 'same-origin'};
		if (data) {
			options.headers = {'Content-Type': 'application/json'};
			options.body = JSON.stringify(data);
		}
		return fetch(url, options).then(function (resp) {
			return resp.json().catch(function () {
				return {error: 'Server error.'};
			});
		}).then(function (result) {
			if (result.error)
				throw new Error(result.error);
			return result;
		});
	}

	function say(text, good) {
		if (!note)
			return;
		note.textContent = text || '';
		note.style.color = good ? '' : '#cc6666';
	}

	function fail(err) {
		if (err.name == 'AbortError')
			return;
		say(err.name == 'NotAllowedError' ? 'Cancelled.' : err.message);
	}

	// Binary values of WebAuthn travel as unpadded base64url
	function encode(buffer) {
		var bytes = new Uint8Array(buffer), text = '';
		for (var i = 0; i < bytes.length; i++)
			text += String.fromCharCode(bytes[i]);
		return btoa(text).replace(/\+/g, '-').replace(/\//g, '_')
			.replace(/=+$/, '');
	}

	function decode(text) {
		text = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
		var bytes = new Uint8Array(text.length);
		for (var i = 0; i < text.length; i++)
			bytes[i] = text.charCodeAt(i);
		return bytes.buffer;
	}

	// Passkeys only work on the exact address the server is set up for.
	// Browsers answer a mismatch with a cryptic SecurityError, so say why.
	function same_site(options) {
		if (options.origin === location.origin)
			return options;
		var err = new Error('Passkeys are set up for ' + options.origin
			+ ', but this page is ' + location.origin + '. The site admin'
			+ ' has to correct MAIN_SERVER_ORIGIN in imager/config.js.');
		err.name = 'ConfigError';
		throw err;
	}

	function can_passkey() {
		return !!(window.PublicKeyCredential && navigator.credentials);
	}

	function date(seconds) {
		return seconds ? new Date(seconds * 1000).toLocaleDateString()
			: 'never';
	}

	// Fingers rather than a mouse?
	function touch() {
		return !!(window.matchMedia
				&& matchMedia('(pointer: coarse)').matches);
	}

	// "Chrome on Windows" says more to its owner than a user agent string
	function device(ua) {
		var browser = /Edg\w*\//.test(ua) ? 'Edge'
			: /OPR\//.test(ua) ? 'Opera'
			: /Firefox\//.test(ua) ? 'Firefox'
			: /Chrome\/|CriOS\//.test(ua) ? 'Chrome'
			: /Safari\//.test(ua) ? 'Safari' : '';
		var system = /Android/.test(ua) ? 'Android'
			: /iPhone|iPad|iPod/.test(ua) ? 'iOS'
			: /Windows/.test(ua) ? 'Windows'
			: /Mac OS X/.test(ua) ? 'macOS'
			: /Linux/.test(ua) ? 'Linux' : '';
		if (browser && system)
			return browser + ' on ' + system;
		return browser || system || 'Unknown browser';
	}

	function field(label, props) {
		var input = el('input', props);
		return {input: input, row: el('label', {}, [label, input])};
	}

	function heading(text) {
		return el('b', {textContent: text,
			style: 'display:block;margin:1em 0 .3em'});
	}

	function button(text, action) {
		var node = el('input', {type: 'button', value: text,
			style: 'margin:.2em .4em .2em 0'});
		if (action)
			node.onclick = action;
		return node;
	}

	/* THE PANEL */

	function open() {
		if (panel)
			return;
		note = el('div', {style: 'min-height:1.2em;margin:.3em 0'});
		content = el('div');
		var shut = el('a', {href: '#', textContent: '\u00d7', title: 'Close',
			className: 'staffClose'});
		shut.onclick = function (event) {
			event.preventDefault();
			close();
		};
		// .modal brings the theme's colours
		panel = el('div', {id: 'staffPanel', className: 'modal'},
				[shut, note, content]);
		document.body.appendChild(panel);
		load();
	}

	function close() {
		if (!panel)
			return;
		stop_waiting();
		document.body.removeChild(panel);
		panel = content = note = null;
	}

	function toggle() {
		if (panel)
			close();
		else
			open();
	}

	function stop_waiting() {
		if (waiting)
			waiting.abort();
		waiting = null;
	}

	function show(nodes) {
		if (!content)
			return;
		stop_waiting();
		content.textContent = '';
		nodes.forEach(function (node) {
			content.appendChild(node);
		});
	}

	// Which side of the login are we on?
	function load() {
		var current = panel;
		request('GET', '/account/info').then(function (info) {
			if (panel === current)
				show_account(info);
		}, function (err) {
			if (panel !== current)
				return;
			show_login();
			if (err.message != 'Not logged in.')
				fail(err);
		});
	}

	// The page was rendered for whoever we were before; fetch it again
	// to gain or shed the mod tools, and reconnect as the new identity.
	function identity_changed() {
		location.reload();
	}

	/* LOGIN */

	function show_login() {
		var user = field('Username', {type: 'text', name: 'user',
			required: true, spellcheck: false,
			// "webauthn" lets browsers offer passkeys in the autofill list
			attrs: {autocomplete: 'username webauthn',
				autocapitalize: 'none', autocorrect: 'off'}});
		var pass = field('Password', {type: 'password', name: 'pass',
			required: true, attrs: {autocomplete: 'current-password'}});
		var remember = el('input', {type: 'checkbox', checked: true});
		var passkey = button('Use a passkey', function () {
			passkey_login(false, remember);
		});
		passkey.hidden = !can_passkey();
		// A real form, so that password managers fill it in and offer
		// to save what worked
		var form = el('form', {}, [
			heading('Staff login'), user.row, pass.row,
			el('label', {style: 'display:block;margin-bottom:.6em'},
				[remember, ' Keep me logged in on this device']),
			el('input', {type: 'submit', value: 'Log in',
				style: 'margin-right:.4em'}),
			passkey,
		]);
		form.onsubmit = function (event) {
			event.preventDefault();
			say('');
			request('POST', '/login', {user: user.input.value,
				pass: pass.input.value,
				remember: remember.checked}).then(identity_changed, fail);
		};
		show([form]);
		// On a phone this would throw the keyboard over the panel
		if (!touch())
			user.input.focus();

		var P = window.PublicKeyCredential;
		if (can_passkey() && P.isConditionalMediationAvailable) {
			P.isConditionalMediationAvailable().then(function (yes) {
				if (yes && content && content.contains(form))
					passkey_login(true, remember);
			});
		}
	}

	// conditional: wait in the username field's autofill list instead of
	// opening the browser's passkey dialog
	function passkey_login(conditional, remember) {
		stop_waiting();
		var control = waiting = new AbortController();
		say('');
		request('POST', '/login/passkey/options', {}).then(same_site)
				.then(function (options) {
			var ask = {publicKey: {challenge: decode(options.challenge),
				rpId: options.rpId, userVerification: 'required',
				allowCredentials: []}, signal: control.signal};
			if (conditional)
				ask.mediation = 'conditional';
			return navigator.credentials.get(ask).then(function (cred) {
				var r = cred.response;
				return request('POST', '/login/passkey', {
					challenge: options.id, id: cred.id,
					clientDataJSON: encode(r.clientDataJSON),
					authenticatorData: encode(r.authenticatorData),
					signature: encode(r.signature),
					remember: remember.checked});
			});
		}).then(identity_changed, function (err) {
			// Nothing the user asked for went wrong
			if (conditional && (err.name == 'NotAllowedError'
					|| err.name == 'ConfigError'))
				return;
			fail(err);
		});
	}

	/* ACCOUNT */

	function show_account(info) {
		function act(url, data, done) {
			data.csrf = info.csrf;
			say('');
			return request('POST', url, data).then(done || load, fail);
		}

		var keys = info.passkeys.map(function (key) {
			return el('div', {style: 'margin:.3em 0'}, [
				button('Remove', function () {
					if (confirm('Remove the passkey "' + key.name + '"?'))
						act('/account/passkey/delete', {id: key.id});
				}),
				key.name + ' ',
				el('small', {textContent: 'added ' + date(key.created)
					+ ', last used ' + date(key.used)}),
			]);
		});
		if (!keys.length)
			keys.push(el('div', {textContent: 'None yet.'}));

		var addKey;
		var R = window.AuthenticatorAttestationResponse;
		// getPublicKey() spares the server from decoding CBOR
		if (can_passkey() && R && R.prototype.getPublicKey) {
			var name = el('input', {type: 'text', maxLength: 40,
				placeholder: 'Name, e.g. Laptop',
				style: 'width:11em;margin-right:.4em'});
			addKey = el('div', {style: 'margin-top:.4em'}, [name,
				button('Add a passkey', function () {
					add_passkey(info, name.value);
				})]);
		}
		else {
			addKey = el('small', {textContent: 'This browser can not add '
				+ 'passkeys here (they also need HTTPS).'});
		}

		var sessions = info.sessions.map(function (session) {
			return el('div', {style: 'margin:.3em 0'}, [
				session.current ? el('b', {textContent: 'This one '})
					: button('End', function () {
						act('/account/session/end', {id: session.id});
					}),
				el('small', {textContent: device(session.ua) + ' \u2014 '
					+ session.ip + ', by ' + session.via + ', last active '
					+ date(session.seen), title: session.ua}),
			]);
		});

		var current = field('Current password', {type: 'password',
			required: true, attrs: {autocomplete: 'current-password'}});
		var fresh = field('New password', {type: 'password',
			required: true, minLength: 10,
			attrs: {autocomplete: 'new-password'}});
		var password = el('form', {}, [
			// Lets password managers file the new one under the account
			el('input', {type: 'text', value: info.user, hidden: true,
				attrs: {autocomplete: 'username'}}),
			current.row, fresh.row,
			el('input', {type: 'submit', value: 'Change password'}),
		]);
		password.onsubmit = function (event) {
			event.preventDefault();
			act('/account/password', {current: current.input.value,
					password: fresh.input.value}, function () {
				current.input.value = fresh.input.value = '';
				say('Password changed.', true);
			});
		};

		show([
			el('div', {}, [el('b', {textContent: info.user}),
				' \u2014 ' + info.auth]),
			heading('Passkeys'),
		].concat(keys, [addKey, heading('Sessions')], sessions, [
			button('Log out everywhere else', function () {
				act('/account/session/end', {all: true});
			}),
			heading('Password'), password,
			el('hr'),
			button('Log out', function () {
				act('/logout', {}, identity_changed);
			}),
		]));
	}

	function add_passkey(info, name) {
		say('');
		request('POST', '/account/passkey/options', {csrf: info.csrf})
				.then(same_site).then(function (o) {
			return navigator.credentials.create({publicKey: {
				rp: {id: o.rpId, name: o.rpName},
				user: {id: decode(o.userId), name: o.user,
					displayName: o.user},
				challenge: decode(o.challenge),
				pubKeyCredParams: o.algs.map(function (alg) {
					return {type: 'public-key', alg: alg};
				}),
				excludeCredentials: o.exclude.map(function (id) {
					return {type: 'public-key', id: decode(id)};
				}),
				authenticatorSelection: {residentKey: 'required',
					requireResidentKey: true,
					userVerification: 'required'},
				attestation: 'none',
			}}).then(function (cred) {
				var r = cred.response;
				var key = r.getPublicKey();
				if (!key)
					throw new Error('Unsupported passkey type.');
				return request('POST', '/account/passkey/register', {
					csrf: info.csrf, challenge: o.id, id: cred.id,
					name: name,
					clientDataJSON: encode(r.clientDataJSON),
					authenticatorData: encode(r.getAuthenticatorData()),
					publicKey: encode(key),
					alg: r.getPublicKeyAlgorithm()});
			});
		}).then(load, fail);
	}

	/* WAYS IN */

	function mail_button(target) {
		return target && target.closest && target.closest('#feedback');
	}

	// Holding the mail button down. The click that ends the hold must not
	// go on to open the mail program, nor count as one outside the panel.
	var hold, held = false, swallowUntil = 0;

	function held_long_enough() {
		hold = null;
		held = true;
		// The only sign a finger gets that holding on did something
		if (!panel && navigator.vibrate)
			navigator.vibrate(15);
		open();
	}

	document.addEventListener('pointerdown', function (event) {
		clearTimeout(hold);
		held = false;
		if (mail_button(event.target)
				&& !(event.pointerType == 'mouse' && event.button != 0))
			hold = setTimeout(held_long_enough, HOLD);
	});

	function released() {
		clearTimeout(hold);
		hold = null;
		if (held)
			swallowUntil = Date.now() + 500;
		held = false;
	}
	document.addEventListener('pointerup', released);
	document.addEventListener('pointercancel', released);

	// A held link wants to be dragged off somewhere, which ends the hold
	document.addEventListener('dragstart', function (event) {
		if (mail_button(event.target))
			event.preventDefault();
	});

	// Touch screens answer a long press with a context menu of their own
	document.addEventListener('contextmenu', function (event) {
		if (!mail_button(event.target) || (!hold && !held))
			return;
		event.preventDefault();
		if (hold) {
			clearTimeout(hold);
			held_long_enough();
		}
	}, true);

	document.addEventListener('click', function (event) {
		if (Date.now() < swallowUntil && mail_button(event.target)) {
			swallowUntil = 0;
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (panel && !panel.contains(event.target))
			close();
	}, true);

	document.addEventListener('keydown', function (event) {
		if (event.key == 'Escape' && panel)
			return close();
		if (event.altKey && event.shiftKey && !event.ctrlKey
				&& !event.metaKey && event.code == 'KeyL') {
			event.preventDefault();
			toggle();
		}
	});

	return {open: open, close: close, toggle: toggle};
})();
