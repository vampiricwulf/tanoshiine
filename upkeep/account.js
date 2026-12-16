#!/usr/bin/env node
/*
 * Manages staff accounts. Run from the root directory:
 *
 *   node upkeep/account.js list
 *   node upkeep/account.js add <name> <admin|mod>
 *   node upkeep/account.js passwd <name>
 *   node upkeep/account.js role <name> <admin|mod>
 *   node upkeep/account.js logout <name>     end all of their sessions
 *   node upkeep/account.js del <name>
 *   node upkeep/account.js import <htpasswd file> <admin|mod>
 *
 * import carries over the logins of an nginx htpasswd file, passwords
 * included. Import the admin file first: an account that already exists
 * is left alone, so a name in both files keeps its first role.
 *
 * Passwords are asked for; leave one empty to have it generated.
 * Staff then log in at /login and can add passkeys at /account.
 */

var config = require('../config'),
    crypto = require('crypto'),
    fs = require('fs'),
    readline = require('readline');

global.redis = require('redis').createClient(config.REDIS_PORT || undefined);
var persona = require('../server/persona');

function finish(err, message) {
	if (err)
		console.error('Error: ' + (err.message || err));
	else if (message)
		console.log(message);
	global.redis.quit(function () {
		process.exit(err ? 1 : 0);
	});
}

function usage() {
	console.error('Usage: node upkeep/account.js <command>\n'
		+ '  list\n'
		+ '  add <name> <' + Object.keys(persona.ROLES).join('|') + '>\n'
		+ '  passwd <name>\n'
		+ '  role <name> <' + Object.keys(persona.ROLES).join('|') + '>\n'
		+ '  logout <name>\n'
		+ '  del <name>\n'
		+ '  import <htpasswd file> <'
		+ Object.keys(persona.ROLES).join('|') + '>');
	finish(true);
}

// Without echoing, when typed at a terminal
function ask_hidden(question, cb) {
	var rl = readline.createInterface(
			{input: process.stdin, output: process.stdout});
	var muted = false;
	rl._writeToOutput = function (text) {
		if (!muted)
			rl.output.write(text);
	};
	rl.question(question, function (answer) {
		rl.output.write('\n');
		rl.close();
		cb(answer);
	});
	muted = !!process.stdin.isTTY;
}

// cb(password, wasGenerated)
function ask_password(cb) {
	ask_hidden('Password (empty to generate one): ', function (first) {
		if (!first)
			return cb(crypto.randomBytes(15).toString('base64'), true);
		var problem = persona.check_new_password(first);
		if (problem) {
			// Piped input can not be asked again
			if (!process.stdin.isTTY)
				return finish(problem);
			console.error(problem);
			return ask_password(cb);
		}
		if (!process.stdin.isTTY)
			return cb(first, false);
		ask_hidden('Again: ', function (second) {
			if (first !== second) {
				console.error('Passwords do not match.');
				return ask_password(cb);
			}
			cb(first, false);
		});
	});
}

function date(time) {
	time = parseInt(time, 10);
	return time ? new Date(time * 1000).toISOString().slice(0, 10) : '-';
}

var commands = {
	list: function () {
		persona.list_accounts(function (err, accounts) {
			if (err)
				return finish(err);
			if (!accounts.length)
				return finish(null, 'No accounts yet.');
			var left = accounts.length;
			accounts.forEach(function (account) {
				persona.list_passkeys(account.name, function (err, keys) {
					persona.list_sessions(account.name,
								function (err2, sessions) {
						account.info = (err || err2) ? '?'
							: keys.length + ' passkeys, '
							+ sessions.length + ' sessions';
						if (--left)
							return;
						accounts.forEach(function (a) {
							console.log([a.name, a.auth,
								'created ' + date(a.created),
								a.info].join('\t'));
						});
						finish();
					});
				});
			});
		});
	},

	add: function (name, role) {
		if (!name || !role)
			return usage();
		// Complain about a bad name or role before asking for a password
		if (!persona.normalize_name(name) || !persona.ROLES[role]) {
			return persona.create_account(name, role, 'x'.repeat(20),
					finish);
		}
		ask_password(function (password, generated) {
			persona.create_account(name, role, password,
						function (err, created) {
				if (err)
					return finish(err);
				finish(null, 'Created ' + persona.ROLES[role] + ' '
					+ created + '.' + (generated
					? '\nPassword: ' + password : ''));
			});
		});
	},

	passwd: function (name) {
		if (!name)
			return usage();
		persona.get_account(name, function (err, account) {
			if (err || !account)
				return finish(err || 'No such account.');
			ask_password(function (password, generated) {
				persona.set_password(name, password, null,
							function (err, ended) {
					if (err)
						return finish(err);
					finish(null, 'Password changed, ' + ended
						+ ' sessions ended.' + (generated
						? '\nPassword: ' + password : ''));
				});
			});
		});
	},

	role: function (name, role) {
		if (!name || !role)
			return usage();
		persona.set_role(name, role, function (err) {
			finish(err, 'Role changed. They need to log in again.');
		});
	},

	logout: function (name) {
		var clean = persona.normalize_name(name);
		if (!clean)
			return usage();
		persona.destroy_sessions(clean, null, function (err, ended) {
			finish(err, ended + ' sessions ended.');
		});
	},

	del: function (name) {
		if (!name)
			return usage();
		persona.delete_account(name, function (err) {
			finish(err, 'Account deleted.');
		});
	},
};

commands.import = function (file, role) {
	if (!file || !persona.ROLES[role])
		return usage();
	var text;
	try {
		text = fs.readFileSync(file, 'utf8');
	}
	catch (e) {
		return finish(e);
	}
	var entries = [];
	text.split(/\r?\n/).forEach(function (line) {
		var m = /^([^:#]+):(.+)$/.exec(line.trim());
		if (m)
			entries.push({name: m[1], hash: m[2].trim()});
	});
	if (!entries.length)
		return finish('No logins found in ' + file);
	var imported = 0;
	(function next() {
		var entry = entries.shift();
		if (!entry) {
			return finish(null, imported + ' accounts imported as '
				+ persona.ROLES[role] + '.');
		}
		persona.import_account(entry.name, role, entry.hash,
					function (err, name) {
			if (err && typeof err != 'string')
				return finish(err);
			if (err)
				console.log('Skipped ' + entry.name + ': ' + err);
			else {
				imported++;
				console.log('Imported ' + entry.name
					+ (name != entry.name ? ' as ' + name : ''));
			}
			next();
		});
	})();
};

var args = process.argv.slice(2);
var command = commands[args[0]];
if (!command)
	usage();
else
	command.apply(null, args.slice(1));
