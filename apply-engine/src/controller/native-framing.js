import { TextDecoder } from 'node:util';

export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

export function encodeNativeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length === 0 || body.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new RangeError('Native frame exceeds message size limit.');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

export async function* decodeNativeMessages(input) {
  let pending = Buffer.alloc(0);
  let expected = null;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      const target = expected ?? 4;
      const take = Math.min(target - pending.length, bytes.length - offset);
      pending = Buffer.concat([pending, bytes.subarray(offset, offset + take)]);
      offset += take;
      if (pending.length < target) continue;
      if (expected === null) {
        expected = pending.readUInt32LE(0);
        pending = Buffer.alloc(0);
        if (expected === 0 || expected > MAX_NATIVE_MESSAGE_BYTES) {
          throw new RangeError('Native frame exceeds message size limit.');
        }
      } else {
        let message;
        try {
          message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(pending));
        } catch {
          throw new TypeError('Native frame contains invalid JSON.');
        }
        pending = Buffer.alloc(0);
        expected = null;
        yield message;
      }
    }
  }
  if (pending.length || expected !== null) throw new Error('Native frame is truncated.');
}
