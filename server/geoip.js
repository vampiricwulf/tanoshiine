/*
 * Where an IP address is, and whose it is, for staff.
 *
 * Reads the free "lite" databases of DB-IP (https://db-ip.com, CC BY 4.0),
 * which upkeep/geoip.js downloads into geoip/: city (country, region, city)
 * and ASN (the network operator). They are MaxMind DB files, read here
 * straight from disk: a lookup takes a few dozen small reads, and nothing
 * of their 130 MB is held in memory. A newer file is picked up by itself.
 *
 * Mind what this is: the registered location of the network the address
 * belongs to. Good for the country, usually right about the region, and a
 * guess at the city. Mobile networks, VPNs and hosting companies are
 * anywhere. The operator's name tells which of those it is likely to be.
 *
 * Until the databases have been downloaded, the country-only data of the
 * geoip-country package is used, if that happens to be installed.
 */

var fs = require('fs'),
    path = require('path'),
    winston = require('winston');

var DIR = path.join(__dirname, '..', 'geoip');
var FILES = {city: 'city.mmdb', asn: 'asn.mmdb'};
exports.DIR = DIR;
exports.FILES = FILES;

// How often to look for a newer file
var RECHECK = 10 * 60 * 1000;

/* MAXMIND DB FILES (https://maxmind.github.io/MaxMind-DB/) */

var MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');

function Database(file) {
	this.file = file;
	this.fd = fs.openSync(file, 'r');
	var stat = fs.fstatSync(this.fd);
	this.mtime = stat.mtimeMs;
	this.size = stat.size;
	this.cache = {};
	this.cached = 0;

	// The metadata sits at the end, after the last marker
	var tailSize = Math.min(this.size, 128 * 1024);
	var tail = this.read(this.size - tailSize, tailSize);
	var at = tail.lastIndexOf(MARKER);
	if (at < 0)
		throw new Error('Not a MaxMind DB file: ' + file);
	var meta = this.decode(tail, at + MARKER.length, null).value;
	this.nodes = meta.node_count;
	this.recordSize = meta.record_size;
	this.ipVersion = meta.ip_version;
	this.built = meta.build_epoch;
	if ([24, 28, 32].indexOf(this.recordSize) < 0)
		throw new Error('Unsupported record size in ' + file);
	this.nodeBytes = this.recordSize / 4;
	this.treeSize = this.nodes * this.nodeBytes;
	// Pointers in the data section count from here
	this.dataStart = this.treeSize + 16;
	if (this.dataStart > this.size)
		throw new Error('Truncated file: ' + file);
}

Database.prototype.close = function () {
	try {
		fs.closeSync(this.fd);
	}
	catch (e) {}
};

Database.prototype.read = function (position, length) {
	var buf = Buffer.alloc(length);
	var got = fs.readSync(this.fd, buf, 0, length, position);
	return got < length ? buf.slice(0, got) : buf;
};

// The two records of a search tree node
Database.prototype.node = function (n) {
	var b = this.read(n * this.nodeBytes, this.nodeBytes);
	switch (this.recordSize) {
	case 24:
		return [b.readUIntBE(0, 3), b.readUIntBE(3, 3)];
	case 28:
		return [((b[3] & 0xf0) << 20) | b.readUIntBE(0, 3),
			((b[3] & 0x0f) << 24) | b.readUIntBE(4, 3)];
	default:
		return [b.readUInt32BE(0), b.readUInt32BE(4)];
	}
};

/*
 * Decodes the value at `offset` of `buf`. Returns {value, next}.
 * base: where the data section starts within buf, for following pointers;
 * null when reading from the file (then buf is ignored, see value_at).
 */
