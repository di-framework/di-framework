import { describe, expect, it } from 'bun:test';
import { Container } from '@di-framework/core';
import { TypedRouter } from '@di-framework/http';
import { requireAuthentication } from '../src/chain.ts';
import { open } from '../src/crypto/aead.ts';
import { base64UrlEncode } from '../src/crypto/base64url.ts';
import { pbkdf2Hasher } from '../src/crypto/password-hasher.ts';
import { AuthError } from '../src/errors.ts';
import { Authorize } from '../src/graphql/decorators.ts';
import { protectSchema } from '../src/graphql/protect.ts';
import { requireAuthz } from '../src/http/authorization.ts';
import { withAuthErrors } from '../src/http/catch.ts';
import { requirePrincipal, setPrincipal } from '../src/http/request.ts';
import { createAuthRoutes } from '../src/http/routes.ts';
import { oauthClient } from '../src/oauth/client.ts';
import { computeTokenHash } from '../src/oauth/id-token.ts';
import { githubProvider, googleProvider, microsoftEntraProvider } from '../src/oauth/presets.ts';
import { AuthorizationServer } from '../src/oauth/server/server.ts';
import {
  InMemoryAuthCodeStore,
  InMemoryClientStore,
  InMemoryConsentStore,
  InMemoryOAuthTokenStore,
} from '../src/oauth/server/stores.ts';
import { passwordService } from '../src/password.ts';
import { createPrincipal } from '../src/principal.ts';
import {
  memoryCredentialStore,
  memoryKeyStore,
  memorySessionStore,
  memoryStateStore,
  memoryUserStore,
} from '../src/providers/memory.ts';
import { registerAuth } from '../src/register.ts';
import { authenticated, noCredential } from '../src/result.ts';
import { sessionManager } from '../src/session/manager.ts';
import { bearerTokenStrategy } from '../src/strategies/bearer.ts';
import { jwkThumbprint } from '../src/tokens/jwk.ts';
import { signJws } from '../src/tokens/jws.ts';
import { signJwt, verifyJwt } from '../src/tokens/jwt.ts';
import { keyService } from '../src/tokens/keystore.ts';
import { CborError, decodeCbor } from '../src/webauthn/cbor.ts';
import { parseClientData } from '../src/webauthn/client-data.ts';
import { importCoseKey } from '../src/webauthn/cose.ts';
import { webAuthnService } from '../src/webauthn/service.ts';

const SECRET = 'k'.repeat(48);

function authCtx(request: Request) {
  return {
    request,
    cookies: {},
    url: new URL(request.url),
    method: request.method,
  };
}

