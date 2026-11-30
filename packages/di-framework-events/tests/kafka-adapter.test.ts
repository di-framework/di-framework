import { describe, expect, it, mock } from 'bun:test';
import { useContainer } from '@di-framework/core/container';
import { type KafkaJsLike, kafkaTransport } from '../src/adapters/kafka.ts';
import { createEventBridge } from '../src/bridge.ts';
import type { EventMessage } from '../src/types.ts';

interface RunConfig {
  eachMessage: (payload: {
    topic: string;
    partition: number;
    message: {
      key: Buffer | null;
      value: Buffer | null;
      headers?: Record<string, Buffer | string | undefined>;
      timestamp: string;
    };
  }) => Promise<void>;
}

function makeMock(): {
  mock: KafkaJsLike;
  sent: Array<{ topic: string; messages: Array<{ key: string | null; value: string }> }>;
  subscribedTopics: Array<{ topic: string; fromBeginning?: boolean }>;
  runConfigs: RunConfig[];
} {
  const sent: Array<{ topic: string; messages: Array<{ key: string | null; value: string }> }> = [];
  const subscribedTopics: Array<{ topic: string; fromBeginning?: boolean }> = [];
  const runConfigs: RunConfig[] = [];

  const producer = {
    async connect() {},
    async disconnect() {},
    async send(record: { topic: string; messages: Array<{ key: string | null; value: string }> }) {
      sent.push(record);
      return undefined;
    },
  };

  const consumer = {
    async connect() {},
    async disconnect() {},
    async subscribe(opts: { topic: string; fromBeginning?: boolean }) {
      subscribedTopics.push(opts);
    },
    async run(config: RunConfig) {
      runConfigs.push(config);
    },
  };

  const mockKafka: KafkaJsLike = {
    Kafka: class {
      producer() {
        return producer;
      }
      consumer() {
        return consumer;
      }
    },
  };

  return { mock: mockKafka, sent, subscribedTopics, runConfigs };
}

describe('kafkaTransport - module load failure', () => {
  it('wraps dynamic import failure with an install hint', async () => {
    mock.module('kafkajs', () => {
      throw new Error('module not found: kafkajs');
    });

    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['localhost:9092'] },
    });

    await expect(transport.start?.()).rejects.toThrow(/optional peer dependency "kafkajs"/);
  });
});

