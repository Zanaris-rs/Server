import { EventEmitter } from 'events';
import net from 'net';

import Isaac from '../Isaac.js';
import Packet from '../Packet.js';
import { Rsa } from '../Rsa.js';
import { CLIENT_PROT, ProtInfo, SERVER_PROT } from '../ServerProt.js';
import { Reframer, reframe } from './Session.js';
import { Wire, tcpWire } from './Wire.js';

export type ProxyOptions = {
    listenPort: number;
    serverHost: string;
    serverPort: number;
    /** The server's private key. We own the server, so this is a legitimate dependency. */
    keyPath: string;
    verbose: boolean;
};

/**
 * A man-in-the-middle for the game socket that can act on the player's behalf.
 *
 * Injecting into the client's own stream is not possible: opcodes are masked by a keystream the
 * client also drives, so one injected packet shifts every later client packet by one int and the
 * session dies. The proxy therefore terminates both ends - it runs its own login to the server
 * with its own seed, and re-masks every opcode as it passes through. The two keystreams are then
 * independent, so the proxy can speak to the server whenever it likes and the client never
 * notices.
 *
 * Reading the client's seed needs the login block, which is RSA'd to the server. We hold the
 * server's private key, which is fine here and only here: this is a test harness for a server we
 * run. It is not something to point at anyone else's server.
 */
export class Proxy extends EventEmitter {
    private readonly opts: ProxyOptions;
    private readonly rsa: Rsa;
    private server: net.Server | null = null;

    /** Send a client packet to the server as if the player had done it. */
    inject: ((opcode: number, payload?: Uint8Array) => void) | null = null;

    constructor(opts: ProxyOptions) {
        super();
        this.opts = opts;
        this.rsa = Rsa.fromFile(opts.keyPath);
    }

    private log(...args: unknown[]): void {
        if (this.opts.verbose) {
            console.error('[proxy]', ...args);
        }
    }

    listen(): Promise<number> {
        this.server = net.createServer(socket => this.handleWire(tcpWire(socket)));
        return new Promise(resolve => {
            this.server!.listen(this.opts.listenPort, () => resolve(this.opts.listenPort));
        });
    }

    close(): void {
        this.server?.close();
    }

