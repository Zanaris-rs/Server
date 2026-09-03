import Packet from './Packet.js';

/**
 * Reconstructs what the server has told us about the world around the bot.
 *
 * Coordinates come out of three pieces, all confirmed against the engine's encoders:
 *   - REBUILD_NORMAL carries the player's zone (x >> 3), and the build area's tile origin is
 *     `(zone - 6) * 8` (CoordGrid.zoneOrigin).
 *   - UPDATE_ZONE_*_FOLLOWS carries a per-zone tile offset from that origin.
 *   - the zone sub-packets carry a tile packed into one byte as `((x & 7) << 4) | (z & 7)`.
 */
export type Entity = {
    kind: 'loc' | 'obj';
    x: number;
    z: number;
    type: number;
    shape?: number;
    angle?: number;
    count?: number;
    at: number;
};

/** Zone sub-packet opcodes, from ServerGameZoneProt. */
const LOC_ADD_CHANGE = 90;
const LOC_DEL = 194;
const OBJ_ADD = 60;
const OBJ_DEL = 71;
const OBJ_COUNT = 117;
const OBJ_REVEAL = 176;
const LOC_ANIM = 106;
const MAP_ANIM = 233;
const LOC_MERGE = 83;
const MAP_PROJANIM = 87;

/** Payload sizes so we can walk past sub-packets we do not model. */
const ZONE_PROT_LENGTH: Record<number, number> = {
    [LOC_MERGE]: 14,
    [LOC_ANIM]: 4,
    [OBJ_DEL]: 3,
    [OBJ_REVEAL]: 7,
    [LOC_ADD_CHANGE]: 4,
    [MAP_PROJANIM]: 15,
    [LOC_DEL]: 2,
    [OBJ_COUNT]: 7,
    [MAP_ANIM]: 6,
    [OBJ_ADD]: 5
};

export class WorldState {
    /** Tile origin of the build area. */
    originX = 0;
    originZ = 0;
    /** The zone the player is standing in, so we can centre the view. */
    playerZoneX = 0;
    playerZoneZ = 0;
    haveOrigin = false;

    private zoneBaseX = 0;
    private zoneBaseZ = 0;

    readonly entities = new Map<string, Entity>();

    onRebuild(zoneX: number, zoneZ: number): void {
        this.playerZoneX = zoneX;
        this.playerZoneZ = zoneZ;
        this.originX = (zoneX - 6) * 8;
        this.originZ = (zoneZ - 6) * 8;
        this.haveOrigin = true;
        // a rebuild means the client discards everything it knew
        this.entities.clear();
    }

    /** UPDATE_ZONE_*_FOLLOWS: the zone that following sub-packets apply to. */
    onZoneHeader(dx: number, dz: number): void {
        this.zoneBaseX = this.originX + dx;
        this.zoneBaseZ = this.originZ + dz;
    }

    private key(kind: string, x: number, z: number, type: number): string {
        return `${kind}:${x}:${z}:${type}`;
    }

    private tile(coord: number): { x: number; z: number } {
        return { x: this.zoneBaseX + ((coord >> 4) & 0x7), z: this.zoneBaseZ + (coord & 0x7) };
    }

    /** Handle one zone sub-packet. Returns the entity it touched, if any. */
    applyZoneProt(opcode: number, payload: Packet): Entity | null {
        if (opcode === LOC_ADD_CHANGE) {
            const coord = payload.g1();
            const shapeAngle = payload.g1();
            const type = payload.g2();
            const { x, z } = this.tile(coord);
            const e: Entity = { kind: 'loc', x, z, type, shape: shapeAngle >> 2, angle: shapeAngle & 0x3, at: Date.now() };
            this.entities.set(this.key('loc', x, z, type), e);
            return e;
        }

        if (opcode === LOC_DEL) {
            const coord = payload.g1();
            payload.g1();
            const { x, z } = this.tile(coord);
            for (const k of Array.from(this.entities.keys())) {
                if (k.startsWith(`loc:${x}:${z}:`)) {
                    this.entities.delete(k);
                }
            }
            return null;
        }

        if (opcode === OBJ_ADD) {
            const coord = payload.g1();
            const type = payload.g2();
            const count = payload.g2();
            const { x, z } = this.tile(coord);
            const e: Entity = { kind: 'obj', x, z, type, count, at: Date.now() };
            this.entities.set(this.key('obj', x, z, type), e);
            return e;
        }

        if (opcode === OBJ_DEL) {
            const coord = payload.g1();
            const type = payload.g2();
            const { x, z } = this.tile(coord);
            this.entities.delete(this.key('obj', x, z, type));
            return null;
        }

        // everything else is skipped by the caller using ZONE_PROT_LENGTH
        return null;
    }

    /**
     * UPDATE_ZONE_PARTIAL_ENCLOSED packs sub-packets inside its own length, unencrypted.
     * Its two leading zone-header bytes must already have been consumed by the caller.
     */
    applyEnclosed(payload: Packet): Entity[] {
        const touched: Entity[] = [];

        while (payload.pos < payload.data.length) {
            const opcode = payload.g1();
            const length = ZONE_PROT_LENGTH[opcode];

            if (length === undefined) {
                break; // unknown sub-packet, cannot safely continue
            }

            const start = payload.pos;
            const entity = this.applyZoneProt(opcode, payload);
            payload.pos = start + length;

            if (entity) {
                touched.push(entity);
            }
        }

        return touched;
    }

    static zoneProtLength(opcode: number): number | undefined {
        return ZONE_PROT_LENGTH[opcode];
    }
}
