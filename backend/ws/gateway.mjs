/**
 * 极简 WebSocket 透传网关（零第三方依赖：只用 node:http / node:net / node:crypto）。
 *
 * 用法：
 *   node backend/ws/gateway.mjs
 *
 * 环境变量：
 *   WS_PORT        监听端口，默认 8891
 *   WS_HOST        监听地址，只允许 127.0.0.1 / localhost / ::1，默认 127.0.0.1
 *   WS_UPSTREAM    上游地址，例如 wss://<ref>.supabase.co/realtime/v1
 *                  （不设 = 演示模式：服务端把文本帧原样回显，只用于本机联调前端）
 *   WS_PATH_PREFIX 允许的路径前缀，逗号分隔；只校验 URL 的 pathname，**不含 query**。
 *                  默认 /realtime/v1
 *   WS_MAX_CONNECTIONS  并发连接上限，默认 200
 *   WS_MAX_FRAME_BYTES  单帧上限（字节），默认 1048576（1MB）
 *   WS_IDLE_TIMEOUT_MS  心跳超时：这么久没收到任何客户端帧就关闭，默认 60000（60s）
 *
 * ===== 设计定位（很重要）=====
 * 生产环境**优先直接用 Supabase Realtime**。本网关只解决一件事：本地开发 / 内网演示时，
 * 反向代理不支持 HTTP Upgrade，浏览器连不上 Supabase 的 WebSocket。网关是独立进程，
 * 在浏览器与上游之间做字节级"搬运"。
 *
 * ===== 它不做什么（安全约束，修改前先读懂）=====
 *  1. 不解析业务内容：不 decode Text 帧内容，不 JSON.parse，不按 Realtime 协议理解字段。
 *  2. 不鉴权：不校验 JWT，不认识 access_token。鉴权由上游（Supabase Realtime + RLS）负责。
 *     网关放行 ≠ 有权限；它只把连接送到上游门口。
 *  3. 不记录任何消息体，也不记录任何 URL query —— Supabase Realtime 的 JWT 常以
 *     `?access_token=...` 出现，这条约束就是为此而设。日志只有连接生命周期与计数。
 *  4. 不读环境里任何 token；上游地址进日志前先经 redactEndpoint() 打码 query。
 *  5. 只绑回环地址（127.0.0.1 / ::1），拒绝 0.0.0.0 等对外地址。
 *  6. 硬上限：单帧 1MB、并发 200、60s 心跳超时；超限立即以 1009/1008 关闭。
 *
 * ===== 分片策略 =====
 * 支持分片（continuation）：网关**不聚合也不拆分**，首帧的 opcode + 后续 CONTINUATION
 * 原样逐帧转发，客户端看到的分片结构与上游完全一致。但为了避免中间分片把内存堆爆，
 * 网关会累计一条消息的全部分片字节数，超过 WS_MAX_FRAME_BYTES 即以 1009 关闭。
 *
 * ===== 协议级心跳 vs 业务心跳 =====
 *  Supabase 的 heartbeat 是 JSON 文本消息，走正常透传；WS 协议级 ping/pong 由网关
 *  在客户端侧自己应答（RFC 6455 §5.5.3），不会转发给上游。
 */

import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// RFC 6455 固定 GUID
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

const CLOSE_CODE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  POLICY_VIOLATION: 1008,
  TOO_BIG: 1009,
  INTERNAL_ERROR: 1011,
  TRY_AGAIN: 1013,
});

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

// ==================== 小工具 ====================

function nowMs() {
  return Date.now();
}

