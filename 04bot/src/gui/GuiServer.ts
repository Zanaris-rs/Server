import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';

import { parseCommand } from '../Actions.js';
import { Bot } from '../Bot.js';
import { Entity } from '../WorldState.js';

const here = path.dirname(fileURLToPath(import.meta.url));

type Client = http.ServerResponse;

/**
 * Serves the watch page and streams the bot's view of the world to it.
 *
 * Server-sent events rather than a websocket, so the bot needs no dependencies: the browser
 * gets a one-way event stream and posts commands back to /cmd.
 */
export class GuiServer {
    private readonly bot: Bot;
    private readonly clients = new Set<Client>();
    private server: http.Server | null = null;

    constructor(bot: Bot) {
        this.bot = bot;

        bot.on('message', (text: string) => this.broadcast('message', { text }));
        // npc and player dialogue is interface text, not MESSAGE_GAME - without this the page
        // shows none of a conversation, which is most of what a quest scenario does
        bot.on('text', ({ text }: { text: string }) => {
            if (text.trim()) {
                this.broadcast('message', { text: `  ${text.replace(/<[^>]*>/g, '')}` });
            }
        });
        bot.on('status', (status: unknown) => this.broadcast('status', status));
        bot.on('world', () => this.broadcast('world', this.snapshot()));
    }

    private snapshot(): { originX: number; originZ: number; playerZoneX: number; playerZoneZ: number; entities: Entity[] } {
        const w = this.bot.world;
        return {
            originX: w.originX,
            originZ: w.originZ,
            playerZoneX: w.playerZoneX,
            playerZoneZ: w.playerZoneZ,
            entities: Array.from(w.entities.values())
        };
    }

    private broadcast(event: string, data: unknown): void {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const client of this.clients) {
            client.write(frame);
        }
    }

    listen(port: number): Promise<number> {
        this.server = http.createServer((req, res) => {
            const url = req.url ?? '/';

            if (url === '/' || url.startsWith('/?')) {
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                res.end(fs.readFileSync(path.join(here, 'index.html')));
                return;
            }

            if (url === '/events') {
                res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive'
                });
                res.write('\n');
                this.clients.add(res);

                // hand the newcomer the current picture rather than making it wait for a change
                res.write(`event: world\ndata: ${JSON.stringify(this.snapshot())}\n\n`);
                for (const text of this.bot.messages.slice(-200)) {
                    res.write(`event: message\ndata: ${JSON.stringify({ text })}\n\n`);
                }

                req.on('close', () => this.clients.delete(res));
                return;
            }

            if (url === '/cmd' && req.method === 'POST') {
                let body = '';
                req.on('data', chunk => (body += chunk));
                req.on('end', () => {
                    const command = (JSON.parse(body || '{}').command ?? '').trim();
                    if (command) {
                        try {
                            this.bot.act(parseCommand(command));
                            this.broadcast('sent', { command });
                        } catch (err) {
                            this.broadcast('message', { text: `error: ${err instanceof Error ? err.message : String(err)}` });
                        }
                    }
                    res.writeHead(204).end();
                });
                return;
            }

            res.writeHead(404).end();
        });

        return new Promise(resolve => {
            this.server!.listen(port, () => resolve(port));
        });
    }

    close(): void {
        for (const client of this.clients) {
            client.end();
        }
        this.server?.close();
    }
}
