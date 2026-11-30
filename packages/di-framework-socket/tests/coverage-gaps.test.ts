import { describe, expect, test } from 'bun:test';
import dgram from 'node:dgram';
import { Container, useContainer } from '@di-framework/core';
import { WebSocket as WsWebSocket } from 'ws';
import { createUdpSocket } from '../src/adapters/node-udp.ts';
import { createWebSocketServer } from '../src/adapters/node-websocket.ts';
import { duplexFromWebSocket } from '../src/adapters/workers/duplex.ts';
import { HibernatableSocketHub } from '../src/adapters/workers/hibernatable.ts';
import { createWorkerWebSocketUpgrade } from '../src/adapters/workers/upgrade.ts';
import { binaryFrame, textFrame } from '../src/core/frame.ts';
import {
  decodeUdpEnvelope,
  encodeLengthPrefix,
  encodeUdpEnvelope,
  LengthPrefixFramer,
} from '../src/core/framing.ts';
import { createMemoryDuplexPair } from '../src/core/memory-duplex.ts';
import { stopSocketGateways } from '../src/decorators.ts';
import { AeadChannel } from '../src/security/aead.ts';
import { base64UrlEncode } from '../src/security/bytes.ts';
import { SecureHandshakeConsumer, SecureHandshakeProvider } from '../src/security/handshake.ts';
import { PROTOCOL_VERSION, SUITE_V1 } from '../src/security/protocol.ts';
import { SecureSession } from '../src/security/session.ts';

describe('framing coverage gaps', () => {
  test('LengthPrefixFramer rejects zero length frame', () => {
    const dec = new LengthPrefixFramer();
    expect(() => dec.push(new Uint8Array([0, 0, 0, 0]))).toThrow(
      'Frame length must include kind byte',
    );
  });

  test('encodeLengthPrefix handles raw Uint8Array binary and rejects oversized payload', () => {
    const encoded = encodeLengthPrefix(new Uint8Array([1, 2, 3]), 10, 'binary');
    expect(encoded.length).toBe(4 + 1 + 3);
    expect(() => encodeLengthPrefix(binaryFrame(new Uint8Array(10)), 5)).toThrow(
      'Payload 10 exceeds max 5',
    );
  });

  test('encodeUdpEnvelope handles raw Uint8Array text and decodeUdpEnvelope rejects bad version', () => {
    const bytes = new TextEncoder().encode('hello');
    const env = encodeUdpEnvelope('sess-1', 1n, bytes, 'text');
    const decoded = decodeUdpEnvelope(env);
    expect(decoded.frame.kind).toBe('text');
    expect(decoded.frame.text).toBe('hello');

    const badVer = env.slice();
    badVer[2] = 99;
    expect(() => decodeUdpEnvelope(badVer)).toThrow('Unsupported UDP envelope version');
  });
});

describe('AEAD coverage gaps', () => {
  test('open rejects malformed base64url ciphertext', async () => {
    const key = new Uint8Array(32).fill(7);
    const ch = await AeadChannel.of(key, 'sess-aead');
    await expect(ch.open(0, '!!!invalid!!!', 'text')).rejects.toThrow(
      'Malformed ciphertext encoding',
    );
    ch.destroy();
  });
});

