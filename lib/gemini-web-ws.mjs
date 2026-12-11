/**
 * Pure-Node RFC 6455 WebSocket server primitives for the Fleet Gemini Web bridge.
 *
 * Chrome extensions cannot open a `ws://` connection to a `node:http` server that has no
 * WebSocket implementation, and Fleet must ship with **zero third-party dependencies**, so
 * this module implements the server side of RFC 6455 on top of `node:crypto` and
 * `node:events` only.
 *
 * Scope: HTTP Upgrade handshake, unmasked server -> client frames (all three payload length
 * encodings, including 64-bit lengths used by long prompts and base64 screenshots), masked
 * client -> server frame parsing, fragmentation, ping/pong keepalive and close handshake.
 * Extensions (permessage-deflate) and subprotocol negotiation are intentionally not
 * advertised, so compliant clients never compress frames.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';

/** RFC 6455 handshake magic string. */
export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Hard ceiling for a single frame payload (prompts + inline images stay well below this). */
export const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;

/** Hard ceiling for a reassembled message built from continuation frames. */
export const DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export const WS_OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa
});

const SWP_TYPE_CONTROL = 0x08;
const MAX_CONTROL_PAYLOAD = 125;
const WS_MAX_UINT16 = 0xffff;
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\]|::1)(:\d+)?$/i;
const SAFE_ORIGIN_RE = /^(chrome-extension:\/\/[a-z0-9_-]+|moz-extension:\/\/[a-z0-9_-]+|https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?)$/i;

function sanitizeCloseCode(rawCode, fallback = 1000) {
  const n = Number(rawCode);
  if (!Number.isInteger(n)) return fallback;
  if ((n >= 1000 && n <= 1003) || (n >= 1007 && n <= 1011) || (n >= 3000 && n <= 4999)) {
    return n;
  }
  return fallback;
}

function asBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload;
  if (payload === undefined || payload === null) return Buffer.alloc(0);
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  return Buffer.from(String(payload), 'utf8');
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte sequence.
 * @param {unknown} value
 * @param {number} maxBytes
 * @returns {Buffer}
 */
export function truncateUtf8Buffer(value, maxBytes) {
  const buf = Buffer.from(String(value ?? ''), 'utf8');
  if (buf.length <= maxBytes) return buf;
  let end = Math.max(0, maxBytes);
  // Step back over UTF-8 continuation bytes (10xxxxxx) so the last code point stays whole.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end);
}

/**
 * Compute the `Sec-WebSocket-Accept` header value for an upgrade request.
 * @param {string} secKey value of the client's `Sec-WebSocket-Key` header
 * @returns {string} base64 SHA-1 digest
 */
export function computeWebSocketAccept(secKey) {
  return createHash('sha1')
    .update(`${String(secKey ?? '').trim()}${WS_GUID}`, 'utf8')
    .digest('base64');
}

/**
 * Encode a single server-to-client frame (FIN=1, MASK=0).
 *
 * Payload lengths use the three RFC 6455 encodings: 7-bit (<126), 16-bit (126..65535) and
 * 64-bit (>65535). The 64-bit branch is what keeps very long prompts and base64 image
 * attachments intact instead of being truncated.
 *
 * @param {number} opcode
 * @param {Buffer|Uint8Array|string} [payload]
 * @returns {Buffer}
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = asBuffer(payload);
  const length = data.length;
  const code = Number(opcode) & 0x0f;
  let header;

  if (length < 126) {
    header = Buffer.alloc(2);
    header[1] = length;
  } else if (length <= WS_MAX_UINT16) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }

  header[0] = 0x80 | code;
  return Buffer.concat([header, data], header.length + length);
}

function noop() {}

/**
 * One upgraded WebSocket connection.
 *
 * Events:
 *  - `message` (text)            Text frame / reassembled fragmented text message.
 *  - `binary` (Buffer)           Binary frame / reassembled fragmented binary message.
 *  - `ping` (Buffer)             Peer keepalive ping (a pong is sent automatically).
 *  - `pong` (Buffer)             Peer keepalive reply.
 *  - `close` (code, reason)      Emitted exactly once when the connection ends.
 *  - `socketError` (Error)       Transport error; the connection is torn down afterwards.
 */
