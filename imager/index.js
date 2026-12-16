var _ = require('underscore'),
    async = require('async'),
    config = require('./config'),
    child_process = require('child_process'),
    db = require('./db'),
    etc = require('../etc'),
    fs = require('fs'),
    hooks = require('../hooks'),
    path = require('path'),
    winston = require('winston');

exports.Onegai = db.Onegai;
exports.config = config;

var image_attrs = ('src thumb ext dims size MD5 SHA1 hash imgnm spoiler vint'
		+ ' apng anim mid audio length artist title').split(' ');
exports.image_attrs = image_attrs;

exports.send_dead_image = function (kind, filename, resp) {
	filename = dead_path(kind, filename);
	var stream = fs.createReadStream(filename);
	stream.once('error', function (err) {
		if (err.code == 'ENOENT') {
			resp.writeHead(404);
			resp.end('Image not found');
		}
		else {
			winston.error(err);
			resp.end();
		}
	});
	stream.once('open', function () {
		var h = {
			'Cache-Control': 'no-cache, no-store',
			'Expires': 'Thu, 01 Jan 1970 00:00:00 GMT',
		};
		try {
			h['Content-Type'] = require('mime').lookup(filename);
		} catch (e) {}
		resp.writeHead(200, h);
		stream.pipe(resp);
	});
};

hooks.hook_sync('extractPost', function (post) {
	if (!is_image(post))
		return;
	var image = {};
	image_attrs.forEach(function (key) {
		if (key in post) {
			image[key] = post[key];
			delete post[key];
		}
	});
	if (image.dims.split)
		image.dims = image.dims.split(',').map(parse_number);
	image.size = parse_number(image.size);
	delete image.hash;
	post.image = image;
});

function parse_number(n) {
	return parseInt(n, 10);
}

hooks.hook_sync('inlinePost', function (info) {
	var post = info.dest, image = info.src.image;
	if (!image)
		return;
	image_attrs.forEach(function (key) {
		if (key in image)
			post[key] = image[key];
	});
});

function publish(alloc, cb) {
	var mvs = [];
	for (var kind in alloc.tmps) {
		var src = media_path('tmp', alloc.tmps[kind]);

		var destDir = kind;
		var destKey = kind;
		var dest = media_path(destDir, alloc.image[destKey]);

		mvs.push(etc.cpx.bind(etc, src, dest));
	}
	async.parallel(mvs, cb);
}

function validate_alloc(alloc) {
	if (!alloc || !alloc.image || !alloc.tmps)
		return;
	for (var dir in alloc.tmps) {
		var fnm = alloc.tmps[dir];
		if (!/^[\w_]+$/.test(fnm)) {
			winston.warn("Suspicious filename: "
					+ JSON.stringify(fnm));
			return;
		}
	}
	return true;
}


// The post numbered `owner` stops using the file. cb(err, unused): whether
// no post uses it any more.
function release_file(dir, name, owner, cb) {
	var onegai = new db.Onegai;
	onegai.release_file(dir, name, owner, function (err, unused) {
		onegai.disconnect();
		cb(err, unused);
	});
}
exports.release_file = release_file;

// cb(err, numbers of the posts using the file)
exports.file_users = function (dir, name, cb) {
	var onegai = new db.Onegai;
	onegai.file_users(dir, name, function (err, users) {
		onegai.disconnect();
		cb(err, users || []);
	});
};

// A post's image goes to the graveyard. Files other posts still use stay
// where they are, and the graveyard gets a copy.
// info: {num, src, thumb, mid}
hooks.hook("buryImage", function (info, callback) {
	if (!info.src)
		return callback(null);
	/* Just in case */
	var m = /^\d+\w*\.\w+$/;
	var files = [];
	var bad = ['src', 'thumb', 'mid'].some(function (dir) {
		if (!info[dir])
			return false;
		files.push({dir: dir, name: info[dir]});
		return !info[dir].match(m);
	});
	if (bad)
		return callback(etc.Muggle('Invalid image.'));
	async.each(files, function (file, cb) {
		release_file(file.dir, file.name, info.num, function (err, unused) {
			if (err)
				return cb(err);
			var live = media_path(file.dir, file.name);
			var dead = dead_path(file.dir, file.name);
			if (!unused)
				return etc.cpx(live, dead, cb);
			// Moving does not overwrite either. If the graveyard has a
			// copy from an earlier burial, ours is left behind: remove it.
			etc.movex(live, dead, function (err) {
				if (err)
					return cb(err);
				fs.unlink(live, function (err) {
					cb(err && err.code != 'ENOENT' ? err : null);
				});
			});
		});
	}, callback);
});

