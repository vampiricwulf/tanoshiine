var async = require('async'),
	config = require('./config'),
	crypto = require('crypto'),
	child_process = require('child_process'),
	etc = require('../etc'),
	Muggle = etc.Muggle,
	imagerDb = require('./db'),
	index = require('./'),
	findapng = require('./findapng.node'),
	formats = require('./formats'),
	formidable = require('formidable'),
	fs = require('fs'),
	jobs = require('./jobs'),
	path = require('path'),
	urlParse = require('url').parse,
	util = require('util'),
	winston = require('winston');

var ACCEPTED_EXTS = formats.accepted_exts(config);

function new_upload(req, resp) {
	var upload = new ImageUpload;
	upload.handle_request(req, resp);
}
exports.new_upload = new_upload;

function get_thumb_specs(image, pinky, scale) {
	var w = image.dims[0], h = image.dims[1];
	var bound = config[pinky ? 'PINKY_DIMENSIONS' : 'THUMB_DIMENSIONS'];
	var r = Math.max(w / bound[0], h / bound[1], 1);
	var dims = [Math.round(w/r) * scale, Math.round(h/r) * scale];
	var specs = {bound: bound, dims: dims, format: 'jpg', rotated: image.rotated};
	// Note: WebMs pretend to be PNGs at this step,
	//       but those don't need transparent backgrounds.
	//       (well... WebMs *can* have alpha channels...)
	if (config.PNG_THUMBS && !(image.ext == '.jpg' || image.ext == '.jpeg')) {
		specs.format = 'png';
		specs.quality = config.PNG_THUMB_QUALITY;
	}
	else if (pinky) {
		specs.bg = '#282a2e';
		specs.quality = config.PINKY_QUALITY;
	}
	else {
		specs.bg = '#1d1f21';
		specs.quality = config.THUMB_QUALITY;
	}
	return specs;
}

var ImageUpload = function (client_id) {
	this.db = new imagerDb.Onegai;
	this.client_id = client_id;
};

var IU = ImageUpload.prototype;

var validFields = ['spoiler', 'op'];

IU.status = function (msg) {
	this.client_call('status', msg);
};

IU.client_call = function (t, msg) {
	this.db.client_message(this.client_id, {t: t, arg: msg});
};

IU.respond = function (code, msg) {
	if (!this.resp)
		return;
	this.resp.writeHead(code, {
		'Content-Type': 'text/html; charset=UTF-8',
		'Access-Control-Allow-Origin': config.MAIN_SERVER_ORIGIN,
	});
	this.resp.end('<!doctype html><title>Upload result</title>\n'
		+ 'This is a legitimate imager response.\n'
		+ '<script>\nparent.postMessage(' + JSON.stringify(msg)
		+ ', ' + JSON.stringify(config.MAIN_SERVER_ORIGIN) + ');\n'
		+ '</script>\n');
	this.resp = null;
};

IU.handle_request = function (req, resp) {
	if (req.method.toLowerCase() != 'post') {
		resp.writeHead(405, {Allow: 'POST'});
		resp.end();
		return;
	}
	this.resp = resp;
	var query = req.query || urlParse(req.url, true).query;
	this.client_id = parseInt(query.id, 10);
	if (!this.client_id || this.client_id < 1) {
		this.respond(400, "Bad client ID.");
		return;
	}

	var len = parseInt(req.headers['content-length'], 10);
	if (len > 0 && len > config.IMAGE_FILESIZE_MAX + (20*1024))
		return this.failure(Muggle('File is too large.'));

	var form = new formidable.IncomingForm();
	form.uploadDir = config.MEDIA_DIRS.tmp;
	form.maxFieldsSize = 50 * 1024;
	form.hash = 'md5';
	form.onPart = function (part) {
		if (part.filename && part.name == 'image')
			form.handlePart(part);
		else if (!part.filename && validFields.indexOf(part.name) >= 0)
			form.handlePart(part);
	};
	var self = this;
	form.once('error', function (err) {
		self.failure(Muggle('Upload request problem.', err));
	});
	form.once('aborted', function (err) {
		self.failure(Muggle('Upload was aborted.', err));
	});
	this.lastProgress = 0;
	form.on('progress', this.upload_progress_status.bind(this));

	try {
		form.parse(req, this.parse_form.bind(this));
	}
	catch (err) {
		self.failure(err);
	}
};

