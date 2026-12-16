/*
 * Upload format knowledge: which file types exist, how to recognise them from
 * their contents and which codecs each audio/video container may carry.
 *
 * Files are always identified by content, never by the uploaded extension, so
 * a QuickTime file named .mp4 or a WebP named .jpg is handled as what it
 * really is instead of being rejected as corrupt.
 */

var fs = require('fs');

/* IMAGES (and other ImageMagick-handled documents) */

// `flag` is the imager config key that enables the type; none = always on.
// `animated` marks formats that may hold several frames. APNG is detected
// separately.
var IMAGES = {
	png: {ext: '.png', name: 'PNG'},
	jpg: {ext: '.jpg', name: 'JPEG'},
	gif: {ext: '.gif', name: 'GIF', animated: true},
	webp: {ext: '.webp', name: 'WebP', flag: 'WEBP', animated: true},
	jxl: {ext: '.jxl', name: 'JPEG XL', flag: 'JXL', animated: true},
	avif: {ext: '.avif', name: 'AVIF', flag: 'AVIF', animated: true},
	svg: {ext: '.svg', name: 'SVG', flag: 'SVG'},
	pdf: {ext: '.pdf', name: 'PDF', flag: 'PDF'},
};
exports.IMAGES = IMAGES;

var EXT_ALIASES = {
	'.jpeg': '.jpg', '.jpe': '.jpg', '.jfif': '.jpg',
	'.m4v': '.mp4', '.qt': '.mov',
	'.oga': '.ogg', '.opus': '.ogg',
};

exports.normalize_ext = function (ext) {
	ext = (ext || '').toLowerCase();
	return EXT_ALIASES[ext] || ext;
};

/* AUDIO / VIDEO CONTAINERS */

function set(/* lists and names */) {
	var o = {};
	Array.prototype.concat.apply([], arguments).forEach(function (k) {
		o[k] = true;
	});
	return o;
}

// The strict WebM subset of Matroska
var WEBM_VIDEO = ['vp8', 'vp9', 'av1'];
var WEBM_AUDIO = ['vorbis', 'opus'];

// Codecs commonly carried by ISO BMFF (MP4) files
var MP4_VIDEO = ['h264', 'hevc', 'av1', 'vp9', 'vp8', 'vvc', 'mpeg4',
	'mpeg2video', 'mpeg1video', 'mjpeg', 'h263', 'jpeg2000'];
var MP4_AUDIO = ['aac', 'mp3', 'mp2', 'opus', 'flac', 'alac', 'ac3', 'eac3',
	'vorbis', 'amr_nb', 'amr_wb'];

// Codecs matching these are accepted in the containers that list `pcm: true`
var PCM_RE = /^(pcm_|adpcm_)/;

/*
 * Keyed by container family. `match` is tested against ffprobe's format_name.
 * A family with no `video` can only hold audio; a family with no `audioExt`
 * is rejected when it holds no video stream.
 */
var CONTAINERS = {
	// MP4 and QuickTime are the same container as far as demuxing goes and
	// files routinely carry one's brand with the other's extension, so they
	// share one codec range.
	isobmff: {
		name: 'MP4/MOV',
		match: /(^|,)(mov|mp4)(,|$)/,
		video: set(MP4_VIDEO, 'prores', 'dnxhd', 'qtrle', 'svq1', 'svq3',
			'cinepak', 'rpza', 'dvvideo', 'png', 'rawvideo', 'v210',
			'cfhd', 'hap'),
		audio: set(MP4_AUDIO, 'qdm2', 'qdmc', 'mace3', 'mace6', 'gsm'),
		pcm: true,
		audioExt: '.m4a',
	},
	matroska: {
		name: 'WebM/MKV',
		match: /(^|,)(matroska|webm)(,|$)/,
		video: set(WEBM_VIDEO, MP4_VIDEO, 'theora', 'prores', 'ffv1',
			'msmpeg4v3', 'wmv3', 'vc1', 'rawvideo'),
		audio: set(WEBM_AUDIO, MP4_AUDIO, 'dts', 'truehd', 'wavpack',
			'tta'),
		pcm: true,
	},
	ogg: {
		name: 'Ogg',
		match: /(^|,)ogg(,|$)/,
		video: set('theora', 'vp8'),
		audio: set('vorbis', 'opus', 'flac', 'speex'),
		videoExt: '.ogv',
		audioExt: '.ogg',
	},
	mp3: {
		name: 'MP3',
		match: /(^|,)mp3(,|$)/,
		audio: set('mp3', 'mp2', 'mp1'),
		audioExt: '.mp3',
	},
	wav: {
		name: 'WAV',
		match: /(^|,)wav(,|$)/,
		audio: set('mp3', 'gsm_ms'),
		pcm: true,
		audioExt: '.wav',
	},
	flac: {
		name: 'FLAC',
		match: /(^|,)flac(,|$)/,
		audio: set('flac'),
		audioExt: '.flac',
	},
};
exports.CONTAINERS = CONTAINERS;