    async handleWire(client: Wire): Promise<void> {
        const reader = new ByteReader(client);
        let upstream: net.Socket | null = null;

        try {
            // --- act as the server for the client's handshake ---
            const first = (await reader.take(1))[0];
            if (first !== 14) {
                throw new Error(`expected opcode 14 to open, got ${first}`);
            }
            await reader.take(1); // login server id

            client.write(new Uint8Array(8));
            client.write(Uint8Array.from([0]));
            const ourSeed = Buffer.alloc(8);
            ourSeed.writeInt32BE(rnd(), 0);
            ourSeed.writeInt32BE(rnd(), 4);
            client.write(new Uint8Array(ourSeed));

            const loginOpcode = (await reader.take(1))[0];
            if (loginOpcode !== 16 && loginOpcode !== 18) {
                throw new Error(`expected login opcode 16 or 18, got ${loginOpcode}`);
            }
            const bodyLength = (await reader.take(1))[0];
            const body = new Packet(new Uint8Array(await reader.take(bodyLength)));

            let rev = body.g1();
            if (rev === 0xff) {
                rev = body.g2();
            }
            const info = body.g1();
            const crcs = body.gdata(36);
            const encrypted = body.gdata(body.g1());

            const block = new Packet(this.rsa.decrypt(encrypted));
            if (block.g1() !== 10) {
                throw new Error('could not decrypt the login block - is this the right private key?');
            }
            const clientSeed = [block.g4() | 0, block.g4() | 0, block.g4() | 0, block.g4() | 0];
            const uid = block.g4() | 0;
            const username = block.gjstr();
            const password = block.gjstr();
            this.log(`login from "${username}" (rev ${rev})`);

            // --- log in to the real server as ourselves, with our own seed ---
            upstream = net.createConnection({ host: this.opts.serverHost, port: this.opts.serverPort });
            const up = new ByteReader(tcpWire(upstream));
            await new Promise<void>((resolve, reject) => {
                upstream!.once('connect', resolve);
                upstream!.once('error', reject);
            });

            upstream.write(Buffer.from([14, 0]));
            await up.take(8);
            const status = (await up.take(1))[0];
            if (status !== 0) {
                throw new Error(`server refused the handshake with status ${status}`);
            }
            await up.take(8);

            const proxySeed = [rnd(), rnd(), rnd(), rnd()];
            const ourBlock = new Packet(256);
            ourBlock.p1(10);
            for (const s of proxySeed) {
                ourBlock.p4(s);
            }
            ourBlock.p4(uid);
            ourBlock.pjstr(username);
            ourBlock.pjstr(password);
            const ourEncrypted = this.rsa.encrypt(ourBlock.slice());

            const outBody = new Packet(512);
            outBody.p1(0xff);
            outBody.p2(rev);
            outBody.p1(info);
            outBody.pdata(crcs);
            outBody.p1(ourEncrypted.length);
            outBody.pdata(ourEncrypted);

            const outLogin = new Packet(512);
            outLogin.p1(loginOpcode);
            outLogin.p1(outBody.length);
            outLogin.pdata(outBody.slice());
            upstream.write(outLogin.slice());

            const reply = (await up.take(1))[0];
            if (reply !== 2) {
                this.log(`server rejected login with code ${reply}`);
                client.write(Uint8Array.from([reply]));
                client.close();
                upstream.end();
                return;
            }
            const tail = await up.take(2);
            client.write(new Uint8Array(Buffer.concat([Buffer.from([2]), tail])));
            this.log(`session established for "${username}"`);

            // --- from here both sides are re-framed independently ---
            const fromClient = new Reframer('fromClient', new Isaac(clientSeed));
            const toClient = new Isaac(clientSeed.map(s => s + 50));
            const toServer = new Isaac(proxySeed);
            const fromServer = new Reframer('fromServer', new Isaac(proxySeed.map(s => s + 50)));

            this.inject = (opcode: number, payload: Uint8Array = new Uint8Array(0)) => {
                const def = CLIENT_PROT[opcode];
                if (!def) {
                    throw new Error(`unknown client opcode ${opcode}`);
                }
                upstream!.write(reframe(opcode, def, payload, toServer));
                this.emit('injected', { opcode, name: def.name, length: payload.length });
            };

            reader.onData = chunk => {
                for (const p of fromClient.push(chunk)) {
                    this.emit('client', p);
                    upstream!.write(reframe(p.opcode, p.def, p.payload, toServer));
                }
            };

            up.onData = chunk => {
                for (const p of fromServer.push(chunk)) {
                    this.emit('server', p);
                    client.write(reframe(p.opcode, p.def, p.payload, toClient));
                }
            };

            reader.flush();
            up.flush();

            this.emit('session', { username });

            let shutdownOnce = false;
            const shutdown = () => {
                if (shutdownOnce) {
                    return;
                }
                shutdownOnce = true;
                this.inject = null;
                client.close();
                upstream?.destroy();
                this.emit('closed', { username });
            };
            client.onClose(shutdown);
            upstream.on('close', shutdown);
            upstream.on('error', shutdown);
        } catch (err) {
            this.log(`session failed: ${err instanceof Error ? err.message : String(err)}`);
            this.emit('error', err);
            client.close();
            upstream?.destroy();
        }
    }
}

/** Lets the handshake be written as await-take-n, then hands the socket over to streaming. */
class ByteReader {
    private buf: Buffer = Buffer.alloc(0);
    private waiter: { need: number; resolve: () => void } | null = null;
    private streaming = false;
    onData: ((chunk: Buffer) => void) | null = null;

    constructor(wire: Wire) {
        wire.onData(chunk => {
            if (this.streaming) {
                this.onData?.(chunk);
                return;
            }

            this.buf = Buffer.concat([this.buf, chunk]);
            if (this.waiter && this.buf.length >= this.waiter.need) {
                const w = this.waiter;
                this.waiter = null;
                w.resolve();
            }
        });
    }

    take(n: number): Promise<Buffer> {
        const pull = (): Buffer => {
            const out = this.buf.subarray(0, n);
            this.buf = this.buf.subarray(n);
            return out;
        };

        if (this.buf.length >= n) {
            return Promise.resolve(pull());
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiter = null;
                reject(new Error(`timed out waiting for ${n} bytes`));
            }, 15000);
            this.waiter = {
                need: n,
                resolve: () => {
                    clearTimeout(timer);
                    resolve(pull());
                }
            };
        });
    }

    /** Switch to streaming, replaying anything already buffered. */
    flush(): void {
        this.streaming = true;
        if (this.buf.length) {
            const rest = this.buf;
            this.buf = Buffer.alloc(0);
            this.onData?.(rest);
        }
    }
}

function rnd(): number {
    return (Math.random() * 0xffffffff) | 0;
}

export { SERVER_PROT, CLIENT_PROT };
export type { ProtInfo };