describe('coverage gaps: core, crypto, result, session, password, bearer, tokens', () => {
  it('requireAuthentication passes explicit challenges when no credential is presented', async () => {
    const strategy = {
      name: 'noop',
      async authenticate() {
        return noCredential();
      },
    };
    const request = new Request('https://example.com/');
    try {
      await requireAuthentication(strategy, authCtx(request), ['Bearer realm="custom"']);
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(AuthError);
      expect((err as AuthError).challenges).toEqual(['Bearer realm="custom"']);
    }
  });

  it('aead.open returns null when base64url decoding fails', async () => {
    // '!' is not valid base64url
    const result = await open({} as CryptoKey, 'purpose', 'v1.!!!not-base64!!!');
    expect(result).toBeNull();
  });

  it('authenticated() preserves non-empty headers', () => {
    const principal = createPrincipal({ sub: 'u1', method: 'session', authTime: 100 });
    const res = authenticated(principal, [['x-auth', 'yes']]);
    expect(res.headers).toEqual([['x-auth', 'yes']]);
  });

  it('requirePrincipal returns the principal when present', () => {
    const req = new Request('https://example.com/');
    const principal = createPrincipal({ sub: 'u1', method: 'session', authTime: 100 });
    setPrincipal(req, principal);
    const found = requirePrincipal(req);
    expect(found).toBe(principal);
  });

  it('withAuthErrors defaultFallback uses numeric status from non-AuthError', async () => {
    const handler = withAuthErrors();
    const err = Object.assign(new Error('Teapot'), { status: 418 });
    const origError = console.error;
    console.error = () => undefined;
    try {
      const res = await handler(err);
      expect(res.status).toBe(418);
      const body = (await res.json()) as { error: string; status: number };
      expect(body.error).toBe('Teapot');
    } finally {
      console.error = origError;
    }
  });

  it('requireAuthorization handles denial with neither reason nor detail', async () => {
    const req = new Request('https://example.com/');
    setPrincipal(req, createPrincipal({ sub: 'u1', method: 'session', authTime: 100 }));
    const guard = requireAuthz({
      manager: {
        async authorize() {
          return { allowed: false };
        },
      },
      metadata: { action: 'read' },
    });
    const res = await guard(req);
    expect(res).toBeInstanceOf(Response);
    expect(res!.status).toBe(403);
  });

  it('protectSchema handles authorization denial with neither reason nor detail', async () => {
    class Resolver {
      @Authorize({ action: 'read' })
      secret() {
        return 'top-secret';
      }
    }
    const schemaField: { resolve?: (...args: unknown[]) => unknown } = {
      resolve: () => 'top-secret',
    };
    const api = {
      schema: {
        getType: (name: string) =>
          name === 'Query' ? { getFields: () => ({ secret: schemaField }) } : undefined,
      },
      graph: {
        query: {
          fields: [{ name: 'secret', source: { target: Resolver, propertyKey: 'secret' } }],
        },
        mutation: { fields: [] },
        subscription: { fields: [] },
        objects: [],
      },
    };
    protectSchema(api as never, {
      manager: {
        async authorize() {
          return { allowed: false };
        },
      },
    });
    const ctx = {
      principal: createPrincipal({ sub: 'u1', method: 'session', authTime: 100 }),
    };
    await expect(Promise.resolve(schemaField.resolve!({}, {}, ctx, {}))).rejects.toThrow();
  });

  it('createAuthRoutes readString rejects empty required string fields', async () => {
    const rt = registerAuth({
      container: new Container(),
      secret: SECRET,
      csrf: false,
    });
    const router = TypedRouter({ catch: withAuthErrors({ log: () => undefined }) });
    createAuthRoutes({
      runtime: rt,
      router,
      enable: { webauthn: false, oauth: false, refresh: false, csrf: false },
    });
    const res = await router.fetch(
      new Request('https://app.example.com/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: '', password: 'secret' }),
      }),
    );
    expect(res.status).toBe(400);
  });

  it('passwordService.login rejects user without password credential', async () => {
    const users = memoryUserStore();
    const credentials = memoryCredentialStore();
    await users.create({ id: 'u-nopw', identifier: 'nopw@example.com', createdAt: 1000 });
    const pw = passwordService({
      users,
      credentials,
      hasher: pbkdf2Hasher({ iterations: 1000 }),
    });
    await expect(pw.login('nopw@example.com', 'anything')).rejects.toThrow(AuthError);
  });

  it('sessionManager.regenerate preserves metadata', async () => {
    const sessions = sessionManager({ store: memorySessionStore() });
    const issued = await sessions.create({
      subject: 'u1',
      metadata: { role: 'admin' },
    });
    const rotated = await sessions.regenerate(issued.token);
    expect(rotated?.record.metadata).toEqual({ role: 'admin' });
  });

  it('bearerTokenStrategy covers auth_time, missing iat fallback, and clockToleranceSeconds', async () => {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('s'.repeat(32)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    const strategy = bearerTokenStrategy({
      algorithms: ['HS256'],
      key,
      clockToleranceSeconds: 10,
    });

    // Token with explicit auth_time
    const withAuthTime = await signJwt(
      { sub: 'u1', auth_time: 12345 },
      { algorithm: 'HS256', key, expiresInSeconds: 3600 },
    );
    const r1 = await strategy.authenticate(
      authCtx(
        new Request('https://example.com/', {
          headers: { authorization: `Bearer ${withAuthTime}` },
        }),
      ),
    );
    expect(r1.state).toBe('authenticated');
    if (r1.state === 'authenticated') {
      expect(r1.principal.authTime).toBe(12345);
    }

    // Token with neither auth_time nor iat
    const noIat = await signJws(
      JSON.stringify({ sub: 'u2', exp: Math.floor(Date.now() / 1000) + 3600 }),
      { algorithm: 'HS256', key, typ: 'JWT' },
    );
    const r2 = await strategy.authenticate(
      authCtx(
        new Request('https://example.com/', {
          headers: { authorization: `Bearer ${noIat}` },
        }),
      ),
    );
    expect(r2.state).toBe('authenticated');
    if (r2.state === 'authenticated') {
      expect(r2.principal.authTime).toBeGreaterThan(0);
    }
  });

  it('jwkThumbprint throws for unsupported kty', async () => {
    await expect(jwkThumbprint({ kty: 'UNKNOWN' })).rejects.toThrow(/Cannot compute a thumbprint/);
  });

  it('verifyJwt rejects maxTokenAgeSeconds when iat is missing', async () => {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode('s'.repeat(32)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    );
    const token = await signJws(
      JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 }),
      { algorithm: 'HS256', key, typ: 'JWT' },
    );
    await expect(
      verifyJwt(token, { algorithms: ['HS256'], key, maxTokenAgeSeconds: 60 }),
    ).rejects.toThrow(/no iat/);
  });
});