IU.upload_progress_status = function (received, total) {
	var percent = Math.floor(100 * received / total);
	var increment = (total > (512 * 1024)) ? 10 : 25;
	var quantized = Math.floor(percent / increment) * increment;
	if (quantized > this.lastProgress) {
		this.status(percent + '% received...');
		this.lastProgress = quantized;
	}
};

IU.parse_form = function (err, fields, files) {
	if (err)
		return this.failure(Muggle('Invalid upload.', err));
	if (!files.image)
		return this.failure(Muggle('No image.'));
	this.image = files.image;
	this.pinky = !!parseInt(fields.op, 10);

	var spoiler = parseInt(fields.spoiler, 10);
	if (spoiler) {
		if (config.SPOILER_IMAGES.indexOf(spoiler) < 0)
			return this.failure(Muggle('Bad spoiler.'));
		this.image.spoiler = spoiler;
	}

	this.image.MD5 = index.squish_MD5(this.image.hash);
	this.image.hash = null;

	var self = this;
	this.db.track_temporary(this.image.path, function (err) {
		if (err)
			winston.warn("Temp tracking error: " + err);
		self.process();
	});
};

IU.process = function () {
	if (this.failed)
		return;
	var image = this.image;
	var filename = image.filename || image.name || '';
	var uploadExt = formats.normalize_ext(path.extname(filename));
	if (ACCEPTED_EXTS.indexOf(uploadExt) < 0)
		return this.failure(Muggle('Invalid image format.'));
	image.imgnm = filename.substr(0, 256);

	this.status('Verifying...');
	// The extension only gates what may be uploaded at all. What the file
	// actually is gets decided by its contents.
	var self = this;
	formats.sniff_file(image.path, function (err, type) {
		if (err)
			return self.failure(Muggle('Upload went missing.', err));
		// SVG has no magic number to go by
		if (!type && uploadExt == '.svg')
			type = 'svg';
		if (!type) {
			if (!config.WEBM && !config.AUDIOFILES)
				return self.failure(Muggle('Invalid image format.'));
			return jobs.schedule(new MediaJob(image.path, uploadExt),
					self.verify_media.bind(self));
		}
		var spec = formats.IMAGES[type];
		if (!spec)
			return self.failure(Muggle('Unsupported file type.'));
		if (spec.flag && !config[spec.flag]) {
			return self.failure(Muggle(spec.name
					+ ' uploads are not enabled.'));
		}
		image.ext = spec.ext;
		image.can_animate = !!spec.animated;
		self.verify_image();
	});
};

// Input options that keep ffmpeg and ffprobe to the formats we accept
var inputGuard = formats.FFMPEG_INPUT_GUARD;

var FFMPEG_OPTS = {
	env: Object.assign({}, process.env, {AV_LOG_FORCE_NOCOLOR: '1'}),
	maxBuffer: 4 * 1024 * 1024,
	// Stay within the job timeout, so no orphans are left running
	timeout: 25 * 1000,
};

function ffmpeg_args(/* argument lists */) {
	return Array.prototype.concat.apply(
			['-hide_banner', '-loglevel', 'error', '-nostdin'],
			arguments);
}

/*
 * Inspects an audio or video upload with ffprobe, validates the container
 * and its codecs and produces a still image to thumbnail. Finishes with
 * the formats.classify() result extended by
 *   still_path: PNG to pass off as the image for thumbnailing
 *   hash: (audio only) duplicate detection hash of the content
 */
function MediaJob(src, uploadExt) {
	jobs.Job.call(this);
	this.src = src;
	this.uploadExt = uploadExt;
}
util.inherits(MediaJob, jobs.Job);

