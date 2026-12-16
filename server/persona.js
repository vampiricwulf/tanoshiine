/*
 * Staff accounts, sessions and passkeys. All state lives in redis:
 *
 *   accounts                 set of account names
 *   account:<name>           hash: auth, password, uid, created
 *   session:<token>          hash, expiring. See create_session()
 *   sessions:<name>          set of the account's session tokens
 *   passkey:<credential id>  hash: user, key, alg, counter, name, created, used
 *   passkeys:<name>          set of the account's credential IDs
 *   authchallenge:<id>       pending WebAuthn challenge, expiring
 *   loginfail:<kind>:<key>   failed login counter, expiring
 *
 * The HTTP side is in login.js, account management in upkeep/account.js.
 */

var _ = require('underscore'),
    async = require('async'),
    config = require('../config'),
    crypto = require('crypto');

var DAY = 24 * 60 * 60;
// How long a session survives without being used
var SESSION_TIME = config.LOGIN_SESSION_TIME || 90 * DAY;
// Same, for logins that did not ask to be remembered
var SHORT_SESSION_TIME = DAY;
// Browsers cap cookie lifetimes around here. The session in redis is what
// actually expires; the cookie just has to outlive it.
var COOKIE_MAX_AGE = 400 * DAY;

var ROLES = {admin: 'Admin', mod: 'Moderator'};
exports.ROLES = ROLES;

var MAX_PASSKEYS = 10;
var CHALLENGE_TIME = 10 * 60;

var FAIL_WINDOW = 15 * 60;
var FAIL_LIMITS = {ip: 10, user: 20};

function connect() {
	return global.redis;
}

function random_str() {
	return crypto.randomBytes(15).toString('base64');
}

function now() {
	return Math.floor(Date.now() / 1000);
}

/* PASSWORDS */

var SCRYPT = {N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
var KEY_LENGTH = 32;
var PASSWORD_MIN = 10, PASSWORD_MAX = 200;

function check_new_password(password) {
	if (typeof password != 'string' || password.length < PASSWORD_MIN)
		return 'Password must be at least ' + PASSWORD_MIN + ' characters.';
	if (password.length > PASSWORD_MAX)
		return 'Password is too long.';
	return null;
}
exports.check_new_password = check_new_password;

function hash_password(password, cb) {
	var salt = crypto.randomBytes(16);
	crypto.scrypt(password, salt, KEY_LENGTH, SCRYPT, function (err, key) {
		if (err)
			return cb(err);
		cb(null, ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
			salt.toString('base64'), key.toString('base64')].join('$'));
	});
}

// Used when there is no such account, so that looking one up takes as long
// as checking a real password does.
var DUMMY_HASH = ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p,
	crypto.randomBytes(16).toString('base64'),
	crypto.randomBytes(KEY_LENGTH).toString('base64')].join('$');

/*
 * Hashes carried over from nginx's htpasswd files, so that staff keep their
 * old passwords. They are weak by today's standards and get replaced by an
 * scrypt hash the first time their owner logs in.
 */

var ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function md5() {
	return crypto.createHash('md5');
}

// Apache's variant of MD5-crypt, htpasswd's default
function apr1(password, salt) {
	var pw = Buffer.from(password, 'utf8');
	var ctx = md5().update(pw).update('$apr1$').update(salt);
	var final = md5().update(pw).update(salt).update(pw).digest();
	var i;
	for (i = pw.length; i > 0; i -= 16)
		ctx.update(final.slice(0, Math.min(16, i)));
	for (i = pw.length; i; i >>= 1)
		ctx.update(i & 1 ? Buffer.from([0]) : pw.slice(0, 1));
	final = ctx.digest();
	for (i = 0; i < 1000; i++) {
		var round = md5();
		round.update(i & 1 ? pw : final);
		if (i % 3)
			round.update(salt);
		if (i % 7)
			round.update(pw);
		round.update(i & 1 ? final : pw);
		final = round.digest();
	}
	var out = '';
	function to64(value, count) {
		while (count--) {
			out += ITOA64[value & 0x3f];
			value >>>= 6;
		}
	}
	[[0, 6, 12], [1, 7, 13], [2, 8, 14], [3, 9, 15], [4, 10, 5]]
			.forEach(function (t) {
		to64((final[t[0]] << 16) | (final[t[1]] << 8) | final[t[2]], 4);
	});
	to64(final[11], 2);
	return '$apr1$' + salt + '$' + out;
}

