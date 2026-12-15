// GENERATED from ibought-app/utils/orderFile.ts by scripts/sync-lib.js. Do not edit.
// Reads what Amazon's "Request Your Data" sends: the whole .zip, or the order
// CSV taken out of it. Since 1.3.7 (Dan 2026-12-15) this is the ONLY Amazon
// import: the in-app Amazon sign-in is gone because Amazon's Associates rules
// bar apps from showing Amazon pages in a web view. Pure: runs under Node in
// the parser test.
import { strFromU8, unzipSync } from 'fflate';
import { parseOrderHistoryCsv } from './csv.js';
const NOT_ORDERS = 'That file has no Amazon order history in it. Use the file from Amazon’s “Your Orders” data request (a .zip, or Retail.OrderHistory.1.csv inside it).';
/** Zip files start with "PK\x03\x04". */
export function isZip(bytes) {
    return bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = (() => {
    const t = new Uint8Array(256).fill(255);
    for (let i = 0; i < B64.length; i++)
        t[B64.charCodeAt(i)] = i;
    return t;
})();
/** Base64 to bytes, without relying on atob (not on every JS engine we run in). */
export function base64ToBytes(b64) {
    const clean = b64.replace(/[^A-Za-z0-9+/]/g, '');
    const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
    let o = 0;
    for (let i = 0; i < clean.length; i += 4) {
        const a = LOOKUP[clean.charCodeAt(i)];
        const b = LOOKUP[clean.charCodeAt(i + 1)];
        const c = i + 2 < clean.length ? LOOKUP[clean.charCodeAt(i + 2)] : 0;
        const d = i + 3 < clean.length ? LOOKUP[clean.charCodeAt(i + 3)] : 0;
        const n = (a << 18) | (b << 12) | (c << 6) | d;
        if (o < out.length)
            out[o++] = (n >> 16) & 255;
        if (o < out.length)
            out[o++] = (n >> 8) & 255;
        if (o < out.length)
            out[o++] = n & 255;
    }
    return out;
}
/** Order files first: Amazon has named it Retail.OrderHistory.1.csv and, in
 *  newer exports, "Order History.csv". Any other CSV is tried after them. */
function rank(name) {
    const base = name.split('/').pop() || name;
    if (/^retail\.orderhistory\.1\.csv$/i.test(base))
        return 0;
    if (/order.?history/i.test(base))
        return 1;
    return 2;
}
/** Bytes of a picked file (zip or csv) to the purchases in it. */
export function readOrderFile(bytes) {
    if (!isZip(bytes)) {
        const res = parseOrderHistoryCsv(strFromU8(bytes));
        return res.error ? { items: [], error: NOT_ORDERS } : res;
    }
    let files;
    try {
        // Only CSVs are unpacked; an export holds many other (large) files.
        files = unzipSync(bytes, { filter: (f) => /\.csv$/i.test(f.name) && !/(^|\/)__MACOSX\//.test(f.name) });
    }
    catch {
        return { items: [], error: 'Could not open that .zip file. Try downloading it from Amazon’s email again.' };
    }
    const names = Object.keys(files).sort((x, y) => rank(x) - rank(y));
    for (const name of names) {
        const res = parseOrderHistoryCsv(strFromU8(files[name]));
        if (!res.error && res.items.length)
            return res;
    }
    return { items: [], error: NOT_ORDERS };
}