MediaJob.prototype.describe_job = function () {
	return "FFmpeg inspection of " + this.src;
};

MediaJob.prototype.perform_job = function () {
	var self = this;
	var args = ['-v', 'error'].concat(inputGuard,
			['-print_format', 'json', '-show_format', '-show_streams',
			this.src]);
	child_process.execFile(ffprobeBin, args, FFMPEG_OPTS,
				function (err, stdout, stderr) {
		var probe;
		if (!err) {
			try {
				probe = JSON.parse(stdout);
			}
			catch (e) {
				err = e;
			}
		}
		if (err) {
			return self.finish_job(Muggle(
				'Invalid or unsupported file.', stderr || err));
		}
		var info = formats.classify(probe, self.uploadExt, config);
		if (info.error)
			return self.finish_job(Muggle(info.error));
		self.info = info;
		self.dest = index.media_path('tmp', 'still_' + etc.random_id());
		if (info.kind == 'video')
			self.video_still(info.duration < 8 ? 0 : 5);
		else
			self.audio_hash();
	});
};

// Removes any partial still and fails the job
MediaJob.prototype.abort = function (msg, reason) {
	var self = this;
	fs.unlink(this.dest, function () {
		self.finish_job(Muggle(msg, reason));
	});
};

MediaJob.prototype.succeed = function () {
	this.info.still_path = this.dest;
	this.finish_job(null, this.info);
};

// ffmpeg's exit code and log are not reliable indicators of success (seeking
// past the end "succeeds" without writing anything), so go by the output.
MediaJob.prototype.check_still = function (callback) {
	fs.stat(this.dest, function (err, stat) {
		callback(!err && stat.size > 0);
	});
};

MediaJob.prototype.video_still = function (seek) {
	var self = this;
	// The decoder is left for ffmpeg to pick according to the stream
	var args = ffmpeg_args(inputGuard, ['-ss', String(seek),
			'-i', this.src, '-map', '0:' + this.info.video_index,
			'-frames:v', '1', '-f', 'image2', '-update', '1',
			'-c:v', 'png', '-y', this.dest]);
	child_process.execFile(ffmpegBin, args, FFMPEG_OPTS,
				function (err, stdout, stderr) {
		self.check_still(function (ok) {
			if (ok)
				return self.succeed();
			// The stream may be shorter than the container claims
			if (seek > 0)
				return self.video_still(0);
			winston.warn('ffmpeg still failure: '
					+ String(stderr || err).slice(0, 500));
			self.abort('Unable to decode video.', stderr || err);
		});
	});
};

// Spectrograms and placeholder images say nothing reliable about what a
// sound is, so audio is deduplicated by a digest of its decoded samples.
// This survives tag edits and remuxing, though not re-encoding.
MediaJob.prototype.audio_hash = function () {
	var self = this;
	var args = ffmpeg_args(inputGuard, ['-i', this.src,
			'-map', '0:' + this.info.audio_index,
			// The md5 muxer, as builds before FFmpeg 3.1 lack the hash one
			'-f', 'md5', '-hash', 'sha256', '-']);
	child_process.execFile(ffmpegBin, args, FFMPEG_OPTS,
				function (err, stdout, stderr) {
		var m = !err && /^SHA256=([0-9a-f]{64})\s*$/im.exec(stdout);
		if (!m)
			return self.abort('Unable to decode audio.', stderr || err);
		self.info.hash = hex_to_hash(m[1]);
		self.audio_still();
	});
};