Database.prototype.decode = function (buf, offset, base) {
	var ctrl = buf[offset++];
	var type = ctrl >> 5;
	if (type == 1) {
		// A pointer to a value elsewhere in the data section
		var bytes = (ctrl >> 3) & 3, low = ctrl & 7, to;
		if (bytes == 0)
			to = (low << 8) | buf[offset];
		else if (bytes == 1)
			to = 2048 + ((low << 16) | buf.readUInt16BE(offset));
		else if (bytes == 2)
			to = 526336 + ((low << 24) | buf.readUIntBE(offset, 3));
		else
			to = buf.readUInt32BE(offset);
		return {value: this.value_at(to), next: offset + bytes + 1};
	}
	if (type == 0)
		type = 7 + buf[offset++];
	var size = ctrl & 31;
	if (size == 29)
		size = 29 + buf[offset++];
	else if (size == 30) {
		size = 285 + buf.readUInt16BE(offset);
		offset += 2;
	}
	else if (size == 31) {
		size = 65821 + buf.readUIntBE(offset, 3);
		offset += 3;
	}
	var value, i, item;
	switch (type) {
	case 2: // string
		value = buf.toString('utf8', offset, offset + size);
		return {value: value, next: offset + size};
	case 3: // double
		return {value: buf.readDoubleBE(offset), next: offset + 8};
	case 15: // float
		return {value: buf.readFloatBE(offset), next: offset + 4};
	case 4: // bytes
		return {value: buf.slice(offset, offset + size),
			next: offset + size};
	case 5: case 6: case 9: case 10: // unsigned integers
		value = 0;
		for (i = 0; i < size; i++)
			value = value * 256 + buf[offset + i];
		return {value: value, next: offset + size};
	case 8: // signed 32 bit integer
		value = size ? buf.readIntBE(offset, size) : 0;
		return {value: value, next: offset + size};
	case 14: // boolean; the size is the value
		return {value: !!size, next: offset};
	case 7: // map
		value = {};
		for (i = 0; i < size; i++) {
			var key = this.decode(buf, offset, base);
			item = this.decode(buf, key.next, base);
			value[key.value] = item.value;
			offset = item.next;
		}
		return {value: value, next: offset};
	case 11: // array
		value = [];
		for (i = 0; i < size; i++) {
			item = this.decode(buf, offset, base);
			value.push(item.value);
			offset = item.next;
		}
		return {value: value, next: offset};
	default:
		throw new Error('Unknown data type ' + type);
	}
};

// The value at a position of the data section. Values are small (a record
// is a few hundred bytes) and many are shared, so they are kept.
Database.prototype.value_at = function (pointer) {
	if (pointer in this.cache)
		return this.cache[pointer];
	var buf = this.read(this.dataStart + pointer, 16384);
	var value = this.decode(buf, 0, 0).value;
	if (this.cached > 5000) {
		this.cache = {};
		this.cached = 0;
	}
	this.cache[pointer] = value;
	this.cached++;
	return value;
};

// bytes: the address, 4 or 16 of them. Returns its record, or null.
Database.prototype.lookup = function (bytes) {
	var n = 0;
	if (bytes.length == 4 && this.ipVersion == 6) {
		// IPv4 lives under ::/96
		for (var i = 0; i < 96 && n < this.nodes; i++)
			n = this.node(n)[0];
	}
	else if (bytes.length == 16 && this.ipVersion == 4)
		return null;
	for (var bit = 0; bit < bytes.length * 8 && n < this.nodes; bit++)
		n = this.node(n)[(bytes[bit >> 3] >> (7 - (bit & 7))) & 1];
	// The node count itself stands for "nothing here"
	if (n <= this.nodes)
		return null;
	return this.value_at(n - this.nodes - 16);
};

/* ADDRESSES */

// '1.2.3.4' or an IPv6 address, as bytes; null if it is neither
function parse_ip(ip) {
	if (typeof ip != 'string')
		return null;
	var m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i
			.exec(ip);
	if (m) {
		var v4 = m.slice(1).map(Number);
		return v4.some(function (n) { return n > 255; }) ? null
			: Buffer.from(v4);
	}
	if (!/^[0-9a-f:]{2,39}$/i.test(ip))
		return null;
	var halves = ip.split('::');
	if (halves.length > 2)
		return null;
	var head = halves[0] ? halves[0].split(':') : [];
	var tail = halves[1] ? halves[1].split(':') : [];
	var missing = 8 - head.length - tail.length;
	if (halves.length == 2 ? missing < 1 : missing != 0)
		return null;
	var groups = head;
	while (missing-- > 0)
		groups.push('0');
	groups = groups.concat(tail);
	var bytes = Buffer.alloc(16);
	for (var i = 0; i < 8; i++) {
		if (!/^[0-9a-f]{1,4}$/i.test(groups[i]))
			return null;
		bytes.writeUInt16BE(parseInt(groups[i], 16), i * 2);
	}
	return bytes;
}
exports.parse_ip = parse_ip;