export class WsConnection extends EventEmitter {
  /**
   * @param {import('node:net').Socket} socket upgraded socket
   * @param {{ maxFrameBytes?: number, maxMessageBytes?: number }} [options]
   */
  constructor(socket, options = {}) {
    super();
    if (!socket) throw new TypeError('WsConnection requires an upgraded socket');
    this.socket = socket;
    this.maxFrameBytes = Number(options.maxFrameBytes) > 0 ? Number(options.maxFrameBytes) : DEFAULT_MAX_FRAME_BYTES;
    this.maxMessageBytes =
      Number(options.maxMessageBytes) > 0 ? Number(options.maxMessageBytes) : DEFAULT_MAX_MESSAGE_BYTES;

    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;
    this._isOpen = true;
    this._closeEmitted = false;
    this._closeTimer = null;
    this._remoteAddress = socket.remoteAddress || '';

    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);

    this._onData = (chunk) => this._handleData(chunk);
    this._onSocketError = (error) => {
      if (this.listenerCount('socketError') > 0) this.emit('socketError', error);
      this._finalize(1006, 'transport error');
    };
    this._onSocketClose = () => this._finalize(1006, 'socket closed');

    socket.on('data', this._onData);
    socket.on('error', this._onSocketError);
    socket.on('close', this._onSocketClose);
    if (typeof socket.on === 'function') socket.on('end', this._onSocketClose);
  }

  /** True while the close handshake has not completed. */
  get isOpen() {
    return this._isOpen && !this.socket.destroyed;
  }

  get remoteAddress() {
    return this._remoteAddress;
  }

  /** Serialize an object as JSON and send it as one text frame. */
  sendJson(obj) {
    return this.sendText(JSON.stringify(obj ?? null));
  }

  /** Send a text frame; returns false when the connection is already closed. */
  sendText(str) {
    return this._write(encodeWsFrame(WS_OPCODE.TEXT, Buffer.from(String(str ?? ''), 'utf8')));
  }

  /** Send a binary frame. */
  sendBinary(payload) {
    return this._write(encodeWsFrame(WS_OPCODE.BINARY, asBuffer(payload)));
  }

  /** Send a ping frame (keeps the MV3 service worker alive). */
  ping(payload = '') {
    return this._write(encodeWsFrame(WS_OPCODE.PING, truncateUtf8Buffer(payload, MAX_CONTROL_PAYLOAD)));
  }

  /** Start the close handshake and drop the socket shortly afterwards. */
  close(code = 1000, reason = '') {
    if (!this._isOpen) {
      this._finalize(code, reason);
      return false;
    }
    const wireCode = sanitizeCloseCode(code, 1000);
    const reasonBuf = truncateUtf8Buffer(reason, MAX_CONTROL_PAYLOAD - 2);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(payload, 2);
    this._isOpen = false;
    // The close frame must still go out after `_isOpen` flips, hence `allowClosing`.
    this._write(encodeWsFrame(WS_OPCODE.CLOSE, payload), true);
    try {
      this.socket.end();
    } catch {
      // socket may already be gone
    }
    this._finalize(wireCode, reason);
    this._scheduleDestroy(800);
    return true;
  }

  /** Force-close without a handshake. */
  terminate() {
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this._finalize(1006, 'terminated');
  }

  _write(frame, allowClosing = false) {
    if (!this.socket.writable) return false;
    if (!this._isOpen && !allowClosing) return false;
    try {
      this.socket.write(frame);
      return true;
    } catch (error) {
      this._onSocketError(error);
      return false;
    }
  }

  _handleData(chunk) {
    if (!this._isOpen) return;
    if (!chunk || chunk.length === 0) return;
    this._buffer = this._buffer.length === 0 ? chunk : Buffer.concat([this._buffer, chunk]);
    this._parseFrames();
  }

  /**
   * Streaming frame parser. Keeps unconsumed bytes in `this._buffer` so arbitrarily
   * fragmented TCP chunks (and WebSocket fragmentation) are handled correctly.
   */
  _parseFrames() {
    let buffer = this._buffer;

    while (this._isOpen) {
      if (buffer.length < 2) break;

      const first = buffer[0];
      const second = buffer[1];
      const fin = (first & 0x80) !== 0;
      const rsv = first & 0x70;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLength = second & 0x7f;
      let offset = 2;

      if (rsv !== 0) {
        this._fail(1002, 'reserved bits are not supported');
        return;
      }

      if (payloadLength === 126) {
        if (buffer.length < 4) break;
        payloadLength = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (buffer.length < 10) break;
        const bigLength = buffer.readBigUInt64BE(2);
        if (bigLength > BigInt(Number.MAX_SAFE_INTEGER)) {
          this._fail(1009, 'frame payload too large');
          return;
        }
        payloadLength = Number(bigLength);
        offset = 10;
      }

      if (payloadLength > this.maxFrameBytes) {
        this._fail(1009, 'frame payload exceeds limit');
        return;
      }

      const isControl = (opcode & SWP_TYPE_CONTROL) !== 0;
      if (isControl && (!fin || payloadLength > MAX_CONTROL_PAYLOAD)) {
        this._fail(1002, 'invalid control frame');
        return;
      }

      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) break;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const total = offset + payloadLength;
      if (buffer.length < total) break;

      let payload = buffer.subarray(offset, total);
      buffer = buffer.subarray(total);

      if (maskKey) {
        // Client frames must be masked; unmask into a private copy so the raw chunk is untouched.
        const unmasked = Buffer.allocUnsafe(payloadLength);
        for (let i = 0; i < payloadLength; i += 1) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        this._fail(1002, 'client frames must be masked');
        return;
      }

      this._buffer = buffer;

      switch (opcode) {
        case WS_OPCODE.TEXT:
        case WS_OPCODE.BINARY:
          if (this._fragmentOpcode !== 0) {
            this._fail(1002, 'received a new data frame inside a fragmented message');
            return;
          }
          if (fin) {
            this._dispatchMessage(opcode, payload);
          } else {
            if (payload.length > this.maxMessageBytes) {
              this._fail(1009, 'fragmented message exceeds limit');
              return;
            }
            this._fragmentOpcode = opcode;
            this._fragments = [payload];
            this._fragmentBytes = payload.length;
          }
          break;

        case WS_OPCODE.CONTINUATION:
          if (this._fragmentOpcode === 0) {
            this._fail(1002, 'unexpected continuation frame');
            return;
          }
          this._fragmentBytes += payload.length;
          if (this._fragmentBytes > this.maxMessageBytes) {
            this._fail(1009, 'fragmented message exceeds limit');
            return;
          }
          this._fragments.push(payload);
          if (fin) {
            const assembledOpcode = this._fragmentOpcode;
            const assembled = Buffer.concat(this._fragments, this._fragmentBytes);
            this._fragments = [];
            this._fragmentOpcode = 0;
            this._fragmentBytes = 0;
            this._dispatchMessage(assembledOpcode, assembled);
          }
          break;

        case WS_OPCODE.PING:
          this._write(encodeWsFrame(WS_OPCODE.PONG, payload));
          try {
            this.emit('ping', payload);
          } catch {
            this._fail(1011, 'handler error');
            return;
          }
          break;

        case WS_OPCODE.PONG:
          try {
            this.emit('pong', payload);
          } catch {
            this._fail(1011, 'handler error');
            return;
          }
          break;

        case WS_OPCODE.CLOSE: {
          const rawCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
          if (this._isOpen) {
            this._isOpen = false;
            const echoBuf = payload.length >= 2 ? Buffer.alloc(2) : Buffer.alloc(0);
            if (echoBuf.length === 2) echoBuf.writeUInt16BE(sanitizeCloseCode(rawCode, 1002), 0);
            this._write(encodeWsFrame(WS_OPCODE.CLOSE, echoBuf), true);
            try {
              this.socket.end();
            } catch {
              // ignore
            }
          }
          this._finalize(rawCode, reason);
          this._scheduleDestroy(800);
          return;
        }

        default:
          this._fail(1002, `unsupported opcode 0x${opcode.toString(16)}`);
          return;
      }
    }

    this._buffer = buffer;
  }

  _dispatchMessage(opcode, payload) {
    try {
      if (opcode === WS_OPCODE.TEXT) {
        this.emit('message', payload.toString('utf8'));
      } else {
        this.emit('binary', payload);
      }
    } catch {
      this._fail(1011, 'handler error');
    }
  }

  _scheduleDestroy(delayMs = 800) {
    if (this._closeTimer || this.socket.destroyed) return;
    this._closeTimer = setTimeout(() => {
      this._closeTimer = null;
      try {
        this.socket.destroy();
      } catch {
        // ignore
      }
    }, delayMs);
    this._closeTimer.unref?.();
  }

  _fail(code, reason) {
    if (this._closeEmitted) return;
    const wireCode = sanitizeCloseCode(code, 1002);
    const reasonBuf = truncateUtf8Buffer(reason, MAX_CONTROL_PAYLOAD - 2);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(wireCode, 0);
    reasonBuf.copy(payload, 2);
    const wasOpen = this._isOpen;
    this._isOpen = false;
    if (wasOpen) this._write(encodeWsFrame(WS_OPCODE.CLOSE, payload), true);
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    this._finalize(wireCode, reason);
    this._scheduleDestroy(800);
  }

  _finalize(code, reason) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this._isOpen = false;
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._fragmentBytes = 0;
    if (this._closeTimer && this.socket.destroyed) {
      clearTimeout(this._closeTimer);
      this._closeTimer = null;
    }
    try {
      this.socket.removeListener('data', this._onData);
      this.socket.removeListener('error', this._onSocketError);
      this.socket.removeListener('close', this._onSocketClose);
      this.socket.removeListener('end', this._onSocketClose);
    } catch {
      // ignore
    }
    this.emit('close', Number(code) || 1006, String(reason ?? ''));
  }
}

function safeTimingEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  try {
    return timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

/**
 * Write a bare HTTP response on a raw socket and destroy it (used for rejected upgrades).
 * @param {import('node:net').Socket} socket
 * @param {number} status
 * @param {string} text
 */
function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    // ignore
  }
  try {
    socket.destroy();
  } catch {
    // ignore
  }
}

/**
 * Attach a WebSocket endpoint to an existing HTTP server.
 *
 * @param {import('node:http').Server} httpServer
 * @param {{
 *   path?: string,
 *   verifyRequest?: (req: import('node:http').IncomingMessage, url: URL) => boolean,
 *   onConnection?: (conn: WsConnection, req: import('node:http').IncomingMessage, url: URL) => void,
 *   maxFrameBytes?: number
 * }} [options]
 * @returns {{ path: string, connections: Set<WsConnection>, close: () => void }}
 */
export function attachWebSocketServer(httpServer, options = {}) {
  const {
    path = '/ws/extension',
    verifyRequest = null,
    onConnection = null,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES
  } = options;

  if (!httpServer || typeof httpServer.on !== 'function') {
    throw new TypeError('attachWebSocketServer requires a node:http server');
  }

  const connections = new Set();

  const handleUpgrade = (req, socket, head) => {
    socket.on('error', noop);

    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (url.pathname !== path) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const hostHeader = String(req.headers.host || '').trim();
    if (hostHeader && !LOOPBACK_HOST_RE.test(hostHeader)) {
      rejectUpgrade(socket, 403, 'Forbidden Host');
      return;
    }

    const originHeader = String(req.headers.origin || '').trim();
    if (originHeader && !SAFE_ORIGIN_RE.test(originHeader)) {
      rejectUpgrade(socket, 403, 'Forbidden Origin');
      return;
    }

    if (typeof verifyRequest === 'function') {
      let allowed = false;
      try {
        allowed = Boolean(verifyRequest(req, url));
      } catch {
        allowed = false;
      }
      if (!allowed) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }
    }

    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const secKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || !secKey) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const accept = computeWebSocketAccept(secKey);
    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n'
    ].join('\r\n');

    try {
      socket.write(responseHeaders);
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const conn = new WsConnection(socket, { maxFrameBytes });
    conn.requestUrl = url;
    connections.add(conn);
    conn.on('close', () => {
      connections.delete(conn);
    });

    if (typeof onConnection === 'function') {
      try {
        onConnection(conn, req, url);
      } catch (error) {
        if (conn.listenerCount('error') > 0) conn.emit('error', error);
        conn.terminate();
        return;
      }
    }

    // Bytes that arrived together with the handshake are replayed only after the consumer
    // has attached its listeners, otherwise the first frame would be dropped.
    if (head && head.length > 0) {
      conn._handleData(head);
    }
  };

  httpServer.on('upgrade', handleUpgrade);

  return {
    path,
    connections,
    /** Detach the listener and terminate every live connection. */
    close() {
      httpServer.removeListener('upgrade', handleUpgrade);
      for (const conn of connections) {
        try {
          conn.close(1001, 'server shutting down');
        } catch {
          // ignore
        }
      }
      connections.clear();
    }
  };
}

export { safeTimingEqual };