function clampInt(value, fallback, { min, max }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function headerValue(value) {
  return Array.isArray(value) ? value[0] : value;
}

/** Sec-WebSocket-Accept = base64(sha1(key + GUID)) */
function acceptKeyFor(secKey) {
  return crypto.createHash('sha1').update(secKey + WS_GUID).digest('base64');
}

function logInfo(message) {
  process.stdout.write(`[ws] ${message}\n`);
}

function logWarn(message) {
  process.stderr.write(`[ws!] ${message}\n`);
}

let idSeq = 0;
function nextId() {
  idSeq += 1;
  return idSeq.toString(36).padStart(3, '0');
}

/**
 * 上游地址进日志前打码 query。网关从不消费 query，这里也不需要。
 */
export function redactEndpoint(urlStr) {
  try {
    const url = new URL(urlStr);
    return `${url.protocol}//${url.host}${url.pathname}${url.search ? '?<redacted>' : ''}`;
  } catch {
    return '<invalid-upstream>';
  }
}

/** 构造一帧（服务端发出：不加掩码；测试工具可传 mask=true）。 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  const head = [];
  head.push((fin ? 0x80 : 0x00) | opcode);
  const maskBit = mask ? 0x80 : 0x00;
  let ext;
  if (len < 126) {
    head.push(maskBit | len);
    ext = Buffer.alloc(0);
  } else if (len < 65536) {
    head.push(maskBit | 126);
    ext = Buffer.alloc(2);
    ext.writeUInt16BE(len, 0);
  } else {
    head.push(maskBit | 127);
    ext = Buffer.alloc(8);
    ext.writeBigUInt64BE(BigInt(len), 0);
  }
  const header = Buffer.from(head);
  if (!mask) return Buffer.concat([header, ext, data]);
  const maskKey = crypto.randomBytes(4);
  const body = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) body[i] = data[i] ^ maskKey[i & 3];
  return Buffer.concat([header, ext, maskKey, body]);
}

/** 解析一帧（对端是服务端时通常无掩码；客户端方向必带掩码）。 */
export function decodeFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const rsv = b0 & 0x70;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let length = b1 & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buf.length < 4) return null;
    length = buf.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buf.length < 10) return null;
    const big = buf.readBigUInt64BE(2);
    length = big > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(big);
    offset = 10;
  }
  let maskKey = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + length) return null;
  const raw = buf.subarray(offset, offset + length);
  let payload;
  if (masked) {
    payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) payload[i] = raw[i] ^ maskKey[i & 3];
  } else {
    payload = Buffer.from(raw);
  }
  return { fin, rsv, opcode, masked, payload, consumed: offset + length };
}

// ==================== 分片 / 续帧的通用状态机 ====================

/**
 * 双向共用的分片校验：记录"正在累积的分片首帧 opcode"和"已累计字节数"。
 * 返回 { ok:true } 或 { ok:false, code, reason }。
 */
class FragmentGuard {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.fragOpcode = null;
    this.bytes = 0;
  }

  // 数据帧（TEXT / BINARY）
  onData(startOpcode) {
    if (this.fragOpcode !== null) {
      return { ok: false, code: CLOSE_CODE.PROTOCOL_ERROR, reason: 'expected continuation frame' };
    }
    this.fragOpcode = startOpcode;
    this.bytes = 0;
    return { ok: true };
  }

  // 续帧（CONTINUATION）
  onContinuation(length) {
    if (this.fragOpcode === null) {
      return { ok: false, code: CLOSE_CODE.PROTOCOL_ERROR, reason: 'unexpected continuation frame' };
    }
    this.bytes += length;
    if (this.bytes > this.maxBytes) {
      return { ok: false, code: CLOSE_CODE.TOO_BIG, reason: 'fragmented message too large' };
    }
    return { ok: true };
  }

  onEnd() {
    this.fragOpcode = null;
    this.bytes = 0;
  }
}

// ==================== 上游连接（网关 → Supabase Realtime）====================

class Upstream {
  /**
   * @param {object} opts
   * @param {string} opts.url            上游 ws(s):// 地址，可带 query（其中可能含 token，日志会打码）
   * @param {object} opts.headers        透传给上游的握手头（Authorization / apikey / Origin 等）
   * @param {number} opts.maxFrameBytes
   * @param {number} opts.idleTimeoutMs
   * @param {Function} opts.log
   * @param {Function} opts.logWarn
   * @param {Function} opts.onReady      握手成功
   * @param {Function} opts.onMessage    (opcode, payload) 收到上游数据帧
   * @param {Function} opts.onClose      (reason)
   */
  constructor(opts) {
    this.opts = opts;
    this.ready = false;
    this.closed = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = new FragmentGuard(opts.maxFrameBytes);
    this.idleTimer = null;
    this.onClose = opts.onClose;
    this._connect();
  }

