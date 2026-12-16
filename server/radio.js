/* Polls an icecast2 server for now-playing info, and broadcasts it.
 * Configure here, and install poll.xsl into icecast http root.
 */

var _ = require('underscore'),
    caps = require('./caps'),
    common = require('../common'),
    okyaku = require('./okyaku'),
    request = require('request'),
    winston = require('winston');

var RADIO_IDENT = {auth: 'Radio', ip: '127.0.0.1'};
var RADIO_MOUNT = '/testasfuck';
var PRIORITY_RADIO_MOUNT = '/radio';
// By address: "localhost" can come out as ::1, where icecast does not listen
var ICECAST_POLL_URL = 'http://127.0.0.1:8000/poll.xsl';
var M3U_URL = 'http://radio.tanoshiine.info/testasfuck.m3u';
var PRIORITY_M3U_URL = 'http://radio.tanoshiine.info/radio.m3u';
var SHORT_INTERVAL = 3 * 1000;
var LONG_INTERVAL = 30 * 1000;
var cachedSong = "";

exports.getSong = function () {
	return cachedSong;
}

function update_banner(info, cb) {
	cachedSong = info.msg;
	winston.info(info.msg);
	okyaku.push([0, common.UPDATE_BANNER, info.msg]);
	cb();
}

function make_monitor(poll) {
function monitor(last) {
	poll(function (err, info) {
		if (err)
			winston.error(err); // fall through
		var clear = false;
		var interval = SHORT_INTERVAL;
		if (!info && last) {
			clear = true;
			info = last;
			info.msg = '';
			interval = LONG_INTERVAL;
		}
		var sameAsLast = _.isEqual(info, last);
		if (!clear && (!info || sameAsLast)) {
			if (!info)
				interval = LONG_INTERVAL;
			setTimeout(monitor.bind(null, last), interval);
		}
		else {
			update_banner(info, function () {
				// Back off after a failed poll (err is the poll's)
				if (err) {
					winston.error(err);
					interval = LONG_INTERVAL;
				}
				if (clear)
					info = null;
				setTimeout(monitor.bind(null, info), interval);
			});
		}
	});
}
	return monitor;
}

function poll_icecast(cb) {
	request.get(ICECAST_POLL_URL, function (err, resp, body) {
		if (err)
			return cb(err);
		if (resp.statusCode != 200)
			return cb("Got " + resp.statusCode);
		parse_icecast(body, function (err, mounts) {
			if (err)
				cb(err);
			else
				cb(null, format_icecast(mounts));
		});
	});
}

function format_icecast(mounts) {
	var M3U;
	var radio = mounts[PRIORITY_RADIO_MOUNT];
	if (radio) {
		M3U = PRIORITY_M3U_URL;
	} else {
		radio = mounts[RADIO_MOUNT];
		M3U = M3U_URL;
	}
	if (!radio)
		return null;
	var count = parseInt(radio.listeners, 10);
	count = count + ' listener' + (count == 1 ? '' : 's');
	var msg = [{extra: radio, text: count, href: M3U}];
	if (radio.title) {
		radio.artist = radio.artist ? radio.artist : 'Unknown Artist';
		msg.push(': ' + radio.artist + ' - ' + radio.title);
	} else if (radio.genre) {
		msg.push(': ' + radio.genre);
	}
	return {msg: msg};
}

/*
 * Reads what upkeep/poll.xsl makes of icecast's status: a <mounts> element
 * holding a <mount> for each stream, and in those one plain element for each
 * value. That is all the XML there is to it, so it is picked apart here
 * rather than by an XML parser, which had to be a native add-on built for
 * one particular version of node.
 * cb(err, {mount point: {point, name, listeners, title, ...}})
 */
function parse_icecast(input, cb) {
	var mounts = {};
	input = String(input);
	// No streams at all
	if (/<mounts\s*\/>/.test(input))
		return cb(null, mounts);
	var all = /<mounts\s*>([\s\S]*)<\/mounts\s*>/.exec(input);
	if (!all)
		return cb('No mounts in the icecast poll.');
	var mountRe = /<mount\s*>([\s\S]*?)<\/mount\s*>/g, fieldRe, m, f;
	while ((m = mountRe.exec(all[1]))) {
		var mount = {};
		// <key>value</key>, or <key/> for an empty value
		fieldRe = /<([\w.:-]+)\s*(?:\/>|>([^<]*)<\/\1\s*>)/g;
		while ((f = fieldRe.exec(m[1])))
			mount[f[1]] = xml_text(f[2] || '').trim();
		if (mount.point)
			mounts[mount.point] = mount;
		else
			winston.warn("Unknown mount: " + JSON.stringify(mount));
	}
	cb(null, mounts);
}

var xml_entities = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'"};

// The text an XML parser would hand over: with character references resolved
function xml_text(text) {
	return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g,
				function (whole, hex, dec, name) {
		if (name)
			return name in xml_entities ? xml_entities[name] : whole;
		var code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
		try {
			return String.fromCodePoint(code);
		}
		catch (e) {
			return whole;
		}
	});
}

var reduce_regexp = /&(?:amp|lt|gt|quot);/g;
var reductions = {'&amp;' : '&', '&lt;': '<', '&gt;': '>', '&quot;': '"'};
function reduce_entities(html) {
	return html.replace(reduce_regexp, function (c) {
		return reductions[c];
	});
}

winston.info('Polling ' + ICECAST_POLL_URL + '.');
make_monitor(poll_icecast)();