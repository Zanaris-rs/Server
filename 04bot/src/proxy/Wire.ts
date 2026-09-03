import net from 'net';
import type { WebSocket } from 'ws';

/**
 * A byte pipe to the client. The real client speaks WebSocket, the headless bot speaks TCP,
 * and the proxy does not care which - it only moves framed bytes.
 *
 * Chunks are queued from the moment the wire exists and replayed when a reader attaches, so
 * nothing is lost while we work out what kind of socket this is. The client's first byte is
 * what classifies it (14 game, 15 on-demand cache), and it is also part of the stream.
 */
export interface Wire {
    write(data: Uint8Array): void;
    onData(cb: (chunk: Buffer) => void): void;
    onClose(cb: () => void): void;
    close(): void;
    /** Resolves with the first byte seen, without consuming it. */
    firstByte(): Promise<number>;
}

function buffered(
    send: (data: Uint8Array) => void,
    close: () => void,
    attach: (onChunk: (chunk: Buffer) => void, onEnd: () => void) => void
): Wire {
    const queue: Buffer[] = [];
    let reader: ((chunk: Buffer) => void) | null = null;
    let closed = false;
    const closers: (() => void)[] = [];
    let resolveFirst: ((b: number) => void) | null = null;
    const first = new Promise<number>(resolve => (resolveFirst = resolve));

    attach(
        chunk => {
            if (chunk.length && resolveFirst) {
                resolveFirst(chunk[0]);
                resolveFirst = null;
            }
            if (reader) {
                reader(chunk);
            } else {
                queue.push(chunk);
            }
        },
        () => {
            closed = true;
            for (const cb of closers) {
                cb();
            }
        }
    );

    return {
        write: send,
        onData(cb) {
            reader = cb;
            while (queue.length) {
                cb(queue.shift()!);
            }
        },
        onClose(cb) {
            closers.push(cb);
            if (closed) {
                cb();
            }
        },
        close,
        firstByte: () => first
    };
}

export function tcpWire(socket: net.Socket): Wire {
    return buffered(
        data => socket.write(data),
        () => socket.destroy(),
        (onChunk, onEnd) => {
            socket.on('data', onChunk);
            socket.on('close', onEnd);
            socket.on('error', onEnd);
        }
    );
}

export function wsWire(ws: WebSocket): Wire {
    return buffered(
        data => {
            if (ws.readyState === ws.OPEN) {
                ws.send(data);
            }
        },
        () => ws.close(),
        (onChunk, onEnd) => {
            ws.on('message', (data: Buffer) => onChunk(Buffer.from(data)));
            ws.on('close', onEnd);
            ws.on('error', onEnd);
        }
    );
}
