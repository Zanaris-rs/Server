import Packet from './Packet.js';
import { NpcTracker } from './NpcTracker.js';
import { WorldState } from './WorldState.js';

/**
 * Turns server packets into game events and state.
 *
 * Shared so that a scenario can run either against the bot's own connection or against a real
 * client's session through the proxy - both see the same stream, and neither should have its own
 * idea of what a packet means.
 */
export const MESSAGE_GAME = 196;
export const REBUILD_NORMAL = 219;
export const UPDATE_ZONE_FULL_FOLLOWS = 144;
export const UPDATE_ZONE_PARTIAL_FOLLOWS = 155;
export const UPDATE_ZONE_PARTIAL_ENCLOSED = 112;
export const NPC_INFO = 65;
export const IF_OPENCHAT = 81;
export const IF_SETTEXT = 59;

export type Emit = (event: string, payload?: unknown) => void;

export function dispatchGame(opcode: number, payload: Packet, world: WorldState, npcs: NpcTracker, emit: Emit): void {
    if (opcode === MESSAGE_GAME) {
        emit('message', payload.gjstr());
        return;
    }

    if (opcode === IF_SETTEXT) {
        // npc and player dialogue is interface text, not MESSAGE_GAME - a scenario watching only
        // the message channel sees nothing of a conversation
        const component = payload.g2();
        emit('text', { component, text: payload.gjstr() });
        return;
    }

    if (opcode === IF_OPENCHAT) {
        emit('chat', { component: payload.g2() });
        return;
    }

    if (opcode === REBUILD_NORMAL) {
        world.onRebuild(payload.g2(), payload.g2());
        // the build area moved, so the npc list the server tracks for us is rebuilt too
        npcs.reset();
        emit('world', { reset: true });
        return;
    }

    if (opcode === NPC_INFO) {
        npcs.parse(payload.data);
        emit('npcs');
        return;
    }

    if (opcode === UPDATE_ZONE_FULL_FOLLOWS || opcode === UPDATE_ZONE_PARTIAL_FOLLOWS) {
        world.onZoneHeader(payload.g1(), payload.g1());
        return;
    }

    if (opcode === UPDATE_ZONE_PARTIAL_ENCLOSED) {
        // this one carries its own zone header before the packed sub-packets
        world.onZoneHeader(payload.g1(), payload.g1());
        const touched = world.applyEnclosed(payload);
        if (touched.length) {
            emit('world', { entities: touched });
        }
        return;
    }

    // zone sub-packets also arrive at the top level, after a zone header
    if (WorldState.zoneProtLength(opcode) !== undefined) {
        const entity = world.applyZoneProt(opcode, payload);
        emit('world', { entities: entity ? [entity] : [] });
    }
}
