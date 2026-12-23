import '@fontsource-variable/instrument-sans';
import '@fontsource-variable/bricolage-grotesque';
import '@fontsource-variable/shantell-sans';
import './styles.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, boardState, getToken, message, setToken } from './api.ts';
import { Auth } from './Auth.tsx';
import { BoardPage } from './BoardPage.tsx';
import { Home } from './Home.tsx';

// A token in the address signs in this tab only, then disappears from the address bar.
const given = new URLSearchParams(location.search).get('token') ?? new URLSearchParams(location.hash.slice(1)).get('token');
if (given) { setToken(given, true); history.replaceState(null, '', location.pathname); }

const opening = /^\/boards?\/([^/]+)/.exec(location.pathname)?.[1];
if (opening && getToken()) void boardState(opening);

function Join({ token }: { token: string }) {
  const [error, setError] = useState('');
  useEffect(() => {
    api('POST', `/share/${encodeURIComponent(token)}/join`).then((r) => location.replace(`/board/${r.boardId}`), (e) => setError(message(e)));
  }, [token]);
  return <main className="notice">{error ? <><h1>This link does not work</h1><p>{error}</p><a className="btn" href="/">Go to your boards</a></> : <p>Opening the board…</p>}</main>;
}

function App() {
  const path = location.pathname;
  const board = /^\/boards?\/([^/]+)/.exec(path)?.[1];
  const share = /^\/share\/([^/]+)/.exec(path)?.[1];
  if (path === '/login' || !getToken()) return <Auth next={path === '/login' ? new URLSearchParams(location.search).get('next') : path} />;
  if (board) return <BoardPage id={board} />;
  if (share) return <Join token={share} />;
  return <Home />;
}
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
if (import.meta.env.PROD) void navigator.serviceWorker?.register('/sw.js').catch(() => {});