MediaJob.prototype.audio_still = function () {
	var self = this;
	var total = this.info.duration;
	// Too short for a meaningful spectrum
	if (!(total > 10)) {
		if (!config.AUDIOFILE_IMAGE) {
			winston.warn('Missing AUDIOFILE_IMAGE.');
			return this.abort('Failure serverside.',
					'Missing AUDIOFILE_IMAGE.');
		}
		return fs.copyFile(config.AUDIOFILE_IMAGE, this.dest,
					function (err) {
			if (err) {
				winston.warn('Error copying AUDIOFILE_IMAGE: ' + err);
				return self.abort('Failure serverside.', err);
			}
			self.succeed();
		});
	}
	var half = Math.floor(total / 2);
	var seek = half <= 10 ? Math.floor(total - total / 10) : half;
	var args = ffmpeg_args(inputGuard, ['-i', this.src,
			'-filter_complex', '[0:' + this.info.audio_index + ']'
				+ 'showspectrum=mode=separate:color=intensity'
				+ ':slide=1:scale=cbrt[v]',
			'-map', '[v]', '-ss', String(seek),
			'-frames:v', '1', '-f', 'image2', '-update', '1',
			'-c:v', 'png', '-y', this.dest]);
	child_process.execFile(ffmpegBin, args, FFMPEG_OPTS,
				function (err, stdout, stderr) {
		self.check_still(function (ok) {
			if (ok)
				return self.succeed();
			winston.warn('ffmpeg spectrum failure: '
					+ String(stderr || err).slice(0, 500));
			self.abort('Unable to decode audio.', stderr || err);
		});
	});
};

IU.verify_media = function (err, info) {
	if (err)
		return this.failure(err);
	var self = this;
	this.db.track_temporary(info.still_path, function (err) {
		if (err)
			winston.warn("Tracking error: " + err);
		// pretend it's a PNG for the next steps
		var image = self.image;
		image.video = image.path;
		image.path = info.still_path;
		image.ext = '.png';
		image.media_ext = info.ext;
		image.media_kind = info.kind;
		if (info.kind == 'video' && info.has_audio)
			image.audio = true;
		if (info.length)
			image.length = info.length;
		if (info.title)
			image.title = info.title;
		if (info.artist)
			image.artist = info.artist;
		if (info.hash)
			image.content_hash = info.hash;
		self.verify_image();
	});
};

IU.verify_image = function () {
	var image = this.image;
	this.tagged_path = image.ext.replace('.', '') + ':' + image.path;
	var checks = {
		// Get more accurate filesize. Formidable passes the gzipped one
		stat: fs.stat.bind(fs, image.video || image.path),
		dims: identify.bind(null, this.tagged_path),
	};
	if (image.ext == '.png' && !image.video)
		checks.apng = detect_apng.bind(null, image.path);
	if (image.can_animate && !image.video)
		checks.frames = frame_count.bind(null, this.tagged_path);

	var self = this;
	async.parallel(checks, function (err, rs) {
		if (err) {
			return self.failure(err instanceof Muggle ? err
					: Muggle('Bad image.', err));
		}
		image.size = rs.stat.size;
		image.dims = [rs.dims.width, rs.dims.height];
		if (rs.apng)
			image.apng = 1;
		// Lets clients play it in place of the still thumbnail
		if (rs.apng || rs.frames > 1)
			image.anim = 1;
		self.verified();
	});
};

function detect_apng(path, cb) {
	var stream = fs.createReadStream(path);
	var detector = new findapng.apngDetector();
	var done = false;
	function finish(err, isAPNG) {
		if (done)
			return;
		done = true;
		stream.destroy();
		cb(err, isAPNG);
	}
	stream.once('error', finish);
	stream.on('data', function (data) {
		// 0: undecided so far, 1: APNG, 2: plain PNG
		var result = detector.Detect(data);
		if (result)
			finish(null, result === 1);
	});
	stream.once('end', function () {
		finish(null, false);
	});
}

