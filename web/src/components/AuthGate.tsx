// Responsibility: AuthGate —— renders the app only with a valid session; otherwise the login screen.
// The app (and its /api/events subscription) mounts only after sign-in and unmounts on logout / 401, so no stream outlives the session.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { fetchAuthStatus, installAuthFetchGuard, login, UNAUTH_EVENT } from '../api/auth';
import { Button } from './Button';

type State = 'checking' | 'in' | 'out';

export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>('checking');

  useEffect(() => {
    installAuthFetchGuard();
    let alive = true;
    void fetchAuthStatus().then((ok) => { if (alive) setState(ok ? 'in' : 'out'); });
    const onUnauth = () => setState('out');
    window.addEventListener(UNAUTH_EVENT, onUnauth);
    return () => { alive = false; window.removeEventListener(UNAUTH_EVENT, onUnauth); };
  }, []);

  if (state === 'checking') return null;
  if (state === 'out') return <LoginView onSuccess={() => setState('in')} />;
  return <>{children}</>;
}

function LoginView({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError(null);
    const err = await login(password);
    setBusy(false);
    if (err) { setError(err); setPassword(''); return; }
    setPassword('');
    onSuccess();
  };

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={(e) => void submit(e)}>
        <h3>Deepkode</h3>
        <div className="field">
          <label htmlFor="hm-password">Password</label>
          <input
            id="hm-password"
            type="password"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {error ? <div className="banner warn" role="alert" style={{ marginBottom: 12 }}>{error}</div> : null}
        <Button variant="primary" type="submit" disabled={!password || busy}>{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
    </div>
  );
}
