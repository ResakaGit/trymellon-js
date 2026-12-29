import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TryMellon } from '../src/index';
import { createPlatform } from '../src/platform';
import { FetchHttpClient } from '../src/core/fetch-client';

/**
 * The product lives at trymellonauth.com. `trymellon.com` belongs to somebody else, and until 4.0.3
 * `createPlatform()` sent sign-up data there. Nothing we ship or document may name it again.
 */
const FOREIGN_DOMAIN = /trymellon\.com/i;

function filesUnder(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => filesUnder(join(path, name)));
}

const naming = (paths: string[]): string[] =>
  paths.flatMap(filesUnder).filter((file) => FOREIGN_DOMAIN.test(readFileSync(file, 'utf8')));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('own domain', () => {
  it('createPlatform() without config calls api.trymellonauth.com', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, data: { status: 'pending' } }))
    );
    vi.stubGlobal('fetch', fetchMock);

    const platform = createPlatform();
    await platform.createSignupLink({ prefill: { email: 'founder@example.com' } });
    await platform.getSignupStatus('session-1');

    const origins = fetchMock.mock.calls.map(([url]) => new URL(url).origin);
    expect(origins).toEqual(['https://api.trymellonauth.com', 'https://api.trymellonauth.com']);
  });

  it('the origin_not_allowed warning links to our docs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const body = { ok: false, error: { code: 'origin_not_allowed', message: 'no' } };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(body), { status: 403 }))
    );

    await new FetchHttpClient(5000, 0, 100).get('https://api.example.com/foo');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('https://trymellonauth.com/docs/getting-started#allowed-origins')
    );
  });

  it('the sandbox warning links to our docs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('window', { location: { origin: 'https://app.example.com' } });

    TryMellon.create({ appId: 'a', publishableKey: 'b', sandbox: true });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('https://trymellonauth.com/docs/getting-started#sandbox')
    );
  });

  it('no source, README or documentation file names the foreign domain', () => {
    expect(naming(['src', 'documentation', 'README.MD', 'package.json'])).toEqual([]);
  });

  it('no built file names the foreign domain', () => {
    expect(existsSync('dist/platform/index.js'), 'run `npm run build` first').toBe(true);
    expect(naming(['dist'])).toEqual([]);
  });
});
