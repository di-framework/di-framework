import { describe, expect, it } from 'bun:test';
import { Container } from '@di-framework/core/container';
import { evaluateRequirements } from '../src/authorization.ts';
import {
  Action,
  Arg,
  BoundedContext,
  Connection,
  Extends,
  Field,
  Implements,
  InputType,
  InterfaceType,
  Lookup,
  Portal,
  registerUnion,
  SemanticType,
  Subscription,
} from '../src/decorators.ts';
import { SemanticSchemaError } from '../src/errors.ts';
import { BatchLoader } from '../src/loader.ts';
import { defineFieldDeclaration } from '../src/metadata.ts';
import { containerEventIterator, ResolverFactory } from '../src/resolvers.ts';
import { ID, registerScalarName } from '../src/scalars.ts';
import {
  buildSemanticSchema,
  createGraphQLHandler,
  createGraphQLSSEHandler,
} from '../src/schema.ts';
import { printSDL } from '../src/sdl.ts';
import { buildTypeGraph } from '../src/type-graph.ts';
import { UnionRef } from '../src/types.ts';
import { withRegistry } from './helpers.ts';

/* -------------------------------------------------------------------------- */
/* src/authorization.ts                                                       */
/* -------------------------------------------------------------------------- */

describe('authorization claimMatches edge cases', () => {
  it('matches array actual against array expected', async () => {
    const allowed = await evaluateRequirements(
      [{ claims: { scopes: ['write', 'admin'] } }],
      'Query.secret',
      {
        parent: null,
        args: {},
        ctx: { user: { claims: { scopes: ['read', 'admin'] } } },
        info: {},
      },
    );
    expect(allowed).toBeNull();
  });

  it('matches array actual against scalar expected', async () => {
    const allowed = await evaluateRequirements([{ claims: { scopes: 'admin' } }], 'Query.secret', {
      parent: null,
      args: {},
      ctx: { user: { claims: { scopes: ['read', 'admin'] } } },
      info: {},
    });
    expect(allowed).toBeNull();

    const denied = await evaluateRequirements([{ claims: { scopes: 'owner' } }], 'Query.secret', {
      parent: null,
      args: {},
      ctx: { user: { claims: { scopes: 'viewer' } } },
      info: {},
    });
    expect(denied).not.toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* src/loader.ts                                                              */
/* -------------------------------------------------------------------------- */

describe('BatchLoader result validation', () => {
  it('rejects when batchFn returns wrong array length or non-array', async () => {
    const wrongLen = new BatchLoader<string, string>(async () => ['only-one']);
    await expect(Promise.all([wrongLen.load('a'), wrongLen.load('b')])).rejects.toThrow(
      /Batch function must return an array of 2 results.*got 1/,
    );

    const notArray = new BatchLoader<string, string>(async () => 'bad' as any);
    await expect(notArray.load('a')).rejects.toThrow(
      /Batch function must return an array of 1 results.*got string/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* src/scalars.ts                                                             */
/* -------------------------------------------------------------------------- */

describe('registerScalarName validation', () => {
  it('rejects invalid scalar names and spec scalar names', () => {
    expect(() => registerScalarName('123Bad')).toThrow(TypeError);
    expect(() => registerScalarName('String')).toThrow(TypeError);
  });
});

/* -------------------------------------------------------------------------- */
/* src/sdl.ts                                                                 */
/* -------------------------------------------------------------------------- */

describe('SDL interface @context directive', () => {
  it('emits @context on an interface when directives: true', () => {
    const graph = withRegistry((registry) => {
      @BoundedContext('Catalog')
      @InterfaceType()
      class Node {
        @Field(() => ID) id!: string;
      }

      @BoundedContext('Catalog')
      @SemanticType({ implements: () => Node })
      class Product extends Node {}

      @BoundedContext('Catalog')
      @Portal()
      class Query {
        @Field(() => Node)
        node(): Product {
          return Object.assign(new Product(), { id: '1' });
        }
      }

      return buildTypeGraph({ registry });
    });

    const sdl = printSDL(graph, { directives: true });
    expect(sdl).toContain('interface Node @context(name: "Catalog")');
  });
});

/* -------------------------------------------------------------------------- */
/* src/resolvers.ts                                                           */
/* -------------------------------------------------------------------------- */

describe('ResolverFactory edge cases', () => {
  it('throws on cyclic and deeply nested batch cache keys', async () => {
    const { factory, field } = withRegistry((registry) => {
      @SemanticType()
      class Item {
        @Field(() => String, { batch: 'loadMany' })
        label(@Arg('filter', () => String, { nullable: true }) filter?: any): string {
          return String(filter);
        }
        static loadMany(parents: Item[]) {
          return parents.map(() => 'ok');
        }
      }

      @Portal()
      class Query {
        @Field(() => Item)
        item(): Item {
          return new Item();
        }
      }

      const graph = buildTypeGraph({ registry });
      const itemObj = graph.objects.find((o) => o.name === 'Item')!;
      const f = itemObj.fields.find((fld) => fld.name === 'label')!;
      return { factory: new ResolverFactory({ graph, container: new Container() }), field: f };
    });

    const resolver = factory.createResolver(field);

    // Cyclic argument
    const cyclic: any = {};
    cyclic.self = cyclic;
    expect(() => resolver({}, { filter: cyclic }, {}, {})).toThrow(
      /stableStringify detected a cyclic value/,
    );

    // Deeply nested argument (> 64)
    let deep: any = 'leaf';
    for (let i = 0; i < 70; i++) deep = { next: deep };
    expect(() => resolver({}, { filter: deep }, {}, {})).toThrow(
      /stableStringify exceeded max depth/,
    );
  });

  it('createSubscribe throws for non-subscription field', () => {
    const { factory, field } = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field(() => String)
        ping(): string {
          return 'pong';
        }
      }
      const graph = buildTypeGraph({ registry });
      return {
        factory: new ResolverFactory({ graph, container: new Container() }),
        field: graph.query!.fields[0]!,
      };
    });

    expect(() => factory.createSubscribe(field)).toThrow(/is not a subscription field/);
  });

  it('resolveHolder falls back to parent for unknown holder kind and instanceOf falls back to new target()', async () => {
    const { factory, field } = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field(() => String)
        hello(): string {
          return 'world';
        }
      }
      const graph = buildTypeGraph({ registry });
      const container = new Container();
      // Force container.construct to throw so instanceOf falls back to `new target()`
      (container as any).construct = () => {
        throw new Error('construct failed');
      };
      return {
        factory: new ResolverFactory({ graph, container }),
        field: graph.query!.fields[0]!,
      };
    });

    // Normal portal call exercises instanceOf fallback
    const resolver = factory.createResolver(field);
    expect(await resolver({}, {}, {}, {})).toBe('world');

    // Unknown holder kind exercises default branch in resolveHolder
    const weirdField = {
      ...field,
      source: { ...field.source, holder: 'unknown' as any },
    };
    const weirdResolver = factory.createResolver(weirdField);
    expect(await weirdResolver({ hello: () => 'from-parent' }, {}, {}, {})).toBe('from-parent');
  });

  it('invoke throws when method is not callable on resolved instance', () => {
    const { factory, field } = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field(() => String)
        hello(): string {
          return 'world';
        }
      }
      const graph = buildTypeGraph({ registry });
      return {
        factory: new ResolverFactory({ graph, container: new Container() }),
        field: graph.query!.fields[0]!,
      };
    });

    const brokenField = {
      ...field,
      source: { ...field.source, holder: 'unknown' as any },
    };
    const resolver = factory.createResolver(brokenField);
    expect(() => resolver({ hello: 123 }, {}, {}, {})).toThrow(/is not callable/);
  });

  it('coerceInput handles non-array for list type and rejects excessive depth', () => {
    const { factory, listField, deepField } = withRegistry((registry) => {
      @InputType()
      class NodeInput {
        @Field(() => NodeInput, { nullable: true })
        child?: NodeInput;
      }

      @Portal()
      class Query {
        @Field(() => String)
        withList(@Arg('items', () => [String]) items: any): string {
          return String(items);
        }

        @Field(() => String)
        withDeep(@Arg('node', () => NodeInput) node: any): string {
          return String(Boolean(node));
        }
      }

      const graph = buildTypeGraph({ registry });
      return {
        factory: new ResolverFactory({ graph, container: new Container() }),
        listField: graph.query!.fields.find((f) => f.name === 'withList')!,
        deepField: graph.query!.fields.find((f) => f.name === 'withDeep')!,
      };
    });

    // Non-array passed for list type returns value as-is
    const listResolver = factory.createResolver(listField);
    expect(listResolver({}, { items: 'not-an-array' }, {}, {})).toBe('not-an-array');

    // Deeply nested input (> 64) throws
    let deep: any = {};
    for (let i = 0; i < 70; i++) deep = { child: deep };
    const deepResolver = factory.createResolver(deepField);
    expect(() => deepResolver({}, { node: deep }, {}, {})).toThrow(
      /coerceInput exceeded max type\/value depth/,
    );
  });

  it('batch resolver throws when batch target is not a function', async () => {
    const { factory, field } = withRegistry((registry) => {
      @SemanticType()
      class Item {
        @Field(() => String, { batch: 'missingBatchFn' })
        label(): string {
          return 'x';
        }
      }
      @Portal()
      class Query {
        @Field(() => Item)
        item(): Item {
          return new Item();
        }
      }
      const graph = buildTypeGraph({ registry });
      const itemObj = graph.objects.find((o) => o.name === 'Item')!;
      return {
        factory: new ResolverFactory({ graph, container: new Container() }),
        field: itemObj.fields[0]!,
      };
    });

    const resolver = factory.createResolver(field);
    await expect(resolver({}, {}, {}, {})).rejects.toThrow(/is not a batch function/);
  });

  it('entity action resolver throws when @Lookup is not a function or returns null', async () => {
    const { factory, field, ItemClass } = withRegistry((registry) => {
      @SemanticType({ key: 'id' })
      class Item {
        @Field(() => ID) id!: string;

        @Action(() => String)
        archive(): string {
          return 'archived';
        }

        @Lookup()
        static load(id: string): Item | null {
          return id === 'missing' ? null : Object.assign(new Item(), { id });
        }
      }

      @Portal()
      class Query {
        @Field(() => Item)
        item(): Item {
          return Object.assign(new Item(), { id: '1' });
        }
      }

      const graph = buildTypeGraph({ registry });
      return {
        factory: new ResolverFactory({ graph, container: new Container() }),
        field: graph.mutation!.fields[0]!,
        ItemClass: Item,
      };
    });

    const resolver = factory.createResolver(field);

    // Lookup returns null -> throws not found
    await expect(resolver({}, { id: 'missing' }, {}, {})).rejects.toThrow(/was not found/);

    // Lookup is not a function -> throws
    const orig = ItemClass.load;
    (ItemClass as any).load = 'not-a-fn';
    try {
      await expect(resolver({}, { id: '1' }, {}, {})).rejects.toThrow(
        /is not a static @Lookup method/,
      );
    } finally {
      ItemClass.load = orig;
    }
  });

  it('containerEventIterator buffers events emitted before next() is called', async () => {
    const container = new Container();
    const iterator = containerEventIterator(container, 'buffered.event', (p) => p);
    container.emit('buffered.event' as any, 'first');
    const result = await iterator.next();
    expect(result).toEqual({ value: 'first', done: false });
    await iterator.return!();
  });
});

