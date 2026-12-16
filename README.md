Real-time imageboard.
MIT licensed.


Note: The git master branch contains the development version of the board. For more stable revisions, please download the latest release.

## Setup

* Install dependencies listed below
* Run `npm install` to install npm deps and compile C++ addons
* Configure config.js, hot.js, imager/config.js and report/config.js
* Create a staff account with `node upkeep/account.js add <name> admin`, then log in at `/login`
* Run `node builder.js` to run an auto-reloading development server

## Production

* Have your webserver serve www/ (or wherever you've moved src, thumb, etc.)
* Set `LISTEN_HOST` to `127.0.0.1` in config.js when behind a reverse proxy, so the server can only be reached through it
* Set `MAIN_SERVER_ORIGIN` in imager/config.js to the exact address the site is served from. Uploads and staff passkeys depend on it; passkeys also need HTTPS
* Run `node server/server.js` for just the server
* config.DAEMON support is broken for now
* You can update client code & hot.js on-the-fly with `node server/kill.js`

## Dependencies

* ImageMagick. WebP, AVIF and JPEG XL uploads need a build with those delegates (check `identify -list format`)
* gcc, g++, make
* libpng with development headers
* [Node.js](https://nodejs.org) 12 to 20 (Latest tested version is 14.5.0; 21 and later are not supported yet)
* redis
* [captchouli](https://github.com/bakape/captchouli)

### Optional dependencies for various features

* ffmpeg 2.5+ (with ffprobe) for video and audio upload support
* pngquant  2.3.1+ for PNG thumbnails
* exiftool for stripping images of EXIF data. WebP, AVIF and JPEG XL need a recent version (tested with 13.69)

### Optional npm dependancies
* ~~daemon~~ (broken currently)
* icecast now-playing banners: node-expat
* [send](https://github.com/visionmedia/send) (if you want to serve static files directly from the node.js process; useful in debug mode also)
* suggestion box: github

## Documentation

* docs/api.md - JSON API documentation
* docs/doushio.initscript.example - example init script
* docs/file_map.md - project file map
* docs/nginx.conf.example - example nginx reverse proxy configuration file

## Standalone upkeep scripts

* upkeep/backup.js - uploads rdb to S3
* upkeep/backup.sh - MEGA backup script
* upkeep/clean.js - deletes archived images
* upkeep/purge_bans.sh - Removes all bans
* upkeep/account.js - Manages staff accounts: add, remove, reset passwords, import htpasswd files
* upkeep/purge_mod_sessions.sh - Closes all active moderator sessions
* upkeep/radio.js - icecast2 server integration