IU.verified = function () {
	if (this.failed)
		return;
	var image = this.image;
	var desc = {video: 'Video', audio: 'Audio'}[image.media_kind] || 'Image';
	var w = image.dims[0], h = image.dims[1];
	if (!w || !h)
		return this.failure(Muggle('Bad image dimensions.'));
	if (config.IMAGE_PIXELS_MAX && w * h > config.IMAGE_PIXELS_MAX)
		return this.failure(Muggle('Way too many pixels.'));
	if (w > config.IMAGE_WIDTH_MAX && h > config.IMAGE_HEIGHT_MAX)
		return this.failure(Muggle(desc+' is too wide and too tall.'));
	if (w > config.IMAGE_WIDTH_MAX)
		return this.failure(Muggle(desc+' is too wide.'));
	if (h > config.IMAGE_HEIGHT_MAX)
		return this.failure(Muggle(desc+' is too tall.'));

	var self = this;
	this.dedup_hash(function (err, hash) {
		if (err)
			return self.failure(err);
		image.hash = hash;
		self.db.check_duplicate(hash, function (err) {
			if (err)
				return self.failure(err);
			self.exifdel();
		});
	});
};

// Hash for duplicate detection. Perceptual wherever there is a picture
// that represents the content, exact otherwise.
IU.dedup_hash = function (callback) {
	var image = this.image;
	if (image.content_hash)
		return callback(null, image.content_hash);
	perceptual_hash(this.tagged_path, image, function (err, hash) {
		if (err)
			return callback(err);
		// A blank still (fade-in, black intro) would make unrelated videos
		// "duplicates" of each other. Tell those apart by file contents.
		if (image.video && is_flat_hash(hash))
			return file_hash(image.video, callback);
		callback(null, hash);
	});
};

// Hashes are 256 bits as unpadded base64, to suit imager/compare.cpp
function hex_to_hash(hex) {
	return Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '');
}

function is_flat_hash(hash) {
	var buf = Buffer.from(hash, 'base64');
	var set = 0;
	for (var i = 0; i < buf.length; i++)
		for (var b = buf[i]; b; b >>= 1)
			set += b & 1;
	return set <= 4 || set >= buf.length * 8 - 4;
}

function file_hash(file, callback) {
	var sum = crypto.createHash('sha256');
	var stream = fs.createReadStream(file);
	stream.on('data', function (d) {
		sum.update(d);
	});
	stream.once('error', function (err) {
		callback(Muggle('Hashing error.', err));
	});
	stream.once('end', function () {
		callback(null, hex_to_hash(sum.digest('hex')));
	});
}

IU.fill_in_specs = function (specs, kind) {
	specs.src = this.tagged_path;
	specs.ext = this.image.ext;
	specs.dest = this.image.path + '_' + kind;
	this.image[kind + '_path'] = specs.dest;
};

IU.exifdel = function () {
	var image = this.image, self = this;
	if (image.video || image.ext == '.svg' || !config.DEL_EXIF)
		return self.sha1();
	function fail(err, stderr) {
		// Usually an exiftool too old to write the format in question
		winston.warn('Exiftool failure on ' + image.ext + ': '
				+ String(stderr || err).trim());
		self.failure(Muggle('Unable to strip metadata from this file.'));
	}
	// Drop everything but the orientation, which thumbnailing relies on.
	// -m: a bare JPEG XL codestream has to be wrapped in a container to be
	//     written, which exiftool considers a (minor) error.
	// -overwrite_original: otherwise the unstripped file is left behind in
	//     the tmp directory as a backup.
	child_process.execFile(exiftoolBin, ['-m', '-overwrite_original',
			'-all=', '-tagsFromFile', '@', '-Orientation', image.path],
			function (err, stdout, stderr) {
		if (err)
			return fail(err, stderr);
		child_process.execFile(exiftoolBin, ['-Orientation', image.path],
				function (err, stdout, stderr) {
			if (err)
				return fail(err, stderr);
			var match = stdout.match(/rotate (\d+)/i);
			var degrees = match ? match[1] : "0";
			if (degrees === "90" || degrees === "270") {
				image.dims = image.dims.reverse();
				image.rotated = true;
			}
			self.sha1();
		});
	});
};

IU.sha1 = function(){
	// Of the upload itself, not of a video's still
	var f = fs.createReadStream(this.image.video || this.image.path);
	var sha1sum = crypto.createHash('sha1');
	var self = this;
	f.on('data', function(d){
		sha1sum.update(d);
	});
	f.on('error', function(err){
		self.failure(Muggle('SHA1 hashing error: ' + err));
	});
	f.on('end', function(){
		self.image.SHA1 = sha1sum.digest('hex');
		self.deduped();
	});
};