// Extensions files get stored under. Mirrored by video_ext_re/audio_ext_re
// in common.js.
var VIDEO_EXTS = ['.webm', '.mkv', '.mp4', '.mov', '.ogv'];
var AUDIO_EXTS = ['.mp3', '.ogg', '.wav', '.flac', '.m4a'];

// Restricts ffmpeg/ffprobe to the demuxers above. Besides rejecting other
// formats early, this keeps playlist-style demuxers (HLS, concat...) that can
// reference other files or URLs away from untrusted uploads.
exports.FFMPEG_INPUT_GUARD = [
	'-format_whitelist', 'mov,matroska,ogg,mp3,wav,flac',
];

// Extensions a client may upload with the given imager config. Only a coarse
// filter; the real type comes from the file contents.
exports.accepted_exts = function (config) {
	var exts = [];
	for (var type in IMAGES) {
		var spec = IMAGES[type];
		if (!spec.flag || config[spec.flag])
			exts.push(spec.ext);
	}
	if (config.WEBM)
		exts = exts.concat(VIDEO_EXTS);
	if (config.AUDIOFILES)
		exts = exts.concat(AUDIO_EXTS);
	for (var alias in EXT_ALIASES) {
		if (exts.indexOf(EXT_ALIASES[alias]) >= 0)
			exts.push(alias);
	}
	return exts;
};

/* CONTENT SNIFFING */

var HEIF_BRANDS = set('heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'hevm',
	'hevs', 'mif1', 'msf1');

