// GENERATED from ibought-app/utils/temu.ts by scripts/sync-lib.js. Do not edit.
// Temu import helpers. Pure, no React Native imports: scripts/test-parsers.js
// runs this file under Node.
//
// How the import works (checked against Dan's own signed-in temu.com on
// 2026-12-04): temu.com/bgt_orders.html draws nothing useful in its HTML. The
// page fetches its own order list from /api/bg/aristotle/user_order_list (10
// orders a page, "View more" fetches the next). Those calls carry Temu's own
// anti-bot signatures, so we never call the API ourselves: TEMU_HOOK_JS only
// listens to the answers the page receives and passes them to the app, and
// TEMU_DRIVER_JS presses "View more" when the app asks. Same rule as Amazon:
// the user signs in on Temu's own page, the app never sees the password, and
// the list stays on the phone.
import { cleanFirstName, shortTitle } from './amazon.js';
export const TEMU_ORDERS_URL = 'https://www.temu.com/bgt_orders.html';
/** The product on Temu, for the user's own viewing and plain shares. Never carries a tag. */
export function temuProductUrl(goodsId) {
    return `https://www.temu.com/goods.html?goods_id=${goodsId}`;
}
/**
 * The image part of a Temu share link: the path on img.kwcdn.com with "/"
 * written as "~" (the page and share-server turn it back). Null for any other host.
 */
export function temuImageToken(url) {
    const m = typeof url === 'string' ? url.match(/^https:\/\/img\.kwcdn\.com\/([^?#]+)/) : null;
    if (!m)
        return null;
    const token = m[1].replace(/\//g, '~');
    return /^[A-Za-z0-9_.~-]{6,140}$/.test(token) && !token.includes('..') ? token : null;
}
/**
 * The outgoing link for a Temu item: our recommendation page, like Amazon's
 * (see shareUrlFor in utils/amazon.ts), at go.ibought.online/r/T<goods id>/<name>/<image>.
 * The page shows "View on Temu" with NO affiliate tag (Temu has not approved the app).
 */
export function temuShareUrl(goodsId, title, image, shareKey, by) {
    const slug = shortTitle(title)
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
    const token = temuImageToken(image);
    const key = shareKey && /^[a-z0-9]{10}$/.test(shareKey) ? shareKey : null;
    const path = [`T${goodsId}`, slug || '-', ...(token ? [token] : [])].join('/');
    const name = cleanFirstName(by);
    const query = name ? `?by=${encodeURIComponent(name)}` : '';
    return `https://go.ibought.online/r/${path}${query}${key ? `#${key}` : ''}`;
}
const pad = (n) => String(n).padStart(2, '0');
/** Temu's order time is Unix seconds; the purchase date is the buyer's local day. */
function dayFromSeconds(t) {
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0)
        return null;
    const d = new Date(n * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** Temu's list thumbnails are small; its image host resizes on request. */
export function largerTemuImage(url) {
    if (typeof url !== 'string' || !/^https:\/\/[a-z0-9.-]*kwcdn\.com\//i.test(url))
        return null;
    const base = url.split('?')[0];
    return `${base}?imageView2/2/w/500/q/80`;
}
/**
 * One user_order_list answer → the items in it. Canceled orders are left out
 * (nothing was bought). Each goods_id once, newest order date kept.
 */
export function parseTemuOrderList(text) {
    let j;
    try {
        j = JSON.parse(text);
    }
    catch {
        return null;
    }
    const root = (j && typeof j === 'object' && 'result' in j ? j.result : j);
    if (!root || !Array.isArray(root.view_orders))
        return null;
    const byId = new Map();
    for (const order of root.view_orders) {
        if (!order || typeof order !== 'object')
            continue;
        if (/cancel/i.test(String(order.status_prompt ?? '')))
            continue;
        const day = dayFromSeconds(order.parent_order_time);
        const lines = Array.isArray(order.order_list) ? order.order_list : [];
        for (const line of lines) {
            if (/cancel/i.test(String(line?.desc ?? '')))
                continue;
            const g = (line?.order_goods ?? null);
            if (!g)
                continue;
            // goods_id is 15 digits: still exact as a JS number, kept as a string.
            const id = String(g.goods_id ?? '').trim();
            const title = String(g.goods_name ?? '').replace(/\s+/g, ' ').trim();
            if (!/^\d{6,20}$/.test(id) || !title)
                continue;
            const prev = byId.get(id);
            if (!prev)
                byId.set(id, { temuId: id, title, image: largerTemuImage(g.thumb_url), orderDate: day });
            else if (day && (!prev.orderDate || day > prev.orderDate))
                prev.orderDate = day;
        }
    }
    return { items: [...byId.values()], hasNext: root.has_next_page === true };
}
// Runs before Temu's page scripts, on every page load inside the web view.
// Listens (only) to the page's own order-list answers. Plain ES5: injected as a
// string, not compiled.
export const TEMU_HOOK_JS = `
(function () {
  if (window.__ibTemuHooked) return;
  window.__ibTemuHooked = true;
  var LIST = /\\/api\\/bg\\/aristotle\\/user_order_list/;
  function post(o) {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(o)); } catch (e) {}
  }
  try {
    var open = XMLHttpRequest.prototype.open;
    var send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) { this.__ibUrl = String(u || ''); return open.apply(this, arguments); };
    XMLHttpRequest.prototype.send = function () {
      var x = this;
      if (LIST.test(x.__ibUrl || '')) {
        x.addEventListener('load', function () {
          try { post({ type: 'temu-orders', body: String(x.responseText || '') }); } catch (e) {}
        });
      }
      return send.apply(this, arguments);
    };
  } catch (e) {}
  try {
    var f = window.fetch;
    if (f) {
      window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var p = f.apply(this, arguments);
        if (LIST.test(url)) {
          p.then(function (r) { r.clone().text().then(function (t) { post({ type: 'temu-orders', body: t }); }); }).catch(function () {});
        }
        return p;
      };
    }
  } catch (e) {}
})();
true;
`;
// Runs after each page load: says whether Temu wants the user to sign in, and
// gives the app a way to press "View more".
export const TEMU_DRIVER_JS = `
(function () {
  function post(o) {
    try { window.ReactNativeWebView.postMessage(JSON.stringify(o)); } catch (e) {}
  }
  function visible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  function leaf(re) {
    var all = document.querySelectorAll('div,span,a,button,p,h1,h2');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.children.length === 0 && re.test((el.textContent || '').trim()) && visible(el)) return el;
    }
    return null;
  }
  window.__ibMore = function () {
    var b = leaf(/^View more$/i);
    if (!b) { post({ type: 'temu-nomore' }); return; }
    b.scrollIntoView({ block: 'center' });
    b.click();
  };
  var checks = 0;
  function check() {
    checks++;
    var onOrders = /bgt_orders/.test(location.pathname);
    var signIn = leaf(/^Sign in \\/ Register$/i) || document.querySelector('input[type="password"]') ||
      /login|sign_in|signin/i.test(location.pathname);
    if (signIn) { post({ type: 'signin', url: location.href }); return; }
    if (!onOrders) { post({ type: 'other', url: location.href }); return; }
    if (checks < 8) setTimeout(check, 1500);
  }
  setTimeout(check, 1200);
})();
true;
`;
