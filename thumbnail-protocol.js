const path = require('node:path');
const fs = require('node:fs/promises');

function createVisualAssetHandler(dataDir) {
  return async request => {
    const headers = { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' };
    try {
      const url = new URL(request.url);
      const filename = url.pathname.replace(/^\/+/, '');
      const faces = url.hostname === 'faces';
      if ((!faces && url.hostname !== 'thumbs') ||
          !(faces ? /^\d+\.jpg$/ : /^\d+_thumb(?:_64)?\.jpg$/).test(filename)) {
        return new Response('Not Found', { status: 404, headers });
      }
      const buffer = await fs.readFile(path.join(dataDir, faces ? 'face-crops' : 'thumbnails', filename));
      return new Response(buffer, { headers });
    } catch {
      // Pending thumbnails are expected to be missing. Neither their 404s nor
      // successful responses should stick in Chromium's protocol/image cache.
      return new Response('Not Found', { status: 404, headers });
    }
  };
}

module.exports = { createVisualAssetHandler };
