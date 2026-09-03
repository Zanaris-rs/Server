import fs from 'fs';
import path from 'path';

// Keeps src/ServerProt.ts in step with the engine, so the bot can skip packets it does not
// care about without losing sync with the stream.
//
// Two classes contribute. ServerGameProt is the main protocol; ServerGameZoneProt holds the
// zone sub-packets that follow an UPDATE_ZONE_*_FOLLOWS header, and they occupy the same
// numeric space (LOC_ADD_CHANGE is 90). Missing them desyncs the reader the first time a loc
// or obj changes near the player.
const sources: { file: string; cls: string }[] = [
    { file: '../engine/src/network/game/server/ServerGameProt.ts', cls: 'ServerGameProt' },
    { file: '../engine/src/network/game/server/ServerGameZoneProt.ts', cls: 'ServerGameZoneProt' }
];

const rows = new Map<number, { name: string; length: number }>();

for (const { file, cls } of sources) {
    const src = fs.readFileSync(path.resolve(file), 'utf8');
    const re = new RegExp(`static readonly (\\w+)\\s*=\\s*new ${cls}\\((\\d+),\\s*(-?\\d+)\\)`, 'g');

    for (const m of src.matchAll(re)) {
        const id = parseInt(m[2], 10);
        const existing = rows.get(id);

        if (existing && existing.name !== m[1]) {
            throw new Error(`opcode ${id} is claimed by both ${existing.name} and ${m[1]} - the bot cannot disambiguate them without tracking zone context`);
        }

        rows.set(id, { name: m[1], length: parseInt(m[3], 10) });
    }
}

const body = Array.from(rows.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([id, r]) => `    ${id}: { name: '${r.name}', length: ${r.length} },`)
    .join('\n');

fs.writeFileSync(
    path.resolve('src/ServerProt.ts'),
    `// GENERATED from the engine's ServerGameProt and ServerGameZoneProt - do not edit by hand.\n` +
        `// Regenerate with: npm run gen:prot\n\n` +
        `export type ProtInfo = { name: string; length: number };\n\n` +
        `export const SERVER_PROT: Record<number, ProtInfo> = {\n${body}\n};\n`
);

console.log(`wrote ${rows.size} server prots to src/ServerProt.ts`);
