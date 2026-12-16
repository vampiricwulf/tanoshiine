/*
 * Staff login, logout and account self-service pages.
 * Accounts, sessions and passkeys themselves are in persona.js.
 */

var _ = require('underscore'),
    caps = require('./caps'),
    config = require('../config'),
    imagerConfig = require('../imager/config'),
    persona = require('./persona'),
    querystring = require('querystring'),
    web = require('./web'),
    webauthn = require('./webauthn'),
    winston = require('winston');

var escape = require('../common').escape_html;

// Where the site is served from, as browsers see it. Passkeys are bound
// to this: the origin has to match exactly and the host is the "relying
// party" the credentials belong to.
var ORIGIN = String(config.LOGIN_ORIGIN || imagerConfig.MAIN_SERVER_ORIGIN
		|| '').replace(/\/+$/, '');
var RP_ID = (/^https?:\/\/(\[[^\]]+\]|[^\/:]+)/.exec(ORIGIN) || [])[1] || '';
var SECURE = /^https:/.test(ORIGIN);
var SITE_NAME = RP_ID || 'Imageboard';

if (!SECURE && !/^(localhost|127\.0\.0\.1)$/.test(RP_ID)) {
	winston.warn('Passkeys need MAIN_SERVER_ORIGIN in imager/config.js to be '
		+ 'the https:// address of the site. It is: ' + (ORIGIN || '(unset)'));
}

var MAX_BODY = 64 * 1024;

/* HELPERS */

function default_destination() {
	return '/' + config.DEFAULT_BOARD + '/';
}

