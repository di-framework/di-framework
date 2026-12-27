import {
  CRON_JOB_DEFINITIONS_KEY,
  type CronExecutionResult,
  type CronInvocationContext,
  type CronJobDefinition,
  type CronMode,
  type CronOptions,
  CronRuntime,
  formatJobId,
  type MethodCronMetadata,
  normalizeCronExpression,
} from './cron/index';
import { createServiceBindingClient } from './service-bindings/proxy';

/**
 * Dependency Injection Container
 *
 * Manages service registration, dependency resolution, and instance lifecycle.
 * Supports singleton pattern and automatic dependency injection via decorators.
 * Works with SWC and TypeScript's native decorator support.
 */

type Constructor<T = any> = new (...args: any[]) => T;
type ServiceFactory<T = any> = () => T;
type ServiceDefinition<T = any> = {
  type: Constructor<T> | ServiceFactory<T>;
  singleton: boolean;
  instance?: T;
  hasInstance?: boolean;
};

type ContainerEventName =
  | 'registered'
  | 'resolved'
  | 'cleared'
  | 'constructed'
  | 'telemetry'
  | string;
type ContainerEventPayloads = {
  registered: {
    key: string | Constructor;
    singleton: boolean;
    kind: 'class' | 'factory' | 'value';
  };
  resolved: {
    key: string | Constructor;
    instance: any;
    singleton: boolean;
    fromCache: boolean;
  };
  constructed: {
    key: Constructor;
    instance: any;
    overrides: Record<number, any>;
  };
  cleared: {
    count: number;
  };
  telemetry: {
    className: string;
    methodName: string;
    args: any[];
    startTime: number;
    endTime?: number;
    result?: any;
    error?: any;
  };
};
type Listener<T> = (payload: T) => void;

const _INJECTABLE_METADATA_KEY = 'di:injectable';
const INJECT_METADATA_KEY = 'di:inject';
const DESIGN_PARAM_TYPES_KEY = 'design:paramtypes';
export const TELEMETRY_METADATA_KEY = 'di:telemetry';
export const TELEMETRY_LISTENER_METADATA_KEY = 'di:telemetry-listener';
export const PUBLISHER_METADATA_KEY = 'di:publisher';
export const SUBSCRIBER_METADATA_KEY = 'di:subscriber';
export const CRON_METADATA_KEY = 'di:cron';
export const QUEUE_HANDLER_METADATA_KEY = 'di:queue_handler';

/**
 * Simple metadata storage that doesn't require reflect-metadata
 * Works with SWC's native decorator support
 */
const metadataStore = new Map<any, Map<string | symbol, any>>();

function defineMetadata(key: string | symbol, value: any, target: any): void {
  if (!metadataStore.has(target)) {
    metadataStore.set(target, new Map());
  }
  metadataStore.get(target)?.set(key, value);
}

function getMetadata(key: string | symbol, target: any): any {
  return metadataStore.get(target)?.get(key);
}

function hasMetadata(key: string | symbol, target: any): boolean {
  return metadataStore.has(target) && Boolean(metadataStore.get(target)?.has(key));
}

function getOwnMetadata(key: string | symbol, target: any): any {
  return getMetadata(key, target);
}

// Parse a single cron field into an array of matching values.
// Supports: * (any), star/N (step), N (exact), N,M (list), N-M (range)
function parseCronField(field: string, min: number, max: number): number[] {
  if (field === '*') {
    const out: number[] = [];
    for (let i = min; i <= max; i++) out.push(i);
    return out;
  }
  if (field.startsWith('*/')) {
    const step = parseInt(field.slice(2), 10);
    const out: number[] = [];
    for (let i = min; i <= max; i++) {
      if (i % step === 0) out.push(i);
    }
    return out;
  }
  if (field.includes(',')) {
    return field.split(',').map((s) => parseInt(s.trim(), 10));
  }
  if (field.includes('-')) {
    const [lo = 0, hi = 0] = field.split('-').map((s) => parseInt(s.trim(), 10));
    const out: number[] = [];
    for (let i = lo; i <= hi; i++) out.push(i);
    return out;
  }
  return [parseInt(field, 10)];
}

