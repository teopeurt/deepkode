// Responsibility: session auth client —— status / login / logout against /api/auth/*, plus a global fetch guard:
// any 401 from the API (except the auth endpoints themselves) fires UNAUTH_EVENT so the app returns to the login screen.
// The session lives in an HttpOnly cookie, so no call site needs to attach credentials (same-origin fetch sends it).
export const UNAUTH_EVENT = 'deepkode:unauth';

export async function fetchAuthStatus(): Promise<boolean> {
  try {
    const res = await fetch('/api/auth/status');
    if (!res.ok) return false;
    return ((await res.json()) as { authenticated?: boolean }).authenticated === true;
  } catch {
    return false;
  }
}

/** Resolves to null on success, otherwise a user-facing error message. */
export async function login(password: string): Promise<string | null> {
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (res.ok) return null;
    if (res.status === 429) {
      const s = res.headers.get('retry-after');
      return `Too many attempts. Try again${s ? ` in ${s}s` : ' later'}.`;
    }
    return res.status === 401 ? 'Incorrect password.' : `Sign-in failed (${res.status}).`;
  } catch {
    return 'Cannot reach the server.';
  }
}

export async function logout(all = false): Promise<void> {
  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all }),
    });
  } finally {
    window.dispatchEvent(new Event(UNAUTH_EVENT));
  }
}

let installed = false;
export function installAuthFetchGuard(): void {
  if (installed) return;
  installed = true;
  const orig = window.fetch.bind(window);
  window.fetch = async (...args: Parameters<typeof fetch>) => {
    const res = await orig(...args);
    if (res.status === 401) {
      const a = args[0];
      const url = typeof a === 'string' ? a : a instanceof URL ? a.href : a.url;
      if (url.includes('/api/') && !url.includes('/api/auth/')) window.dispatchEvent(new Event(UNAUTH_EVENT));
    }
    return res;
  };
}