// Deletes a post's image files for good, bar those other posts still use.
// image: {num, src, thumb, mid}, num being the post's. Never fails; problems
// are logged.
// callback(null, {files, bytes}): what was actually deleted
exports.discard_image = function (image, callback) {
	var gone = {files: 0, bytes: 0};
	var files = [];
	['src', 'thumb', 'mid'].forEach(function (dir) {
		if (image[dir])
			files.push({dir: dir, name: image[dir]});
	});
	async.each(files, function (file, cb) {
		release_file(file.dir, file.name, image.num, function (err, unused) {
			if (err || !unused) {
				if (err)
					winston.error(err);
				return cb(null);
			}
			var victim = media_path(file.dir, file.name);
			fs.stat(victim, function (err, stat) {
				fs.unlink(victim, function (err) {
					if (err && err.code != 'ENOENT')
						winston.error(err);
					else if (!err) {
						gone.files++;
						gone.bytes += stat ? stat.size : 0;
					}
					cb(null);
				});
			});
		});
	}, function () {
		if (callback)
			callback(null, gone);
	});
};

function is_image(image) {
	return image && (image.src || image.vint);
}

function media_path(dir, filename) {
	return path.join(config.MEDIA_DIRS[dir], filename);
}
exports.media_path = media_path;

function dead_path(dir, filename) {
	return path.join(config.MEDIA_DIRS.dead, dir, filename);
}

function make_dir(base, key, cb) {
	var dir = base ? path.join(base, key) : config.MEDIA_DIRS[key];
	etc.checked_mkdir(dir, cb);
}
exports._make_media_dir = make_dir;

exports.make_media_dirs = function (cb) {
	var keys = ['src', 'thumb', 'vint', 'dead'];
	if (!is_standalone())
		keys.push('tmp');
	if (config.EXTRA_MID_THUMBNAILS)
		keys.push('mid');
	async.forEach(keys, make_dir.bind(null, null), function (err) {
		if (err)
			return cb(err);
		var dead = config.MEDIA_DIRS.dead;
		var keys = ['src', 'thumb'];
		if (config.EXTRA_MID_THUMBNAILS)
			keys.push('mid');
		async.forEach(keys, make_dir.bind(null, dead), cb);
	});
};

exports.serve_image = function (req, resp) {
	var m = /^\/(src|thumb|mid|vint)(\/\d+\.\w+)$/.exec(req.url);
	if (!m)
		return false;
	var root = config.MEDIA_DIRS[m[1]];
	if (!root)
		return false;
	require('send')(req, m[2], {root: root}).pipe(resp);
	return true;
};

exports.squish_MD5 = function (hash) {
	if (typeof hash == 'string')
		hash = new Buffer(hash, 'hex');
	return hash.toString('base64').replace(/\//g, '_').replace(/=*$/, '');
};

exports.obtain_image_alloc = function (id, cb) {
	var onegai = new db.Onegai;
	onegai.obtain_image_alloc(id, function (err, alloc) {
		onegai.disconnect();
		if (err)
			return cb(err);

		if (validate_alloc(alloc))
			cb(null, alloc);
		else
			cb("Invalid image alloc");
	});
};

// An uploaded image becomes part of the post numbered alloc.owner. Its files
// are marked as used by it before they are put in place: files it shares with other posts must not be
// cleared away in between by one of those being deleted. (Copying does not
// overwrite, so for files already in place it is a no-op, and it puts one
// back that did get cleared away.)
exports.commit_image_alloc = function (alloc, cb) {
	var o = new db.Onegai;
	function done(err) {
		o.disconnect();
		cb(err);
	}
	// Without a post to name, the files are kept for good rather than risked
	var owner = alloc.owner || 'alloc:' + alloc.id;
	function undo(cb) {
		exports.discard_image(_.extend({num: owner}, alloc.image), cb);
	}
	o.retain_files(alloc.image, owner, function (err) {
		if (err)
			return done(err);
		publish(alloc, function (err) {
			if (err) {
				// Not used after all
				return undo(function () {
					done(err);
				});
			}
			check_published(alloc, function (err) {
				if (!err)
					return finish();
				undo(function () {
					done(err);
				});
			});
		});
	});

	function finish() {
		o.commit_image_alloc(alloc, function (err) {
			if (err || !alloc.store)
				return done(err);
			// From here on, identical uploads can share these files
			o.remember_stored(alloc.store, function (err) {
				if (err)
					winston.warn('Stored file index: ' + err);
				done(null);
			});
		});
	}
};

// A post that reuses stored files has only the upload itself to fall back on.
// Should a thumbnail have been cleared away since (its last other post was
// deleted in the seconds between upload and post), better to have the
// poster upload again than to make a post with a broken image.
function check_published(alloc, cb) {
	var image = alloc.image;
	var missing = ['src', 'thumb', 'mid'].filter(function (dir) {
		return image[dir] && !fs.existsSync(media_path(dir, image[dir]));
	});
	cb(missing.length
		? etc.Muggle('Image was lost. Please upload it again.') : null);
}

var is_standalone = exports.is_standalone = db.is_standalone;