/* THE DATABASES */

var dbs = {}, checked = 0;

function open_databases() {
	var now = Date.now();
	if (now - checked < RECHECK)
		return;
	checked = now;
	Object.keys(FILES).forEach(function (kind) {
		var file = path.join(DIR, FILES[kind]);
		var old = dbs[kind];
		try {
			var mtime = fs.statSync(file).mtimeMs;
			if (old && old.mtime == mtime)
				return;
			dbs[kind] = new Database(file);
			winston.info('geoip: using ' + FILES[kind] + ' of '
				+ new Date(dbs[kind].built * 1000).toISOString()
					.slice(0, 10));
			if (old)
				old.close();
		}
		catch (e) {
			if (e.code != 'ENOENT')
				winston.warn('geoip: ' + file + ': ' + e.message);
		}
	});
}

var legacy;
function legacy_country(ip) {
	if (legacy === undefined) {
		try {
			legacy = require('geoip-country');
		}
		catch (e) {
			legacy = null;
		}
	}
	var found = legacy && legacy.lookup(ip);
	return found ? found.country : null;
}

function english(names) {
	return names && names.en || '';
}

/*
 * What is known of the address. Always an object:
 *   country   two letter code, '' if unknown
 *   place     'City, Region, Country', as far as known
 *   network   who operates the network: 'Comcast Cable', 'DigitalOcean'...
 *   asn       its number
 *   text      all of it in a line, for showing: never empty
 */
exports.lookup = function (ip) {
	var info = {country: '', place: '', network: '', asn: 0, text: ''};
	var bytes = parse_ip(ip);
	if (!bytes) {
		info.text = 'unknown';
		return info;
	}
	open_databases();
	var city, asn;
	try {
		city = dbs.city && dbs.city.lookup(bytes);
		asn = dbs.asn && dbs.asn.lookup(bytes);
	}
	catch (e) {
		winston.warn('geoip: lookup of ' + ip + ': ' + e.message);
	}
	if (city) {
		var country = city.country || {};
		info.country = country.iso_code || '';
		var region = english((city.subdivisions || [])[0]
				&& city.subdivisions[0].names);
		var town = english(city.city && city.city.names);
		// The lite data pads districts of big cities: "Paris (Batignolles)"
		town = town.replace(/\s*\(.*\)$/, '');
		var parts = [];
		[town, region, english(country.names) || info.country]
				.forEach(function (part) {
			if (part && parts.indexOf(part) < 0)
				parts.push(part);
		});
		info.place = parts.join(', ');
	}
	else if (!dbs.city) {
		info.country = legacy_country(ip) || '';
		info.place = info.country;
	}
	if (asn) {
		info.network = asn.autonomous_system_organization || '';
		info.asn = asn.autonomous_system_number || 0;
	}
	info.text = [info.place, info.network].filter(Boolean).join(' \u2014 ')
		|| 'unknown';
	return info;
};

// Opens a database file to see that it works. Returns its date; throws.
exports.check = function (file) {
	var db = new Database(file);
	try {
		// Google's DNS is in every one of them
		if (!db.lookup(Buffer.from([8, 8, 8, 8])))
			throw new Error('nothing found for a well known address');
		return new Date(db.built * 1000).toISOString().slice(0, 10);
	}
	finally {
		db.close();
	}
};

// Are the databases there, and from when? For the upkeep script and logs.
exports.status = function () {
	checked = 0;
	open_databases();
	var status = {};
	Object.keys(FILES).forEach(function (kind) {
		status[kind] = dbs[kind]
			? new Date(dbs[kind].built * 1000).toISOString().slice(0, 10)
			: null;
	});
	return status;
};