  _connect() {
    const { url, headers, idleTimeoutMs, log } = this.opts;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      this._fail('invalid upstream url');
      return;
    }
    const secure = parsed.protocol === 'wss:';
    const port = Number(parsed.port) || (secure ? 443 : 80);
    const host = parsed.hostname;
    const key = crypto.randomBytes(16).toString('base64');
    this.key = key;
    this.secure = secure;
    this.host = host;
    this.port = port;
    // 只借用 pathname + search：完整保留上游要求的 query（内含 token 时不会外泄到日志）
    const requestPath = `${parsed.pathname || '/'}${parsed.search || ''}`;
    this.expectedAccept = acceptKeyFor(key);

    const handshake = [
      `GET ${requestPath} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      ...headers.map(([name, value]) => `${name}: ${value}`),
      '',
      '',
    ].join('\r\n');

    const socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
      : net.connect({ host, port });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(15000); // 握手超时；握手成功后切回 idle 计时
    socket.on('timeout', () => this._fail('upstream handshake timeout'));
    socket.on('error', err => this._fail(`upstream socket error: ${err.code || err.message}`));
    socket.on('close', () => this._safelyClose('socket closed'));
    socket.once(secure ? 'secureConnect' : 'connect', () => socket.write(handshake));
    socket.on('data', chunk => this._onData(chunk));
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    if (!this.ready) {
      // 等 HTTP 响应头收全（\r\n\r\n）
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (this.buffer.length > 32 * 1024) this._fail('upstream response header too large');
        return;
      }
      const head = this.buffer.subarray(0, end).toString('latin1');
      this.buffer = this.buffer.subarray(end + 4);
      const lines = head.split('\r\n');
      const statusLine = lines.shift() || '';
      const status = Number(statusLine.split(' ')[1]);
      if (status !== 101) {
        this._fail(`upstream rejected upgrade (HTTP ${Number.isFinite(status) ? status : '?'})`);
        return;
      }
      const respHeaders = new Map();
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx > 0) respHeaders.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim());
      }
      if ((respHeaders.get('sec-websocket-accept') || '') !== this.expectedAccept) {
        this._fail('upstream Sec-WebSocket-Accept mismatch');
        return;
      }
      this.ready = true;
      this.socket.setTimeout(0);
      this._resetIdle();
      this.opts.log('上游握手成功');
      if (typeof this.opts.onReady === 'function') this.opts.onReady();
      if (this.buffer.length) {
        const rest = this.buffer;
        this.buffer = Buffer.alloc(0);
        this._drainFrames(rest);
      }
      return;
    }
    this._drainFrames(this.buffer);
  }

  _drainFrames(buf) {
    let offset = 0;
    for (;;) {
      const frame = decodeFrame(buf.subarray(offset));
      if (!frame) break;
      offset += frame.consumed;
      if (!this._handleFrame(frame)) return;
    }
    this.buffer = offset >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(offset));
  }

  /** 返回 false 表示连接已终止，调用方应停止循环。 */
  _handleFrame(frame) {
    if (frame.rsv !== 0) {
      this._closeWith(CLOSE_CODE.PROTOCOL_ERROR, 'rsv bits must be 0');
      return false;
    }
    if (frame.masked) {
      // RFC：服务端不得发带掩码的帧
      this._closeWith(CLOSE_CODE.PROTOCOL_ERROR, 'server frames must not be masked');
      return false;
    }
    this._resetIdle();
    switch (frame.opcode) {
      case OPCODE.TEXT:
      case OPCODE.BINARY: {
        if (frame.payload.length > this.opts.maxFrameBytes) {
          this._closeWith(CLOSE_CODE.TOO_BIG, 'upstream frame too large');
          return false;
        }
        const check = this.fragments.onData(frame.opcode);
        if (!check.ok) {
          this._closeWith(check.code, check.reason);
          return false;
        }
        if (frame.fin) this.fragments.onEnd();
        this.opts.onMessage(frame.opcode, frame.payload);
        return true;
      }
      case OPCODE.CONTINUATION: {
        const check = this.fragments.onContinuation(frame.payload.length);
        if (!check.ok) {
          this._closeWith(check.code, check.reason);
          return false;
        }
        if (frame.fin) this.fragments.onEnd();
        this.opts.onMessage(frame.opcode, frame.payload);
        return true;
      }
      case OPCODE.PING:
        // 上游 ping：网关代答，不透传（否则客户端必须懂协议层心跳）
        this.send(OPCODE.PONG, frame.payload);
        return true;
      case OPCODE.PONG:
        return true;
      case OPCODE.CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : CLOSE_CODE.NORMAL;
        this._closeWith(code, 'upstream close', /* sendClose */ false);
        return false;
      }
      default:
        this._closeWith(CLOSE_CODE.PROTOCOL_ERROR, `unknown opcode ${frame.opcode}`);
        return false;
    }
  }

  _resetIdle() {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.opts.logWarn(`上游 ${idleMsToString(this.opts.idleTimeoutMs)} 内无任何帧，关闭`);
      this._closeWith(CLOSE_CODE.NORMAL, 'upstream idle timeout');
    }, this.opts.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  send(opcode, payload) {
    if (!this.ready || this.closed || !this.socket || this.socket.destroyed) return false;
    this.socket.write(encodeFrame(opcode, payload));
    return true;
  }

  _closeWith(code, reason, sendClose = true) {
    if (this.closed) return;
    if (sendClose && this.ready) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      try {
        this.socket.write(encodeFrame(OPCODE.CLOSE, payload));
      } catch {
        /* 写失败无所谓，下面会 destroy */
      }
    }
    this._safelyClose(`${reason}(${code})`);
  }

  _fail(reason) {
    if (this.closed) return;
    this._safelyClose(reason);
  }

  /** 关闭握手进行中：只是"提前断开"—— 已经发出 Close 并正常 end() 过，不调 destroy 的收尾。 */
  _abort(reason) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearTimeout(this.idleTimer);
    this.socket?.destroy();
    this.onClose?.(reason);
  }

  _safelyClose(reason) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearTimeout(this.idleTimer);
    const socket = this.socket;
    if (socket) {
      socket.removeAllListeners('data');
      socket.destroy();
    }
    this.onClose?.(reason);
  }

  destroy(reason = 'closed by gateway') {
    this._safelyClose(reason);
  }
}

function idleMsToString(ms) {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

// ==================== 客户端连接（浏览器 → 网关）====================

class ClientPeer {
  constructor(socket, { maxFrameBytes, idleTimeoutMs, log, warn, onClose }) {
    this.socket = socket;
    this.maxFrameBytes = maxFrameBytes;
    this.idleTimeoutMs = idleTimeoutMs;
    this.log = log;
    this.logWarn = warn;
    this.onCloseCb = onClose;
    this.id = nextId();
    this.buffer = Buffer.alloc(0);
    this.fragments = new FragmentGuard(maxFrameBytes);
    // 上游还在 TCP 握手时客户端可能已经开始发帧：先排队（上限见 MAX_PENDING_FRAMES），
    // 上游就绪后按序冲洗；上游失败则整体关闭而不是"假装成功"。
    this.upstream = null;
    this.upstreamHandshaking = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.closeHandshakeTimer = null;
    this.closing = false;
    this.closed = false;
    this.idleTimer = null;
    socket.setNoDelay(true);
    socket.on('data', chunk => this._onData(chunk));
    socket.on('error', () => this._finalize('socket_error'));
    socket.on('close', () => this._finalize('socket_closed'));
    this._resetIdle();
  }

  _resetIdle() {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => {
      this.logWarn(`连接 #${this.id} 心跳超时（${idleMsToString(this.idleTimeoutMs)} 未收到任何帧），关闭`);
      this.close(CLOSE_CODE.GOING_AWAY, 'idle timeout');
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  _onData(chunk) {
    if (this.closed) return;
    this._resetIdle();
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    let offset = 0;
    for (;;) {
      const frame = decodeFrame(this.buffer.subarray(offset));
      if (!frame) break;
      // 先用掩码位做检查：客户端帧必须带掩码
      if (!frame.masked) {
        this._protocolClose(CLOSE_CODE.PROTOCOL_ERROR, 'client frames must be masked');
        return;
      }
      if (frame.payload.length > this.maxFrameBytes) {
        this._protocolClose(CLOSE_CODE.TOO_BIG, 'frame too large');
        return;
      }
      offset += frame.consumed;
      if (!this._handleFrame(frame)) return;
    }
    this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
  }

  /** 返回 false 表示连接已终止。 */
  _handleFrame(frame) {
    if (this.closing) {
      if (frame.opcode === OPCODE.CLOSE) this._finalize('close_ack');
      return false;
    }
    if (frame.rsv !== 0) {
      this._protocolClose(CLOSE_CODE.PROTOCOL_ERROR, 'rsv bits must be 0');
      return false;
    }
    switch (frame.opcode) {
      case OPCODE.TEXT:
      case OPCODE.BINARY: {
        const check = this.fragments.onData(frame.opcode);
        if (!check.ok) {
          this._protocolClose(check.code, check.reason);
          return false;
        }
        if (frame.fin) this.fragments.onEnd();
        return this._deliver(frame.opcode, frame.payload);
      }
      case OPCODE.CONTINUATION: {
        const check = this.fragments.onContinuation(frame.payload.length);
        if (!check.ok) {
          this._protocolClose(check.code, check.reason);
          return false;
        }
        if (frame.fin) this.fragments.onEnd();
        return this._deliver(OPCODE.CONTINUATION, frame.payload);
      }
      case OPCODE.PING:
        // RFC 6455 §5.5.3：收到 ping 必须回 pong，并原样带回应用数据
        this._send(OPCODE.PONG, frame.payload);
        return true;
      case OPCODE.PONG:
        return true;
      case OPCODE.CLOSE: {
        const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : CLOSE_CODE.NORMAL;
        // 回同一个 Close，完成关闭握手
        this._send(OPCODE.CLOSE, frame.payload.subarray(0, 2));
        this.closing = true;
        this._finalize(`client_close(${code})`);
        return false;
      }
      default:
        this._protocolClose(CLOSE_CODE.PROTOCOL_ERROR, `unknown opcode ${frame.opcode}`);
        return false;
    }
  }

  _deliver(opcode, payload) {
    const upstream = this.upstream;
    if (!upstream || !upstream.ready) {
      this.logWarn(`连接 #${this.id} 上游未就绪，关闭`);
      this.close(CLOSE_CODE.TRY_AGAIN, 'upstream not ready');
      return false;
    }
    upstream.send(opcode, payload);
    return true;
  }

  /** 服务端 → 客户端：不加掩码。 */
  _send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      /* 写失败由 close 事件接管 */
    }
  }

  /** 上游把数据帧推给客户端（调用方保证未超限）。 */
  relayFromUpstream(opcode, payload) {
    if (this.closed) return;
    this._send(opcode, payload);
  }

  _protocolClose(code, reason) {
    this.logWarn(`连接 #${this.id} 协议错误：${reason}，以 ${code} 关闭`);
    this.close(code, reason);
  }

  /** 主动关闭：发 Close 帧并 end()，2s 内对端不配合就强断。 */
  close(code = CLOSE_CODE.GOING_AWAY, reason = '') {
    if (this.closed) return;
    if (!this.closing) {
      this.closing = true;
      const text = Buffer.from(String(reason), 'utf8').subarray(0, 120);
      const payload = Buffer.allocUnsafe(2 + text.length);
      payload.writeUInt16BE(code, 0);
      text.copy(payload, 2);
      this._send(OPCODE.CLOSE, payload);
      try {
        this.socket.end();
      } catch {
        /* ignore */
      }
      const kill = setTimeout(() => this.socket.destroy(), 2000);
      kill.unref?.();
    }
    this._finalize(`gateway_close(${code})`);
  }

  _finalize(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    if (this.upstream) {
      this.upstream.destroy(`client closed: ${reason}`);
      this.upstream = null;
    }
    if (!this.socket.destroyed) this.socket.destroy();
    this.onCloseCb?.(reason);
  }
}

