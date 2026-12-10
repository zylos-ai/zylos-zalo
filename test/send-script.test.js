import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { cleanupDir, makeTempHome, repoRoot, runNode } from './helpers.js';

const DATA_SUBDIR = 'zylos/components/zalo';

function writeConfig(home, config) {
  // These tests exercise delivery, not the outbound policy: open DMs by default.
  fs.writeFileSync(path.join(home, DATA_SUBDIR, 'config.json'), JSON.stringify({ dmPolicy: 'open', ...config }));
}

function writeRuntimeFiles(home, { token = 'test-internal-token', port = 9 } = {}) {
  const dir = path.join(home, DATA_SUBDIR);
  fs.writeFileSync(path.join(dir, '.internal-token'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, '.internal-endpoint.json'), JSON.stringify({ port }), { mode: 0o600 });
}

test('send script validates CLI arguments and token presence', async () => {
  let result = await runNode(['scripts/send.js'], { input: '' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Usage: send\.js/);

  const home = makeTempHome();
  try {
    writeConfig(home, { enabled: true });
    result = await runNode(['scripts/send.js', 'chat1', 'hello'], { env: { HOME: home } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /botToken not set/);
  } finally {
    cleanupDir(home);
  }
});

function deliveryPacket(content, attachments) {
  return {
    version: 1,
    c4_id: '9223372036854775807',
    channel: 'zalo',
    endpoint_id: 'chat1|type:dm|req:packet-1',
    session_group: 'zalo:dm-chat1',
    content,
    ...(attachments === undefined ? {} : { attachments })
  };
}

async function runPacket(home, packet, env = {}) {
  const log = path.join(home, 'fetch.log');
  fs.writeFileSync(log, '');
  const result = await runNode([
    '--import', path.join(repoRoot, 'test/fixtures/mock-fetch.js'), 'scripts/send.js'
  ], { env: { HOME: home, ZALO_FETCH_LOG: log, ...env }, input: JSON.stringify(packet) });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const api = calls.filter(call => call.url.startsWith('https://bot-api.'));
  const receipt = result.stdout.split('\n').find(line => line.startsWith('RECEIPT '));
  return { ...result, calls, api, receipt: receipt ? JSON.parse(receipt.slice(8)) : undefined };
}

test('C4 stdin sends the image and body in one multipart request and preserves file names and order', async t => {
  const home = makeTempHome();
  t.after(() => cleanupDir(home));
  writeConfig(home, { botToken: 'test-token' });
  writeRuntimeFiles(home);
  const image = { kind: 'image', path: path.join(home, 'photo.png'), name: 'photo.png' };
  const file = { kind: 'file', path: path.join(home, 'actual.txt'), name: 'report.txt' };
  const png = '89504e470d0a1a0a0000000d49484452';
  fs.writeFileSync(image.path, Buffer.from(png, 'hex'));
  fs.writeFileSync(file.path, 'report');

  const photo = await runPacket(home, deliveryPacket('**hello**', [image]));
  assert.equal(photo.code, 0, photo.stderr);
  assert.equal(photo.api.length, 1);
  assert.match(photo.api[0].url, /\/sendPhoto$/);
  assert.deepEqual(photo.api[0].body, {
    chat_id: 'chat1', photo: { name: 'photo.png', type: 'image/png', bytes: png }, caption: 'hello'
  });
  assert.ok(photo.calls.some(call => call.url.endsWith('/internal/record-outgoing')));
  assert.equal(photo.calls.length, 2);
  assert.equal(photo.receipt.correlationId, 'packet-1');
  assert.equal(photo.receipt.attachmentsSent, 1);
  assert.ok(fs.existsSync(path.join(home, DATA_SUBDIR, 'typing/packet-1.done')));

  const files = await runPacket(home, deliveryPacket('', [file, { ...file, name: 'second.txt' }]));
  assert.equal(files.code, 0, files.stderr);
  assert.deepEqual(files.api.map(call => call.url.split('/').at(-1)), ['sendFile', 'sendFile']);
  assert.deepEqual(files.api.map(call => call.body.file_name), ['report.txt', 'second.txt']);
  assert.deepEqual(files.api[0].body.file, {
    name: 'report.txt', type: 'application/octet-stream', bytes: Buffer.from('report').toString('hex')
  });
  assert.ok(files.api.every(call => !Object.hasOwn(call.body, 'caption')));
  assert.deepEqual(files.receipt.messageIds, ['upload-1', 'upload-2']);

  const gif = { kind: 'image', path: path.join(home, 'animation.gif'), name: 'animation.gif' };
  fs.writeFileSync(gif.path, 'GIF89a');
  const animation = await runPacket(home, deliveryPacket('animation', [gif]));
  assert.equal(animation.code, 0, animation.stderr);
  assert.equal(animation.api.length, 1);
  assert.match(animation.api[0].url, /\/sendFile$/);
  assert.equal(animation.api[0].body.file_name, 'animation.gif');
  assert.equal(animation.api[0].body.caption, 'animation');

  const long = 'x'.repeat(1999) + '\u{1F600}';
  const overflow = await runPacket(home, deliveryPacket(long, [file]));
  assert.equal(overflow.code, 0, overflow.stderr);
  assert.deepEqual(overflow.api.map(call => call.url.split('/').at(-1)), ['sendMessage', 'sendMessage', 'sendFile']);
  assert.equal(overflow.api[0].body.text + overflow.api[1].body.text, long);
  assert.equal(overflow.api[1].body.text, '\u{1F600}');
  assert.equal(overflow.api[2].body.caption, undefined);
});

test('C4 stdin reads staged files from the projected component data directory', async t => {
  const home = makeTempHome();
  t.after(() => cleanupDir(home));
  const dataDir = path.join(home, DATA_SUBDIR);
  writeConfig(home, { botToken: 'test-token' });
  writeRuntimeFiles(home);
  const stagedDir = path.join(dataDir, '.c4-outbound', 'a'.repeat(32));
  fs.mkdirSync(stagedDir, { recursive: true });
  const file = { kind: 'file', path: path.join(stagedDir, 'staged.txt'), name: 'staged.txt' };
  fs.writeFileSync(file.path, 'staged');
  const result = await runPacket(home, deliveryPacket('', [file]), {
    ZYLOS_DIR: path.join(home, 'zylos'), ZYLOS_DATA_DIR: dataDir
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.api.length, 1);
  assert.equal(result.api[0].body.file.bytes, Buffer.from('staged').toString('hex'));
  assert.equal(result.calls.length, 2);
});

test('C4 stdin preserves plain text and skip and rejects bad packets before delivery', async t => {
  const home = makeTempHome();
  t.after(() => cleanupDir(home));
  writeConfig(home, { botToken: 'test-token' });
  writeRuntimeFiles(home);

  const text = await runPacket(home, deliveryPacket('plain **text**'));
  assert.equal(text.code, 0, text.stderr);
  assert.deepEqual(text.api[0].body, { chat_id: 'chat1', text: 'plain text' });
  const skip = await runPacket(home, deliveryPacket('[SKIP]'));
  assert.equal(skip.receipt.status, 'skipped');
  assert.deepEqual(skip.calls, []);

  for (const packet of [
    { ...deliveryPacket('body'), channel: 'another' },
    { ...deliveryPacket('body'), c4_id: '9223372036854775808' },
    deliveryPacket('body', []),
    deliveryPacket('body', Array(11).fill({ kind: 'file', path: '/tmp/a.txt', name: 'a.txt' })),
    deliveryPacket('body', [{ kind: 'file', path: 'a.txt', name: 'a.txt' }])
  ]) {
    const result = await runPacket(home, packet);
    assert.equal(result.code, 1);
    assert.deepEqual(result.calls, []);
  }
});

test('C4 stdin preflights every attachment, enforces outbound policy and reports partial delivery', async t => {
  const home = makeTempHome();
  t.after(() => cleanupDir(home));
  writeConfig(home, { botToken: 'test-token' });
  writeRuntimeFiles(home);
  const first = { kind: 'file', path: path.join(home, 'first.txt'), name: 'first.txt' };
  const second = { kind: 'file', path: path.join(home, 'second.txt'), name: 'second.txt' };
  fs.writeFileSync(first.path, 'first');

  const missing = await runPacket(home, deliveryPacket('x'.repeat(2001), [first, second]));
  assert.equal(missing.code, 1);
  assert.match(missing.receipt.error, /Attachment 2 refused/);
  assert.equal(missing.receipt.attachmentsSent, 0);
  assert.deepEqual(missing.calls, []);

  fs.writeFileSync(second.path, 'second');
  const partial = await runPacket(home, deliveryPacket('body', [first, second]), { ZALO_FAIL_UPLOAD: '2' });
  assert.equal(partial.code, 1);
  assert.equal(partial.receipt.status, 'failed');
  assert.equal(partial.receipt.attachmentsSent, 1);
  assert.equal(partial.receipt.attachments, 2);
  assert.deepEqual(partial.receipt.messageIds, ['upload-1']);

  writeConfig(home, { botToken: 'test-token', dmPolicy: 'disabled' });
  const blocked = await runPacket(home, deliveryPacket('body', [first]));
  assert.equal(blocked.code, 1);
  assert.match(blocked.receipt.error, /outbound blocked/);
  assert.deepEqual(blocked.calls, []);
});

test('send script sends text chunks and records outgoing messages', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-1',
      '**hello** [world](https://example.com)'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].url, 'https://bot-api.zaloplatforms.com/bottoken-1/sendMessage');
    assert.deepEqual(calls[0].body, { chat_id: 'chat1', text: 'hello world (https://example.com)' });
    assert.equal(fs.existsSync(path.join(home, 'zylos/components/zalo/typing/req-1.done')), true);
  } finally {
    cleanupDir(home);
  }
});