interface CronFields {
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  dayOfWeek: number[];
}

function parseCronExpression(expr: string): CronFields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5)
    throw new Error(
      `Invalid cron expression "${expr}": expected 5 fields (minute hour dayOfMonth month dayOfWeek)`,
    );
  return {
    minute: parseCronField(parts[0] as string, 0, 59),
    hour: parseCronField(parts[1] as string, 0, 23),
    dayOfMonth: parseCronField(parts[2] as string, 1, 31),
    month: parseCronField(parts[3] as string, 1, 12),
    dayOfWeek: parseCronField(parts[4] as string, 0, 6),
  };
}

function getNextCronTime(fields: CronFields, from: Date): Date {
  const next = new Date(from);
  next.setSeconds(0, 0);
  next.setMinutes(next.getMinutes() + 1);

  // Search forward up to ~2 years of minutes
  for (let i = 0; i < 1_051_920; i++) {
    if (
      fields.minute.includes(next.getMinutes()) &&
      fields.hour.includes(next.getHours()) &&
      fields.dayOfMonth.includes(next.getDate()) &&
      fields.month.includes(next.getMonth() + 1) &&
      fields.dayOfWeek.includes(next.getDay())
    ) {
      return next;
    }
    next.setMinutes(next.getMinutes() + 1);
  }
  throw new Error(`No matching cron time found for expression within 2 years`);
}

/** What `register*()` does when the token is already registered. See `Container.setDuplicateRegistrationPolicy`. */
export type DuplicateRegistrationPolicy = 'replace' | 'error';

export class Container {
  private services = new Map<string | Constructor, ServiceDefinition>();
  private multiServices = new Map<string | Constructor, ServiceDefinition[]>();
  private createdSingletons: any[] = [];
  private resolutionStack = new Set<string | Constructor>();
  private listeners = new Map<ContainerEventName, Set<Listener<any>>>();
  private cronJobs: Array<{ stop: () => void }> = [];
  private cronMode: CronMode = process.env.DI_CRON_MODE === 'external' ? 'external' : 'in-process';
  private duplicateRegistrationPolicy: DuplicateRegistrationPolicy = 'replace';

  /**
   * Set cron execution mode ('in-process' or 'external').
   * In 'external' mode, automatic in-component timers are suppressed.
   */
  public setCronMode(mode: CronMode): this {
    this.cronMode = mode;
    CronRuntime.current.setMode(mode);
    return this;
  }

  public getCronMode(): CronMode {
    return this.cronMode;
  }

  public isExternalCron(): boolean {
    return this.cronMode === 'external';
  }

  /**
   * Choose what happens when a token that is already registered is registered again
   * without `{ replace: true }`.
   *
   * - `'replace'` (default): the later registration wins and any cached singleton is
   *   dropped. This is the behaviour of every 6.x release, which decorators that
   *   register at import time and re-runnable `register*()` helpers rely on.
   * - `'error'`: throw, so an accidental overwrite cannot go unnoticed.
   */
  public setDuplicateRegistrationPolicy(policy: DuplicateRegistrationPolicy): this {
    this.duplicateRegistrationPolicy = policy;
    return this;
  }

  public getDuplicateRegistrationPolicy(): DuplicateRegistrationPolicy {
    return this.duplicateRegistrationPolicy;
  }

  private assertNotRegistered(token: string | Constructor, replace?: boolean): void {
    if (replace || this.duplicateRegistrationPolicy === 'replace') return;
    if (this.services.has(token) || (typeof token !== 'string' && this.services.has(token.name))) {
      const label = typeof token === 'string' ? token : token.name;
      throw new Error(
        `Service '${label}' is already registered in the DI container; pass { replace: true } to replace it`,
      );
    }
  }

