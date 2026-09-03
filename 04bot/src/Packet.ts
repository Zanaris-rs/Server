/** Minimal growable buffer speaking the RS2 packet conventions. */
export default class Packet {
    data: Uint8Array;
    pos: number = 0;

    constructor(size: number | Uint8Array = 1024) {
        this.data = typeof size === 'number' ? new Uint8Array(size) : size;
    }

    private ensure(n: number): void {
        if (this.pos + n <= this.data.length) {
            return;
        }

        const grown = new Uint8Array(Math.max(this.data.length * 2, this.pos + n));
        grown.set(this.data);
        this.data = grown;
    }

    get length(): number {
        return this.pos;
    }

    slice(): Uint8Array {
        return this.data.subarray(0, this.pos);
    }

    p1(v: number): void {
        this.ensure(1);
        this.data[this.pos++] = v & 0xff;
    }

    p2(v: number): void {
        this.ensure(2);
        this.data[this.pos++] = (v >> 8) & 0xff;
        this.data[this.pos++] = v & 0xff;
    }

    p4(v: number): void {
        this.ensure(4);
        this.data[this.pos++] = (v >> 24) & 0xff;
        this.data[this.pos++] = (v >> 16) & 0xff;
        this.data[this.pos++] = (v >> 8) & 0xff;
        this.data[this.pos++] = v & 0xff;
    }

    /** RS strings are terminated by a newline, not a NUL. */
    pjstr(str: string): void {
        for (let i = 0; i < str.length; i++) {
            this.p1(str.charCodeAt(i));
        }
        this.p1(10);
    }

    pdata(src: Uint8Array): void {
        this.ensure(src.length);
        this.data.set(src, this.pos);
        this.pos += src.length;
    }

    g1(): number {
        return this.data[this.pos++];
    }

    g2(): number {
        return (this.data[this.pos++] << 8) | this.data[this.pos++];
    }

    g4(): number {
        return ((this.data[this.pos++] << 24) | (this.data[this.pos++] << 16) | (this.data[this.pos++] << 8) | this.data[this.pos++]) >>> 0;
    }

    gjstr(): string {
        let str = '';
        let b: number;
        while ((b = this.data[this.pos++]) !== 10) {
            if (this.pos > this.data.length) {
                break;
            }
            str += String.fromCharCode(b);
        }
        return str;
    }

    gdata(len: number): Uint8Array {
        const out = this.data.subarray(this.pos, this.pos + len);
        this.pos += len;
        return out;
    }
}
