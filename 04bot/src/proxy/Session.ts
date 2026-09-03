import Isaac from '../Isaac.js';
import Packet from '../Packet.js';
import { CLIENT_PROT, SERVER_PROT, ProtInfo } from '../ServerProt.js';

/**
 * Re-frames one direction of the game stream.
 *
 * Opcodes are masked by exactly one `isaac.nextInt()` each, so the keystream must be consumed
 * once per packet and never speculatively - which is why the opcode is only unmasked once its
 * byte is actually present, and partial packets are carried across chunks.
 *
 * Bodies are plaintext and length-delimited, so a body we do not understand can never desync
 * the stream. Only an unknown opcode can, and that is fatal rather than guessed past.
 */
export class Reframer {
    private buf: Buffer = Buffer.alloc(0);
    private pendingOpcode: number | null = null;
    private pendingDef: ProtInfo | null = null;
    private readonly table: Record<number, ProtInfo>;
    private readonly inbound: Isaac;

    constructor(direction: 'fromClient' | 'fromServer', inbound: Isaac) {
        this.table = direction === 'fromClient' ? CLIENT_PROT : SERVER_PROT;
        this.inbound = inbound;
    }

    /** Feed raw bytes; get back whole packets with their opcodes already unmasked. */
    push(chunk: Buffer): { opcode: number; def: ProtInfo; payload: Uint8Array }[] {
        this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
        const out: { opcode: number; def: ProtInfo; payload: Uint8Array }[] = [];

        for (;;) {
            // the keystream advances once per packet, so unmask as soon as the opcode byte
            // lands and remember it - the rest of the packet may not have arrived yet
            if (this.pendingOpcode === null) {
                if (this.buf.length < 1) {
                    break;
                }

                const opcode = (this.buf[0] - this.inbound.nextInt()) & 0xff;
                const def = this.table[opcode];

                if (!def) {
                    throw new Error(`unknown opcode ${opcode} - stream desynced`);
                }

                this.pendingOpcode = opcode;
                this.pendingDef = def;
                this.buf = this.buf.subarray(1);
            }

            const def = this.pendingDef!;
            let header = 0;
            let length = def.length;

            if (length === -1) {
                if (this.buf.length < 1) break;
                length = this.buf[0];
                header = 1;
            } else if (length === -2) {
                if (this.buf.length < 2) break;
                length = (this.buf[0] << 8) | this.buf[1];
                header = 2;
            }

            if (this.buf.length < header + length) {
                break;
            }

            const payload = new Uint8Array(this.buf.subarray(header, header + length));
            this.buf = this.buf.subarray(header + length);
            out.push({ opcode: this.pendingOpcode!, def, payload });
            this.pendingOpcode = null;
            this.pendingDef = null;
        }

        return out;
    }
}

/** Re-mask a packet for the other side, using that side's outbound keystream. */
export function reframe(opcode: number, def: ProtInfo, payload: Uint8Array, outbound: Isaac): Uint8Array {
    const out = new Packet(payload.length + 8);
    out.p1((opcode + outbound.nextInt()) & 0xff);

    if (def.length === -1) {
        out.p1(payload.length);
    } else if (def.length === -2) {
        out.p2(payload.length);
    }

    out.pdata(payload);
    return out.slice();
}
