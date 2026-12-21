// Embedded by the native supervisor. Only report readiness over the child's
// stdout pipe after this server, not another loopback listener, owns the port.
import { once } from 'node:events';
process.env.ASTRO_NODE_AUTOSTART = 'disabled';
process.env.ASTRO_NODE_LOGGING = 'disabled';
console.log = console.error;
const { startServer } = await import('./dist/server/entry.mjs');
const { server, done } = startServer();
done.catch(error => { console.error(error); process.exit(1); });
const listener = server.server;
if (!listener.listening) await once(listener, 'listening');
const address = listener.address();
if (address?.address !== '127.0.0.1' || address.port !== Number(process.env.PORT)) {
  throw new Error('Unexpected desktop server address');
}
process.stdout.write(`NEXUS_READY ${address.port}\n`);