describe('kafkaTransport - pending subscriptions', () => {
  it('queues subscribe() calls made before start() and flushes them on start', async () => {
    const { mock: kafkajs, subscribedTopics, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const seen: unknown[] = [];
    const unsub = await transport.subscribe('orders', async (msg, ack) => {
      seen.push(msg.payload);
      ack.ack();
    });

    await transport.start?.();

    expect(subscribedTopics).toEqual([{ topic: 'orders', fromBeginning: false }]);
    expect(runConfigs).toHaveLength(1);

    // Removing a pending subscription before start is a no-op once started,
    // but exercises the pending-unsubscribe branch when called beforehand.
    await unsub();
    await transport.stop?.();
  });

  it('removes a pending subscription cancelled before start() ever runs', async () => {
    const { mock: kafkajs, subscribedTopics } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const handler = async () => {};
    const unsub = await transport.subscribe('never', handler);
    await unsub();
    await transport.start?.();
    expect(subscribedTopics.some((entry) => entry.topic === 'never')).toBe(false);
    await transport.stop?.();
  });
});

describe('kafkaTransport - eachMessage handling', () => {
  it('decodes headers/key/value and acks successfully; ignores unknown topics', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const received: EventMessage[] = [];
    await transport.subscribe('orders', async (msg, ack) => {
      received.push(msg);
      ack.ack();
    });
    await transport.start?.();

    const eachMessage = runConfigs[0]?.eachMessage;
    expect(typeof eachMessage).toBe('function');

    // Topic with no registered handlers: early return, no throw.
    await eachMessage?.({
      topic: 'unknown-topic',
      partition: 0,
      message: {
        key: null,
        value: null,
        timestamp: '0',
      },
    });

    // Full message: string + Buffer headers, null header entry ignored, Buffer value & key.
    await eachMessage?.({
      topic: 'orders',
      partition: 0,
      message: {
        key: Buffer.from('k1'),
        value: Buffer.from(JSON.stringify({ ok: true })),
        headers: {
          'x-string': 'sval',
          'x-buffer': Buffer.from('bval'),
          'x-null': undefined,
        },
        timestamp: '1700000000000',
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.key).toBe('k1');
    expect(received[0]?.payload).toEqual({ ok: true });
    expect(received[0]?.headers?.['x-string']).toBe('sval');
    expect(received[0]?.headers?.['x-buffer']).toBe('bval');
    expect(received[0]?.headers?.['x-null']).toBeUndefined();
    expect(received[0]?.timestamp).toBe(1700000000000);

    await transport.stop?.();
  });

  it('auto-acks when the handler does not settle, and falls back to empty value/no headers', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    let handled = 0;
    await transport.subscribe('orders', async (msg) => {
      handled += 1;
      expect(msg.payload).toBeNull();
      // Handler resolves without calling ack — transport should auto-ack.
    });
    await transport.start?.();

    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'orders',
      partition: 0,
      message: {
        key: null,
        value: null,
        timestamp: '',
      },
    });

    expect(handled).toBe(1);
    await transport.stop?.();
  });

  it('swallows handler errors once nack() has settled, rethrows otherwise', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    // Handler 1: explicitly nacks (settled=true) then the ack.nack() call itself throws,
    // which the transport should swallow because settled is already true.
    await transport.subscribe('orders', async (_msg, ack) => {
      ack.nack();
    });
    await transport.start?.();
    const eachMessage = runConfigs[0]?.eachMessage;

    await expect(
      eachMessage?.({
        topic: 'orders',
        partition: 0,
        message: { key: null, value: null, timestamp: '1' },
      }),
    ).resolves.toBeUndefined();

    await transport.stop?.();

    // Handler 2: throws its own error without ever settling ack — must rethrow.
    const { mock: kafkajs2, runConfigs: runConfigs2 } = makeMock();
    const transport2 = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs: kafkajs2,
    });
    await transport2.subscribe('orders', async () => {
      throw new Error('boom');
    });
    await transport2.start?.();
    const eachMessage2 = runConfigs2[0]?.eachMessage;

    await expect(
      eachMessage2?.({
        topic: 'orders',
        partition: 0,
        message: { key: null, value: null, timestamp: '1' },
      }),
    ).rejects.toThrow('boom');

    await transport2.stop?.();
  });
});

describe('kafkaTransport - subscribe after start & publish guard', () => {
  it('subscribes directly (post-start) and creates a new handler set for a fresh topic', async () => {
    const { mock: kafkajs, subscribedTopics } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    await transport.start?.();
    const unsub = await transport.subscribe('late-topic', async () => {});
    expect(subscribedTopics).toEqual(
      expect.arrayContaining([{ topic: 'late-topic', fromBeginning: false }]),
    );
    await unsub();
    await transport.stop?.();
  });

  it('throws when publishing before start()', async () => {
    const { mock: kafkajs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      kafkajs,
    });

    await expect(transport.publish({ id: '1', topic: 't', payload: {} })).rejects.toThrow(
      /not started/,
    );
  });
});

