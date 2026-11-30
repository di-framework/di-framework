import { beforeEach, describe, expect, it } from 'bun:test';
import {
  evaluateGraphQLResourcePolicy,
  GraphQLResourceAuthorization,
  ResourceAction,
} from '../graphql.ts';
import {
  Allow,
  Deny,
  Equals,
  HasRole,
  HasScope,
  Policy,
  PolicyRegistry,
  parsePolicies,
  policyAuthorizationManager,
  policyRegistry,
} from '../index.ts';

describe('authz edge-case coverage', () => {
  beforeEach(() => {
    policyRegistry.clear();
  });

  describe('ebnf parser validation', () => {
    it('rejects unsafe attribute paths, non-predicate conditions, and duplicate policies', () => {
      expect(() =>
        parsePolicies('policy P = "doc"; allow P r = "read", ?owner "bad.path" "resource.id"?;'),
      ).toThrow(/Unsafe attribute path/);

      expect(() => parsePolicies('policy P = "doc"; allow P r = "read", notapredicate;')).toThrow(
        /Expected predicate/,
      );

      expect(() => parsePolicies('policy P1 = "doc"; policy P2 = "doc";')).toThrow(
        /Duplicate policy or resource/,
      );
    });
  });

  describe('registry validation', () => {
    it('rejects mixed allow/deny, unsafe condition paths, empty role/scope lists, and duplicate compiled resources', () => {
      const registry = new PolicyRegistry();
      class MixedPolicy {}
      registry.rule(MixedPolicy, 'm', 'allow', ['read']);
      expect(() => registry.rule(MixedPolicy, 'm', 'deny', ['read'])).toThrow(
        /mixes allow and deny/,
      );

      expect(() =>
        registry.condition(MixedPolicy, 'm', { type: 'equals', path: 'invalid.path', value: 1 }),
      ).toThrow(/Unsafe attribute path/);

      expect(() => registry.condition(MixedPolicy, 'm', { type: 'has-role', roles: [] })).toThrow(
        /Condition values must not be empty/,
      );

      expect(() => registry.condition(MixedPolicy, 'm', { type: 'has-scope', scopes: [] })).toThrow(
        /Condition values must not be empty/,
      );

      // Exercise defensive duplicate resource check in compile()
      const dupRegistry = new PolicyRegistry();
      class P1 {}
      class P2 {}
      dupRegistry.policy(P1, 'doc');
      (dupRegistry as any).policies.set(P2, {
        target: P2,
        name: 'P2',
        resource: 'doc',
        rules: new Map(),
      });
      expect(() => dupRegistry.compile()).toThrow(/Duplicate policy resource/);
    });
  });

  describe('policyAuthorizationManager edge cases', () => {
    it('parses EBNF string policies, validates metadata and providers, and resolves providers via container', async () => {
      const ebnf = 'policy Doc = "doc"; allow Doc r = "read";';
      const principal = { sub: 'u1', method: 'bearer', authTime: 1 };

      // Missing metadata
      const mgrNoProvider = policyAuthorizationManager({
        policies: ebnf,
        providers: {},
      });
      await expect(
        mgrNoProvider.authorize(principal, {
          request: new Request('https://x.test'),
          metadata: {},
        }),
      ).rejects.toThrow(/Resource authorization metadata is required/);

      // Missing provider for resource
      await expect(
        mgrNoProvider.authorize(principal, {
          request: new Request('https://x.test'),
          metadata: { resource: 'doc', action: 'read', id: 'd1' },
        }),
      ).rejects.toThrow(/No resource provider configured/);

      // Provider resolved from container that does not implement load()
      const mgrBadProvider = policyAuthorizationManager({
        policies: ebnf,
        providers: { doc: 'badProvider' },
        container: {
          resolve: () => ({ notLoad: true }) as any,
        },
      });
      await expect(
        mgrBadProvider.authorize(principal, {
          request: new Request('https://x.test'),
          metadata: { resource: 'doc', action: 'read', id: 'd1' },
        }),
      ).rejects.toThrow(/does not implement load/);

      // Provider resolved from container that implements load()
      const mgrGoodProvider = policyAuthorizationManager({
        policies: ebnf,
        providers: { doc: 'goodProvider' },
        container: {
          resolve: () => ({ load: async () => ({ id: 'd1' }) }) as any,
        },
      });
      const res = await mgrGoodProvider.authorize(principal, {
        request: new Request('https://x.test'),
        metadata: { resource: 'doc', action: 'read', id: 'd1' },
      });
      expect(res.allowed).toBe(true);
    });
  });

  describe('GraphQL resource policy edge cases', () => {
    it('covers ResourceAction validation, create inference, idArg string, unregistered policy, manager factory/container/missing, and class decorator', async () => {
      expect(() => ResourceAction('')).toThrow(/Invalid resource action/);
      expect(() => ResourceAction('bad action')).toThrow(/Invalid resource action/);

      class UnregisteredPolicy {}
      await expect(
        evaluateGraphQLResourcePolicy(UnregisteredPolicy, null, {}, {}, { fieldName: 'getDoc' }),
      ).rejects.toThrow(/not registered/);

      const principal = { sub: 'u1', method: 'bearer', authTime: 1 };

      // create* action inference + manager factory function
      let seenMeta: any;
      await evaluateGraphQLResourcePolicy(
        'doc',
        null,
        {},
        { user: principal },
        { fieldName: 'createDocument' },
        {
          manager: () => ({
            authorize: (_p: unknown, ctx: any) => {
              seenMeta = ctx.metadata;
              return { allowed: true as const };
            },
          }),
        },
      );
      expect(seenMeta).toMatchObject({ resource: 'doc', action: 'create', collection: true });

      // idArg as string + container resolution via managerToken
      await evaluateGraphQLResourcePolicy(
        'doc',
        null,
        { docId: 'd-42' },
        { user: principal },
        { fieldName: 'getDocument' },
        {
          idArg: 'docId',
          managerToken: 'custom-authz-mgr',
          container: {
            resolve: () =>
              ({
                authorize: (_p: unknown, ctx: any) => {
                  seenMeta = ctx.metadata;
                  return { allowed: true as const };
                },
              }) as any,
          },
        },
      );
      expect(seenMeta).toMatchObject({ resource: 'doc', action: 'read', id: 'd-42' });

      // Missing manager throws
      await expect(
        evaluateGraphQLResourcePolicy(
          'doc',
          null,
          { id: 'd-1' },
          { user: principal },
          { fieldName: 'getDocument' },
          {
            manager: () => undefined as any,
          },
        ),
      ).rejects.toThrow(/No authorization manager available/);

      // Class decorator usage
      class DocResolver {}
      GraphQLResourceAuthorization('doc')(DocResolver);
      expect((DocResolver as any)[Symbol.for('@di-framework/authz:graphql-resource-auth')]).toEqual(
        { reference: 'doc', options: {} },
      );
    });
  });
});