// Returns true/false, or null if the hash is not a legacy one we know
function verify_legacy(password, stored) {
	var computed, m;
	if ((m = /^\$apr1\$([^$]{1,8})\$[.\/0-9A-Za-z]{22}$/.exec(stored)))
		computed = apr1(password, m[1]);
	else if (/^\{SHA\}[A-Za-z0-9+\/]{27}=$/.test(stored)) {
		computed = '{SHA}' + crypto.createHash('sha1').update(password)
			.digest('base64');
	}
	else
		return null;
	return crypto.timingSafeEqual(Buffer.from(computed),
			Buffer.from(stored));
}

// Can a hash from an htpasswd file be imported?
exports.is_legacy_hash = function (hash) {
	return verify_legacy('', String(hash)) !== null;
};

// cb(err, matches, isLegacy)
function verify_password(password, stored, cb) {
	var legacy = verify_legacy(String(password), String(stored || ''));
	if (legacy !== null)
		return cb(null, legacy, true);
	var bits = String(stored || '').split('$');
	if (bits.length != 6 || bits[0] != 'scrypt')
		return cb(null, false);
	var opts = {N: +bits[1], r: +bits[2], p: +bits[3],
			maxmem: SCRYPT.maxmem};
	var expected = Buffer.from(bits[5], 'base64');
	crypto.scrypt(String(password), Buffer.from(bits[4], 'base64'),
			expected.length, opts, function (err, key) {
		if (err)
			return cb(err);
		cb(null, crypto.timingSafeEqual(key, expected));
	});
}

/* ACCOUNTS */

function normalize_name(name) {
	name = String(name || '').trim().toLowerCase();
	return /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) ? name : null;
}
exports.normalize_name = normalize_name;

function get_account(name, cb) {
	name = normalize_name(name);
	if (!name)
		return cb(null, null);
	connect().hgetall('account:' + name, function (err, account) {
		if (err)
			return cb(err);
		if (_.isEmpty(account))
			return cb(null, null);
		account.name = name;
		cb(null, account);
	});
}
exports.get_account = get_account;

exports.list_accounts = function (cb) {
	connect().smembers('accounts', function (err, names) {
		if (err)
			return cb(err);
		async.map(names.sort(), get_account, function (err, accounts) {
			cb(err, err ? null : accounts.filter(Boolean));
		});
	});
};

// role: a key of ROLES
exports.create_account = function (name, role, password, cb) {
	var clean = normalize_name(name);
	if (!clean) {
		return cb('Account names are 1-32 characters of a-z, 0-9, _ '
				+ 'and -, starting with a letter or digit.');
	}
	if (!ROLES[role])
		return cb('Role must be one of: ' + Object.keys(ROLES).join(', '));
	var problem = check_new_password(password);
	if (problem)
		return cb(problem);
	get_account(clean, function (err, existing) {
		if (err)
			return cb(err);
		if (existing)
			return cb('Account ' + clean + ' already exists.');
		hash_password(password, function (err, hash) {
			if (err)
				return cb(err);
			var m = connect().multi();
			m.hmset('account:' + clean, {
				auth: ROLES[role],
				password: hash,
				// WebAuthn user handle. Not secret, but should not
				// identify the person either.
				uid: crypto.randomBytes(16).toString('hex'),
				created: now(),
			});
			m.sadd('accounts', clean);
			m.exec(function (err) {
				cb(err, clean);
			});
		});
	});
};

/*
 * Creates an account from an htpasswd entry, keeping its password.
 * cb(err, name); err is a string for entries that can not be imported.
 */
exports.import_account = function (name, role, hash, cb) {
	var clean = normalize_name(name);
	if (!clean)
		return cb('name is not usable as an account name');
	if (!ROLES[role])
		return cb('Role must be one of: ' + Object.keys(ROLES).join(', '));
	if (!exports.is_legacy_hash(hash)) {
		return cb('unsupported hash type (give them a new password '
				+ 'with "add")');
	}
	get_account(clean, function (err, existing) {
		if (err)
			return cb(err);
		if (existing)
			return cb('account already exists');
		var m = connect().multi();
		m.hmset('account:' + clean, {
			auth: ROLES[role],
			password: hash,
			uid: crypto.randomBytes(16).toString('hex'),
			created: now(),
		});
		m.sadd('accounts', clean);
		m.exec(function (err) {
			cb(err, clean);
		});
	});
};