test('send script reads message content from stdin before CLI args', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      'cli fallback'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog },
      input: 'stdin **wins**\n'
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(calls[0].body, { chat_id: 'chat1', text: 'stdin wins' });
  } finally {
    cleanupDir(home);
  }
});

test('send script accepts stdin-only message content', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog },
      input: 'hello from stdin\n'
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(calls[0].body, { chat_id: 'chat1', text: 'hello from stdin' });
  } finally {
    cleanupDir(home);
  }
});

test('send script uses configured API base and sends stickers', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', apiBaseUrl: 'https://bot-api.zapps.me', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      '[MEDIA:sticker]sticker-1'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });
    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].url, 'https://bot-api.zapps.me/bottoken-1/sendSticker');
    assert.deepEqual(calls[0].body, { chat_id: 'chat1', sticker: 'sticker-1' });
  } finally {
    cleanupDir(home);
  }
});

test('send script preflights public image URLs before sendPhoto', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    let result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      '[MEDIA:image]https://example.com/photo.jpg'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });
    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].method, 'HEAD');
    assert.equal(calls[0].url, 'https://example.com/photo.jpg');
    assert.equal(calls[1].url, 'https://bot-api.zaloplatforms.com/bottoken-1/sendPhoto');
    assert.deepEqual(calls[1].body, { chat_id: 'chat1', photo: 'https://example.com/photo.jpg' });
  } finally {
    cleanupDir(home);
  }
});

