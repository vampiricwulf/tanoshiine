var compare = require('./compare.node').hashCompareCpp,
	 config = require('./config'),
    events = require('events'),
    fs = require('fs'),
    Muggle = require('../etc').Muggle,
    tail = require('../tail'),
    util = require('util'),
    winston = require('winston');

var IMG_EXPIRY = 60;
var STANDALONE = !!config.DAEMON;

function redis_client() {
	if (STANDALONE) {
		return require('redis').createClient(config.DAEMON.REDIS_PORT);
	}
	else {
		return require('../db').redis_client();
	}
}

function Onegai() {
	events.EventEmitter.call(this);
}

util.inherits(Onegai, events.EventEmitter);
exports.Onegai = Onegai;
var O = Onegai.prototype;

O.connect = function () {
	if (STANDALONE) {
		if (!global.imagerRedis)
			global.imagerRedis = redis_client();
		return global.imagerRedis;
	}
	return global.redis;
};

O.disconnect = function () {};

O.track_temporary = function (path, cb) {
	var m = this.connect();
	var self = this;
	m.sadd('temps', path, function (err, tracked) {
		if (err)
			return cb(err);
		if (tracked > 0) {
			setTimeout(self.del_temp.bind(self, path),
				(IMG_EXPIRY+1) * 1000);
		}
		cb(null);
	});
};

O.lose_temporaries = function (files, cb) {
	this.connect().srem('temps', files, cb);
};

O.del_temp = function (path) {
	this.cleanup_image_alloc(path, function (err, deleted) {
		if (err) {
			winston.warn('unlink ' + path + ': '
					+ err);
		}
	});
};

// if an image doesn't get used in a post in a timely fashion, delete it
O.cleanup_image_alloc = function (path, cb) {
	var r = this.connect();
	r.srem('temps', path, function (err, n) {
		if (err)
			return winston.warn(err);
		if (n) {
			fs.unlink(path, function (err) {
				if (err)
					return cb(err);
				cb(null, true);
			});
		}
		else {
			cb(null, false); // wasn't found
		}
	});
};

// catch any dangling images on server startup
O.delete_temporaries = function (callback) {
	var r = this.connect();
	r.smembers('temps', function (err, temps) {
		if (err)
			return callback(err);
		tail.fE(temps, function (temp, cb) {
			fs.unlink(temp, function (err) {
				if (err)
					winston.warn('temp: ' + err);
				else
					winston.info('del temp ' + temp);
				cb(null);
			});
		}, function (err) {
			if (err)
				return callback(err);
			r.del('temps', callback);
		});
	});
};

O.check_duplicate = function (image, callback) {
	this.connect().zrangebyscore('imageDups', Date.now(), '+inf', function (err, hashes) {
		if (err)
			return callback(err);
		if (!hashes)
			return callback(false);
		// Compare image hashes with C++ addon
		var isDup = compare(config.DUPLICATE_THRESHOLD, image, hashes);
		if (isDup)
			isDup = Muggle('Duplicate of <a href="./' + isDup + '" target="_blank">>>' + isDup + '</a>.');
		callback(isDup);
	});
};

/*
 * STORED FILES
 *
 * Uploads identical to a file we already have are not stored again: the new
 * post refers to the existing files. Identical means byte for byte, told by
 * SHA-256, so there are no false matches.
 *
 *   imgfile:<sha256 of the stored file>   hash: what a post needs to show it.
 *       src, ext, size, w, h, MD5, SHA1, hash, apng, anim, audio, length,
 *       artist, title; and per thumbnail variant V ('p': reply, 't': OP)
 *       has_V, thumb_V, mid_V, tw_V, th_V
 *   imgup:<sha256 of the upload>          hash: sha (of what it was stored
 *       as; they differ when metadata was stripped on the way in), and salt
 *       and proof: the SHA-256 of salt + upload. A browser that can produce
 *       the proof has the file, and is spared uploading it (see the daemon).
 *   imgrefs:<dir>/<file name>             set: the numbers of the posts using
 *       the file. A set, not a count, so that letting go of a file twice for
 *       the same post (deletion paths overlap) can not take it away from
 *       another. Files from before this was tracked have no set: the first
 *       post to let go of one is taken to be its only user.
 *
 * Records are not removed when their files go; whoever reads one checks that
 * the files are still there.
 */

