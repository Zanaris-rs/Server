import path from 'path';

import Packet from '../Packet.js';
import { Proxy } from './Proxy.js';
import { WebProxy } from './Web.js';

function arg(name: string, fallback: string): string {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? fallback : process.argv[i + 1];
}

const proxy = new Proxy({
    listenPort: parseInt(arg('listen', '43600'), 10),
    serverHost: arg('host', '127.0.0.1'),
    serverPort: parseInt(arg('port', '43594'), 10),
    keyPath: arg('key', path.resolve('../engine/data/config/private.pem')),
    verbose: true
});

let clientPackets = 0;
let serverPackets = 0;
proxy.on('client', () => clientPackets++);
proxy.on('server', () => serverPackets++);
proxy.on('session', ({ username }: { username: string }) => {
    console.error(`[proxy] relaying for ${username}`);

    const inject = process.argv.indexOf('--inject');
    if (inject !== -1) {
        // prove the proxy can act on the session's behalf without disturbing the client's own
        // keystream: this consumes only the proxy->server stream
        setTimeout(() => {
            const command = process.argv[inject + 1];
            const payload = new Packet(128);
            payload.pjstr(command);
            proxy.inject?.(34, payload.slice()); // CLIENT_CHEAT
            console.error(`[proxy] injected ::${command}`);
        }, 2000);
    }
});
proxy.on('injected', (i: { name: string }) => console.error(`[proxy] -> ${i.name}`));
proxy.on('closed', () => console.error(`[proxy] closed - relayed ${clientPackets} client / ${serverPackets} server packets`));

const port = await proxy.listen();
console.error(`[proxy] game socket on ${port} -> ${arg('host', '127.0.0.1')}:${arg('port', '43594')}`);

if (!process.argv.includes('--no-web')) {
    const web = new WebProxy(
        {
            port: parseInt(arg('web-port', '8899'), 10),
            upstreamHost: arg('host', '127.0.0.1'),
            upstreamWebPort: parseInt(arg('upstream-web', '8888'), 10),
            upstreamGamePort: parseInt(arg('port', '43594'), 10),
            verbose: true
        },
        proxy
    );

    const webPort = await web.listen();
    console.error(`[proxy] watch the client at http://localhost:${webPort}/rs2.cgi`);
}
