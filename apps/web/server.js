// Starts the production build: `pnpm start`. `node server.js restore` restores Tramline's own
// database from a backup instead (scripts/restore-control-plane.ts).
//
// adapter-node takes each request's protocol from PROTOCOL_HEADER, and assumes https without one.
// Tramline knows its own URL, so unless a proxy is trusted to say (PROTOCOL_HEADER is set), the
// protocol comes from TRAMLINE_URL. Without this, an install on plain HTTP (a LAN, say) fails
// every sign-in and form post, because each request looks like it came from https://.
import http from 'node:http';
import process from 'node:process';
import { CLIENT_IP_HEADER, clientIp, trustedProxies } from './client-ip.js';

if (process.argv[2] === 'restore') {
	await import('./build/restore.js');
	process.exit();
}

const HEADER = 'x-tramline-protocol';
const own =
	process.env.TRAMLINE_URL && !process.env.PROTOCOL_HEADER
		? new URL(process.env.TRAMLINE_URL).protocol.replace(/:$/, '')
		: null;
if (own) process.env.PROTOCOL_HEADER = HEADER;

// The object browser uploads objects of up to 8 MiB, and an agent posts back what it fetched from a
// self-hosted bucket (as base64): both need more than adapter-node's default of 512K. Set
// BODY_SIZE_LIMIT to change it.
process.env.BODY_SIZE_LIMIT ??= '12M';

// the client's address, from X-Forwarded-For only when a trusted proxy sent it (see client-ip.js)
const proxies = trustedProxies(process.env.TRAMLINE_WEB_PROXIES);
process.env.ADDRESS_HEADER = CLIENT_IP_HEADER;

const { handler } = await import('./build/handler.js');

const server = http.createServer((req, res) => {
	// set, never passed through: the client doesn't get to choose
	if (own) req.headers[HEADER] = own;
	req.headers[CLIENT_IP_HEADER] =
		clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], proxies) ?? '';
	handler(req, res, () => {
		res.statusCode = 404;
		res.end();
	});
});

const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3000);
server.listen(port, host, () => console.log(`Listening on http://${host}:${port}`));

function shutdown(reason) {
	server.close(() => {
		process.emit('sveltekit:shutdown', reason);
		process.exit(0);
	});
	server.closeIdleConnections();
	setTimeout(() => server.closeAllConnections(), 30_000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
