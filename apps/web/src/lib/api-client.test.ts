import { describe, it, expect, vi, afterEach } from 'vitest';
import { apiRequest, setAuthTokenGetter, setOnUnauthorized } from './api-client';

describe('apiRequest 401 token refresh retry', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setOnUnauthorized(null);
  });

  it('retries once with skipCache: true on 401 and succeeds without signing out', async () => {
    const getToken = vi
      .fn<(opts?: { skipCache?: boolean }) => Promise<string | null>>()
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce('fresh-token');
    const onUnauth = vi.fn();

    setAuthTokenGetter(getToken);
    setOnUnauthorized(onUnauth);

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await apiRequest<{ ok: boolean }>('/api/me');
    expect(res).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getToken).toHaveBeenNthCalledWith(1, { skipCache: false });
    expect(getToken).toHaveBeenNthCalledWith(2, { skipCache: true });
    expect(onUnauth).not.toHaveBeenCalled();
  });

  it('calls onUnauthorized and throws ApiError(401) if the retry also returns 401', async () => {
    const getToken = vi.fn().mockResolvedValue('still-bad-token');
    const onUnauth = vi.fn();

    setAuthTokenGetter(getToken);
    setOnUnauthorized(onUnauth);

    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Invalid' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(apiRequest('/api/me')).rejects.toThrow('Invalid');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onUnauth).toHaveBeenCalledTimes(1);
  });
});
