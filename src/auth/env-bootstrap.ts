// src/auth/env-bootstrap.ts

import { fetchMobileCredentials } from './mobile-verify.js';
import { refreshAccessToken } from './token-refresh.js';
import { clearAccessToken, loadTokens, saveTokens } from './token-store.js';

/**
 * Seeds the token store from CANVAS_REFRESH_TOKEN so hosts with ephemeral
 * filesystems (CI, cloud agents) can skip the interactive browser login.
 */
export async function bootstrapTokensFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const domain = env.CANVAS_DOMAIN;
  const refreshToken = env.CANVAS_REFRESH_TOKEN;
  if (!domain || !refreshToken || env.CANVAS_API_TOKEN) return false;

  const stored = loadTokens(domain);
  if (stored?.refresh_token === refreshToken && stored.access_token) return false;
  // Never fall back to another account's access token if this refresh token is rejected.
  if (stored && stored.refresh_token !== refreshToken) clearAccessToken();

  let clientId = env.CANVAS_CLIENT_ID;
  let clientSecret = env.CANVAS_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    const creds = await fetchMobileCredentials(domain);
    clientId = creds.client_id;
    clientSecret = creds.client_secret;
  }

  const { access_token } = await refreshAccessToken({ domain, clientId, clientSecret, refreshToken });
  const now = new Date().toISOString();
  saveTokens({
    canvas_domain: domain,
    access_token,
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret,
    obtained_at: stored?.obtained_at ?? now,
    last_refreshed_at: now,
    user: stored?.user,
  });
  console.error('[Auth] Seeded token store from CANVAS_REFRESH_TOKEN.');
  return true;
}
