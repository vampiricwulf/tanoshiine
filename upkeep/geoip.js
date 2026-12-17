#!/usr/bin/env node
/*
 * Downloads the IP location databases that server/geoip.js reads: the free
 * "lite" city and ASN databases of DB-IP (https://db-ip.com, CC BY 4.0).
 * They come out monthly, so run this once a month:
 *
 *   17 5 3 * * node ~/doushio/upkeep/geoip.js >> ~/geoip.log 2>&1
 *
 * The server notices the new files by itself within ten minutes.
 */

var fs = require('fs'),
    https = require('https'),
    path = require('path'),
    zlib = require('zlib');

process.chdir(path.join(__dirname, '..'));
var geoip = require('../server/geoip');

function month(back) {
	var d = new Date();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() - back);
	return d.toISOString().slice(0, 7);
}

function url(kind, when) {
	return 'https://download.db-ip.com/free/dbip-' + kind + '-lite-' + when
		+ '.mmdb.gz';
}

// Downloads and unpacks into `dest`. cb(err)
function fetch(from, dest, cb) {
	var done = false;
	function finish(err) {
		if (done)
			return;
		done = true;
		if (err)
			fs.unlink(dest, function () {});
		cb(err);
	}
	https.get(from, function (resp) {
		if (resp.statusCode != 200) {
			resp.resume();
			return finish(new Error('HTTP ' + resp.statusCode));
		}
		var out = fs.createWriteStream(dest);
		var unzip = zlib.createGunzip();
		resp.on('error', finish);
		unzip.on('error', finish);
		out.on('error', finish);
		out.on('finish', function () {
			finish(null);
		});
		resp.pipe(unzip).pipe(out);
	}).on('error', finish).setTimeout(120 * 1000, function () {
		this.destroy(new Error('timed out'));
	});
}

function update(kind, cb) {
	var dest = path.join(geoip.DIR, geoip.FILES[kind]);
	var tmp = dest + '.new';
	// This month's, or last month's while it is not out yet
	(function attempt(back) {
		var when = month(back);
		fetch(url(kind, when), tmp, function (err) {
			if (err && back < 1)
				return attempt(back + 1);
			if (err)
				return cb(kind + ': ' + err.message);
			var built;
			try {
				// Never put a file in place that can not be read
				built = geoip.check(tmp);
			}
			catch (e) {
				fs.unlink(tmp, function () {});
				return cb(kind + ': downloaded file is unusable: '
					+ e.message);
			}
			fs.rename(tmp, dest, function (err) {
				if (err)
					return cb(kind + ': ' + err.message);
				console.log(new Date().toISOString() + ' geoip: ' + kind
					+ ' database of ' + built + ' in place ('
					+ Math.round(fs.statSync(dest).size / 1048576) + ' MB)');
				cb(null);
			});
		});
	})(0);
}

fs.mkdirSync(geoip.DIR, {recursive: true});
var kinds = Object.keys(geoip.FILES), failed = false;
(function next(i) {
	if (i >= kinds.length)
		return process.exit(failed ? 1 : 0);
	update(kinds[i], function (err) {
		if (err) {
			failed = true;
			console.error(new Date().toISOString() + ' geoip: ' + err);
		}
		next(i + 1);
	});
})(0);
