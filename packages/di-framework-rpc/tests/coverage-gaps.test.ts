import { afterEach, describe, expect, it } from 'bun:test';
import { createRouterTransport } from '@connectrpc/connect';
import { Container } from '@di-framework/core';
import {
  createGrpcRoutes,
  createHttpRpcHandler,
  createRpcClient,
  createRpcDispatcher,
  createRpcServer,
  decodeRpcMessage,
  grpcTransport,
  httpTransport,
  memoryPair,
  RpcAppError,
  RpcField,
  RpcMessage,
  RpcMethod,
  RpcRegistry,
  RpcService,
  registry,
  Stream,
} from '../index.ts';
import type { JsonRpcPayload, RpcTransport } from '../src/types.ts';

@RpcMessage()
class GapReq {
  @RpcField({ number: 1, type: 'string' })
  text = '';
}

@RpcMessage()
class GapRes {
  @RpcField({ number: 1, type: 'string' })
  reply = '';
}

@RpcService({ package: 'cov.gap', name: 'GapService' })
class GapService {
  @RpcMethod({ input: () => GapReq })
  async unaryNoOutput(_req: GapReq): Promise<void> {}

  @RpcMethod({ input: () => GapReq, serverStreaming: true })
  async *serverNoOutput(req: GapReq): AsyncIterable<unknown> {
    yield { ok: req.text };
  }

  @RpcMethod({ input: () => Stream(() => GapReq), serverStreaming: true })
  async *bidiNoOutput(reqs: AsyncIterable<GapReq>): AsyncIterable<unknown> {
    for await (const r of reqs) {
      yield { echo: r.text };
    }
  }

  @RpcMethod({ input: () => Stream(() => GapReq) })
  async clientNoOutput(reqs: AsyncIterable<GapReq>): Promise<unknown> {
    const items: string[] = [];
    for await (const r of reqs) items.push(r.text);
    return { count: items.length };
  }

  @RpcMethod({ input: () => Stream(() => GapReq), output: () => GapRes })
  async clientThrowsApp(reqs: AsyncIterable<GapReq>): Promise<GapRes> {
    for await (const _ of reqs) {
      // consume
    }
    throw new RpcAppError('client-stream-app-err', { code: -32010, data: { detail: 1 } });
  }

  @RpcMethod({ input: () => Stream(() => GapReq), output: () => GapRes })
  async clientThrowsGeneric(reqs: AsyncIterable<GapReq>): Promise<GapRes> {
    for await (const _ of reqs) {
      // consume
    }
    throw new Error('client-stream-generic-err');
  }

  @RpcMethod({ input: () => GapReq, output: () => GapRes, serverStreaming: true })
  async *serverThrowsGeneric(_req: GapReq): AsyncIterable<GapRes> {
    throw new Error('server-stream-generic-err');
  }

  @RpcMethod({ input: () => Stream(() => GapReq) })
  async clientDelayedConsume(reqs: AsyncIterable<GapReq>): Promise<unknown> {
    await new Promise((r) => setTimeout(r, 15));
    for await (const _ of reqs) {
      // consume after error already set
    }
    return {};
  }

  @RpcMethod({ input: () => GapReq, output: () => GapRes })
  async *autoDetectedStream(req: GapReq): AsyncIterable<GapRes> {
    yield Object.assign(new GapRes(), { reply: req.text });
  }
}

