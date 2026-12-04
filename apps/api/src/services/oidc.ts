import * as client from 'openid-client';
import type { OidcConfig } from '@moooni/shared';

export const OIDC_STATE_COOKIE = 'moooni_oidc';
export const OIDC_CALLBACK_PATH = '/api/v1/auth/oidc/callback';

/** What the identity provider tells us about the person signing in. */
export interface OidcProfile {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
}

/**
 * OpenID Connect relying party (ADR 0028): authorization code flow with PKCE, state and nonce, via `openid-client`.
 * Discovery runs on first use and is retried after a failure, so the API starts even while the provider is down.
 */
export class OidcClient {
  readonly cfg: OidcConfig;
  readonly redirectUri: string;
  #configuration: Promise<client.Configuration> | null = null;

  constructor(cfg: OidcConfig, publicUrl: string) {
    this.cfg = cfg;
    this.redirectUri = new URL(OIDC_CALLBACK_PATH, publicUrl).toString();
  }

  configuration(): Promise<client.Configuration> {
    this.#configuration ??= client
      .discovery(
        new URL(this.cfg.issuer),
        this.cfg.clientId,
        { redirect_uris: [this.redirectUri], response_types: ['code'] },
        this.cfg.clientSecret ? client.ClientSecretBasic(this.cfg.clientSecret) : client.None(),
        this.cfg.allowInsecureHttp ? { execute: [client.allowInsecureRequests] } : undefined,
      )
      .catch((err: unknown) => {
        this.#configuration = null;
        throw err;
      });
    return this.#configuration;
  }

  /** Starts a sign-in: the provider URL to redirect to and the secrets to keep until the callback. */
  async start(): Promise<{ url: URL; state: string; nonce: string; codeVerifier: string }> {
    const config = await this.configuration();
    const state = client.randomState();
    const nonce = client.randomNonce();
    const codeVerifier = client.randomPKCECodeVerifier();
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: this.redirectUri,
      scope: this.cfg.scopes,
      code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
      code_challenge_method: 'S256',
      state,
      nonce,
    });
    return { url, state, nonce, codeVerifier };
  }

  /** Completes a sign-in from the callback URL: exchanges the code, checks the ID token, reads the profile. */
  async finish(callbackUrl: URL, checks: { state: string; nonce: string; codeVerifier: string }): Promise<OidcProfile> {
    const config = await this.configuration();
    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      pkceCodeVerifier: checks.codeVerifier,
      expectedState: checks.state,
      expectedNonce: checks.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims()!;
    let info: Record<string, unknown> = claims;
    // Many providers put e-mail and name only in the UserInfo response (OIDC Core §5.4).
    if (typeof claims.email !== 'string') info = { ...(await client.fetchUserInfo(config, tokens.access_token, claims.sub)), ...claims };
    const email = typeof info.email === 'string' ? info.email.toLowerCase() : null;
    return {
      issuer: claims.iss,
      subject: claims.sub,
      email,
      emailVerified: info.email_verified === true || info.email_verified === 'true',
      name: typeof info.name === 'string' ? info.name : typeof info.preferred_username === 'string' ? info.preferred_username : null,
    };
  }
}

/**
 * Only same-site paths may be returned to after sign-in (no open redirect). Control and whitespace characters are
 * refused anywhere: browsers strip tabs and newlines from URLs, so `/<TAB>/evil.com` would become `//evil.com`.
 */
export function safeReturnTo(v: unknown): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return typeof v === 'string' && v.length <= 1000 && /^\/(?![/\\])/.test(v) && !/[\x00-\x20\x7f\\]/.test(v) ? v : '/';
}
