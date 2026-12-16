(function() {

	function drop_shita(e) {
		if (options.get("dropImage")) return;
		e.stopPropagation();
		e.preventDefault();
		var files = e.dataTransfer.files;
		if (!files.length || e.dataTransfer.getData("text/uri-list").startsWith(window.location.origin))
			return;
		if (!postForm) {
			with_dom(function() {
				if (THREAD)
					open_post_box(THREAD);
				else {
					var $s = $(e.target).closest('section');
					if (!$s.length)
						return;
					open_post_box($s.attr('id'));
				}
			});
		}
		else {
			var attrs = postForm.model.attributes;
			if (attrs.uploading || attrs.uploaded)
				return;
			var err = this.responseText;
			postForm.upload_error(err)
		}

		if (files.length > 1) {
			postForm.upload_error('Too many files.');
			return;
		}

		var extra = postForm.prep_upload();
		postForm.notify_uploading();
		// If the server has this very file, there is nothing to upload
		claim_known_file(files[0], extra, function (claimed) {
			if (claimed || !still_uploading())
				return;
			var fd = new FormData();
			fd.append('image', files[0]);
			for (var k in extra)
				fd.append(k, extra[k]);
			/* Can't seem to jQuery this shit */
			var xhr = new XMLHttpRequest();
			xhr.open('POST', image_upload_url());
			xhr.setRequestHeader('Accept', 'application/json');
			xhr.onreadystatechange = upload_shita;
			xhr.send(fd);
		});
	}

	function upload_shita() {
		if (this.readyState != 4 || this.status == 202)
			return;
		var err = "Couldn't get response.";
		if (this.status == 500 && this.responseText) {
			var m = this.responseText.match(/postMessage\(([^,]+),/);
			if (m) {
				try { err = JSON.parse(m[1]); } catch(e) {}
			}
		}
		postForm.upload_error(err)
	}

	function stop_drag(e) {
		e.stopPropagation();
		e.preventDefault();
	}

	function setup_upload_drop(e) {
		function go(nm, f) { e.addEventListener(nm, f, false); }
		go('dragenter', stop_drag);
		go('dragexit', stop_drag);
		go('dragover', stop_drag);
		go('drop', drop_shita);
	}

	$(function() {
		setup_upload_drop(document.body);
	});

})();
