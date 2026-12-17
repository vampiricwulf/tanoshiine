var _ = require('underscore'),
    authcommon = require('./common'),
    caps = require('../server/caps'),
    common = require('../common'),
	config = require('../config'),
	geoip = require('../server/geoip'),
    okyaku = require('../server/okyaku'),
    STATE = require('../server/state');

var ADDRS = STATE.dbCache.addresses;
authcommon.modCache.addresses = ADDRS;
var ip_key = authcommon.ip_key;

/*
 * What staff get to know of an address: where it is, whose network it is
 * on, and what we have on record for it in redis (its name, a ban).
 * Kept in ADDRS, by ip_key, from the first time it is asked for or seen.
 * cb(err, addr), should the record be wanted; the entry is there at once,
 * marked shallow until the record has been read.
 */
function load_address(ip, cb) {
	var key = ip_key(ip);
	var addr = ADDRS[key];
	// (An entry without `geo` is just a name, from load_names() below)
	if (addr && addr.geo !== undefined) {
		if (cb)
			addr.shallow ? addr.waiting.push(cb) : cb(null, addr);
		return addr;
	}
	var where = geoip.lookup(ip);
	addr = ADDRS[key] = {ip: ip, key: key, geo: where.text,
		country: where.country, shallow: true};
	// Not sent to clients (see address_view)
	Object.defineProperty(addr, 'waiting', {value: cb ? [cb] : [],
		writable: true});
	connect().hgetall('ip:' + key, function (err, info) {
		var waiting = addr.waiting;
		addr.waiting = [];
		if (err) {
			// Try again next time
			if (ADDRS[key] === addr)
				delete ADDRS[key];
		}
		else {
			_.extend(addr, info);
			addr.shallow = false;
		}
		waiting.forEach(function (cb) {
			cb(err, addr);
		});
	});
	return addr;
}

// The names staff gave to addresses show beside the posts made from them.
// Know them from the start, not only once the address has come by again.
(function load_names() {
	var r = connect();
	r.smembers('namedIPs', function (err, keys) {
		if (err || !keys || !keys.length)
			return;
		var m = r.multi();
		keys.forEach(function (key) {
			m.hget('ip:' + key, 'name');
		});
		m.exec(function (err, names) {
			if (err)
				return;
			keys.forEach(function (key, i) {
				if (names[i] && !ADDRS[key])
					ADDRS[key] = {key: key, name: names[i]};
			});
		});
	});
})();

// Have it ready by the time somebody asks about a visitor
STATE.emitter.on('change:clientsByIP', function (ip) {
	load_address(ip);
});

function on_client_ip(ip, clients) {
	var addr = {key: ip_key(ip), ip: ip, count: clients.length};
	// This will leak 0-count clients.
	// I want them to expire after a delay, really. Should reduce churn.
	this.send([0, common.COLLECTION_ADD, 'addrs', addr]);
}

function on_refresh(info) {
	this.send([0, common.MODEL_SET, 'adminState', info]);
}

function connect() {
	return global.redis;
}

function address_view(addr) {
	addr = _.extend({}, addr);
	var clients = STATE.clientsByIP[addr.ip];
	if (clients && clients.length)
		addr.count = clients.length;
	return addr;
}

okyaku.dispatcher[authcommon.FETCH_ADDRESS] = function (msg, client) {
	if (!caps.can_moderate(client.ident))
		return false;
	var ip = msg[0];
	if (!authcommon.is_valid_ip(ip))
		return false;
	load_address(ip, function (err, addr) {
		if (err)
			return client.kotowaru(err);
		client.send([0, common.COLLECTION_ADD, 'addrs',
				address_view(addr)]);
	});
	return true;
}

okyaku.dispatcher[authcommon.SET_ADDRESS_NAME] = function (msg, client) {
	if (!caps.can_moderate(client.ident))
		return false;
	// Ignore the request, if IP tagging is disabled
	if (!config.IP_TAGGING)
		return true;
	var ip = msg[0], name = msg[1];
	if (!authcommon.is_valid_ip(ip) || typeof name != 'string')
		return false;
	var key = ip_key(ip);
	name = name.trim().slice(0, 30);
	var m = connect().multi();
	if (!name) {
		m.hdel('ip:' + key, 'name');
		m.srem('namedIPs', key);
	}
	else {
		m.hset('ip:' + key, 'name', name);
		m.sadd('namedIPs', key);
	}

	m.exec(function (err) {
		if (err)
			return client.kotowaru(err);

		// should observe a publication for this cache update
		load_address(ip).name = name;

		var amend = {name: name};
		client.send([0, common.MODEL_SET, ['addrs', key], amend]);
	});
	return true;
};

var panelListeners = 0, panelInterval = 0;

function listen_panel(client) {
	STATE.emitter.on('change:clientsByIP', client.on_client_ip);
	STATE.emitter.on('refresh', client.on_refresh);

	panelListeners++;
	if (panelListeners == 1) {
		panelInterval = setInterval(refresh_panel_state, 10*1000);
	}
}

function unlisten_panel(client) {
	STATE.emitter.removeListener('change:clientsByIP',client.on_client_ip);
	STATE.emitter.removeListener('refresh', client.on_refresh);

	panelListeners--;
	if (panelListeners == 0) {
		clearInterval(panelInterval);
		panelInterval = 0;
	}
}

function snapshot_panel() {
	var addrCount = 0;
	for (var key in ADDRS)
		addrCount++;

	var ranges = STATE.dbCache.ranges;
	var banCount = ranges.bans ? ranges.bans.length : 0;

	return {
		memoryUsage: process.memoryUsage(),
		uptime: process.uptime(),
		addrs: addrCount,
		bans: banCount,
	};
}

function refresh_panel_state() {
	STATE.emitter.emit('refresh', snapshot_panel());
}

function subscribe() {
	if (this.on_client_ip)
		return false;

	this.on_client_ip = on_client_ip.bind(this);
	this.on_refresh = on_refresh.bind(this);
	this.unsubscribe_admin_state = unsubscribe.bind(this);
	this.once('close', this.unsubscribe_admin_state);
	listen_panel(this);

	var state = snapshot_panel();
	state.visible = true;
	this.send([0, common.MODEL_SET, 'adminState', state]);

	var ips = [];
	for (var ip in STATE.clientsByIP) {
		var key = ip_key(ip);
		var a = ADDRS[key];
		ips.push(a ? address_view(a) : {
			key: key, ip: ip, shallow: true,
			count: STATE.clientsByIP[ip].length
		});
	}
	this.send([0, common.COLLECTION_ADD, 'addrs', ips]);

	return true;
}

function unsubscribe() {
	if (!this.on_client_ip)
		return false;

	unlisten_panel(this);
	this.removeListener('close', this.unsubscribe_admin_state);
	this.on_client_ip = null;
	this.on_refresh = null;
	this.unsubscribe_admin_state = null;

	this.send([0, common.MODEL_SET, 'adminState', {visible: false}]);
	return true;
}

okyaku.dispatcher[common.SUBSCRIBE] = function (msg, client) {
	if (!caps.can_administrate(client.ident))
		return false;
	if (msg[0] != 'adminState')
		return false;

	return subscribe.call(client);
};

okyaku.dispatcher[common.UNSUBSCRIBE] = function (msg, client) {
	if (!caps.can_administrate(client.ident))
		return false;
	if (msg[0] != 'adminState')
		return false;
	return unsubscribe.call(client);
};