test('send script rehosts local image paths through configured public media', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  const publicDir = path.join(home, 'zylos/http/public/media');
  const localImage = path.join(home, 'photo.jpg');
  fs.writeFileSync(localImage, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  writeConfig(home, {
    botToken: 'token-1',
    internal_port: 9,
    media: {
      publicBaseUrl: 'https://example.com/public/media',
      publicDir,
      maxMb: 1
    }
  });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      `[MEDIA:image]${localImage}`
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });

    assert.equal(result.code, 0, result.stderr);
    const files = fs.readdirSync(publicDir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^zalo-\d+-[a-f0-9]{24}\.png$/);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].method, 'HEAD');
    assert.match(calls[0].url, /^https:\/\/example\.com\/public\/media\/zalo-.*\.png$/);
    assert.equal(calls[1].url, 'https://bot-api.zaloplatforms.com/bottoken-1/sendPhoto');
    assert.match(calls[1].body.photo, /^https:\/\/example\.com\/public\/media\/zalo-.*\.png$/);
  } finally {
    cleanupDir(home);
  }
});

test('send script rehosts remote images that fail preflight but download as images', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  const publicDir = path.join(home, 'zylos/http/public/media');
  writeConfig(home, {
    botToken: 'token-1',
    internal_port: 9,
    media: {
      publicBaseUrl: 'https://example.com/public/media',
      publicDir,
      maxMb: 1
    }
  });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      '[MEDIA:image]https://example.com/not-public/photo.jpg'
    ], {
      env: {
        HOME: home,
        ZALO_FETCH_LOG: fetchLog,
        ZALO_PREFLIGHT_STATUS: '404',
        ZALO_PREFLIGHT_CONTENT_TYPE: 'text/html',
        ZALO_DOWNLOAD_CONTENT_TYPE: 'image/jpeg'
      }
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].method, 'HEAD');
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[2].method, 'HEAD');
    assert.match(calls[2].url, /^https:\/\/example\.com\/public\/media\/zalo-\d+-[a-f0-9]{24}\.jpg$/);
    assert.equal(calls[3].url, 'https://bot-api.zaloplatforms.com/bottoken-1/sendPhoto');
    assert.match(calls[3].body.photo, /^https:\/\/example\.com\/public\/media\/zalo-\d+-[a-f0-9]{24}\.jpg$/);
  } finally {
    cleanupDir(home);
  }
});

