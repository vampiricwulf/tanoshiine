/*
 * Deletes the original images (and "sharp" thumbnails) of archived posts,
 * leaving just one thumbnail each, stored in the 'vint' directory.
 * THIS CAN NOT BE UNDONE.
 *
 *   node upkeep/clean.js             do it
 *   node upkeep/clean.js --dry-run   only report what would be done
 *
 * Meant to be run from cron. It writes a summary when done; send its output
 * to a log file to keep that:
 *
 *   5 6 * * 0,3 node ~/doushio/upkeep/clean.js >> ~/clean.log 2>&1
 */

var path = require('path');

// The media directories of imager/config.js are relative to the board's root.
// cron starts us in the home directory, where they would all come up empty:
// every image "does not exist", and nothing gets done, without a word.
process.chdir(path.join(__dirname, '..'));

var crypto = require('crypto'),
    db = require('../db'),
    etc = require('../etc'),
    fs = require('fs'),
    imager = require('../imager'),
    tail = require('../tail'),
    winston = require('winston');

var DRY_RUN = process.argv.indexOf('--dry-run') >= 0;

function Recycler() {
	this.tag = 'archive';
	this.y = new db.Yakusoku(this.tag, db.UPKEEP_IDENT);
	this.stats = {threads: 0, missing: 0, immortal: 0, posts: 0,
		recycled: 0, skipped: 0, failed: 0, deleted: 0, bytes: 0};
}

var R = Recycler.prototype;

// cb(err, changed). Problems with one post are logged and counted, but must
// not stop the run: it would stop at the same post every time from then on.
R.recycle_post = function (post, cb) {
	var stats = this.stats;
	stats.posts++;
	if (!post.image || !post.image.src || post.hideimg)
		return cb(null, false);
	var r = this.y.connect();
	var image = post.image;
	// What is kept: the thumbnail, or the image itself if it never got one
	var keep = imager.media_path('src', image.src);
	var toDelete = [];
	if (image.thumb) {
		toDelete.push(keep);
		keep = imager.media_path('thumb', image.thumb);
	}
	if (image.mid)
		toDelete.push(imager.media_path('mid', image.mid));

	function skip(why, err) {
		stats[err ? 'failed' : 'skipped']++;
		winston[err ? 'error' : 'warn'](post.num + ': ' + why
				+ (err ? ': ' + (err.message || err) : ''));
		cb(null, false);
	}

	MD5_file(keep, function (err, MD5) {
		if (err) {
			return err.code == 'ENOENT' ? skip(keep + " doesn't exist")
				: skip('reading ' + keep, err);
		}
		var dest = MD5 + path.extname(keep);
		var dest_path = imager.media_path('vint', dest);
		var freed = file_sizes(toDelete);
		if (DRY_RUN) {
			stats.recycled++;
			stats.deleted += freed.count;
			stats.bytes += freed.bytes;
			return cb(null, false);
		}
		// Does not overwrite. If the very same thumbnail is in the archive
		// already, ours stays where it is and is deleted further down.
		etc.movex(keep, dest_path, function (err) {
			if (err)
				return skip('moving ' + keep, err);
			var m = r.multi();
			var key = post.op ? 'post:' + post.num
					: 'thread:' + post.num;
			m.hdel(key, 'src');
			m.hdel(key, 'thumb');
			m.hdel(key, 'mid');
			m.hset(key, 'vint', dest);
			m.exec(function (err) {
				if (err) {
					// move it back
					etc.movex(dest_path, keep, function (e) {
						if (e)
							winston.error(e);
						skip('updating ' + key, err);
					});
					return;
				}
				// Only there still if an identical one was archived before
				if (fs.existsSync(keep))
					toDelete.push(keep);
				toDelete.forEach(function (victim) {
					fs.unlink(victim, function (err) {
						if (err && err.code != 'ENOENT')
							winston.error(err);
					});
				});
				stats.recycled++;
				stats.deleted += freed.count;
				stats.bytes += freed.bytes;
				cb(null, true);
			});
		});
	});
};

function file_sizes(files) {
	var total = {count: 0, bytes: 0};
	files.forEach(function (file) {
		try {
			total.bytes += fs.statSync(file).size;
			total.count++;
		}
		catch (e) {}
	});
	return total;
}

R.recycle_thread = function (op, cb) {
	op = parseInt(op, 10);
	var self = this, stats = this.stats;
	var reader = new db.Reader(this.y);
	var done = false;
	function finish(err) {
		if (done)
			return;
		done = true;
		if (err) {
			stats.failed++;
			winston.error('Thread ' + op + ': ' + (err.message || err));
		}
		cb(null);
	}
	reader.on('error', finish);
	reader.on('nomatch', function () {
		stats.missing++;
		finish();
	});
	reader.on('thread', function (thread) {
		if (thread.immortal) {
			stats.immortal++;
			return finish();
		}
		stats.threads++;
		// grrr, ought to stream
		var posts = [thread];
		reader.on('post', function (post) {
			posts.push(post);
		});
		reader.on('endthread', function () {
			var changed = false;
			tail.fE(posts, function (post, next) {
				self.recycle_post(post, function (err, did) {
					changed = changed || did;
					next(err);
				});
			}, function (err) {
				if (!changed)
					return finish(err);
				// Browsers revalidate their copy of the page against this
				// counter, and theirs still links to what was just deleted
				self.y.connect().hincrby('thread:' + op, 'hctr', 1,
						function () {
					finish(err);
				});
			});
		});
	});
	reader.get_thread(this.tag, op, {});
};

R.recycle_archive = function (cb) {
	var key = 'tag:' + this.tag.length + ':' + this.tag;
	var r = this.y.connect();
	var do_thread = this.recycle_thread.bind(this);
	r.zrange(key + ':threads', 0, -1, function (err, threads) {
		if (err)
			return cb(err);
		tail.fE(threads, do_thread, cb);
	});
};

function MD5_file(path, callback) {
	var stream = fs.createReadStream(path);
	var hash = crypto.createHash('md5');
	stream.once('error', function (err) {
		stream.destroy();
		callback(err);
	});
	stream.on('data', function (buf) {
		hash.update(buf);
	});
	stream.on('end', function () {
		stream.destroy();
		callback(null, imager.squish_MD5(hash.digest()));
	});
}

if (require.main === module) {
	var recycler = new Recycler;
	var started = Date.now();
	recycler.recycle_archive(function (err) {
		var s = recycler.stats;
		console.log(new Date().toISOString() + ' clean.js'
			+ (DRY_RUN ? ' (dry run, nothing was touched)' : '') + ': '
			+ s.threads + ' archived threads, ' + s.posts + ' posts; '
			+ s.recycled + ' images ' + (DRY_RUN ? 'to recycle' : 'recycled')
			+ ', ' + s.deleted + ' files ' + (DRY_RUN ? 'to delete' : 'deleted')
			+ ' (' + (s.bytes / 1073741824).toFixed(2) + ' GB); '
			+ s.skipped + ' skipped, ' + s.failed + ' failed, '
			+ s.missing + ' threads gone, ' + s.immortal + ' immortal; '
			+ Math.round((Date.now() - started) / 1000) + 's');
		if (err)
			winston.error(err);
		recycler.y.disconnect();
		process.exit(err ? 1 : 0);
	});
}