// Changing the password ends the account's sessions, bar `keepToken`.
function set_password(name, password, keepToken, cb) {
	var problem = check_new_password(password);
	if (problem)
		return cb(problem);
	get_account(name, function (err, account) {
		if (err || !account)
			return cb(err || 'No such account.');
		hash_password(password, function (err, hash) {
			if (err)
				return cb(err);
			connect().hset('account:' + account.name, 'password', hash,
						function (err) {
				if (err)
					return cb(err);
				destroy_sessions(account.name, keepToken, cb);
			});
		});
	});
}
exports.set_password = set_password;

exports.set_role = function (name, role, cb) {
	if (!ROLES[role])
		return cb('Role must be one of: ' + Object.keys(ROLES).join(', '));
	get_account(name, function (err, account) {
		if (err || !account)
			return cb(err || 'No such account.');
		connect().hset('account:' + account.name, 'auth', ROLES[role],
					function (err) {
			if (err)
				return cb(err);
			// Sessions carry the role they were opened with
			destroy_sessions(account.name, null, cb);
		});
	});
};

exports.delete_account = function (name, cb) {
	get_account(name, function (err, account) {
		if (err || !account)
			return cb(err || 'No such account.');
		name = account.name;
		async.series([
			destroy_sessions.bind(null, name, null),
			function (cb) {
				list_passkeys(name, function (err, keys) {
					if (err)
						return cb(err);
					var m = connect().multi();
					keys.forEach(function (key) {
						m.del('passkey:' + key.id);
					});
					m.del('passkeys:' + name, 'account:' + name);
					m.srem('accounts', name);
					m.exec(cb);
				});
			},
		], function (err) {
			cb(err);
		});
	});
};

/* LOGIN ATTEMPT LIMITING */

function fail_keys(ip, user) {
	var keys = {};
	if (ip)
		keys.ip = 'loginfail:ip:' + ip;
	if (user)
		keys.user = 'loginfail:user:' + user;
	return keys;
}

// cb(err, allowed)
function may_attempt(ip, user, cb) {
	var keys = fail_keys(ip, user);
	var kinds = Object.keys(keys);
	if (!kinds.length)
		return cb(null, true);
	connect().mget(_.values(keys), function (err, counts) {
		if (err)
			return cb(err);
		cb(null, kinds.every(function (kind, i) {
			return (parseInt(counts[i], 10) || 0) < FAIL_LIMITS[kind];
		}));
	});
}
exports.may_attempt = may_attempt;

function note_failure(ip, user) {
	var m = connect().multi();
	_.each(fail_keys(ip, user), function (key) {
		m.incr(key);
		m.expire(key, FAIL_WINDOW);
	});
	m.exec(function () {});
}
exports.note_failure = note_failure;

// Replaces an imported htpasswd hash, now that we have seen the password
function upgrade_hash(name, password) {
	hash_password(password, function (err, hash) {
		if (!err)
			connect().hset('account:' + name, 'password', hash);
	});
}

/*
 * Password login. cb(err, account); a null account means the login was
 * refused, with err null. Callers must not tell the client why.
 */
exports.check_password = function (name, password, ip, cb) {
	var clean = normalize_name(name);
	may_attempt(ip, clean, function (err, allowed) {
		if (err)
			return cb(err);
		if (!allowed)
			return cb(null, null, 'Too many failed logins. Try again later.');
		get_account(clean, function (err, account) {
			if (err)
				return cb(err);
			var stored = account ? account.password : DUMMY_HASH;
			verify_password(password, stored, function (err, ok, legacy) {
				if (err)
					return cb(err);
				if (!ok || !account) {
					note_failure(ip, clean);
					return cb(null, null);
				}
				if (legacy)
					upgrade_hash(clean, password);
				cb(null, account);
			});
		});
	});
};

/* SESSIONS */

function extract_login_cookie(chunks) {
	if (!chunks || !chunks.a)
		return false;
	return /^[a-zA-Z0-9+\/]{20}$/.test(chunks.a) ? chunks.a : false;
}
exports.extract_login_cookie = extract_login_cookie;

