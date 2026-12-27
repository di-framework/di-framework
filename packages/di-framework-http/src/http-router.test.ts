import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { useContainer } from '@di-framework/core/container';
import { HttpRouter, json, registry, TypedRouter } from '../index.ts';

describe('HttpRouter Builder & @HttpRouter Decorator', () => {
  afterEach(() => {
    registry.clear();
  });
  it('preserves TypedRouter as low-level backward-compatible factory', async () => {
    const router = TypedRouter();
    router.get('/ping', () => json({ status: 'pong' }));

    const res = await router.fetch(new Request('https://example.com/ping'));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.status).toBe('pong');
  });

  it('builds a router with path prefix, global middleware, and catch handler', async () => {
    let middlewareRan = false;

    const http = HttpRouter.builder()
      .prefix('/api/v1')
      .use((req) => {
        middlewareRan = true;
        (req as any).customHeader = 'tracked';
      })
      .catch((err) => new Response(JSON.stringify({ error: err.message }), { status: 500 }))
      .build();

    http.get('/health', (req) => {
      expect((req as any).customHeader).toBe('tracked');
      return json({ status: 'healthy' });
    });

    http.get('/error', () => {
      throw new Error('Boom!');
    });

    // 1. Prefixed route call
    const res = await http.fetch(new Request('https://example.com/api/v1/health'));
    expect(res.status).toBe(200);
    expect(middlewareRan).toBeTrue();

    // 2. Catch handler call
    const errRes = await http.fetch(new Request('https://example.com/api/v1/error'));
    expect(errRes.status).toBe(500);
    const errBody: any = await errRes.json();
    expect(errBody.error).toBe('Boom!');
  });

  it('supports custom builder extensions via .extend()', async () => {
    let extended = false;

    const http = HttpRouter.builder()
      .extend((_builder, router) => {
        extended = true;
        (router as any).customFacet = { ok: true };
      })
      .build();

    expect(extended).toBeTrue();
    expect((http as any).customFacet).toEqual({ ok: true });
    expect(http.router).toBeDefined();
  });

  it('supports auth extension registration and withAuth() option', async () => {
    let extensionCalled = false;

    HttpRouter.registerAuthExtension((_builder, router) => {
      extensionCalled = true;
      router.secure = { authenticated: true };
    });

    const http = HttpRouter.builder().withAuth().build();

    expect(extensionCalled).toBeTrue();
    expect(http.secure).toEqual({ authenticated: true });
  });

  it('works with @HttpRouter decorator and DI container resolution', async () => {
    @HttpRouter({
      prefix: '/app',
    })
    class AppRouter {}

    const routerFromTarget = HttpRouter.getRouter(AppRouter);
    expect(routerFromTarget).toBeDefined();
    expect(routerFromTarget?.prefixPath).toBe('/app');

    const container = useContainer();
    if (container && typeof container.resolve === 'function') {
      const resolvedRouter = container.resolve('HTTP_ROUTER');
      expect(resolvedRouter).toBeDefined();
    }
  });

  it('rebinds HTTP_ROUTER and the router class to the latest built router', () => {
    @HttpRouter({ prefix: '/first' })
    class FirstRouter {}
    @HttpRouter({ prefix: '/second' })
    class SecondRouter {}

    const container = useContainer();
    const second = HttpRouter.getRouter(SecondRouter);
    expect(container.resolve<unknown>('HTTP_ROUTER')).toBe(second);
    expect(container.resolve<unknown>(SecondRouter)).toBe(second);
    expect(container.resolve<unknown>(FirstRouter)).toBe(HttpRouter.getRouter(FirstRouter));
  });

  it('still attaches the router when the container rejects the registration', () => {
    const registerFactory = spyOn(useContainer(), 'registerFactory').mockImplementation(() => {
      throw new Error('container unavailable');
    });
    try {
      @HttpRouter({ prefix: '/detached' })
      class DetachedRouter {}

      expect(HttpRouter.getRouter(DetachedRouter)?.prefixPath).toBe('/detached');
      expect(registerFactory).toHaveBeenCalled();
    } finally {
      registerFactory.mockRestore();
    }
  });

  it('mounts static assets with prefix via builder and @HttpRouter({ static })', async () => {
    const pkg = {
      version: 1 as const,
      generatedAt: '2026-01-01T00:00:00.000Z',
      assets: {
        '/hello.txt': {
          path: '/hello.txt',
          contentType: 'text/plain',
          size: 5,
          hash: 'abc',
          etag: '"abc"',
          content: 'hello',
          encoding: 'utf-8' as const,
        },
      },
    };

    const prefixed = HttpRouter.builder()
      .prefix('/v1')
      .static('assets', { directory: '', package: pkg })
      .build();
    const res1 = await prefixed.router.fetch(new Request('http://localhost/v1/assets/hello.txt'));
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('hello');

    @HttpRouter({
      prefix: '/site',
      static: { prefix: '/static', directory: '', package: pkg },
    })
    class StaticSiteRouter {}

    const siteRouter = HttpRouter.getRouter(StaticSiteRouter);
    const res2 = await siteRouter!.router.fetch(
      new Request('http://localhost/site/static/hello.txt'),
    );
    expect(res2.status).toBe(200);
    expect(await res2.text()).toBe('hello');
  });
});
