import path from 'path';

import { Bot } from './Bot.js';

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

if (process.argv.includes('--help') || commands.length === 0) {
    console.log(`04bot - log in to the local server and run commands, printing the game messages it sends back.

  npx tsx src/index.ts --cmd "~chestdiag"
  npx tsx src/index.ts --user matt --cmd "give dragon_scimitar 1" --cmd "~chestdiag"

  --cmd <command>   a :: command WITHOUT the leading "::" (repeatable, run in order)
  --user <name>     default "bot"
  --pass <pw>       default "x"
  --host <host>     default 127.0.0.1
  --port <port>     default 43594
  --web <url>       base web url for the cache CRCs, default http://127.0.0.1:8888
  --key <path>      RSA key PEM, default ../engine/data/config/private.pem
                    (public.pem is unusable: its modulus and exponent are transposed)
  --delay <ms>      wait between commands, default 1200
  --settle <ms>     wait after the last command before quitting, default 2500
  --verbose         log connection details to stderr

Requires the server to be running with node.production = false, since :: commands
are gated on that. Keep the username and password short: the dev RSA key is small
and the whole login block must fit inside it.`);
    process.exit(commands.length === 0 ? 1 : 0);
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
    tracePackets: process.argv.includes('--trace')
});

const delay = parseInt(arg('delay', '1200')!, 10);
const settle = parseInt(arg('settle', '2500')!, 10);

try {
    await bot.connect();

    for (const command of commands) {
        await bot.wait(delay);
        bot.cheat(command);
    }

    await bot.wait(settle);
    bot.logout();
    await bot.wait(600);
    bot.close();
    process.exit(0);
} catch (err) {
    console.error(`04bot: ${err instanceof Error ? err.message : String(err)}`);
    bot.close();
    process.exit(1);
}
