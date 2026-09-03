import http from 'http';
import net from 'net';
import { WebSocketServer } from 'ws';

import { Proxy } from './Proxy.js';
import { Wire, tcpWire, wsWire } from './Wire.js';

export type WebProxyOptions = {
    /** Port we serve the client on. Open this in a browser. */
    port: number;
    /** The real server's web port, where the client and cache actually live. */
    upstreamWebPort: number;
    upstreamHost: string;
    /** The real server's game port, for the sockets we bridge. */
    upstreamGamePort: number;
    verbose: boolean;
};

/**
 * Serves the real client through us, so its own WebSocket comes back here.
 *
 * The client builds its socket url from `location.host`, so simply loading the page from this
 * origin is enough - nothing in the client is modified or even aware.
 *
 * Two kinds of socket arrive and they are told apart by the client's first byte, exactly as the
 * engine does it (World.ts: 14 opens a game session, 15 opens the on-demand cache). The game
 * socket is re-framed so tests can act on it; the cache socket is relayed byte-for-byte, because
 * it carries no game state and there is nothing to gain from decoding asset traffic.
 */
export class WebProxy {
    private readonly opts: WebProxyOptions;
    private readonly proxy: Proxy;
    private server: http.Server | null = null;

    constructor(opts: WebProxyOptions, proxy: Proxy) {
        this.opts = opts;
        this.proxy = proxy;
    }

    private log(...args: unknown[]): void {
        if (this.opts.verbose) {
            console.error('[web]', ...args);
        }
    }

    listen(): Promise<number> {
        const wss = new WebSocketServer({ noServer: true });

        this.server = http.createServer((req, res) => {
            // straight pass-through: the page, the cache archives, everything
            const upstream = http.request(
                {
                    host: this.opts.upstreamHost,
                    port: this.opts.upstreamWebPort,
                    method: req.method,
                    path: req.url,
                    headers: { ...req.headers, host: `${this.opts.upstreamHost}:${this.opts.upstreamWebPort}` }
                },
                proxied => {
                    res.writeHead(proxied.statusCode ?? 502, proxied.headers);
                    proxied.pipe(res);
                }
            );

            upstream.on('error', err => {
                this.log(`upstream http failed: ${err.message}`);
                res.writeHead(502).end('proxy: upstream unavailable');
            });

            req.pipe(upstream);
        });

        this.server.on('upgrade', (req, socket, head) => {
            wss.handleUpgrade(req, socket, head, ws => {
                const wire = wsWire(ws);

                void wire.firstByte().then(first => {
                    if (first === 14) {
                        this.log('game socket - re-framing');
                        void this.proxy.handleWire(wire);
                    } else {
                        this.log(`socket type ${first} - relaying verbatim`);
                        this.relay(wire);
                    }
                });
            });
        });

        return new Promise(resolve => {
            this.server!.listen(this.opts.port, () => resolve(this.opts.port));
        });
    }

    /** The on-demand cache socket: no crypto, no framing, just move the bytes. */
    private relay(wire: Wire): void {
        const upstream = net.createConnection({ host: this.opts.upstreamHost, port: this.opts.upstreamGamePort });
        const up = tcpWire(upstream);

        wire.onData(chunk => upstream.write(chunk));
        up.onData(chunk => wire.write(chunk));
        wire.onClose(() => upstream.destroy());
        up.onClose(() => wire.close());
    }

    close(): void {
        this.server?.close();
    }
}