// cb(err, record|null, sha256 of the stored file)
O.find_stored = function (sha, cb) {
	this.connect().hgetall('imgfile:' + sha, function (err, record) {
		cb(err, err || !record || !record.src ? null : record, sha);
	});
};

// cb(err, record|null, upload): upload being {sha, salt, proof}
O.find_upload = function (uploadSha, cb) {
	var self = this;
	this.connect().hgetall('imgup:' + uploadSha, function (err, upload) {
		if (err || !upload || !upload.sha)
			return cb(err, null);
		self.find_stored(upload.sha, function (err, record) {
			cb(err, record, upload);
		});
	});
};

// store: {sha, upload, salt, proof, fields}, as put together by the upload
// daemon
O.remember_stored = function (store, cb) {
	var m = this.connect().multi();
	m.hmset('imgfile:' + store.sha, store.fields);
	if (store.upload) {
		var upload = {sha: store.sha};
		if (store.salt && store.proof) {
			upload.salt = store.salt;
			upload.proof = store.proof;
		}
		m.hmset('imgup:' + store.upload, upload);
	}
	m.exec(cb);
};

// The numbers of the posts that use the file
O.file_users = function (dir, name, cb) {
	this.connect().smembers(refs_key(dir, name), cb);
};

function refs_key(dir, name) {
	return 'imgrefs:' + dir + '/' + name;
}

// The post numbered `owner` uses the image's files
O.retain_files = function (image, owner, cb) {
	var m = this.connect().multi();
	['src', 'thumb', 'mid'].forEach(function (dir) {
		if (image[dir])
			m.sadd(refs_key(dir, image[dir]), owner);
	});
	m.exec(cb);
};

// The post numbered `owner` no longer uses the file. cb(err, unused): true
// if no post is left that does, and the file can go. Without an owner
// nothing is let go of; it just says whether the file is in use.
O.release_file = function (dir, name, owner, cb) {
	var m = this.connect().multi();
	var key = refs_key(dir, name);
	if (owner)
		m.srem(key, owner);
	m.scard(key);
	m.exec(function (err, rs) {
		if (err)
			return cb(err);
		cb(null, rs[rs.length - 1] == 0);
	});
};

O.record_image_alloc = function (id, alloc, callback) {
	var r = this.connect();
	r.setex('image:' + id, IMG_EXPIRY, JSON.stringify(alloc), callback);
};

O.obtain_image_alloc = function (id, callback) {
	var m = this.connect().multi();
	var key = 'image:' + id;
	m.get(key);
	m.setnx('lock:' + key, '1');
	m.expire('lock:' + key, IMG_EXPIRY);
	m.exec(function (err, rs) {
		if (err)
			return callback(err);
		if (rs[1] != 1)
			return callback(Muggle("Image in use."));
		if (!rs[0])
			return callback(Muggle("Image lost."));
		var alloc = JSON.parse(rs[0]);
		alloc.id = id;
		callback(null, alloc);
	});
};

exports.is_standalone = function () { return STANDALONE; };

O.commit_image_alloc = function (alloc, cb) {
	// We should already hold the lock at this point.
	var key = 'image:' + alloc.id;
	var m = this.connect().multi();
	m.del(key);
	m.del('lock:' + key);
	m.exec(cb);
};

O.client_message = function (client_id, msg) {
	this.connect().publish('client:' + client_id, JSON.stringify(msg));
};

O.relay_client_messages = function () {
	var r = redis_client();
	r.psubscribe('client:*');
	var self = this;
	r.once('psubscribe', function () {
		self.emit('relaying');
		r.on('pmessage', function (pat, chan, message) {
			var id = parseInt(chan.match(/^client:(\d+)$/)[1], 10);
			self.emit('message', id, JSON.parse(message));
		});
	});
};
