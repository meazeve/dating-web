/**
 * 网关端到端自测（零第三方依赖：node:net / node:crypto / node:http / node:assert）。
 *
 * 用法：
 *   node backend/scripts/selftest-ws.mjs
 *   node backend/scripts/selftest-ws.mjs --verbose
 *
 * 设计：
 *  - 本文件内实现一个最小 WS 客户端（ClientConn）与最小假上游（startFakeUpstream），
 *    两者都直接用原始 TCP 手写 RFC 6455，不依赖任何 ws 包。
 *  - 每个用例独立起一套 "假上游 + 网关"，跑完立即关掉，保证不残留进程。
 *  - 网关以子进程方式启动（node ws/gateway.mjs），验证的是真正的启动入口，
 *    而不是 import 进来的内部函数。子进程统一登记在 children，退出时（含异常）全部 kill。
 *
 * 退出码：全部通过 0，有失败 1。
 */

import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_FILE = path.join(__dirname, '..', 'ws', 'gateway.mjs');
const VERBOSE = process.argv.includes('--verbose');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// 所有子进程 / 套接字统一登记，任何情况下都清理干净
const children = new Set();
const pendingSockets = new Set();
const upstreamSockets = new Set();

function cleanupAll() {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  children.clear();
  for (const socket of pendingSockets) {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
  pendingSockets.clear();
}

process.on('exit', cleanupAll);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    cleanupAll();
    process.exit(130);
  });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ==================== 帧编解码（与网关实现相互独立，手写）====================

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** 编一帧。mask=true 表示"客户端帧"（必有掩码）。 */
function frame(opcode, payload = Buffer.alloc(0), { mask = true, fin = true } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const parts = [];
  parts.push(Buffer.from([(fin ? 0x80 : 0) | opcode]));
  const mbit = mask ? 0x80 : 0;
  if (data.length < 126) {
    parts.push(Buffer.from([mbit | data.length]));
  } else if (data.length < 65536) {
    const b = Buffer.alloc(3);
    b[0] = mbit | 126;
    b.writeUInt16BE(data.length, 1);
    parts.push(b);
  } else {
    const b = Buffer.alloc(9);
    b[0] = mbit | 127;
    b.writeBigUInt64BE(BigInt(data.length), 1);
    parts.push(b);
  }
  if (!mask) {
    parts.push(data);
    return Buffer.concat(parts);
  }
  const key = crypto.randomBytes(4);
  parts.push(key);
  const body = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i += 1) body[i] = data[i] ^ key[i & 3];
  parts.push(body);
  return Buffer.concat(parts);
}

function parseFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  let key = null;
  if (masked) {
    if (buf.length < off + 4) return null;
    key = buf.subarray(off, off + 4);
    off += 4;
  }
  if (buf.length < off + len) return null;
  const raw = buf.subarray(off, off + len);
  const payload = Buffer.from(raw);
  if (masked) for (let i = 0; i < len; i += 1) payload[i] = raw[i] ^ key[i & 3];
  return { fin, opcode, masked, payload, consumed: off + len };
}

