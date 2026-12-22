import { useState } from 'react';
import { api, message, setToken } from './api.ts';

export function Auth({ next }: { next: string | null }) {
  const [signup, setSignup] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { token } = await api('POST', signup ? '/auth/signup' : '/auth/login', Object.fromEntries(new FormData(e.currentTarget)));
      setToken(token);
      // Only ever go to a path on this site.
      location.assign(next && /^\/(?![/\\])/.test(next) ? next : '/');
    } catch (err) { setError(message(err)); setBusy(false); }
  };
  return (
    <main className="auth">
      <div className="auth-notes" aria-hidden="true">
        <span style={{ background: '#FFE27A' }}>Deploys take 40 minutes</span>
        <span style={{ background: '#A9E5C5' }}>Pairing on the outage helped</span>
        <span style={{ background: '#A9D3FF' }}>Who owns the rollback?</span>
        <span style={{ background: '#FFB3A1' }}>Two alerts nobody read</span>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <h1>Mirro</h1>
        <p>A whiteboard for thinking together, online or off.</p>
        {signup && <label>Name<input name="name" required maxLength={80} autoComplete="name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={signup ? 8 : 1} autoComplete={signup ? 'new-password' : 'current-password'} /></label>
        {signup && <small>At least 8 characters.</small>}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="btn btn-primary" disabled={busy}>{signup ? 'Create account' : 'Sign in'}</button>
        <button type="button" className="link" onClick={() => { setSignup(!signup); setError(''); }}>
          {signup ? 'I already have an account' : 'Create an account'}
        </button>
      </form>
    </main>
  );
}
