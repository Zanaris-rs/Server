import { EventEmitter } from 'events';
import net from 'net';
import { WebSocket } from 'ws';

import { Action } from './Actions.js';
import Isaac from './Isaac.js';
import Packet from './Packet.js';
import { Rsa } from './Rsa.js';
import { CLIENT_PROT, SERVER_PROT } from './ServerProt.js';
import { Entity, WorldState } from './WorldState.js';
import { Wire, tcpWire, wsWire } from './proxy/Wire.js';

/** Client packet opcodes we send. */
const CLIENT_CHEAT = 34;
/** Declared by the engine but bound to no decoder, so it is read and discarded - an ideal keepalive. */
const NO_TIMEOUT = 181;

/** Fixed 2-byte payload: the interface component that was clicked. */
const IF_BUTTON = 86;
/** `logout:try_logout` in content/pack/interface.pack - runs content's p_logout. */
const LOGOUT_COMPONENT = 2458;

const MESSAGE_GAME = 196;
const REBUILD_NORMAL = 219;
const UPDATE_ZONE_FULL_FOLLOWS = 144;
const UPDATE_ZONE_PARTIAL_FOLLOWS = 155;
const UPDATE_ZONE_PARTIAL_ENCLOSED = 112;

const LOGIN_ERRORS: Record<number, string> = {
    3: 'invalid username or password',
    4: 'account disabled',
    5: 'already logged in',
    6: 'client out of date (revision or cache CRC mismatch)',
    7: 'world full',
    8: 'login server offline',
    9: 'login limit exceeded',
    11: 'rejected',
    12: 'members account required',
    13: 'could not load profile',
    16: 'too many login attempts',
    17: 'members area on a free world',
    21: 'hop timer'
};

export type BotOptions = {
    host: string;
    port: number;
    username: string;
    password: string;
    revision: number;
    publicKeyPath: string;
    crcUrl: string;
    verbose: boolean;
    tracePackets?: boolean;
    /** Connect over WebSocket instead of TCP - lets the bot go through the web proxy. */
    ws?: boolean;
};

export class Bot extends EventEmitter {
    private readonly opts: BotOptions;
    private wire: Wire | null = null;
    private buffer: Buffer = Buffer.alloc(0);
    private waiter: { need: number; resolve: () => void } | null = null;
    private isaacIn: Isaac | null = null;
    private isaacOut: Isaac | null = null;
    private keepalive: NodeJS.Timeout | null = null;
    private closed = false;

    /** Every game message the server sent us, in order. */
    readonly messages: string[] = [];
    /** What the server has told us about the world around the bot. */
    readonly world = new WorldState();

    constructor(opts: BotOptions) {
        super();
        this.opts = opts;
    }

    private log(...args: unknown[]): void {
        if (this.opts.verbose) {
            console.error('[bot]', ...args);
        }
    }

    // ---- socket plumbing ----

