import fs from 'node:fs';

const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
let uploads = 0;

globalThis.fetch = async (url, init = {}) => {
  const multipart = init.body instanceof FormData;
  const body = multipart ? Object.fromEntries(await Promise.all(
    Array.from(init.body, async ([key, value]) => [key, typeof value === 'string' ? value : {
      name: value.name,
      type: value.type,
      bytes: Buffer.from(await value.arrayBuffer()).toString('hex')
    }])
  )) : init.body ? JSON.parse(init.body) : null;
  const record = {
    url: String(url),
    method: init.method || 'GET',
    headers: init.headers || {},
    body
  };
  if (process.env.ZALO_FETCH_LOG) {
    fs.appendFileSync(process.env.ZALO_FETCH_LOG, JSON.stringify(record) + '\n');
  }

  if (!String(url).includes('bot-api.')) {
    if (String(url).includes('/public/media/')) {
      return new Response((init.method || 'GET') === 'HEAD' ? '' : PNG_BYTES, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(PNG_BYTES.length)
        }
      });
    }
    if ((init.method || 'GET') === 'HEAD') {
      return new Response('', {
        status: Number(process.env.ZALO_PREFLIGHT_STATUS || 200),
        headers: {
          'content-type': process.env.ZALO_PREFLIGHT_CONTENT_TYPE || 'image/jpeg',
          ...(process.env.ZALO_PREFLIGHT_CONTENT_LENGTH ? { 'content-length': process.env.ZALO_PREFLIGHT_CONTENT_LENGTH } : {})
        }
      });
    }
    return new Response(process.env.ZALO_DOWNLOAD_BYTES ? Buffer.from(process.env.ZALO_DOWNLOAD_BYTES, 'base64') : PNG_BYTES, {
      status: Number(process.env.ZALO_DOWNLOAD_STATUS || 200),
      headers: {
        'content-type': process.env.ZALO_DOWNLOAD_CONTENT_TYPE || 'image/png',
        ...(process.env.ZALO_DOWNLOAD_CONTENT_LENGTH ? { 'content-length': process.env.ZALO_DOWNLOAD_CONTENT_LENGTH } : {})
      }
    });
  }

  if (multipart && ++uploads === Number(process.env.ZALO_FAIL_UPLOAD)) {
    return Response.json({ ok: false, description: 'upload refused' });
  }
  if (process.env.ZALO_FETCH_ERROR_JSON) {
    return new Response(process.env.ZALO_FETCH_ERROR_JSON, {
      status: Number(process.env.ZALO_FETCH_ERROR_STATUS || 200),
      headers: { 'content-type': 'application/json' }
    });
  }
  return new Response(JSON.stringify({
    ok: true,
    result: { message_id: multipart ? `upload-${uploads}` : 'mock-message-id' }
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
};