  /**
   * Register a service class as injectable
   */
  public register<T>(
    serviceClass: Constructor<T>,
    options: { singleton?: boolean; replace?: boolean; multi?: boolean } = {},
  ): this {
    const singleton = options.singleton ?? true;
    const definition: ServiceDefinition<T> = {
      type: serviceClass,
      singleton,
    };

    if (options.multi) {
      const list = this.multiServices.get(serviceClass) ?? [];
      list.push(definition);
      this.multiServices.set(serviceClass, list);
      this.multiServices.set(serviceClass.name, list);
      this.emit('registered', {
        key: serviceClass,
        singleton,
        kind: 'class',
      });
      return this;
    }

    this.assertNotRegistered(serviceClass, options.replace);

    const name = serviceClass.name;
    this.services.set(name, definition);
    this.services.set(serviceClass, definition);

    this.emit('registered', {
      key: serviceClass,
      singleton,
      kind: 'class',
    });
    return this;
  }

  /**
   * Register a service using a factory function.
   * Accepts a string token or a class constructor (registers under both the
   * constructor key and {@code Class.name} so {@code resolve(MyClass)} works).
   */
  public registerFactory<T>(
    nameOrClass: string | Constructor<T>,
    factory: ServiceFactory<T>,
    options: { singleton?: boolean; replace?: boolean; multi?: boolean } = {},
  ): this {
    const singleton = options.singleton ?? true;
    const definition: ServiceDefinition<T> = {
      type: factory,
      singleton,
    };

    if (options.multi) {
      const list = this.multiServices.get(nameOrClass) ?? [];
      list.push(definition);
      this.multiServices.set(nameOrClass, list);
      if (typeof nameOrClass !== 'string') {
        this.multiServices.set(nameOrClass.name, list);
      }
      this.emit('registered', {
        key: nameOrClass,
        singleton,
        kind: 'factory',
      });
      return this;
    }

    this.assertNotRegistered(nameOrClass, options.replace);

    if (typeof nameOrClass === 'string') {
      this.services.set(nameOrClass, definition);
      this.emit('registered', {
        key: nameOrClass,
        singleton,
        kind: 'factory',
      });
      return this;
    }

    this.services.set(nameOrClass, definition);
    this.services.set(nameOrClass.name, definition);
    this.emit('registered', {
      key: nameOrClass,
      singleton,
      kind: 'factory',
    });
    return this;
  }

  /** Register an already-created value, including falsy and undefined values. */
  public registerValue<T>(
    token: string | Constructor<T>,
    value: T,
    options: { replace?: boolean; multi?: boolean } = {},
  ): this {
    const definition: ServiceDefinition<T> = {
      type: () => value,
      singleton: true,
      instance: value,
      hasInstance: true,
    };

    if (options.multi) {
      const list = this.multiServices.get(token) ?? [];
      list.push(definition);
      this.multiServices.set(token, list);
      if (typeof token !== 'string') this.multiServices.set(token.name, list);
      this.emit('registered', { key: token, singleton: true, kind: 'value' });
      return this;
    }

    this.assertNotRegistered(token, options.replace);
    this.services.set(token, definition);
    if (typeof token !== 'string') this.services.set(token.name, definition);
    this.emit('registered', { key: token, singleton: true, kind: 'value' });
    return this;
  }

