/*
 * Keeps the server running: starts it, restarts it when a server file
 * changes, has it reload its state (hot.js, templates, client bundles) when
 * one of those changes, and starts it again should it ever exit on its own.
 */

var _ = require('underscore'),
    config = require('./config'),
    deps = require('./deps'),
    fs = require('fs'),
    child_process = require('child_process');

if (config.DAEMON)
	throw "Can't run dev server in daemon mode.";

// The running server, and whether it has finished starting up
var server, ready = false;
// A state reload that came in before it had
var reloadWanted = false;
var startedAt = 0, quickExits = 0;

// A server that has not got as far as this by now is taken to be up anyway
var READY_TIMEOUT = 60 * 1000;

function log(msg) {
	console.error(new Date().toISOString() + ' builder: ' + msg);
}

function spawn_server() {
	var child = server = child_process.spawn('node', ['server/server.js']);
	ready = false;
	startedAt = Date.now();
	child.stdout.pipe(process.stdout);
	child.stderr.pipe(process.stderr);

	function now_ready() {
		if (child !== server || ready)
			return;
		ready = true;
		if (reloadWanted)
			reload_now();
	}
	child.stdout.on('data', function (data) {
		if (/Listening on/.test(data))
			now_ready();
	});
	setTimeout(now_ready, READY_TIMEOUT);

	child.on('exit', function (code, signal) {
		// Replaced on purpose by start_server()
		if (child !== server)
			return;
		server = null;
		ready = false;
		// Not in a tight loop, if it can not even start
		quickExits = Date.now() - startedAt < 20 * 1000 ? quickExits + 1 : 0;
		var wait = Math.min(30, Math.pow(2, quickExits));
		log('server exited (' + (signal || 'code ' + code)
				+ '). Starting it again in ' + wait + 's.');
		setTimeout(function () {
			if (!server)
				spawn_server();
		}, wait * 1000);
	});
}

var start_server = _.debounce(function () {
	// A fresh server loads everything anew
	reloadWanted = false;
	var old = server;
	server = null;
	if (old)
		old.kill('SIGTERM');
	spawn_server();
}, 500);

function reload_now() {
	reloadWanted = false;
	if (server)
		server.kill('SIGHUP');
}

// Until a starting server is ready for it, SIGHUP would simply kill it.
// The reload is kept for when it is.
var reload_state = _.debounce(function () {
	if (ready)
		reload_now();
	else
		reloadWanted = true;
}, 500);

deps.SERVER_DEPS.forEach(monitor.bind(null, start_server));
deps.SERVER_STATE.forEach(monitor.bind(null, reload_state));
deps.CLIENT_DEPS.forEach(monitor.bind(null, reload_state));

function monitor(func, dep) {
	var mtime = new Date;
	fs.watchFile(dep, {interval: 500, persistent: true}, function (event) {
		if (event.mtime > mtime) {
			func();
			mtime = event.mtime;
		}
	});
}

// Do not leave the server behind when stopped
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(function (signal) {
	process.on(signal, function () {
		var child = server;
		server = 'stopping';
		if (child && child.kill)
			child.kill('SIGTERM');
		process.exit(0);
	});
});

start_server();