describe('handshake coverage gaps', () => {
  test('SecureHandshakeProvider validates response, confirmation, and transcript guards', async () => {
    const provider = await SecureHandshakeProvider.create();
    const init = provider.start();

    // Private transcript guards before handleResponse
    expect(() => (provider as any).providerConfirmationTranscript()).toThrow(
      'Missing transcript material',
    );
    expect(() => (provider as any).consumerConfirmationTranscript()).toThrow(
      'Missing transcript material',
    );

    // Premature confirmation
    await expect(
      provider.handleConfirmation({
        type: 'di-socket/key-confirmation',
        sessionId: init.sessionId,
        publicKey: 'abc',
        confirmationMac: 'def',
      }),
    ).rejects.toThrow('Handshake incomplete');

    const consumer = await SecureHandshakeConsumer.create();
    const resp = await consumer.handleInit(init);

    await expect(provider.handleResponse({ ...resp, type: 'wrong' as any })).rejects.toThrow(
      'Expected handshake-response',
    );

    await expect(provider.handleResponse({ ...resp, version: '999' as any })).rejects.toThrow(
      'Unsupported protocol version',
    );

    await expect(
      provider.handleResponse({ ...resp, selectedSuite: 'bad-suite' as any }),
    ).rejects.toThrow('Unsupported suite');

    const confReq = await provider.handleResponse(resp);
    const conf = await consumer.handleConfirmationRequest(confReq);

    await expect(provider.handleConfirmation({ ...conf, type: 'wrong' as any })).rejects.toThrow(
      'Expected key-confirmation',
    );

    await expect(
      provider.handleConfirmation({ ...conf, sessionId: 'other-session' }),
    ).rejects.toThrow('Session ID mismatch');

    await expect(provider.handleConfirmation({ ...conf, publicKey: 'wrong-key' })).rejects.toThrow(
      'Public key mismatch',
    );

    provider.destroy();
    consumer.destroy();
  });

  test('SecureHandshakeConsumer validates init, confirmation-request, exportKeys, and transcript guards', async () => {
    const provider = await SecureHandshakeProvider.create();
    const init = provider.start();
    const consumer = await SecureHandshakeConsumer.create();

    // Private transcript guards before handleInit
    expect(() => (consumer as any).providerConfirmationTranscript()).toThrow(
      'Missing transcript material',
    );
    expect(() => (consumer as any).consumerConfirmationTranscript()).toThrow(
      'Missing transcript material',
    );

    // exportKeys before confirmation
    expect(() => consumer.exportKeys()).toThrow('Handshake not confirmed');

    // Premature confirmation request
    await expect(
      consumer.handleConfirmationRequest({
        type: 'di-socket/key-confirmation-request',
        sessionId: init.sessionId,
        confirmationMac: 'abc',
      }),
    ).rejects.toThrow('Handshake incomplete');

    // Wrong init type
    await expect(consumer.handleInit({ ...init, type: 'wrong' as any })).rejects.toThrow(
      'Expected handshake-init',
    );

    const resp = await consumer.handleInit(init);
    const confReq = await provider.handleResponse(resp);

    // Wrong confirmation-request type
    await expect(
      consumer.handleConfirmationRequest({ ...confReq, type: 'wrong' as any }),
    ).rejects.toThrow('Expected key-confirmation-request');

    // Wrong confirmation-request sessionId
    await expect(
      consumer.handleConfirmationRequest({ ...confReq, sessionId: 'other' }),
    ).rejects.toThrow('Session ID mismatch');

    // Wrong confirmationMac
    await expect(
      consumer.handleConfirmationRequest({
        ...confReq,
        confirmationMac: base64UrlEncode(new Uint8Array(32).fill(1)),
      }),
    ).rejects.toThrow('Provider key confirmation failed');

    provider.destroy();
    consumer.destroy();
  });
});

describe('SecureSession coverage gaps', () => {
  test('rehydrate rejects unsupported snapshot version', async () => {
    const { left } = createMemoryDuplexPair();
    await expect(
      SecureSession.rehydrate({
        duplex: left,
        snapshot: {
          v: 2 as any,
          sessionId: 's',
          key: 'k',
          sendCounter: '0',
          recvCounter: '0',
        },
      }),
    ).rejects.toThrow('Unsupported session snapshot version');
  });

  test('sessionId during handshaking and closed, binary frames during handshake, protocol error, and empty sealed text', async () => {
    // 1. Provider sessionId during handshake & binary frame handling
    const { left: pDuplex, right: cDuplex } = createMemoryDuplexPair();
    const pSession = new (SecureSession as any)({ role: 'provider', duplex: pDuplex });
    await (pSession as any).begin();
    expect(typeof pSession.sessionId).toBe('string');

    // Empty binary frame during handshake is ignored
    await (pSession as any).onFrame(binaryFrame(new Uint8Array(0)));
    expect(pSession.getState()).toBe('handshaking');

    // Non-empty binary frame during handshake fails
    await expect((pSession as any).onFrame(binaryFrame(new Uint8Array([1, 2])))).rejects.toThrow(
      'Handshake requires text frames',
    );

    // Protocol error message during handshake
    await expect(
      (pSession as any).onFrame(
        textFrame(JSON.stringify({ type: 'di-socket/error', code: 'denied', message: 'nope' })),
      ),
    ).rejects.toThrow('nope');

    // Defensive non-handshaking branch in onFrame
    (pSession as any).state = 'open';
    await (pSession as any).onFrame(binaryFrame(new Uint8Array([1])));

    pSession.close();
    expect(pSession.sessionId).toBeNull();

    // 2. Consumer sessionId during handshake (null before init)
    const cSession = new (SecureSession as any)({ role: 'consumer', duplex: cDuplex });
    await (cSession as any).begin();
    expect(cSession.sessionId).toBeNull();
    cSession.close();

    // 3. Empty sealed text frame when open
    const { left: a, right: b } = createMemoryDuplexPair();
    const [s1, s2] = await Promise.all([
      SecureSession.connect({ role: 'provider', duplex: a }),
      SecureSession.connect({ role: 'consumer', duplex: b }),
    ]);
    await expect((s1 as any).onSealedFrame(textFrame(''))).rejects.toThrow(
      'Empty sealed text frame',
    );
    s1.close();
    s2.close();
  });
});