  /**
   * Get or create a service instance
   */
  public resolve<T>(serviceClass: Constructor<T> | string): T {
    const key = serviceClass;
    const keyStr = typeof serviceClass === 'string' ? serviceClass : serviceClass.name;

    // Check for circular dependencies
    if (this.resolutionStack.has(key)) {
      throw new Error(
        `Circular dependency detected while resolving ${keyStr}. Stack: ${Array.from(this.resolutionStack).join(' -> ')} -> ${keyStr}`,
      );
    }

    let definition = this.services.get(key);
    if (!definition) {
      if (typeof key === 'string' && key.startsWith('service-binding:')) {
        const parts = key.split(':');
        let caller: string | undefined;
        let bindingName: string;
        if (parts.length >= 3) {
          caller = parts[1];
          bindingName = parts.slice(2).join(':');
        } else {
          bindingName = parts[1] ?? '';
        }

        const globalToken = `service-binding:${bindingName}`;
        if (this.services.has(globalToken) && key !== globalToken) {
          return this.resolve(globalToken);
        }

        this.registerFactory(
          key,
          () => createServiceBindingClient(bindingName, caller ? { caller } : {}),
          { singleton: true },
        );
        definition = this.services.get(key);
      }
    }
    if (!definition) {
      throw new Error(`Service '${keyStr}' is not registered in the DI container`);
    }

    const wasCached = definition.singleton && definition.hasInstance === true;

    // Return cached singleton
    if (definition.singleton && definition.hasInstance === true) {
      this.emit('resolved', {
        key,
        instance: definition.instance,
        singleton: true,
        fromCache: true,
      });
      return definition.instance;
    }

    // Resolve dependencies
    this.resolutionStack.add(key);
    try {
      const instance = this.instantiate<T>(definition.type);

      if (typeof (instance as any)?.onInit === 'function') {
        (instance as any).onInit();
      }

      // Cache singleton
      if (definition.singleton) {
        definition.instance = instance;
        definition.hasInstance = true;
        if (!this.createdSingletons.includes(instance)) {
          this.createdSingletons.push(instance);
        }
      }

      this.emit('resolved', {
        key,
        instance,
        singleton: definition.singleton,
        fromCache: wasCached,
      });

      return instance;
    } finally {
      this.resolutionStack.delete(key);
    }
  }

  /**
   * Resolve a service if registered, otherwise return undefined.
   * Construction/factory errors from registered services are rethrown.
   */
  public resolveOptional<T>(serviceClass: Constructor<T> | string): T | undefined {
    if (!this.has(serviceClass)) {
      return undefined;
    }
    return this.resolve(serviceClass);
  }

  /**
   * Resolve all services registered for a token (multi-bindings in registration order).
   * Returns an empty array if no bindings are registered.
   */
  public resolveAll<T>(serviceClass: Constructor<T> | string): T[] {
    const multiDefs = this.multiServices.get(serviceClass);
    if (multiDefs && multiDefs.length > 0) {
      const keyStr = typeof serviceClass === 'string' ? serviceClass : serviceClass.name;
      if (this.resolutionStack.has(serviceClass)) {
        throw new Error(
          `Circular dependency detected while resolving ${keyStr}. Stack: ${Array.from(this.resolutionStack).join(' -> ')} -> ${keyStr}`,
        );
      }

      this.resolutionStack.add(serviceClass);
      try {
        return multiDefs.map((definition) => {
          if (definition.singleton && definition.hasInstance === true) {
            return definition.instance as T;
          }
          const instance = this.instantiate<T>(definition.type);
          if (typeof (instance as any)?.onInit === 'function') {
            (instance as any).onInit();
          }
          if (definition.singleton) {
            definition.instance = instance;
            definition.hasInstance = true;
            if (!this.createdSingletons.includes(instance)) {
              this.createdSingletons.push(instance);
            }
          }
          return instance;
        });
      } finally {
        this.resolutionStack.delete(serviceClass);
      }
    }

    if (this.has(serviceClass)) {
      return [this.resolve(serviceClass)];
    }

    return [];
  }

  /**
   * Destroy all created singleton instances in reverse creation order.
   * Idempotent: subsequent calls are no-ops. Continues tearing down remaining
   * singletons if an onDestroy hook throws/rejects, then rethrows the first error.
   */
  public async destroy(): Promise<void> {
    let firstError: unknown;
    while (this.createdSingletons.length > 0) {
      const instance = this.createdSingletons.pop();
      try {
        if (typeof instance?.onDestroy === 'function') {
          await instance.onDestroy();
        }
      } catch (error) {
        firstError ??= error;
      }
    }
    if (firstError) throw firstError;
  }

