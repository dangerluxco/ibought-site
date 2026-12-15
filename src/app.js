// iBought web app (ibought.online/app). Same account and same data as the
// iPhone app, so people without an iPhone (Android, computers) get the same
// iBought: list, sharing with open counts and reactions, picks page, profile
// photo, invites, badges, Friends and Community feeds.
//   users/{uid}/purchases/{id}  Purchase fields + updatedAt (ms) + deleted
// Every write sets updatedAt = now; the newer edit wins on every device.
// A removed item stays as a { deleted: true } marker so phones drop it too.
// Ports of ibought-app/services/{social,friends,community,people,shelf}.ts: keep in step.
// Friends (mutual, both said yes) see the purchases the owner allows: a copy
// of only those items in shelves/{uid}/items (utils/privacy.ts decides which).
// Rules: ibought-app/firestore.rules. Bundled by `npm run build` into app/app.js (committed).
import { initializeApp } from 'firebase/app';
import {
  EmailAuthProvider,
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  deleteUser,
  getAdditionalUserInfo,
  getAuth,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  addDoc,
  arrayUnion,
  collection,
  collectionGroup,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  where,
  writeBatch,
} from 'firebase/firestore';

import { accountsEnabled, firebaseConfig } from './firebase-config.js';
import {
  amazonImageId,
  asinFromUrl,
  cleanFirstName,
  firstUrl,
  prettyDate,
  productUrlFor,
  shareUrlFor,
  shortTitle,
  withoutAmazonName,
} from './generated/amazon.js';
import { computeBadges, nextBadge, remaining } from './generated/badges.js';
import { readOrderFile } from './generated/orderFile.js';
import { temuProductUrl, temuShareUrl } from './generated/temu.js';
import { SHELF_OFF, friendsVisibility, shelfDocId, shelfItem, shelfSig } from './generated/privacy.js';
import { commentBlocked } from './generated/commentFilter.js';

// Dan's wording; must match SHARE_LEAD in ibought-app/services/share.ts.
const SHARE_LEAD = 'Check out what iBought Online! I highly recommend it:';
const SUPPORT = 'support@ibought.online';
const BATCH = 400;
const MAX_PICKS = 60;
const MAX_FRIENDS = 50;
const MAX_PEOPLE = 200;
const SHELF_PAGE = 60;

const $ = (id) => document.getElementById(id);
const show = (el, on = true) => { el.hidden = !on; };
function say(el, text) { el.textContent = text || ''; show(el, !!text); }
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const store = {
  get(k, fallback) { try { const v = localStorage.getItem(k); return v == null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } },
};

function friendlyAuthError(e) {
  switch (e && e.code) {
    case 'auth/invalid-email': return 'That email address does not look right.';
    case 'auth/email-already-in-use': return 'There is already an account with that email. Sign in instead.';
    case 'auth/weak-password': return 'Use a password with at least 6 characters.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found': return 'Email or password is incorrect.';
    case 'auth/too-many-requests': return 'Too many attempts. Wait a few minutes and try again.';
    case 'auth/network-request-failed': return 'No connection. Check your internet and try again.';
    case 'auth/popup-blocked': return 'Your browser blocked the sign-in window. Allow pop-ups for ibought.online and try again.';
    case 'auth/account-exists-with-different-credential': return 'This email already has an iBought account. Sign in with your email and password.';
    case 'auth/requires-recent-login': return 'For your safety, sign out, sign back in, and try again.';
    case 'picks/taken': return 'That link name is taken. Try another.';
    case 'picks/invalid': return 'Use 3 to 20 letters, numbers or _ for the link name.';
    case 'picks/tag': return 'A US Amazon Associates tracking ID ends in -20, for example yourname-20.';
    case 'picks/tag-listed': return 'Tick the box to confirm the tracking ID is yours and ibought.online is on your Associates site list.';
    case 'photo/too-large': return 'That photo could not be made small enough. Try another one.';
    case 'photo/bad': return 'That file is not a photo we can read. Try a JPEG or PNG.';
    default: return 'Something went wrong. Please try again.';
  }
}

const isTemu = (p) => p.source === 'temu' || !!p.temuId;
/** What a share page counts against: the ASIN, or "T<goods id>" for Temu. */
const pageId = (p) => p.asin || (p.temuId ? `T${p.temuId}` : null);
/** Page product id ("T<goods id>" for Temu) -> list item id ("t-<goods id>"). */
const itemIdFor = (productId) => (/^T[0-9]+$/.test(productId) ? `t-${productId.slice(1)}` : productId);
const amazonImg = (id) => (id ? `https://m.media-amazon.com/images/I/${id}._SL500_.jpg` : null);
const slugOf = (title) => title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || '-';

