// GENERATED from ibought-app/utils/commentFilter.ts by scripts/sync-lib.js. Do not edit.
// Refuses comments with slurs or strong abuse before they are posted
// (App Review 1.2: apps with user comments filter objectionable material).
// Friends-only threads, so this is a floor, not moderation: Report and Block
// are on every comment and person. Whole words, any case, common letter swaps.
// The web app has the same list (ibought-site src/app.js).
const ROOTS = [
    'fag', 'faggot', 'nigger', 'nigga', 'kike', 'spic', 'chink', 'gook', 'wetback', 'tranny', 'retard', 'retarded',
    'cunt', 'whore', 'slut', 'motherfucker', 'kys',
];
const SWAPS = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', $: 's', '!': 'i' };
function normalize(text) {
    return text
        .toLowerCase()
        .split('')
        .map((c) => SWAPS[c] ?? c)
        .join('');
}
const RE = new RegExp(`(^|[^a-z])(${ROOTS.join('|')})(s|es|z)?(?![a-z])`);
/** True when the comment should not be posted. */
export function commentBlocked(text) {
    return RE.test(normalize(text)) || /kill\s+yourself/.test(normalize(text));
}