describe('coverage gaps: oauth presets, id-token, client', () => {
  it('presets cover extraAuthorizationParams and github profileMap branches', () => {
    const g = googleProvider({
      clientId: 'cid',
      redirectUri: 'https://app.example/cb',
      extraAuthorizationParams: { prompt: 'consent' },
    });
    expect(g.extraAuthorizationParams).toEqual({ prompt: 'consent' });

    const ms = microsoftEntraProvider({
      clientId: 'cid',
      redirectUri: 'https://app.example/cb',
      extraAuthorizationParams: { domain_hint: 'example.com' },
    });
    expect(ms.extraAuthorizationParams).toEqual({ domain_hint: 'example.com' });

    const gh = githubProvider({
      clientId: 'cid',
      redirectUri: 'https://app.example/cb',
      extraAuthorizationParams: { allow_signup: 'false' },
    });
    expect(gh.extraAuthorizationParams).toEqual({ allow_signup: 'false' });

    const pWithName = gh.profileMap!(null, { id: 1, name: 'Ada Lovelace', login: 'ada' });
    expect(pWithName.name).toBe('Ada Lovelace');

    const pNoNameOrLogin = gh.profileMap!(null, { id: '2' });
    expect(pNoNameOrLogin.name).toBeUndefined();
  });

  it('computeTokenHash supports SHA-384 and SHA-512 algorithms', async () => {
    const h384 = await computeTokenHash('abc', 'HS384');
    const h512 = await computeTokenHash('abc', 'RS512');
    expect(typeof h384).toBe('string');
    expect(typeof h512).toBe('string');
    expect(h384!.length).toBeGreaterThan(0);
    expect(h512!.length).toBeGreaterThan(0);
  });

  it('oauthClient covers missing issuer on OIDC, missing userinfoEndpoint, email_verified, and authTime fallback', async () => {
    const stateStore = memoryStateStore();

    // Missing userinfoEndpoint
    const noUserinfo = oauthClient(
      {
        id: 'plain',
        oidc: false,
        clientId: 'cid',
        redirectUri: 'https://app.example/cb',
        authorizationEndpoint: 'https://idp.example/auth',
        tokenEndpoint: 'https://idp.example/token',
      },
      { state: stateStore, fetch: (async () => new Response('{}')) as unknown as typeof fetch },
    );
    await expect(noUserinfo.userinfo('tok')).rejects.toThrow(/no userinfo_endpoint/);

    // OIDC provider without issuer
    const noIssuer = oauthClient(
      {
        id: 'no-iss',
        oidc: true,
        clientId: 'cid',
        redirectUri: 'https://app.example/cb',
        authorizationEndpoint: 'https://idp.example/auth',
        tokenEndpoint: 'https://idp.example/token',
      },
      {
        state: stateStore,
        fetch: (async () =>
          new Response(
            JSON.stringify({ access_token: 'at', token_type: 'Bearer', id_token: 'a.b.c' }),
            { headers: { 'content-type': 'application/json' } },
          )) as unknown as typeof fetch,
      },
    );
    const start1 = await noIssuer.authorizationUrl();
    const state1 = new URL(start1.url).searchParams.get('state')!;
    const cookie1 = start1.stateCookie.split(';')[0]!;
    await expect(
      noIssuer.callback(
        new Request(`https://app.example/cb?code=c1&state=${state1}`, {
          headers: { cookie: cookie1 },
        }),
      ),
    ).rejects.toThrow(/has no issuer/);

    // Plain OAuth with userinfo returning email_verified: true (hits defaultProfileMap line 92 & authTime fallback line 394)
    const plainWithUserinfo = oauthClient(
      {
        id: 'plain2',
        oidc: false,
        clientId: 'cid',
        redirectUri: 'https://app.example/cb',
        authorizationEndpoint: 'https://idp.example/auth',
        tokenEndpoint: 'https://idp.example/token',
        userinfoEndpoint: 'https://idp.example/userinfo',
      },
      {
        state: stateStore,
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url.includes('/token')) {
            return new Response(JSON.stringify({ access_token: 'at', token_type: 'Bearer' }), {
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({ sub: 'u-42', email: 'u@example.com', email_verified: true }),
            { headers: { 'content-type': 'application/json' } },
          );
        }) as unknown as typeof fetch,
      },
    );
    const start2 = await plainWithUserinfo.authorizationUrl();
    const state2 = new URL(start2.url).searchParams.get('state')!;
    const cookie2 = start2.stateCookie.split(';')[0]!;
    const cb = await plainWithUserinfo.callback(
      new Request(`https://app.example/cb?code=c2&state=${state2}`, {
        headers: { cookie: cookie2 },
      }),
    );
    expect(cb.profile.emailVerified).toBe(true);
    expect(cb.principal.authTime).toBeGreaterThan(0);
  });
});

