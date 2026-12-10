import fs from 'node:fs';
import path from 'node:path';
import { imageTypeFromMagic } from './outbound-media.js';

const FILE_EXTENSIONS = new Set(
  'pdf doc docx xls xlsx ppt pptx odt ods odp rtf txt csv zip rar 7z gz png jpg jpeg gif webp mp3 m4a aac wav mp4 mov'.split(' ')
);
const PHOTO_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const PACKET_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];

function validId(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id)
    && (id.length < 19 || id <= '9223372036854775807');
}

export function parseDeliveryPacket(raw) {
  const packet = JSON.parse(raw);
  if (packet?.version !== 1 || packet.channel !== 'zalo' || !validId(packet.c4_id)
    || typeof packet.endpoint_id !== 'string' || !packet.endpoint_id
    || typeof packet.session_group !== 'string' || typeof packet.content !== 'string'
    || Object.keys(packet).some(key => key !== 'attachments' && !PACKET_FIELDS.includes(key))) {
    throw new Error('Invalid Zalo delivery packet');
  }

  if (Object.hasOwn(packet, 'attachments')) {
    const attachments = packet.attachments;
    if (!Array.isArray(attachments) || attachments.length < 1 || attachments.length > 10
      || !attachments.every(item => item && Object.keys(item).length === 3
        && ['image', 'file'].includes(item.kind)
        && typeof item.path === 'string' && path.isAbsolute(item.path) && !/[\0\r\n]/.test(item.path)
        && typeof item.name === 'string' && !/[/\\\0\r\n]/.test(item.name)
        && item.name !== '' && item.name !== '.' && item.name !== '..')) {
      throw new Error('Invalid Zalo attachment list');
    }
  }
  return packet;
}

async function openAttachment({ path: file, kind, name }) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1) throw new Error('expected a nonempty regular file');
    let type = 'application/octet-stream';
    let uploadKind = kind;
    if (kind === 'image') {
      const header = Buffer.alloc(12);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      type = imageTypeFromMagic(header.subarray(0, bytesRead));
      if (type === 'image/gif') uploadKind = 'file';
      else if (!PHOTO_TYPES.has(type)) throw new Error('unsupported Zalo image format');
    }
    if (uploadKind === 'file' && ([...name].length > 255 || !FILE_EXTENSIONS.has(path.extname(name).slice(1).toLowerCase()))) {
      throw new Error('unsupported Zalo file name or extension');
    }
    const limitMiB = uploadKind === 'image' ? 10 : 50;
    if (stat.size > limitMiB * 1024 * 1024) throw new Error(`file exceeds the Zalo ${limitMiB} MiB upload limit`);

    // The Linux blob streams from the preflighted inode even if its path is renamed.
    let blob;
    if (process.platform === 'linux') {
      blob = await fs.openAsBlob(`/proc/self/fd/${handle.fd}`, { type });
    } else {
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      blob = new Blob([bytes.subarray(0, bytesRead)], { type });
    }
    if (blob.size !== stat.size) throw new Error('file size changed during validation');
    return { kind: uploadKind, name, handle, blob };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function openAttachments(attachments) {
  const opened = [];
  try {
    for (const attachment of attachments) {
      opened.push(await openAttachment(attachment));
    }
    return opened;
  } catch (error) {
    await Promise.allSettled(opened.map(item => item.handle.close()));
    throw new Error(`Attachment ${opened.length + 1} refused: ${error.code || error.message}`);
  }
}