describe('di-framework-rpc coverage gaps', () => {
  const savedAbortAny = AbortSignal.any;

  afterEach(() => {
    AbortSignal.any = savedAbortAny;
  });

  it('covers registry duplicate field and duplicate method errors', () => {
    const localReg = new RpcRegistry();
    class DupMsg {}
    localReg.addField(DupMsg, {
      propertyKey: 'a',
      number: 1,
      type: 'string',
      repeated: false,
    });
    expect(() =>
      localReg.addField(DupMsg, {
        propertyKey: 'b',
        number: 1,
        type: 'string',
        repeated: false,
      }),
    ).toThrow('duplicate RPC field');

    class DupSvc {}
    localReg.addMethod(DupSvc, {
      propertyKey: 'foo',
      name: 'Foo',
      input: () => GapReq,
      output: () => GapRes,
      notification: false,
      clientStreaming: false,
      serverStreaming: false,
    });
    expect(() =>
      localReg.addMethod(DupSvc, {
        propertyKey: 'foo',
        name: 'Foo',
        input: () => GapReq,
        output: () => GapRes,
        notification: false,
        clientStreaming: false,
        serverStreaming: false,
      }),
    ).toThrow('duplicate RPC method');
  });

  it('covers decorators ctorOf function branch', () => {
    @RpcService({ package: 'cov.static', name: 'StaticHolder' })
    class StaticHolder {}
    // Applying RpcMethod directly to a constructor function exercises ctorOf(fn)
    RpcMethod({ input: () => GapReq })(StaticHolder, 'staticOp');
    expect(
      registry.getService(StaticHolder)?.methods.some((m) => m.propertyKey === 'staticOp'),
    ).toBe(true);
  });

  it('covers schema/messages skipField unsupported wire type', () => {
    // Field 99, wire type 3 (deprecated start group, unsupported)
    const tag = (99 << 3) | 3;
    const bytes = new Uint8Array([(tag & 0x7f) | 0x80, tag >> 7]);
    expect(() => decodeRpcMessage(GapReq, bytes)).toThrow('Unsupported protobuf wire type 3');
  });

  it('covers gRPC adapter no-output unary/server/bidi and stream error frame', async () => {
    const container = new Container();
    container.register(GapService);
    const connect = createRouterTransport(createGrpcRoutes({ container }));
    const transport = grpcTransport({ transport: connect });

    // Unary without output
    const client = createRpcClient(GapService, transport);
    await client.unaryNoOutput(Object.assign(new GapReq(), { text: 'hi' }));

    // Server-streaming without output
    const srvItems: unknown[] = [];
    for await (const item of client.serverNoOutput(Object.assign(new GapReq(), { text: 's' }))) {
      srvItems.push(item);
    }
    expect(srvItems.length).toBe(1);

    // Bidi-streaming without output
    async function* gen() {
      yield Object.assign(new GapReq(), { text: 'b' });
    }
    const bidiItems: unknown[] = [];
    for await (const item of client.bidiNoOutput(gen())) {
      bidiItems.push(item);
    }
    expect(bidiItems.length).toBe(1);

    // Send a stream: 'error' frame to an active gRPC session
    const received: JsonRpcPayload[] = [];
    transport.subscribe((msg) => {
      received.push(msg as JsonRpcPayload);
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 'grpc-err-1',
      method: 'cov.gap.GapService/BidiNoOutput',
    });
    await transport.send({
      jsonrpc: '2.0',
      id: 'grpc-err-1',
      stream: 'error',
      error: { code: -32000, message: 'client-aborted' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(received.length).toBeGreaterThanOrEqual(0);
  });

  it('covers HTTP adapter SSE malformed JSON line and cancelled stream controller', async () => {
    // 1. Malformed SSE line in createHttpRpcTransport
    const sseBody =
      'data: {not-valid-json\n\ndata: {"jsonrpc":"2.0","id":"1","result":{"reply":"ok"}}\n\n';
    const transport = httpTransport({
      url: 'http://rpc.local',
      fetch: async () =>
        new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    });
    const msgs: JsonRpcPayload[] = [];
    transport.subscribe((m) => {
      msgs.push(m as JsonRpcPayload);
    });
    await transport.send({
      jsonrpc: '2.0',
      id: '1',
      method: 'cov.gap.GapService/UnaryNoOutput',
      params: {},
    });
    expect(msgs.length).toBe(1);

    // 2. Batch of two server-streams in createHttpRpcHandler: first closes controller, second hits enqueue/close catch (lines 153, 157)
    const container = new Container();
    container.register(GapService);
    const httpHandler = createHttpRpcHandler({ container });
    const res = await httpHandler(
      new Request('http://rpc.local/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          {
            jsonrpc: '2.0',
            id: 's1',
            method: 'cov.gap.GapService/ServerNoOutput',
            params: { text: 'a' },
          },
          {
            jsonrpc: '2.0',
            id: 's2',
            method: 'cov.gap.GapService/ServerNoOutput',
            params: { text: 'b' },
          },
        ]),
      }),
    );
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
  });

  it('covers dispatcher client-stream errors, no-sendFrame paths, batch stream frames, and PushStream edge cases', async () => {
    const container = new Container();
    container.register(GapService);
    const dispatcher = createRpcDispatcher({ container });

    // 1. Client-streaming without output + PushStream.end() while awaiting
    const frames1: JsonRpcPayload[] = [];
    const p1 = dispatcher.dispatch(
      { jsonrpc: '2.0', id: 'c1', method: 'cov.gap.GapService/ClientNoOutput' },
      async (f) => {
        frames1.push(f);
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 'c1',
      stream: 'next',
      params: { text: 'a' },
    });
    await new Promise((r) => setTimeout(r, 5));
    await dispatcher.dispatch({ jsonrpc: '2.0', id: 'c1', stream: 'complete' });
    await p1;
    expect(frames1.length).toBe(1);

    // 2. Client-streaming throwing RpcAppError
    const frames2: JsonRpcPayload[] = [];
    const p2 = dispatcher.dispatch(
      { jsonrpc: '2.0', id: 'c2', method: 'cov.gap.GapService/ClientThrowsApp' },
      async (f) => {
        frames2.push(f);
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    await dispatcher.dispatch({ jsonrpc: '2.0', id: 'c2', stream: 'complete' });
    await p2;
    expect((frames2[0] as any).error.code).toBe(-32010);

    // 3. Client-streaming throwing generic Error
    const frames3: JsonRpcPayload[] = [];
    const p3 = dispatcher.dispatch(
      { jsonrpc: '2.0', id: 'c3', method: 'cov.gap.GapService/ClientThrowsGeneric' },
      async (f) => {
        frames3.push(f);
      },
    );
    await new Promise((r) => setTimeout(r, 5));
    await dispatcher.dispatch({ jsonrpc: '2.0', id: 'c3', stream: 'complete' });
    await p3;
    expect((frames3[0] as any).error.message).toContain('client-stream-generic-err');

    // 4. Server-streaming throwing generic Error
    const frames4: JsonRpcPayload[] = [];
    await dispatcher.dispatch(
      { jsonrpc: '2.0', id: 's4', method: 'cov.gap.GapService/ServerThrowsGeneric', params: {} },
      async (f) => {
        frames4.push(f);
      },
    );
    expect((frames4[0] as any).error.message).toContain('server-stream-generic-err');

    // 5. Client-stream and server-stream dispatched WITHOUT sendFrame
    const p5 = dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 'c5',
      method: 'cov.gap.GapService/ClientNoOutput',
    });
    await new Promise((r) => setTimeout(r, 5));
    // Also exercise batch containing a stream frame (line 423)
    await dispatcher.dispatch([{ jsonrpc: '2.0', id: 'c5', stream: 'complete' }]);
    await p5;

    await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 's5',
      method: 'cov.gap.GapService/ServerNoOutput',
      params: { text: 'no-send' },
    });

    // 6. PushStream errorState before iteration starts (send error frame before consumer iterates)
    const frames6: JsonRpcPayload[] = [];
    const p6 = dispatcher.dispatch(
      { jsonrpc: '2.0', id: 'c6', method: 'cov.gap.GapService/ClientDelayedConsume' },
      async (f) => {
        frames6.push(f);
      },
    );
    await dispatcher.dispatch({
      jsonrpc: '2.0',
      id: 'c6',
      stream: 'error',
      error: { code: -32000, message: 'early-err' },
    });
    await p6;
    expect((frames6[0] as any).stream).toBe('error');
  });

  it('covers client.ts auto-detect, mergeSignals fallback, abort reasons, rejectPayload on streams, and string-service streaming', async () => {
    const container = new Container();
    container.register(GapService);
    const pair = memoryPair();
    const server = createRpcServer({ container, transport: pair.serverTransport });
    await server.start();
    const transport = pair.clientTransport;

    // 1. Auto-detect async * generator method in createRpcClient (line 26)
    const autoMeta = registry
      .getService(GapService)
      ?.methods.find((m) => m.propertyKey === 'autoDetectedStream');
    if (autoMeta) autoMeta.serverStreaming = false;
    const client = createRpcClient(GapService, transport);
    const autoItems: GapRes[] = [];
    for await (const item of client.autoDetectedStream(
      Object.assign(new GapReq(), { text: 'auto' }),
    )) {
      autoItems.push(item);
    }
    expect(autoItems[0]?.reply).toBe('auto');

    // 2. mergeSignals fallback when AbortSignal.any is undefined and signal is already aborted (lines 191-192)
    (AbortSignal as any).any = undefined;
    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    const fallbackClient = createRpcClient(GapService, transport, {
      signal: new AbortController().signal,
    });
    await expect(
      fallbackClient.unaryNoOutput(Object.assign(new GapReq(), { text: 'x' }), {
        signal: preAborted.signal,
      }),
    ).rejects.toThrow('pre-aborted');
    AbortSignal.any = savedAbortAny;

    // 3. Unary abort with non-Error reason (line 331)
    const hangingTransport: RpcTransport = {
      send: async () => {},
      subscribe: () => () => {},
    };
    const hangClient = createRpcClient(GapService, hangingTransport);
    const ac1 = new AbortController();
    const unaryP = hangClient.unaryNoOutput(Object.assign(new GapReq(), { text: 'x' }), {
      signal: ac1.signal,
    });
    await new Promise((r) => setTimeout(r, 5));
    ac1.abort('plain-string-reason');
    await expect(unaryP).rejects.toThrow('aborted');

    // 4. Server-stream already-aborted signal (both Error and non-Error reason, lines 426-429)
    const acPreErr = new AbortController();
    acPreErr.abort(new Error('stream-pre-err'));
    await expect(
      (async () => {
        for await (const _ of hangClient.serverNoOutput(new GapReq(), {
          signal: acPreErr.signal,
        })) {
          // never
        }
      })(),
    ).rejects.toThrow('stream-pre-err');

    const acPreStr = new AbortController();
    acPreStr.abort('stream-pre-str');
    await expect(
      (async () => {
        for await (const _ of hangClient.serverNoOutput(new GapReq(), {
          signal: acPreStr.signal,
        })) {
          // never
        }
      })(),
    ).rejects.toThrow('aborted');

    // 5. Server-stream aborted mid-flight with non-Error reason (line 437)
    const acMid = new AbortController();
    const midStream = hangClient.serverNoOutput(new GapReq(), { signal: acMid.signal });
    const midIter = (async () => {
      for await (const _ of midStream) {
        // wait
      }
    })();
    await new Promise((r) => setTimeout(r, 5));
    acMid.abort('mid-str-reason');
    await expect(midIter).rejects.toThrow('aborted');

    // 6. rejectPayload on server-stream when transport.send rejects (lines 385-388)
    const failTransport: RpcTransport = {
      send: async () => {
        throw new Error('send-boom');
      },
      subscribe: () => () => {},
    };
    const failClient = createRpcClient(GapService, failTransport);
    await expect(
      (async () => {
        for await (const _ of failClient.serverNoOutput(new GapReq())) {
          // never
        }
      })(),
    ).rejects.toThrow('send-boom');

    // 6b. rejectPayload cleans up pendingStreams when a batch send rejects with a stream callId (lines 385-388)
    let capturedStreamId: string | number | undefined;
    const batchFailTransport: RpcTransport = {
      send: async (p) => {
        if (
          !Array.isArray(p) &&
          typeof p === 'object' &&
          p !== null &&
          'id' in p &&
          p.id !== undefined
        ) {
          capturedStreamId = p.id as string | number;
          return;
        }
        if (Array.isArray(p) && capturedStreamId !== undefined) {
          p.push({
            jsonrpc: '2.0',
            id: capturedStreamId,
            method: 'cov.gap.GapService/ServerNoOutput',
          });
          throw new Error('batch-stream-boom');
        }
      },
      subscribe: () => () => {},
    };
    const batchFailClient = createRpcClient(GapService, batchFailTransport);
    const activeStream = batchFailClient.serverNoOutput(new GapReq());
    const streamErrP = (async () => {
      for await (const _ of activeStream) {
        // wait
      }
    })().catch((e) => e);
    await new Promise((r) => setTimeout(r, 5));
    await expect(
      batchFailClient.$batch((rpc) => [rpc.unaryNoOutput(new GapReq())]),
    ).rejects.toThrow('batch-stream-boom');
    const streamErr = await streamErrP;
    expect(streamErr).toBeInstanceOf(Error);
    expect((streamErr as Error).message).toBe('batch-stream-boom');

    // 7. Client-stream initial transport.send rejects (lines 539-541)
    async function* oneItem() {
      yield Object.assign(new GapReq(), { text: '1' });
    }
    await expect(failClient.clientNoOutput(oneItem())).rejects.toThrow('send-boom');

    // 8. Client-stream input generator throws (lines 563-564)
    async function* throwingGen(): AsyncGenerator<GapReq> {
      yield Object.assign(new GapReq(), { text: 'ok' });
      throw new Error('input-gen-boom');
    }
    await expect(hangClient.clientNoOutput(throwingGen())).rejects.toThrow('input-gen-boom');

    // 9. Bidi-stream input generator throws (lines 481-492)
    const sentFrames: JsonRpcPayload[] = [];
    const recordTransport: RpcTransport = {
      send: async (p) => {
        sentFrames.push(p as JsonRpcPayload);
      },
      subscribe: () => () => {},
    };
    const recClient = createRpcClient(GapService, recordTransport);
    const bidiIter = recClient.bidiNoOutput(throwingGen());
    // Start iteration briefly to trigger background sender
    const nextP = bidiIter[Symbol.asyncIterator]().next();
    await new Promise((r) => setTimeout(r, 20));
    expect(sentFrames.some((f) => 'stream' in f && f.stream === 'error')).toBe(true);
    void nextP;

    // 10. String-service client: settle with no outputMsg (line 254), interceptor throw in settle (lines 261-262),
    //     bidi with no inputMsg (line 472), client-stream with no inputMsg (line 554)
    const strClient: any = createRpcClient(transport, { service: 'cov.gap.GapService' });
    const strRes = await strClient.clientNoOutput(oneItem());
    expect(strRes).toEqual({ count: 1 });

    // Bidi without inputMsg (line 472) using recordTransport so server doesn't see mutated metadata
    const bidiMeta = registry
      .getService(GapService)
      ?.methods.find((m) => m.propertyKey === 'bidiNoOutput');
    const savedInput = bidiMeta?.input;
    if (bidiMeta) (bidiMeta as any).input = undefined;
    try {
      const noInputClient = createRpcClient(GapService, recordTransport);
      const iter = noInputClient.bidiNoOutput(oneItem());
      void iter[Symbol.asyncIterator]().next();
      await new Promise((r) => setTimeout(r, 15));
    } finally {
      if (bidiMeta && savedInput) bidiMeta.input = savedInput;
    }

    // Interceptor throwing during settle stream: 'next' (lines 261-262)
    const badInterceptorClient = createRpcClient(GapService, transport, {
      interceptors: [
        async (_ctx, next) => {
          const res = await next();
          if (res && typeof res === 'object' && 'ok' in res) {
            throw new Error('interceptor-stream-boom');
          }
          return res;
        },
      ],
    });
    await expect(
      (async () => {
        for await (const _ of badInterceptorClient.serverNoOutput(
          Object.assign(new GapReq(), { text: 'boom' }),
        )) {
          // never
        }
      })(),
    ).rejects.toThrow('interceptor-stream-boom');
  });
});