describe('coverage gaps: OAuthAuthorizationServer', () => {
  async function makeServer(
    overrides: {
      now?: () => number;
      authorizationManager?: {
        authorize: (...args: unknown[]) => Promise<boolean | { allowed: boolean }>;
      };
    } = {},
  ) {
    const clientStore = new InMemoryClientStore();
    const authCodeStore = new InMemoryAuthCodeStore();
    const consentStore = new InMemoryConsentStore();
    const tokenStore = new InMemoryOAuthTokenStore();
    const ks = keyService({ store: memoryKeyStore(), algorithm: 'ES256' });
    await ks.signingKey();

    await clientStore.registerClient({
      clientId: 'pub-client',
      clientName: 'Public Client',
      isPublic: true,
      redirectUris: ['https://app.example/cb'],
      allowedScopes: ['openid', 'profile'],
      allowedGrantTypes: ['authorization_code', 'refresh_token'],
    });
    await clientStore.registerClient({
      clientId: 'conf-client',
      clientName: 'Confidential Client',
      clientSecret: 'super-secret',
      isPublic: false,
      redirectUris: ['https://app.example/cb'],
      allowedScopes: ['openid'],
      allowedGrantTypes: ['authorization_code', 'refresh_token'],
    });
    await consentStore.saveConsent({
      clientId: 'pub-client',
      subjectId: 'user-1',
      scopes: ['openid', 'profile'],
      grantedAt: 1000,
    });
    await consentStore.saveConsent({
      clientId: 'conf-client',
      subjectId: 'user-1',
      scopes: ['openid'],
      grantedAt: 1000,
    });

    const server = new AuthorizationServer({
      issuer: 'https://auth.example',
      clientStore,
      authCodeStore,
      consentStore,
      tokenStore,
      keyService: ks,
      now: overrides.now ?? (() => 1000),
      ...(overrides.authorizationManager
        ? { authorizationManager: overrides.authorizationManager as never }
        : {}),
    });

    return { server, clientStore, authCodeStore, consentStore, tokenStore };
  }

  it('covers authorize() error branches and authorizationManager check', async () => {
    const { server } = await makeServer({
      authorizationManager: {
        async authorize() {
          return false;
        },
      },
    });

    // Unsupported codeChallengeMethod
    await expect(
      server.authorize(
        {
          responseType: 'code',
          clientId: 'pub-client',
          redirectUri: 'https://app.example/cb',
          codeChallenge: 'x'.repeat(43),
          codeChallengeMethod: 'MD5' as never,
          scope: 'openid',
        },
        'user-1',
      ),
    ).rejects.toThrow(/Unsupported code_challenge_method/);

    // Disallowed scope
    await expect(
      server.authorize(
        {
          responseType: 'code',
          clientId: 'pub-client',
          redirectUri: 'https://app.example/cb',
          codeChallenge: 'x'.repeat(43),
          scope: 'admin',
        },
        'user-1',
      ),
    ).rejects.toThrow(/not allowed/);

    // authorizationManager denies
    await expect(
      server.authorize(
        {
          responseType: 'code',
          clientId: 'pub-client',
          redirectUri: 'https://app.example/cb',
          codeChallenge: 'x'.repeat(43),
          scope: 'openid',
        },
        'user-1',
      ),
    ).rejects.toThrow(/denied OAuth authorization grant/);
  });

  it('covers token() and userinfo() error branches and plain PKCE', async () => {
    const clock = Math.floor(Date.now() / 1000);
    const future = clock + 1000;
    const { server, clientStore, authCodeStore, tokenStore } = await makeServer({
      now: () => clock,
      authorizationManager: {
        async authorize() {
          return { allowed: true };
        },
      },
    });

    // Unsupported grant_type
    await expect(server.token({ grantType: 'client_credentials' as never })).rejects.toThrow(
      /Unsupported grant_type/,
    );

    // Missing code
    await expect(server.token({ grantType: 'authorization_code' })).rejects.toThrow(/Missing code/);

    // Expired code
    await authCodeStore.createCode({
      code: 'expired-code',
      clientId: 'pub-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: 999,
      createdAt: 900,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'expired-code',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/expired/);

    // Deleted/missing client on code exchange
    await authCodeStore.createCode({
      code: 'orphan-code',
      clientId: 'ghost-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'orphan-code',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/Invalid client/);

    // client_id mismatch
    await authCodeStore.createCode({
      code: 'mismatch-client',
      clientId: 'pub-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'mismatch-client',
        clientId: 'conf-client',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/client_id mismatch/);

    // Confidential client with wrong secret
    await authCodeStore.createCode({
      code: 'conf-code',
      clientId: 'conf-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'conf-code',
        clientId: 'conf-client',
        clientSecret: 'wrong',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/Invalid client credentials/);

    // redirect_uri mismatch
    await authCodeStore.createCode({
      code: 'redir-code',
      clientId: 'pub-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'redir-code',
        redirectUri: 'https://other.example/cb',
        codeVerifier: 'v'.repeat(43),
      }),
    ).rejects.toThrow(/redirect_uri mismatch/);

    // Missing codeVerifier
    await authCodeStore.createCode({
      code: 'nover-code',
      clientId: 'pub-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'v'.repeat(43),
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({ grantType: 'authorization_code', code: 'nover-code' }),
    ).rejects.toThrow(/code_verifier is required/);

    // Invalid codeVerifier format
    await authCodeStore.createCode({
      code: 'badver-code',
      clientId: 'pub-client',
      subjectId: 'user-1',
      redirectUri: 'https://app.example/cb',
      codeChallenge: 'short',
      codeChallengeMethod: 'plain',
      scope: 'openid',
      expiresAt: future,
      createdAt: clock,
    });
    await expect(
      server.token({
        grantType: 'authorization_code',
        code: 'badver-code',
        codeVerifier: 'short',
      }),
    ).rejects.toThrow(/Invalid code_verifier format/);

    // Valid plain PKCE flow (also covers authorizationManager returning { allowed: true })
    const verifier = 'a'.repeat(43);
    const authRes = await server.authorize(
      {
        responseType: 'code',
        clientId: 'pub-client',
        redirectUri: 'https://app.example/cb',
        codeChallenge: verifier,
        codeChallengeMethod: 'plain',
        scope: 'openid',
      },
      'user-1',
    );
    expect(authRes.type).toBe('redirect');
    const code = (authRes as { type: 'redirect'; code: string }).code;
    const grant = await server.token({
      grantType: 'authorization_code',
      code,
      codeVerifier: verifier,
    });
    expect(grant.access_token).toBeDefined();
    expect(grant.refresh_token).toBeDefined();

    // Missing refresh_token
    await expect(server.token({ grantType: 'refresh_token' })).rejects.toThrow(
      /Missing refresh_token/,
    );

    // Passing access_token to refresh_token grant
    await tokenStore.saveRefreshToken({
      token: grant.access_token,
      clientId: 'pub-client',
      subjectId: 'user-1',
      scope: 'openid',
      expiresAt: 9999999999,
      revoked: false,
    });
    await expect(
      server.token({ grantType: 'refresh_token', refreshToken: grant.access_token }),
    ).rejects.toThrow(/Invalid token type for refresh/);

    // Passing refresh_token to userinfo()
    await expect(server.userinfo(grant.refresh_token!)).rejects.toThrow(
      /Token is not an access_token/,
    );

    // Refresh token grant when client has been removed
    // Replace getClient to return null for pub-client
    clientStore.getClient = async () => null;
    await expect(
      server.token({ grantType: 'refresh_token', refreshToken: grant.refresh_token }),
    ).rejects.toThrow(/Invalid client/);
  });
});

describe('coverage gaps: webauthn cbor, client-data, cose, service', () => {
  it('cbor decodes 4-byte and 8-byte arguments, simple values, and rejects invalid encodings', () => {
    // 4-byte uint > 0xffff: 0x1a 0x00 0x01 0x00 0x00 = 65536
    expect(decodeCbor(new Uint8Array([0x1a, 0x00, 0x01, 0x00, 0x00]))).toBe(65536);

    // Non-canonical 4-byte uint <= 0xffff
    expect(() => decodeCbor(new Uint8Array([0x1a, 0x00, 0x00, 0xff, 0xff]))).toThrow(CborError);

    // 8-byte uint > 0xffffffff and <= MAX_SAFE_INTEGER (converted to Number)
    expect(decodeCbor(new Uint8Array([0x1b, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]))).toBe(
      0x1_0000_0000,
    );

    // 8-byte uint > MAX_SAFE_INTEGER (stays bigint)
    expect(decodeCbor(new Uint8Array([0x1b, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]))).toBe(
      0x0100_0000_0000_0000n,
    );

    // Non-canonical 8-byte uint <= 0xffffffff
    expect(() =>
      decodeCbor(new Uint8Array([0x1b, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff])),
    ).toThrow(CborError);

    // Reserved additional info 28
    expect(() => decodeCbor(new Uint8Array([28]))).toThrow(/Reserved CBOR/);

    // Length exceeds limit (byte string of length 10 with maxStringBytes: 4)
    expect(() =>
      decodeCbor(new Uint8Array([0x4a, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), { maxStringBytes: 4 }),
    ).toThrow(/exceeds the limit/);

    // Invalid UTF-8 text string (major 3, length 2, bytes 0xff 0xfe)
    expect(() => decodeCbor(new Uint8Array([0x62, 0xff, 0xfe]))).toThrow(/not valid UTF-8/);

    // Map with object key (byte string key: major 5 count 1, key = h'01', val = 1)
    expect(() => decodeCbor(new Uint8Array([0xa1, 0x41, 0x01, 0x01]))).toThrow(
      /map keys must be integers or text strings/,
    );

    // Map with simple-value keys (false, true) to exercise canonicalKeyOrder rank=4 and return 0
    const boolKeyMap = decodeCbor(new Uint8Array([0xa2, 0xf4, 0x01, 0xf5, 0x02])) as Map<
      unknown,
      unknown
    >;
    expect(boolKeyMap.get(false)).toBe(1);
    expect(boolKeyMap.get(true)).toBe(2);

    // Simple values: null (0xf6 = 224+22), undefined (0xf7 = 224+23)
    expect(decodeCbor(new Uint8Array([0xf6]))).toBeNull();
    expect(decodeCbor(new Uint8Array([0xf7]))).toBeUndefined();

    // Floating-point simple value (0xf9 = major 7, additional 25)
    expect(() => decodeCbor(new Uint8Array([0xf9, 0x00, 0x00]))).toThrow(
      /floating-point values are not accepted/,
    );

    // Unsupported simple value (0xe0 = major 7, additional 0)
    expect(() => decodeCbor(new Uint8Array([0xe0]))).toThrow(/Unsupported CBOR simple value/);
  });

  it('parseClientData rejects missing origin', () => {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ type: 'webauthn.get', challenge: 'c' }),
    );
    expect(() => parseClientData(bytes)).toThrow(/no origin/);
  });

  it('importCoseKey rejects unsupported algorithm', async () => {
    await expect(importCoseKey({ kty: 2, alg: -999 } as never)).rejects.toThrow(
      /Unsupported COSE algorithm/,
    );
  });

  it('webauthn finishRegistration rejects attestationObject missing attStmt', async () => {
    const users = memoryUserStore();
    const credentials = memoryCredentialStore();
    const stateStore = memoryStateStore();
    await users.create({ id: 'u1', identifier: 'ada@example.com', createdAt: 1000 });

    const service = webAuthnService({
      config: {
        rpId: 'example.com',
        rpName: 'Example',
        origins: ['https://example.com'],
      },
      users,
      credentials,
      state: stateStore,
    });

    const begin = await service.generateRegistrationOptions({
      userId: 'u1',
      username: 'ada@example.com',
    });

    const clientDataJSON = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          type: 'webauthn.create',
          challenge: begin.options.challenge,
          origin: 'https://example.com',
        }),
      ),
    );
    // CBOR map { "fmt": "none", "authData": h'01' } — missing "attStmt"
    // Canonical order: length 3 ("fmt"), length 8 ("authData")
    const attObj = new Uint8Array([
      0xa2,
      0x63,
      0x66,
      0x6d,
      0x74, // "fmt"
      0x64,
      0x6e,
      0x6f,
      0x6e,
      0x65, // "none"
      0x68,
      0x61,
      0x75,
      0x74,
      0x68,
      0x44,
      0x61,
      0x74,
      0x61, // "authData"
      0x41,
      0x01, // h'01'
    ]);

    await expect(
      service.verifyRegistrationResponse(
        {
          id: 'cred-1',
          rawId: 'cred-1',
          type: 'public-key',
          response: {
            clientDataJSON,
            attestationObject: base64UrlEncode(attObj),
          },
        },
        {
          challengeKey: begin.challengeKey,
        },
      ),
    ).rejects.toThrow(/no attStmt/);
  });
});