  /**
   * Construct a new instance without registering it in the container.
   * Supports constructor overrides for primitives/config (constructor pattern).
   * Always returns a fresh instance (no caching).
   */
  public construct<T>(serviceClass: Constructor<T>, overrides: Record<number, any> = {}): T {
    const keyStr = serviceClass.name;
    if (this.resolutionStack.has(serviceClass)) {
      throw new Error(
        `Circular dependency detected while constructing ${keyStr}. Stack: ${Array.from(this.resolutionStack).join(' -> ')} -> ${keyStr}`,
      );
    }

    this.resolutionStack.add(serviceClass);
    try {
      const instance = this.instantiate<T>(serviceClass, overrides);
      this.emit('constructed', { key: serviceClass, instance, overrides });
      return instance;
    } finally {
      this.resolutionStack.delete(serviceClass);
    }
  }

  /**
   * Check if a service is registered
   */
  public has(serviceClass: Constructor | string): boolean {
    return this.services.has(serviceClass);
  }

  /**
   * Clear all registered services
   */
  public clear(): void {
    const count = this.services.size;
    this.stopCronJobs();
    CronRuntime.current.clear();
    this.services.clear();
    this.multiServices.clear();
    this.createdSingletons = [];
    this.emit('cleared', { count });
    this.listeners.clear();
  }

  /**
   * Stop all active cron jobs
   */
  public stopCronJobs(): void {
    for (const job of this.cronJobs) {
      job.stop();
    }
    this.cronJobs = [];
  }

  /**
   * Manually invoke a scheduled job by its stable identifier or method name.
   * Resolves the owning service through DI, awaits the method, and reports completion or failure.
   */
  public invokeCronJob<T = any>(
    jobId: string,
    context?: Partial<CronInvocationContext> & { throwOnError?: boolean },
  ): Promise<CronExecutionResult<T>> {
    return CronRuntime.current.invoke<T>(jobId, { ...context, container: this });
  }

  /**
   * Get all discovered/registered cron job definitions.
   */
  public getCronJobs(): CronJobDefinition[] {
    return CronRuntime.current.getJobs();
  }

  /**
   * Get all registered service names
   */
  public getServiceNames(): string[] {
    const names = new Set<string>();
    this.services.forEach((_, key) => {
      if (typeof key === 'string') {
        names.add(key);
      }
    });
    return Array.from(names);
  }

  /**
   * Fork the container (prototype pattern): clone registrations into a new container.
   * Optionally carry over existing singleton instances.
   */
  public fork(options: { carrySingletons?: boolean } = {}): Container {
    const clone = new Container();

    this.services.forEach((def, key) => {
      clone.services.set(key, {
        ...def,
        instance: options.carrySingletons ? def.instance : undefined,
        hasInstance: options.carrySingletons ? def.hasInstance : false,
      });
    });

    return clone;
  }

  /**
   * Subscribe to container lifecycle events (observer pattern).
   * Returns an unsubscribe function.
   */
  public on<K extends keyof ContainerEventPayloads | (string & {})>(
    event: K,
    listener: Listener<K extends keyof ContainerEventPayloads ? ContainerEventPayloads[K] : any>,
  ): () => void {
    if (!this.listeners.has(event as string)) {
      this.listeners.set(event as string, new Set());
    }

    this.listeners.get(event as string)?.add(listener as Listener<any>);
    return () => this.off(event, listener);
  }

  /**
   * Remove a previously registered listener
   */
  public off<K extends keyof ContainerEventPayloads | (string & {})>(
    event: K,
    listener: Listener<K extends keyof ContainerEventPayloads ? ContainerEventPayloads[K] : any>,
  ): void {
    this.listeners.get(event as string)?.delete(listener as Listener<any>);
  }

  public emit<K extends keyof ContainerEventPayloads | (string & {})>(
    event: K,
    payload: K extends keyof ContainerEventPayloads ? ContainerEventPayloads[K] : any,
  ): void {
    const listeners = this.listeners.get(event as string);
    if (!listeners || listeners.size === 0) return;

    listeners.forEach((listener) => {
      try {
        (listener as Listener<any>)(payload);
      } catch (err) {
        console.error(`[Container] listener for '${String(event)}' threw`, err);
      }
    });
  }

