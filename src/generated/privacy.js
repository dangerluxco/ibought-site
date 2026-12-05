// GENERATED from ibought-app/utils/privacy.ts by scripts/sync-lib.js. Do not edit.
export const SHELF_OFF = { on: false, holdNew: false, since: 0 };
// Words that suggest a purchase people usually keep to themselves. Matched on
// whole words in the product name, on the phone. Erring toward hiding: a
// wrongly hidden item costs one tap to show; a wrongly shown one cannot be
// unseen.
const PRIVATE_WORDS = [
    // intimate
    'condom', 'condoms', 'lubricant', 'lube', 'personal lubricant', 'vibrator', 'vibrators', 'dildo', 'sex', 'sexual',
    'adult toy', 'adult toys', 'massager for women', 'lingerie', 'thong', 'thongs', 'g-string', 'bondage', 'fetish',
    'kink', 'kinky', 'erotic', 'nipple', 'nipples', 'intimate', 'intimacy', 'libido', 'arousal',
    // reproductive / sexual health
    'pregnancy test', 'pregnancy tests', 'ovulation', 'fertility', 'prenatal', 'contraceptive', 'emergency contraceptive',
    'morning after', 'plan b', 'erectile', 'viagra', 'sildenafil', 'tadalafil', 'testosterone', 'std test', 'hiv',
    'herpes', 'yeast infection', 'vaginal', 'vagina', 'penis', 'penile', 'menopause', 'menstrual', 'period underwear',
    'tampon', 'tampons', 'menstrual cup', 'breast pump',
    // body and medical
    'incontinence', 'adult diaper', 'adult diapers', 'bladder control', 'hemorrhoid', 'hemorrhoids', 'laxative',
    'stool softener', 'enema', 'diarrhea', 'constipation', 'anal', 'rectal', 'prostate', 'catheter', 'colostomy',
    'ostomy', 'lice', 'head lice', 'scabies', 'wart', 'warts', 'toenail fungus', 'nail fungus', 'jock itch',
    'hair loss', 'minoxidil', 'rogaine', 'finasteride', 'weight loss', 'diet pills', 'appetite suppressant',
    'body odor', 'antidepressant', 'depression', 'anxiety', 'bipolar', 'adhd', 'insulin', 'glucose meter',
    'blood glucose', 'pill organizer', 'prescription', 'urinal', 'bedpan',
    // substances and tests
    'drug test', 'drug tests', 'breathalyzer', 'nicotine', 'vape', 'vapes', 'rolling papers', 'herb grinder', 'bong',
    'cbd', 'thc', 'kratom',
    // weapons and safety
    'firearm', 'firearms', 'handgun', 'pistol', 'rifle', 'ammo', 'ammunition', 'holster', 'gun safe', 'pepper spray',
    'stun gun', 'taser',
    // money, legal, recovery
    'bankruptcy', 'divorce', 'sobriety', 'alcoholics anonymous', 'addiction', 'grief',
    // tests and kits that reveal a condition
    'dna test', 'paternity test', 'covid test',
];
const PRIVATE_RE = new RegExp(`(^|[^a-z0-9])(${PRIVATE_WORDS.map((w) => w.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&').replace(/ /g, '[\\s-]+')).join('|')})($|[^a-z0-9])`, 'i');
/** True when the product name suggests something people usually keep private. */
export function looksPrivate(title) {
    return !!title && PRIVATE_RE.test(title);
}
/** Whether friends see this item, and why (for the hint under the switch). */
export function friendsVisibility(p, s) {
    if (!s.on)
        return { visible: false, why: 'off' };
    if (p.friends === 'hide')
        return { visible: false, why: 'hidden' };
    if (p.friends === 'show')
        return { visible: true, why: 'shown' };
    if (looksPrivate(p.title))
        return { visible: false, why: 'personal' };
    if (s.holdNew && s.since && p.addedAt > s.since)
        return { visible: false, why: 'new' };
    return { visible: true, why: 'shown' };
}
/** The hint under a hidden item, by reason. */
export const WHY_HIDDEN = {
    shown: '',
    hidden: 'You hid this',
    personal: 'Hidden automatically: the name looks personal',
    new: 'New since you turned sharing on: hidden until you show it',
    off: 'Sharing with friends is off',
};
export function shelfItem(p) {
    const dated = p.orderDate && /^\d{4}-\d{2}-\d{2}$/.test(p.orderDate) ? Date.parse(`${p.orderDate}T12:00:00Z`) : NaN;
    const image = typeof p.image === 'string' && /^https:\/\/[^\s"'<>]{1,490}$/.test(p.image) ? p.image : null;
    return {
        title: (p.title || '').slice(0, 300),
        image,
        date: p.orderDate && /^\d{4}-\d{2}-\d{2}$/.test(p.orderDate) ? p.orderDate : null,
        asin: p.asin && /^[A-Z0-9]{10}$/.test(p.asin) ? p.asin : null,
        temuId: p.temuId && /^[0-9]{6,20}$/.test(p.temuId) ? p.temuId : null,
        note: (p.note || '').slice(0, 280),
        at: Number.isFinite(dated) ? dated : p.addedAt || 0,
    };
}
/** Stable text for "did this item's shared copy change?". */
export function shelfSig(i) {
    return [i.title, i.image ?? '', i.date ?? '', i.asin ?? '', i.temuId ?? '', i.note, i.at].join('\u0001');
}
/** Document ids under shelves/{uid}/items: the list's own ids, made safe. */
export function shelfDocId(id) {
    return /^[A-Za-z0-9_-]{1,80}$/.test(id) ? id : null;
}
