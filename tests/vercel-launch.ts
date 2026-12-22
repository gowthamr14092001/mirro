import http from 'node:http';

/** Loads the bundle as Vercel does: listen() does nothing during the import, then the exported server is started. */
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (this: http.Server) { return this; } as typeof listen;
const { default: server } = await import(new URL('../.vercel/output/functions/server.func/index.mjs', import.meta.url).href);
http.Server.prototype.listen = listen;
(server as http.Server).listen(Number(process.env.FRONT_PORT), '127.0.0.1');