  /**
   * Apply event publishers and subscribers defined via decorators
   */
  private applyEvents<T>(instance: T, ctor: Constructor<T>): void {
    const className = ctor.name;

    // Handle @Subscriber(event)
    const subscriberMap: Record<string, string[]> =
      getMetadata(SUBSCRIBER_METADATA_KEY, ctor.prototype) || {};
    Object.entries(subscriberMap).forEach(([event, methods]) => {
      methods.forEach((methodName) => {
        const method = (instance as any)[methodName];
        if (typeof method === 'function') {
          this.on(event as any, (payload: any) => {
            try {
              method.call(instance, payload);
            } catch (err) {
              console.error(
                `[Container] Subscriber '${className}.${methodName}' for event '${event}' threw`,
                err,
              );
            }
          });
        }
      });
    });

    // Handle @Publisher(options)
    const publisherMethods: Record<
      string,
      { event: string; phase?: 'before' | 'after' | 'both'; logging?: boolean }
    > = getMetadata(PUBLISHER_METADATA_KEY, ctor.prototype) || {};
    Object.entries(publisherMethods).forEach(([methodName, options]) => {
      const originalMethod = (instance as any)[methodName];
      if (typeof originalMethod === 'function') {
        const self = this;
        const phase = options.phase ?? 'after';
        (instance as any)[methodName] = function (...args: any[]) {
          const startTime = Date.now();

          const emit = (result?: any, error?: any) => {
            const payload = {
              className,
              methodName,
              args,
              startTime,
              endTime: Date.now(),
              result,
              error,
            };

            if (options.logging) {
              const duration = payload.endTime - payload.startTime;
              const status = error
                ? `ERROR: ${(error as any).message ? (error as any).message : String(error)}`
                : 'SUCCESS';
              console.log(
                `[Publisher] ${className}.${methodName} -> '${options.event}' - ${status} (${duration}ms)`,
              );
            }

            self.emit(options.event as any, payload as any);
          };

          try {
            if (phase === 'before' || phase === 'both') {
              // Emit before invocation (no result yet)
              emit(undefined, undefined);
            }

            const result = originalMethod.apply(this, args);

            if (result instanceof Promise) {
              return result
                .then((val) => {
                  if (phase === 'after' || phase === 'both') {
                    emit(val, undefined);
                  }
                  return val;
                })
                .catch((err) => {
                  // Always emit on error to allow subscribers to react
                  emit(undefined, err);
                  throw err;
                });
            }

            if (phase === 'after' || phase === 'both') {
              emit(result, undefined);
            }
            return result;
          } catch (err) {
            emit(undefined, err);
            throw err;
          }
        };
      }
    });
  }

