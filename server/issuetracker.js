/*
 * The suggestion box: files what visitors send in as issues in a GitHub
 * repository. Which one, and the token to do it with, come from config.js.
 */

var config = require('../config'),
    formidable = require('formidable'),
    winston = require('winston');

var LABELS = ['bug', 'enhancement', 'question'];
var TITLE_MAX = 200, BODY_MAX = 10000;

var github;
if (config.SUGGESTIONBOX) {
	if (config.GITHUB_TOKEN && config.GITHUB_REPO_OWNER
			&& config.GITHUB_REPO_NAME) {
		const { Octokit } = require('@octokit/rest');
		github = new Octokit({auth: config.GITHUB_TOKEN});
	}
	else {
		winston.warn('SUGGESTIONBOX is on, but GITHUB_TOKEN, '
			+ 'GITHUB_REPO_OWNER and GITHUB_REPO_NAME are not all set. '
			+ 'Suggestions can not be filed.');
	}
}

function text(value, max) {
	return typeof value == 'string' ? value.trim().slice(0, max) : '';
}

exports.newIssue = function (req, resp) {
	var form = new formidable.IncomingForm();
	form.maxFieldsSize = 50 * 1024;
	try {
		form.parse(req, function (err, fields) {
			if (err || !fields)
				return resp.end('Could not read the form. Please try again.');
			// Note: only the presence of a captcha answer is checked
			if (!fields['g-recaptcha-response']) {
				return resp.end('Invalid Captcha Response. Please return '
					+ 'to the previous page.');
			}
			var title = text(fields.title, TITLE_MAX);
			if (!title)
				return resp.end('A title is needed. Please return to the '
					+ 'previous page.');
			if (!github) {
				return resp.end('The suggestion box is not set up. '
					+ 'Please inform the host.');
			}
			github.issues.create({
				owner: config.GITHUB_REPO_OWNER,
				repo: config.GITHUB_REPO_NAME,
				title: title,
				body: text(fields.body, BODY_MAX),
				labels: LABELS.filter(function (label) {
					return fields[label] === label;
				}),
			}).then(function () {
				resp.end('<script>window.close();</script>');
			}, function (err) {
				winston.error('Suggestion box: could not file the issue: '
					+ (err && err.message || err));
				resp.end('Could not file the suggestion. Please inform '
					+ 'the host.');
			});
		});
	}
	catch (e) {
		winston.error('formidable threw ' + e);
		resp.end('Unknown error, please inform host.');
	}
};