/** 一个等待中的"消息到达"句柄：支持 await next()。 */
function createMessageQueue() {
  let frames = [];
  let waiters = [];
  let ended = false;
  const push = item => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(item);
    else frames.push(item);
  };
  return {
    push,
    next(timeoutMs = 3000) {
      if (frames.length) return Promise.resolve(frames.shift());
      if (ended) return Promise.reject(new Error('socket ended before message'));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex(w => w.resolve === resolve);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待帧超时（${timeoutMs}ms）`));
        }, timeoutMs);
        waiters.push({
          resolve: value => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      });
    },
    end(item = { type: 'end' }) {
      ended = true;
      for (const waiter of waiters.splice(0)) waiter.resolve(item);
    },
    get ended() {
      return ended;
    },
    reset() {
      frames = [];
    },
  };
}

// ==================== 最小 WS 客户端 ====================

class ClientConn {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.closeInfo = null;
    this.queue = createMessageQueue();
    socket.on('data', chunk => this._onData(chunk));
    socket.on('close', () => {
      this.closed = true;
      this.queue.end({ type: 'end' });
    });
    socket.on('error', () => {});
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const f = parseFrame(this.buffer);
      if (!f) return;
      this.buffer = this.buffer.subarray(f.consumed);
      if (f.opcode === OP.PING) {
        this.send(OP.PONG, f.payload);
        continue;
      }
      if (f.opcode === OP.PONG) {
        this.queue.push({ type: 'pong', payload: f.payload });
        continue;
      }
      if (f.opcode === OP.CLOSE) {
        const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
        this.closeInfo = { code, reason: f.payload.subarray(2).toString('utf8') };
        // 回一个 Close（如果还没回过）
        if (!this.closed && !this._sentClose) {
          this._sentClose = true;
          this.socket.write(frame(OP.CLOSE, f.payload.subarray(0, 2)));
        }
        this.queue.push({ type: 'close', ...this.closeInfo });
        this.socket.end();
        continue;
      }
      this.queue.push({ type: 'data', opcode: f.opcode, payload: f.payload, text: f.payload.toString('utf8') });
    }
  }

  send(opcode, payload) {
    if (this.closed) return false;
    this.socket.write(frame(opcode, payload));
    return true;
  }

  sendText(text) {
    return this.send(OP.TEXT, Buffer.from(text, 'utf8'));
  }

  sendPing(payload = Buffer.alloc(0)) {
    return this.send(OP.PING, payload);
  }

  sendClose(code = 1000, reason = '') {
    const reasonBuf = Buffer.from(reason, 'utf8');
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this._sentClose = true;
    return this.send(OP.CLOSE, payload);
  }

  /** 等到收到 close 帧或套接字断开，返回关闭信息（code 可能为 undefined，表示没收到 Close 帧） */
  async waitClose(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('等待关闭超时');
      const item = await this.queue.next(remaining); // message：close / end
      if (item.type === 'close') return { code: item.code, reason: item.reason, graceful: true };
      if (item.type === 'end') return { code: undefined, reason: '', graceful: false };
      // 其它帧（如 pong）继续等
    }
  }

  destroy() {
    this.socket.destroy();
  }
}

/**
 * 发起一次 WS 握手。
 * 返回 { status, headers, conn }；status!==101 时 conn 为 null。
 */
function wsClientConnect({ port, host = '127.0.0.1', path: reqPath = '/realtime/v1', headers = {}, rawRequest = null }) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect({ host, port });
    pendingSockets.add(socket);
    socket.setNoDelay(true);
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      pendingSockets.delete(socket);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('握手超时')), 5000);
    let buffer = Buffer.alloc(0);
    socket.on('error', err => fail(err));
    socket.on('close', () => {
      if (settled) return;
      clearTimeout(timer);
      fail(new Error('握手阶段连接被关闭'));
    });
    socket.once('connect', () => {
      let request;
      if (rawRequest) {
        request = rawRequest(key);
      } else {
        const lines = [
          `GET ${reqPath} HTTP/1.1`,
          `Host: ${host}:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
          '',
          '',
        ];
        request = lines.join('\r\n');
      }
      socket.write(request);
    });
    socket.on('data', function onHandshakeData(chunk) {
      if (settled) return;
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      clearTimeout(timer);
      settled = true;
      socket.removeListener('data', onHandshakeData);
      const head = buffer.subarray(0, end).toString('latin1').split('\r\n');
      const status = Number((head.shift() || '').split(' ')[1]);
      const respHeaders = {};
      for (const line of head) {
        const idx = line.indexOf(':');
        if (idx > 0) respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      const rest = buffer.subarray(end + 4);
      if (status !== 101) {
        // 非 101：收集一点 body 方便排查，然后吃掉连接
        const body = rest.toString('utf8');
        pendingSockets.delete(socket);
        socket.destroy();
        resolve({ status, headers: respHeaders, body, conn: null, key });
        return;
      }
      const conn = new ClientConn(socket);
      if (rest.length) conn._onData(rest);
      resolve({ status, headers: respHeaders, conn, key });
    });
  });
}

// ==================== 假上游（原始 TCP 上的最小 WS 服务端）=====================

/**
 * 假上游行为：
 *  - TEXT 帧：回一条 `echo:<原文本>`
 *  - 另外主动推一条 `hi from upstream`（证明服务端主动推流也能透传）
 *  - PING：回 PONG
 *  - CLOSE：回 CLOSE
 *  - 会记录收到的帧（仅用于测试断言，不用于生产）
 */
