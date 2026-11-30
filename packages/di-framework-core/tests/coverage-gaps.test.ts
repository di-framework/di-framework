import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { ApplicationContext } from '../application-context';
import { Container, defineMetadata, useContainer } from '../container';
import {
  Component,
  Cron,
  Publisher,
  Subscriber,
  Telemetry,
  TelemetryListener,
} from '../decorators';
import {
  IncompatibleContractError,
  LocalServiceDevManager,
  ServiceBinding,
  ServiceBindingRegistry,
  ServiceBindingRuntime,
  serviceBindingToken,
  UnboundCallerError,
} from '../service-bindings';

describe('di-framework-core coverage gaps', () => {
  afterEach(() => {
    delete process.env.DI_BINDINGS;
    delete process.env.DI_SERVICE_GRANTS;
    useContainer().clear();
    ServiceBindingRuntime.current.registry.clear();
  });

  describe('ApplicationContext edge cases', () => {
    it('rejects start() after stop() and handles stop() in new state', async () => {
      const ctx = new ApplicationContext(new Container());
      await ctx.stop();
      await expect(ctx.start()).rejects.toThrow(
        'ApplicationContext cannot start after it is stopped',
      );
    });

    it('awaits in-flight start() when stop() is called while starting (success and failure)', async () => {
      const container1 = new Container();
      let resolveStart!: () => void;
      let stopped = false;
      class SlowComp {
        async start() {
          await new Promise<void>((r) => {
            resolveStart = r;
          });
        }
        stop() {
          stopped = true;
        }
      }
      const ctx1 = new ApplicationContext(container1).bootstrap(SlowComp);
      const startP = ctx1.start();
      const stopP = ctx1.stop();
      resolveStart();
      await startP;
      await stopP;
      expect(stopped).toBe(true);

      const container2 = new Container();
      let rejectStart!: (e: Error) => void;
      class FailingComp {
        async start() {
          await new Promise<void>((_, rej) => {
            rejectStart = rej;
          });
        }
      }
      const ctx2 = new ApplicationContext(container2).bootstrap(FailingComp);
      const startP2 = ctx2.start();
      const stopP2 = ctx2.stop();
      rejectStart(new Error('boom'));
      await expect(startP2).rejects.toThrow('boom');
      await stopP2;
    });

    it('surfaces component stop() error during cleanup on stop()', async () => {
      const container = new Container();
      class BadStopComp {
        start() {}
        stop() {
          throw new Error('stop-failed');
        }
      }
      const ctx = new ApplicationContext(container).bootstrap(BadStopComp);
      await ctx.start();
      await expect(ctx.stop()).rejects.toThrow('stop-failed');
    });
  });

  describe('Container edge cases', () => {
    it('throws on invalid cron field count and impossible cron date', () => {
      const c1 = new Container();
      class BadCronFields {
        @Cron('0 0 *')
        run() {}
      }
      c1.register(BadCronFields);
      expect(() => c1.resolve(BadCronFields)).toThrow('expected 5 fields');

      const c2 = new Container();
      class ImpossibleCron {
        @Cron('0 0 31 2 *')
        run() {}
      }
      c2.register(ImpossibleCron);
      expect(() => c2.resolve(ImpossibleCron)).toThrow('No matching cron time found');
    });

    it('resolves unregistered service-binding tokens (global, caller-scoped, and fallback to global)', () => {
      const c = new Container();
      const globalClient = c.resolve<any>('service-binding:billing');
      expect(globalClient.$bindingMeta.bindingName).toBe('billing');

      // Caller-scoped resolves to already-registered global token
      const scopedToGlobal = c.resolve<any>('service-binding:orders:billing');
      expect(scopedToGlobal).toBe(globalClient);

      // Caller-scoped when global is not registered creates caller-scoped client
      const scopedFresh = c.resolve<any>('service-binding:orders:inventory');
      expect(scopedFresh.$bindingMeta.bindingName).toBe('inventory');
      expect(scopedFresh.$bindingMeta.caller).toBe('orders');
    });

    it('detects circular dependency in construct()', () => {
      const c = new Container();
      class SelfConstruct {
        constructor() {
          c.construct(SelfConstruct);
        }
      }
      expect(() => c.construct(SelfConstruct)).toThrow(
        'Circular dependency detected while constructing',
      );
    });

    it('catches errors thrown by container listeners, @Subscriber, @TelemetryListener, and @Publisher sync/logging', () => {
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const c = new Container();
        c.on('registered', () => {
          throw new Error('listener-err');
        });
        c.registerValue('x', 1);
        expect(errSpy).toHaveBeenCalled();

        class EventService {
          @Subscriber('boom-evt')
          onBoom() {
            throw new Error('sub-err');
          }

          @Publisher({ event: 'boom-evt', logging: true })
          syncThrow(nonError: boolean) {
            if (nonError) throw 'string-err';
            throw new Error('pub-sync-err');
          }

          @TelemetryListener()
          onTel() {
            throw new Error('tel-listener-err');
          }

          @Telemetry()
          doWork() {
            return 42;
          }
        }

        c.register(EventService);
        const svc = c.resolve(EventService);
        expect(() => svc.syncThrow(false)).toThrow('pub-sync-err');
        expect(() => svc.syncThrow(true)).toThrow('string-err');
        expect(svc.doWork()).toBe(42);
      } finally {
        errSpy.mockRestore();
        logSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('resolves constructor params via design:paramtypes (by class, by name, and throws when missing)', () => {
      const c = new Container();
      class DepByClass {}
      class DepByName {}
      class MissingDep {}

      c.register(DepByClass);
      c.registerValue('DepByName', new DepByName());

      class ConsumerOk {
        constructor(
          public a: DepByClass,
          public b: DepByName,
        ) {}
      }
      defineMetadata('design:paramtypes', [DepByClass, DepByName], ConsumerOk);
      const ok = c.construct(ConsumerOk);
      expect(ok.a).toBeInstanceOf(DepByClass);
      expect(ok.b).toBeInstanceOf(DepByName);

      class ConsumerMissing {
        constructor(public m: MissingDep) {}
      }
      defineMetadata('design:paramtypes', [MissingDep], ConsumerMissing);
      expect(() => c.construct(ConsumerMissing)).toThrow(
        'Cannot resolve dependency of type MissingDep for parameter #0 in ConsumerMissing',
      );
    });

    it('warns when @Component property injection fails', () => {
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const c = new Container();
        class PropFail {
          @Component('does-not-exist')
          missing!: any;
        }
        c.register(PropFail);
        const inst = c.resolve(PropFail);
        expect(inst.missing).toBeUndefined();
        expect(warnSpy).toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('service-bindings edge cases', () => {
    it('covers IncompatibleContractError branches without operation', () => {
      const errWithMissing = new IncompatibleContractError(
        'caller',
        'bind',
        'target',
        undefined,
        ['opA'],
        ['opB'],
      );
      expect(errWithMissing.message).toContain('missing operations: [opB]');

      const errGeneric = new IncompatibleContractError('caller', 'bind', 'target', undefined, [
        'opA',
      ]);
      expect(errGeneric.message).toContain('Check contract compatibility');
    });

    it('covers ServiceBindingRegistry.isAuthorized with allowed operations', () => {
      const reg = new ServiceBindingRegistry();
      reg.addGrant({ caller: 'svc-a', target: 'svc-b', allowedOperations: ['read'] });
      expect(reg.isAuthorized('svc-a', 'svc-b', 'read')).toBe(true);
      expect(reg.isAuthorized('svc-a', 'svc-b', 'write')).toBe(false);
    });

    it('covers LocalServiceDevManager.formatStatusTable with diagnostics', () => {
      const rt = new ServiceBindingRuntime();
      rt.configure({
        currentServiceId: 'orders',
        callers: { orders: { payments: { target: 'payments-svc' } } },
      });
      const dev = new LocalServiceDevManager(rt);
      const output = dev.formatStatusTable();
      expect(output).toContain('[Diag]');
    });

    it('covers @ServiceBinding decorator catch when container.has throws', () => {
      const hasSpy = spyOn(Container.prototype, 'has').mockImplementation(() => {
        throw new Error('container-not-ready');
      });
      try {
        class DecoratedTarget {
          @ServiceBinding('payments')
          payments!: any;
        }
        expect(DecoratedTarget).toBeDefined();
      } finally {
        hasSpy.mockRestore();
      }
    });

    it('covers ServiceBindingRuntime configure, container mock, mock auth/contract errors, target contract error, and env parsing', async () => {
      const warnSpy = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        // 1. Environment loading: valid DI_BINDINGS + invalid DI_SERVICE_GRANTS
        process.env.DI_BINDINGS = JSON.stringify({
          bStr: 'target-str',
          bObj: { target: 'target-obj' },
        });
        process.env.DI_SERVICE_GRANTS = '{invalid-json';
        const envRt1 = new ServiceBindingRuntime();
        expect(envRt1.registry.getCallerBinding(envRt1.getCurrentServiceId(), 'bStr')?.target).toBe(
          'target-str',
        );
        expect(envRt1.registry.getCallerBinding(envRt1.getCurrentServiceId(), 'bObj')?.target).toBe(
          'target-obj',
        );

        // 2. Environment loading: invalid DI_BINDINGS
        process.env.DI_BINDINGS = '{invalid-json';
        delete process.env.DI_SERVICE_GRANTS;
        new ServiceBindingRuntime();
        expect(warnSpy).toHaveBeenCalled();

        // 3. configure() with environment, enforceAuthorization, callers mock, bindings string & object with mock
        const rt = new ServiceBindingRuntime();
        rt.configure({
          currentServiceId: 'app',
          environment: 'staging',
          enforceAuthorization: false,
          callers: {
            c1: {
              b1: { target: 't1', mock: { ping: () => 'pong' } },
            },
          },
          bindings: {
            bStr: 't-str',
            bMock: { target: 't-mock', mock: { hello: () => 'hi' } },
          },
        });
        expect(await rt.invoke<string>('c1', 'b1', 'ping', [])).toBe('pong');
        expect(await rt.invoke<string>('app', 'bMock', 'hello', [])).toBe('hi');

        // 4. Container-resolved caller-scoped mock
        const container = useContainer();
        container.registerValue(serviceBindingToken('c-bind', 'c-caller'), {
          run: () => 'from-container',
        });
        expect(await rt.invoke<string>('c-caller', 'c-bind', 'run', [])).toBe('from-container');

        // 5. Container resolution error caught in invoke()
        container.registerFactory(serviceBindingToken('err-bind', 'err-caller'), () => {
          throw new Error('factory-boom');
        });
        rt.clearMocks();
        rt.registry.registerService({
          name: 'err-target',
          instance: { ok: () => 'ok' },
          operations: new Set(['ok']),
          requiresAuthorization: false,
          status: 'running',
        });
        rt.configure({
          callers: { 'err-caller': { 'err-bind': { target: 'err-target' } } },
        });
        expect(await rt.invoke<string>('err-caller', 'err-bind', 'ok', [])).toBe('ok');

        // 6. Mock with enforceAuthorizationOnMocks = true and no grant -> UnboundCallerError
        const authRt = new ServiceBindingRuntime();
        authRt.setEnforceAuthorization(true);
        authRt.setEnforceAuthorizationOnMocks(true);
        authRt.substituteMock('sec-bind', { doOp: () => 'ok' }, 'unauth-caller');
        await expect(authRt.invoke('unauth-caller', 'sec-bind', 'doOp', [])).rejects.toBeInstanceOf(
          UnboundCallerError,
        );

        // 7. Mock missing operation -> IncompatibleContractError
        authRt.setEnforceAuthorizationOnMocks(false);
        await expect(
          authRt.invoke('unauth-caller', 'sec-bind', 'missingOp', []),
        ).rejects.toBeInstanceOf(IncompatibleContractError);

        // 8. Target service registered with operation name, but property is not a function -> IncompatibleContractError
        rt.registry.registerService({
          name: 'broken-target',
          instance: { notAFn: 123 } as any,
          operations: new Set(['notAFn']),
          requiresAuthorization: false,
          status: 'running',
        });
        rt.configure({
          callers: { app: { broken: { target: 'broken-target' } } },
        });
        await expect(rt.invoke('app', 'broken', 'notAFn', [])).rejects.toBeInstanceOf(
          IncompatibleContractError,
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });
});