describe('workers adapters coverage gaps', () => {
  test('duplexFromWebSocket swallows ws.close errors', () => {
    const duplex = duplexFromWebSocket({
      send() {},
      close() {
        throw new Error('already closed');
      },
    });
    expect(() => duplex.close?.(1000, 'bye')).not.toThrow();
  });

  test('createWorkerWebSocketUpgrade uses globalThis.WebSocketPair when createPair is omitted', async () => {
    const orig = (globalThis as any).WebSocketPair;
    try {
      (globalThis as any).WebSocketPair = class {
        0 = { send() {}, close() {} };
        1 = { accept() {}, send() {}, close() {} };
      };
      const req = new Request('https://example.com/ws', {
        headers: { Upgrade: 'websocket' },
      });
      const res = await createWorkerWebSocketUpgrade(req, {
        security: { mode: 'plain' },
      });
      expect(res.status).toBe(101);
    } finally {
      if (orig === undefined) delete (globalThis as any).WebSocketPair;
      else (globalThis as any).WebSocketPair = orig;
    }
  });

  test('HibernatableSocketHub covers global WebSocketPair, persistSession catch, restoreOne error paths, and attachment errors', async () => {
    // 1. globalThis.WebSocketPair path
    const orig = (globalThis as any).WebSocketPair;
    try {
      (globalThis as any).WebSocketPair = class {
        0 = { send() {}, close() {} };
        1 = {
          send() {},
          close() {},
          serializeAttachment() {},
          deserializeAttachment() {
            return null;
          },
        };
      };
      const accepted: any[] = [];
      const hub = new HibernatableSocketHub(
        { acceptWebSocket: (ws) => accepted.push(ws), getWebSockets: () => accepted },
        { security: { mode: 'plain' } },
      );
      const res = await hub.handleUpgrade(
        new Request('https://example.com/ws', { headers: { Upgrade: 'websocket' } }),
      );
      expect(res.status).toBe(101);
    } finally {
      if (orig === undefined) delete (globalThis as any).WebSocketPair;
      else (globalThis as any).WebSocketPair = orig;
    }

    // 2. restoreOne in rehandshake mode when ws.close throws
    {
      const ws = {
        send() {},
        close() {
          throw new Error('close boom');
        },
        deserializeAttachment() {
          throw new Error('deserialize boom');
        },
        serializeAttachment() {
          throw new Error('serialize boom');
        },
      };
      const hub = new HibernatableSocketHub(
        { acceptWebSocket() {}, getWebSockets: () => [ws] },
        { security: { mode: 'secure' }, onHibernate: 'rehandshake' },
      );
      await hub.restoreFromHibernation();
    }

    // 3. restoreOne in rehydrate mode: missing snapshot with ws.close throwing + bad snapshot with ws.close throwing
    {
      const wsMissing = {
        send() {},
        close() {
          throw new Error('close boom');
        },
        deserializeAttachment() {
          return { v: 999 }; // hits return null on line 338
        },
      };
      const wsBadSnap = {
        send() {},
        close() {
          throw new Error('close boom');
        },
        deserializeAttachment() {
          return {
            v: 1,
            security: 'secure',
            snapshot: { v: 2, sessionId: 'x', key: 'y', sendCounter: '0', recvCounter: '0' },
          };
        },
      };
      const hub = new HibernatableSocketHub(
        { acceptWebSocket() {}, getWebSockets: () => [wsMissing, wsBadSnap] },
        { security: { mode: 'secure' }, onHibernate: 'rehydrate' },
      );
      await hub.restoreFromHibernation();
    }

    // 4. writeAttachment serializeAttachment throws + webSocketMessage persistSession catch
    {
      const { left: pDuplex, right: cDuplex } = createMemoryDuplexPair();
      let att: any = null;
      let throwOnSerialize = false;
      const ws: any = {
        send(data: any) {
          cDuplex.send(
            typeof data === 'string' ? textFrame(data) : binaryFrame(new Uint8Array(data)),
          );
        },
        close() {},
        serializeAttachment(v: any) {
          if (throwOnSerialize) throw new Error('quota exceeded');
          att = v;
        },
        deserializeAttachment() {
          return att;
        },
      };

      let throwInHook = false;
      const hub = new HibernatableSocketHub(
        { acceptWebSocket() {}, getWebSockets: () => [ws] },
        {
          security: { mode: 'secure' },
          onHibernate: 'rehydrate',
          onSerializeAttachment(v) {
            if (throwInHook) throw new Error('hook boom');
            return v;
          },
        },
      );

      // Drive handshake via webSocketMessage
      const upgradePromise = hub.handleUpgrade(
        new Request('https://example.com/ws', { headers: { Upgrade: 'websocket' } }),
        () => ({ 0: { send() {}, close() {} }, 1: ws }),
      );

      // Consumer side
      const consumerSessionPromise = SecureSession.connect({ role: 'consumer', duplex: pDuplex });
      cDuplex.onMessage((frame) => {
        void hub.webSocketMessage(ws, frame.kind === 'text' ? frame.text! : frame.data);
      });

      const [res, consumerSession] = await Promise.all([upgradePromise, consumerSessionPromise]);
      expect(res.status).toBe(101);

      // Now trigger persistSession catch in webSocketMessage
      throwInHook = true;
      await consumerSession.send('ping');
      await new Promise((r) => setTimeout(r, 10));

      // Also trigger writeAttachment serializeAttachment catch
      throwInHook = false;
      throwOnSerialize = true;
      await consumerSession.send('ping2');
      await new Promise((r) => setTimeout(r, 10));

      consumerSession.close();
      hub.webSocketClose(ws);
    }
  });
});