// ==================== HTTP 服务器 ====================

/**
 * 创建网关服务器（导出给自测与 dev.mjs 用）。
 * @param {object} options 覆盖环境变量的运行时参数，便于测试
 */
export function createGateway(options = {}) {
  const env = options.env || process.env;
  const port = clampInt(options.port ?? env.WS_PORT, 8891, { min: 0, max: 65535 });
  const host = String(options.host ?? env.WS_HOST ?? '127.0.0.1').trim();
  const upstreamUrl = String(options.upstream ?? env.WS_UPSTREAM ?? '').trim();
  const pathPrefixes = String(options.pathPrefixes ?? env.WS_PATH_PREFIX ?? '/realtime/v1')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const maxConnections = clampInt(options.maxConnections ?? env.WS_MAX_CONNECTIONS, 200, {
    min: 1,
    max: 10000,
  });
  const maxFrameBytes = clampInt(options.maxFrameBytes ?? env.WS_MAX_FRAME_BYTES, 1024 * 1024, {
    min: 1024,
    max: 64 * 1024 * 1024,
  });
  const idleTimeoutMs = clampInt(options.idleTimeoutMs ?? env.WS_IDLE_TIMEOUT_MS, 60000, {
    min: 5000,
    max: 24 * 3600 * 1000,
  });
  const info = options.log || logInfo;
  const warn = options.logWarn || logWarn;
  const echoMode = !upstreamUrl;

  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`WS_HOST 只允许回环地址（127.0.0.1 / localhost / ::1），当前为 "${host}"`);
  }
  if (!echoMode && !/^wss?:\/\//i.test(upstreamUrl)) {
    throw new Error('WS_UPSTREAM 必须是 ws:// 或 wss:// 地址');
  }

  const startedAt = nowMs();
  const peers = new Set();

  function healthzBody() {
    return {
      ok: true,
      uptime: Math.round((nowMs() - startedAt) / 1000),
      connections: peers.size,
      maxConnections,
      maxFrameBytes,
      idleTimeoutMs,
      upstream: echoMode ? 'echo' : redactEndpoint(upstreamUrl),
    };
  }

  function rejectUpgrade(socket, status, text, extraHeaders = {}) {
    if (socket.destroyed) return;
    const body = `${text}\n`;
    const lines = [
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}`,
      'Connection: close',
      'Content-Type: text/plain; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    socket.end(lines.join('\r\n') + body);
    setTimeout(() => socket.destroy(), 1000).unref?.();
  }

  function pathAllowed(pathname) {
    return pathPrefixes.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
  }

  function onUpgrade(req, socket, head) {
    if (peers.size >= maxConnections) {
      // 超并发：握手前拒绝
      rejectUpgrade(socket, 503, 'websocket gateway: too many connections', { 'Retry-After': '5' });
      return;
    }
    const upgrade = String(headerValue(req.headers.upgrade) || '').toLowerCase();
    const connection = String(headerValue(req.headers.connection) || '').toLowerCase();
    const key = headerValue(req.headers['sec-websocket-key']);
    const version = String(headerValue(req.headers['sec-websocket-version']) || '');

    if (upgrade !== 'websocket' || !connection.split(',').map(s => s.trim()).includes('upgrade')) {
      rejectUpgrade(socket, 426, 'websocket gateway: upgrade required', { Upgrade: 'websocket' });
      return;
    }
    if (version !== '13' || !key) {
      rejectUpgrade(socket, 400, 'websocket gateway: bad websocket handshake', {
        'Sec-WebSocket-Version': '13',
      });
      return;
    }

    // 路径白名单：只看 pathname。日志永远不打印 query（可能含 access_token）
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'websocket gateway: bad path');
      return;
    }
    if (!pathAllowed(pathname)) {
      warn(`拒绝路径 ${pathname.slice(0, 120)}（不在白名单 ${pathPrefixes.join(', ')}）`);
      rejectUpgrade(socket, 404, 'websocket gateway: path not allowed');
      return;
    }

    const accept = acceptKeyFor(key);
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    socket.removeAllListeners('timeout');

    const identify = () => `#${peer.id}`;
    const peer = new ClientPeer(socket, {
      maxFrameBytes,
      idleTimeoutMs,
      log: info,
      warn,
      onClose: reason => {
        if (peers.delete(peer)) {
          info(`连接 ${identify()} 关闭（${reason}），并发 ${peers.size}/${maxConnections}`);
        }
      },
    });
    peers.add(peer);
    info(`连接 ${identify()} 已接受：path=${pathname}，并发 ${peers.size}/${maxConnections}`);

    // 透传上游握手需要的头：Supabase Realtime 需要 apikey / Authorization，
    // 浏览器会带 Origin。网关不读取这些值，只做搬运。
    const forwardHeaders = [];
    const passThrough = ['authorization', 'apikey', 'origin', 'user-agent', 'x-client-info', 'accept-language'];
    for (const name of passThrough) {
      const value = headerValue(req.headers[name]);
      if (value) forwardHeaders.push([name.replace(/(^|-)([a-z])/g, (m, p1, p2) => p1 + p2.toUpperCase()), value]);
    }
    // 浏览器不能自定义 Sec-WebSocket-Protocol；Supabase 需要 realtime 子协议时可在此追加，
    // 目前透传客户端请求的 subprotocol，让前端照样能拿到 101 的 Sec-WebSocket-Protocol。
    const requestedProtocols = headerValue(req.headers['sec-websocket-protocol']);
    if (requestedProtocols) {
      forwardHeaders.push(['Sec-WebSocket-Protocol', requestedProtocols]);
    }

    if (echoMode) {
      // 演示模式：回显。（onClose 里已经调 upstream.destroy，这里让 echo 保持简单）
      let echoClosed = false;
      peer.upstream = {
        get ready() {
          return !echoClosed;
        },
        send(opcode, payload) {
          if (echoClosed) return;
          if (opcode === OPCODE.TEXT || opcode === OPCODE.BINARY) peer.relayFromUpstream(opcode, payload);
        },
        destroy() {
          echoClosed = true;
        },
      };
      return;
    }

    peer.upstream = new Upstream({
      url: upstreamUrl,
      headers: forwardHeaders,
      maxFrameBytes,
      idleTimeoutMs,
      log: message => info(`连接 ${identify()} ${redactEndpoint(upstreamUrl)}：${message}`),
      warn,
      onMessage: (opcode, payload) => peer.relayFromUpstream(opcode, payload),
      onClose: reason => {
        // 上游先断：通知客户端并关闭（客户端 #id 可能已不存在，peer.close 内部幂等）
        if (!peer.closed) {
          peer.close(
            reason.startsWith('client closed') ? CLOSE_CODE.NORMAL : CLOSE_CODE.TRY_AGAIN,
            reason.startsWith('client closed') ? '' : 'upstream closed',
          );
        }
      },
    });

    // 握手响应之后可能已有数据（HTTP 解析器已把 head 交给我们）
    if (head && head.length) socket.unshift(head);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const body = JSON.stringify(healthzBody());
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('websocket gateway: not found\n');
  });

  server.on('upgrade', onUpgrade);
  // 注意：http.Server 默认不启用 requestTimeout 对 upgrade 的影响，但 keepAliveTimeout 仍生效
  server.on('clientError', (err, socket) => {
    if (socket.writable && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  server.gateway = {
    info() {
      return {
        port,
        host,
        upstream: echoMode ? 'echo' : redactEndpoint(upstreamUrl),
        echoMode,
        pathPrefixes,
        maxConnections,
        maxFrameBytes,
        idleTimeoutMs,
        connections: peers.size,
      };
    },
    closeAll() {
      for (const peer of [...peers]) peer.close(CLOSE_CODE.GOING_AWAY, 'server shutdown');
    },
  };

  return server;
}

// ==================== 直接运行入口 ====================

function main() {
  let server;
  try {
    server = createGateway();
  } catch (error) {
    logWarn(`启动失败：${error.message}`);
    process.exit(1);
  }
  const cfg = server.gateway.info();
  const listening = () => {
    const addr = server.address();
    logInfo(`监听 http://${cfg.host}:${addr.port}`);
    if (cfg.echoMode) {
      logInfo('演示模式：未设置 WS_UPSTREAM，文本帧将原样回显（仅用于本机联调）');
    } else {
      logInfo(`上游 ${cfg.upstream}（query 已打码；网关不读取其中任何 token）`);
    }
    logInfo(
      `路径白名单 ${cfg.pathPrefixes.join(', ')}；并发上限 ${cfg.maxConnections}；` +
        `单帧上限 ${cfg.maxFrameBytes}B；心跳超时 ${cfg.idleTimeoutMs}ms`,
    );
    logInfo(`健康检查 http://${cfg.host}:${addr.port}/healthz`);
  };
  server.on('error', error => {
    if (error.code === 'EADDRINUSE') logWarn(`端口 ${cfg.port} 被占用，换个端口：WS_PORT=8892 node ws/gateway.mjs`);
    else logWarn(`服务器错误：${error.message}`);
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, listening);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    logInfo('收到停止信号，关闭全部连接…');
    server.close(() => process.exit(0));
    server.gateway.closeAll();
    // 兜底：2.5s 后强退，避免个别连接把进程挂住
    setTimeout(() => process.exit(0), 2500).unref?.();
  };
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
}

// 判断是否被直接执行（node backend/ws/gateway.mjs）
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (process.env.WS_GATEWAY_NO_AUTOSTART !== '1' && isMainModule()) {
  main();
}

export { WS_GUID, OPCODE, CLOSE_CODE, FragmentGuard, Upstream, ClientPeer };