describe('kafkaTransport + createEventBridge pipeline', () => {
  it('executes pipeline in deterministic order on Kafka transport', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const steps: string[] = [];
    const emitted: unknown[] = [];
    useContainer().on('kafka.event', (payload) => {
      steps.push('containerEmit');
      emitted.push(payload);
    });

    const bridge = createEventBridge({
      transport,
      middleware: [
        async (ctx) => {
          steps.push('bridgeMw');
          (ctx.payload as Record<string, unknown>).bm = true;
          await ctx.next();
        },
      ],
      routes: {
        inbound: [
          {
            topic: 'kafka.topic',
            event: 'kafka.event',
            filter: (payload) => {
              steps.push('filter');
              return (payload as { ok: boolean }).ok;
            },
            map: (payload) => {
              steps.push('map');
              return { ...(payload as object), mapped: true };
            },
            validate: (payload) => {
              steps.push('validate');
              return { ...(payload as object), validated: true };
            },
            middleware: [
              async (ctx) => {
                steps.push('routeMw');
                (ctx.payload as Record<string, unknown>).rm = true;
                await ctx.next();
              },
            ],
          },
        ],
      },
    });

    await bridge.start();

    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'kafka.topic',
      partition: 0,
      message: {
        key: null,
        value: Buffer.from(JSON.stringify({ ok: true, id: 'k1' })),
        timestamp: '1000',
      },
    });

    expect(steps).toEqual(['filter', 'map', 'validate', 'bridgeMw', 'routeMw', 'containerEmit']);
    expect(emitted).toEqual([
      { ok: true, id: 'k1', mapped: true, validated: true, bm: true, rm: true },
    ]);

    await bridge.stop();
  });

  it('short-circuits without container emit on Kafka transport', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const emitted: unknown[] = [];
    useContainer().on('kafka.event', (payload) => emitted.push(payload));

    const bridge = createEventBridge({
      transport,
      routes: {
        inbound: [
          {
            topic: 'kafka.topic',
            event: 'kafka.event',
            middleware: [
              async (_ctx) => {
                // short-circuit
              },
            ],
          },
        ],
      },
    });

    await bridge.start();

    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'kafka.topic',
      partition: 0,
      message: {
        key: null,
        value: Buffer.from(JSON.stringify({ skip: true })),
        timestamp: '1000',
      },
    });

    expect(emitted).toEqual([]);

    await bridge.stop();
  });

  it('handles validation failure on Kafka by routing to onError and nacking', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const errors: Array<{ direction: string; error: unknown }> = [];

    const bridge = createEventBridge({
      transport,
      routes: {
        inbound: [
          {
            topic: 'kafka.topic',
            event: 'kafka.event',
            validate: () => {
              throw new Error('Kafka validation error');
            },
          },
        ],
      },
      onError: (ctx) => errors.push({ direction: ctx.direction, error: ctx.error }),
    });

    await bridge.start();

    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'kafka.topic',
      partition: 0,
      message: {
        key: null,
        value: Buffer.from(JSON.stringify({})),
        timestamp: '1000',
      },
    });

    expect(errors.length).toBeGreaterThanOrEqual(1);
    const err0 = errors[0]?.error as Error | undefined;
    expect(err0?.message).toBe('Kafka validation error');

    await bridge.stop();
  });

  it('handles middleware failure on Kafka by routing to onError and nacking', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g1',
      kafkajs,
    });

    const errors: Array<{ direction: string; error: unknown }> = [];

    const bridge = createEventBridge({
      transport,
      routes: {
        inbound: [
          {
            topic: 'kafka.topic',
            event: 'kafka.event',
            middleware: [
              async () => {
                throw new Error('Kafka middleware error');
              },
            ],
          },
        ],
      },
      onError: (ctx) => errors.push({ direction: ctx.direction, error: ctx.error }),
    });

    await bridge.start();

    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'kafka.topic',
      partition: 0,
      message: {
        key: null,
        value: Buffer.from(JSON.stringify({})),
        timestamp: '1000',
      },
    });

    expect(errors.length).toBeGreaterThanOrEqual(1);
    const err1 = errors[0]?.error as Error | undefined;
    expect(err1?.message).toBe('Kafka middleware error');

    await bridge.stop();
  });

  it('decodes string message.value in eachMessage', async () => {
    const { mock: kafkajs, runConfigs } = makeMock();
    const received: unknown[] = [];
    const transport = kafkaTransport({
      client: { clientId: 'test', brokers: ['b:9092'] },
      groupId: 'g-str',
      kafkajs,
    });
    await transport.subscribe('str-topic', async (msg, ack) => {
      received.push(msg.payload);
      await ack.ack();
    });
    await transport.start?.();
    const eachMessage = runConfigs[0]?.eachMessage;
    await eachMessage?.({
      topic: 'str-topic',
      partition: 0,
      message: {
        key: null,
        value: JSON.stringify({ text: 'hello' }) as unknown as Buffer,
        timestamp: '1000',
      },
    });
    expect(received).toEqual([{ text: 'hello' }]);
    await transport.stop?.();
  });

  it('dynamically imports kafkajs when options.kafkajs is omitted', async () => {
    const { mock: bunMock } = await import('bun:test');
    const { mock: kafkajs } = makeMock();
    bunMock.module('kafkajs', () => kafkajs);
    const transport = kafkaTransport({
      client: { clientId: 'dyn', brokers: ['b:9092'] },
    });
    await transport.start?.();
    await transport.publish({ id: 'dyn-1', topic: 'dyn-topic', payload: { ok: true } });
    await transport.stop?.();
  });
});
