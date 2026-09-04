import path from 'path';

import { Bot } from './Bot.js';
import { Proxy } from './proxy/Proxy.js';
import { ProxyActor } from './proxy/ProxyActor.js';
import { WebProxy } from './proxy/Web.js';
import { GuiServer } from './gui/GuiServer.js';
import { Session } from './Session.js';
import { runeMysteries } from './scenarios/RuneMysteries.js';

const SCENARIOS: Record<string, (s: Session) => Promise<void>> = {
    rune_mysteries: runeMysteries
};

function arg(name: string, fallback: string): string {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : process.argv[i + 1];
}

const name = arg('scenario', 'rune_mysteries');
const scenario = SCENARIOS[name];

if (!scenario) {
    console.error(`unknown scenario "${name}". known: ${Object.keys(SCENARIOS).join(', ')}`);
    process.exit(1);
}

const attach = process.argv.includes('--attach');

if (attach) {
    // Drive the character someone is actually watching. The proxy terminates both ends of the
    // game socket and re-masks every opcode, so injecting on its own keystream never disturbs
    // the client's - which is what makes this safe to do to a live session.
    const proxy = new Proxy({
        listenPort: parseInt(arg('listen', '43600'), 10),
        serverHost: arg('host', '127.0.0.1'),
        serverPort: parseInt(arg('port', '43594'), 10),
        keyPath: path.resolve('../engine/data/config/private.pem'),
        verbose: process.argv.includes('--verbose')
    });

    await proxy.listen();

    const web = new WebProxy(
        {
            port: parseInt(arg('web-port', '8899'), 10),
            upstreamHost: arg('host', '127.0.0.1'),
            upstreamWebPort: parseInt(arg('upstream-web', '8888'), 10),
            upstreamGamePort: parseInt(arg('port', '43594'), 10),
            verbose: false
        },
        proxy
    );
    const webPort = await web.listen();

    console.log(`\nOpen http://localhost:${webPort}/rs2.cgi and log in.`);
    console.log('The scenario starts once you are in game.\n');

    const username: string = await new Promise(resolve => {
        proxy.once('session', ({ username }: { username: string }) => resolve(username));
    });
    console.log(`attached to "${username}" - starting in 5s, watch your character\n`);

    const actor = new ProxyActor(proxy);
    await new Promise(r => setTimeout(r, 5000));

    const session = new Session(actor, path.resolve('../content'));
    const t0 = Date.now();

    try {
        await scenario(session);
        console.log(`\n✓ ${name} passed in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        process.exit(0);
    } catch (err) {
        console.error(`\n✗ ${name} FAILED after ${((Date.now() - t0) / 1000).toFixed(1)}s`);
        console.error(`  ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}

const bot = new Bot({
    host: arg('host', '127.0.0.1'),
    port: parseInt(arg('port', '43594'), 10),
    username: arg('user', `q${Math.floor(Math.random() * 9000 + 1000)}`),
    password: 'x',
    revision: 289,
    publicKeyPath: path.resolve('../engine/data/config/private.pem'),
    crcUrl: `${arg('web', 'http://127.0.0.1:8888')}/crc0`,
    verbose: process.argv.includes('--verbose'),
    tracePackets: process.argv.includes('--trace')
});

if (process.argv.includes('--show-chat')) {
    bot.on('chat', ({ component }: { component: number }) => console.log(`  \u001b[35m<chat ${component}>\u001b[0m`));
    bot.on('message', (t: string) => console.log(`  \u001b[33m<msg> ${t}\u001b[0m`));
}

if (process.argv.includes('--show-dialogue')) {
    bot.on('text', ({ component, text }: { component: number; text: string }) => {
        if (text.trim()) {
            console.log(`  \u001b[90m[${component}] ${text.replace(/<[^>]*>/g, '')}\u001b[0m`);
        }
    });
}

if (process.argv.includes('--quiet')) {
    // scenarios assert on messages, so silence the raw feed unless asked for
    bot.on('message', () => {});
}

const started = Date.now();
let ui: GuiServer | null = null;

try {
    if (process.argv.includes('--gui')) {
        ui = new GuiServer(bot);
        const port = await ui.listen(parseInt(arg('gui-port', '4004'), 10));
        console.log(`watch at http://localhost:${port}  (starting in 6s)`);
    }

    await bot.connect();

    if (ui) {
        // give you time to open the page before the quest starts
        await new Promise(r => setTimeout(r, 6000));
    }
    const session = new Session(bot, path.resolve('../content'));
    await session.wait(1500); // let the login burst settle

    await scenario(session);

    console.log(`\n✓ ${name} passed in ${((Date.now() - started) / 1000).toFixed(1)}s`);

    if (ui) {
        console.log('leaving the page up for 20s so you can read the log');
        await session.wait(20000);
        ui.close();
    }

    bot.logout();
    await session.wait(600);
    bot.close();
    process.exit(0);
} catch (err) {
    console.error(`\n✗ ${name} FAILED after ${((Date.now() - started) / 1000).toFixed(1)}s`);
    console.error(`  ${err instanceof Error ? err.message : String(err)}`);
    bot.logout();
    setTimeout(() => {
        bot.close();
        process.exit(1);
    }, 600);
}
