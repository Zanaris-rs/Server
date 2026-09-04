import fs from 'fs';
import path from 'path';

import * as A from './Actions.js';
import { NpcTracker } from './NpcTracker.js';

/**
 * Await-able helpers on top of the bot, so a scenario reads as a sequence of steps rather than a
 * pile of timers.
 *
 * Everything here is driven by what the server actually says: positions come from `::~pos`,
 * quest state from `::~qvar`, and dialogue advances only once the server has opened a chat
 * interface. Nothing is paced by guessing how long the server will take.
 */

/** The choice interfaces, and the components their options live on. */
const CHOICE_INTERFACES: Record<number, number> = {
    2459: 2461, // multi2 -> com_1
    2469: 2471, // multi3
    2480: 2482, // multi4
    2492: 2494 // multi5
};

/**
 * What a scenario needs from whatever it is driving: read the stream, know the npcs, and act.
 *
 * Satisfied by the bot's own connection and by a proxied client session, so the same scenario can
 * run headless in CI or against the character someone is watching.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Listener = (...args: any[]) => void;

export interface Actor {
    on(event: string, listener: Listener): unknown;
    off(event: string, listener: Listener): unknown;
    act(action: A.Action): void;
    readonly npcs: NpcTracker;
}

export class Session {
    readonly bot: Actor;
    private readonly npcNames = new Map<string, number>();
    /** Set while the server is showing a multiple-choice dialogue. */
    private pendingChoice: number | null = null;
    private autoContinue = true;
    /** The non-choice chat interface currently open, which needs clicking through. */
    private openChat: number | null = null;
    private lastActivity = Date.now();

    constructor(bot: Actor, contentDir: string) {
        this.bot = bot;

        const packFile = path.resolve(contentDir, 'pack/npc.pack');
        if (fs.existsSync(packFile)) {
            for (const line of fs.readFileSync(packFile, 'utf8').split('\n')) {
                const [id, name] = line.split('=');
                if (name) {
                    this.npcNames.set(name.trim(), parseInt(id, 10));
                }
            }
        }

        const touch = (): void => {
            this.lastActivity = Date.now();
        };
        bot.on('text', touch);
        bot.on('message', touch);

        bot.on('chat', ({ component }: { component: number }) => {
            touch();
            const optionBase = CHOICE_INTERFACES[component];

            if (optionBase !== undefined) {
                // wait for the scenario to pick; auto-continuing here would choose blindly
                this.pendingChoice = optionBase;
                this.openChat = null;
                return;
            }

            this.pendingChoice = null;
            this.openChat = component;

            // advance promptly, but only if no choice has appeared in the meantime - a choice is
            // also a paused script, so a stray resume would answer it with a stale last_com
            setTimeout(() => {
                if (this.pendingChoice === null && this.openChat === component) {
                    this.bot.act(A.resumePause(component));
                    touch();
                }
            }, 300);
        });

        /**
         * Click through ordinary dialogue by nudging rather than firing once.
         *
         * The server *drops* a resume that arrives before the script has actually paused
         * (`ResumePauseButtonHandler` checks the state first), so a single well-timed click is a
         * race: lose it and the conversation hangs forever with nothing to show why. Repeating is
         * safe, because a resume with nothing paused is simply ignored - and it stops as soon as
         * a choice appears, which the scenario must answer instead.
         */
        this.nudge = setInterval(() => {
            if (!this.autoContinue || this.pendingChoice !== null || this.openChat === null) {
                return;
            }

            // The server ticks every 600ms, so quiet is normal for a beat. Only nudge once the
            // dialogue has plainly stalled, otherwise this races the next interface opening and
            // answers a choice before the scenario sees it.
            if (Date.now() - this.lastActivity < 1800) {
                return;
            }

            this.bot.act(A.resumePause(this.openChat));
            touch();
        }, 250);
        this.nudge.unref?.();
    }

    private readonly nudge: NodeJS.Timeout;

    /** Stop nudging, so a finished scenario does not keep clicking. */
    stop(): void {
        clearInterval(this.nudge);
    }

    log(message: string): void {
        console.log(`[36m» ${message}[0m`);
    }

    /**
     * Resolve when the server says something matching, or throw with what it actually said.
     *
     * Watches both channels: `mes` arrives as MESSAGE_GAME, but npc and player dialogue is
     * interface text (IF_SETTEXT), so a conversation is invisible on the message channel alone.
     */
    expect(pattern: RegExp, timeoutMs = 12000): Promise<string> {
        const seen: string[] = [];

        return new Promise((resolve, reject) => {
            const done = (text: string): void => {
                this.bot.off('message', onMessage);
                this.bot.off('text', onText);
                clearTimeout(timer);
                resolve(text);
            };

            const consider = (text: string): void => {
                seen.push(text);
                if (pattern.test(text)) {
                    done(text);
                }
            };

            const onMessage = (text: string): void => consider(text);
            const onText = ({ text }: { text: string }): void => consider(text);

            const timer = setTimeout(() => {
                this.bot.off('message', onMessage);
                this.bot.off('text', onText);
                reject(new Error(`timed out waiting for ${pattern}\n  heard: ${seen.slice(-10).join(' | ') || '(nothing)'}`));
            }, timeoutMs);

            this.bot.on('message', onMessage);
            this.bot.on('text', onText);
        });
    }

    async wait(ms: number): Promise<void> {
        await new Promise(r => setTimeout(r, ms));
    }

    async pos(): Promise<{ x: number; z: number; level: number }> {
        const reply = this.expect(/^Position: /);
        this.bot.act(A.cheat('~pos'));
        const m = (await reply).match(/Position: (-?\d+) (-?\d+) (-?\d+)/);
        if (!m) {
            throw new Error('could not read position');
        }
        return { x: Number(m[1]), z: Number(m[2]), level: Number(m[3]) };
    }

    async teleport(x: number, z: number, level = 0): Promise<void> {
        const here = await this.pos();
        const ok = this.expect(/^tp ok$/);
        this.bot.act(A.cheat(`~tp ${x - here.x} ${z - here.z} ${level - here.level}`));
        await ok;
        // give the server a tick to rebuild the scene around the new position
        await this.wait(1200);
    }

    async questVar(): Promise<number> {
        const reply = this.expect(/^runemysteries=/);
        this.bot.act(A.cheat('~qvar'));
        return Number((await reply).split('=')[1]);
    }

    async invCount(obj: string): Promise<number> {
        const reply = this.expect(/^count=/);
        this.bot.act(A.cheat(`~invcount ${obj}`));
        return Number((await reply).split('=')[1]);
    }

    npcType(name: string): number {
        const id = this.npcNames.get(name);
        if (id === undefined) {
            throw new Error(`no npc named "${name}" in npc.pack`);
        }
        return id;
    }

    /** Wait until an npc of this type is in the build area, then return its slot. */
    async findNpc(name: string, timeoutMs = 10000): Promise<number> {
        const ntype = this.npcType(name);
        const deadline = Date.now() + timeoutMs;

        for (;;) {
            const found = this.bot.npcs.findByType(ntype);
            if (found.length > 0) {
                return found[0].nid;
            }
            if (Date.now() > deadline) {
                throw new Error(`npc "${name}" (type ${ntype}) never appeared - ${this.bot.npcs.byNid.size} npcs visible`);
            }
            await this.wait(400);
        }
    }

    async talk(name: string): Promise<void> {
        const slot = await this.findNpc(name);
        this.log(`talking to ${name} (slot ${slot})`);
        this.bot.act(A.opNpc(slot, 1));
    }

    /** Pick option n (1-based) once the server has offered a choice. */
    async choose(n: number, timeoutMs = 10000): Promise<void> {
        const deadline = Date.now() + timeoutMs;

        while (this.pendingChoice === null) {
            if (Date.now() > deadline) {
                throw new Error('no dialogue choice appeared');
            }
            await this.wait(200);
        }

        const component = this.pendingChoice + (n - 1);
        this.pendingChoice = null;
        this.log(`choosing option ${n}`);
        this.bot.act(A.ifButton(component));
    }

    /**
     * Wait until the conversation goes quiet.
     *
     * Matching a line is not the same as the script having run past it: `~mesbox` pauses, so the
     * text "gives you a package" is on screen a beat *before* the inv_add and varp assignment
     * that follow it. Asserting on the text alone reads the state too early.
     */
    async idle(quietMs = 1800, maxMs = 45000): Promise<void> {
        let last = Date.now();
        const bump = (): void => {
            last = Date.now();
        };

        this.bot.on('text', bump);
        this.bot.on('message', bump);
        this.bot.on('chat', bump);

        const start = Date.now();
        try {
            while (Date.now() - last < quietMs && Date.now() - start < maxMs) {
                await this.wait(150);
            }
        } finally {
            this.bot.off('text', bump);
            this.bot.off('message', bump);
            this.bot.off('chat', bump);
        }
    }

    /** Keep clicking through dialogue until a message matches, then stop. */
    async through(pattern: RegExp, timeoutMs = 25000): Promise<string> {
        return this.expect(pattern, timeoutMs);
    }

    setAutoContinue(on: boolean): void {
        this.autoContinue = on;
    }
}
