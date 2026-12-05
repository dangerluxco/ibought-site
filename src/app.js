// iBought web app (ibought.online/app). Same account and same data as the
// iPhone app, so people without an iPhone (Android, computers) get the same
// iBought: list, sharing with open counts and reactions, picks page, profile
// photo, invites, badges, Friends and Community feeds.
//   users/{uid}/purchases/{id}  Purchase fields + updatedAt (ms) + deleted
// Every write sets updatedAt = now; the newer edit wins on every device.
// A removed item stays as a { deleted: true } marker so phones drop it too.
// Ports of ibought-app/services/{social,friends,community}.ts: keep in step.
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
  collection,
  deleteDoc,
  doc,
  getCountFromServer,
  getDoc,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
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
import { parseOrderHistoryCsv } from './generated/csv.js';
import { temuProductUrl, temuShareUrl } from './generated/temu.js';

// Dan's wording; must match SHARE_LEAD in ibought-app/services/share.ts.
const SHARE_LEAD = 'Check out what iBought Online! I highly recommend it:';
const SUPPORT = 'support@ibought.online';
const BATCH = 400;
const MAX_PICKS = 60;
const MAX_FRIENDS = 50;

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
    show($('auth'), !u);
    show($('apptabs'), !!u);
    show($('signout'), !!u);
    say($('who'), u ? u.email : '');
    if (!u) {
      document.querySelectorAll('.view').forEach((v) => show(v, false));
      return;
    }
    setView(viewFromHash());
    setDoc(doc(db, 'users', u.uid), { email: u.email || null }, { merge: true }).catch(() => {});
    listen();
    refreshSocial().catch(() => {});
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
    const data = (await getDoc(userRef)).data() || {};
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
    fillPageForm();
    renderView();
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
      feedLoading = Promise.all([refreshFriends().catch(() => {}), refreshCommunity()]).finally(() => {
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
  function feedRow({ image, title, sub, note, href, head, menu }) {
    const row = el('div', 'row feed-row');
    const main = el('a', 'feed-main');
    main.href = href;
    main.target = '_blank';
    main.rel = 'noopener';
    const thumb = image ? el('img', 'thumb') : el('div', 'thumb blank', '□');
    if (image) { thumb.src = image; thumb.alt = ''; thumb.loading = 'lazy'; }
    const body = el('div', 'row-text');
    body.append(el('b', null, title));
    if (note) body.append(el('small', 'quote', `“${note}”`));
    if (sub) body.append(el('small', null, sub));
    main.append(thumb, body);
    if (head) {
      const wrap = el('div', 'feed-wrap');
      wrap.append(head, main);
      row.append(wrap);
    } else row.append(main);
    if (menu) row.append(menu);
    return row;
  }
  function renderFeed() {
    show($('feed-friends'), feedMode === 'friends');
    show($('feed-community'), feedMode === 'community');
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
      if (f?.found) f.picks.forEach((pick) => posts.push({ friend: f, pick }));
    });
    posts.sort((a, b) => b.pick.at - a.pick.at);
    $('friend-posts').replaceChildren(...posts.slice(0, 100).map(({ friend, pick }) => {
      const head = el('button', 'feed-head');
      const av = el('span', 'avatar');
      avatarInto(av, friend.photo, friend.name || friend.handle);
      head.append(av, el('span', null, `${friend.name || friend.handle}${pick.at ? ` · ${ago(pick.at)}` : ''}`));
      head.addEventListener('click', () => openFriend(friend.handle));
      return feedRow({ image: amazonImg(pick.image), title: pick.title || 'Something they liked', note: pick.note, href: pickUrl(friend, pick), head });
    }));
    show($('friends-empty'), !posts.length);
    $('friends-empty').textContent = social.following.length
      ? 'When a friend adds an item to their picks page, it shows up here.'
      : 'Follow a friend with their picks link, and the items they recommend show up here with their name.';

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
    show($('item-toggles'), !!p.asin);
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
      note: '', sharedCount: 0, lastSharedAt: null, addedAt: now, updatedAt: now, deleted: false,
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
    const { items: parsed, error } = parseOrderHistoryCsv(await file.text());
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
      renderMe();
    } catch (err) {
      say($('photo-error'), friendlyAuthError(err));
    }
  });
  $('photo-remove').addEventListener('click', async () => {
    try { await setProfilePhoto(null); renderMe(); } catch (err) { say($('photo-error'), friendlyAuthError(err)); }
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
    renderMe();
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
