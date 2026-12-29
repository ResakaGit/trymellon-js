import { ApiClient } from './api';
import { FetchHttpClient } from './fetch-client';
// ADR-SDK-005 · SDK-01 — `OnboardingManager` was removed; hosted onboarding
// lives in `@trymellon/js/platform` sub-path (stateless, no WebAuthn ceremony
// in the integrator browser).
import { EnrollmentManager } from './enrollment-manager';
import { CrossDeviceManager } from './cross-device-manager';
import { BridgeManager } from './bridge-manager';
import { ActionManager } from './action-manager';
import { getOrCreateContextHash, createInMemoryStorage } from './context-hash';
import { EventEmitter } from './events';
import { isWebAuthnSupported, getClientStatus } from '../utils/support';
import { createError, validateUrl, validateRange, createInvalidArgumentError } from '../errors';
import { prepareSiweMessage, type SiwePrepareOptions } from '../web3/siwe-message';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_TELEMETRY_ENDPOINT,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MIN_MAX_RETRIES,
  MAX_MAX_RETRIES,
  MIN_RETRY_DELAY_MS,
  MAX_RETRY_DELAY_MS,
  SANDBOX_SESSION_TOKEN,
  SANDBOX_DOCS_URL,
} from './constants';
import { createDefaultTelemetrySender } from './adapters/telemetry-sender';
import type { TelemetrySender } from './ports/telemetry';
import type {
  TryMellonConfig,
  TryMellonPreset,
  RegisterOptions,
  RegisterResult,
  AuthenticateOptions,
  AuthenticateResult,
  ClientStatus,
  TryMellonEvent,
  EventHandler,
  EmailFallbackStartOptions,
  EmailFallbackVerifyOptions,
  EmailFallbackVerifyResult,
  SessionValidateResponse,
  SessionClaims,
  RecoverAccountOptions,
  EnrollOptions,
  EnrollmentResult,
  BridgeContextResponse,
  BridgeChallengeResponse,
  BridgeResult,
  BridgeCompleteOptions,
  BridgeStatusSnapshot,
  ActionSignOptions,
  ActionSignResult,
  LinkVerifyOptions,
  LinkChallengeResult,
  LinkedIdentifier,
  SiweNonceResult,
  SiweVerifyOptions,
  SiweVerifyResult,
} from '../types';
import { ok, err, type Result } from '../utils/result';
import { type TryMellonError, isTryMellonError } from '../errors';
import { AuthService } from './services/auth-service';
import { RecoveryService } from './services/recovery-service';
import { verifyJwtOffline } from './session-verifier';

declare const __VERSION__: string;

/**
 * Pure helper: true if origin's hostname is localhost or 127.0.0.1.
 * Does not consider [::1] or other formats unless explicitly required.
 */
