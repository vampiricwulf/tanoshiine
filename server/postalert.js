/*
 * Post Alerter, server side: tells clients about posts made anywhere on the
 * site, so that they can count what is new on other boards and threads.
 * The counting is the client's (client/postalert.js).
 */

var caps = require('./caps'),
    common = require('../common'),
    hooks = require('../hooks'),
    STATE = require('./state');

// Has the client fetch the thread sizes (/api/sizes) to start counting from
hooks.hook("clientSynced", function(info, cb) {
  var client = info.client;
  client.send([0, common.POST_ALERT_SYNC]);
  cb(null);
});

// A post was made. Only for those who may see the board it is on: that a
// thread on the staff board got a reply is nobody else's business.
exports.announce = function (post, board) {
	if (!post || !post.num)
		return;
	var msg = [post.op || post.num, common.POST_ALERT, board, post.num];
	for (var id in STATE.clients) {
		var client = STATE.clients[id];
		try {
			if (caps.can_access_board(client.ident, board))
				client.send(msg);
		}
		catch (e) { /* Client died, but we don't care */ }
	}
};