// Public handle for a session, safe to show its owner
function session_id(token) {
	return crypto.createHash('sha256').update(token).digest('hex')
		.slice(0, 16);
}
exports.session_id = session_id;

/*
 * info: {ip, ua, via: 'password'|'passkey', remember: boolean}
 * cb(err, token)
 */
exports.create_session = function (account, info, cb) {
	var token = random_str();
	var ttl = info.remember ? SESSION_TIME : SHORT_SESSION_TIME;
	var time = now();
	var session = {
		auth: account.auth,
		csrf: random_str(),
		user: account.name,
		created: time,
		seen: time,
		ttl: ttl,
		via: info.via || 'password',
		login_ip: info.ip || '',
		ua: String(info.ua || '').slice(0, 200),
	};
	if (info.remember)
		session.remember = 1;
	var m = connect().multi();
	m.hmset('session:' + token, session);
	m.expire('session:' + token, ttl);
	m.sadd('sessions:' + account.name, token);
	m.exec(function (err) {
		cb(err, token);
	});
};

/*
 * cb(err, ident fields). Only what the rest of the server should know of
 * the session gets passed on, as callers merge the result into req.ident.
 * A session's lifetime is extended as it is used, so only disuse ends it.
 */
exports.check_cookie = function (cookie, cb) {
	var r = connect();
	var key = 'session:' + cookie;
	r.hgetall(key, function (err, session) {
		if (err)
			return cb(err);
		else if (_.isEmpty(session))
			return cb('Not logged in.');
		var ident = {auth: session.auth, csrf: session.csrf};
		if (session.user) {
			ident.user = session.user;
			// Audit log entries and the mod client know staff by this
			ident.email = session.user;
		}
		cb(null, ident);

		// Sessions from before accounts existed have no ttl and are
		// left to run out.
		var ttl = parseInt(session.ttl, 10);
		var time = now();
		if (ttl && time - (parseInt(session.seen, 10) || 0) > 3600) {
			var m = r.multi();
			m.hset(key, 'seen', time);
			m.expire(key, ttl);
			m.exec(function () {});
		}
	});
};

// Everything about a session, for the account pages. cb(err, session|null)
function get_session(token, cb) {
	if (!token)
		return cb(null, null);
	connect().hgetall('session:' + token, function (err, session) {
		if (err)
			return cb(err);
		if (_.isEmpty(session) || !session.user)
			return cb(null, null);
		session.token = token;
		session.id = session_id(token);
		cb(null, session);
	});
}
exports.get_session = get_session;

function destroy_session(token, cb) {
	var r = connect();
	r.hget('session:' + token, 'user', function (err, user) {
		if (err)
			return cb(err);
		var m = r.multi();
		m.del('session:' + token);
		if (user)
			m.srem('sessions:' + user, token);
		m.exec(function (err) {
			cb(err);
		});
	});
}
exports.destroy_session = destroy_session;

// The account's live sessions. Forgets expired ones along the way.
function list_sessions(user, cb) {
	var r = connect();
	r.smembers('sessions:' + user, function (err, tokens) {
		if (err)
			return cb(err);
		async.map(tokens, get_session, function (err, sessions) {
			if (err)
				return cb(err);
			var dead = tokens.filter(function (token, i) {
				return !sessions[i];
			});
			if (dead.length)
				r.srem('sessions:' + user, dead, function () {});
			sessions = sessions.filter(Boolean);
			sessions.sort(function (a, b) {
				return b.seen - a.seen;
			});
			cb(null, sessions);
		});
	});
}
exports.list_sessions = list_sessions;

// Ends all of the account's sessions, except for `keepToken`, if any
function destroy_sessions(user, keepToken, cb) {
	list_sessions(user, function (err, sessions) {
		if (err)
			return cb(err);
		var tokens = _.pluck(sessions, 'token').filter(function (token) {
			return token !== keepToken;
		});
		async.each(tokens, destroy_session, function (err) {
			cb(err, tokens.length);
		});
	});
}
exports.destroy_sessions = destroy_sessions;

// By public ID, and only among the account's own
exports.destroy_session_by_id = function (user, id, cb) {
	list_sessions(user, function (err, sessions) {
		if (err)
			return cb(err);
		var session = _.findWhere(sessions, {id: id});
		if (!session)
			return cb('No such session.');
		destroy_session(session.token, cb);
	});
};