// Only ever redirect to a path on this site
function safe_next(next) {
	if (typeof next != 'string' || next.length > 300)
		return null;
	if (!/^\/(?![\/\\])[\w\-.~\/?=&%#+:,@!]*$/.test(next))
		return null;
	return /^\/(login|logout|mod)(\/|\?|#|$)/.test(next) ? null : next;
}

// Requests from pages of other sites are refused. Browsers send Origin
// with every POST worth worrying about.
function same_origin(req) {
	var origin = req.headers.origin;
	if (!origin)
		return true;
	var m = /^https?:\/\/([^\/]+)$/.exec(origin);
	return !!m && m[1].toLowerCase()
			== String(req.headers.host || '').toLowerCase();
}

// cb(body): a parsed JSON or urlencoded body, or null if unusable
function read_body(req, cb) {
	var chunks = [], size = 0, done = false;
	function finish(body) {
		if (done)
			return;
		done = true;
		cb(body);
	}
	req.on('data', function (chunk) {
		size += chunk.length;
		if (size > MAX_BODY) {
			finish(null);
			req.destroy();
		}
		else
			chunks.push(chunk);
	});
	req.on('error', function () {
		finish(null);
	});
	req.on('end', function () {
		var text = Buffer.concat(chunks).toString('utf8');
		var type = String(req.headers['content-type'] || '');
		if (/^application\/json/i.test(type)) {
			try {
				var body = JSON.parse(text);
				return finish(_.isObject(body) ? body : null);
			}
			catch (e) {
				return finish(null);
			}
		}
		finish(querystring.parse(text));
	});
}

// The in-board staff panel (client/staff.js) talks JSON to the same
// addresses the standalone pages post their forms to.
function wants_json(req) {
	return /^application\/json/i.test(
			String(req.headers['content-type'] || ''));
}

var noCache = {
	'Cache-Control': 'no-cache, no-store',
	'Expires': 'Thu, 01 Jan 1970 00:00:00 GMT',
	'X-Frame-Options': 'deny',
	'Referrer-Policy': 'same-origin',
};

function send_json(resp, code, obj, cookie) {
	var headers = _.extend({'Content-Type': 'application/json'}, noCache);
	if (cookie)
		headers['Set-Cookie'] = cookie;
	resp.writeHead(code, headers);
	resp.end(JSON.stringify(obj));
}

function send_page(resp, code, html) {
	resp.writeHead(code, _.extend(
			{'Content-Type': 'text/html; charset=UTF-8'}, noCache));
	resp.end(html);
}

function send_redirect(resp, dest, cookie) {
	var headers = _.extend({Location: dest}, noCache);
	if (cookie)
		headers['Set-Cookie'] = cookie;
	resp.writeHead(303, headers);
	resp.end();
}

function server_error(resp, err, json) {
	winston.error(err);
	if (json)
		send_json(resp, 500, {error: 'Server error.'});
	else
		web.render_500(resp);
}

function begin_session(req, account, via, remember, cb) {
	persona.create_session(account, {
		ip: req.ident.ip,
		ua: req.headers['user-agent'],
		via: via,
		remember: remember,
	}, function (err, token) {
		if (err)
			return cb(err);
		winston.info('Staff login: ' + account.name + ' (' + account.auth
				+ ') by ' + via + ' from ' + req.ident.ip);
		cb(null, persona.make_cookie(token, remember, SECURE));
	});
}

/* PAGES */

var STYLE = '<style>'
	+ 'body{background:#1d1f21;color:#c5c8c6;font:15px/1.5 sans-serif;'
	+ 'margin:0;padding:2em 1em}'
	+ 'main{max-width:34em;margin:0 auto}'
	+ 'h1{font-size:1.4em}h2{font-size:1.1em;margin-top:2em;'
	+ 'border-bottom:1px solid #373b41;padding-bottom:.2em}'
	+ 'a{color:#81a2be}'
	+ 'label{display:block;margin:.8em 0 .2em}'
	+ 'input[type=text],input[type=password]{width:100%;'
	+ 'box-sizing:border-box;padding:.5em;background:#282a2e;'
	+ 'color:inherit;border:1px solid #373b41;border-radius:3px;font:inherit}'
	+ 'button{padding:.5em 1em;background:#373b41;color:inherit;'
	+ 'border:1px solid #4a4e55;border-radius:3px;font:inherit;'
	+ 'cursor:pointer;margin:.8em .4em 0 0}'
	+ 'button:hover{background:#4a4e55}button.small{padding:.1em .6em;'
	+ 'margin:0}'
	+ '.check{display:flex;align-items:center;gap:.4em}'
	+ '.error{color:#cc6666}.ok{color:#b5bd68}.dim{color:#707880}'
	+ 'table{border-collapse:collapse;width:100%}'
	+ 'td{padding:.3em .5em .3em 0;vertical-align:top}'
	+ '[hidden]{display:none!important}'
	+ '</style>';

// Shared by the pages' scripts: base64url and JSON POSTs
var SCRIPT_LIB = 'function enc(b){var s="",a=new Uint8Array(b);'
	+ 'for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);'
	+ 'return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_")'
	+ '.replace(/=+$/,"")}'
	+ 'function dec(s){s=atob(s.replace(/-/g,"+").replace(/_/g,"/"));'
	+ 'var a=new Uint8Array(s.length);'
	+ 'for(var i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return a.buffer}'
	+ 'function post(url,body){return fetch(url,{method:"POST",'
	+ 'credentials:"same-origin",'
	+ 'headers:{"Content-Type":"application/json"},'
	+ 'body:JSON.stringify(body)}).then(function(r){return r.json()})'
	+ '.then(function(r){if(r.error)throw new Error(r.error);return r})}'
	+ 'function say(id,msg,ok){var e=document.getElementById(id);'
	+ 'e.textContent=msg;e.className=ok?"ok":"error"}'
	// Passkeys only work on the exact address the server is set up for.
	// Browsers answer a mismatch with a cryptic SecurityError, so say why.
	+ 'function sameSite(o){if(o.origin===location.origin)return o;'
	+ 'var e=new Error('
	+ '"Passkeys are set up for "+o.origin+", but this page is "'
	+ '+location.origin+". The site admin has to correct "'
	+ '+"MAIN_SERVER_ORIGIN in imager/config.js and restart.");'
	+ 'e.name="ConfigError";throw e}';

function page(title, body) {
	return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
		+ '<meta name="viewport" content="width=device-width,'
		+ 'initial-scale=1"><meta name="robots" content="noindex">'
		+ '<title>' + escape(title) + '</title>' + STYLE + '</head>'
		+ '<body><main>' + body + '</main></body></html>';
}

// For embedding values in an inline script
function js(value) {
	return JSON.stringify(value).replace(/</g, '\\u003c');
}

function login_page(next, error, username) {
	var body = '<h1>Staff login</h1>'
		+ '<p id="msg" class="error">' + escape(error || '') + '</p>'
		+ '<form method="post" action="/login">'
		+ '<input type="hidden" name="next" value="'
		+ escape(next || '') + '">'
		+ '<label for="user">Username</label>'
		+ '<input type="text" id="user" name="user" required autofocus '
		+ 'autocapitalize="none" spellcheck="false" value="'
		+ escape(username || '') + '" '
		// "webauthn" lets the browser offer passkeys in the autofill list
		+ 'autocomplete="username webauthn">'
		+ '<label for="pass">Password</label>'
		+ '<input type="password" id="pass" name="pass" required '
		+ 'autocomplete="current-password">'
		+ '<label class="check"><input type="checkbox" id="remember" '
		+ 'name="remember" value="1" checked> Keep me logged in on this '
		+ 'device</label>'
		+ '<button type="submit">Log in</button>'
		+ '<button type="button" id="passkey" hidden>Use a passkey'
		+ '</button></form>'
		+ '<script>' + SCRIPT_LIB + '(function(){'
		+ 'var next=' + js(next || '') + ';'
		+ 'if(!window.PublicKeyCredential||!navigator.credentials)return;'
		+ 'var button=document.getElementById("passkey"),pending=null;'
		+ 'button.hidden=false;'
		// conditional: wait in the username field's autofill list rather
		// than opening the browser's passkey dialog
		+ 'function login(conditional){'
		+ 'if(pending)pending.abort();'
		+ 'var ctl=pending=new AbortController();'
		+ 'return post("/login/passkey/options",{}).then(sameSite)'
		+ '.then(function(o){'
		+ 'var req={publicKey:{challenge:dec(o.challenge),rpId:o.rpId,'
		+ 'userVerification:"required",allowCredentials:[]},'
		+ 'signal:ctl.signal};'
		+ 'if(conditional)req.mediation="conditional";'
		+ 'return navigator.credentials.get(req).then(function(c){'
		+ 'var r=c.response;return post("/login/passkey",{challenge:o.id,'
		+ 'id:c.id,clientDataJSON:enc(r.clientDataJSON),'
		+ 'authenticatorData:enc(r.authenticatorData),'
		+ 'signature:enc(r.signature),next:next,'
		+ 'remember:document.getElementById("remember").checked})})'
		+ '}).then(function(r){location.replace(r.next)})'
		+ '.catch(function(e){'
		+ 'if(e.name=="AbortError"||(conditional&&(e.name=="NotAllowedError"'
		+ '||e.name=="ConfigError")))'
		+ 'return;say("msg",e.name=="NotAllowedError"?'
		+ '"Passkey login was cancelled.":e.message)})}'
		+ 'button.onclick=function(){login(false)};'
		+ 'var P=PublicKeyCredential;'
		+ 'if(P.isConditionalMediationAvailable)'
		+ 'P.isConditionalMediationAvailable().then(function(yes){'
		+ 'if(yes)login(true)})'
		+ '})()</script>';
	return page('Staff login', body);
}

function when(time) {
	time = parseInt(time, 10);
	if (!time)
		return 'never';
	return new Date(time * 1000).toISOString().replace('T', ' ')
		.slice(0, 16) + ' UTC';
}

function account_page(session, passkeys, sessions, next) {
	var keyRows = passkeys.map(function (key) {
		return '<tr><td>' + escape(key.name) + '</td><td class="dim">added '
			+ when(key.created) + '<br>last used ' + when(key.used)
			+ '</td><td><button class="small" data-passkey="'
			+ escape(key.id) + '">Remove</button></td></tr>';
	}).join('');
	var sessionRows = sessions.map(function (s) {
		var current = s.id == session.id;
		return '<tr><td>' + escape(s.ua || 'Unknown browser')
			+ '<br><span class="dim">' + escape(s.login_ip || '')
			+ ', by ' + escape(s.via || 'password') + '</span></td>'
			+ '<td class="dim">opened ' + when(s.created)
			+ '<br>last active ' + when(s.seen) + '</td><td>'
			+ (current ? '<span class="ok">This one</span>'
			: '<button class="small" data-session="' + escape(s.id)
			+ '">End</button>') + '</td></tr>';
	}).join('');

	var body = '<h1>' + escape(session.user) + ' <span class="dim">'
		+ escape(session.auth) + '</span></h1>'
		+ '<p><a href="' + escape(next || default_destination())
		+ '">Back to the board</a></p>'
		+ '<p id="msg"></p>'

		+ '<h2>Passkeys</h2>'
		+ '<p class="dim">A passkey logs you in with your fingerprint, '
		+ 'face or device PIN instead of the password.</p>'
		+ (keyRows ? '<table>' + keyRows + '</table>'
			: '<p>None yet.</p>')
		+ '<div id="nopasskeys" class="dim" hidden>This browser does not '
		+ 'support passkeys, or the page is not served over HTTPS.</div>'
		+ '<div id="addpasskey" hidden>'
		+ '<label for="keyname">Name for a new passkey</label>'
		+ '<input type="text" id="keyname" maxlength="40" '
		+ 'placeholder="e.g. Laptop, Phone">'
		+ '<button type="button" id="add">Add a passkey</button></div>'

		+ '<h2>Password</h2>'
		+ '<form id="password">'
		// Lets password managers file the new password under the account
		+ '<input type="text" name="username" autocomplete="username" '
		+ 'value="' + escape(session.user) + '" hidden>'
		+ '<label for="current">Current password</label>'
		+ '<input type="password" id="current" required '
		+ 'autocomplete="current-password">'
		+ '<label for="new">New password</label>'
		+ '<input type="password" id="new" required minlength="10" '
		+ 'autocomplete="new-password">'
		+ '<button type="submit">Change password</button>'
		+ '<div class="dim">Changing it logs out your other sessions.'
		+ '</div></form>'

		+ '<h2>Sessions</h2><table>' + sessionRows + '</table>'
		+ '<button type="button" id="others">Log out everywhere else'
		+ '</button>'
		+ '<form method="post" action="/logout" style="display:inline">'
		+ '<input type="hidden" name="csrf" value="'
		+ escape(session.csrf) + '">'
		+ '<button type="submit">Log out</button></form>'

		+ '<script>' + SCRIPT_LIB + '(function(){'
		+ 'var csrf=' + js(session.csrf) + ';'
		+ 'function $(id){return document.getElementById(id)}'
		+ 'function act(url,body,done){body.csrf=csrf;'
		+ 'return post(url,body).then(done||function(){location.reload()})'
		+ '.catch(function(e){say("msg",e.name=="NotAllowedError"?'
		+ '"Cancelled.":e.message)})}'
		+ 'document.addEventListener("click",function(e){'
		+ 'var d=e.target.dataset||{};'
		+ 'if(d.passkey&&confirm("Remove this passkey?"))'
		+ 'act("/account/passkey/delete",{id:d.passkey});'
		+ 'if(d.session)act("/account/session/end",{id:d.session})});'
		+ '$("others").onclick=function(){'
		+ 'act("/account/session/end",{all:true})};'
		+ '$("password").onsubmit=function(e){e.preventDefault();'
		+ 'act("/account/password",{current:$("current").value,'
		+ 'password:$("new").value},function(){'
		+ '$("current").value=$("new").value="";'
		+ 'say("msg","Password changed.",true)})};'
		// getPublicKey() spares the server from decoding CBOR
		+ 'var R=window.AuthenticatorAttestationResponse;'
		+ 'if(!window.PublicKeyCredential||!R||!R.prototype.getPublicKey){'
		+ '$("nopasskeys").hidden=false;return}'
		+ '$("addpasskey").hidden=false;'
		+ '$("add").onclick=function(){'
		+ 'act("/account/passkey/options",{},function(o){sameSite(o);'
		+ 'return navigator.credentials.create({publicKey:{'
		+ 'rp:{id:o.rpId,name:o.rpName},'
		+ 'user:{id:dec(o.userId),name:o.user,displayName:o.user},'
		+ 'challenge:dec(o.challenge),'
		+ 'pubKeyCredParams:o.algs.map(function(a){'
		+ 'return{type:"public-key",alg:a}}),'
		+ 'excludeCredentials:o.exclude.map(function(id){'
		+ 'return{type:"public-key",id:dec(id)}}),'
		+ 'authenticatorSelection:{residentKey:"required",'
		+ 'requireResidentKey:true,userVerification:"required"},'
		+ 'attestation:"none"}}).then(function(c){var r=c.response;'
		+ 'var key=r.getPublicKey();'
		+ 'if(!key)throw new Error("Unsupported passkey type.");'
		+ 'return post("/account/passkey/register",{csrf:csrf,'
		+ 'challenge:o.id,id:c.id,name:$("keyname").value,'
		+ 'clientDataJSON:enc(r.clientDataJSON),'
		+ 'authenticatorData:enc(r.getAuthenticatorData()),'
		+ 'publicKey:enc(key),alg:r.getPublicKeyAlgorithm()})'
		+ '}).then(function(){location.reload()})})}'
		+ '})()</script>';
	return page('Account: ' + session.user, body);
}

/* LOGIN */

// The session, if the request has a full (account-backed) one
function current_session(req, cb) {
	persona.get_session(persona.extract_login_cookie(req.cookies), cb);
}

web.route_get(/^\/login\/?$/, function (req, resp) {
	var next = safe_next(req.query.next);
	current_session(req, function (err, session) {
		if (err)
			return server_error(resp, err);
		if (session)
			return send_redirect(resp, next || '/account');
		send_page(resp, 200, login_page(next));
	});
});

// The old moderator login address
web.route_get(/^\/mod\/?$/, function (req, resp) {
	send_redirect(resp, '/login');
});

web.route_post(/^\/login\/?$/, function (req, resp) {
	var json = wants_json(req);
	read_body(req, function (body) {
		if (!body || !same_origin(req)) {
			return json ? send_json(resp, 400, {error: 'Bad request.'})
				: send_page(resp, 400, login_page(null, 'Bad request.'));
		}
		var next = safe_next(body.next);
		function refuse(message) {
			if (json)
				return send_json(resp, 401, {error: message});
			send_page(resp, 401, login_page(next, message, body.user));
		}
		if (typeof body.user != 'string' || typeof body.pass != 'string')
			return refuse('Enter your username and password.');
		persona.check_password(body.user, body.pass, req.ident.ip,
					function (err, account, message) {
			if (err)
				return server_error(resp, err, json);
			if (!account)
				return refuse(message || 'Wrong username or password.');
			begin_session(req, account, 'password', !!body.remember,
						function (err, cookie) {
				if (err)
					return server_error(resp, err, json);
				if (json)
					return send_json(resp, 200, {}, cookie);
				send_redirect(resp, next || default_destination(), cookie);
			});
		});
	});
});

function passkey_expectation(challenge) {
	return {challenge: challenge, origin: ORIGIN, rpId: RP_ID};
}

web.route_post(/^\/login\/passkey\/options$/, function (req, resp) {
	if (!same_origin(req))
		return send_json(resp, 400, {error: 'Bad request.'});
	req.resume();
	if (!RP_ID)
		return send_json(resp, 500, {error: 'Passkeys are not set up.'});
	persona.may_attempt(req.ident.ip, null, function (err, allowed) {
		if (err)
			return server_error(resp, err, true);
		if (!allowed) {
			return send_json(resp, 429,
				{error: 'Too many failed logins. Try again later.'});
		}
		var challenge = webauthn.new_challenge();
		persona.save_challenge({challenge: challenge}, function (err, id) {
			if (err)
				return server_error(resp, err, true);
			send_json(resp, 200, {id: id, challenge: challenge,
				rpId: RP_ID, origin: ORIGIN});
		});
	});
});

web.route_post(/^\/login\/passkey$/, function (req, resp) {
	read_body(req, function (body) {
		if (!body || !same_origin(req))
			return send_json(resp, 400, {error: 'Bad request.'});
		var ip = req.ident.ip;
		function refuse(reason) {
			persona.note_failure(ip, null);
			winston.warn('Passkey login refused from ' + ip + ': ' + reason);
			send_json(resp, 401, {error: 'Passkey login failed.'});
		}
		persona.may_attempt(ip, null, function (err, allowed) {
			if (err)
				return server_error(resp, err, true);
			if (!allowed) {
				return send_json(resp, 429, {error:
					'Too many failed logins. Try again later.'});
			}
			persona.take_challenge(body.challenge, function (err, saved) {
				if (err)
					return server_error(resp, err, true);
				if (!saved || !saved.challenge || saved.user) {
					return send_json(resp, 400, {error:
						'Login attempt expired. Reload the page.'});
				}
				persona.get_passkey(body.id, function (err, key) {
					if (err)
						return server_error(resp, err, true);
					if (!key)
						return refuse('unknown credential');
					var expect = passkey_expectation(saved.challenge);
					expect.publicKey = key.key;
					expect.alg = key.alg;
					expect.counter = key.counter;
					var result = webauthn.verify_assertion(body, expect);
					if (result.error)
						return refuse(result.error);
					finish(key, result.counter);
				});
			});
		});

		function finish(key, counter) {
			persona.get_account(key.user, function (err, account) {
				if (err)
					return server_error(resp, err, true);
				if (!account)
					return refuse('account is gone');
				persona.used_passkey(key.id, counter);
				begin_session(req, account, 'passkey', !!body.remember,
							function (err, cookie) {
					if (err)
						return server_error(resp, err, true);
					send_json(resp, 200, {next: safe_next(body.next)
						|| default_destination()}, cookie);
				});
			});
		}
	});
});

/* LOGOUT */

web.route_get(/^\/logout\/?$/, function (req, resp) {
	var token = persona.extract_login_cookie(req.cookies);
	if (!token || !req.ident.auth)
		return send_redirect(resp, '/login', persona.clear_cookie(SECURE));
	// Not done on GET, so that a link or image can not log anyone out
	send_page(resp, 200, page('Log out', '<h1>Log out?</h1>'
		+ '<form method="post" action="/logout">'
		+ '<input type="hidden" name="csrf" value="'
		+ escape(req.ident.csrf) + '">'
		+ '<button type="submit">Log out</button></form>'));
});

web.route_post(/^\/logout\/?$/, function (req, resp) {
	var json = wants_json(req);
	function refuse() {
		if (json)
			return send_json(resp, 400, {error: 'Bad request.'});
		send_redirect(resp, '/login');
	}
	read_body(req, function (body) {
		var token = persona.extract_login_cookie(req.cookies);
		if (!body || !token || !same_origin(req))
			return refuse();
		persona.check_cookie(token, function (err, ident) {
			if (err || ident.csrf !== body.csrf)
				return refuse();
			persona.destroy_session(token, function (err) {
				if (err)
					return server_error(resp, err, json);
				var cookie = persona.clear_cookie(SECURE);
				if (json)
					return send_json(resp, 200, {}, cookie);
				send_redirect(resp, '/login', cookie);
			});
		});
	});
});

/* ACCOUNT */

web.route_get(/^\/account\/?$/, function (req, resp) {
	current_session(req, function (err, session) {
		if (err)
			return server_error(resp, err);
		if (!session)
			return send_redirect(resp, '/login?next=%2Faccount');
		persona.list_passkeys(session.user, function (err, passkeys) {
			if (err)
				return server_error(resp, err);
			persona.list_sessions(session.user, function (err, sessions) {
				if (err)
					return server_error(resp, err);
				send_page(resp, 200, account_page(session, passkeys,
						sessions, safe_next(req.query.next)));
			});
		});
	});
});

// What the account page shows, as data for the in-board staff panel.
// Session tokens and password hashes never leave the server.
web.route_get(/^\/account\/info$/, function (req, resp) {
	current_session(req, function (err, session) {
		if (err)
			return server_error(resp, err, true);
		if (!session)
			return send_json(resp, 401, {error: 'Not logged in.'});
		persona.list_passkeys(session.user, function (err, passkeys) {
			if (err)
				return server_error(resp, err, true);
			persona.list_sessions(session.user, function (err, sessions) {
				if (err)
					return server_error(resp, err, true);
				send_json(resp, 200, {
					user: session.user,
					auth: session.auth,
					csrf: session.csrf,
					passkeys: passkeys.map(function (key) {
						return {id: key.id, name: key.name,
							created: +key.created || 0,
							used: +key.used || 0};
					}),
					sessions: sessions.map(function (s) {
						return {id: s.id, current: s.id == session.id,
							ua: s.ua || '', ip: s.login_ip || '',
							via: s.via || 'password',
							created: +s.created || 0,
							seen: +s.seen || 0};
					}),
				});
			});
		});
	});
});

// JSON actions by a logged in account: handler(req, resp, body, session)
function account_action(pattern, handler) {
	web.route_post(pattern, function (req, resp) {
		read_body(req, function (body) {
			if (!body || !same_origin(req))
				return send_json(resp, 400, {error: 'Bad request.'});
			current_session(req, function (err, session) {
				if (err)
					return server_error(resp, err, true);
				if (!session || !caps.can_moderate(session))
					return send_json(resp, 401, {error: 'Not logged in.'});
				if (typeof body.csrf != 'string'
						|| body.csrf !== session.csrf)
					return send_json(resp, 403, {error: 'Bad request.'});
				handler(req, resp, body, session);
			});
		});
	});
}

// Answers a JSON action with {} or the error
function reply(resp) {
	return function (err) {
		if (!err)
			return send_json(resp, 200, {});
		if (typeof err == 'string')
			return send_json(resp, 400, {error: err});
		server_error(resp, err, true);
	};
}

account_action(/^\/account\/password$/, function (req, resp, body, session) {
	var ip = req.ident.ip;
	persona.check_password(session.user, String(body.current || ''), ip,
				function (err, account, message) {
		if (err)
			return server_error(resp, err, true);
		if (!account) {
			return send_json(resp, 403,
				{error: message || 'Current password is wrong.'});
		}
		persona.set_password(session.user, body.password, session.token,
				reply(resp));
	});
});

account_action(/^\/account\/session\/end$/,
			function (req, resp, body, session) {
	if (body.all)
		persona.destroy_sessions(session.user, session.token, reply(resp));
	else {
		persona.destroy_session_by_id(session.user, String(body.id),
				reply(resp));
	}
});

account_action(/^\/account\/passkey\/delete$/,
			function (req, resp, body, session) {
	persona.delete_passkey(session.user, String(body.id), reply(resp));
});

account_action(/^\/account\/passkey\/options$/,
			function (req, resp, body, session) {
	if (!RP_ID)
		return send_json(resp, 500, {error: 'Passkeys are not set up.'});
	persona.get_account(session.user, function (err, account) {
		if (err || !account)
			return server_error(resp, err || 'Account is gone', true);
		persona.list_passkeys(session.user, function (err, keys) {
			if (err)
				return server_error(resp, err, true);
			var challenge = webauthn.new_challenge();
			persona.save_challenge({challenge: challenge,
					user: session.user}, function (err, id) {
				if (err)
					return server_error(resp, err, true);
				send_json(resp, 200, {
					id: id,
					challenge: challenge,
					rpId: RP_ID,
					origin: ORIGIN,
					rpName: SITE_NAME,
					user: session.user,
					userId: webauthn.encode(
							Buffer.from(account.uid, 'hex')),
					algs: webauthn.ALGORITHM_IDS,
					exclude: _.pluck(keys, 'id'),
				});
			});
		});
	});
});

account_action(/^\/account\/passkey\/register$/,
			function (req, resp, body, session) {
	persona.take_challenge(body.challenge, function (err, saved) {
		if (err)
			return server_error(resp, err, true);
		if (!saved || saved.user !== session.user) {
			return send_json(resp, 400,
				{error: 'Registration expired. Try again.'});
		}
		var result = webauthn.verify_registration(body,
				passkey_expectation(saved.challenge));
		if (result.error) {
			winston.warn('Passkey registration refused for '
					+ session.user + ': ' + result.error);
			return send_json(resp, 400, {error: result.error});
		}
		persona.add_passkey(session.user, result, body.name, reply(resp));
	});
});
