import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TryMellon } from '../../src';

/**
 * `enroll()` against the enrollment API contract, end to end inside the SDK:
 * real client, real HTTP layer and a fetch that answers with the documented shapes.
 */
const API = 'https://api.example.com';
const KEY = 'cli_test';
const HEX_64 = /^[a-f0-9]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const CHALLENGE = 'Y2hhbGxlbmdlLWRlLXBydWViYQ';

type Call = {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly auth: string;
};

const calls: Call[] = [];
let answers: Record<string, () => Response>;

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const REGISTRATION_OPTIONS = {
  rp: { id: 'example.com', name: 'Example App' },
  user: { id: 'dXNlci0x', name: 'Alice', displayName: 'Alice' },
  challenge: CHALLENGE,
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
  timeout: 60_000,
  attestation: 'none',
  authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
};

const optionsOk = () =>
  json(200, {
    ok: true,
    data: {
      session_id: 'ticket_1',
      challenge: CHALLENGE,
      registration_options: REGISTRATION_OPTIONS,
    },
  });

const registerOk = () =>
  json(201, {
    ok: true,
    data: {
      credential_id: 'cred_1',
      entity_id: 'entity_1',
      user_id: 'user_1',
      session_token: 'token_1',
    },
  });

const rejected = (status: number, code: string) => () =>
  json(status, { ok: false, error: { code, message: code } });

const aClient = () => {
  const created = TryMellon.create({
    appId: 'app_1',
    publishableKey: KEY,
    apiBaseUrl: API,
    maxRetries: 0,
  });
  if (!created.ok) throw created.error;
  return created.value;
};

const bodyOf = (path: string): Record<string, unknown> | undefined =>
  calls.find((call) => call.path === path)?.body;

beforeEach(() => {
  calls.length = 0;
  sessionStorage.clear();
  answers = {
    '/v1/enrollment/register/options': optionsOk,
    '/v1/enrollment/register': registerOk,
  };
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const path = String(url).replace(API, '');
    const headers = new Headers(init.headers);
    calls.push({
      path,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      auth: headers.get('authorization') ?? '',
    });
    return (answers[path] ?? rejected(404, 'not_found'))();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('enroll() speaks the enrollment API contract', () => {
  it('sends exactly the fields each route accepts, and returns the session', async () => {
    const client = aClient();
    const contextHash = client.getContextHash();

    const result = await client.enroll({ ticketId: 'ticket_1' });

    expect(result).toEqual({
      ok: true,
      value: {
        sessionToken: 'token_1',
        credentialId: 'cred_1',
        userId: 'user_1',
        entityId: 'entity_1',
      },
    });
    expect(calls.map(({ path }) => path)).toEqual([
      '/v1/enrollment/register/options',
      '/v1/enrollment/register',
    ]);
    expect(calls.map(({ auth }) => auth)).toEqual([`Bearer ${KEY}`, `Bearer ${KEY}`]);
    expect(contextHash).toMatch(HEX_64);
    expect(bodyOf('/v1/enrollment/register/options')).toEqual({ ticket_id: 'ticket_1' });
    expect(bodyOf('/v1/enrollment/register')).toEqual({
      ticket_id: 'ticket_1',
      context_hash: contextHash,
      registration_response: {
        id: expect.any(String),
        rawId: expect.stringMatching(BASE64URL),
        response: {
          clientDataJSON: expect.stringMatching(BASE64URL),
          attestationObject: expect.stringMatching(BASE64URL),
        },
        type: 'public-key',
      },
    });
  });

  it('creates the passkey with the options the server sent', async () => {
    const create = vi.spyOn(navigator.credentials, 'create');

    await aClient().enroll({ ticketId: 'ticket_1' });

    const publicKey = create.mock.calls[0]?.[0]?.publicKey;
    expect(create).toHaveBeenCalledTimes(1);
    expect(publicKey?.rp).toEqual(REGISTRATION_OPTIONS.rp);
    expect(publicKey?.user).toMatchObject({ name: 'Alice', displayName: 'Alice' });
    expect(new TextDecoder().decode(publicKey?.user.id as ArrayBuffer)).toBe('user-1');
    expect(new TextDecoder().decode(publicKey?.challenge as ArrayBuffer)).toBe(
      'challenge-de-prueba'
    );
    expect(publicKey?.authenticatorSelection).toMatchObject({ userVerification: 'required' });
  });

  it('customClaims is not supported by enroll(): it fails before any request', async () => {
    const create = vi.spyOn(navigator.credentials, 'create');
    const result = await aClient().enroll({ ticketId: 'ticket_1', customClaims: { plan: 'pro' } });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(calls).toHaveLength(0);
    expect(create).not.toHaveBeenCalled();
  });

  it('an expired ticket comes back as TICKET_EXPIRED and never opens the passkey dialog', async () => {
    const create = vi.spyOn(navigator.credentials, 'create');
    answers['/v1/enrollment/register/options'] = rejected(410, 'EXPIRED');
    const result = await aClient().enroll({ ticketId: 'ticket_1' });
    expect(result).toMatchObject({ ok: false, error: { code: 'TICKET_EXPIRED' } });
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['without registration_options', { session_id: 't', challenge: CHALLENGE }],
    [
      'with registration_options that is not an object',
      { session_id: 't', challenge: CHALLENGE, registration_options: 'x' },
    ],
    [
      'with options that lack the user',
      {
        session_id: 't',
        challenge: CHALLENGE,
        registration_options: { ...REGISTRATION_OPTIONS, user: undefined },
      },
    ],
  ])('a response %s is an error, not a crash', async (_case, data) => {
    const create = vi.spyOn(navigator.credentials, 'create');
    answers['/v1/enrollment/register/options'] = () => json(200, { ok: true, data });
    const result = await aClient().enroll({ ticketId: 'ticket_1' });
    expect(result.ok).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it('a rejected registration comes back as an error, with no session', async () => {
    answers['/v1/enrollment/register'] = rejected(409, 'ENTITY_MISMATCH');
    const result = await aClient().enroll({ ticketId: 'ticket_1' });
    expect(result.ok).toBe(false);
  });
});