  /**
   * Apply cron schedules defined via @Cron decorator
   */
  private applyCron<T>(instance: T, ctor: Constructor<T>): void {
    const cronMethods: Record<string, string | number> =
      getMetadata(CRON_METADATA_KEY, ctor.prototype) || {};
    const cronDefinitions: Record<string, MethodCronMetadata> =
      getMetadata(CRON_JOB_DEFINITIONS_KEY, ctor.prototype) || {};

    Object.entries(cronMethods).forEach(([methodName, schedule]) => {
      const method = (instance as any)[methodName];
      if (typeof method !== 'function') return;

      const methodDef = cronDefinitions[methodName];
      const options: CronOptions = methodDef?.options || {};
      const jobId = formatJobId(ctor.name, methodName, options.name);
      const cronExpr = normalizeCronExpression(schedule);

      const jobDef: CronJobDefinition = {
        jobId,
        name: options.name,
        targetClass: ctor,
        targetClassName: ctor.name,
        methodName,
        schedule,
        cronExpression: cronExpr,
        options,
        instance,
      };

      CronRuntime.current.registerJob(jobDef);

      // In external mode, suppress in-component timers
      if (this.cronMode === 'external') {
        return;
      }

      if (typeof schedule === 'number') {
        // Simple interval in ms
        const timer = setInterval(() => {
          try {
            method.call(instance);
          } catch (err) {
            console.error(`[Cron] ${ctor.name}.${methodName} threw`, err);
          }
        }, schedule);
        this.cronJobs.push({ stop: () => clearInterval(timer) });
      } else {
        // Cron expression
        const fields = parseCronExpression(schedule);
        let stopped = false;

        const scheduleNext = () => {
          if (stopped) return;
          const now = new Date();
          const next = getNextCronTime(fields, now);
          const delay = next.getTime() - now.getTime();

          const timer = setTimeout(() => {
            if (stopped) return;
            try {
              method.call(instance);
            } catch (err) {
              console.error(`[Cron] ${ctor.name}.${methodName} threw`, err);
            }
            scheduleNext();
          }, delay);

          // Update the stop function to clear the latest timer
          job.stop = () => {
            stopped = true;
            clearTimeout(timer);
          };
        };

        // Placeholder until scheduleNext assigns a timer-aware stop.
        const job = { stop() {} };
        this.cronJobs.push(job);
        scheduleNext();
      }
    });
  }

  /**
   * Private method to instantiate a service
   */
  private instantiate<T>(
    type: Constructor<T> | ServiceFactory<T>,
    overrides: Record<number, any> = {},
  ): T {
    if (typeof type !== 'function') {
      throw new Error('Service type must be a constructor or factory function');
    }

    // If it's a factory function (not a class), just call it
    if (!this.isClass(type)) {
      return (type as ServiceFactory<T>)();
    }

    // Get constructor parameter types from metadata (never regex-parse constructor.toString())
    const paramTypes = getMetadata(DESIGN_PARAM_TYPES_KEY, type) || [];
    const injectMetadata = getOwnMetadata(INJECT_METADATA_KEY, type) || {};

    let maxExplicitIndex = -1;
    for (const key of Object.keys(injectMetadata)) {
      if (key.startsWith('param_')) {
        const idx = Number(key.slice(6));
        if (Number.isInteger(idx) && idx > maxExplicitIndex) maxExplicitIndex = idx;
      }
    }
    for (const key of Object.keys(overrides)) {
      const idx = Number(key);
      if (Number.isInteger(idx) && idx > maxExplicitIndex) maxExplicitIndex = idx;
    }

    // Resolve dependencies
    const dependencies: any[] = [];
    const paramCount = Math.max(paramTypes.length, type.length, maxExplicitIndex + 1);
    for (let i = 0; i < paramCount; i++) {
      if (Object.hasOwn(overrides, i)) {
        dependencies.push(overrides[i]);
        continue;
      }

      const paramType = paramTypes[i];

      // Prefer explicit @Component() decorator when present
      const paramInjectTarget = injectMetadata[`param_${i}`];

      if (paramInjectTarget) {
        // Use explicit injection target (can be class or string token)
        dependencies.push(this.resolve(paramInjectTarget));
      } else if (paramType && paramType !== Object) {
        // Try to resolve by type when metadata is available
        if (this.has(paramType)) {
          dependencies.push(this.resolve(paramType));
        } else if (this.has(paramType.name)) {
          dependencies.push(this.resolve(paramType.name));
        } else {
          throw new Error(
            `Cannot resolve dependency of type ${paramType.name} for parameter #${i} in ${type.name}`,
          );
        }
      } else {
        throw new Error(
          `Cannot resolve undeclared dependency for parameter #${i} in ${type.name}: declare explicit @Component() dependency or pass an override`,
        );
      }
    }

    // Create instance
    const instance = new (type as Constructor<T>)(...dependencies);

    // Apply Telemetry and TelemetryListener
    this.applyTelemetry(instance, type as Constructor<T>);

    // Apply custom event publishers and subscribers
    this.applyEvents(instance, type as Constructor<T>);

    // Apply cron schedules
    this.applyCron(instance, type as Constructor<T>);

    // Call @Component() decorators on properties
    // Check both the instance and the constructor prototype for metadata
    const injectProperties = getMetadata(INJECT_METADATA_KEY, type) || {};
    const protoInjectProperties =
      getMetadata(INJECT_METADATA_KEY, (type as Constructor<T>).prototype) || {};

    const allInjectProperties = {
      ...injectProperties,
      ...protoInjectProperties,
    };

    Object.entries(allInjectProperties).forEach(([propName, targetType]: [string, any]) => {
      if (!propName.startsWith('param_') && targetType) {
        try {
          (instance as any)[propName] = this.resolve(targetType);
        } catch (error) {
          console.warn(`Failed to inject property '${propName}' on ${type.name}:`, error);
        }
      }
    });

    return instance;
  }