    private onData = (chunk: Buffer): void => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        if (this.waiter && this.buffer.length >= this.waiter.need) {
            const { resolve } = this.waiter;
            this.waiter = null;
            resolve();
        }
    };

    private take(n: number): Promise<Packet> {
        if (this.buffer.length >= n) {
            const out = this.buffer.subarray(0, n);
            this.buffer = this.buffer.subarray(n);
            return Promise.resolve(new Packet(new Uint8Array(out)));
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.waiter = null;
                reject(new Error(`timed out waiting for ${n} bytes (have ${this.buffer.length})`));
            }, 15000);

            this.waiter = {
                need: n,
                resolve: () => {
                    clearTimeout(timer);
                    const out = this.buffer.subarray(0, n);
                    this.buffer = this.buffer.subarray(n);
                    resolve(new Packet(new Uint8Array(out)));
                }
            };
        });
    }

    private send(bytes: Uint8Array): void {
        this.wire?.write(bytes);
    }

    // ---- login ----

    async connect(): Promise<void> {
        const crcs = await this.fetchCrcs();

        await new Promise<void>((resolve, reject) => {
            if (this.opts.ws) {
                const ws = new WebSocket(`ws://${this.opts.host}:${this.opts.port}/`, 'binary');
                ws.binaryType = 'nodebuffer';
                ws.on('open', resolve);
                ws.on('error', reject);
                this.wire = wsWire(ws);
            } else {
                const socket = net.createConnection({ host: this.opts.host, port: this.opts.port }, resolve);
                socket.on('error', reject);
                this.wire = tcpWire(socket);
            }
        });

        this.wire!.onData(this.onData);
        this.wire!.onClose(() => {
            this.closed = true;
        });
        this.log(`connected to ${this.opts.host}:${this.opts.port} over ${this.opts.ws ? 'websocket' : 'tcp'}`);

        // handshake: opcode 14 + login server id
        this.send(Uint8Array.from([14, 0]));

        // 8 ignored bytes, a status byte, then the 8-byte server seed
        await this.take(8);
        const status = (await this.take(1)).g1();
        if (status !== 0) {
            throw new Error(`handshake rejected with status ${status}${LOGIN_ERRORS[status] ? ` (${LOGIN_ERRORS[status]})` : ''}`);
        }
        await this.take(8);

        // the client picks the ISAAC seed; the server derives its own stream from seed+50
        const seed = [rnd(), rnd(), rnd(), rnd()];

        const rsa = Rsa.fromFile(this.opts.publicKeyPath);
        const block = new Packet(256);
        block.p1(10);
        for (const s of seed) {
            block.p4(s);
        }
        block.p4(rnd()); // uid
        block.pjstr(this.opts.username);
        block.pjstr(this.opts.password);
        const encrypted = rsa.encrypt(block.slice());

        const body = new Packet(512);
        body.p1(0xff); // revision does not fit in a byte
        body.p2(this.opts.revision);
        body.p1(0); // info flags: bit 0 is low memory
        body.pdata(crcs);
        body.p1(encrypted.length);
        body.pdata(encrypted);

        const login = new Packet(512);
        login.p1(16);
        login.p1(body.length);
        login.pdata(body.slice());
        this.send(login.slice());

        const reply = (await this.take(1)).g1();
        if (reply !== 2) {
            throw new Error(`login failed with code ${reply}${LOGIN_ERRORS[reply] ? ` (${LOGIN_ERRORS[reply]})` : ''}`);
        }
        const rest = await this.take(2);
        this.log(`logged in as ${this.opts.username} (staffmodlevel ${rest.g1()})`);

        this.isaacOut = new Isaac(seed);
        this.isaacIn = new Isaac(seed.map(s => s + 50));

        this.emit('status', { connected: true, username: this.opts.username });

        this.readLoop();
        this.keepalive = setInterval(() => this.sendPacket(NO_TIMEOUT), 15000);
    }

    private async fetchCrcs(): Promise<Uint8Array> {
        const res = await fetch(this.opts.crcUrl);
        if (!res.ok) {
            throw new Error(`could not fetch cache CRCs from ${this.opts.crcUrl} (${res.status}) - is the server running?`);
        }
        // the endpoint serves 9 archive CRCs plus a trailing hash word, but login validates
        // only the first 9 (CrcBuffer32 is computed over CrcBuffer minus its last 4 bytes)
        const crcs = new Uint8Array(await res.arrayBuffer());
        if (crcs.length < 36) {
            throw new Error(`expected at least 36 CRC bytes from ${this.opts.crcUrl}, got ${crcs.length}`);
        }
        return crcs.subarray(0, 36);
    }

    // ---- game packets ----

    private sendPacket(opcode: number, payload?: Packet, name?: string): void {
        if (!this.isaacOut || this.closed) {
            return;
        }

        const def = CLIENT_PROT[opcode];
        const out = new Packet(512);
        out.p1((opcode + this.isaacOut.nextInt()) & 0xff);

        if (payload) {
            // only variable-length prots carry a length prefix; fixed ones must not
            if (def?.length === -1) {
                out.p1(payload.length);
            } else if (def?.length === -2) {
                out.p2(payload.length);
            }
            out.pdata(payload.slice());
        }

        this.send(out.slice());
        void name;
    }

    /** Send a `::` command. Pass it without the leading `::`. */
    cheat(command: string): void {
        const payload = new Packet(128);
        payload.pjstr(command);
        this.sendPacket(CLIENT_CHEAT, payload);
        this.log(`sent ::${command}`);
    }

    /** Perform an action built by src/Actions.ts - walk, interact, click a button. */
    act(action: Action): void {
        const payload = new Packet(action.payload.length + 1);
        payload.pdata(action.payload);
        this.sendPacket(action.opcode, action.payload.length ? payload : undefined, action.name);
        this.log(`sent ${action.name}`);
        this.emit('acted', action);
    }

    private async readLoop(): Promise<void> {
        try {
            while (!this.closed) {
                const opcode = ((await this.take(1)).g1() - this.isaacIn!.nextInt()) & 0xff;
                const prot = SERVER_PROT[opcode];

                if (!prot) {
                    throw new Error(`unknown server opcode ${opcode} - packet stream is out of sync`);
                }

                let length = prot.length;
                if (length === -1) {
                    length = (await this.take(1)).g1();
                } else if (length === -2) {
                    length = (await this.take(2)).g2();
                }

                if (this.opts.tracePackets) {
                    console.error(`[pkt] ${prot.name} (${opcode}) len=${length}`);
                }

                const payload = length > 0 ? await this.take(length) : new Packet(0);

                this.dispatch(opcode, payload);
            }
        } catch (err) {
            if (!this.closed && err instanceof Error) {
                this.log(`read loop ended: ${err.message}`);
            }
        }
    }

    /**
     * Click the logout button, which is what the real client does. Without this the server
     * holds the session until TIMEOUT_NO_RESPONSE (60s) and a quick re-run is refused with
     * "already logged in".
     */
    logout(): void {
        if (!this.isaacOut || this.closed) {
            return;
        }

        const out = new Packet(8);
        out.p1((IF_BUTTON + this.isaacOut.nextInt()) & 0xff);
        out.p2(LOGOUT_COMPONENT);
        this.send(out.slice());
        this.log('sent logout');
    }

    private dispatch(opcode: number, payload: Packet): void {
        if (opcode === MESSAGE_GAME) {
            const text = payload.gjstr();
            this.messages.push(text);
            console.log(text);
            this.emit('message', text);
            return;
        }

        if (opcode === REBUILD_NORMAL) {
            this.world.onRebuild(payload.g2(), payload.g2());
            this.emit('world', { reset: true });
            return;
        }

        if (opcode === UPDATE_ZONE_FULL_FOLLOWS || opcode === UPDATE_ZONE_PARTIAL_FOLLOWS) {
            this.world.onZoneHeader(payload.g1(), payload.g1());
            return;
        }

        if (opcode === UPDATE_ZONE_PARTIAL_ENCLOSED) {
            // this one carries its own zone header before the packed sub-packets
            this.world.onZoneHeader(payload.g1(), payload.g1());
            const touched = this.world.applyEnclosed(payload);
            if (touched.length) {
                this.emit('world', { entities: touched });
            }
            return;
        }

        // zone sub-packets also arrive at the top level, after a zone header
        if (WorldState.zoneProtLength(opcode) !== undefined) {
            const entity = this.world.applyZoneProt(opcode, payload);
            this.emit('world', { entities: entity ? [entity] : [] });
        }
    }

    async wait(ms: number): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, ms));
    }

    close(): void {
        if (!this.closed) {
            this.emit('status', { connected: false, username: this.opts.username });
        }
        this.closed = true;
        if (this.keepalive) {
            clearInterval(this.keepalive);
        }
        this.wire?.close();
    }
}

function rnd(): number {
    return (Math.random() * 0xffffffff) | 0;
}
