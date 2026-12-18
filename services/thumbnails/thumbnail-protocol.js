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
      // Generation URLs change when a thumbnail is replaced. Let Chromium reuse
      // their decoded images when virtualized cells mount again during scrolling.
      if (!faces && url.searchParams.get('v')) headers['Cache-Control'] = 'private, max-age=31536000, immutable';
      return new Response(buffer, { headers });
    } catch {
      // A pending thumbnail must remain retryable even with a generation URL.
      return new Response('Not Found', { status: 404, headers });
    }
  };
}

module.exports = { createVisualAssetHandler };
