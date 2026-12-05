import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/auth/mobile-verify.js', () => ({
  fetchMobileCredentials: vi.fn(async () => ({ client_id: 'cid', client_secret: 'csecret', base_url: '' })),
}));
vi.mock('../src/auth/token-refresh.js', () => ({
  refreshAccessToken: vi.fn(async () => ({ access_token: 'fresh-access' })),
}));
vi.mock('../src/auth/token-store.js', () => ({
  loadTokens: vi.fn(() => null),
  saveTokens: vi.fn(),
  clearAccessToken: vi.fn(),
}));

import { bootstrapTokensFromEnv } from '../src/auth/env-bootstrap.js';
import { fetchMobileCredentials } from '../src/auth/mobile-verify.js';
import { refreshAccessToken } from '../src/auth/token-refresh.js';
import { clearAccessToken, loadTokens, saveTokens } from '../src/auth/token-store.js';

describe('bootstrapTokensFromEnv', () => {
  beforeEach(() => vi.clearAllMocks());

  it('does nothing without CANVAS_REFRESH_TOKEN', async () => {
    expect(await bootstrapTokensFromEnv({ CANVAS_DOMAIN: 'canvas.example.edu' })).toBe(false);
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('defers to CANVAS_API_TOKEN', async () => {
    const env = { CANVAS_DOMAIN: 'canvas.example.edu', CANVAS_REFRESH_TOKEN: 'r', CANVAS_API_TOKEN: 't' };
    expect(await bootstrapTokensFromEnv(env)).toBe(false);
  });

  it('refreshes and seeds the store using mobile_verify credentials', async () => {
    const env = { CANVAS_DOMAIN: 'canvas.example.edu', CANVAS_REFRESH_TOKEN: 'refresh-1' };
    expect(await bootstrapTokensFromEnv(env)).toBe(true);
    expect(fetchMobileCredentials).toHaveBeenCalledWith('canvas.example.edu');
    expect(refreshAccessToken).toHaveBeenCalledWith({
      domain: 'canvas.example.edu', clientId: 'cid', clientSecret: 'csecret', refreshToken: 'refresh-1',
    });
    expect(saveTokens).toHaveBeenCalledWith(expect.objectContaining({
      canvas_domain: 'canvas.example.edu', access_token: 'fresh-access', refresh_token: 'refresh-1',
      client_id: 'cid', client_secret: 'csecret',
    }));
  });

  it('skips when the store already holds this refresh token with an access token', async () => {
    vi.mocked(loadTokens).mockReturnValueOnce({
      canvas_domain: 'canvas.example.edu', access_token: 'a', refresh_token: 'refresh-1',
      client_id: 'cid', client_secret: 'cs', obtained_at: '', last_refreshed_at: '',
    });
    const env = { CANVAS_DOMAIN: 'canvas.example.edu', CANVAS_REFRESH_TOKEN: 'refresh-1' };
    expect(await bootstrapTokensFromEnv(env)).toBe(false);
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  it('clears a different account\'s access token before refreshing', async () => {
    vi.mocked(loadTokens).mockReturnValueOnce({
      canvas_domain: 'canvas.example.edu', access_token: 'old-access', refresh_token: 'refresh-old',
      client_id: 'cid', client_secret: 'cs', obtained_at: '', last_refreshed_at: '',
    });
    vi.mocked(refreshAccessToken).mockRejectedValueOnce(new Error('rejected'));
    const env = { CANVAS_DOMAIN: 'canvas.example.edu', CANVAS_REFRESH_TOKEN: 'refresh-new' };
    await expect(bootstrapTokensFromEnv(env)).rejects.toThrow('rejected');
    expect(clearAccessToken).toHaveBeenCalled();
  });
});
