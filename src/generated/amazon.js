// GENERATED from ibought-app/utils/amazon.ts by scripts/sync-lib.js. Do not edit.
// Pure helpers for Amazon links, dates and images. No React Native imports:
// scripts/test-parsers.js runs this file under Node.
const ASIN_IN_URL = /\/(?:dp|gp\/product|gp\/aw\/d|product)\/([A-Z0-9]{10})(?:[/?#]|$)/i;
export function asinFromUrl(url) {
    const m = url.match(ASIN_IN_URL);
    return m ? m[1].toUpperCase() : null;
}
/** First http(s) link in a blob of pasted or shared text. */
export function firstUrl(text) {
    const m = text.match(/https?:\/\/[^\s]+/i);
    return m ? m[0].replace(/[).,]+$/, '') : null;
}
/** The product on Amazon, for the user's OWN viewing. Never carries a tag. */
export function productUrlFor(asin) {
    return `https://www.amazon.com/dp/${asin}`;
}
/**
 * THE one place the outgoing link is built: our recommendation page,
 * go.ibought.online/r/<ASIN>/<name-with-hyphens>/<imageId>[#<shareKey>].
 * The product sits in the PATH so link previews (Messages) can show its photo:
 * ibought-app/share-server serves the ibought.online/r/ page with the photo as
 * og:image. Any affiliate tag lives in that page, never in the app. The image
 * id is optional; the sharer's key (signed-in users only, so the page can
 * count that a friend opened it) stays after "#", so it never reaches a server.
 * Optional `?by=<first name>` puts the sharer's name in the preview title.
 * Old ibought.online/r/#<ASIN>/... links keep working.
 */
export function shareUrlFor(asin, title, image, shareKey, by) {
    const slug = shortTitle(title)
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
    const imageId = amazonImageId(image);
    const key = shareKey && /^[a-z0-9]{10}$/.test(shareKey) ? shareKey : null;
    const path = [asin, slug || '-', ...(imageId ? [imageId] : [])].join('/');
    const name = cleanFirstName(by);
    const query = name ? `?by=${encodeURIComponent(name)}` : '';
    return `https://go.ibought.online/r/${path}${query}${key ? `#${key}` : ''}`;
}
/**
 * The sharer's first name for "Dan bought this and recommends it" (link
 * preview and page). Letters, spaces, . ' - only, 20 characters, first word
 * kept when the whole name is too long. Null when nothing usable is left.
 * The page and share-server apply the same rule.
 */
export function cleanFirstName(raw) {
    if (!raw)
        return null;
    let s = raw.replace(/[^A-Za-z .'-]/g, '').replace(/\s+/g, ' ').trim();
    if (s.length > 20)
        s = s.split(' ')[0].slice(0, 20);
    return /^[A-Za-z][A-Za-z .'-]{0,19}$/.test(s) ? s : null;
}
/** "https://m.media-amazon.com/images/I/71abc._SL500_.jpg" → "71abc". */
export function amazonImageId(url) {
    if (!url)
        return null;
    // Amazon serves the same pictures from two hosts, and writes "+" as "%2B".
    // Matched on the path alone: the page rebuilds the address on Amazon's
    // image host itself, so the original host does not matter.
    const m = url.match(/\/images\/I\/([A-Za-z0-9+_%-]{6,30})(?:\.|$)/);
    if (!m)
        return null;
    const id = m[1].replace(/%2B/gi, '+');
    return /^[A-Za-z0-9+_-]{6,24}$/.test(id) ? id : null;
}
const MONTHS = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december',
];
/** "November 3, 2026" or an ISO timestamp → "2026-11-03". Null when unreadable. */
export function toIsoDate(raw) {
    if (!raw)
        return null;
    const s = raw.trim();
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso)
        return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (us)
        return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
    const long = s.match(/([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/);
    if (long) {
        const m = MONTHS.indexOf(long[1].toLowerCase());
        if (m >= 0)
            return `${long[3]}-${String(m + 1).padStart(2, '0')}-${long[2].padStart(2, '0')}`;
    }
    return null;
}
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function prettyDate(iso) {
    if (!iso)
        return '';
    const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m)
        return '';
    return `${SHORT_MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
}
/** Amazon thumbnails carry a size token (._SS142_.); ask for a larger one. */
export function largerImage(url) {
    if (!url)
        return null;
    if (!/media-amazon\.com|ssl-images-amazon\.com/.test(url))
        return url;
    return url.replace(/\._[A-Za-z0-9_,]+_\./, '._SL500_.');
}
/**
 * Amazon titles are stuffed with keywords. For the message a friend reads, keep
 * the part before the first separator: "8 in 1 Smart Fried Egg Cooker, Egg
 * Maker, Nonstick, ..." becomes "8 in 1 Smart Fried Egg Cooker".
 */
/**
 * The product name without Amazon's own name, for text that leaves the phone in
 * a message (share text and the link's name slug). Amazon's trademark rules
 * bar its marks in SMS (Trademark Guidelines 3(iv)); "Amazon Basics Desk Lamp"
 * goes out as "Basics Desk Lamp". Never used for what the app shows the owner.
 */
export function withoutAmazonName(title) {
    const t = title
        .replace(/\bamazon(?:\.com)?(?:['’]s)?\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[\s\-–—|,:;.]+/, '')
        .trim();
    return t || 'Something I bought';
}
export function shortTitle(title) {
    const t = title.replace(/\s+/g, ' ').trim();
    if (t.length <= 60)
        return t;
    let cut = -1;
    for (const sep of [' | ', ' , ', ', ', ' - ', ' – ', ' — ', ' (', ': ']) {
        const i = t.indexOf(sep);
        if (i >= 15 && (cut < 0 || i < cut))
            cut = i;
    }
    if (cut > 0 && cut <= 80)
        return t.slice(0, cut).trim();
    const head = t.slice(0, 60);
    const space = head.lastIndexOf(' ');
    return (space > 30 ? head.slice(0, space) : head).trim() + '…';
}