test('send script accepts HEAD-not-allowed image URLs via ranged GET preflight', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1',
      '[MEDIA:image]https://example.com/photo.jpg'
    ], {
      env: {
        HOME: home,
        ZALO_FETCH_LOG: fetchLog,
        ZALO_PREFLIGHT_STATUS: '405',
        ZALO_PREFLIGHT_CONTENT_TYPE: 'text/plain'
      }
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(calls[0].method, 'HEAD');
    assert.equal(calls[1].method, 'GET');
    assert.equal(calls[1].headers.Range, 'bytes=0-63');
    assert.equal(calls[2].url, 'https://bot-api.zaloplatforms.com/bottoken-1/sendPhoto');
    assert.equal(calls[2].body.photo, 'https://example.com/photo.jpg');
  } finally {
    cleanupDir(home);
  }
});

test('send script rejects preflight text/html when rehost download is not an image', async () => {
  const home = makeTempHome();
  const publicDir = path.join(home, 'zylos/http/public/media');
  writeConfig(home, {
    botToken: 'token-1',
    internal_port: 9,
    media: {
      publicBaseUrl: 'https://example.com/public/media',
      publicDir,
      maxMb: 1
    }
  });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-html',
      '[MEDIA:image]https://example.com/page.html'
    ], {
      env: {
        HOME: home,
        ZALO_PREFLIGHT_CONTENT_TYPE: 'text/html',
        ZALO_DOWNLOAD_CONTENT_TYPE: 'text/html',
        ZALO_DOWNLOAD_BYTES: Buffer.from('<html>nope</html>').toString('base64')
      }
    });

    assert.equal(result.code, 1);
    const receipt = parseReceipt(result.stdout);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.type, 'photo');
    assert.match(receipt.error, /content is not a supported image type/);
  } finally {
    cleanupDir(home);
  }
});

test('send script rejects private-IP image URLs before fetch', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-private',
      '[MEDIA:image]https://127.0.0.1/photo.jpg'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });

    assert.equal(result.code, 1);
    assert.equal(fs.existsSync(fetchLog), false);
    const receipt = parseReceipt(result.stdout);
    assert.equal(receipt.status, 'failed');
    assert.match(receipt.error, /private or loopback IPs/);
  } finally {
    cleanupDir(home);
  }
});

