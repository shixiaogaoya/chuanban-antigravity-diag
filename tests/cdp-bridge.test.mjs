import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CdpDiagBridge } from '../src/sidecar/cdp-bridge.mjs';

function encodeWsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ''), 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function decodeWsFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let cursor = offset + 2;

    if (payloadLen === 126) {
      if (cursor + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (payloadLen === 127) {
      if (cursor + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }

    const maskBytes = masked ? 4 : 0;
    if (cursor + maskBytes + payloadLen > buffer.length) break;
    const maskKey = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskBytes;

    const raw = Buffer.from(buffer.subarray(cursor, cursor + payloadLen));
    if (maskKey) {
      for (let i = 0; i < raw.length; i += 1) {
        raw[i] ^= maskKey[i & 3];
      }
    }
    frames.push({ opcode, payload: raw });
    offset = cursor + payloadLen;
  }
  return { frames, rest: buffer.subarray(offset) };
}

function startMockCdpServer({ onWsMessage, onWsUpgrade } = {}) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if ((req.url || '').split('?')[0] === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(server.targets || []));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    );
    sockets.add(socket);
    const sendJson = (obj) => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(0x1, JSON.stringify(obj)));
      }
    };
    const urlPath = (req.url || '').split('?')[0];
    onWsUpgrade?.({ urlPath, socket, sendJson });

    let recvBuf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      const { frames, rest } = decodeWsFrames(recvBuf);
      recvBuf = rest;
      for (const f of frames) {
        if (f.opcode === 0x8) {
          try {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
          } catch {}
          continue;
        }
        if (f.opcode === 0x9) {
          socket.write(encodeWsFrame(0xA, f.payload));
          continue;
        }
        if (f.opcode === 0x1) {
          let msg = null;
          try {
            msg = JSON.parse(f.payload.toString('utf8'));
          } catch {}
          if (msg) {
            onWsMessage?.({ urlPath, msg, socket, sendJson });
          }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  server.targets = [];
  server.closeAll = async () => {
    for (const s of sockets) {
      try {
        s.destroy();
      } catch {}
    }
    sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  };
  return server;
}

test('CdpDiagBridge handles attach, bindings, theme/rpc/update messages, quota eval, non-host detach, and socket drop', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-cdp-'));
  const portFile = path.join(tmp, 'DevToolsActivePort');
  const bindingsAdded = [];
  const evalLog = [];
  let hostWsSend = null;
  let dropOnQuota = false;

  const server = startMockCdpServer({
    onWsUpgrade: ({ urlPath, sendJson }) => {
      if (urlPath === '/devtools/page/host-1') {
        hostWsSend = sendJson;
      }
    },
    onWsMessage: ({ urlPath, msg, socket, sendJson }) => {
      const id = msg.id;
      if (msg.method === 'Runtime.enable') {
        sendJson({ id, result: {} });
        return;
      }
      if (msg.method === 'Runtime.addBinding') {
        bindingsAdded.push(msg.params?.name);
        sendJson({ id, result: {} });
        return;
      }
      if (msg.method === 'Runtime.evaluate') {
        const expr = String(msg.params?.expression || '');
        evalLog.push({ urlPath, expr });
        if (expr.includes('vscode-file:')) {
          const val = urlPath.includes('nonhost') ? 'non_host' : 'host';
          sendJson({ id, result: { result: { value: val } } });
          return;
        }
        if (expr.includes('retrieveUserQuotaSummary')) {
          if (dropOnQuota) {
            socket.destroy();
            return;
          }
          sendJson({
            id,
            result: {
              result: {
                value: {
                  ok: true,
                  tier: 'Pro',
                  groups: [{ poolKey: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.81, resetSec: 1796215000 }] }]
                }
              }
            }
          });
          return;
        }
        sendJson({ id, result: { result: { value: null } } });
      }
    }
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    fs.writeFileSync(portFile, `${port}\nignored-token\n`, 'utf8');

    server.targets = [
      {
        id: 'dev-ignored',
        type: 'page',
        title: 'Launchpad',
        url: 'devtools://devtools/bundled/inspector.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/dev-ignored`
      },
      {
        id: 'nonhost-2',
        type: 'page',
        title: 'Embedded Preview',
        url: 'vscode-file://vscode-app/panel.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/nonhost-2`
      },
      {
        id: 'host-1',
        type: 'page',
        title: 'Antigravity',
        url: 'vscode-file://vscode-app/workbench.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/host-1`
      }
    ];

    const rpcCalls = [];
    const bridge = new CdpDiagBridge({
      getPortFiles: () => [portFile],
      hostProbeTimeoutMs: 1500,
      onRpc: async (method, params) => {
        rpcCalls.push({ method, params });
        return { pong: params?.val ?? 1 };
      }
    });

    await bridge.pollOnce();
    assert.equal(bridge.getConnectedCount(), 1);
    assert.equal(bridge.skippedTargets.has('nonhost-2'), true);
    assert.deepEqual(bindingsAdded.sort(), ['__agDiagRpc', '__agDiagTheme']);

    // Host pushes __agDiagTheme with oklch + disallowed url()
    hostWsSend({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agDiagTheme',
        payload: JSON.stringify({
          isDark: false,
          uiLang: 'en',
          vars: {
            '--background': 'oklch(0.96 0.01 90)',
            '--bad': 'url(https://evil.example/a.png)'
          }
        })
      }
    });
    await new Promise((r) => setTimeout(r, 40));
    const cachedTheme = bridge.getCachedHostTheme();
    assert.equal(cachedTheme.seq, 1);
    assert.equal(cachedTheme.uiLang, 'en');
    assert.equal(cachedTheme.hostTheme.isDark, false);
    assert.deepEqual(cachedTheme.hostTheme.vars, { '--background': 'oklch(0.96 0.01 90)' });

    // fetchHostQuota round-trip
    const quota = await bridge.fetchHostQuota({ force: true, timeoutMs: 2000 });
    assert.equal(quota.ok, true);
    assert.equal(quota.tier, 'Pro');
    assert.equal(quota.groups[0].poolKey, 'Gemini');

    // __agDiagRpc invokes onRpc and sends escaped reply to host page
    hostWsSend({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agDiagRpc',
        payload: JSON.stringify({ reqId: 'rpc-99', method: 'ping', params: { val: 42 } })
      }
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(rpcCalls, [{ method: 'ping', params: { val: 42 } }]);
    const rpcReplyEval = evalLog.find((e) => e.expr.includes('__ag_on_diag_rpc') && e.expr.includes('rpc-99'));
    assert.ok(rpcReplyEval, 'Expected RPC callback evaluation');
    assert.ok(rpcReplyEval.expr.includes('42'));

    // broadcastUpdateStatus escapes line separators cleanly
    await bridge.broadcastUpdateStatus({ updateAvailable: true, latestVersion: '3.0.9', note: 'a\u2028b' });
    const updEval = evalLog.find((e) => e.expr.includes('__ag_diag_on_update_status') && e.expr.includes('3.0.9'));
    assert.ok(updEval, 'Expected update broadcast evaluation');
    assert.equal(updEval.expr.includes('\u2028'), false);

    // Sudden socket close during fetchHostQuota must resolve cleanly to { ok: false } without throwing
    dropOnQuota = true;
    const dropped = await bridge.fetchHostQuota({ force: true, timeoutMs: 2000 });
    assert.equal(dropped.ok, false);
    assert.equal(bridge.getConnectedCount(), 0);

    bridge.stop();
  } finally {
    await server.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
