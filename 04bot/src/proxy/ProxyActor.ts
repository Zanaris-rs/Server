import { EventEmitter } from 'events';

import { Action } from '../Actions.js';
import { dispatchGame } from '../GameDispatch.js';
import { NpcTracker } from '../NpcTracker.js';
import Packet from '../Packet.js';
import { WorldState } from '../WorldState.js';
import { Proxy } from './Proxy.js';

/**
 * Presents a proxied client session with the same surface as the bot, so a scenario can drive the
 * character someone is actually watching rather than one of its own.
 *
 * Reading is passive - it decodes the same server stream the client receives. Acting goes out on
 * the proxy's own keystream to the server, which is why it does not disturb the client.
 */
export class ProxyActor extends EventEmitter {
    readonly world = new WorldState();
    readonly npcs = new NpcTracker();
    readonly messages: string[] = [];
    private readonly proxy: Proxy;

    constructor(proxy: Proxy) {
        super();
        this.proxy = proxy;

        this.on('message', (text: string) => {
            this.messages.push(text);
            console.log(text);
        });

        proxy.on('server', ({ opcode, payload }: { opcode: number; payload: Uint8Array }) => {
            dispatchGame(opcode, new Packet(payload), this.world, this.npcs, (event, data) => this.emit(event, data));
        });
    }

    act(action: Action): void {
        if (!this.proxy.inject) {
            throw new Error('no client session is connected to the proxy yet');
        }
        this.proxy.inject(action.opcode, action.payload);
        this.emit('acted', action);
    }
}
