import { API } from './config.mjs';

export function github(token) {
  async function call(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'spareminds',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = new Error(`GitHub ${method} ${path}: ${res.status} ${data?.message ?? ''}`.trim());
      err.status = res.status;
      throw err;
    }
    return data;
  }
  return {
    get: (p) => call('GET', p),
    post: (p, b) => call('POST', p, b ?? {}),
    put: (p, b) => call('PUT', p, b ?? {}),
    patch: (p, b) => call('PATCH', p, b ?? {}),
  };
}

// Raw file from a public repository; null when missing.
export async function rawFile(repo, path, ref = 'main') {
  const res = await fetch(`https://raw.githubusercontent.com/${repo}/${ref}/${path}`, {
    headers: { 'user-agent': 'spareminds', 'cache-control': 'no-cache' },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`raw ${repo}/${path}: ${res.status}`);
  return res.text();
}
