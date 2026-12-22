import { request } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { config } from '@mirro/server-kit';

/**
 * One public origin: /sync websockets are passed to the sync instances in turn, skipping any
 * that refuse the connection. Browsers reconnect by themselves, so losing an instance costs a blip.
 */
export function proxySync(server: Server): void {
  let next = 0;
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    if (!req.url?.startsWith('/sync/')) { socket.end('HTTP/1.1 404 Not Found\r\n\r\n'); return; }
    const start = next++;
    const attempt = (i: number): void => {
      if (i === config.syncUrls.length) { socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return; }
      const base = new URL(config.syncUrls[(start + i) % config.syncUrls.length]!);
      const upstream = request({ host: base.hostname, port: base.port || 80, path: req.url, headers: req.headers });
      upstream.on('error', () => attempt(i + 1));
      upstream.on('response', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
      upstream.on('upgrade', (res, remote, remoteHead) => {
        const headers = res.rawHeaders.reduce((s, v, k) => s + (k % 2 ? `${v}\r\n` : `${v}: `), '');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n`);
        if (remoteHead.length) socket.write(remoteHead);
        if (head.length) remote.write(head);
        remote.on('error', () => socket.destroy());
        remote.on('close', () => socket.destroy());
        socket.on('close', () => remote.destroy());
        remote.pipe(socket).pipe(remote);
      });
      upstream.end();
    };
    attempt(0);
  });
}
