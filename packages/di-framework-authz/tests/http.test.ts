import { beforeEach, describe, expect, it } from 'bun:test';
import { type AuthStrategy, authenticated, noCredential } from '@di-framework/auth';
import { DEFERRED_AUTHORIZATION, withAuthRoutes } from '@di-framework/auth/http';
import { useContainer } from '@di-framework/core/container';
import { Controller, TypedRouter } from '@di-framework/http';
import { ResourceAction, ResourceAuthorization } from '../http.ts';
import {
  Allow,
  Deny,
  Equals,
  Owner,
  Policy,
  policyAuthorizationManager,
  policyRegistry,
} from '../index.ts';

describe('HTTP resource authorization', () => {
  beforeEach(() => {
    policyRegistry.clear();
    useContainer().clear();
  });
  it('binds direct static routes, infers actions, and runs after authentication', async () => {
    class DocumentPolicy {
      @Allow('read') read() {}
    }
    Policy('document')(DocumentPolicy);
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const calls: unknown[] = [];
    const manager = {
      authorize: (principal: unknown, context: unknown) => {
        calls.push([principal, context]);
        return { allowed: true as const };
      },
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class Documents {
      static read = secure.get('/documents/:id', () => Response.json({ ok: true }) as never);
    }
    Controller()(Documents);
    ResourceAuthorization(DocumentPolicy, { manager })(Documents);
    const response = await router.fetch(new Request('https://example.test/documents/d1'));
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect((calls[0] as any)[1].metadata).toMatchObject({
      resource: 'document',
      action: 'read',
      idParam: 'id',
    });
  });
  it('fails closed for decorator order and plain routes', () => {
    class P {
      @Allow('read') read() {}
    }
    Policy('x')(P);
    class Reversed {}
    expect(() => ResourceAuthorization(P)(Reversed)).toThrow(/stacked above/);
    const router = TypedRouter();
    class Plain {
      static read = router.get('/x/:id', () => new Response() as never);
    }
    Controller()(Plain);
    expect(() => ResourceAuthorization(P)(Plain)).toThrow(/withAuthRoutes/);
  });
  it('rejects route-level authorization, including false', () => {
    class P {
      @Allow('read') read() {}
    }
    Policy('x')(P);
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class C {
      static read = secure.get('/x/:id', () => new Response() as never, { authorization: false });
    }
    Controller()(C);
    expect(() => ResourceAuthorization(P)(C)).toThrow(/conflicts/);
  });

  it('validates explicit actions and policy references', () => {
    expect(() => ResourceAction('')).toThrow(/Unknown resource action/);
    expect(() => ResourceAction('not valid')).toThrow(/Unknown resource action/);
    expect(() => ResourceAction('archive')({ route: 1 }, 'route')).toThrow(/initialized static/);

    class MissingPolicy {}
    class MissingController {}
    Controller()(MissingController);
    expect(() => ResourceAuthorization(MissingPolicy)(MissingController)).toThrow(/not registered/);
  });

  it('rejects routes whose action cannot be inferred', () => {
    class P {
      @Allow('create') create() {}
    }
    Policy('x')(P);
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class C {
      static create = secure.post('/x/:id', () => new Response() as never);
    }
    Controller()(C);
    expect(() => ResourceAuthorization(P)(C)).toThrow(/Cannot infer a resource action/);
  });

  it('enforces real policies and redacts every deny path', async () => {
    class DocumentPolicy {
      @Allow('read') @Owner() owner() {}
      @Deny('read') @Equals('resource.locked', true) locked() {}
    }
    Policy('document')(DocumentPolicy);

    const records: Record<string, { ownerId: string; locked: boolean }> = {
      owned: { ownerId: 'u1', locked: false },
      locked: { ownerId: 'u1', locked: true },
      other: { ownerId: 'u2', locked: false },
    };
    const manager = policyAuthorizationManager({
      providers: { document: { load: async (id) => records[id] } },
    });
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class Documents {
      static read = secure.get('/documents/:id', () => Response.json({ ok: true }) as never);
    }
    Controller()(Documents);
    ResourceAuthorization(DocumentPolicy, { manager })(Documents);

    const owned = await router.fetch(new Request('https://example.test/documents/owned'));
    expect(owned.status).toBe(200);

    for (const id of ['locked', 'other', 'missing']) {
      const denied = await router.fetch(new Request(`https://example.test/documents/${id}`));
      expect(denied.status).toBe(403);
      expect((await denied.json()) as { error: string; code: string }).toEqual({
        error: 'Access denied',
        code: 'access_denied',
      });
    }

    const invoke = Documents.read as unknown as (request: Request) => Promise<Response>;
    const missingId = await invoke(new Request('https://example.test/documents'));
    expect(missingId.status).toBe(403);
    expect((await missingId.json()) as { error: string; code: string }).toEqual({
      error: 'Access denied',
      code: 'access_denied',
    });
  });

  it('rejects unauthenticated requests before invoking a permissive manager', async () => {
    class DocumentPolicy {
      @Allow('read') read() {}
    }
    Policy('document')(DocumentPolicy);
    const strategy: AuthStrategy = {
      name: 'anonymous',
      authenticate: async () => noCredential(),
    };
    let calls = 0;
    const manager = {
      authorize: () => {
        calls++;
        return { allowed: true as const };
      },
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class Documents {
      static read = secure.get('/documents/:id', () => Response.json({ ok: true }) as never);
    }
    Controller()(Documents);
    ResourceAuthorization(DocumentPolicy, { manager })(Documents);

    const response = await router.fetch(new Request('https://example.test/documents/d1'));
    expect(response.status).toBe(401);
    expect(calls).toBe(0);
  });

  it('infers create, update, delete, and explicit @ResourceAction routes', async () => {
    class DocPolicy {
      @Allow('create', 'update', 'delete', 'archive') all() {}
    }
    Policy('doc')(DocPolicy);
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const seen: any[] = [];
    const manager = {
      authorize: (_principal: unknown, context: any) => {
        seen.push(context.metadata);
        return { allowed: true as const };
      },
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });
    class Docs {
      static create = secure.post('/docs', () => Response.json({ ok: true }) as never);
      static update = secure.patch('/docs/:id', () => Response.json({ ok: true }) as never);
      static remove = secure.delete('/docs/:id', () => Response.json({ ok: true }) as never);
      static archive = secure.post('/docs/:id/archive', () => Response.json({ ok: true }) as never);
    }
    ResourceAction('archive')(Docs, 'archive');
    Controller()(Docs);
    ResourceAuthorization(DocPolicy, { manager })(Docs);

    const jsonInit = (method: string) => ({
      method,
      body: '{}',
      headers: { 'content-type': 'application/json' },
    });
    const r1 = await router.fetch(new Request('https://example.test/docs', jsonInit('POST')));
    const r2 = await router.fetch(new Request('https://example.test/docs/1', jsonInit('PATCH')));
    const r3 = await router.fetch(new Request('https://example.test/docs/1', { method: 'DELETE' }));
    const r4 = await router.fetch(
      new Request('https://example.test/docs/1/archive', jsonInit('POST')),
    );
    expect([r1.status, r2.status, r3.status, r4.status]).toEqual([200, 200, 200, 200]);

    expect(seen.map((m) => [m.action, m.collection])).toEqual([
      ['create', true],
      ['update', false],
      ['delete', false],
      ['archive', false],
    ]);
  });

  it('rejects missing method, unsupported paths, inherited routes, and unknown inferred actions', () => {
    class P {
      @Allow('read') read() {}
    }
    Policy('x')(P);
    const strategy: AuthStrategy = {
      name: 'test',
      authenticate: async () => authenticated({ sub: 'u1', method: 'bearer', authTime: 1 }),
    };
    const router = TypedRouter();
    const secure = withAuthRoutes(router, { strategy });

    // Missing method on route handler
    const noMethodHandler: any = () => new Response();
    noMethodHandler.path = '/x/:id';
    noMethodHandler[DEFERRED_AUTHORIZATION] = () => {};
    class NoMethod {
      static read = noMethodHandler;
    }
    Controller()(NoMethod);
    expect(() => ResourceAuthorization(P)(NoMethod)).toThrow(/withAuthRoutes static route/);

    // Unsupported path params
    class BadParam {
      static read = secure.get('/x/:other', () => new Response() as never);
    }
    Controller()(BadParam);
    expect(() => ResourceAuthorization(P)(BadParam)).toThrow(/unsupported resource path/);

    // Inherited resource routes
    class BaseCtrl {
      static read = secure.get('/x/:id', () => new Response() as never);
    }
    class ChildCtrl extends BaseCtrl {
      static list = secure.get('/x', () => new Response() as never);
    }
    Controller()(ChildCtrl);
    expect(() => ResourceAuthorization(P)(ChildCtrl)).toThrow(/Inherited resource routes/);

    // Unknown inferred action guard
    const ephemeralAction: any = () => new Response();
    ephemeralAction.path = '/x/:id';
    ephemeralAction.method = 'get';
    ephemeralAction[DEFERRED_AUTHORIZATION] = () => {};
    let reads = 0;
    Object.defineProperty(ephemeralAction, Symbol.for('@di-framework/authz:resource-action'), {
      get() {
        reads++;
        return reads <= 2 ? 'custom-unknown' : undefined;
      },
    });
    class Ephemeral {
      static read = ephemeralAction;
    }
    Controller()(Ephemeral);
    expect(() => ResourceAuthorization(P)(Ephemeral)).toThrow(/Unknown inferred action/);
  });
});
