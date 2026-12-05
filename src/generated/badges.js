// GENERATED from ibought-app/utils/badges.ts by scripts/sync-lib.js. Do not edit.
const DEFS = [
    { id: 'share-1', name: 'First share', how: 'Send your first recommendation', icon: 'paper-plane', goal: 1, stat: 'shares' },
    { id: 'share-5', name: 'On a roll', how: 'Share 5 times', icon: 'flame', goal: 5, stat: 'shares' },
    { id: 'share-25', name: 'Go-to friend', how: 'Share 25 times', icon: 'people', goal: 25, stat: 'shares' },
    { id: 'share-100', name: 'Tastemaker', how: 'Share 100 times', icon: 'trophy', goal: 100, stat: 'shares' },
    { id: 'items-10', name: 'Wide range', how: 'Share 10 different items', icon: 'color-palette', goal: 10, stat: 'itemsShared' },
    { id: 'social-1', name: 'Out loud', how: 'Share a recommendation on social media', icon: 'megaphone', goal: 1, stat: 'social' },
    { id: 'social-5', name: 'Broadcaster', how: 'Share on social media 5 times', icon: 'radio', goal: 5, stat: 'social' },
    { id: 'notes-5', name: 'Has opinions', how: 'Add a note to 5 items', icon: 'chatbubble-ellipses', goal: 5, stat: 'notes' },
    { id: 'list-100', name: 'Full shelf', how: 'Have 100 purchases in your list', icon: 'albums', goal: 100, stat: 'listSize' },
    { id: 'picks-5', name: 'Curator', how: 'Mark 5 items as picks', icon: 'star', goal: 5, stat: 'picks', needsAccount: true },
    { id: 'picks-page', name: 'Open house', how: 'Set up your My picks page', icon: 'home', goal: 1, stat: 'picksPage', needsAccount: true },
    { id: 'opens-1', name: 'Somebody looked', how: 'A friend opens one of your recommendations', icon: 'eye', goal: 1, stat: 'opens', needsAccount: true },
    { id: 'opens-10', name: 'People listen', how: 'Friends open your recommendations 10 times', icon: 'ear', goal: 10, stat: 'opens', needsAccount: true },
    { id: 'opens-50', name: 'Trusted source', how: 'Friends open your recommendations 50 times', icon: 'ribbon', goal: 50, stat: 'opens', needsAccount: true },
    { id: 'agree-1', name: 'Good call', how: 'A friend says “Good pick” or “I have one too”', icon: 'thumbs-up', goal: 1, stat: 'reactions', needsAccount: true },
    { id: 'agree-10', name: 'Crowd favorite', how: 'Friends agree with your recommendations 10 times', icon: 'heart', goal: 10, stat: 'reactions', needsAccount: true },
    { id: 'invite-1', name: 'Plus one', how: 'A friend joins with your invite', icon: 'person-add', goal: 1, stat: 'joined', needsAccount: true },
    { id: 'invite-5', name: 'Ringleader', how: '5 friends join with your invite', icon: 'people-circle', goal: 5, stat: 'joined', needsAccount: true },
];
export function computeBadges({ purchases, opens, hasPicksPage, socialShares, friendsJoined, reactions }) {
    const stats = {
        shares: purchases.reduce((n, p) => n + (p.sharedCount || 0), 0),
        itemsShared: purchases.filter((p) => p.sharedCount > 0).length,
        notes: purchases.filter((p) => (p.note || '').trim().length > 0).length,
        listSize: purchases.length,
        picks: purchases.filter((p) => p.pick).length,
        picksPage: hasPicksPage ? 1 : 0,
        opens: Object.values(opens || {}).reduce((n, v) => n + (v || 0), 0),
        social: socialShares || 0,
        joined: friendsJoined || 0,
        reactions: reactions || 0,
    };
    return DEFS.map(({ stat, needsAccount, ...d }) => {
        const progress = Math.min(stats[stat], d.goal);
        return { ...d, progress, earned: progress >= d.goal, needsAccount: !!needsAccount };
    });
}
/** The unearned badge closest to done, for the "Next:" line. */
export function nextBadge(badges) {
    const open = badges.filter((b) => !b.earned);
    if (!open.length)
        return null;
    return open.reduce((best, b) => (b.progress / b.goal > best.progress / best.goal ? b : best));
}
/** "3 more to go" style remainder for a badge. */
export function remaining(b) {
    if (b.earned)
        return 'Earned';
    if (b.goal === 1)
        return 'Not yet';
    return `${b.progress} of ${b.goal}`;
}