IU.deduped = function () {
	if (this.failed)
		return;
	var image = this.image;
	var specs = get_thumb_specs(image, this.pinky, 1);
	var w = image.dims[0], h = image.dims[1];

	/* Determine whether we really need a thumbnail */
	if (image.size < 30*1024
			&& ['.jpg', '.png'].indexOf(image.ext) >= 0
			&& !image.apng && !image.video
			&& w <= specs.dims[0] && h <= specs.dims[1]) {
		return this.got_nails();
	}
	this.fill_in_specs(specs, 'thumb');
	var self = this;
	image.dims = [w, h].concat(specs.dims);
	this.status('Thumbnailing...');
	self.resize_and_track(specs, function (err) {
		if (err)
			return self.failure(err);

		if (config.EXTRA_MID_THUMBNAILS)
			self.middle_nail();
		else
			self.got_nails();
	});
};

IU.middle_nail = function () {
	if (this.failed)
		return;

	var specs = get_thumb_specs(this.image, this.pinky, 2);
	this.fill_in_specs(specs, 'mid');

	var self = this;
	this.resize_and_track(specs, function (err) {
		if (err)
			self.failure(err);
		self.got_nails();
	});
};

IU.got_nails = function () {
	if (this.failed)
		return;

	var image = this.image;
	if (image.video) {
		// stop pretending this is just a still image
		image.path = image.video;
		image.ext = image.media_ext;
		delete image.video;
	}

	var time = Date.now();
	image.src = time + image.ext;
	var base = path.basename;
	var tmps = {src: base(image.path)};

	if (image.thumb_path) {
		image.thumb = time + '.jpg';
		tmps.thumb = base(image.thumb_path);
	}
	if (image.mid_path) {
		image.mid = time + '.jpg';
		tmps.mid = base(image.mid_path);
	}

	this.record_image(tmps);
};


// Look up binary paths
var identifyBin, convertBin, exiftoolBin, ffmpegBin, ffprobeBin, pngquantBin;
etc.which('identify', function (bin) { identifyBin = bin; });
etc.which('convert', function (bin) { convertBin = bin; });
if (config.DEL_EXIF)
	etc.which('exiftool', function (bin) { exiftoolBin = bin; });
if (config.WEBM || config.AUDIOFILES) {
	etc.which('ffmpeg', function (bin) {
		ffmpegBin = bin;
		// Additionally confine ffmpeg to local files, where it knows how
		// to (FFmpeg 3.0+). Older builds reject the option outright.
		child_process.execFile(bin, ['-hide_banner', '-h', 'full'],
				{maxBuffer: 16 * 1024 * 1024}, function (err, stdout) {
			if (/-protocol_whitelist\b/.test(stdout)) {
				inputGuard = ['-protocol_whitelist', 'file']
						.concat(inputGuard);
			}
		});
	});
	etc.which('ffprobe', function (bin) { ffprobeBin = bin; });
}
if (config.PNG_THUMBS)
	etc.which('pngquant', function (bin) { pngquantBin = bin; });

function identify(taggedName, callback) {
	var m = taggedName.match(/^(\w{3,4}):/);
	var args = ['-format', '%Wx%H', taggedName + '[0]'];
	child_process.execFile(identifyBin, args, function (err,stdout,stderr){
		if (err) {
			var msg = "Bad image.";
			if (stderr.match(/no such file/i))
				msg = "Image went missing.";
			else if (stderr.match(/improper image header/i)) {
				var kind = m && m[1];
				kind = kind ? 'a ' + kind.toUpperCase()
						: 'an image';
				msg = 'File is not ' + kind + '.';
			}
			else if (stderr.match(/no decode delegate/i))
				msg = "Unsupported file type.";
			return callback(Muggle(msg, stderr));
		}

		var line = stdout.trim();
		var m = line.match(/(\d+)x(\d+)/);
		if (!m)
			callback(Muggle("Couldn't read image dimensions."));
		else
			callback(null, {width: parseInt(m[1], 10),
					height: parseInt(m[2], 10)});
	});
}