  /**
   * Apply telemetry tracking and listeners to an instance
   */
  private applyTelemetry<T>(instance: T, ctor: Constructor<T>): void {
    const className = ctor.name;

    // Handle @TelemetryListener
    const listenerMethods: string[] =
      getMetadata(TELEMETRY_LISTENER_METADATA_KEY, ctor.prototype) || [];
    listenerMethods.forEach((methodName) => {
      const method = (instance as any)[methodName];
      if (typeof method === 'function') {
        this.on('telemetry', (payload) => {
          try {
            method.call(instance, payload);
          } catch (err) {
            console.error(`[Container] TelemetryListener '${className}.${methodName}' threw`, err);
          }
        });
      }
    });

    // Handle @Telemetry
    const telemetryMethods: Record<string, any> =
      getMetadata(TELEMETRY_METADATA_KEY, ctor.prototype) || {};
    Object.entries(telemetryMethods).forEach(([methodName, options]) => {
      const originalMethod = (instance as any)[methodName];
      if (typeof originalMethod === 'function') {
        const self = this;
        (instance as any)[methodName] = function (...args: any[]) {
          const startTime = Date.now();
          const emit = (result?: any, error?: any) => {
            const payload = {
              className,
              methodName,
              args,
              startTime,
              endTime: Date.now(),
              result,
              error,
            };

            if (options.logging) {
              const duration = payload.endTime - payload.startTime;
              const status = error ? `ERROR: ${error.message || error}` : 'SUCCESS';
              console.log(`[Telemetry] ${className}.${methodName} - ${status} (${duration}ms)`);
            }

            self.emit('telemetry', payload);
          };

          try {
            const result = originalMethod.apply(this, args);

            if (result instanceof Promise) {
              return result
                .then((val) => {
                  emit(val);
                  return val;
                })
                .catch((err) => {
                  emit(undefined, err);
                  throw err;
                });
            }

            emit(result);
            return result;
          } catch (err) {
            emit(undefined, err);
            throw err;
          }
        };
      }
    });
  }

  /**
   * Check if a function is a class constructor
   */
  private isClass(func: Function): boolean {
    return typeof func === 'function' && func.prototype && func.prototype.constructor === func;
  }
}

/**
 * Global DI container instance
 */
export const container = new Container();

/**
 * Get the global DI container
 */
export function useContainer(): Container {
  return container;
}

export * from './cron/index';
export {
  Bean,
  Bootstrap,
  Builder,
  Component,
  Configuration,
  Publisher,
  Subscriber,
  Telemetry,
  TelemetryListener,
} from './decorators/index';
/**
 * Export metadata functions for use in decorators
 * These provide a simple, reflect-metadata-free way to store and access metadata
 */
export {
  QueueHandler,
  type QueueHandlerMetadata,
  type QueueHandlerOptions,
} from './decorators/QueueHandler';
export {
  ExportOperation,
  ExportService,
  ServiceBinding,
  serviceBindingToken,
} from './service-bindings/index';
export { defineMetadata, getMetadata, getOwnMetadata, hasMetadata };
