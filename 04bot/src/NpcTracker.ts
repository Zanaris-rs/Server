/**
 * Decodes NPC_INFO, which is the only way to learn an npc's slot - and the slot is what OPNPC
 * addresses, so without this the bot can walk and use scenery but never talk to anyone.
 *
 * The block is bit-packed. Layout taken from the engine's own encoder
 * (`src/network/rsbuf/info.ts`, NpcInfoEncoder):
 *
 *   pbit(8)  how many npcs are already tracked
 *   per tracked npc, in the order the client holds them:
 *     pbit(1) 0                       idle
 *     pbit(1) 1 + pbit(2) 0           update only
 *     pbit(1) 1 + pbit(2) 1 + pbit(3) dir + pbit(1) update
 *     pbit(1) 1 + pbit(2) 2 + pbit(3) + pbit(3) + pbit(1) update
 *     pbit(1) 1 + pbit(2) 3           removed
 *   then new npcs:
 *     pbit(14) nid, pbit(11) type, pbit(5) x, pbit(5) z, pbit(1) jump, pbit(1) update
 *   terminated by nid 16383, but only when update blocks follow - so the add loop also has to
 *   stop when too few bits remain for another entry.
 *
 * The update blocks after the bit section are ignored: NPC_INFO is length-delimited, so skipping
 * them cannot desync anything.
 */
export type TrackedNpc = {
    nid: number;
    ntype: number;
    /** Tile offset from the player at the moment the npc was added. */
    dx: number;
    dz: number;
};

class BitReader {
    private readonly data: Uint8Array;
    private pos = 0;

    constructor(data: Uint8Array) {
        this.data = data;
    }

    get remaining(): number {
        return this.data.length * 8 - this.pos;
    }

    bits(n: number): number {
        let value = 0;
        let left = n;

        while (left > 0) {
            const byte = this.pos >> 3;
            const used = this.pos & 7;
            const available = 8 - used;
            const take = Math.min(available, left);
            const shift = available - take;
            const mask = (1 << take) - 1;

            value = (value << take) | ((this.data[byte] >> shift) & mask);
            this.pos += take;
            left -= take;
        }

        return value;
    }
}

/** 5-bit fields carry a signed tile offset. */
function signed5(v: number): number {
    return v > 15 ? v - 32 : v;
}

export class NpcTracker {
    /** Slots in the order the client holds them; order matters for decoding. */
    private tracked: number[] = [];
    readonly byNid = new Map<number, TrackedNpc>();
    /** Set when the stream stops making sense, so callers do not trust stale slots. */
    desynced = false;

    reset(): void {
        this.tracked = [];
        this.byNid.clear();
        this.desynced = false;
    }

    /** Every currently visible npc of a given type. */
    findByType(ntype: number): TrackedNpc[] {
        return Array.from(this.byNid.values()).filter(n => n.ntype === ntype);
    }

    parse(payload: Uint8Array): void {
        const r = new BitReader(payload);
        const count = r.bits(8);

        if (count > this.tracked.length) {
            // the server thinks we know about more npcs than we do, so our list is wrong
            this.desynced = true;
            this.reset();
            return;
        }

        const survivors: number[] = [];

        for (let i = 0; i < count; i++) {
            const nid = this.tracked[i];

            if (r.bits(1) === 0) {
                survivors.push(nid);
                continue;
            }

            switch (r.bits(2)) {
                case 0: // update block only
                    survivors.push(nid);
                    break;
                case 1: // walk
                    r.bits(3);
                    r.bits(1);
                    survivors.push(nid);
                    break;
                case 2: // run
                    r.bits(3);
                    r.bits(3);
                    r.bits(1);
                    survivors.push(nid);
                    break;
                default: // removed
                    this.byNid.delete(nid);
                    break;
            }
        }

        this.tracked = survivors;

        // an add is 37 bits; stop when a whole one cannot fit, which is how the unterminated
        // case ends (the terminator is only written when update blocks follow)
        while (r.remaining >= 37) {
            const nid = r.bits(14);

            if (nid === 16383) {
                break;
            }

            const ntype = r.bits(11);
            const dx = signed5(r.bits(5));
            const dz = signed5(r.bits(5));
            r.bits(1); // jump
            r.bits(1); // has update block

            this.tracked.push(nid);
            this.byNid.set(nid, { nid, ntype, dx, dz });
        }
    }
}
