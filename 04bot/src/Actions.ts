import Packet from './Packet.js';
import { CLIENT_PROT } from './ServerProt.js';

/**
 * Builds the client packets a test needs in order to actually play.
 *
 * Opcodes are looked up by name from the generated table rather than hard-coded, so an engine
 * pull that renumbers the protocol is caught by the lookup instead of silently sending the wrong
 * packet.
 */
export type Action = {
    opcode: number;
    name: string;
    payload: Uint8Array;
};

const byName = new Map<string, number>();
for (const [id, def] of Object.entries(CLIENT_PROT)) {
    byName.set(def.name, Number(id));
}

export function opcodeOf(name: string): number {
    const id = byName.get(name);
    if (id === undefined) {
        throw new Error(`no client opcode named ${name} at this revision`);
    }
    return id;
}

function build(name: string, write: (buf: Packet) => void): Action {
    const payload = new Packet(64);
    write(payload);
    return { opcode: opcodeOf(name), name, payload: payload.slice() };
}

/**
 * Walk a path. The first point is absolute; the rest are signed deltas from it.
 *
 * With `node.clientRoutefinder: true` (the engine default) the server trusts these waypoints and
 * does not route around obstacles - the real client pathfinds before sending. So a single distant
 * point walks in a straight line and stops at the first wall. Either pass a full path, or set
 * `clientRoutefinder: false` so the server pathfinds to the last point for you, which is usually
 * what a scripted test wants.
 */
export function walkPath(path: { x: number; z: number }[], run = false): Action {
    if (path.length === 0) {
        throw new Error('walkPath needs at least one point');
    }

    return build('MOVE_GAMECLICK', buf => {
        buf.p1(run ? 1 : 0);
        buf.p2(path[0].x);
        buf.p2(path[0].z);

        for (let i = 1; i < path.length && i < 25; i++) {
            const dx = path[i].x - path[0].x;
            const dz = path[i].z - path[0].z;

            if (dx < -128 || dx > 127 || dz < -128 || dz > 127) {
                throw new Error(`waypoint ${i} is more than 127 tiles from the start, which does not fit in a signed byte`);
            }

            buf.p1(dx & 0xff);
            buf.p1(dz & 0xff);
        }
    });
}

export function walkTo(x: number, z: number, run = false): Action {
    return walkPath([{ x, z }], run);
}

/** Interact with a loc. `op` is 1-5, matching the right-click order. */
export function opLoc(x: number, z: number, loc: number, op = 1): Action {
    return build(`OPLOC${op}`, buf => {
        buf.p2(x);
        buf.p2(z);
        buf.p2(loc);
    });
}

/** Interact with a ground object. */
export function opObj(x: number, z: number, obj: number, op = 1): Action {
    return build(`OPOBJ${op}`, buf => {
        buf.p2(x);
        buf.p2(z);
        buf.p2(obj);
    });
}

/**
 * Interact with an npc. Takes the npc's *slot* in the local list, not its type - the slot is only
 * knowable by decoding NPC_INFO, which is bit-packed. See the README.
 */
export function opNpc(slot: number, op = 1): Action {
    return build(`OPNPC${op}`, buf => {
        buf.p2(slot);
    });
}

/** Use an inventory item. `com` is the interface component holding the inventory. */
export function opHeld(obj: number, slot: number, com: number, op = 1): Action {
    return build(`OPHELD${op}`, buf => {
        buf.p2(obj);
        buf.p2(slot);
        buf.p2(com);
    });
}

/** Click an interface button - dialogue options, the logout button, and so on. */
export function ifButton(component: number): Action {
    return build('IF_BUTTON', buf => {
        buf.p2(component);
    });
}

/** The "click here to continue" in a dialogue. Quests are mostly this. */
export function resumePause(component: number): Action {
    return build('RESUME_PAUSEBUTTON', buf => {
        buf.p2(component);
    });
}

/** A `::` command, without the leading colons. */
export function cheat(command: string): Action {
    return build('CLIENT_CHEAT', buf => {
        buf.pjstr(command);
    });
}

/**
 * Turn a line of text into an action, so the CLI and the watch page share one language.
 *
 * Anything that is not a known verb is treated as a `::` command, which keeps the common case
 * (`~loc ghost_chest_closed`) free of ceremony.
 */
export function parseCommand(text: string): Action {
    const parts = text.trim().split(/\s+/);
    const verb = parts[0]?.toLowerCase();
    const n = (i: number): number => {
        const v = Number(parts[i]);
        if (!Number.isFinite(v)) {
            throw new Error(`${verb}: expected a number at argument ${i}, got "${parts[i] ?? ''}"`);
        }
        return v;
    };

    switch (verb) {
        case 'walk':
            return walkTo(n(1), n(2), parts[3] === 'run');
        case 'oploc':
            return opLoc(n(1), n(2), n(3), parts[4] ? n(4) : 1);
        case 'opobj':
            return opObj(n(1), n(2), n(3), parts[4] ? n(4) : 1);
        case 'opnpc':
            return opNpc(n(1), parts[2] ? n(2) : 1);
        case 'opheld':
            return opHeld(n(1), n(2), n(3), parts[4] ? n(4) : 1);
        case 'button':
            return ifButton(n(1));
        case 'continue':
            return resumePause(n(1));
        default:
            return cheat(text.replace(/^::/, ''));
    }
}