test('send script fails with clear error when runtime files are missing', async () => {
  const home = makeTempHome();
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  try {
    const result = await runNode(['scripts/send.js', 'chat1', 'hello'], { env: { HOME: home } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /service not running or internal token unavailable/);
  } finally {
    cleanupDir(home);
  }
});

test('send script uses effective port from runtime endpoint file', async () => {
  const home = makeTempHome();
  const fetchLog = path.join(home, 'fetch.log');
  writeConfig(home, { botToken: 'token-1', internal_port: 3462 });
  writeRuntimeFiles(home, { port: 3463 });
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-1',
      'test message'
    ], {
      env: { HOME: home, ZALO_FETCH_LOG: fetchLog }
    });

    assert.equal(result.code, 0, result.stderr);
    const calls = fs.readFileSync(fetchLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const recordCall = calls.find(c => c.url.includes('3463'));
    assert.ok(recordCall, 'record-outgoing should use port 3463 from runtime file, not 3462 from config');
  } finally {
    cleanupDir(home);
  }
});

function parseReceipt(stdout) {
  const line = stdout.split('\n').find(l => l.startsWith('RECEIPT '));
  return line ? JSON.parse(line.slice('RECEIPT '.length)) : null;
}

test('send script emits a structured receipt with message ids on text send', async () => {
  const home = makeTempHome();
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-1',
      'hello world'
    ], { env: { HOME: home } });

    assert.equal(result.code, 0, result.stderr);
    const receipt = parseReceipt(result.stdout);
    assert.ok(receipt, 'expected a RECEIPT line in stdout');
    assert.equal(receipt.status, 'sent');
    assert.equal(receipt.type, 'text');
    assert.equal(receipt.chatId, 'chat1');
    assert.equal(receipt.correlationId, 'req-1');
    assert.equal(receipt.chunks, 1);
    assert.deepEqual(receipt.messageIds, ['mock-message-id']);
    assert.equal(typeof receipt.ts, 'number');
  } finally {
    cleanupDir(home);
  }
});

test('send script emits a failed receipt and exits non-zero on send error', async () => {
  const home = makeTempHome();
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-9',
      '[MEDIA:image]/tmp/local.jpg'
    ], { env: { HOME: home } });

    assert.equal(result.code, 1);
    const receipt = parseReceipt(result.stdout);
    assert.ok(receipt, 'expected a RECEIPT line even on failure');
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.type, 'photo');
    assert.equal(receipt.correlationId, 'req-9');
    assert.match(receipt.error, /local image not found/);
  } finally {
    cleanupDir(home);
  }
});

test('send script surfaces Zalo API response details on media rejection', async () => {
  const home = makeTempHome();
  writeConfig(home, { botToken: 'token-1', internal_port: 9 });
  writeRuntimeFiles(home);
  const rejection = {
    ok: false,
    error_code: -201,
    description: 'unsupported image URL',
    details: { reason: 'content-type rejected' }
  };
  try {
    const result = await runNode([
      '--import',
      path.join(repoRoot, 'test/fixtures/mock-fetch.js'),
      'scripts/send.js',
      'chat1|req:req-media',
      '[MEDIA:image]https://example.com/coco-photo.jpg'
    ], {
      env: {
        HOME: home,
        ZALO_FETCH_ERROR_JSON: JSON.stringify(rejection),
        ZALO_FETCH_ERROR_STATUS: '200'
      }
    });

    assert.equal(result.code, 1);
    const receipt = parseReceipt(result.stdout);
    assert.ok(receipt, 'expected a RECEIPT line even on API failure');
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.type, 'photo');
    assert.equal(receipt.correlationId, 'req-media');
    assert.match(receipt.error, /unsupported image URL/);
    assert.match(receipt.error, /code=-201/);
    assert.match(receipt.error, /method=sendPhoto/);
    assert.match(receipt.error, /"details":\{"reason":"content-type rejected"\}/);
    assert.match(result.stderr, /response=\{"ok":false/);
  } finally {
    cleanupDir(home);
  }
});