function isLocalhost(origin: string): boolean {
  if (typeof origin !== 'string' || origin === '') return false;
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export class TryMellon {
  private readonly sandbox: boolean;
  private readonly sandboxToken: string;
  private apiClient: ApiClient;
  private eventEmitter: EventEmitter;
  private telemetrySender: TelemetrySender | undefined;
  private crossDeviceManager: CrossDeviceManager;
  private authService: AuthService;
  private recoveryService: RecoveryService;
  private readonly enrollmentManager: EnrollmentManager;
  private readonly bridgeManager: BridgeManager;
  private readonly actionManager: ActionManager;
  private readonly apiBaseUrl: string;
  private readonly contextHashStorage: TryMellonConfig['contextHashStorage'];
  private currentUserId: string | null = null;
  /**
   * ADR-SDK-001 Amendment 2026-04-23 · SDK-02 — session token of the most recent
   * successful sign-in/sign-up/enroll. Used by `ActionManager.sign()` to authenticate
   * calls to `/v1/actions/*` (aud='end-user') instead of the default publishable
   * key header. `null` when there is no active session — `action.sign` returns
   * INVALID_STATE before any HTTP call.
   */
  private currentSessionToken: string | null = null;
  readonly preset: TryMellonPreset;

  private static validateConfig(config: TryMellonConfig): void {
    const { appId, publishableKey } = config;

    if (!appId || typeof appId !== 'string' || appId.trim() === '') {
      throw createInvalidArgumentError('appId', 'must be a non-empty string');
    }
    if (!publishableKey || typeof publishableKey !== 'string' || publishableKey.trim() === '') {
      throw createInvalidArgumentError('publishableKey', 'must be a non-empty string');
    }

    const apiBaseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    validateUrl(apiBaseUrl, 'apiBaseUrl');

    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    validateRange(timeoutMs, 'timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);

    if (config.maxRetries !== undefined) {
      validateRange(config.maxRetries, 'maxRetries', MIN_MAX_RETRIES, MAX_MAX_RETRIES);
    }

    if (config.retryDelayMs !== undefined) {
      validateRange(config.retryDelayMs, 'retryDelayMs', MIN_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS);
    }

    if (config.telemetryEndpoint !== undefined) {
      validateUrl(config.telemetryEndpoint, 'telemetryEndpoint');
    }

    if (config.preset !== undefined && config.preset !== 'saas' && config.preset !== 'web3') {
      throw createInvalidArgumentError('preset', "must be 'saas' or 'web3'");
    }
  }

  static create<P extends TryMellonPreset = 'saas'>(
    config: TryMellonConfig & { preset?: P }
  ): Result<TryMellonClient<P>, TryMellonError> {
    try {
      TryMellon.validateConfig(config);
      return ok(new TryMellon(config) as unknown as TryMellonClient<P>);
    } catch (e) {
      if (isTryMellonError(e)) {
        return err(e);
      }
      return err(createInvalidArgumentError('config', (e as Error).message));
    }
  }

  /**
   * @deprecated Use `TryMellon.create(config)` instead to handle validation errors safely.
   * This constructor will throw errors if configuration is invalid.
   */
  constructor(config: TryMellonConfig) {
    this.sandbox = config.sandbox === true;
    this.sandboxToken =
      this.sandbox && config.sandboxToken != null && config.sandboxToken !== ''
        ? config.sandboxToken
        : SANDBOX_SESSION_TOKEN;

    TryMellon.validateConfig(config);

    // SDK-02 — `appId` validated in `validateConfig` but no longer attached as
    // a header (ADR-SDK-001 Amendment). Kept as a required config field for
    // back-compat of the public surface.
    void config.appId;
    const publishableKey = config.publishableKey as string;
    const apiBaseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const httpClient = new FetchHttpClient(timeoutMs, maxRetries, retryDelayMs, config.logger);

    const originHeader =
      config.origin ??
      (typeof window !== 'undefined' && window?.location?.origin
        ? window.location.origin
        : undefined);

    // ADR-SDK-001 Amendment 2026-04-23 · SDK-02 — `X-App-Id` removed; backend
    // resolves the app from publishable key + origin or from the JWT `app_id`
    // claim. Header fantasma, nunca leído por el backend.
    const defaultHeaders: Record<string, string> = {
      Authorization: `Bearer ${publishableKey.trim()}`,
      ...(originHeader && { Origin: originHeader }),
    };

    this.apiBaseUrl = apiBaseUrl;
    this.apiClient = new ApiClient(httpClient, apiBaseUrl, defaultHeaders);
    this.eventEmitter = new EventEmitter();
    this.eventEmitter.on('success', (p) => {
      if (p.type === 'success' && p.user?.userId !== undefined) {
        this.currentUserId = p.user.userId;
      }
      // ADR-SDK-001 Amendment 2026-04-23 · SDK-02 — capture session token for action signing.
      if (p.type === 'success' && typeof p.token === 'string' && p.token.length > 0) {
        this.currentSessionToken = p.token;
      }
    });
    this.preset = config.preset ?? 'saas';

    if (config.enableTelemetry) {
      this.telemetrySender =
        config.telemetrySender ??
        createDefaultTelemetrySender(config.telemetryEndpoint ?? DEFAULT_TELEMETRY_ENDPOINT);
    }

    this.authService = new AuthService(
      this.apiClient,
      this.eventEmitter,
      this.sandbox,
      this.sandboxToken,
      this.telemetrySender
    );
    this.recoveryService = new RecoveryService(this.apiClient, this.eventEmitter);
    this.contextHashStorage = config.contextHashStorage;
    this.enrollmentManager = new EnrollmentManager(this.apiClient, this.contextHashStorage);
    this.crossDeviceManager = new CrossDeviceManager(this.apiClient);
    this.bridgeManager = new BridgeManager(this.apiClient, this.contextHashStorage);
    this.actionManager = new ActionManager(this.apiClient, () => this.currentSessionToken);
    this.warnIfSandboxOnProd();
  }

  /**
   * DX: warn when sandbox is ON and origin is not localhost/127.0.0.1 (e.g. production).
   * No-op in non-browser (SSR/Node). No exceptions; only console.warn.
   */
  private warnIfSandboxOnProd(): void {
    if (typeof window === 'undefined') return;
    if (!this.sandbox) return;
    const origin = window.location.origin;
    if (isLocalhost(origin)) return;
    console.warn(
      `[TryMellon] Sandbox mode is ON but origin is not localhost (current: ${origin}). Use sandbox: false in production. See: ${SANDBOX_DOCS_URL}`
    );
  }

  /**
   * Bridge (KP-BRIDGE-04): complete enrollment or auth from a second device.
   * Use kind 'enrollment' for enrollment-bridge sessions, 'auth' for auth-bridge sessions.
   */
  get bridge(): {
    getContext(
      sessionId: string,
      kind: 'enrollment' | 'auth'
    ): Promise<import('../utils/result').Result<BridgeContextResponse, TryMellonError>>;
    verifyPresence(
      sessionId: string,
      pin: string,
      kind: 'enrollment' | 'auth'
    ): Promise<import('../utils/result').Result<BridgeChallengeResponse, TryMellonError>>;
    complete(
      sessionId: string,
      options?: BridgeCompleteOptions
    ): Promise<import('../utils/result').Result<BridgeResult, TryMellonError>>;
    waitForResult(
      sessionId: string,
      options?: {
        useSse?: boolean;
        kind?: 'enrollment' | 'auth';
        timeoutMs?: number;
        signal?: AbortSignal;
      }
    ): Promise<import('../utils/result').Result<BridgeStatusSnapshot, TryMellonError>>;
  } {
    return {
      getContext: (sessionId, kind) => this.bridgeManager.getContext(sessionId, kind),
      verifyPresence: (sessionId, pin, kind) => this.bridgeManager.verifyPin(sessionId, pin, kind),
      complete: (sessionId, options) => this.bridgeManager.complete(sessionId, options),
      waitForResult: (sessionId, options) => this.bridgeManager.waitForResult(sessionId, options),
    };
  }

  static isSupported(): boolean {
    return isWebAuthnSupported();
  }

  async signUp(options: RegisterOptions): Promise<Result<RegisterResult, TryMellonError>> {
    return this.authService.register(options);
  }

  async signIn(options: AuthenticateOptions): Promise<Result<AuthenticateResult, TryMellonError>> {
    return this.authService.authenticate(options);
  }

  async enroll(options: EnrollOptions): Promise<Result<EnrollmentResult, TryMellonError>> {
    this.eventEmitter.emit('start', { type: 'start', operation: 'enroll' });
    const result = await this.enrollmentManager.enroll(options);
    if (result.ok) {
      this.eventEmitter.emit('success', {
        type: 'success',
        operation: 'enroll',
        token: result.value.sessionToken,
        user: { userId: result.value.userId },
      });
    } else {
      this.eventEmitter.emit('error', {
        type: 'error',
        operation: 'enroll',
        error: result.error,
      });
    }
    return result;
  }

  private requireAuthenticatedUserId(): Result<string, TryMellonError> {
    if (this.currentUserId === null) {
      return err(
        createError(
          'INVALID_ARGUMENT',
          'identity.* requires an authenticated session; call signIn/signUp/enroll first.'
        )
      );
    }
    return ok(this.currentUserId);
  }

  getContextHash(): string {
    // contextHashStorage is optional; sessionStorage is absent in SSR/Node.
    // createInMemoryStorage() is the safe last-resort — per-call ephemeral storage,
    // consistent with the BridgeManager._inMemoryFallback pattern.
    const storage =
      this.contextHashStorage ??
      (typeof sessionStorage !== 'undefined' ? sessionStorage : createInMemoryStorage());
    return getOrCreateContextHash(storage);
  }

  session = {
    verify: async (
      sessionToken: string
    ): Promise<Result<SessionValidateResponse, TryMellonError>> => {
      if (this.sandbox && sessionToken === this.sandboxToken) {
        return Promise.resolve(
          ok({
            valid: true,
            userId: 'sandbox-user',
            externalUserId: 'sandbox',
            tenantId: 'sandbox-tenant',
            appId: 'sandbox-app',
          })
        );
      }
      return this.apiClient.validateSession(sessionToken);
    },
    verifyOffline: async (sessionToken: string): Promise<Result<SessionClaims, TryMellonError>> => {
      if (this.sandbox && sessionToken === this.sandboxToken) {
        const now = Math.floor(Date.now() / 1000);
        return Promise.resolve(
          ok({
            userId: 'sandbox-user',
            externalUserId: 'sandbox',
            tenantId: 'sandbox-tenant',
            appId: 'sandbox-app',
            iat: now,
            exp: now + 3600,
          })
        );
      }
      const jwksUrl = `${this.apiBaseUrl.replace(/\/$/, '')}/.well-known/jwks.json`;
      return verifyJwtOffline({ token: sessionToken, jwksUrl });
    },
  };

  async capabilities(): Promise<ClientStatus> {
    return getClientStatus();
  }

  on(event: TryMellonEvent, handler: EventHandler): () => void {
    return this.eventEmitter.on(event, handler);
  }

  version(): string {
    return typeof __VERSION__ !== 'undefined' ? __VERSION__ : '0.0.0';
  }

  otp = {
    /** @deprecated The server refuses codes by email (403). To recover an account, use `enroll` with a ticket. */
    send: async (options: EmailFallbackStartOptions): Promise<Result<void, TryMellonError>> => {
      return this.apiClient.startEmailFallback(options);
    },
    /** @deprecated The server refuses codes by email (403). To recover an account, use `enroll` with a ticket. */
    verify: async (
      options: EmailFallbackVerifyOptions
    ): Promise<Result<EmailFallbackVerifyResult, TryMellonError>> => {
      const result = await this.apiClient.verifyEmailCode({
        userId: options.userId,
        code: options.code,
        ...(options.successUrl && { successUrl: options.successUrl }),
      });
      if (!result.ok) return result;
      return ok({
        sessionToken: result.value.sessionToken,
        ...(result.value.redirectUrl && { redirectUrl: result.value.redirectUrl }),
      });
    },
  };

  crossDevice = {
    start: () => this.crossDeviceManager.init(),
    /** @deprecated The API has no registration by QR (404). `signUp` already offers the phone in the browser's dialog. */
    startRegistration: (options?: { externalUserId?: string }) =>
      this.crossDeviceManager.initRegistration(options ?? {}),
    waitForCompletion: (sessionId: string, signal?: AbortSignal, pollingToken?: string | null) =>
      this.crossDeviceManager.waitForSession(sessionId, signal, pollingToken),
    getContext: (sessionId: string) => this.apiClient.getCrossDeviceContext(sessionId),
    approve: (sessionId: string) => this.crossDeviceManager.approve(sessionId),
  };

  passkey = {
    /** @deprecated The server refuses codes by email (403). Use `enroll` with a ticket issued by your server. */
    recover: (options: RecoverAccountOptions) => this.recoveryService.recover(options),
  };

  /**
   * Action signing (KP-SDK-01): prompt the user to authorize a specific operation
   * with their passkey. Returns a short-lived JWT action token (120s) scoped to
   * the provided actionType + payloadHash.
   *
   * The action token proves the authenticated user explicitly approved this exact payload.
   * Your backend must verify the token before executing the action.
   */
  get action(): {
    sign(opts: ActionSignOptions): Promise<Result<ActionSignResult, TryMellonError>>;
  } {
    return {
      sign: (opts) => this.actionManager.sign(opts),
    };
  }

  /**
   * Identity linking (F1): associate email/wallet identifiers to the authenticated user.
   * `userId` is read from the active session. See ADR-SDK-004 §2.1–§2.2.
   */
  identity = {
    linkEmail: async (email: string): Promise<Result<LinkChallengeResult, TryMellonError>> => {
      const userIdR = this.requireAuthenticatedUserId();
      if (!userIdR.ok) return userIdR;
      return this.apiClient.requestLinkEmail(userIdR.value, { email });
    },
    verifyEmailLink: async (
      options: LinkVerifyOptions
    ): Promise<Result<LinkedIdentifier, TryMellonError>> => {
      const userIdR = this.requireAuthenticatedUserId();
      if (!userIdR.ok) return userIdR;
      return this.apiClient.confirmLinkEmail(userIdR.value, options);
    },
    list: async (): Promise<Result<LinkedIdentifier[], TryMellonError>> => {
      const userIdR = this.requireAuthenticatedUserId();
      if (!userIdR.ok) return userIdR;
      return this.apiClient.listIdentifiers(userIdR.value);
    },
    unlink: async (identifierId: string): Promise<Result<void, TryMellonError>> => {
      const userIdR = this.requireAuthenticatedUserId();
      if (!userIdR.ok) return userIdR;
      return this.apiClient.unlinkIdentifier(userIdR.value, identifierId);
    },
  };

  /**
   * SIWE (EIP-4361): sign in via wallet signature.
   * Flow: `getNonce` → `prepareMessage` (pure) → wallet signs → `verifyAndSignIn`.
   * See ADR-SDK-004 §2.1.
   */
  siwe = {
    getNonce: (): Promise<Result<SiweNonceResult, TryMellonError>> => this.apiClient.getSiweNonce(),
    prepareMessage: (options: SiwePrepareOptions): Result<string, TryMellonError> =>
      prepareSiweMessage(options),
    verifyAndSignIn: async (
      options: SiweVerifyOptions
    ): Promise<Result<SiweVerifyResult, TryMellonError>> => {
      this.eventEmitter.emit('start', { type: 'start', operation: 'signIn' });
      const result = await this.apiClient.verifySiwe(options);
      if (result.ok) {
        this.eventEmitter.emit('success', {
          type: 'success',
          operation: 'signIn',
          token: result.value.sessionToken,
          user: { userId: result.value.userId },
        });
      } else {
        this.eventEmitter.emit('error', {
          type: 'error',
          operation: 'signIn',
          error: result.error,
        });
      }
      return result;
    },
  };

  // ADR-SDK-005 · SDK-01 — `platform.signUp` removed from the main client.
  // Hosted onboarding lives in `@trymellon/js/platform` (see `createPlatform`).
  // `TryMellonClient<P>` narrows `platform` to `never` so the type checker
  // rejects `client.platform.*` in all presets.
}

/**
 * Narrowed public view of `TryMellon` based on the selected preset.
 * With `preset: 'saas'` (default), `identity` and `siwe` are typed `never` —
 * the IDE hides them from autocomplete and the type checker rejects usage.
 * See ADR-SDK-004 §2.3 (web3) + ADR-SDK-005 §2.3 (platform).
 */
export type TryMellonClient<P extends TryMellonPreset = 'saas'> = Omit<
  TryMellon,
  'identity' | 'siwe'
> & {
  /** ADR-SDK-005 — `platform` lives in `@trymellon/js/platform`; never on the main client. */
  readonly platform: never;
  readonly identity: P extends 'web3' ? TryMellon['identity'] : never;
  readonly siwe: P extends 'web3' ? TryMellon['siwe'] : never;
};