/* -------------------------------------------------------------------------- */
/* src/schema.ts                                                              */
/* -------------------------------------------------------------------------- */

describe('schema.ts edge cases', () => {
  it('federation _entities rejects non-function @Lookup', async () => {
    const { api, ItemClass } = withRegistry((registry) => {
      @SemanticType({ boundary: true, key: 'id' })
      class Item {
        @Field(() => ID) id!: string;

        @Lookup()
        static load(id: string) {
          return Object.assign(new Item(), { id });
        }
      }
      @Portal()
      class Query {
        @Field(() => Item)
        item(): Item {
          return Object.assign(new Item(), { id: '1' });
        }
      }
      return {
        api: buildSemanticSchema({ registry, container: new Container(), federation: true }),
        ItemClass: Item,
      };
    });

    const orig = ItemClass.load;
    (ItemClass as any).load = 'broken';
    try {
      const res = await api.execute({
        query:
          'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Item { id } } }',
        variables: { reps: [{ __typename: 'Item', id: '1' }] },
      });
      expect(res.errors?.[0]?.message).toContain('is not a static @Lookup');
    } finally {
      ItemClass.load = orig;
    }
  });

  it('createTypeResolver returns undefined when value matches neither instanceof nor __typename', async () => {
    const api = withRegistry((registry) => {
      @InterfaceType()
      class Node {
        @Field(() => ID) id!: string;
      }
      @SemanticType({ implements: () => Node })
      class Item extends Node {}

      @Portal()
      class Query {
        @Field(() => Node, { nullable: true })
        node(): any {
          return { id: '1', __typename: 'UnknownType' };
        }
      }
      return buildSemanticSchema({ registry, container: new Container() });
    });

    const res = await api.execute({ query: '{ node { id } }' });
    expect(res.errors?.length).toBeGreaterThan(0);
  });

  it('enforces maxDepth and maxComplexity including named and cyclic fragments', async () => {
    const api = withRegistry((registry) => {
      @SemanticType()
      class Node {
        @Field(() => ID) id!: string;
        @Field(() => Node, { nullable: true })
        child(): Node | null {
          return null;
        }
      }
      @Portal()
      class Query {
        @Field(() => Node)
        root(): Node {
          return Object.assign(new Node(), { id: '1' });
        }
      }
      return buildSemanticSchema({
        registry,
        container: new Container(),
        maxDepth: 2,
        maxComplexity: 2,
      });
    });

    // Named fragment with depth 3 and complexity 4 triggers both limits
    const res = await api.execute({
      query: `
        fragment F on Node { id child { id } }
        query { root { ...F } }
      `,
    });
    expect(res.errors?.some((e) => e.extensions?.code === 'QUERY_DEPTH_LIMIT')).toBe(true);
    expect(res.errors?.some((e) => e.extensions?.code === 'QUERY_COMPLEXITY_LIMIT')).toBe(true);
  });

  it('subscribe() returns formatted ExecutionResult when graphql subscribe returns non-iterator', async () => {
    const api = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field(() => String)
        ping(): string {
          return 'pong';
        }
        @Subscription('ev', () => String)
        sub(): string {
          return 'x';
        }
      }
      return buildSemanticSchema({ registry, container: new Container() });
    });

    // Asking subscribe() with an unknown operationName makes graphql subscribe() return an ExecutionResult
    const res = await api.subscribe({
      query: 'subscription A { sub }',
      operationName: 'NonExistent',
    });
    expect('errors' in res).toBe(true);
  });

  it('createGraphQLHandler supports multipart/form-data and persistedQueries', async () => {
    const api = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field(() => String)
        ping(): string {
          return 'pong';
        }
      }
      return buildSemanticSchema({ registry, container: new Container() });
    });

    const persistedQueries = new Map([['abc123', '{ ping }']]);
    const handler = createGraphQLHandler(api, { persistedQueries });

    // multipart/form-data
    const form = new FormData();
    form.set('operations', JSON.stringify({ query: '{ ping }' }));
    const mpRes = await handler(
      new Request('http://localhost/graphql', { method: 'POST', body: form }),
    );
    expect(mpRes.status).toBe(200);
    expect(await mpRes.json()).toEqual({ data: { ping: 'pong' } });

    // persistedQueries hash lookup
    const pqRes = await handler(
      new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ extensions: { persistedQuery: { sha256Hash: 'abc123' } } }),
      }),
    );
    expect(pqRes.status).toBe(200);
    expect(await pqRes.json()).toEqual({ data: { ping: 'pong' } });
  });

  it('createGraphQLSSEHandler tolerates controller.close() after stream cancel', async () => {
    let resolveNext!: (v: IteratorResult<any>) => void;
    const fakeApi: any = {
      async subscribe() {
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          next() {
            return new Promise<IteratorResult<any>>((r) => {
              resolveNext = r;
            });
          },
          return() {
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };

    const handler = createGraphQLSSEHandler(fakeApi);
    const req = new Request('http://localhost/graphql?query=subscription+%7B+ticks+%7D');
    const res = await handler(req);
    const reader = res.body!.getReader();
    // Cancel the reader so the underlying controller is closed, then let the iterator finish
    await reader.cancel();
    resolveNext({ value: undefined, done: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(res.status).toBe(200);
  });
});

/* -------------------------------------------------------------------------- */
/* src/type-graph.ts                                                          */
/* -------------------------------------------------------------------------- */

describe('type-graph.ts validation and edge cases', () => {
  it('rejects duplicate semantic type names', () => {
    expect(() =>
      withRegistry((registry) => {
        @SemanticType({ name: 'Dup' })
        class A {
          @Field(() => String) a!: string;
        }
        @SemanticType({ name: 'Dup' })
        class B {
          @Field(() => String) b!: string;
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/Two classes claim the semantic type 'Dup'/);
  });

  it('rejects @Subscription on non-portal @SemanticType', () => {
    expect(() =>
      withRegistry((registry) => {
        @SemanticType()
        class Bad {
          @Subscription('x', () => String)
          sub(): string {
            return 'x';
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/@Subscription is only supported on portals/);
  });

  it('rejects @Action on @InterfaceType', () => {
    expect(() =>
      withRegistry((registry) => {
        @InterfaceType()
        class BadIface {
          @Action(() => String)
          act(): string {
            return 'x';
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/interfaces may only declare @Field members/);
  });

  it('copies inherited interface fields onto concrete implementation that does not redeclare them', () => {
    const graph = withRegistry((registry) => {
      @InterfaceType()
      class Named {
        @Field(() => String)
        name(): string {
          return 'default';
        }
      }

      @Implements(() => Named)
      @SemanticType({ implements: [() => Named] })
      class Thing {
        @Field(() => ID) id!: string;
      }

      @Portal()
      class Query {
        @Field(() => Thing)
        thing(): Thing {
          return new Thing();
        }
      }

      return buildTypeGraph({ registry });
    });

    const thing = graph.objects.find((o) => o.name === 'Thing')!;
    expect(thing.fields.some((f) => f.name === 'name')).toBe(true);
  });

  it('rejects @Connection over non-object or out-of-context type', () => {
    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          @Connection(() => String)
          items(): string[] {
            return [];
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/@Connection needs a @SemanticType to paginate over/);

    expect(() =>
      withRegistry((registry) => {
        @BoundedContext('Other')
        @SemanticType()
        class Hidden {
          @Field(() => ID) id!: string;
        }
        @BoundedContext('Main')
        @Portal()
        class Query {
          @Connection(() => Hidden)
          items(): Hidden[] {
            return [];
          }
        }
        buildTypeGraph({ registry, contexts: ['Main'], boundaryStubs: false });
      }),
    ).toThrow(/outside the selected bounded contexts/);
  });

  it('rejects unregistered UnionRef', () => {
    expect(() =>
      withRegistry((registry) => {
        const ghost = new UnionRef('Ghost', () => []);
        @Portal()
        class Query {
          @Field(() => ghost)
          item(): any {
            return null;
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/was never registered with registerUnion/);
  });

  it('rejects @Subscription with missing event name on portal', () => {
    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          sub(): string {
            return 'x';
          }
        }
        defineFieldDeclaration(Query.prototype, {
          propertyKey: 'sub',
          kind: 'subscription',
          member: 'method',
          event: '',
          options: {},
          params: [],
        });
        buildTypeGraph({ registry });
      }),
    ).toThrow(/missing event name/);
  });

  it('rejects @Action on @SemanticType that has @Lookup but no key', () => {
    expect(() =>
      withRegistry((registry) => {
        @SemanticType()
        class Keyless {
          @Field(() => String) name!: string;
          @Action(() => String)
          doIt(): string {
            return 'ok';
          }
          @Lookup()
          static load() {
            return new Keyless();
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/declares @Action methods but has no key/);
  });

  it('infers conventional info and parent params and rejects unnamed args', () => {
    const graph = withRegistry((registry) => {
      @SemanticType({ key: 'id' })
      class User {
        @Field(() => ID) id!: string;
      }

      @Extends(() => User)
      class UserExt {
        @Field(() => String)
        greeting(parent: User, info: any): string {
          return `${parent.id}:${Boolean(info)}`;
        }
      }

      @Portal()
      class Query {
        @Field(() => User)
        user(): User {
          return new User();
        }
      }

      return buildTypeGraph({ registry });
    });

    const userObj = graph.objects.find((o) => o.name === 'User')!;
    const greeting = userObj.fields.find((f) => f.name === 'greeting')!;
    expect(greeting.source.params.map((p) => p.kind)).toEqual(['parent', 'info']);

    // Unnamed argument (explicit @Arg with empty name on a parameterless method) throws
    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          @Field(() => String)
          bad(@Arg('' as any, () => String) _x?: any): string {
            return String(_x);
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/cannot determine the name of argument #0/);
  });

  it('handles nullable untyped field, empty list type, unregistered class, and unsupported type ref', () => {
    const graph = withRegistry((registry) => {
      @Portal()
      class Query {
        @Field({ nullable: true })
        untyped(): string | null {
          return null;
        }
      }
      return buildTypeGraph({ registry });
    });
    expect(graph.query!.fields[0]!.type).toEqual({ kind: 'scalar', name: 'String' });

    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          @Field(() => [] as any)
          bad(): any {
            return [];
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/empty list type/);

    expect(() =>
      withRegistry((registry) => {
        class Plain {}
        @Portal()
        class Query {
          @Field(() => Plain as any)
          bad(): any {
            return null;
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/is not a semantic type/);

    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          @Field(() => 42 as any)
          bad(): any {
            return null;
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/unsupported type reference/);
  });

  it('rejects @Extends targeting non-semantic type or declaring @Action, and skips out-of-context extension target', () => {
    expect(() =>
      withRegistry((registry) => {
        class NotSemantic {}
        @Extends(() => NotSemantic as any)
        class BadExt {
          @Field(() => String) x!: string;
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/which is not a @SemanticType/);

    // Out-of-context target is skipped cleanly when boundaryStubs: false
    const graph = withRegistry((registry) => {
      @BoundedContext('Other')
      @SemanticType()
      class Remote {
        @Field(() => ID) id!: string;
      }
      @BoundedContext('Main')
      @Extends(() => Remote)
      class RemoteExt {
        @Field(() => String) extra!: string;
      }
      @BoundedContext('Main')
      @Portal()
      class Query {
        @Field(() => String) ok!: string;
      }
      return buildTypeGraph({ registry, contexts: ['Main'], boundaryStubs: false });
    });
    expect(graph.query!.fields[0]!.name).toBe('ok');

    expect(() =>
      withRegistry((registry) => {
        @SemanticType()
        class Local {
          @Field(() => ID) id!: string;
        }
        @Extends(() => Local)
        class BadActionExt {
          @Action(() => String)
          act(): string {
            return 'x';
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/extensions may only declare @Field members/);
  });

  it('rejects duplicate field names on the same type', () => {
    expect(() =>
      withRegistry((registry) => {
        @Portal()
        class Query {
          @Field(() => String, { name: 'dup' })
          a(): string {
            return 'a';
          }
          @Field(() => String, { name: 'dup' })
          b(): string {
            return 'b';
          }
        }
        buildTypeGraph({ registry });
      }),
    ).toThrow(/Query\.dup is declared twice/);
  });
});