// Number of frames in an image. Never fails; an image we can not count the
// frames of is simply treated as a still.
function frame_count(taggedName, callback) {
	var args = ['-ping', '-format', '%n\n', taggedName];
	child_process.execFile(identifyBin, args, function (err, stdout) {
		var n = err ? 1 : parseInt(stdout, 10);
		callback(null, n > 0 ? n : 1);
	});
}

function ConvertJob(args, src) {
	jobs.Job.call(this);
	this.args = args;
	this.src = src;
}
util.inherits(ConvertJob, jobs.Job);

ConvertJob.prototype.perform_job = function () {
	var self = this;
	child_process.execFile(convertBin, this.args,
				function (err, stdout, stderr) {
		self.finish_job(err ? (stderr || err) : null);
	});
};

ConvertJob.prototype.describe_job = function () {
	return "ImageMagick conversion of " + this.src;
};

function convert(args, src, callback) {
	jobs.schedule(new ConvertJob(args, src), callback);
}

function perceptual_hash(src, image, callback) {
	var tmp = index.media_path('tmp',
			'hash' + etc.random_id() + '.gray');
	var args = [src + '[0]'];
	if (image.dims[0] > 1000 || image.dims[1] > 1000)
		args.push('-sample', '800x800');
	// do you believe in magic?
	args.push('-background', 'white', '-mosaic', '+matte',
			'-scale', '160x160!',
			'-type', 'grayscale',
			'-blur', '2x2',
			'-normalize',
			'-equalize',
			'-scale', '16x16',
			'-threshold', '50%',
			'-depth', '1',
			// Explicitly gray: the ambiguous r: breaks on AVIF with IM 7.
			// Same bytes otherwise, the image being bilevel by now.
			'gray:'+tmp);
	convert(args, src, function(err) {
		if (err)
			return callback(Muggle('Hashing error.', err));
		fs.readFile(tmp, 'base64', function (err,data){
			fs.unlink(tmp, (err) => {
				
			});
			// Last char is always padding (=)
			data = data.slice(0, -1);
			if (err || data.length != 43)
				return callback(Muggle('Hashing problem'));
			callback(null,data);
		});
	});
}

function setup_image_params(o) {
	// only the first time!
	if (o.setup) return;
	o.setup = true;

	o.src += '[0]'; // just the first frame of the animation

	o.dest = o.format + ':' + o.dest;
	o.flatDims = o.dims[0] + 'x' + o.dims[1];
	if(o.rotated){
		o.flatDims = o.dims[1] + 'x' + o.dims[0];
	}
	o.quality += ''; // coerce to string
}

function build_im_args(o) {
	// avoid OOM killer
	var args = ['-limit', 'memory', '32', '-limit', 'map', '64'];
	var dims = o.dims;
	// resample from twice the thumbnail size
	// (avoid sampling from the entirety of enormous 6000x6000 images etc)
	var samp = dims[0]*2 + 'x' + dims[1]*2;
	if (o.ext == '.jpg')
		args.push('-define', 'jpeg:size=' + samp);
	setup_image_params(o);
	args.push(o.src);
	if (o.ext != '.jpg')
		args.push('-sample', samp);
	// gamma-correct yet shitty downsampling
	args.push('-gamma', '0.454545', '-filter', 'box');
	return args;
}

