import path from 'path';

import { parseCommand } from './Actions.js';
import { Bot } from './Bot.js';
import { GuiServer } from './gui/GuiServer.js';

function arg(name: string, fallback?: string): string | undefined {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : process.argv[i + 1];
}

function args(name: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < process.argv.length; i++) {
        if (process.argv[i] === `--${name}`) {
            out.push(process.argv[i + 1]);
        }
    }
    return out;
}

const commands = args('cmd');
const gui = process.argv.includes('--gui');

if (process.argv.includes('--help') || (commands.length === 0 && !gui)) {
    console.log(`04bot - log in to the local server, run commands, and watch what the server reports back.

  npx tsx src/index.ts --gui
  npx tsx src/index.ts --cmd "~loc ghost_chest_closed"
  npx tsx src/index.ts --gui --user watcher --cmd "give dragon_scimitar 1"

  --gui             open a watch page: live messages, a world view, and a command box.
                    Stays connected until you stop it with ctrl+c.
  --gui-port <n>    port for that page, default 4004
  --cmd <command>   an action or a :: command, repeatable and run in order:
                      walk <x> <z> [run]        oploc <x> <z> <locId> [op]
                      opobj <x> <z> <objId>     opnpc <slot> [op]
                      opheld <obj> <slot> <com> button <component>
                      continue <component>      anything else is a :: command
  --user <name>     default "bot"
  --pass <pw>       default "x"
  --host <host>     default 127.0.0.1
  --port <port>     default 43594
  --ws              connect over WebSocket (use with the web proxy's port)
  --web <url>       base web url for the cache CRCs, default http://127.0.0.1:8888
  --key <path>      RSA key PEM, default ../engine/data/config/private.pem
                    (public.pem is unusable: its modulus and exponent are transposed)
  --delay <ms>      wait between commands, default 1200
  --settle <ms>     wait after the last command before quitting, default 2500
  --dump-world      print the tracked world entities before quitting
  --dump-npcs       print the visible npcs and their slots
  --trace           print every server packet to stderr
  --verbose         log connection details to stderr

Requires the server to be running with node.production = false, since :: commands
are gated on that. Keep the username and password short: the dev RSA key is small
and the whole login block must fit inside it.`);
    process.exit(commands.length === 0 && !gui ? 1 : 0);
}

const bot = new Bot({
    host: arg('host', '127.0.0.1')!,
    port: parseInt(arg('port', '43594')!, 10),
    username: arg('user', 'bot')!,
    password: arg('pass', 'x')!,
    revision: parseInt(arg('rev', '289')!, 10),
    publicKeyPath: arg('key', path.resolve('../engine/data/config/private.pem'))!,
    crcUrl: `${arg('web', 'http://127.0.0.1:8888')}/crc0`,
    verbose: process.argv.includes('--verbose'),
    tracePackets: process.argv.includes('--trace'),
    ws: process.argv.includes('--ws')
});

const delay = parseInt(arg('delay', '1200')!, 10);
const settle = parseInt(arg('settle', '2500')!, 10);
let ui: GuiServer | null = null;

function shutdown(code: number): never {
    ui?.close();
    bot.close();
    process.exit(code);
}

try {
    if (gui) {
        ui = new GuiServer(bot);
        const port = await ui.listen(parseInt(arg('gui-port', '4004')!, 10));
        console.log(`04bot watch page: http://localhost:${port}`);
    }

    await bot.connect();

    for (const command of commands) {
        await bot.wait(delay);
        bot.act(parseCommand(command));
    }

    if (gui) {
        console.log('connected - type commands in the page, ctrl+c to stop');
        process.on('SIGINT', () => {
            bot.logout();
            setTimeout(() => shutdown(0), 600);
        });
        await new Promise(() => {}); // stay connected until interrupted
    }

    await bot.wait(settle);

    if (process.argv.includes('--dump-npcs')) {
        console.log(`npcs visible: ${bot.npcs.byNid.size}${bot.npcs.desynced ? ' (DESYNCED)' : ''}`);
        for (const n of Array.from(bot.npcs.byNid.values()).slice(0, 40)) {
            console.log(`  nid=${n.nid} type=${n.ntype} at +${n.dx},+${n.dz}`);
        }
    }

    if (process.argv.includes('--dump-world')) {
        const w = bot.world;
        console.log(`world: origin ${w.originX},${w.originZ}  zone ${w.playerZoneX},${w.playerZoneZ}  entities ${w.entities.size}`);
        for (const e of w.entities.values()) {
            console.log(`  ${e.kind} type=${e.type} at ${e.x},${e.z}`);
        }
    }

    bot.logout();
    await bot.wait(600);
    shutdown(0);
} catch (err) {
    console.error(`04bot: ${err instanceof Error ? err.message : String(err)}`);
    shutdown(1);
}
