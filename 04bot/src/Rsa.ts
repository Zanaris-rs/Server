import crypto from 'crypto';
import fs from 'fs';

/**
 * Raw (textbook) RSA, which is what the RS2 login block uses - no padding.
 *
 * The server decrypts with forge's BigInteger, which reads a byte array as *signed*
 * two's complement, so the ciphertext must be encoded the way BigInteger.toByteArray()
 * would: minimal big-endian, with a leading 0x00 when the top bit would otherwise make
 * it negative.
 */
export class Rsa {
    private readonly n: bigint;
    private readonly e: bigint;

    constructor(pem: string) {
        // Accepts either PEM. Note the checked-in engine/data/config/public.pem has its modulus
        // and exponent transposed (n is 32 bytes, e is 64) and cannot be used - the private key
        // is authoritative, and only its public halves (n, e) are read here.
        const key = pem.includes('PRIVATE KEY') ? crypto.createPrivateKey(pem) : crypto.createPublicKey(pem);
        const jwk = key.export({ format: 'jwk' }) as { n: string; e: string };
        this.n = BigInt('0x' + Buffer.from(jwk.n, 'base64url').toString('hex'));
        this.e = BigInt('0x' + Buffer.from(jwk.e, 'base64url').toString('hex'));

        if (this.e >= this.n) {
            throw new Error('RSA key has its exponent larger than its modulus, so it is transposed and unusable - point --key at engine/data/config/private.pem');
        }
    }

    static fromFile(path: string): Rsa {
        return new Rsa(fs.readFileSync(path, 'utf8'));
    }

    /** Largest plaintext this key can carry, in bytes. */
    get maxPlaintextBytes(): number {
        return Math.ceil(this.n.toString(16).length / 2) - 1;
    }

    encrypt(plain: Uint8Array): Uint8Array {
        let m = 0n;
        for (const b of plain) {
            m = (m << 8n) | BigInt(b);
        }

        if (m >= this.n) {
            throw new Error(`login block (${plain.length} bytes) is too large for this ${this.maxPlaintextBytes + 1}-byte RSA key - use a shorter username/password`);
        }

        let c = modPow(m, this.e, this.n);

        const bytes: number[] = [];
        while (c > 0n) {
            bytes.unshift(Number(c & 0xffn));
            c >>= 8n;
        }
        if (bytes.length === 0) {
            bytes.push(0);
        }
        // match BigInteger.toByteArray(): keep the value positive when re-read as signed
        if (bytes[0] & 0x80) {
            bytes.unshift(0);
        }

        return Uint8Array.from(bytes);
    }
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
    let result = 1n;
    base %= mod;
    while (exp > 0n) {
        if (exp & 1n) {
            result = (result * base) % mod;
        }
        base = (base * base) % mod;
        exp >>= 1n;
    }
    return result;
}