describe('node adapters & decorators coverage gaps', () => {
  test('node-udp dispatches non-knock datagram to secure peer handlers on first packet', async () => {
    const server = await createUdpSocket({ security: { mode: 'secure' } });
    const rawClient = dgram.createSocket('udp4');
    try {
      const handlers = new Set<(frame: any) => void>();
      let seq = 0n;
      rawClient.on('message', (msg) => {
        const env = decodeUdpEnvelope(new Uint8Array(msg));
        for (const h of handlers) h(env.frame);
      });
      const duplex = {
        send(frame: any) {
          const wire = encodeUdpEnvelope('handshake', ++seq, frame);
          rawClient.send(wire, server.port, '127.0.0.1');
        },
        onMessage(h: (frame: any) => void) {
          handlers.add(h);
          return () => handlers.delete(h);
        },
        close() {},
      };
      const consumerPromise = SecureSession.connect({ role: 'consumer', duplex });

      // Send a non-knock datagram as the very first packet to trigger ensurePeer + line 146
      const env = encodeUdpEnvelope('non-knock-session', 1n, textFrame('hello'));
      await new Promise<void>((resolve, reject) => {
        rawClient.send(env, server.port, '127.0.0.1', (err) => (err ? reject(err) : resolve()));
      });

      const session = await consumerPromise;
      await new Promise((r) => setTimeout(r, 20));
      session.close();
    } finally {
      rawClient.close();
      server.stop();
    }
  });

  test('node-websocket swallows ws.close errors in duplex and connection error handler', async () => {
    const origClose = WsWebSocket.prototype.close;
    // 1. Trigger catch in connection error handler (line 130)
    {
      const server = createWebSocketServer({
        security: { mode: 'secure' },
        onConnection() {
          throw new Error('onConnection failed');
        },
      });
      const client = new WsWebSocket(server.url);
      try {
        await new Promise<void>((resolve) => client.once('open', () => resolve()));
        WsWebSocket.prototype.close = () => {
          throw new Error('close failed');
        };
        client.send(Buffer.from([1, 2, 3, 4]));
        await new Promise((r) => setTimeout(r, 30));
      } finally {
        WsWebSocket.prototype.close = origClose;
        client.terminate();
        server.stop();
      }
    }

    // 2. Trigger catch in duplexFromWs.close (line 61) via connectWebSocketClient
    {
      const { connectWebSocketClient } = await import('../src/adapters/node-websocket.ts');
      const server = createWebSocketServer({ security: { mode: 'secure' } });
      try {
        const conn = await connectWebSocketClient(server.url, { security: { mode: 'secure' } });
        WsWebSocket.prototype.close = () => {
          throw new Error('duplex close failed');
        };
        conn.close();
      } finally {
        WsWebSocket.prototype.close = origClose;
        server.stop();
      }
    }
  });

  test('stopSocketGateways swallows errors when resolving/stopping a target fails', async () => {
    class FailingGateway {
      constructor() {
        throw new Error('cannot construct');
      }
    }
    const container = useContainer();
    container.registerFactory(FailingGateway, () => {
      throw new Error('cannot construct');
    });
    await expect(stopSocketGateways([FailingGateway])).resolves.toBeUndefined();
  });
});
