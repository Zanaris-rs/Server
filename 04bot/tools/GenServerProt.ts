import fs from 'fs';
import path from 'path';

// Keeps the protocol tables in step with the engine.
//
// SERVER_PROT lets the reader skip packets it does not model without losing sync.
// CLIENT_PROT is what the re-framing proxy needs: to re-encrypt a client packet's opcode it
// must first find where that packet ends, which needs its length.
//
// Two classes feed SERVER_PROT. ServerGameZoneProt holds the zone sub-packets that follow an
// UPDATE_ZONE_*_FOLLOWS header and they share the same numeric space (LOC_ADD_CHANGE is 90).
type Row = { name: string; length: number };

function collect(sources: { file: string; cls: string }[]): Map<number, Row> {
    const rows = new Map<number, Row>();

    for (const { file, cls } of sources) {
        const src = fs.readFileSync(path.resolve(file), 'utf8');
        const re = new RegExp(`static readonly (\\w+)\\s*=\\s*new ${cls}\\((\\d+),\\s*(-?\\d+)\\)`, 'g');

        for (const m of src.matchAll(re)) {
            const id = parseInt(m[2], 10);
            const existing = rows.get(id);

            if (existing && existing.name !== m[1]) {
                throw new Error(`opcode ${id} is claimed by both ${existing.name} and ${m[1]}`);
            }

            rows.set(id, { name: m[1], length: parseInt(m[3], 10) });
        }
    }

    return rows;
}

function render(name: string, rows: Map<number, Row>): string {
    const body = Array.from(rows.entries())
        .sort((a, b) => a[0] - b[0])
        .map(([id, r]) => `    ${id}: { name: '${r.name}', length: ${r.length} },`)
        .join('\n');

    return `export const ${name}: Record<number, ProtInfo> = {\n${body}\n};\n`;
}

const server = collect([
    { file: '../engine/src/network/game/server/ServerGameProt.ts', cls: 'ServerGameProt' },
    { file: '../engine/src/network/game/server/ServerGameZoneProt.ts', cls: 'ServerGameZoneProt' }
]);

const client = collect([{ file: '../engine/src/network/game/client/ClientGameProt.ts', cls: 'ClientGameProt' }]);

fs.writeFileSync(
    path.resolve('src/ServerProt.ts'),
    `// GENERATED from the engine's protocol classes - do not edit by hand.\n` +
        `// Regenerate with: npm run gen:prot\n\n` +
        `export type ProtInfo = { name: string; length: number };\n\n` +
        `/** Server -> client, including the zone sub-packets. */\n` +
        render('SERVER_PROT', server) +
        `\n/** Client -> server. Needed to find packet boundaries when re-framing. */\n` +
        render('CLIENT_PROT', client)
);

console.log(`wrote ${server.size} server and ${client.size} client prots to src/ServerProt.ts`);