function resize_image(o, callback) {
	var args = build_im_args(o);
	var dims = o.flatDims;
	var dest = o.dest;
	// force new size
	args.push('-resize', dims + '!');
	args.push('-gamma', '2.2');
	// add background
	if (o.bg)
		args.push('-background', o.bg, '-layers', 'mosaic', '+matte');
	// disregard metadata, acquire artifacts
	args.push('-strip');
	if (o.bg)
		args.push('-quality', o.quality);
	args.push('-auto-orient');
	args.push(dest);
	convert(args, o.src, function (err) {
		if (err) {
			winston.warn(err);
			callback(Muggle("Resizing error.", err));
		}
		// Lossify PNG thumbnail
		else if(!o.bg){
			var pqDest = dest.slice(4);
			child_process.execFile(pngquantBin, ['-f', '-o', pqDest, '--quality', o.quality, pqDest],
				function(err, stdout, stderr){
					if (err) {
						winston.warn(err);
						callback(Muggle("Pngquant thumbnailing error: ", err));
					} else
						callback(null, dest);
			});
		}
		else
			callback(null, dest);
	});
}

IU.resize_and_track = function (o, cb) {
	var self = this;
	resize_image(o, function (err, fnm) {
		if (err)
			return cb(err);

		// HACK: strip IM type tag
		var m = /^\w{3,4}:(.+)$/.exec(fnm);
		if (m)
			fnm = m[1];

		self.db.track_temporary(fnm, cb);
	});
};

function image_files(image) {
	var files = [];
	if (image.path)
		files.push(image.path);
	// The original upload, while a still stands in for it
	if (image.video)
		files.push(image.video);
	if (image.thumb_path)
		files.push(image.thumb_path);
	if (image.mid_path)
		files.push(image.mid_path);
	return files;
}

IU.failure = function (err) {
	var err_desc = 'Unknown image processing error.';
	if (err instanceof Muggle) {
		err_desc = err.most_precise_error_message();
		err = err.deepest_reason();
	}
	/* Don't bother logging PEBKAC errors */
	if (!(err instanceof Muggle))
		winston.error(err);

	this.respond(500, err_desc);
	if (!this.failed) {
		this.client_call('error', err_desc);
		this.failed = true;
	}
	if (this.image) {
		var files = image_files(this.image);
		files.forEach(function (file) {
			fs.unlink(file, function (err) {
				if (err)
					winston.warn("Deleting " +
						file + ": " + err);
			});
		});
		this.db.lose_temporaries(files, function (err) {
			if (err)
				winston.warn("Tracking failure: " + err);
		});
	}
	this.db.disconnect();
};

IU.record_image = function (tmps) {
	if (this.failed)
		return;
	var view = {};
	var self = this;
	index.image_attrs.forEach(function (key) {
		if (key in self.image)
			view[key] = self.image[key];
	});
	view.pinky = this.pinky;
	var image_id = etc.random_id().toFixed();
	var alloc = {image: view, tmps: tmps};
	this.db.record_image_alloc(image_id, alloc, function (err) {
		if (err)
			return self.failure(Muggle("Image storage failure.", err));
		self.client_call('alloc', image_id);
		self.db.disconnect();
		self.respond(202, 'OK');

		if (index.is_standalone()) {
			var where = view.src;
			var size = Math.ceil(view.size / 1000) + 'kb';
			winston.info('upload: ' + where + ' ' + size);
		}
	});
};

function run_daemon() {
	var cd = config.DAEMON;
	var is_unix_socket = (typeof cd.LISTEN_PORT == 'string');
	if (is_unix_socket) {
		try { fs.unlinkSync(cd.LISTEN_PORT); } catch (e) {}
	}

	var server = require('http').createServer(new_upload);
	server.listen(cd.LISTEN_PORT);
	if (is_unix_socket) {
		fs.chmodSync(cd.LISTEN_PORT, '777'); // TEMP
	}

	index._make_media_dir(null, 'tmp', function (err) {});

	winston.info('Imager daemon listening on '
			+ (cd.LISTEN_HOST || '')
			+ (is_unix_socket ? '' : ':')
			+ (cd.LISTEN_PORT + '.'));
}

if (require.main == module) (function () {
	if (!index.is_standalone())
		throw new Error("Please enable DAEMON in imager/config.js");

	var onegai = new imagerDb.Onegai;
	onegai.delete_temporaries(function (err) {
		onegai.disconnect();
		if (err)
			throw err;
		process.nextTick(run_daemon);
	});
})();