/* COOKIES */

function cookie_attrs(secure) {
	var attrs = '; Path=/; SameSite=Lax';
	if (secure)
		attrs += '; Secure';
	if (config.LOGIN_COOKIE_DOMAIN)
		attrs += '; Domain=' + config.LOGIN_COOKIE_DOMAIN;
	return attrs;
}

// Not HttpOnly: the client hands the cookie over the websocket to
// authenticate its connection (see SYNCHRONIZE in server.js).
exports.make_cookie = function (token, remember, secure) {
	return 'a=' + token + cookie_attrs(secure)
		+ (remember ? '; Max-Age=' + COOKIE_MAX_AGE : '');
};

exports.clear_cookie = function (secure) {
	return 'a=' + cookie_attrs(secure)
		+ '; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
};

/* PASSKEYS */

function list_passkeys(user, cb) {
	var r = connect();
	r.smembers('passkeys:' + user, function (err, ids) {
		if (err)
			return cb(err);
		async.map(ids, function (id, cb) {
			r.hgetall('passkey:' + id, function (err, key) {
				if (err)
					return cb(err);
				if (_.isEmpty(key))
					return cb(null, null);
				key.id = id;
				cb(null, key);
			});
		}, function (err, keys) {
			if (err)
				return cb(err);
			keys = keys.filter(Boolean);
			keys.sort(function (a, b) {
				return a.created - b.created;
			});
			cb(null, keys);
		});
	});
}
exports.list_passkeys = list_passkeys;

// cb(err, passkey|null)
exports.get_passkey = function (id, cb) {
	if (typeof id != 'string' || !/^[A-Za-z0-9_-]{1,1400}$/.test(id))
		return cb(null, null);
	connect().hgetall('passkey:' + id, function (err, key) {
		if (err)
			return cb(err);
		if (_.isEmpty(key))
			return cb(null, null);
		key.id = id;
		cb(null, key);
	});
};

// credential: what webauthn.verify_registration() returned
exports.add_passkey = function (user, credential, name, cb) {
	var r = connect();
	list_passkeys(user, function (err, keys) {
		if (err)
			return cb(err);
		if (keys.length >= MAX_PASSKEYS)
			return cb('Too many passkeys. Remove one first.');
		var key = 'passkey:' + credential.id;
		// A credential ID can only ever belong to one account
		r.hsetnx(key, 'user', user, function (err, fresh) {
			if (err)
				return cb(err);
			if (!fresh)
				return cb('This passkey is already registered.');
			var m = r.multi();
			m.hmset(key, {
				key: credential.publicKey,
				alg: credential.alg,
				counter: credential.counter,
				name: String(name || '').trim().slice(0, 40) || 'Passkey',
				created: now(),
			});
			m.sadd('passkeys:' + user, credential.id);
			m.exec(function (err) {
				cb(err);
			});
		});
	});
};

exports.used_passkey = function (id, counter) {
	connect().hmset('passkey:' + id, {counter: counter, used: now()},
			function () {});
};

exports.delete_passkey = function (user, id, cb) {
	var r = connect();
	r.sismember('passkeys:' + user, id, function (err, mine) {
		if (err)
			return cb(err);
		if (!mine)
			return cb('No such passkey.');
		var m = r.multi();
		m.del('passkey:' + id);
		m.srem('passkeys:' + user, id);
		m.exec(function (err) {
			cb(err);
		});
	});
};

/* WEBAUTHN CHALLENGES */

// data: whatever the ceremony needs to remember. cb(err, id)
exports.save_challenge = function (data, cb) {
	var id = crypto.randomBytes(15).toString('hex');
	connect().setex('authchallenge:' + id, CHALLENGE_TIME,
			JSON.stringify(data), function (err) {
		cb(err, id);
	});
};

// Challenges are good for one attempt. cb(err, data|null)
exports.take_challenge = function (id, cb) {
	if (typeof id != 'string' || !/^[0-9a-f]{30}$/.test(id))
		return cb(null, null);
	var m = connect().multi();
	m.get('authchallenge:' + id);
	m.del('authchallenge:' + id);
	m.exec(function (err, rs) {
		if (err)
			return cb(err);
		var data = null;
		try {
			data = JSON.parse(rs[0]);
		}
		catch (e) {}
		cb(null, data);
	});
};