// Returns a key of IMAGES, 'heif' (recognised, but unsupported) or null when
// the buffer is not an image we know of (possibly audio/video).
function sniff(buf) {
	function ascii(start, end) {
		return buf.toString('latin1', start, Math.min(end, buf.length));
	}
	function starts(bytes) {
		if (buf.length < bytes.length)
			return false;
		for (var i = 0; i < bytes.length; i++)
			if (buf[i] !== bytes[i])
				return false;
		return true;
	}

	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
		return 'png';
	if (starts([0xff, 0xd8, 0xff]))
		return 'jpg';
	if (/^GIF8[79]a/.test(ascii(0, 6)))
		return 'gif';
	if (ascii(0, 4) == 'RIFF' && ascii(8, 12) == 'WEBP')
		return 'webp';
	// Bare JPEG XL codestream, or one wrapped in its ISO BMFF container
	if (starts([0xff, 0x0a]) || starts([0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58,
			0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))
		return 'jxl';
	if (/^%PDF-/.test(ascii(0, 5)))
		return 'pdf';
	if (ascii(4, 8) == 'ftyp' && buf.length >= 12) {
		// Major brand, then (after the minor version) compatible brands
		var size = Math.min(buf.readUInt32BE(0), buf.length);
		var brands = [ascii(8, 12)];
		for (var i = 16; i + 4 <= size; i += 4)
			brands.push(ascii(i, i + 4));
		if (brands.indexOf('avif') >= 0 || brands.indexOf('avis') >= 0)
			return 'avif';
		if (HEIF_BRANDS[brands[0]])
			return 'heif';
	}
	return null;
}
exports.sniff = sniff;

exports.sniff_file = function (path, callback) {
	fs.open(path, 'r', function (err, fd) {
		if (err)
			return callback(err);
		var buf = Buffer.alloc(512);
		fs.read(fd, buf, 0, buf.length, 0, function (err, n) {
			fs.close(fd, function () {
				if (err)
					return callback(err);
				callback(null, sniff(buf.slice(0, n)));
			});
		});
	});
};

/* FFPROBE RESULT CLASSIFICATION */

function codec_ok(container, kind, codec) {
	return !!container[kind][codec]
		|| (kind == 'audio' && !!container.pcm && PCM_RE.test(codec));
}

function all_in(streams, list) {
	return streams.every(function (s) {
		return list.indexOf(s.codec_name) >= 0;
	});
}

function find_tag(sources, name) {
	for (var i = 0; i < sources.length; i++) {
		var tags = sources[i] && sources[i].tags;
		for (var key in tags) {
			if (key.toLowerCase() == name && tags[key])
				return String(tags[key]).slice(0, 200);
		}
	}
}

function readable_length(total) {
	if (!(total > 0))
		return;
	total = Math.floor(total);
	var h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60,
		s = total % 60;
	return (h ? h + 'h' : '') + (m ? m + 'm' : '') + (s ? s + 's' : '');
}

/*
 * Decide what an upload is from `ffprobe -show_format -show_streams` output.
 * uploadExt is the normalized extension the client used; it is only a hint
 * for picking between equally valid extensions of one container.
 * Returns {error: 'message'} or
 * {kind: 'video'|'audio', ext, container, has_audio, video_index,
 *  audio_index, duration, length, title, artist}
 */
exports.classify = function (probe, uploadExt, config) {
	var format = probe && probe.format;
	var streams = (probe && probe.streams) || [];
	if (!format || !format.format_name)
		return {error: 'Invalid or unsupported file.'};

	var container, family;
	for (family in CONTAINERS) {
		if (CONTAINERS[family].match.test(format.format_name)) {
			container = CONTAINERS[family];
			break;
		}
	}
	if (!container)
		return {error: 'Unsupported media container.'};

	// Embedded cover art is exposed as a video stream; it is not one.
	var videos = streams.filter(function (s) {
		return s.codec_type == 'video'
			&& !(s.disposition && s.disposition.attached_pic);
	});
	var audios = streams.filter(function (s) {
		return s.codec_type == 'audio';
	});
	// Tolerate oddities like cover art in a container without real video
	if (!container.video)
		videos = [];

	var kind = videos.length ? 'video' : 'audio';
	if (kind == 'video' && !config.WEBM)
		return {error: 'Video uploads are not enabled.'};
	if (kind == 'audio') {
		if (!audios.length)
			return {error: 'No video or audio stream present in file.'};
		if (!container.audioExt)
			return {error: 'No video stream present in file.'};
		if (!config.AUDIOFILES) {
			return {error: container.video
				? 'No video stream present in file.'
				: 'Audio uploads are not enabled.'};
		}
	}
	else if (audios.length && !config.WEBM_AUDIO)
		return {error: 'Audio is not allowed.'};

	var checks = {video: videos, audio: audios};
	for (var type in checks) {
		for (var i = 0; i < checks[type].length; i++) {
			var codec = checks[type][i].codec_name || 'unknown';
			if (!codec_ok(container, type, codec)) {
				return {error: 'Unsupported ' + type + ' codec "'
					+ codec + '" for ' + container.name + '.'};
			}
		}
	}

	var ext;
	if (kind == 'audio')
		ext = container.audioExt;
	else if (family == 'matroska') {
		ext = all_in(videos, WEBM_VIDEO) && all_in(audios, WEBM_AUDIO)
			? '.webm' : '.mkv';
	}
	else if (family == 'isobmff') {
		if (uploadExt == '.mp4' || uploadExt == '.mov')
			ext = uploadExt;
		else {
			var brand = find_tag([format], 'major_brand') || '';
			ext = /^qt/.test(brand) ? '.mov' : '.mp4';
		}
	}
	else
		ext = container.videoExt;

	var duration = parseFloat(format.duration);
	if (!(duration > 0)) {
		duration = 0;
		videos.concat(audios).forEach(function (s) {
			var d = parseFloat(s.duration);
			if (d > duration)
				duration = d;
		});
	}

	var tagged = [format].concat(audios, videos);
	return {
		kind: kind,
		ext: ext,
		container: family,
		has_audio: audios.length > 0,
		video_index: videos.length ? videos[0].index : undefined,
		audio_index: audios.length ? audios[0].index : undefined,
		duration: duration,
		length: readable_length(duration),
		title: find_tag(tagged, 'title'),
		artist: find_tag(tagged, 'artist'),
	};
};