function startFakeUpstream({ echoTag = 'echo' } = {}) {
  const state = {
    received: [],
    connections: 0,
    handshakeHeaders: [],
  };
  const server = net.createServer(socket => {
    pendingSockets.add(socket);
    upstreamSockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => {
      pendingSockets.delete(socket);
      upstreamSockets.delete(socket);
    });
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    let first = true;
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end === -1) return;
        const head = buffer.subarray(0, end).toString('latin1').split('\r\n');
        const requestLine = head.shift() || '';
        const reqHeaders = {};
        for (const line of head) {
          const idx = line.indexOf(':');
          if (idx > 0) reqHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        state.handshakeHeaders.push({ requestLine, headers: reqHeaders });
        buffer = buffer.subarray(end + 4);
        const accept = wsAccept(reqHeaders['sec-websocket-key']);
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        upgraded = true;
        state.connections += 1;
      }
      for (;;) {
        const f = parseFrame(buffer);
        if (!f) break;
        buffer = buffer.subarray(f.consumed);
        if (f.opcode === OP.CLOSE) {
          const code = f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005;
          state.received.push({ type: 'close', code });
          socket.write(frame(OP.CLOSE, f.payload.subarray(0, 2), { mask: false }));
          socket.end();
          continue;
        }
        if (f.opcode === OP.PING) {
          state.received.push({ type: 'ping', text: f.payload.toString('utf8') });
          socket.write(frame(OP.PONG, f.payload, { mask: false }));
          continue;
        }
        if (f.opcode === OP.TEXT) {
          const text = f.payload.toString('utf8');
          state.received.push({ type: 'text', text, masked: f.masked });
          socket.write(frame(OP.TEXT, Buffer.from(`${echoTag}:${text}`, 'utf8'), { mask: false }));
          if (first) {
            first = false;
            socket.write(frame(OP.TEXT, 'hi from upstream', { mask: false }));
          }
        }
      }
    };
    socket.on('data', onData);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        state,
        close: () =>
          new Promise(done => {
            // 先打断仍在连着的上游侧套接字，再关监听，保证不留残留连接
            for (const s of upstreamSockets) s.destroy();
            upstreamSockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

// ==================== 启动网关子进程 ====================

/**
 * 起一个网关子进程，等它在 stdout 上打印监听端口。
 * 为了不和外层 dev 环境串味，子进程环境会被清成只含必要变量。
 */
function startGateway({ port, upstream, extraEnv = {}, childEnv = {} } = {}) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ...extraEnv,
    WS_GATEWAY_PORT_OVERRIDE: '1',
  };
  if (port !== undefined) env.WS_PORT = String(port);
  if (upstream !== undefined) env.WS_UPSTREAM = upstream;
  const child = spawn(process.execPath, [GATEWAY_FILE], { env: { ...process.env, ...env, ...childEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const logs = { stdout: '', stderr: '' };
  child.stdout.on('data', d => {
    logs.stdout += d.toString('utf8');
    if (VERBOSE) process.stdout.write(`    [gw] ${d.toString('utf8').trimEnd()}\n`);
  });
  child.stderr.on('data', d => {
    logs.stderr += d.toString('utf8');
    if (VERBOSE) process.stdout.write(`    [gw!] ${d.toString('utf8').trimEnd()}\n`);
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`网关启动超时\n${logs.stdout}\n${logs.stderr}`)), 8000);
    const check = () => {
      const m = /监听 http:\/\/[^:]+:(\d+)/.exec(logs.stdout);
      if (m) {
        clearTimeout(timer);
        const actualPort = Number(m[1]);
        resolve({
          port: actualPort,
          child,
          logs,
          stop: () =>
            new Promise(done => {
              if (child.exitCode !== null || child.signalCode !== null) return done();
              child.once('exit', () => done());
              child.kill();
              setTimeout(() => child.kill('SIGKILL'), 2000).unref?.();
            }),
        });
        return;
      }
      if (child.exitCode !== null) {
        clearTimeout(timer);
        reject(new Error(`网关提前退出（code=${child.exitCode}）\n${logs.stdout}\n${logs.stderr}`));
      }
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.on('exit', check);
  });
}

/** 取一个空闲端口（listen:0 拿完立即释放，存在极小竞争窗口，测试中可接受）。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: 3000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('timeout', () => req.destroy(new Error('healthz 超时')));
    req.on('error', reject);
  });
}

// ==================== 用例定义 ====================

const results = [];

async function runCase(name, fn) {
  const started = Date.now();
  process.stdout.write(`▶ ${name}\n`);
  try {
    const detail = await fn();
    const ms = Date.now() - started;
    results.push({ name, ok: true, detail: detail || 'ok', ms });
    process.stdout.write(`  ✅ 通过（${ms}ms）${detail ? `：${detail}` : ''}\n`);
  } catch (error) {
    const ms = Date.now() - started;
    results.push({ name, ok: false, detail: error.message, ms });
    process.stdout.write(`  ❌ 失败（${ms}ms）：${error.message}\n`);
  }
}

async function main() {
  process.stdout.write(`WS 网关自测（Node ${process.version}）\n\n`);

  // ---------- 1. 握手 ----------
  await runCase('1. 握手返回 101 且 Sec-WebSocket-Accept 正确', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { status, headers, key, conn } = await wsClientConnect({ port: gw.port });
      assert.equal(status, 101, `期望 101，实际 ${status}`);
      const expected = wsAccept(key);
      assert.equal(headers['sec-websocket-accept'], expected, 'Sec-WebSocket-Accept 不匹配');
      assert.equal((headers.upgrade || '').toLowerCase(), 'websocket');
      assert.match(headers.connection || '', /upgrade/i);
      conn.sendClose(1000);
      await conn.waitClose(3000);
      return `101，accept=${headers['sec-websocket-accept'].slice(0, 12)}…（与本地 sha1 计算一致）`;
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 2. 文本帧透传 ----------
  await runCase('2. 文本帧（带掩码）→ 假上游 → 回显文本正确', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      const sent = '{\u0022event\u0022:\u0022test\u0022,\u0022payload\u0022:{\u0022中文\u0022:\u0022ok\u0022}}';
      conn.sendText(sent);
      const first = await conn.queue.next(3000);
      assert.equal(first.type, 'data', `期望数据帧，实际 ${first.type}`);
      assert.equal(first.text, 'hi from upstream', '上游主动推送的文本未透传');
      const second = await conn.queue.next(3000);
      assert.equal(second.text, `echo:${sent}`, '回显内容不一致');
      // 假上游收到的是已解掩码的原文，且记录到 masked=true
      const got = up.state.received.find(r => r.type === 'text');
      assert.equal(got.text, sent, '上游收到的文本与客户端发送不完全一致');
      assert.equal(got.masked, true, '客户端帧未带掩码');
      conn.sendClose(1000);
      await conn.waitClose(3000);
      const bytes = Buffer.byteLength(sent, 'utf8');
      return `推送 "hi from upstream" + 回显 ${bytes}B（含中文）逐字节一致；上游记录 masked=true`;
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 3. ping / pong ----------
  await runCase('3. 发送 ping → 收到 pong（payload 原样带回）', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      conn.sendPing(Buffer.from('ping-data'));
      const item = await conn.queue.next(3000);
      assert.equal(item.type, 'pong', `期望 pong，实际 ${item.type}`);
      assert.equal(item.payload.toString('utf8'), 'ping-data', 'pong 未带回 ping 的 payload');
      conn.sendClose(1000);
      await conn.waitClose(3000);
      return 'pong 已被网关在客户端侧应答，payload="ping-data" 一致';
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 4. close ----------
  await runCase('4. 发送 close → 收到回应的 close(1000) 并干净断开', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      conn.sendClose(1000, 'bye');
      const info = await conn.waitClose(3000);
      assert.equal(info.graceful, true, '没有收到服务端回应的 Close 帧（连接被直接断开）');
      assert.equal(info.code, 1000, `期望 1000，实际 ${info.code}`);
      await sleep(150); // 等上游侧关闭
      const upClose = up.state.received.find(r => r.type === 'close');
      assert.ok(upClose, '网关未向上游发起关闭，上游可能成了孤儿连接');
      return '客户端收到 close(1000)；网关同时关闭了上游连接（上游记录到 close 帧）';
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 5. 超限帧 ----------
  await runCase('5. 发送 1.5MB 超限帧 → 连接被关闭（1009）', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      const big = Buffer.alloc(Math.round(1.5 * 1024 * 1024), 0x61); // 1572864 字节 > 1MB
      conn.send(OP.TEXT, big);
      const info = await conn.waitClose(5000);
      assert.equal(info.graceful, true, '超限帧未收到 Close 帧（连接被直接断开）');
      assert.equal(info.code, 1009, `期望 1009（message too big），实际 ${info.code}`);
      await sleep(100);
      const leaked = up.state.received.some(r => r.type === 'text');
      assert.equal(leaked, false, '超限帧被转发到了上游');
      return `收到 close(1009, "${info.reason}")，超限帧未被转发`;
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 6. /healthz ----------
  await runCase('6. GET /healthz → 200 且返回 {ok:true, uptime, connections}', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      await sleep(100);
      const res = await httpGet(gw.port, '/healthz');
      assert.equal(res.status, 200, `期望 200，实际 ${res.status}`);
      const body = JSON.parse(res.body);
      assert.equal(body.ok, true);
      assert.equal(typeof body.uptime, 'number');
      assert.equal(typeof body.connections, 'number');
      assert.equal(body.connections, 1, `期望 1 个连接，实际 ${body.connections}`);
      assert.ok(!('token' in body) && !/jwt|secret/i.test(res.body), 'healthz 不应暴露敏感字段');
      conn.sendClose(1000);
      await conn.waitClose(3000);
      await sleep(100);
      const after = JSON.parse((await httpGet(gw.port, '/healthz')).body);
      assert.equal(after.connections, 0, '关闭后连接数未归零');
      return `connections: 1 → 0，uptime=${body.uptime}s`;
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 附加：路径白名单 ----------
  await runCase('7.（附加）非白名单路径 → 拒绝升级（404）', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const res = await wsClientConnect({ port: gw.port, path: '/admin/whatever' });
      assert.equal(res.status, 404, `期望 404，实际 ${res.status}`);
      return 'GET /admin/whatever → 404';
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 附加：query 里的 token 不进日志 ----------
  await runCase('8.（附加）URL query 里的 access_token 不出现在网关日志里', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    const secret = `SELFTEST_TOKEN_${crypto.randomBytes(8).toString('hex')}`;
    try {
      const { conn } = await wsClientConnect({
        port: gw.port,
        path: `/realtime/v1/websocket?vsn=1.0.0&access_token=${secret}`,
      });
      conn.sendText('hello');
      await conn.queue.next(3000);
      conn.sendClose(1000);
      await conn.waitClose(3000);
      await sleep(150);
      const combined = `${gw.logs.stdout}${gw.logs.stderr}`;
      assert.ok(!combined.includes(secret), '网关日志里出现了 access_token 的值');
      // 上游应收到完整 query（透传给 Supabase），证明只是日志不记、不是不转发
      const upstreamLine = up.state.handshakeHeaders[0]?.requestLine || '';
      assert.ok(upstreamLine.includes(secret), '网关没有把 query 透传给上游');
      return '网关日志无 token；上游请求行保留了 query（透传不受影响）';
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 附加：未带掩码的客户端帧被拒绝 ----------
  await runCase('9.（附加）客户端未带掩码的帧 → 协议错误关闭（1002）', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      conn.socket.write(frame(OP.TEXT, Buffer.from('unmasked!'), { mask: false }));
      const info = await conn.waitClose(3000);
      assert.equal(info.code, 1002, `期望 1002，实际 ${info.code}`);
      return `收到 close(1002, "${info.reason}")`;
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 附加：分片 ----------
  await runCase('10.（附加）分片帧 text + continuation 按帧原样透传到上游', async () => {
    const up = await startFakeUpstream();
    const gw = await startGateway({ port: 0, upstream: `ws://127.0.0.1:${up.port}` });
    try {
      const { conn } = await wsClientConnect({ port: gw.port });
      conn.socket.write(frame(OP.TEXT, Buffer.from('part1-'), { fin: false }));
      conn.socket.write(frame(OP.CONT, Buffer.from('part2'), { fin: true }));
      // 假上游把每个 TEXT 帧回一条；分片首帧 opcode 是 TEXT → 收到 "echo:part1-"
      const a = await conn.queue.next(3000);
      const b = await conn.queue.next(3000);
      assert.equal(a.text, 'hi from upstream');
      assert.equal(b.text, 'echo:part1-');
      const texts = up.state.received.filter(r => r.type === 'text').map(r => r.text);
      assert.deepEqual(texts, ['part1-', 'part2'], '上游收到的两段分片顺序/内容不对');
      conn.sendClose(1000);
      await conn.waitClose(3000);
      return '上游依次收到 "part1-"、"part2" 两个帧（网关不聚合、不拆分）';
    } finally {
      await gw.stop();
      await up.close();
    }
  });

  // ---------- 汇总 ----------
  const passed = results.filter(r => r.ok).length;
  process.stdout.write(`\n====== 汇总：${passed}/${results.length} 通过 ======\n`);
  for (const r of results) {
    process.stdout.write(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.ms}ms)\n`);
  }
  if (passed !== results.length) {
    process.stdout.write('\n有失败用例，退出码 1\n');
    process.exitCode = 1;
  }
  cleanupAll();
}

main()
  .catch(error => {
    process.stderr.write(`自测脚本异常：${error.stack || error.message}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    cleanupAll();
  });

// 兜底：整体 90s 不结束就强退，避免 CI / 本机卡住（正常情况下用不到）
const watchdog = setTimeout(() => {
  process.stderr.write('自测整体超时（90s），强制退出\n');
  cleanupAll();
  process.exitCode = 1;
  process.exit(1);
}, 90000);
watchdog.unref();
