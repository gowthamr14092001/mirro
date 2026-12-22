import { useState } from 'react';
import { api, message, setToken } from './api.ts';
import { Logo } from './ui.tsx';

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
      <div className="auth-wall" aria-hidden="true">
        <div className="auth-frame"><b>What slowed us down?</b>
          <span className="note note-yellow">Deploys take 40 minutes</span>
          <span className="note note-coral">Two alerts nobody read</span>
          <span className="note note-sky">Who owns the rollback?</span>
          <span className="note note-mint">Pairing on the outage helped</span>
          <i className="demo-cursor demo-one"><svg width="18" height="20" viewBox="0 0 16 18"><path d="M1 1l5.2 15 2.4-6.2L15 7.6z" fill="#E5484D" stroke="#fff" strokeWidth="1.4" /></svg><em>Asha</em></i>
          <i className="demo-cursor demo-two"><svg width="18" height="20" viewBox="0 0 16 18"><path d="M1 1l5.2 15 2.4-6.2L15 7.6z" fill="#6E56CF" stroke="#fff" strokeWidth="1.4" /></svg><em>Ravi</em></i>
        </div>
      </div>
      <form className="auth-form" onSubmit={submit}>
        <Logo />
        <h1>{signup ? 'Make your first board' : 'Welcome back'}</h1>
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