export function cleanTag(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,40}-20$/.test(t) ? t : null;
}
const normalizeHandle = (raw) => raw.trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 20);
function handleFromInput(raw) {
  const text = raw.trim().toLowerCase();
  const fromLink = text.match(/\/u\/?#([a-z0-9_]{3,20})/);
  const handle = fromLink ? fromLink[1] : text.replace(/^@/, '');
  return /^[a-z0-9_]{3,20}$/.test(handle) ? handle : null;
}
const safePhoto = (v) =>
  typeof v === 'string' && v.length <= 60000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(v) ? v : null;
const inviteUrl = (key) => `https://ibought.online/i/#${key}`;
const inviteCode = (key) => `${key.slice(0, 5)}-${key.slice(5)}`.toUpperCase();
const picksUrl = (handle) => `https://ibought.online/u/#${handle}`;

function ago(ms) {
  if (!ms) return '';
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (mins < 60) return mins <= 1 ? 'just now' : `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days} d ago` : `${Math.round(days / 30)} mo ago`;
}

/** "just now", "5 min", "3 h", "2 d" (same as ibought-app/utils/ago.ts). */
function shortAgo(ms) {
  if (!ms) return '';
  const mins = Math.max(0, Math.round((Date.now() - ms) / 60000));
  if (mins < 60) return mins <= 1 ? 'just now' : `${mins} min`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days} d` : `${Math.round(days / 30)} mo`;
}

/** Same wording as the app's reactionLines (services/social.ts). */
function reactionLines(r) {
  if (!r || r.good + r.have === 0) return [];
  const goodFirst = r.good >= r.have;
  const subject = (count, named) => {
    const names = named ? r.names.slice(0, Math.min(2, count)) : [];
    const others = count - names.length;
    if (!names.length) return { text: count === 1 ? 'A friend' : `${count} friends`, one: count === 1 };
    if (!others) return { text: names.join(' and '), one: names.length === 1 };
    return { text: `${names.join(', ')} and ${others} other${others === 1 ? '' : 's'}`, one: false };
  };
  const lines = [];
  if (r.good) lines.push(`👍 ${subject(r.good, goodFirst).text} said good pick`);
  if (r.have) {
    const s2 = subject(r.have, !goodFirst);
    lines.push(`🙌 ${s2.text} ${s2.one ? 'has' : 'have'} one too`);
  }
  return goodFirst ? lines : lines.reverse();
}

const BADGE_ICONS = {
  'paper-plane': '✈️', flame: '🔥', people: '👥', trophy: '🏆', 'color-palette': '🎨', megaphone: '📣', radio: '📻',
  'chatbubble-ellipses': '💬', albums: '🗂️', star: '⭐', home: '🏠', eye: '👀', ear: '👂', ribbon: '🎗️',
  'thumbs-up': '👍', heart: '❤️', 'person-add': '🙋', 'people-circle': '🎉',
};

if (!accountsEnabled) {
  show($('loading'), false);
  show($('unavailable'));
} else {
  start();
}

function start() {
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  const db = getFirestore(app);

  let user = null;
  let items = new Map(); // id -> purchase (deleted ones left out)
  let unsubscribe = null;
  let storeFilter = 'all';
  let view = 'list';
  let openId = null;
  let mode = 'signin';
  const EMPTY_SOCIAL = { shareKey: null, handle: null, name: '', photo: null, tag: null, opens: {}, taps: {}, reactions: {}, joined: 0, following: [] };
  let social = { ...EMPTY_SOCIAL };
  let friends = {}; // handle -> friend
  let community = { items: [], loaded: false, error: false };
  let hidden = store.get('ib-community-hidden', []);
  let feedMode = 'friends';
  let shelf = { ...SHELF_OFF }; // users/{uid}.shelf
  let shelfLoaded = false;
  let itemsReady = false; // a server (not cache) copy of the list has arrived
  const EMPTY_PEOPLE = { friends: [], incoming: [], outgoing: [], loaded: false, error: false };
  let people = { ...EMPTY_PEOPLE };
  let friendRecent = {}; // uid -> newest shared purchases
  let pendingInviteRequest = null; // invite code to turn into a friend request once the card exists

  const col = () => collection(db, 'users', user.uid, 'purchases');
  const ref = (id) => doc(db, 'users', user.uid, 'purchases', id);
  const save = (id, change) => setDoc(ref(id), { ...change, id, updatedAt: Date.now() }, { merge: true });

  // ------------------------------------------------------------ sender name
  const senderName = () => store.get('ib-sender-name', null) || cleanFirstName((social.name || '').split(' ')[0]);
  function setSenderName(raw) {
    const name = cleanFirstName(raw);
    store.set('ib-sender-name', name);
    return name;
  }

  // ------------------------------------------------------------------ links
  function linkFor(p) {
    if (!p.asin && p.temuId) return temuShareUrl(p.temuId, p.title, p.image, social.shareKey, senderName());
    return shareUrlFor(p.asin, withoutAmazonName(p.title), p.image, social.shareKey, senderName());
  }
  function shareText(p) {
    const note = (p.note || '').trim() ? `\n${p.note.trim()}` : '';
    const link = p.asin || p.temuId ? `\n${linkFor(p)}` : '';
    return `${SHARE_LEAD}\n\n${shortTitle(withoutAmazonName(p.title))}${note}${link}`;
  }
  const productLink = (p) => (p.asin ? productUrlFor(p.asin) : p.temuId ? temuProductUrl(p.temuId) : null);

  // ---------------------------------------------------------------- auth UI
  // An invite or recommendation link opened in this browser left its code
  // here; show it in the (optional) invite box so the person can see it.
  try {
    const saved = localStorage.getItem('ib-invite') || '';
    if (/^[a-z0-9]{10}$/.test(saved)) $('invite').value = inviteCode(saved);
  } catch { /* private window */ }
  const typedInvite = () => {
    const code = ($('invite').value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    return /^[a-z0-9]{10}$/.test(code) ? code : null;
  };
  // Tells the inviter that a friend joined (their key + the time, under this new account's id).
  async function recordInvite(uid) {
    const k = typedInvite();
    if (!k) return;
    // Joining with an invite also asks the inviter to be friends (they still say yes or no).
    pendingInviteRequest = k;
    await setDoc(doc(db, 'joins', uid), { k, at: serverTimestamp() }).catch(() => {});
    try { localStorage.removeItem('ib-invite'); } catch { /* private window */ }
  }
  function setMode(m) {
    mode = m;
    document.querySelectorAll('#auth .tab').forEach((x) => x.classList.toggle('on', x.dataset.mode === m));
    $('auth-submit').textContent = m === 'create' ? 'Create account' : 'Sign in';
    $('password').autocomplete = m === 'create' ? 'new-password' : 'current-password';
    show($('forgot'), m === 'signin');
    say($('auth-error'), ''); say($('auth-notice'), '');
  }
  document.querySelectorAll('#auth .tab').forEach((t) => t.addEventListener('click', () => setMode(t.dataset.mode)));
  // Someone arriving with an invite code most likely needs a new account.
  if (typedInvite()) setMode('create');

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    say($('auth-error'), ''); say($('auth-notice'), '');
    $('auth-submit').disabled = true;
    try {
      const email = $('email').value.trim();
      if (mode === 'create') {
        const cred = await createUserWithEmailAndPassword(auth, email, $('password').value);
        await recordInvite(cred.user.uid);
      } else await signInWithEmailAndPassword(auth, email, $('password').value);
      $('password').value = '';
    } catch (err) {
      say($('auth-error'), friendlyAuthError(err));
    } finally {
      $('auth-submit').disabled = false;
    }
  });

  $('google').addEventListener('click', async () => {
    say($('auth-error'), ''); say($('auth-notice'), '');
    try {
      const cred = await signInWithPopup(auth, new GoogleAuthProvider());
      if (getAdditionalUserInfo(cred)?.isNewUser) await recordInvite(cred.user.uid);
    } catch (err) {
      if (err && (err.code === 'auth/popup-closed-by-user' || err.code === 'auth/cancelled-popup-request')) return;
      say($('auth-error'), friendlyAuthError(err));
    }
  });

  $('forgot').addEventListener('click', async () => {
    say($('auth-error'), ''); say($('auth-notice'), '');
    const email = $('email').value.trim();
    if (!email) return say($('auth-error'), 'Enter your email first, then choose “Forgot password”.');
    try {
      await sendPasswordResetEmail(auth, email);
      say($('auth-notice'), 'Check your email for a link to set a new password.');
    } catch (err) {
      say($('auth-error'), friendlyAuthError(err));
    }
  });

  $('signout').addEventListener('click', () => signOut(auth));

  onAuthStateChanged(auth, (u) => {
    user = u;
    show($('loading'), false);
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    items = new Map();
    social = { ...EMPTY_SOCIAL };
    friends = {};
    shelf = { ...SHELF_OFF };
    shelfLoaded = false;
    itemsReady = false;
    people = { ...EMPTY_PEOPLE };
    friendRecent = {};
    stopInbox();
    statsCache.clear();
    cardCache.clear();
    cardNow.clear();
    if ($('post').open) $('post').close();
    show($('auth'), !u);
    show($('apptabs'), !!u);
    show($('signout'), !!u);
    say($('who'), u ? u.email : '');
    if (!u) {
      document.querySelectorAll('.view').forEach((v) => show(v, false));
      return;
    }
    setView(viewFromHash());
    // Wait for this write before reading the account: read too early, the
    // read can come back as just this pending { email } (no share key, sharing
    // off), which used to make a new share key and pull the friends' copy.
    const wrote = setDoc(doc(db, 'users', u.uid), { email: u.email || null }, { merge: true }).catch(() => {});
    listen();
    wrote.then(() => refreshSocial()).catch(() => {});
    refreshPeople().catch(() => {});
    startInbox(u.uid);
  });

  // ------------------------------------------------------------------ views
  function viewFromHash() {
    const h = location.hash.replace('#', '');
    return ['list', 'shared', 'feed', 'me'].includes(h) ? h : 'list';
  }
  function setView(v) {
    view = v;
    document.querySelectorAll('.apptab').forEach((t) => t.classList.toggle('on', t.dataset.view === v));
    document.querySelectorAll('.view').forEach((s) => show(s, s.id === `view-${v}`));
    if (v === 'list') history.replaceState(null, '', location.pathname);
    else history.replaceState(null, '', `#${v}`);
    renderView();
    if (v === 'feed') loadFeed().catch(() => {});
    if (v === 'shared' || v === 'list') refreshCounts().catch(() => {});
  }
  document.querySelectorAll('.apptab').forEach((t) => t.addEventListener('click', () => setView(t.dataset.view)));
  function renderView() {
    if (!user) return;
    if (view === 'list') render();
    if (view === 'shared') renderShared();
    if (view === 'feed') renderFeed();
    if (view === 'me') renderMe();
    if ($('review').open) renderReview();
  }

  // The live list. If the connection or permission check fails (it can for a
  // moment right after an account is created), try again instead of going dead.
  function listen() {
    if (!user) return;
    const uid = user.uid;
    unsubscribe = onSnapshot(
      col(),
      (snap) => {
        items = new Map();
        snap.forEach((d) => {
          const p = d.data();
          if (!p.deleted && p.title) items.set(d.id, { ...p, id: d.id });
        });
        if (!snap.metadata.fromCache) itemsReady = true;
        publishShelfSoon();
        renderView();
        if (openId) (items.has(openId) ? fillItem(false) : $('item').close());
      },
      () => {
        $('count').textContent = 'Reconnecting…';
        setTimeout(() => { if (user && user.uid === uid) listen(); }, 3000);
      },
    );
  }

  // ----------------------------------------------------------------- social
  function randomKey() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.getRandomValues(new Uint8Array(10));
    return [...bytes].map((b) => chars[b % chars.length]).join('');
  }

  async function refreshSocial() {
    const uid = user.uid;
    const userRef = doc(db, 'users', uid);
    // From the server only: deciding from a partial local copy would replace
    // the share key and switch "friends can see" off (see sign-in above).
    const data = (await getDocFromServer(userRef)).data() || {};
    let shareKey = typeof data.shareKey === 'string' ? data.shareKey : null;
    if (!shareKey) {
      shareKey = randomKey();
      await setDoc(userRef, { shareKey }, { merge: true });
    }
    if (!user || user.uid !== uid) return;
    social = {
      ...social,
      shareKey,
      handle: typeof data.handle === 'string' ? data.handle : null,
      name: typeof data.name === 'string' ? data.name : '',
      photo: safePhoto(data.photo),
      tag: cleanTag(data.tag),
      following: Array.isArray(data.following) ? data.following.filter((h) => typeof h === 'string' && /^[a-z0-9_]{3,20}$/.test(h)).slice(0, MAX_FRIENDS) : [],
    };
    shelf = cleanShelf(data.shelf);
    shelfLoaded = true;
    fillPageForm();
    renderView();
    publishShelfSoon();
    await syncCard().catch(() => {});
    if (pendingInviteRequest) {
      const code = pendingInviteRequest;
      pendingInviteRequest = null;
      await sendFriendRequest(code).catch(() => {});
    }
    await refreshCounts();
  }

  async function refreshCounts() {
    const key = social.shareKey;
    if (!user || !key) return;
    const count = async (name) => {
      const snap = await getDocs(query(collection(db, name), where('k', '==', key)));
      const out = {};
      snap.forEach((d) => {
        const id = itemIdFor(String(d.data().asin));
        out[id] = (out[id] || 0) + 1;
      });
      return out;
    };
    const [opens, taps] = await Promise.all([count('opens').catch(() => social.opens), count('taps').catch(() => social.taps)]);
    const joined = await getDocs(query(collection(db, 'joins'), where('k', '==', key))).then((s) => s.size).catch(() => social.joined);
    const reactions = await loadReactions(key).catch(() => social.reactions);
    if (social.shareKey !== key) return;
    social = { ...social, opens, taps, joined, reactions };
    renderView();
    if (openId) fillItem(false);
  }

  async function loadReactions(key) {
    const snap = await getDocs(query(collection(db, 'reactions'), where('k', '==', key)));
    const rows = snap.docs
      .map((d) => d.data())
      .map((r) => ({ id: itemIdFor(String(r.asin)), kind: r.kind, n: typeof r.n === 'string' ? r.n : '', at: r.at?.toMillis?.() ?? 0 }))
      .sort((a, b) => b.at - a.at);
    const out = {};
    for (const r of rows) {
      const cur = (out[r.id] ??= { good: 0, have: 0, names: [], last: 0 });
      if (r.kind === 'good') cur.good += 1;
      if (r.kind === 'have') cur.have += 1;
      if (r.n && !cur.names.includes(r.n)) cur.names.push(r.n);
      cur.last = Math.max(cur.last, r.at);
    }
    return out;
  }

  const haveCache = new Map();
  function haveCount(id) {
    if (!id) return Promise.resolve(0);
    if (!haveCache.has(id)) {
      haveCache.set(id, getCountFromServer(query(collection(db, 'haves'), where('asin', '==', id)))
        .then((s) => s.data().count)
        .catch(() => { haveCache.delete(id); return 0; }));
    }
    return haveCache.get(id);
  }
  const haveLine = (n) => (n > 0 ? `🙌 ${n} ${n === 1 ? 'person has' : 'people have'} this too` : '');

  // ------------------------------------------------------------- picks page
  /** What the public page shows for one pick. Never the purchase date. */
  const toPick = (p) => ({
    asin: p.asin,
    title: shortTitle(p.title),
    image: amazonImageId(p.image),
    note: (p.note || '').slice(0, 280),
    at: p.pickedAt ?? p.updatedAt ?? 0,
  });
  const sortedList = () =>
    [...items.values()].sort((a, b) => (b.orderDate || '').localeCompare(a.orderDate || '') || (b.addedAt || 0) - (a.addedAt || 0));

  async function savePicksPage(rawHandle, name, rawTag) {
    if (!user || !social.shareKey) throw { code: 'picks/invalid' };
    const handle = normalizeHandle(rawHandle);
    if (!/^[a-z0-9_]{3,20}$/.test(handle)) throw { code: 'picks/invalid' };
    const pageRef = doc(db, 'profiles', handle);
    const existing = await getDoc(pageRef);
    if (existing.exists() && existing.data().uid !== user.uid) throw { code: 'picks/taken' };
    const tag = cleanTag(rawTag);
    const picks = sortedList().filter((p) => p.pick && p.asin).slice(0, MAX_PICKS).map(toPick);
    const cleanName = name.trim().slice(0, 40);
    await setDoc(pageRef, { uid: user.uid, name: cleanName, k: social.shareKey, picks, photo: social.photo, tag, updatedAt: Date.now() });
    if (social.handle && social.handle !== handle) await deleteDoc(doc(db, 'profiles', social.handle)).catch(() => {});
    await setDoc(doc(db, 'users', user.uid), { handle, name: cleanName, tag }, { merge: true });
    social = { ...social, handle, name: cleanName, tag };
  }

  // Republish after picks or a pick's note change (the phone does the same after a sync).
  let publishTimer = null;
  function publishSoon() {
    if (!social.handle) return;
    clearTimeout(publishTimer);
    publishTimer = setTimeout(() => {
      if (social.handle) savePicksPage(social.handle, social.name, social.tag).catch(() => {});
    }, 1500);
  }

  async function removePicksPage() {
    if (!user || !social.handle) return;
    await deleteDoc(doc(db, 'profiles', social.handle));
    await setDoc(doc(db, 'users', user.uid), { handle: null }, { merge: true });
    social = { ...social, handle: null };
  }

  async function setProfilePhoto(photo) {
    const clean = photo === null ? null : safePhoto(photo);
    if (photo !== null && !clean) throw { code: 'photo/too-large' };
    await setDoc(doc(db, 'users', user.uid), { photo: clean }, { merge: true });
    social = { ...social, photo: clean };
    if (social.handle) await setDoc(doc(db, 'profiles', social.handle), { photo: clean, updatedAt: Date.now() }, { merge: true });
  }

  /** A square 256 px JPEG data URL of at most 60,000 characters (the rule's limit). */
  async function photoFromFile(file) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
      throw { code: 'photo/bad' };
    }
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, 256, 256);
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
    for (const q of [0.7, 0.5, 0.35, 0.2]) {
      const url = canvas.toDataURL('image/jpeg', q);
      if (url.length <= 60000) return url;
    }
    throw { code: 'photo/too-large' };
  }

  function avatarInto(node, photo, name) {
    node.replaceChildren();
    if (photo) {
      const img = el('img');
      img.src = photo;
      img.alt = '';
      node.append(img);
    } else node.textContent = ((name || '?').trim()[0] || '?').toUpperCase();
  }

  // ------------------------------------------------------------------ shelf
  // What friends may see (port of ibought-app/services/shelf.ts).
  const cleanShelf = (v) => ({ on: v?.on === true, holdNew: v?.holdNew === true, since: typeof v?.since === 'number' ? v.since : 0 });

  async function saveShelfSettings(change) {
    const next = { ...shelf, ...change };
    if (change.on && !shelf.on) next.since = Date.now();
    await setDoc(doc(db, 'users', user.uid), { shelf: next }, { merge: true });
    shelf = next;
    shelfLoaded = true;
    await publishShelf();
  }

  async function loadPublished(uid) {
    const cached = store.get(`ib-shelf-published-${uid}`, null);
    if (cached && typeof cached === 'object') return cached;
    // First time in this browser: ask the account what is already there.
    const snap = await getDocs(collection(db, 'shelves', uid, 'items'));
    const out = {};
    snap.forEach((d) => { out[d.id] = shelfSig(d.data()); });
    return out;
  }

  let shelfRunning = null;
  let shelfAgain = false;
  function publishShelf() {
    if (shelfRunning) { shelfAgain = true; return shelfRunning; }
    shelfRunning = publishShelfOnce().finally(() => {
      shelfRunning = null;
      if (shelfAgain) { shelfAgain = false; publishShelf().catch(() => {}); }
    });
    return shelfRunning;
  }
  let shelfTimer = null;
  function publishShelfSoon() {
    clearTimeout(shelfTimer);
    shelfTimer = setTimeout(() => publishShelf().catch(() => {}), 2000);
  }

  async function publishShelfOnce() {
    // Never decide from a half-loaded list: that would take items away from friends.
    if (!user || !shelfLoaded || !itemsReady) return;
    const uid = user.uid;
    const published = await loadPublished(uid);
    const wanted = new Map();
    if (shelf.on) {
      for (const p of items.values()) {
        const id = shelfDocId(p.id);
        if (id && friendsVisibility(p, shelf).visible) wanted.set(id, shelfItem(p));
      }
    }
    const ops = [];
    wanted.forEach((item, id) => { if (published[id] !== shelfSig(item)) ops.push({ id, item }); });
    Object.keys(published).forEach((id) => { if (!wanted.has(id)) ops.push({ id, item: null }); });
    const next = { ...published };
    for (let i = 0; i < ops.length; i += BATCH) {
      if (!user || user.uid !== uid) return;
      const batch = writeBatch(db);
      const chunk = ops.slice(i, i + BATCH);
      chunk.forEach(({ id, item }) => {
        const r = doc(db, 'shelves', uid, 'items', id);
        if (item) batch.set(r, item); else batch.delete(r);
      });
      await batch.commit();
      chunk.forEach(({ id, item }) => { if (item) next[id] = shelfSig(item); else delete next[id]; });
      store.set(`ib-shelf-published-${uid}`, next);
    }
    store.set(`ib-shelf-published-${uid}`, next);
  }

  async function setFriendsMany(ids, value) {
    const now = Date.now();
    const changed = ids.filter((id) => (items.get(id)?.friends ?? null) !== value);
    for (let i = 0; i < changed.length; i += BATCH) {
      const batch = writeBatch(db);
      changed.slice(i, i + BATCH).forEach((id) => batch.set(ref(id), { id, friends: value, updatedAt: now }, { merge: true }));
      await batch.commit();
    }
  }

  // ----------------------------------------------------------------- people
  // Friends who said yes (port of ibought-app/services/people.ts).
  const msOf = (v) => (typeof v === 'number' ? v : v && typeof v.toMillis === 'function' ? v.toMillis() : 0);
  const personName = (p) => p.name || 'An iBought friend';

  async function card(uid) {
    try {
      const d = (await getDoc(doc(db, 'cards', uid))).data() || {};
      return { uid, name: typeof d.name === 'string' ? d.name.slice(0, 40) : '', photo: safePhoto(d.photo) };
    } catch {
      return { uid, name: '', photo: null };
    }
  }

  /** Name + photo friends see; the friend code record. Writes only on change. */
  async function syncCard() {
    if (!user) return;
    const name = senderName() || '';
    const sig = JSON.stringify([user.uid, name, social.photo, social.shareKey]);
    if (store.get('ib-card-sig', null) === sig) return;
    await setDoc(doc(db, 'cards', user.uid), { name, photo: safePhoto(social.photo), at: Date.now() });
    if (social.shareKey) {
      const code = await getDoc(doc(db, 'codes', social.shareKey)).catch(() => null);
      if (!code?.exists()) await setDoc(doc(db, 'codes', social.shareKey), { uid: user.uid });
    }
    store.set('ib-card-sig', sig);
  }

  async function refreshPeople() {
    if (!user) return;
    const uid = user.uid;
    try {
      const [mine, inc, out] = await Promise.all([
        getDocs(collection(db, 'users', uid, 'friends')),
        getDocs(query(collection(db, 'requests'), where('to', '==', uid))),
        getDocs(query(collection(db, 'requests'), where('from', '==', uid))),
      ]);
      const friendIds = mine.docs.map((d) => ({ uid: d.id, since: msOf(d.data().at) }));
      const incIds = inc.docs.map((d) => ({ uid: String(d.data().from), at: msOf(d.data().at) }));
      const outIds = out.docs.map((d) => ({ uid: String(d.data().to), at: msOf(d.data().at) }));
      const all = [...new Set([...friendIds, ...incIds, ...outIds].map((x) => x.uid))];
      const cards = new Map((await Promise.all(all.map(card))).map((c) => [c.uid, c]));
      const of = (id) => cards.get(id) || { uid: id, name: '', photo: null };
      const friendSet = new Set(friendIds.map((f) => f.uid));
      if (!user || user.uid !== uid) return;
      people = {
        friends: friendIds.map((f) => ({ ...of(f.uid), since: f.since })).sort((a, b) => personName(a).localeCompare(personName(b))),
        incoming: incIds.filter((r) => !friendSet.has(r.uid)).map((r) => ({ ...of(r.uid), at: r.at })).sort((a, b) => b.at - a.at),
        outgoing: outIds.filter((r) => !friendSet.has(r.uid)).map((r) => ({ ...of(r.uid), at: r.at })).sort((a, b) => b.at - a.at),
        loaded: true,
        error: false,
      };
    } catch {
      people = { ...people, loaded: true, error: true };
    }
    if (view === 'feed') renderFeed();
  }

  const REQUEST_WHY = {
    invalid: 'A friend code has 10 letters and numbers, like ABCDE-FGHIJ.',
    missing: 'No one has that code. Check it with your friend (they may need to open iBought once to switch it on).',
    self: 'That is your own code.',
    already: 'You are already friends.',
    pending: 'Request already sent. Waiting for them to say yes.',
    full: `You have the most friends iBought allows (${MAX_PEOPLE}).`,
    blocked: 'That request could not be sent.',
    offline: 'Could not reach iBought. Check your connection and try again.',
    signedOut: 'Sign in first.',
  };

  async function sendFriendRequest(raw) {
    if (!user) return { ok: false, reason: 'signedOut' };
    const fromLink = String(raw).match(/\/i\/?#([A-Za-z0-9]{10})/);
    const code = (fromLink ? fromLink[1] : String(raw)).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!/^[a-z0-9]{10}$/.test(code)) return { ok: false, reason: 'invalid' };
    let to;
    try {
      const snap = await getDoc(doc(db, 'codes', code));
      if (!snap.exists()) return { ok: false, reason: 'missing' };
      to = String(snap.data().uid);
    } catch {
      return { ok: false, reason: 'offline' };
    }
    return requestByUid(to);
  }

  async function requestByUid(to) {
    if (to === user.uid) return { ok: false, reason: 'self' };
    await refreshPeople();
    const person = await card(to);
    if (people.friends.some((f) => f.uid === to)) return { ok: false, reason: 'already' };
    if (people.outgoing.some((r) => r.uid === to)) return { ok: false, reason: 'pending' };
    // They already asked us: saying yes is what the user meant.
    if (people.incoming.some((r) => r.uid === to)) {
      await acceptRequest(to);
      return { ok: true, accepted: true, person };
    }
    if (people.friends.length >= MAX_PEOPLE) return { ok: false, reason: 'full' };
    try {
      await setDoc(doc(db, 'requests', `${to}_${user.uid}`), { from: user.uid, to, at: serverTimestamp() });
    } catch (e) {
      return { ok: false, reason: e && e.code === 'permission-denied' ? 'blocked' : 'offline' };
    }
    await refreshPeople();
    return { ok: true, person };
  }

  async function acceptRequest(from) {
    const batch = writeBatch(db);
    batch.set(doc(db, 'users', user.uid, 'friends', from), { at: serverTimestamp() });
    batch.set(doc(db, 'users', from, 'friends', user.uid), { at: serverTimestamp() });
    batch.delete(doc(db, 'requests', `${user.uid}_${from}`));
    await batch.commit();
    await refreshPeople();
  }
  async function declineRequest(from) {
    await deleteDoc(doc(db, 'requests', `${user.uid}_${from}`));
    await refreshPeople();
  }
  async function cancelRequest(to) {
    await deleteDoc(doc(db, 'requests', `${to}_${user.uid}`));
    await refreshPeople();
  }
  /** Ends it both ways: neither sees the other's purchases any more. */
  async function unfriend(uid) {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'users', user.uid, 'friends', uid));
    batch.delete(doc(db, 'users', uid, 'friends', user.uid));
    await batch.commit();
    delete friendRecent[uid];
    await refreshPeople();
  }
  /** Unfriend, drop any request, and refuse their future requests. */
  async function blockPerson(uid) {
    await setDoc(doc(db, 'users', user.uid), { blocked: arrayUnion(uid) }, { merge: true });
    // One at a time: deleting a request that does not exist is refused by the rules.
    await Promise.all([
      doc(db, 'users', user.uid, 'friends', uid),
      doc(db, 'users', uid, 'friends', user.uid),
      doc(db, 'requests', `${user.uid}_${uid}`),
      doc(db, 'requests', `${uid}_${user.uid}`),
    ].map((r) => deleteDoc(r).catch(() => {})));
    delete friendRecent[uid];
    await refreshPeople();
  }

  /** Account deletion: friendships both ways, requests, card, code, shared purchases. */
  async function deletePeopleData(uid) {
    const mine = await getDocs(collection(db, 'users', uid, 'friends')).catch(() => null);
    const inc = await getDocs(query(collection(db, 'requests'), where('to', '==', uid))).catch(() => null);
    const out = await getDocs(query(collection(db, 'requests'), where('from', '==', uid))).catch(() => null);
    const refs = [];
    mine?.docs.forEach((d) => { refs.push(doc(db, 'users', uid, 'friends', d.id)); refs.push(doc(db, 'users', d.id, 'friends', uid)); });
    inc?.docs.forEach((d) => refs.push(d.ref));
    out?.docs.forEach((d) => refs.push(d.ref));
    refs.push(doc(db, 'cards', uid));
    for (let i = 0; i < refs.length; i += BATCH) {
      const batch = writeBatch(db);
      refs.slice(i, i + BATCH).forEach((r) => batch.delete(r));
      await batch.commit().catch(() => {});
    }
    // Separately: its rule reads the document, so a missing one would sink a batch.
    if (social.shareKey) await deleteDoc(doc(db, 'codes', social.shareKey)).catch(() => {});
    const shelfSnap = await getDocs(collection(db, 'shelves', uid, 'items')).catch(() => null);
    const docs = shelfSnap ? shelfSnap.docs : [];
    // Friends' likes and comments under each item go with it.
    for (const d of docs) await deleteItemTalk(uid, d.id);
    for (let i = 0; i < docs.length; i += BATCH) {
      const batch = writeBatch(db);
      docs.slice(i, i + BATCH).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
    store.set(`ib-shelf-published-${uid}`, null);
    store.set('ib-card-sig', null);
  }

  const toEntry = (id, d) => ({
    id,
    title: typeof d.title === 'string' ? d.title : '',
    image: typeof d.image === 'string' && d.image.startsWith('https://') ? d.image : null,
    date: typeof d.date === 'string' ? d.date : null,
    asin: typeof d.asin === 'string' ? d.asin : null,
    temuId: typeof d.temuId === 'string' ? d.temuId : null,
    note: typeof d.note === 'string' ? d.note : '',
    at: typeof d.at === 'number' ? d.at : 0,
  });
  async function loadFriendShelf(uid, cursor, size = SHELF_PAGE) {
    const c = collection(db, 'shelves', uid, 'items');
    const q = cursor ? query(c, orderBy('at', 'desc'), startAfter(cursor), limit(size)) : query(c, orderBy('at', 'desc'), limit(size));
    const snap = await getDocs(q);
    return { items: snap.docs.map((d) => toEntry(d.id, d.data())), more: snap.docs.length === size, cursor: snap.docs[snap.docs.length - 1] || null };
  }
  async function loadFriendRecent() {
    const results = await Promise.all(people.friends.map((f) =>
      loadFriendShelf(f.uid, null, 8).then((pg) => [f.uid, pg.items]).catch(() => [f.uid, friendRecent[f.uid] || []])));
    friendRecent = Object.fromEntries(results);
  }
  /** Where a friend's purchase opens: our product page, with no share key or name (same as the phone's shelfItemUrl). */
  function shelfHref(i) {
    if (i.asin) return shareUrlFor(i.asin, i.title, i.image);
    if (i.temuId) return temuShareUrl(i.temuId, i.title, i.image);
    return null;
  }

  // ------------------------------------------------------- likes + comments
  // Port of ibought-app/services/posts.ts. Keep in step.
  //   shelves/{owner}/items/{item}/likes/{uid}     { uid, at }
  //   shelves/{owner}/items/{item}/comments/{cid}  { uid, text, at }
  //   users/{to}/activity/{aid}                    { from, kind, owner, item, title, text, at }
  // Only the owner and the owner's friends can read or add them. A like or
  // comment alerts the owner; the owner's comment alerts every other commenter.
  const MAX_COMMENT = 500;
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const cardCache = new Map(); // uid -> Promise(card)
  const cardNow = new Map(); // uid -> card, once loaded
  const knownCard = (uid) => cardNow.get(uid) || null;
  function cardOf(uid) {
    if (!cardCache.has(uid)) cardCache.set(uid, card(uid).then((c) => { cardNow.set(uid, c); return c; }));
    return cardCache.get(uid);
  }
  const talkName = (c, uid) => (user && uid === user.uid ? 'You' : (c && c.name) || 'An iBought friend');

  // Counts under each friend purchase (cached a minute; this browser's own likes change them at once).
  const statsCache = new Map(); // "owner/item" -> { at, stats: { likes: [], comments, mine } }
  const statsWaiters = new Map(); // key -> Set(render fn)
  const statsKey = (owner, item) => `${owner}/${item}`;
  function statsChanged(key) { (statsWaiters.get(key) || new Set()).forEach((fn) => fn()); }
  function bumpStats(owner, item, change) {
    const key = statsKey(owner, item);
    const e = statsCache.get(key);
    if (e) statsCache.set(key, { at: e.at, stats: change(e.stats) });
    statsChanged(key);
  }
  const statsLoading = new Set();
  async function loadStats(owner, item) {
    const key = statsKey(owner, item);
    const e = statsCache.get(key);
    if ((e && Date.now() - e.at < 60000) || statsLoading.has(key) || !user) return;
    statsLoading.add(key);
    try {
      const [likes, count] = await Promise.all([
        getDocs(collection(db, 'shelves', owner, 'items', item, 'likes')),
        getCountFromServer(collection(db, 'shelves', owner, 'items', item, 'comments')),
      ]);
      const ids = likes.docs.map((d) => d.id);
      statsCache.set(key, { at: Date.now(), stats: { likes: ids, comments: count.data().count, mine: !!user && ids.includes(user.uid) } });
      statsChanged(key);
    } catch { /* not friends any more, or offline */ }
    statsLoading.delete(key);
  }

  async function sendAlert(to, id, a) {
    if (!user || to === user.uid) return;
    await setDoc(doc(db, 'users', to, 'activity', id), {
      from: user.uid, kind: a.kind, owner: a.owner, item: a.item,
      title: clip(a.title || '', 120), text: clip(a.text || '', 200), at: serverTimestamp(),
    });
  }
  async function setLiked(owner, item, liked, title) {
    if (!user) throw new Error('Sign in first.');
    const uid = user.uid;
    const r = doc(db, 'shelves', owner, 'items', item, 'likes', uid);
    const aid = `like_${item}_${uid}`.slice(0, 140);
    const flip = (on) => (s) => ({ ...s, mine: on, likes: on ? [...new Set([...s.likes, uid])] : s.likes.filter((x) => x !== uid) });
    bumpStats(owner, item, flip(liked));
    try {
      if (liked) {
        await setDoc(r, { uid, at: serverTimestamp() });
        await sendAlert(owner, aid, { kind: 'like', owner, item, title, text: '' }).catch(() => {});
      } else {
        await deleteDoc(r);
        if (owner !== uid) await deleteDoc(doc(db, 'users', owner, 'activity', aid)).catch(() => {});
      }
    } catch (e) {
      bumpStats(owner, item, flip(!liked));
      throw e;
    }
  }
  async function addComment(owner, item, text, title, thread) {
    const body = text.trim().slice(0, MAX_COMMENT);
    if (!user || !body) return;
    const uid = user.uid;
    const r = await addDoc(collection(db, 'shelves', owner, 'items', item, 'comments'), { uid, text: body, at: serverTimestamp() });
    const aid = `c_${r.id}`;
    if (uid !== owner) {
      await sendAlert(owner, aid, { kind: 'comment', owner, item, title, text: body }).catch(() => {});
    } else {
      const others = [...new Set(thread.map((c) => c.uid))].filter((x) => x && x !== uid).slice(0, 30);
      await Promise.all(others.map((to) => sendAlert(to, aid, { kind: 'reply', owner, item, title, text: body }).catch(() => {})));
    }
  }
  async function deleteComment(owner, item, c, thread) {
    if (!user) return;
    const uid = user.uid;
    await deleteDoc(doc(db, 'shelves', owner, 'items', item, 'comments', c.id));
    if (c.uid !== uid) return;
    const aid = `c_${c.id}`;
    const told = c.uid === owner ? [...new Set(thread.map((x) => x.uid))].filter((x) => x !== uid) : [owner];
    await Promise.all(told.map((to) => deleteDoc(doc(db, 'users', to, 'activity', aid)).catch(() => {})));
  }

  /** ♥ Like · 💬 Comment with counts, under a friend's purchase. */
  function postBar(owner, item, title, onComment) {
    const bar = el('div', 'post-bar');
    const like = el('button', 'post-btn');
    const talk = el('button', 'post-btn');
    const key = statsKey(owner, item);
    let attached = false;
    const draw = () => {
      // A bar thrown away by a re-render stops listening.
      if (bar.isConnected) attached = true;
      else if (attached) { statsWaiters.get(key)?.delete(draw); return; }
      const s = statsCache.get(key)?.stats;
      const n = s ? s.likes.length : 0;
      const c = s ? s.comments : 0;
      like.replaceChildren(el('span', s?.mine ? 'heart on' : 'heart', s?.mine ? '♥' : '♡'), el('span', null, n ? String(n) : 'Like'));
      like.classList.toggle('on', !!s?.mine);
      like.setAttribute('aria-pressed', s?.mine ? 'true' : 'false');
      like.setAttribute('aria-label', `${s?.mine ? 'Unlike' : 'Like'}${n ? `, ${n} likes` : ''}`);
      talk.replaceChildren(el('span', 'bubble', '💬'), el('span', null, c ? String(c) : 'Comment'));
      talk.setAttribute('aria-label', `Comments${c ? `, ${c}` : ''}`);
    };
    if (!statsWaiters.has(key)) statsWaiters.set(key, new Set());
    statsWaiters.get(key).add(draw);
    like.addEventListener('click', (e) => {
      e.stopPropagation();
      const mine = !!statsCache.get(key)?.stats.mine;
      setLiked(owner, item, !mine, title).catch(() => alert('Could not save that. Check your connection and try again.'));
    });
    talk.addEventListener('click', (e) => { e.stopPropagation(); onComment(); });
    bar.append(like, talk);
    draw();
    loadStats(owner, item);
    return bar;
  }

  // The thread: one shared purchase, its likes and comments (live while open).
  let postOpen = null; // { owner, item, entry, likes, comments, stop }
  async function openPost(owner, item) {
    closePostWatch();
    const cur = { owner, item, entry: null, state: 'loading', likes: [], comments: [], stop: [] };
    postOpen = cur;
    $('post-text').value = '';
    say($('post-error'), '');
    renderPost();
    if (!$('post').open) $('post').showModal();
    cardOf(owner).then(() => postOpen === cur && renderPost());
    getDoc(doc(db, 'shelves', owner, 'items', item))
      .then((s) => { if (postOpen !== cur) return; cur.entry = s.exists() ? toEntry(s.id, s.data()) : null; cur.state = s.exists() ? 'ok' : 'gone'; renderPost(); })
      .catch(() => { if (postOpen === cur) { cur.state = 'error'; renderPost(); } });
    cur.stop.push(onSnapshot(
      query(collection(db, 'shelves', owner, 'items', item, 'comments'), orderBy('at', 'asc'), limit(300)),
      (snap) => {
        cur.comments = snap.docs.map((d) => { const x = d.data(); return { id: d.id, uid: String(x.uid || ''), text: String(x.text || ''), at: msOf(x.at) || Date.now() }; });
        bumpStats(owner, item, (s) => ({ ...s, comments: cur.comments.length }));
        Promise.all(cur.comments.map((c) => cardOf(c.uid))).then(() => postOpen === cur && renderPost());
        renderPost();
      },
      () => { if (cur.state === 'loading') { cur.state = 'error'; renderPost(); } },
    ));
    cur.stop.push(onSnapshot(
      collection(db, 'shelves', owner, 'items', item, 'likes'),
      (snap) => {
        cur.likes = snap.docs.map((d) => d.id);
        bumpStats(owner, item, (s) => ({ ...s, likes: cur.likes, mine: !!user && cur.likes.includes(user.uid) }));
        Promise.all(cur.likes.slice(0, 2).map(cardOf)).then(() => postOpen === cur && renderPost());
        renderPost();
      },
      () => {},
    ));
  }
  function closePostWatch() {
    if (postOpen) postOpen.stop.forEach((f) => f());
    postOpen = null;
  }

  function renderPost() {
    const cur = postOpen;
    if (!cur) return;
    const mine = !!user && cur.owner === user.uid;
    const ownerCard = knownCard(cur.owner);
    const ownerName = mine ? 'You' : talkName(ownerCard, cur.owner);
    $('post-title').textContent = mine ? 'Your purchase' : `${ownerName}’s purchase`;
    const box = $('post-body');
    const e = cur.entry;
    if (!e) {
      box.replaceChildren(el('p', 'muted center', cur.state === 'loading' ? 'Loading…'
        : cur.state === 'gone' ? (mine ? 'Friends can no longer see this purchase.' : `${ownerName} no longer shares this purchase.`)
          : 'Could not load this. You may no longer be friends, or check your connection.'));
      show($('post-form'), false);
      return;
    }
    show($('post-form'), true);
    $('post-text').placeholder = mine ? 'Answer your friends…' : 'Add a comment…';
    const who = el('button', 'feed-head post-who');
    const av = el('span', 'avatar');
    avatarInto(av, ownerCard?.photo, ownerName);
    who.append(av, el('span', null, `${ownerName} bought${e.date ? ` · ${prettyDate(e.date)}` : ''}`));
    if (!mine) who.addEventListener('click', () => { const o = cur.owner; $('post').close(); openPerson(o); });
    const product = el('div', 'post-product');
    if (e.image) { const img = el('img', 'post-hero'); img.src = e.image; img.alt = ''; product.append(img); }
    product.append(el('b', null, e.title || 'Something they bought'));
    if (e.note) product.append(el('p', 'quote', `“${e.note}”`));
    const href = shelfHref(e);
    if (href) { const a = el('a', 'link-inline', 'See the product ↗'); a.href = href; a.target = '_blank'; a.rel = 'noopener'; product.append(a); }
    const liked = !!user && cur.likes.includes(user.uid);
    const likeBtn = el('button', liked ? 'btn small' : 'btn small ghost', liked ? '♥ Liked' : '♡ Like');
    likeBtn.setAttribute('aria-pressed', liked ? 'true' : 'false');
    likeBtn.addEventListener('click', () => setLiked(cur.owner, cur.item, !liked, e.title).catch(() => say($('post-error'), 'Could not save that. Check your connection.')));
    let likedBy = 'Be the first to like it';
    if (cur.likes.length) {
      const names = cur.likes.slice(0, 2).map((u) => talkName(knownCard(u), u));
      const rest = cur.likes.length - names.length;
      likedBy = `Liked by ${rest > 0 ? `${names.join(', ')} and ${rest} more` : names.join(' and ')}`;
    }
    const actions = el('div', 'post-actions');
    actions.append(likeBtn, el('span', 'muted small', likedBy));
    const h = el('h3', 'post-h', cur.comments.length ? `Comments (${cur.comments.length})` : 'Comments');
    const list = el('div', 'post-comments');
    if (!cur.comments.length) list.append(el('p', 'muted small', mine ? 'When friends comment, you get an alert.' : `Ask ${ownerName} about it, or say what you think.`));
    cur.comments.forEach((c) => {
      const cc = knownCard(c.uid);
      const name = talkName(cc, c.uid);
      const row = el('div', 'comment');
      const cav = el('span', 'avatar');
      avatarInto(cav, cc?.photo, name);
      const body = el('div', 'comment-body');
      const top = el('div', 'comment-top');
      top.append(el('b', null, name));
      if (c.uid === cur.owner) top.append(el('span', 'tag', 'bought it'));
      top.append(el('span', 'muted', shortAgo(c.at)));
      body.append(top, el('p', null, c.text));
      const tools = el('span', 'comment-tools');
      if (user && (c.uid === user.uid || mine)) {
        const del = el('button', 'link danger', 'Delete');
        del.addEventListener('click', () => {
          if (!confirm('Delete this comment?')) return;
          deleteComment(cur.owner, cur.item, c, cur.comments).catch(() => say($('post-error'), 'Could not delete it. Try again.'));
        });
        tools.append(del);
      }
      if (user && c.uid !== user.uid) {
        const rep = el('a', 'link', 'Report');
        rep.href = `mailto:${SUPPORT}?subject=${encodeURIComponent(`Report iBought comment by ${name}`)}&body=${encodeURIComponent(`Writer: ${name}\nAccount: ${c.uid}\nComment: ${c.text}\n\nWhat is wrong:\n`)}`;
        tools.append(rep);
      }
      body.append(tools);
      row.append(cav, body);
      list.append(row);
    });
    box.replaceChildren(who, product, actions, h, list);
  }
  $('post').addEventListener('close', closePostWatch);
  $('post-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const cur = postOpen;
    const text = $('post-text').value;
    if (!cur || !cur.entry || !text.trim()) return;
    if (commentBlocked(text)) return say($('post-error'), 'Please reword that: iBought does not post slurs or abuse, even between friends.');
    say($('post-error'), '');
    $('post-send').disabled = true;
    try {
      await addComment(cur.owner, cur.item, text, cur.entry.title, cur.comments);
      $('post-text').value = '';
      setTimeout(() => { const l = $('post-body'); l.lastElementChild?.lastElementChild?.scrollIntoView({ block: 'nearest' }); }, 250);
    } catch {
      say($('post-error'), 'Could not post that. Check your connection. If you are no longer friends, you cannot comment.');
    }
    $('post-send').disabled = false;
  });

  // Alerts inbox: live while signed in. Unread = newer than the "seen up to"
  // time, kept in this browser AND in the account (users/{uid}.activitySeen).
  let inbox = { uid: null, items: [], seen: 0, stop: null };
  const unreadCount = () => inbox.items.filter((a) => a.at > inbox.seen).length;
  function startInbox(uid) {
    stopInbox();
    inbox = { uid, items: [], seen: Number(store.get(`ib-activity-seen-${uid}`, 0)) || 0, stop: null };
    getDoc(doc(db, 'users', uid)).then((s) => {
      const remote = Number(s.data()?.activitySeen) || 0;
      if (inbox.uid === uid && remote > inbox.seen) { inbox.seen = remote; renderAlertsBadge(); }
    }).catch(() => {});
    inbox.stop = onSnapshot(
      query(collection(db, 'users', uid, 'activity'), orderBy('at', 'desc'), limit(100)),
      (snap) => {
        inbox.items = snap.docs.map((d) => {
          const x = d.data();
          return {
            id: d.id, from: String(x.from || ''), kind: x.kind === 'like' || x.kind === 'reply' ? x.kind : 'comment',
            owner: String(x.owner || ''), item: String(x.item || ''), title: String(x.title || ''), text: String(x.text || ''),
            at: msOf(x.at) || Date.now(),
          };
        });
        Promise.all(inbox.items.map((a) => cardOf(a.from))).then(() => $('alerts').open && renderAlerts());
        renderAlertsBadge();
        if ($('alerts').open) { renderAlerts(); markInboxSeen(); }
      },
      () => {},
    );
  }
  function stopInbox() {
    if (inbox.stop) inbox.stop();
    inbox = { uid: null, items: [], seen: 0, stop: null };
    renderAlertsBadge();
  }
  async function markInboxSeen() {
    const newest = inbox.items[0]?.at || 0;
    if (!user || newest <= inbox.seen) return;
    inbox.seen = newest;
    store.set(`ib-activity-seen-${user.uid}`, newest);
    renderAlertsBadge();
    await setDoc(doc(db, 'users', user.uid), { activitySeen: newest }, { merge: true }).catch(() => {});
  }
  function renderAlertsBadge() {
    const n = unreadCount();
    const text = n ? (n > 9 ? '9+' : String(n)) : '';
    say($('alerts-count'), text);
    say($('feed-tab-count'), text);
    $('alerts-btn').setAttribute('aria-label', n ? `Alerts, ${n} new` : 'Alerts');
  }
  let alertsSeenAtOpen = 0;
  function renderAlerts() {
    $('alerts-rows').replaceChildren(...inbox.items.map((a) => {
      const c = knownCard(a.from);
      const name = talkName(c, a.from);
      const what = a.title ? `“${clip(a.title, 60)}”` : 'your purchase';
      const line = a.kind === 'like' ? `liked your ${what}` : a.kind === 'comment' ? `commented on your ${what}` : `answered on ${what}`;
      const row = el('div', a.at > alertsSeenAtOpen ? 'row alert-row unread' : 'row alert-row');
      const open = el('button', 'alert-main');
      const av = el('span', 'avatar');
      avatarInto(av, c?.photo, name);
      const body = el('div', 'row-text');
      const top = el('span', null);
      top.append(el('b', null, name), document.createTextNode(` ${line}`));
      body.append(top);
      if (a.text) body.append(el('small', 'quote', a.text));
      body.append(el('small', null, `${a.kind === 'like' ? '♥' : '💬'} ${shortAgo(a.at)}`));
      open.append(av, body);
      open.addEventListener('click', () => { $('alerts').close(); openPost(a.owner, a.item); });
      const x = el('button', 'link', 'Remove');
      x.setAttribute('aria-label', 'Remove this alert');
      x.addEventListener('click', () => {
        inbox.items = inbox.items.filter((i) => i.id !== a.id);
        renderAlerts();
        renderAlertsBadge();
        deleteDoc(doc(db, 'users', user.uid, 'activity', a.id)).catch(() => {});
      });
      row.append(open, x);
      return row;
    }));
    show($('alerts-empty'), !inbox.items.length);
  }
  $('alerts-btn').addEventListener('click', () => {
    alertsSeenAtOpen = inbox.seen;
    renderAlerts();
    $('alerts').showModal();
    markInboxSeen();
  });

  /** Account deletion: my likes and comments on friends' purchases, and my alerts. */
  async function deletePostsData(uid) {
    const [likes, comments, acts] = await Promise.all([
      getDocs(query(collectionGroup(db, 'likes'), where('uid', '==', uid))).catch(() => null),
      getDocs(query(collectionGroup(db, 'comments'), where('uid', '==', uid))).catch(() => null),
      getDocs(collection(db, 'users', uid, 'activity')).catch(() => null),
    ]);
    const refs = [...(likes?.docs || []), ...(comments?.docs || []), ...(acts?.docs || [])].map((d) => d.ref);
    for (let i = 0; i < refs.length; i += 20) await Promise.all(refs.slice(i, i + 20).map((r) => deleteDoc(r).catch(() => {})));
  }
  /** Likes and comments under one of my shared items. */
  async function deleteItemTalk(owner, item) {
    const [likes, comments] = await Promise.all([
      getDocs(collection(db, 'shelves', owner, 'items', item, 'likes')).catch(() => null),
      getDocs(collection(db, 'shelves', owner, 'items', item, 'comments')).catch(() => null),
    ]);
    await Promise.all([...(likes?.docs || []), ...(comments?.docs || [])].map((d) => deleteDoc(d.ref).catch(() => {})));
  }

  // -------------------------------------------------------------- community
  async function postToCommunity(p) {
    const mine = doc(db, 'users', user.uid, 'posts', p.asin);
    if (!(await getDoc(mine)).exists()) {
      const post = doc(collection(db, 'community'));
      const batch = writeBatch(db);
      batch.set(post, { asin: p.asin, title: shortTitle(p.title).slice(0, 120) || 'A product', image: amazonImageId(p.image), at: serverTimestamp() });
      batch.set(mine, { id: post.id, at: serverTimestamp() });
      await batch.commit();
    }
    await save(p.id, { community: true });
  }
  async function removeFromCommunity(p) {
    const mine = doc(db, 'users', user.uid, 'posts', p.asin);
    const snap = await getDoc(mine);
    if (snap.exists()) {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'community', String(snap.data().id)));
      batch.delete(mine);
      await batch.commit();
    }
    await save(p.id, { community: false });
  }
  async function refreshCommunity() {
    try {
      const snap = await getDocs(query(collection(db, 'community'), orderBy('at', 'desc'), limit(80)));
      const byAsin = new Map();
      snap.forEach((d) => {
        const v = d.data();
        const asin = typeof v.asin === 'string' ? v.asin : '';
        if (!/^[A-Z0-9]{10}$/.test(asin)) return;
        const seen = byAsin.get(asin);
        if (seen) { seen.count += 1; return; }
        const image = typeof v.image === 'string' && /^[A-Za-z0-9+_-]{6,24}$/.test(v.image) ? v.image : null;
        byAsin.set(asin, { asin, title: typeof v.title === 'string' ? v.title.slice(0, 120) : '', image, count: 1, at: v.at?.toMillis?.() ?? 0 });
      });
      community = { items: [...byAsin.values()], loaded: true, error: false };
    } catch {
      community = { ...community, loaded: true, error: true };
    }
  }
  const communityUrl = (item) => `https://ibought.online/r/#${item.asin}/${slugOf(item.title)}${item.image ? `/${item.image}` : ''}`;

  // ---------------------------------------------------------------- friends
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  async function fetchFriend(handle) {
    const snap = await getDoc(doc(db, 'profiles', handle));
    if (!snap.exists()) return { handle, name: '', k: null, photo: null, picks: [], found: false };
    const d = snap.data();
    const picks = (Array.isArray(d.picks) ? d.picks : [])
      .map((p) => ({
        asin: str(p?.asin, 10).toUpperCase(),
        title: str(p?.title, 120),
        image: /^[A-Za-z0-9+_-]{6,24}$/.test(str(p?.image, 30)) ? str(p?.image, 30) : null,
        note: str(p?.note, 280),
        at: typeof p?.at === 'number' && p.at > 0 ? p.at : 0,
      }))
      .filter((p) => /^[A-Z0-9]{10}$/.test(p.asin));
    return {
      handle,
      name: str(d.name, 40),
      k: /^[a-z0-9]{10}$/.test(str(d.k, 10)) ? str(d.k, 10) : null,
      photo: safePhoto(d.photo),
      picks,
      found: true,
    };
  }
  const saveFollowing = () => setDoc(doc(db, 'users', user.uid), { following: social.following }, { merge: true }).catch(() => {});
  async function refreshFriends() {
    const results = await Promise.all(social.following.map((h) => fetchFriend(h).catch(() => friends[h] || null)));
    friends = {};
    results.forEach((f) => { if (f) friends[f.handle] = f; });
  }
  const pickUrl = (friend, pick) =>
    `https://ibought.online/r/#${pick.asin}/${slugOf(pick.title)}/${pick.image ?? '-'}${friend.k ? `/${friend.k}` : ''}`;

  let feedLoading = null;
  function loadFeed() {
    if (!feedLoading) {
      feedLoading = Promise.all([
        refreshFriends().catch(() => {}),
        refreshCommunity(),
        refreshPeople().then(loadFriendRecent).catch(() => {}),
      ]).finally(() => {
        feedLoading = null;
        renderView();
      });
    }
    return feedLoading;
  }
  $('feed-refresh').addEventListener('click', () => loadFeed());
  document.querySelectorAll('[data-feed]').forEach((t) =>
    t.addEventListener('click', () => {
      feedMode = t.dataset.feed;
      document.querySelectorAll('[data-feed]').forEach((x) => x.classList.toggle('on', x === t));
      renderFeed();
    }),
  );

  $('friend-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    say($('friend-error'), '');
    const handle = handleFromInput($('friend-input').value);
    if (!handle) return say($('friend-error'), 'Paste a friend’s picks link (ibought.online/u/#name) or type their link name.');
    if (handle === social.handle) return say($('friend-error'), 'That is your own page.');
    if (social.following.includes(handle)) { $('friend-input').value = ''; return; }
    if (social.following.length >= MAX_FRIENDS) return say($('friend-error'), `You can follow up to ${MAX_FRIENDS} friends.`);
    let friend;
    try { friend = await fetchFriend(handle); } catch { return say($('friend-error'), 'No connection. Try again.'); }
    if (!friend.found) return say($('friend-error'), `There is no picks page called “${handle}”.`);
    social = { ...social, following: [...social.following, handle] };
    friends[handle] = friend;
    saveFollowing();
    $('friend-input').value = '';
    renderFeed();
  });

  // ------------------------------------------------------------------- list
  function visible() {
    const q = $('search').value.trim().toLowerCase();
    const temuCount = [...items.values()].filter(isTemu).length;
    const mixed = temuCount > 0 && temuCount < items.size;
    const active = mixed ? storeFilter : 'all';
    let list = sortedList();
    if (active !== 'all') list = list.filter((p) => (active === 'temu') === isTemu(p));
    if (q) list = list.filter((p) => p.title.toLowerCase().includes(q));
    return { list, temuCount, mixed, active };
  }

  function rowFor(p) {
    // A div, not a <button>: buttons lay out flex children unreliably.
    const row = el('div', 'row');
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openItem(p.id); }
    });
    let thumb;
    if (p.image) {
      thumb = el('img', 'thumb');
      thumb.loading = 'lazy';
      thumb.alt = '';
      thumb.src = p.image;
    } else thumb = el('div', 'thumb blank', '□');
    const body = el('div', 'row-text');
    const title = el('b', null, p.title);
    const opens = social.opens[p.id];
    const meta = el('small', null, [
      p.orderDate ? `Bought ${prettyDate(p.orderDate)}` : null,
      isTemu(p) ? 'Temu' : null,
      p.sharedCount ? `Shared ${p.sharedCount}×` : null,
      opens ? `Opened ${opens}×` : null,
      p.pick ? '★ Pick' : null,
    ].filter(Boolean).join(' · '));
    body.append(title, meta);
    const r = social.reactions[p.id];
    if (r && r.good + r.have) body.append(el('small', 'react', reactionLines(r)[0]));
    row.append(thumb, body);
    row.addEventListener('click', () => openItem(p.id));
    return row;
  }

  function render() {
    dropAutofill();
    const { list, temuCount, mixed, active } = visible();
    const chips = $('store-chips');
    chips.replaceChildren(...(mixed
      ? [['all', `All ${items.size}`], ['amazon', `Amazon ${items.size - temuCount}`], ['temu', `Temu ${temuCount}`]].map(([key, label]) => {
          const c = el('button', `chip${active === key ? ' on' : ''}`, label);
          c.addEventListener('click', () => { storeFilter = key; render(); });
          return c;
        })
      : []));
    $('rows').replaceChildren(...list.slice(0, 400).map(rowFor));
    show($('empty'), items.size === 0);
    const total = items.size;
    $('count').textContent = total
      ? list.length > 400
        ? `Showing 400 of ${list.length}. Search to narrow it down.`
        : `${list.length} of ${total} purchase${total === 1 ? '' : 's'}`
      : '';
    $('search').placeholder = `Search ${total} purchase${total === 1 ? '' : 's'}`;
  }

  // Password managers like to drop the account email into the search box,
  // which filters the list down to nothing. The box stays read-only until it
  // is actually clicked, and an autofilled email is thrown away.
  const search = $('search');
  search.addEventListener('focus', () => search.removeAttribute('readonly'));
  search.addEventListener('pointerdown', () => search.removeAttribute('readonly'));
  function dropAutofill() {
    if (user && search.value && search.value.trim().toLowerCase() === (user.email || '').toLowerCase()) {
      search.value = '';
      return true;
    }
    return false;
  }
  search.addEventListener('input', () => { dropAutofill(); render(); });
  search.addEventListener('change', () => { if (dropAutofill()) render(); });
  setInterval(() => { if (dropAutofill() && view === 'list') render(); }, 1500);
  $('empty-add').addEventListener('click', () => $('add-open').click());

  // ----------------------------------------------------------------- shared
  function badges() {
    const agreed = Object.values(social.reactions).reduce((n, r) => n + r.good + r.have, 0);
    return computeBadges({
      purchases: [...items.values()].map((p) => ({ ...p, sharedCount: p.sharedCount || 0, note: p.note || '' })),
      opens: social.opens,
      hasPicksPage: !!social.handle,
      socialShares: 0,
      friendsJoined: social.joined,
      reactions: agreed,
    });
  }
  function renderShared() {
    const all = badges();
    const earned = all.filter((b) => b.earned).length;
    const next = nextBadge(all);
    $('badge-count').textContent = `${earned} of ${all.length} badges`;
    $('badge-next').textContent = next ? `Next: ${next.name} (${next.how.charAt(0).toLowerCase()}${next.how.slice(1)})` : 'You have them all';
    const shared = [...items.values()].filter((p) => (p.sharedCount || 0) > 0).sort((a, b) => (b.lastSharedAt || 0) - (a.lastSharedAt || 0));
    $('shared-rows').replaceChildren(...shared.map(rowFor));
    show($('shared-empty'), !shared.length);
  }
  $('badges-open').addEventListener('click', () => {
    $('badge-grid').replaceChildren(...badges().map((b) => {
      const card = el('div', `badge${b.earned ? ' earned' : ''}`);
      card.append(el('span', 'badge-icon', BADGE_ICONS[b.icon] || '🏅'), el('b', null, b.name), el('small', null, b.how), el('small', 'badge-progress', remaining(b)));
      return card;
    }));
    $('badges').showModal();
  });

  // ------------------------------------------------------------------- feed
  function feedRow({ image, title, sub, note, href, head, menu, onOpen, foot }) {
    const row = el('div', 'row feed-row');
    const main = el(href ? 'a' : onOpen ? 'button' : 'div', 'feed-main');
    if (onOpen) main.addEventListener('click', onOpen);
    if (href) {
      main.href = href;
      main.target = '_blank';
      main.rel = 'noopener';
    }
    const thumb = image ? el('img', 'thumb') : el('div', 'thumb blank', '□');
    if (image) { thumb.src = image; thumb.alt = ''; thumb.loading = 'lazy'; }
    const body = el('div', 'row-text');
    body.append(el('b', null, title));
    if (note) body.append(el('small', 'quote', `“${note}”`));
    if (sub) body.append(el('small', null, sub));
    main.append(thumb, body);
    if (head || foot) {
      const wrap = el('div', 'feed-wrap');
      if (head) wrap.append(head);
      wrap.append(main);
      if (foot) wrap.append(foot);
      row.append(wrap);
    } else row.append(main);
    if (menu) row.append(menu);
    return row;
  }
  function personRow(p, buttons, sub) {
    const row = el('div', 'person-row');
    const av = el('span', 'avatar');
    avatarInto(av, p.photo, personName(p));
    const name = el('span', 'pname', personName(p));
    if (sub) name.append(el('small', null, sub));
    row.append(av, name);
    buttons.forEach(([label, cls, fn]) => {
      const b = el('button', `btn small ${cls}`.trim(), label);
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await fn(); } catch { say($('request-error'), REQUEST_WHY.offline); } finally { b.disabled = false; }
        renderFeed();
      });
      row.append(b);
    });
    return row;
  }

  function renderPeople() {
    $('my-code').textContent = social.shareKey ? inviteCode(social.shareKey) : '…';
    show($('incoming-box'), people.incoming.length > 0);
    $('incoming').replaceChildren(...people.incoming.map((p) => personRow(p, [
      ['Accept', '', () => acceptRequest(p.uid).then(loadFriendRecent)],
      ['Decline', 'ghost', () => declineRequest(p.uid)],
      ['Block', 'ghost danger', () => (confirm(`Block ${personName(p)}? They cannot send you requests again.`) ? blockPerson(p.uid) : null)],
    ], 'Wants to be friends')));
    show($('outgoing-box'), people.outgoing.length > 0);
    $('outgoing').replaceChildren(...people.outgoing.map((p) => personRow(p, [['Cancel', 'ghost', () => cancelRequest(p.uid)]], 'Request sent')));
    show($('people-box'), people.friends.length > 0);
    $('people').replaceChildren(...people.friends.map((p) => {
      const chip = el('button', 'friend-chip');
      const av = el('span', 'avatar');
      avatarInto(av, p.photo, personName(p));
      chip.append(av, el('span', null, personName(p)));
      chip.addEventListener('click', () => openPerson(p.uid));
      return chip;
    }));
  }

  function renderFeed() {
    show($('feed-friends'), feedMode === 'friends');
    show($('feed-community'), feedMode === 'community');
    renderPeople();
    // Friends you follow, as chips: tap for their page, Report or Remove.
    $('friend-chips').replaceChildren(...social.following.map((h) => {
      const f = friends[h];
      const chip = el('button', 'friend-chip');
      const av = el('span', 'avatar');
      avatarInto(av, f?.photo, f?.name || h);
      chip.append(av, el('span', null, f?.found === false ? `${h} (gone)` : f?.name || h));
      chip.addEventListener('click', () => openFriend(h));
      return chip;
    }));
    const posts = [];
    social.following.forEach((h) => {
      const f = friends[h];
      if (f?.found) f.picks.forEach((pick) => posts.push({ friend: f, pick, at: pick.at }));
    });
    people.friends.forEach((p) => (friendRecent[p.uid] || []).forEach((item) => posts.push({ person: p, item, at: item.at })));
    posts.sort((a, b) => b.at - a.at);
    $('friend-posts').replaceChildren(...posts.slice(0, 100).map(({ friend, pick, person, item }) => {
      if (person) {
        const head = el('button', 'feed-head');
        const av = el('span', 'avatar');
        avatarInto(av, person.photo, personName(person));
        head.append(av, el('span', null, `${personName(person)} bought${item.date ? ` · ${prettyDate(item.date)}` : ''}`));
        head.addEventListener('click', () => openPerson(person.uid));
        const open = () => openPost(person.uid, item.id);
        return feedRow({ image: item.image, title: shortTitle(item.title) || 'Something they bought', note: item.note, onOpen: open, head, foot: postBar(person.uid, item.id, item.title, open) });
      }
      const head = el('button', 'feed-head');
      const av = el('span', 'avatar');
      avatarInto(av, friend.photo, friend.name || friend.handle);
      head.append(av, el('span', null, `${friend.name || friend.handle}${pick.at ? ` · ${ago(pick.at)}` : ''}`));
      head.addEventListener('click', () => openFriend(friend.handle));
      return feedRow({ image: amazonImg(pick.image), title: pick.title || 'Something they liked', note: pick.note, href: pickUrl(friend, pick), head });
    }));
    show($('friends-empty'), !posts.length);
    $('friends-empty').textContent = social.following.length || people.friends.length
      ? 'When a friend shares their purchases or adds a pick, it shows up here.'
      : 'Add a friend with their friend code. Once they say yes, what they bought and recommend shows up here with their name.';

    const list = community.items.filter((i) => !hidden.includes(i.asin));
    $('community-rows').replaceChildren(...list.map((item) => {
      const menu = el('div', 'row-menu');
      const hide = el('button', 'link nomargin', 'Hide');
      hide.addEventListener('click', () => {
        hidden = [...new Set([...hidden, item.asin])].slice(-500);
        store.set('ib-community-hidden', hidden);
        renderFeed();
      });
      const report = el('a', 'link nomargin', 'Report');
      report.href = `mailto:${SUPPORT}?subject=${encodeURIComponent(`Report community share: ${item.asin}`)}&body=${encodeURIComponent(`Product: ${item.title}\nId: ${item.asin}\n\nWhat is wrong with it:\n`)}`;
      menu.append(hide, report);
      const row = feedRow({
        image: amazonImg(item.image),
        title: item.title || 'A product someone liked',
        sub: `${item.count > 1 ? `Recommended by ${item.count} people` : 'Recommended by someone who bought it'}${item.at ? ` · ${ago(item.at)}` : ''}`,
        href: communityUrl(item),
        menu,
      });
      const body = row.querySelector('.row-text');
      haveCount(item.asin).then((n) => { if (n) body.append(el('small', 'react', haveLine(n))); });
      return row;
    }));
    show($('community-empty'), !list.length);
    $('community-empty').textContent = community.error
      ? 'Could not load the community feed. Check your connection and tap Refresh.'
      : community.loaded ? 'Nothing shared yet. Be the first: open one of your purchases and turn on “Share with the community”.' : 'Loading…';
  }

  let openFriendHandle = null;
  function openFriend(handle) {
    openFriendHandle = handle;
    const f = friends[handle] || { handle, name: '', picks: [], photo: null, found: true };
    avatarInto($('friend-avatar'), f.photo, f.name || handle);
    $('friend-name').textContent = f.found === false ? `${handle}: this page is gone` : f.name || handle;
    $('friend-picks').replaceChildren(...f.picks.map((pick) =>
      feedRow({ image: amazonImg(pick.image), title: pick.title || 'Something they liked', note: pick.note, href: pickUrl(f, pick) })));
    $('friend').showModal();
  }
  $('friend-remove').addEventListener('click', () => {
    const h = openFriendHandle;
    if (!h || !confirm('Remove this friend? Their picks will no longer show in your Feed. They are not told.')) return;
    social = { ...social, following: social.following.filter((x) => x !== h) };
    delete friends[h];
    saveFollowing();
    $('friend').close();
    renderFeed();
  });
  $('friend-report').addEventListener('click', () => {
    const h = openFriendHandle;
    location.href = `mailto:${SUPPORT}?subject=${encodeURIComponent(`Report picks page: ${h}`)}&body=${encodeURIComponent(`Page: ${picksUrl(h)}\n\nWhat is wrong with it:\n`)}`;
  });

  $('request-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    say($('request-error'), ''); say($('request-notice'), '');
    const raw = $('request-input').value;
    if (!raw.trim()) return;
    const r = await sendFriendRequest(raw).catch(() => ({ ok: false, reason: 'offline' }));
    if (!r.ok) return say($('request-error'), REQUEST_WHY[r.reason] || REQUEST_WHY.offline);
    $('request-input').value = '';
    say($('request-notice'), r.accepted
      ? `You and ${personName(r.person)} are now friends.`
      : `Request sent to ${personName(r.person)}. You become friends when they say yes.`);
    if (r.accepted) await loadFriendRecent().catch(() => {});
    renderFeed();
  });
  const codeMessage = () => `Add me on iBought so we can see what each other bought. My friend code: ${inviteCode(social.shareKey)} ${inviteUrl(social.shareKey)}`;
  $('code-share').addEventListener('click', async () => {
    if (!social.shareKey) return;
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ text: codeMessage() }); } catch { /* closed */ }
    } else {
      await navigator.clipboard.writeText(codeMessage());
      say($('request-notice'), 'Copied. Paste it to a friend.');
    }
  });
  $('code-copy').addEventListener('click', async () => {
    if (!social.shareKey) return;
    await navigator.clipboard.writeText(inviteCode(social.shareKey));
    say($('request-notice'), 'Code copied.');
  });

  // A friend's shared purchases (mutual friends only; the rules enforce it).
  let personOpen = null; // { uid, person, items, cursor, more, error, loading }
  async function openPerson(uid) {
    const person = people.friends.find((f) => f.uid === uid) || { uid, name: '', photo: null };
    personOpen = { uid, person, items: [], cursor: null, more: false, error: false, loading: true };
    $('person-search').value = '';
    avatarInto($('person-avatar'), person.photo, personName(person));
    $('person-name').textContent = personName(person);
    renderPerson();
    $('person').showModal();
    await loadPersonPage();
  }
  async function loadPersonPage() {
    const cur = personOpen;
    if (!cur) return;
    cur.loading = true;
    renderPerson();
    try {
      const pg = await loadFriendShelf(cur.uid, cur.cursor);
      if (personOpen !== cur) return;
      cur.items = [...cur.items, ...pg.items];
      cur.cursor = pg.cursor;
      cur.more = pg.more;
    } catch {
      cur.error = true;
    }
    cur.loading = false;
    renderPerson();
  }
  function renderPerson() {
    const cur = personOpen;
    if (!cur) return;
    const q = $('person-search').value.trim().toLowerCase();
    const list = q ? cur.items.filter((i) => i.title.toLowerCase().includes(q)) : cur.items;
    $('person-sub').textContent = cur.items.length
      ? `${cur.items.length}${cur.more ? '+' : ''} purchase${cur.items.length === 1 ? '' : 's'} they share with friends`
      : 'Purchases they share with friends';
    $('person-rows').replaceChildren(...list.map((i) => {
      const open = () => { const o = cur.uid; $('person').close(); openPost(o, i.id); };
      return feedRow({
        image: i.image,
        title: shortTitle(i.title) || 'Something they bought',
        note: i.note,
        sub: i.date ? `Bought ${prettyDate(i.date)}` : null,
        onOpen: open,
        foot: postBar(cur.uid, i.id, i.title, open),
      });
    }));
    const empty = cur.loading && !cur.items.length ? 'Loading…'
      : cur.error ? 'Could not load. You may no longer be friends, or check your connection.'
        : !cur.items.length ? `${personName(cur.person)} isn’t sharing purchases yet.`
          : !list.length ? 'Nothing matches.' : '';
    say($('person-empty'), empty);
    show($('person-more'), cur.more && !cur.loading);
  }
  $('person-search').addEventListener('input', renderPerson);
  $('person-more').addEventListener('click', () => loadPersonPage());
  $('person').addEventListener('close', () => { personOpen = null; });
  $('person-remove').addEventListener('click', async () => {
    const cur = personOpen;
    if (!cur || !confirm(`Remove ${personName(cur.person)} as a friend? Neither of you will see the other’s purchases. They are not told.`)) return;
    await unfriend(cur.uid).catch(() => {});
    $('person').close();
    renderFeed();
  });
  $('person-block').addEventListener('click', async () => {
    const cur = personOpen;
    if (!cur || !confirm(`Block ${personName(cur.person)}? You stop being friends and they cannot send you requests again.`)) return;
    await blockPerson(cur.uid).catch(() => {});
    $('person').close();
    renderFeed();
  });
  $('person-report').addEventListener('click', () => {
    const cur = personOpen;
    if (!cur) return;
    location.href = `mailto:${SUPPORT}?subject=${encodeURIComponent(`Report a friend: ${personName(cur.person)}`)}&body=${encodeURIComponent(`Account id: ${cur.uid}\n\nWhat is wrong:\n`)}`;
  });

  // ------------------------------------------------------------------- item
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));
  $('item').addEventListener('close', () => { openId = null; });

  function current() {
    const p = items.get(openId);
    return p ? { ...p, note: $('item-note').value } : null;
  }

  function fillItem(resetNote) {
    const p = items.get(openId);
    if (!p) return;
    $('item-title').textContent = p.title;
    $('item-date').textContent = [p.orderDate ? `Bought ${prettyDate(p.orderDate)}` : '', isTemu(p) ? 'from Temu' : ''].filter(Boolean).join(' ');
    const img = $('item-img');
    if (p.image) { img.src = p.image; img.alt = p.title; show(img); } else show(img, false);
    if (resetNote) $('item-note').value = p.note || '';
    const lines = [];
    const opens = social.opens[p.id];
    const taps = social.taps[p.id];
    if (opens) lines.push(opens === 1 ? 'A friend opened your recommendation' : `Friends opened your recommendation ${opens} times`);
    if (taps) lines.push(taps === 1 ? `A friend went on to view it on ${isTemu(p) ? 'Temu' : 'Amazon'}` : `${taps} went on to view it on ${isTemu(p) ? 'Temu' : 'Amazon'}`);
    lines.push(...reactionLines(social.reactions[p.id]));
    const box = $('item-social');
    box.replaceChildren(...lines.map((l) => el('p', 'social-line', l)));
    const id = pageId(p);
    haveCount(id).then((n) => {
      if (n && openId === p.id && !box.querySelector('.haves')) box.append(el('p', 'social-line haves', haveLine(n)));
    });
    const text = shareText(current());
    $('item-preview').textContent = text;
    $('item-email').href = `mailto:?subject=${encodeURIComponent(shortTitle(p.title))}&body=${encodeURIComponent(text)}`;
    $('item-text').href = `sms:?&body=${encodeURIComponent(text)}`;
    show($('item-copylink'), !!(p.asin || p.temuId));
    const product = productLink(p);
    show($('item-product'), !!product);
    if (product) $('item-product').href = product;
    show($('item-share'), typeof navigator.share === 'function');
    show($('item-sender-label'), !store.get('ib-sender-name', null) && !cleanFirstName((social.name || '').split(' ')[0]));
    show($('item-pick-row'), !!p.asin);
    show($('item-community-row'), !!p.asin);
    show($('item-friends-row'), shelf.on);
    show($('item-toggles'), !!p.asin || shelf.on);
    const vis = friendsVisibility(p, shelf);
    $('item-friends').checked = vis.visible;
    // Friends' likes and comments on this purchase (only while friends can see it).
    const talkId = shelf.on && vis.visible ? shelfDocId(p.id) : null;
    show($('item-talk'), !!talkId);
    if (talkId) {
      const key = statsKey(user.uid, talkId);
      const drawTalk = () => {
        if (openId !== p.id) return;
        const st = statsCache.get(key)?.stats;
        const n = st ? st.likes.length : 0;
        const c = st ? st.comments : 0;
        const parts = [n ? `${n} ${n === 1 ? 'like' : 'likes'}` : '', c ? `${c} ${c === 1 ? 'comment' : 'comments'}` : ''].filter(Boolean);
        $('item-talk-hint').textContent = parts.length ? parts.join(' · ') : 'None yet. Open to see what friends see.';
      };
      if (!statsWaiters.has(key)) statsWaiters.set(key, new Set());
      statsWaiters.get(key).add(drawTalk);
      drawTalk();
      loadStats(user.uid, talkId);
      $('item-talk').onclick = () => { $('item').close(); openPost(user.uid, talkId); };
    }
    $('item-friends-hint').textContent = {
      shown: 'Your friends can see it',
      hidden: 'You hid it from friends',
      personal: 'Hidden automatically: the name looks personal',
      new: 'New purchase: hidden until you show it',
      off: '',
    }[vis.why];
    $('item-pick').checked = !!p.pick;
    $('item-community').checked = !!p.community;
    $('pick-hint').textContent = social.handle ? `Public at ibought.online/u/#${social.handle}` : 'Set up your page under Account';
  }

  function openItem(id) {
    openId = id;
    say($('item-notice'), ''); say($('item-error'), '');
    $('item-sender').value = '';
    fillItem(true);
    $('item').showModal();
  }

  let noteTimer = null;
  $('item-note').addEventListener('input', () => {
    fillItem(false);
    const id = openId;
    const note = $('item-note').value;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      save(id, { note }).then(() => { if (items.get(id)?.pick) publishSoon(); }).catch(() => {});
    }, 700);
  });
  $('item-sender').addEventListener('input', () => {
    // Typed here, kept for every later share (changeable under Account).
    store.set('ib-sender-name', cleanFirstName($('item-sender').value));
    $('item-preview').textContent = shareText(current());
    const text = shareText(current());
    $('item-email').href = `mailto:?subject=${encodeURIComponent(shortTitle(items.get(openId)?.title || ''))}&body=${encodeURIComponent(text)}`;
    $('item-text').href = `sms:?&body=${encodeURIComponent(text)}`;
  });

  async function recordShare() {
    const p = items.get(openId);
    if (!p) return;
    await save(p.id, { note: $('item-note').value, sharedCount: (p.sharedCount || 0) + 1, lastSharedAt: Date.now() });
  }

  $('item-copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(shareText(current()));
    say($('item-notice'), 'Message copied. Paste it wherever you like.');
    recordShare().catch(() => {});
  });
  $('item-copylink').addEventListener('click', async () => {
    await navigator.clipboard.writeText(linkFor(current()));
    say($('item-notice'), 'Link copied.');
  });
  $('item-share').addEventListener('click', async () => {
    try {
      await navigator.share({ text: shareText(current()) });
      recordShare().catch(() => {});
    } catch { /* closed without sharing */ }
  });
  $('item-email').addEventListener('click', () => recordShare().catch(() => {}));
  $('item-text').addEventListener('click', () => recordShare().catch(() => {}));

  $('item-pick').addEventListener('change', async () => {
    const p = items.get(openId);
    if (!p) return;
    const on = $('item-pick').checked;
    say($('item-error'), '');
    try {
      await save(p.id, { pick: on, pickedAt: on ? Date.now() : null });
      publishSoon();
      if (on && !social.handle) say($('item-notice'), 'Saved as a pick. Set up your picks page under Account to show it.');
    } catch {
      $('item-pick').checked = !on;
      say($('item-error'), 'Could not update. Check your connection and try again.');
    }
  });
  $('item-friends').addEventListener('change', async () => {
    const p = items.get(openId);
    if (!p) return;
    const on = $('item-friends').checked;
    say($('item-error'), '');
    try {
      await save(p.id, { friends: on ? 'show' : 'hide' });
    } catch {
      $('item-friends').checked = !on;
      say($('item-error'), 'Could not update. Check your connection and try again.');
    }
  });
  $('item-community').addEventListener('change', async () => {
    const p = items.get(openId);
    if (!p || !p.asin) return;
    const on = $('item-community').checked;
    say($('item-error'), '');
    try {
      await (on ? postToCommunity(p) : removeFromCommunity(p));
      community.loaded = false;
    } catch {
      $('item-community').checked = !on;
      say($('item-error'), 'Could not update. Check your connection and try again.');
    }
  });

  $('item-remove').addEventListener('click', async () => {
    if (!confirm('Remove this purchase from your list? Nothing changes on Amazon or Temu.')) return;
    const id = openId;
    const wasPick = items.get(id)?.pick;
    $('item').close();
    await setDoc(ref(id), { id, deleted: true, updatedAt: Date.now() }, { merge: true });
    if (wasPick) publishSoon();
  });

  // -------------------------------------------------------------------- add
  $('add-open').addEventListener('click', () => {
    say($('add-error'), ''); say($('add-notice'), '');
    $('add').showModal();
  });

  function newItem(asin, title, orderDate, source) {
    const now = Date.now();
    return {
      id: asin, asin, title, image: null, orderDate: orderDate || null, source,
      note: '', sharedCount: 0, lastSharedAt: null, friends: null, addedAt: now, updatedAt: now, deleted: false,
    };
  }

  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    say($('add-error'), ''); say($('add-notice'), '');
    const title = $('add-title').value.trim();
    const url = firstUrl($('add-link').value);
    const asin = url ? asinFromUrl(url) : null;
    if (!title) return say($('add-error'), 'Give it a name so you can find it later.');
    if (!asin) {
      return say($('add-error'), 'Use the full product link from Amazon’s address bar (it contains /dp/ and a 10-character code). Short a.co links only work in the iPhone app.');
    }
    const existing = items.get(asin);
    if (existing) await save(asin, { title });
    else await setDoc(ref(asin), newItem(asin, title, null, 'manual'));
    $('add-link').value = ''; $('add-title').value = '';
    say($('add-notice'), existing ? 'That item was already in your list; its name is updated.' : 'Added to your purchases.');
  });

  $('add-file').addEventListener('change', async () => {
    say($('add-error'), ''); say($('add-notice'), '');
    const file = $('add-file').files[0];
    if (!file) return;
    const { items: parsed, error } = readOrderFile(new Uint8Array(await file.arrayBuffer()));
    $('add-file').value = '';
    if (error) return say($('add-error'), error);
    const fresh = parsed.filter((it) => !items.has(it.asin));
    for (let i = 0; i < fresh.length; i += BATCH) {
      const batch = writeBatch(db);
      fresh.slice(i, i + BATCH).forEach((it) => batch.set(ref(it.asin), newItem(it.asin, it.title, it.orderDate, 'file')));
      await batch.commit();
    }
    say($('add-notice'), `${fresh.length} new purchase${fresh.length === 1 ? '' : 's'} added (${parsed.length - fresh.length} already in your list).`);
  });

  // ---------------------------------------------------------------- account
  const providers = () => (user?.providerData || []).map((p) => p.providerId);

  function fillPageForm() {
    $('page-name').value = social.name || '';
    $('page-handle').value = social.handle || '';
    $('page-tag').value = social.tag || '';
    $('tag-check').checked = !!social.tag;
  }
  function renderMe() {
    $('me-email').textContent = user.email || 'Your account';
    avatarInto($('me-avatar'), social.photo, social.name || user.email);
    show($('photo-remove'), !!social.photo);
    const name = senderName();
    if (document.activeElement !== $('sender-name')) $('sender-name').value = store.get('ib-sender-name', null) || '';
    $('sender-name').placeholder = name || 'Your first name';
    $('sender-example').textContent = name || 'Dan';
    $('shelf-on').checked = shelf.on;
    $('shelf-hold').checked = shelf.holdNew;
    if (shelf.on) {
      const all = [...items.values()];
      const n = all.filter((p) => friendsVisibility(p, shelf).visible).length;
      $('shelf-status').textContent = `${n} of ${all.length} visible to ${people.friends.length} friend${people.friends.length === 1 ? '' : 's'}`;
    } else $('shelf-status').textContent = 'Off: friends see nothing from your list';
    show($('invite-panel'), !!social.shareKey);
    if (social.shareKey) {
      $('invite-code').textContent = inviteCode(social.shareKey);
      $('invite-joined').textContent = social.joined === 0 ? 'No friends have joined yet' : social.joined === 1 ? '1 friend has joined' : `${social.joined} friends have joined`;
    }
    const picks = [...items.values()].filter((p) => p.pick && p.asin).length;
    const handle = normalizeHandle($('page-handle').value);
    $('page-status').textContent = `${handle ? `ibought.online/u/#${handle}` : 'Pick a link name of 3 to 20 characters.'} · ${picks} pick${picks === 1 ? '' : 's'} chosen`;
    $('page-save').textContent = social.handle ? 'Update my page' : 'Create my page';
    show($('page-actions'), !!social.handle);
    show($('page-remove'), !!social.handle);
    if (social.handle) $('page-view').href = picksUrl(social.handle);
    show($('tag-check-label'), !!$('page-tag').value.trim());
    // Password accounts confirm with the password; Google ones with a Google window.
    show($('delete-password-label'), providers().includes('password'));
  }
  $('page-handle').addEventListener('input', () => {
    $('page-handle').value = normalizeHandle($('page-handle').value);
    renderMe();
  });
  $('page-tag').addEventListener('input', () => {
    $('page-tag').value = $('page-tag').value.replace(/\s/g, '').toLowerCase();
    show($('tag-check-label'), !!$('page-tag').value.trim());
  });

  $('page-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    say($('page-error'), ''); say($('page-notice'), '');
    $('page-save').disabled = true;
    try {
      const t = $('page-tag').value.trim();
      if (t && !cleanTag(t)) throw { code: 'picks/tag' };
      if (t && !$('tag-check').checked) throw { code: 'picks/tag-listed' };
      await savePicksPage($('page-handle').value, $('page-name').value, t || null);
      say($('page-notice'), 'Your picks page is live.');
      renderMe();
    } catch (err) {
      say($('page-error'), friendlyAuthError(err));
    } finally {
      $('page-save').disabled = false;
    }
  });
  $('page-copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(picksUrl(social.handle));
    say($('page-notice'), 'Link copied.');
  });
  $('page-remove').addEventListener('click', async () => {
    if (!confirm('Take your picks page down? The link stops working. Your picks stay marked in your list.')) return;
    try {
      await removePicksPage();
      say($('page-notice'), 'Your picks page is down.');
      renderMe();
    } catch (err) {
      say($('page-error'), friendlyAuthError(err));
    }
  });

  $('photo-btn').addEventListener('click', () => $('photo-file').click());
  $('photo-file').addEventListener('change', async () => {
    say($('photo-error'), '');
    const file = $('photo-file').files[0];
    $('photo-file').value = '';
    if (!file) return;
    try {
      await setProfilePhoto(await photoFromFile(file));
      syncCard().catch(() => {});
      renderMe();
    } catch (err) {
      say($('photo-error'), friendlyAuthError(err));
    }
  });
  $('photo-remove').addEventListener('click', async () => {
    try { await setProfilePhoto(null); syncCard().catch(() => {}); renderMe(); } catch (err) { say($('photo-error'), friendlyAuthError(err)); }
  });

  $('sender-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = $('sender-name').value.trim();
    if (!raw) {
      store.set('ib-sender-name', null);
      say($('sender-notice'), 'Name removed from new shares.');
    } else {
      const name = setSenderName(raw);
      say($('sender-notice'), name ? `Friends will see “${name} bought this”.` : 'Use letters only, up to 20.');
    }
    syncCard().catch(() => {});
    renderMe();
  });

  $('shelf-on').addEventListener('change', async () => {
    const on = $('shelf-on').checked;
    say($('shelf-error'), '');
    try {
      await saveShelfSettings({ on });
      renderMe();
      if (on) openReview();
    } catch {
      $('shelf-on').checked = !on;
      say($('shelf-error'), 'Could not update. Check your connection and try again.');
    }
  });
  $('shelf-hold').addEventListener('change', async () => {
    const holdNew = $('shelf-hold').checked;
    say($('shelf-error'), '');
    try {
      await saveShelfSettings({ holdNew });
      renderMe();
    } catch {
      $('shelf-hold').checked = !holdNew;
      say($('shelf-error'), 'Could not update. Check your connection and try again.');
    }
  });

  // Review what friends see: every item with a Show / Hide button.
  let reviewFilter = 'all';
  const REVIEW_MAX = 300;
  const WHY_TEXT = {
    personal: 'Hidden: the name looks personal',
    new: 'Hidden: new, not checked yet',
    hidden: 'Hidden by you',
    shown: 'Friends see it',
    off: 'Sharing is off',
  };
  // While sharing is off, show what friends WOULD see once it is on.
  const asIfOn = () => (shelf.on ? shelf : { ...shelf, on: true });
  function reviewList() {
    const q = $('review-search').value.trim().toLowerCase();
    let list = sortedList().map((p) => ({ p, v: friendsVisibility(p, asIfOn()) }));
    if (reviewFilter === 'visible') list = list.filter((x) => x.v.visible);
    if (reviewFilter === 'hidden') list = list.filter((x) => !x.v.visible);
    if (q) list = list.filter((x) => x.p.title.toLowerCase().includes(q));
    return list;
  }
  function renderReview() {
    const all = sortedList();
    const shown = all.filter((p) => friendsVisibility(p, asIfOn()).visible).length;
    $('review-summary').textContent = `${shelf.on ? '' : 'Sharing is off. Once it is on: '}${shown} of ${all.length} purchases visible to friends, ${all.length - shown} hidden.`;
    $('review-chips').replaceChildren(...[['all', 'All'], ['visible', 'Visible'], ['hidden', 'Hidden']].map(([key, label]) => {
      const c = el('button', `chip${reviewFilter === key ? ' on' : ''}`, label);
      c.addEventListener('click', () => { reviewFilter = key; renderReview(); });
      return c;
    }));
    const list = reviewList();
    $('review-rows').replaceChildren(...list.slice(0, REVIEW_MAX).map(({ p, v }) => {
      const row = el('div', 'row');
      const thumb = p.image ? el('img', 'thumb') : el('div', 'thumb blank', '□');
      if (p.image) { thumb.src = p.image; thumb.alt = ''; thumb.loading = 'lazy'; }
      const body = el('div', 'row-text');
      body.append(el('b', null, p.title), el('small', 'why', WHY_TEXT[v.why]));
      const btn = el('button', `vis-btn${v.visible ? ' shown' : ''}`, v.visible ? 'Hide' : 'Show');
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        await save(p.id, { friends: v.visible ? 'hide' : 'show' }).catch(() => { btn.disabled = false; });
      });
      row.append(thumb, body, btn);
      return row;
    }));
    say($('review-more'), list.length > REVIEW_MAX
      ? `Showing ${REVIEW_MAX} of ${list.length}. Search to find the rest; the Hide all and Show all buttons apply to all ${list.length}.`
      : '');
  }
  function openReview() {
    reviewFilter = 'all';
    $('review-search').value = '';
    renderReview();
    $('review').showModal();
  }
  $('review-open').addEventListener('click', openReview);
  $('review-search').addEventListener('input', renderReview);
  $('review-hide-all').addEventListener('click', async () => {
    const ids = reviewList().filter((x) => x.v.visible).map((x) => x.p.id);
    if (ids.length && confirm(`Hide ${ids.length} purchase${ids.length === 1 ? '' : 's'} from friends?`)) await setFriendsMany(ids, 'hide').catch(() => {});
  });
  $('review-show-all').addEventListener('click', async () => {
    const ids = reviewList().filter((x) => !x.v.visible).map((x) => x.p.id);
    if (ids.length && confirm(`Show ${ids.length} purchase${ids.length === 1 ? '' : 's'} to friends? This includes any whose names look personal.`)) await setFriendsMany(ids, 'show').catch(() => {});
  });

  const inviteMessage = () => `I use iBought to send friends the exact things I buy. Join me: ${inviteUrl(social.shareKey)}`;
  $('invite-share').addEventListener('click', async () => {
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ text: inviteMessage() }); } catch { /* closed */ }
    } else {
      await navigator.clipboard.writeText(inviteMessage());
      say($('invite-notice'), 'Invite copied. Paste it to a friend.');
    }
  });
  $('invite-copy').addEventListener('click', async () => {
    await navigator.clipboard.writeText(inviteUrl(social.shareKey));
    say($('invite-notice'), 'Invite link copied.');
  });

  $('wipe').addEventListener('click', async () => {
    if (!confirm(`Delete all ${items.size} purchases, notes and share counts from your account and your signed-in phones? This cannot be undone.`)) return;
    const ids = [...items.keys()];
    const now = Date.now();
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = writeBatch(db);
      ids.slice(i, i + BATCH).forEach((id) => batch.set(ref(id), { id, deleted: true, updatedAt: now }, { merge: true }));
      await batch.commit();
    }
    publishSoon();
  });

  $('delete-account').addEventListener('click', async () => {
    say($('account-error'), '');
    const methods = providers();
    const password = $('delete-password').value;
    if (methods.includes('password') && !password) return say($('account-error'), 'Enter your password to confirm.');
    if (!methods.includes('password') && !methods.includes('google.com')) {
      return say($('account-error'), 'This account signs in with Apple. Delete it in the iBought iPhone app (Settings, then your account).');
    }
    if (!confirm('Permanently delete your iBought account, your picks page and everything stored in it? This cannot be undone.')) return;
    try {
      if (methods.includes('password')) await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
      else await reauthenticateWithPopup(user, new GoogleAuthProvider());
      if (unsubscribe) { unsubscribe(); unsubscribe = null; }
      const uid = user.uid;
      // My likes, comments and alerts first (finding them needs no friendship).
      await deletePostsData(uid).catch(() => {});
      // Friends both ways, requests, card, friend code, and what friends could see.
      await deletePeopleData(uid).catch(() => {});
      // Public page and the records that carry this account's share key.
      if (social.handle) await deleteDoc(doc(db, 'profiles', social.handle)).catch(() => {});
      await deleteDoc(doc(db, 'joins', uid)).catch(() => {});
      if (social.shareKey) {
        for (const name of ['opens', 'taps', 'joins', 'reactions']) {
          const snap = await getDocs(query(collection(db, name), where('k', '==', social.shareKey))).catch(() => null);
          if (snap) await Promise.all(snap.docs.map((d) => deleteDoc(d.ref).catch(() => {})));
        }
      }
      // Anything shared with the community feed (the post first: the rule
      // that allows deleting it reads the private record).
      const posts = await getDocs(collection(db, 'users', uid, 'posts')).catch(() => null);
      for (const p of posts ? posts.docs : []) {
        await deleteDoc(doc(db, 'community', String(p.data().id))).catch(() => {});
        await deleteDoc(p.ref).catch(() => {});
      }
      const snap = await getDocs(collection(db, 'users', uid, 'purchases'));
      for (let i = 0; i < snap.docs.length; i += BATCH) {
        const batch = writeBatch(db);
        snap.docs.slice(i, i + BATCH).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
      await deleteDoc(doc(db, 'users', uid));
      await deleteUser(user);
    } catch (err) {
      if (err && err.code === 'auth/popup-closed-by-user') return;
      say($('account-error'), friendlyAuthError(err));
    }
  });
}
