// Charts use the same font as the app
if (window.Chart) Chart.defaults.font.family = 'Arial, Helvetica, sans-serif';
/* ════════════════════════════════════════
   CONFIG + GLOBALS
════════════════════════════════════════ */
const SUPABASE_URL  = 'https://uaqakssusydpjzrcznhb.supabase.co';
const SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVhcWFrc3N1c3lkcGp6cmN6bmhiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg3NDM3ODUsImV4cCI6MjA5NDMxOTc4NX0.OM0XBJsFb6hlLKXLoNpahuH4zzGcnNR3W-bzKfKPZ-w';
const API_BASE      = 'https://uaqakssusydpjzrcznhb.supabase.co/functions/v1/api';
const ALLOWED_DOMAINS = ['ukpos.com'];

let sb, currentUser, currentProfile;
/* ── Scroll bar above a wide table: a thin bar that mirrors the table box's sideways scroll ── */
function topScrollSync(tableWrapId, barId) {
  const wrap = document.querySelector('#' + tableWrapId + ' .tw'), bar = $(barId);
  if (!wrap || !bar) return;
  const tbl = wrap.querySelector('table');
  const wide = tbl && tbl.scrollWidth > wrap.clientWidth + 2;
  bar.style.display = wide ? '' : 'none';
  if (!wide) return;
  bar.firstElementChild.style.width = tbl.scrollWidth + 'px';
  bar.scrollLeft = wrap.scrollLeft;
  if (wrap._topBar === bar) return;                 // already linked
  wrap._topBar = bar;
  let lock = false;
  bar.addEventListener('scroll', () => { if (lock) { lock = false; return; } lock = true; wrap.scrollLeft = bar.scrollLeft; });
  wrap.addEventListener('scroll', () => { if (lock) { lock = false; return; } lock = true; bar.scrollLeft = wrap.scrollLeft; });
}
window.addEventListener('resize', () => topScrollSync('cs-table', 'cs-scroll-top'));

/* ── Shared pager: per page 10 / 20 / 50 / 100 / All (0 = All), remembered per table ── */
const PAGE_SIZES = [10, 20, 50, 100, 0];
function pagerLoad(key, dflt) {
  try { const v = localStorage.getItem('pw_pp_' + key); if (v !== null && PAGE_SIZES.includes(+v)) return +v; } catch (e) {}
  return dflt;
}
function pagerSave(key, v) { try { localStorage.setItem('pw_pp_' + key, String(v)); } catch (e) {} }
// sizeFn(n) and pageFn(n) are global function names the pager's controls call.
function pagerHtml(total, page, limit, sizeFn, pageFn, noun = '') {
  const pages = limit ? Math.max(1, Math.ceil(total / limit)) : 1;
  page = Math.min(Math.max(1, page), pages);
  const from = total ? (limit ? (page - 1) * limit + 1 : 1) : 0;
  const to = limit ? Math.min(total, page * limit) : total;
  const btn = (label, n, on, title) => `<button class="btn sm${n === page && on === 'cur' ? ' prim' : ''}" ${on === 'off' || on === 'cur' ? 'disabled' : `onclick="${pageFn}(${n})"`} title="${title || ''}" style="min-width:30px${on === 'cur' ? ';opacity:1;cursor:default' : ''}">${label}</button>`;
  let nums = [];
  if (pages > 1) {
    const want = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2].filter(n => n >= 1 && n <= pages));
    let prev = 0;
    [...want].sort((a, b) => a - b).forEach(n => {
      if (n - prev > 1) nums.push('<span style="padding:0 2px;color:var(--t3)">…</span>');
      nums.push(btn(n, n, n === page ? 'cur' : 'on', 'Page ' + n));
      prev = n;
    });
  }
  return `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
      <span>${from.toLocaleString('en-GB')}–${to.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')}${noun ? ' ' + noun : ''}</span>
      <label style="display:flex;align-items:center;gap:6px">Per page
        <select onchange="${sizeFn}(+this.value)" style="padding:3px 6px;border-radius:5px;border:1px solid var(--bm);background:var(--surface);font-size:11px">
          ${PAGE_SIZES.map(n => `<option value="${n}" ${n === limit ? 'selected' : ''}>${n || 'All'}</option>`).join('')}
        </select></label>
    </div>
    ${pages > 1 ? `<div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap">
      ${btn('«', 1, page > 1 ? 'on' : 'off', 'First page')}${btn('‹', page - 1, page > 1 ? 'on' : 'off', 'Previous page')}
      ${nums.join('')}
      ${btn('›', page + 1, page < pages ? 'on' : 'off', 'Next page')}${btn('»', pages, page < pages ? 'on' : 'off', 'Last page')}
    </div>` : '<div></div>'}`;
}

let skuPage = 1, skuLimit = pagerLoad('skus', 50), skuTotal = 0;
function skuSetSize(n) { skuLimit = n; skuPage = 1; pagerSave('skus', n); loadSKUs(); }
function skuGoPage(n) { skuPage = n; loadSKUs(); }
let alertTab = 'crit';
let currentCompId = null, currentCompName = null, currentCompSlug = null;
let currentSkuId = null;
let compViewMode = 'grid';
let compSkusAll = [], compSkusFiltered = [];
let compTierFilter = new Set();   // selected tiles: 'r' critical, 'a' warning, 'p' parity, 'g' we're cheaper
let drawerSkuId = null, drawerFromPanel = null;
let distChart = null;

/* Configurable thresholds — loaded from localStorage */
let T = { red: 10, amb: 5, par: 1 };
(function loadThresholds() {
  try {
    const saved = localStorage.getItem('pw_thresholds_v2');
    if (saved) T = {...T, ...JSON.parse(saved)};
  } catch(e) {}
  applyThresholdCSS();
})();

function applyThresholdCSS() {
  document.getElementById('thresh-red-label') && (document.getElementById('thresh-red-label').textContent = T.red);
  document.getElementById('thresh-red-label2') && (document.getElementById('thresh-red-label2').textContent = T.red);
  document.getElementById('thresh-amb-label') && (document.getElementById('thresh-amb-label').textContent = T.amb);
  ['thresh-amb-label2'].forEach(i => document.getElementById(i) && (document.getElementById(i).textContent = T.amb));
  ['thresh-par-label','thresh-par-label2'].forEach(i => document.getElementById(i) && (document.getElementById(i).textContent = T.par));
}

function isMobile() { return window.innerWidth <= 768; }

function setTopbarLogo(collapsed) {
  const el = document.getElementById('topbar-logo');
  if (!el) return;
  const src = (!collapsed || isMobile()) ? 'logo-full.png' : 'logo-icon.png';
  const img = new Image();
  img.alt = 'UKPOS';
  img.style.cssText = 'height:22px;width:auto;display:block';
  img.onload  = () => { el.innerHTML = ''; el.appendChild(img); };
  img.onerror = () => { el.innerHTML = ''; };
  img.src = src;
}

function toggleSidebar() {
  const shell     = $('view-app');
  const icon      = $('sidebar-toggle-icon');
  const btn       = $('sidebar-toggle-btn');
  const collapsed = shell.classList.toggle('nav-collapsed');
  icon.className  = collapsed ? 'ti ti-layout-sidebar-left-expand' : 'ti ti-layout-sidebar-left-collapse';
  btn.title       = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  setTopbarLogo(collapsed);
  try { localStorage.setItem('pw_sidebar_collapsed', collapsed ? '1' : '0'); } catch(e) {}
}

function toggleMobileSidebar() {
  const sidebar = $('sidebar');
  const overlay = $('sidebar-overlay');
  const icon    = $('mob-hamburger-icon');
  const isOpen  = sidebar.classList.toggle('mob-open');
  overlay.classList.toggle('open', isOpen);
  if (icon) icon.className = isOpen ? 'ti ti-x' : 'ti ti-menu-2';
}

document.addEventListener('click', e => {
  if (e.target.closest('.nav-item') && $('sidebar')?.classList.contains('mob-open')) {
    toggleMobileSidebar();
  }
});

(function initSidebar() {
  try {
    const wasCollapsed = !isMobile() && localStorage.getItem('pw_sidebar_collapsed') === '1';
    if (wasCollapsed) {
      const shell = document.getElementById('view-app');
      const icon  = document.getElementById('sidebar-toggle-icon');
      const btn   = document.getElementById('sidebar-toggle-btn');
      if (shell) shell.classList.add('nav-collapsed');
      if (icon)  icon.className = 'ti ti-layout-sidebar-left-expand';
      if (btn)   btn.title = 'Expand sidebar';
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => setTopbarLogo(wasCollapsed));
    } else {
      setTopbarLogo(wasCollapsed);
    }
  } catch(e) { setTopbarLogo(false); }
})();

/* ════════════════════════════════════════
   HELPERS
════════════════════════════════════════ */
const $  = id => document.getElementById(id);
const el = (tag, attrs={}, ...children) => {
  const e = document.createElement(tag);
  Object.entries(attrs).forEach(([k,v]) => {
    if (k === 'className') e.className = v;
    else if (k === 'innerHTML') e.innerHTML = v;
    else if (k.startsWith('on')) e[k] = v;
    else e.setAttribute(k, v);
  });
  children.forEach(c => e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
  return e;
};

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

function matchStatusMini(ms) {
  const parts = [];
  if (ms.human    > 0) parts.push(`<span style="display:inline-flex;align-items:center;gap:2px;background:var(--gb);color:var(--grn);border-radius:4px;padding:1px 5px;font-size:11px;font-weight:500" title="${ms.human} human verified"><i class="ti ti-user-check" style="font-size:11px"></i>${ms.human}</span>`);
  if (ms.auto     > 0) parts.push(`<span style="display:inline-flex;align-items:center;gap:2px;background:var(--bb);color:var(--blu);border-radius:4px;padding:1px 5px;font-size:11px" title="${ms.auto} AI matched"><i class="ti ti-robot" style="font-size:11px"></i>${ms.auto}</span>`);
  if (ms.review   > 0) parts.push(`<span style="display:inline-flex;align-items:center;gap:2px;background:var(--ab);color:var(--amb);border-radius:4px;padding:1px 5px;font-size:11px" title="${ms.review} need review"><i class="ti ti-eye" style="font-size:11px"></i>${ms.review}</span>`);
  if (ms.rejected > 0) parts.push(`<span style="display:inline-flex;align-items:center;gap:2px;background:var(--bg);color:var(--t3);border-radius:4px;padding:1px 5px;font-size:11px" title="${ms.rejected} rejected"><i class="ti ti-x" style="font-size:11px"></i>${ms.rejected}</span>`);
  return parts.length ? `<div style="display:flex;gap:3px;flex-wrap:wrap">${parts.join('')}</div>` : '<span style="color:var(--t3);font-size:12px">—</span>';
}

function thumbUrl(url, w=120, h=120) {
  if (!url) return '';
  if (url.includes('supabase.co/storage/v1/object/public/')) {
    return `${url}?width=${w}&height=${h}&resize=contain&quality=80`;
  }
  return url;
}

function ts(dt) {
  if (!dt) return '—';
  const d = new Date(dt);
  const now = new Date();
  const diff = now - d;
  if (diff < 60000) return 'Just now';
  if (diff < 3600000) return Math.floor(diff/60000) + 'm ago';
  if (diff < 86400000) {
    return d.toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'});
  }
  if (diff < 172800000) return 'Yesterday ' + d.toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'});
  return d.toLocaleDateString('en-GB', {day:'numeric', month:'short'});
}

function fmtPrice(p) {
  if (p === null || p === undefined) return '—';
  return '£' + parseFloat(p).toFixed(2);
}

function normalisePrice(price, vat) {
  if (!price) return null;
  const p = parseFloat(price);
  return vat === 'inc' ? p / 1.2 : p;
}

function getTier(diff) {
  if (diff === null || diff === undefined) return 'par';
  if (diff <= -T.red) return 'r';
  if (diff <= -T.amb) return 'a';
  if (diff < -T.par)  return 'm';   // slightly cheaper at competitor: past parity, short of warning
  if (diff > T.par)   return 'g';
  return 'p';
}

function diffClass(diff) {
  return {r:'d-r', a:'d-a', m:'d-m', g:'d-g', p:'d-p'}[getTier(diff)];
}

function diffLabel(diff) {
  if (diff === null || diff === undefined) return '—';
  return (diff > 0 ? '+' : '') + parseFloat(diff).toFixed(1) + '%';
}

function vatPill(v) {
  if (v === 'ex')  return '<span class="vat vex">ex</span>';
  if (v === 'inc') return '<span class="vat vinc">inc</span>';
  return '<span class="vat vunk">?</span>';
}

function stockBadge(avail) {
  if (avail === 'out_of_stock') return '<span class="badge b-oos"><i class="ti ti-package-off" style="font-size:9px"></i> OOS</span>';
  if (avail === 'unavailable')  return '<span class="badge b-gray">Unavail.</span>';
  return '';
}

function confWidget(c) {
  if (!c) return '—';
  const col = c >= 80 ? 'var(--grn)' : c >= 60 ? 'var(--amb)' : 'var(--red)';
  return `<div class="cbar"><div class="ctrack"><div class="cfill" style="width:${c}%;background:${col}"></div></div><span style="font-size:10px">${c}%</span></div>`;
}

function buildLegend(elId) {
  const e = $(elId);
  if (!e) return;
  e.innerHTML = `
    <div class="leg-item"><div class="leg-sw" style="background:var(--rb);border:1px solid var(--rbd)"></div>&gt;${T.red}% more exp.</div>
    <div class="leg-item"><div class="leg-sw" style="background:var(--ab);border:1px solid var(--abd)"></div>${T.amb}–${T.red}%</div>
    <div class="leg-item"><div class="leg-sw" style="background:var(--wb);border:1px solid var(--wbd)"></div>${T.par}–${T.amb}% watch</div>
    <div class="leg-item"><div class="leg-sw" style="background:var(--bg);border:1px solid var(--border)"></div>±${T.par}% parity</div>
    <div class="leg-item"><div class="leg-sw" style="background:var(--gb);border:1px solid var(--gbd)"></div>We're cheaper</div>`;
}

function rowClass(diff) {
  return {r:'row-r', a:'row-a', m:'row-m', g:'row-g', p:'row-gray'}[getTier(diff)];
}

// Our own product link. The feed stores old "-doprw-…" URLs that redirect to the parent page and
// land on its default variant, so point at the parent page and select this SKU's own variant.
function ukposUrl(skuId, url, slug) {
  let u = url || (slug ? `https://www.ukpos.com/${slug}?vat=0` : '');
  if (!u) return '#';
  u = u.split('#')[0].replace(/-doprw-[^/?#]*/i, '');
  if (!/[?]/.test(u)) u += '?vat=0';
  return skuId ? `${u}#sku:${String(skuId).toLowerCase()}` : u;
}

function skuLink(row) {
  const url = ukposUrl(row.sku_id, row.our_url || row.product_url, row.slug);
  return `<a class="prod-link" href="${url}" target="_blank" rel="noopener" onclick="event.stopPropagation()">
    <span style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:var(--blu)">${row.sku_id} <i class="ti ti-external-link" style="font-size:10px;color:var(--t3)" title="Opens ukpos.com in a new tab"></i></span>
    <span style="font-size:10px;color:var(--t2);max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:block">${row.short_title||''}</span>
  </a>`;
}

function slugify(name) {
  return (name||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
}

let cachedToken = null;

async function getToken() {
  // Always fetch the current session so we get the latest token after any
  // silent JWT refresh — a stale cachedToken causes 401s on Edge Function calls.
  const { data: { session } } = await sb.auth.getSession();
  cachedToken = session?.access_token || null;
  return cachedToken;
}

async function authFetch(path, opts = {}) {
  opts.headers = opts.headers || {};
  const token = await getToken();
  if (token) opts.headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(API_BASE + path, opts);
  if (!res.ok) throw new Error(`API ${path} → ${res.status}`);
  return res.json();
}

async function authPost(path, body, method = 'POST') {
  return authFetch(path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

function showMsg(elId, text, kind) {
  $(elId).innerHTML = `<div class="auth-msg ${kind}">${text}</div>`;
}

function copyUrl() {
  navigator.clipboard.writeText(window.location.href).catch(() => {});
  event.target.textContent = 'Copied!';
  setTimeout(() => event.target.textContent = 'Copy link', 1500);
}

/* ════════════════════════════════════════
   ROUTING — hash-based
════════════════════════════════════════ */
const PANEL_MAP = {
  alerts: 'alerts', review: 'review', skus: 'skus',
  bycat: 'bycat', bycomp: 'bycomp', skucheck: 'skucheck', compstock: 'compstock', schedule: 'schedule', settings: 'settings'
};
const NAV_ITEMS = ['alerts','review','skus','bycat','bycomp','skucheck','compstock','schedule','settings'];

function go(name, opts = {}) {
  document.querySelectorAll('.panel').forEach(p => {
    p.classList.remove('active');
    p.style.display = '';
  });
  NAV_ITEMS.forEach(n => {
    const el = $('nav-' + n);
    if (el) el.classList.remove('active');
  });

  const panelId = 'p-' + name;
  const panel = $(panelId);
  if (!panel) { go('alerts'); return; }
  panel.classList.add('active');

  let hash = '#' + name;
  if (opts.skuId) { hash = '#sku/' + opts.skuId; }
  else if (opts.hsku) { hash = '#harrison/' + encodeURIComponent(opts.hsku); }
  else if (opts.hskus) { hash = '#harrison-multi/' + opts.hskus.map(encodeURIComponent).join(','); }
  else if (opts.compSlug) { hash = '#competitor/' + opts.compSlug; }
  history.replaceState(null, '', hash);

  const navKey = {
    'alerts':'alerts','review':'review','skus':'skus','bycat':'bycat',
    'bycomp':'bycomp','comp-detail':'bycomp','sku-detail':'skus','skucheck':'skucheck','compstock':'compstock','csdetail':'compstock','csmulti':'compstock',
    'schedule':'schedule','settings':'settings'
  }[name];
  if (navKey && $('nav-' + navKey)) $('nav-' + navKey).classList.add('active');

if (name === 'skus') {
    const q = $('skuQ');
    if (q) q.value = '';
    if (opts.filter !== undefined) {
      const fd = $('fDiff');
      if (fd) fd.value = opts.filter;
      const hashFilter = opts.filter ? '?filter=' + opts.filter : '';
      history.replaceState(null, '', '#skus' + hashFilter);
    }
    if (!skusLoaded) { skusLoaded = true; loadSKUs(); }
    else loadSKUs();
  }
  if (name === 'review')      { if (!reviewLoaded) loadReview(); else filterReview(); }
  if (name === 'bycat')       loadByCategory();
  if (name === 'bycomp')      loadByCompetitor();
  if (name === 'skucheck')    loadSkuListCheck();
  if (name === 'compstock')   loadCompStock();
  else csStopPoll();
  if (name === 'schedule')    loadRuns();
  if (name === 'settings')    { goSett('configurables'); loadCompetitorSettings(); loadUsers(); }
  if (name === 'comp-detail') { loadCompDetail(opts); }
  if (name === 'sku-detail')  { loadSkuDetail(opts); }
  if (name === 'csdetail')    { loadCsDetail(opts); }
  if (name === 'csmulti')     { loadCsMulti(opts); }
}

function restoreRoute() {
  const hash = location.hash.replace('#','');
  if (!hash) { go('alerts'); return; }
  if (hash.startsWith('sku/')) {
    go('sku-detail', { skuId: hash.slice(4) });
  } else if (hash.startsWith('harrison-multi/')) {
    go('csmulti', { hskus: hash.slice(15).split(',').filter(Boolean).map(decodeURIComponent) });
  } else if (hash.startsWith('harrison/')) {
    go('csdetail', { hsku: decodeURIComponent(hash.slice(9)) });
  } else if (hash.startsWith('competitor/')) {
    const slug = hash.slice(11);
    if (sb) {
      sb.from('competitors').select('id,name,domain,vat_status').eq('active',true).then(({data}) => {
        const c = (data||[]).find(x => slugify(x.name) === slug);
        if (c) go('comp-detail', { compId: c.id, compName: c.name, compSlug: slug, compDomain: c.domain, compVat: c.vat_status });
        else go('bycomp');
      });
    }
} else if (hash.startsWith('skus')) {
    const m = hash.match(/\?filter=([^&]+)/);
    go('skus', m ? { filter: m[1] } : {});
  } else if (PANEL_MAP[hash]) {
    go(hash);
  } else {
    go('alerts');
  }
}

function goSett(tab) {
  document.querySelectorAll('.stab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.sn-item').forEach(n => n.classList.remove('active'));
  const st = $('st-' + tab); if (st) st.classList.add('active');
  const sn = $('sn-' + tab); if (sn) sn.classList.add('active');
}

async function signOut() {
  if (sb) await sb.auth.signOut();
  window.location.href = 'login.html';
}

/* ════════════════════════════════════════
   SESSION GUARD
════════════════════════════════════════ */
async function bootstrap() {
  sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON);
  const { data: { session } } = await sb.auth.getSession();
  if (!session) {
    sessionStorage.setItem('pw_redirect', window.location.href);
    window.location.href = 'login.html';
    return;
  }
  await onSignedIn(session);

  sb.auth.onAuthStateChange(async (event, session) => {
    cachedToken = session?.access_token || null;
    if (event === 'SIGNED_OUT' || !session) {
      window.location.href = 'login.html';
      return;
    }
    // TOKEN_REFRESHED / USER_UPDATED: just keep the token fresh, don't re-init panels
    if (['SIGNED_IN', 'INITIAL_SESSION'].includes(event)) {
      await onSignedIn(session);
    }
  });
}

async function onSignedIn(session) {
  currentUser  = session.user;
  cachedToken  = session.access_token || null;
  const { data: profiles } = await sb.from('profiles').select('*').eq('id', session.user.id).limit(1);
  if (!profiles?.length || profiles[0].status === 'pending' || profiles[0].status === 'rejected') {
    window.location.href = 'login.html';
    return;
  }
  currentProfile = profiles[0];
  logLogin(session);
  $('header-email').textContent = currentProfile.email || '—';
  $('ma-email').value = currentProfile.email || '';
  $('ma-name').value  = currentProfile.full_name || '';

  $('view-app').style.display = 'grid';
  if (currentProfile.role === 'super_admin' || (currentProfile.email || '').toLowerCase() === AUDIT_VIEWER) {
    const usersTab = $('sn-users');
    if (usersTab) usersTab.style.display = '';
  }
  loadDashboard();
  restoreRoute();
  if (!allSkus.length) {
    sb.from('skus')
      .select('sku_id,short_title,price_ex_vat,product_url,availability,cat_l4,cat_l5,image_url,slug')
      .eq('active', true)
      .order('sku_id')
      .then(({ data }) => { if (data) allSkus = data; });
  }
  setInterval(() => { if ($('p-alerts').classList.contains('active')) loadDashboard(); }, 5 * 60 * 1000);
  slcProgressInit();
}

function openMyAccount() { go('settings'); goSett('account'); }

async function saveMyAccount() {
  const name = $('ma-name').value.trim();
  const pw   = $('ma-password').value;
  $('ma-msg').style.display = 'none';
  try {
    const { error: dbErr } = await sb.from('profiles').update({ full_name: name }).eq('id', currentProfile.id);
    if (dbErr) throw new Error(dbErr.message);
    if (pw) {
      if (pw.length < 8) throw new Error('Password must be at least 8 characters.');
      // Use admin API via Edge Function — bypasses Supabase reauthentication requirement.
      // The user is already authenticated; we pass their JWT for identity verification.
      const res = await authPost('/update-password', { password: pw });
      if (res?.error) throw new Error(res.error);
    }
    currentProfile.full_name = name;
    $('ma-msg').textContent = 'Changes saved.';
    $('ma-msg').className = 'auth-msg ok';
    $('ma-msg').style.display = 'block';
    $('ma-password').value = '';
  } catch (err) {
    $('ma-msg').textContent = err.message;
    $('ma-msg').className = 'auth-msg err';
    $('ma-msg').style.display = 'block';
  }
}

/* ════════════════════════════════════════
   DASHBOARD / ALERTS
════════════════════════════════════════ */
async function loadDashboard() {
  try {
    const d = await authFetch(`/dashboard?red=${T.red}&amb=${T.amb}&par=${T.par}`);
    const m = d.metrics || {};

$('m-crit').textContent  = m.critical  ?? '—';
    $('m-warn').textContent  = m.warning   ?? '—';
    $('m-watch').textContent = m.watch     ?? '—';
    $('m-par').textContent   = m.parity    ?? '—';
    $('m-cheap').textContent = m.cheapest  ?? '—';
    $('m-oos').textContent   = m.oos       ?? '—';

    [
      ['m-crit',  'crit'],
      ['m-warn',  'warn'],
      ['m-watch', 'watch'],
      ['m-par',   'par'],
      ['m-cheap', 'cheap'],
      ['m-oos',   'oos'],
    ].forEach(([mvId, filter]) => {
      const card = $(mvId)?.closest('.metric');
      if (card) {
        card.style.cursor = 'pointer';
        card.title = 'View filtered SKUs';
        card.onclick = () => { skusLoaded = false; go('skus', { filter }); };
      }
    });

    const reviewCount = m.review || 0;
    const critCount = m.critical || 0;
    if (critCount > 0) {
      $('nav-alerts-badge').textContent = critCount;
      $('nav-alerts-badge').style.display = '';
    }

    $('sidebar-foot').innerHTML = `<strong>${(d.sku_count||0).toLocaleString()}</strong> SKUs · <strong>${d.competitor_count||0}</strong> competitors<br><strong>${(d.match_count||0).toLocaleString()}</strong> matched pairs`;

    if (d.last_run) {
      const r = d.last_run;
      $('sync-status').innerHTML = `Last sync <strong style="color:rgba(255,255,255,.65)">${ts(r.completed_at||r.started_at)}</strong> · ${r.skus_succeeded||0} SKUs`;
    }

    if (reviewCount > 100) {
      $('alerts-data-note').style.display = '';
    }
    $('alerts-sub').textContent = `${critCount} critical · ${m.warning||0} warning · ${m.oos||0} competitor OOS`;

    renderPriorityStrip(d.worst || []);
    renderAlertList(d.alerts || []);
    if (d.alerts?.length) $('alert-ts').textContent = `— ${d.alerts.length} active`;
    renderWorstTable(d.worst || []);
    buildDistChart(m);

  } catch (e) {
    console.error('Dashboard load error:', e);
    $('dash-alerts').innerHTML = `<div style="color:var(--red);font-size:11px;padding:8px">Failed to load: ${e.message}</div>`;
  }
}

function renderPriorityStrip(rows) {
  const strip = $('strip-items');
  if (!rows.length) { strip.innerHTML = '<span style="color:rgba(255,255,255,.3);font-size:14px">No data yet</span>'; return; }
  strip.innerHTML = rows.slice(0, 6).map(r => {
    const diff = r.diff_pct_normalised ?? r.diff_pct;
    const tierCls = diff <= -T.red ? '' : 'warn';
    return `<div class="strip-item" onclick="go('sku-detail',{skuId:'${r.sku_id}',fromPanel:'alerts'})" title="Go to ${r.sku_id}">
      <div class="si-name" style="font-size:12px;max-width:160px;white-space:normal;line-height:1.3">${(r.short_title||r.sku_id).slice(0,40)}</div>
      <div class="si-val" style="font-size:14px;font-weight:600;margin:3px 0">${fmtPrice(r.our_price)}</div>
      <div class="si-diff ${tierCls}" style="font-size:13px">${diffLabel(diff)} vs ${r.competitor_name||'competitor'}</div>
    </div>`;
  }).join('');
}

function setAlertTab(tab) {
  alertTab = tab;
  ['all','crit','warn','oos'].forEach(t => {
    const b = $('atab-'+t);
    if (b) b.style.background = t === tab ? 'var(--bg)' : '';
  });
  if (window._lastAlerts) renderAlertList(window._lastAlerts);
}

function exportAlerts() {
  const alerts = window._lastAlerts || [];
  const filtered = alertTab === 'all' ? alerts
    : alerts.filter(a => alertTab === 'crit' ? a.alert_type === 'critical'
        : alertTab === 'warn' ? a.alert_type === 'warning'
        : ['oos_us','oos_competitor','unavailable'].includes(a.alert_type));
  if (!filtered.length) { alert('No alerts to export for the current filter.'); return; }
  const rows = [['SKU ID','Product','Alert Type','Our Price','Their Price','Diff %','Competitor','Created']];
  filtered.forEach(a => rows.push([
    a.sku_id, (a.skus?.short_title||''), a.alert_type,
    a.our_price||'', a.their_price||'', a.diff_pct||'',
    (a.competitors?.name||''), a.created_at||''
  ]));
  const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], {type:'text/csv'});
  const url  = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href=url; a.download=`alerts-${alertTab}-${new Date().toISOString().slice(0,10)}.csv`; a.click();
  URL.revokeObjectURL(url);
}

function renderAlertList(alerts) {
  window._lastAlerts = alerts;
  const filtered = alertTab === 'all' ? alerts
    : alertTab === 'crit' ? alerts.filter(a => a.alert_type === 'critical')
    : alertTab === 'warn' ? alerts.filter(a => a.alert_type === 'warning')
    : alerts.filter(a => ['oos_us','oos_competitor','unavailable'].includes(a.alert_type));

  if (!filtered.length) {
    $('dash-alerts').innerHTML = '<div style="color:var(--t2);padding:8px;text-align:center">No alerts for this filter</div>';
    return;
  }
  const typeMap = {
    critical: {cls:'ar-crit',icon:'ti-trending-up'},
    warning:  {cls:'ar-warn',icon:'ti-trending-up'},
    oos_us:   {cls:'ar-oos', icon:'ti-package-off'},
    oos_competitor: {cls:'ar-oos',icon:'ti-package-off'},
    unavailable: {cls:'ar-oos',icon:'ti-x'},
    price_rise_them: {cls:'ar-good',icon:'ti-trending-down'},
  };
  $('dash-alerts').innerHTML = filtered.slice(0, 8).map(a => {
    const {cls, icon} = typeMap[a.alert_type] || {cls:'ar-info',icon:'ti-bell'};
    const sku  = a.skus || {};
    const comp = a.competitors || {};
    const borderColor = a.alert_type === 'critical' ? 'var(--red)' : a.alert_type === 'warning' ? 'var(--amb)' : 'var(--t3)';
    const bg = a.alert_type === 'critical' ? 'var(--rb)' : a.alert_type === 'warning' ? 'var(--ab)' : 'var(--bg)';
    return `<div style="border-left:3px solid ${borderColor};border-radius:0 var(--r) var(--r) 0;padding:10px 12px;background:${bg};border:1px solid var(--border);border-left-width:3px;margin-bottom:6px;cursor:pointer"
      onclick="go('sku-detail',{skuId:'${a.sku_id}',fromPanel:'alerts'})">
      <div style="display:flex;align-items:flex-start;gap:7px;margin-bottom:6px">
        <i class="ti ${icon}" style="font-size:14px;flex-shrink:0;margin-top:1px"></i>
        <span style="flex:1;font-weight:500;line-height:1.4;font-size:14px">${a.message}</span>
        <span style="font-size:12px;opacity:.55;white-space:nowrap">${ts(a.created_at)}</span>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        <div style="background:rgba(0,0,0,.04);border-radius:5px;padding:6px 8px">
          <div style="font-size:12px;opacity:.6;text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">Your product</div>
          <a href="#sku/${a.sku_id}" onclick="event.preventDefault();event.stopPropagation();go('sku-detail',{skuId:'${a.sku_id}',fromPanel:'alerts'})"
            style="color:var(--blu);font-weight:600;font-size:14px;text-decoration:none">${a.sku_id}</a>
          <div style="font-size:12px;color:var(--t2);margin-top:1px">${sku.short_title||''}</div>
          ${a.our_price ? `<div style="font-weight:600;margin-top:3px;font-size:14px">${fmtPrice(a.our_price)} <span class="vat vex">ex</span></div>` : ''}
        </div>
        <div style="background:rgba(0,0,0,.04);border-radius:5px;padding:6px 8px">
          <div style="font-size:12px;opacity:.6;text-transform:uppercase;letter-spacing:.05em;margin-bottom:2px">${comp.name||'Competitor'}</div>
          ${a.their_price ? `<div style="font-weight:600;font-size:14px">${fmtPrice(a.their_price)}</div>` : '<div style="opacity:.5;font-size:13px">Price unknown</div>'}
          ${a.diff_pct ? `<div style="margin-top:3px"><span class="${diffClass(a.diff_pct)}">${diffLabel(a.diff_pct)}</span></div>` : ''}
        </div>
      </div>
    </div>`;
  }).join('');
}

function renderWorstTable(rows) {
  if (!rows.length) {
    $('dash-tbody').innerHTML = '<tr><td colspan="10" style="text-align:center;color:var(--t2);padding:20px">No data yet — run a sync first</td></tr>';
    return;
  }
  $('dash-tbody').innerHTML = rows.map(r => {
    const diff = r.diff_pct_normalised ?? r.diff_pct;
    const raw  = r.competitor_price ? parseFloat(r.competitor_price) : null;
    const vat  = r.competitor_vat || r.competitor_vat_default || 'unknown';
    const ex   = raw ? normalisePrice(raw, vat) : null;
    return `<tr class="${rowClass(diff)} tr-link" onclick="go('sku-detail',{skuId:'${r.sku_id}',fromPanel:'alerts'})">
      <td>${skuLink(r)}</td>
      <td style="color:var(--t2);max-width:160px;white-space:normal;line-height:1.35">${r.short_title||''}</td>
      <td style="font-weight:500">${fmtPrice(r.our_price)}</td>
      <td>${r.competitor_name||'—'}</td>
      <td style="font-weight:500">${ex ? fmtPrice(ex) : '—'}</td>
      <td>${vatPill('ex')} ${vatPill(vat)}</td>
      <td><span class="${diffClass(diff)}">${diffLabel(diff)}</span></td>
      <td>${stockBadge(r.availability)}</td>
      <td style="color:var(--t3)">${ts(r.scraped_at)}</td>
      <td>→</td>
    </tr>`;
  }).join('');
}

function buildDistChart(m) {
  const ctx = $('distChart');
  if (!ctx) return;
  if (distChart) distChart.destroy();
  distChart = new Chart(ctx, {
    type: 'bar',
    data: {
      labels: ["Cheaper", "±Parity", `Watch ${T.par}–${T.amb}%`, `${T.amb}–${T.red}%`, `>${T.red}%`, "OOS"],
      datasets: [{
        data: [m.cheapest||0, m.parity||0, m.watch||0, m.warning||0, m.critical||0, m.oos||0],
        backgroundColor: ['#639922','#888780','#E0B45A','#BA7517','#A32D2D','#B4B2A9'],
        borderRadius: 3, borderSkipped: false
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => `${c.parsed.y} SKUs` } } },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#6b6a64', font: { size: 9 }, maxRotation: 0 } },
        y: { grid: { color: 'rgba(0,0,0,.05)' }, ticks: { color: '#6b6a64', font: { size: 9 } } }
      }
    }
  });
}

/* ════════════════════════════════════════
   SKU TABLE
════════════════════════════════════════ */
let skusAllData = [];

async function loadSKUs() {
  const q     = $('skuQ')?.value || '';
  const diff  = $('fDiff')?.value || '';
  const vat   = $('fVat')?.value  || '';
  const stock = $('fStock')?.value || '';
  let url = `/skus?page=${skuPage}&limit=${skuLimit || 200}`;
  if (q)     url += '&q='    + encodeURIComponent(q);
  if (diff)  url += '&diff=' + diff + `&red=${T.red}&amb=${T.amb}&par=${T.par}`;
  if (vat)   url += '&vat='  + vat;
  if (stock) url += '&stock='+ stock;

  try {
    const d = await authFetch(url);
    let rows = d.data || [];
    if (d.total !== undefined) skuTotal = d.total;
    if (!skuLimit) {   // All: keep fetching 200 at a time
      for (let pg = 2; rows.length < skuTotal; pg++) {
        const more = await authFetch(url.replace(/page=\d+/, 'page=' + pg));
        if (!more.data || !more.data.length) break;
        rows = rows.concat(more.data);
      }
    }

    if (!rows.length) {
      $('skus-sub').textContent = `${skuTotal.toLocaleString()} snapshots`;
      $('sku-tbody').innerHTML = '<tr><td colspan="13" style="text-align:center;color:var(--t2);padding:20px">No matches found</td></tr>';
      $('sku-pagination').innerHTML = '';
      return;
    }

    const skuMetaMap = {};
    (allSkus || []).forEach(s => { skuMetaMap[s.sku_id] = { image_url: s.image_url, unit_qty: s.unit_qty }; });
    const enriched = rows.map(r => ({
      ...r,
      image_url: skuMetaMap[r.sku_id]?.image_url || r.image_url || null,
      unit_qty:  skuMetaMap[r.sku_id]?.unit_qty  || r.unit_qty  || 1,
    }));
    skusAllData = enriched;

    if (!window._matchSummary) {
      sb.from('competitor_matches')
        .select('sku_id,match_source,match_status,reviewed_at,human_reviewed')
        .then(({ data: cm }) => {
          if (!cm) return;
          const summary = {};
          cm.forEach(r => {
            if (!summary[r.sku_id]) summary[r.sku_id] = { human:0, auto:0, review:0, rejected:0, last_reviewed:null };
            const s = summary[r.sku_id];
            if (r.match_status === 'rejected')                                    s.rejected++;
            else if (r.match_source === 'human' || r.human_reviewed)              s.human++;
            else if (r.match_source === 'scraper_auto' || r.match_status === 'matched') s.auto++;
            else                                                                   s.review++;
            if (r.reviewed_at && (!s.last_reviewed || r.reviewed_at > s.last_reviewed))
              s.last_reviewed = r.reviewed_at;
          });
          window._matchSummary = summary;
          if ($('p-skus')?.classList.contains('active') && skusData.length) {
            const enriched2 = skusData.map(r => ({ ...r, _ms: summary[r.sku_id] || null }));
            skusData = enriched2;
            renderSkusRows(enriched2);
          }
        });
    }

    const enrichedWithMs = enriched.map(r => ({ ...r, _ms: window._matchSummary?.[r.sku_id] || null }));
    skusAllData = enrichedWithMs;

    const cf = $('fComp');
    if (cf && cf.options.length === 1) {
      if (window._allCompetitors?.length) {
        window._allCompetitors.forEach(c => {
          const opt = document.createElement('option');
          opt.value = c.name; opt.textContent = c.name;
          cf.appendChild(opt);
        });
      } else {
        sb.from('competitors').select('name').eq('active',true).order('name').then(({ data }) => {
          if (!data) return;
          window._allCompetitors = data;
          const cf2 = $('fComp');
          if (!cf2) return;
          data.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.name; opt.textContent = c.name;
            cf2.appendChild(opt);
          });
        });
      }
    }

    applySkuCompetitorFilter();
  } catch (e) {
    $('sku-tbody').innerHTML = `<tr><td colspan="13" style="color:var(--red);padding:8px">${e.message}</td></tr>`;
  }
}

function applySkuCompetitorFilter() {
  const comp = $('fComp')?.value || '';
  const rows = comp ? skusAllData.filter(r => r.competitor_name === comp) : skusAllData;

  $('skus-sub').textContent = comp
    ? `${rows.length.toLocaleString()} of ${skusAllData.length.toLocaleString()} SKUs matched by ${comp}`
    : `${skuTotal.toLocaleString()} SKUs`;

  if (!rows.length) {
    $('sku-tbody').innerHTML = '<tr><td colspan="11" style="text-align:center;color:var(--t2);padding:20px">No SKUs matched by this competitor</td></tr>';
    $('sku-pagination').innerHTML = '';
    return;
  }

  skusData = rows;
  sortState.skus = { col: null, dir: 1 };
  updateSortHeaders('skus-table', 'skus', null);
  renderSkusRows(rows);

  if (comp) {
    $('sku-pagination').innerHTML = `<span style="color:var(--t2)">${rows.length.toLocaleString()} SKUs matched by ${comp}</span><span></span>`;
  } else {
    $('sku-pagination').innerHTML = pagerHtml(skuTotal, skuLimit ? skuPage : 1, skuLimit, 'skuSetSize', 'skuGoPage', 'SKUs');
  }
}

function filterSKUs() {
  const comp = $('fComp')?.value || '';
  const diff = $('fDiff')?.value || '';
  history.replaceState(null, '', diff ? '#skus?filter=' + diff : '#skus');
  if (comp && skusAllData.length) { applySkuCompetitorFilter(); return; }
  skuPage = 1;
  loadSKUs();
}

/* ════════════════════════════════════════
   MATCH MANAGER
════════════════════════════════════════ */
let matchTab     = 'review';
let reviewPage   = 1;
let reviewLimit  = pagerLoad('review', 50);
function reviewSetSize(n) { reviewLimit = n; reviewPage = 1; pagerSave('review', n); renderReviewPage(); }
function reviewGoPage(n) { reviewPage = n; renderReviewPage(); }
let reviewAllRows = [];
let reviewData    = [];
let reviewLoaded  = false;

function setMatchTab(tab) {
  matchTab   = tab;
  reviewPage = 1;
  ['review','auto','human','amended','rejected'].forEach(t =>
    $('mtab-'+t)?.classList.toggle('active', t === tab)
  );
  filterReview();
}

async function loadReview() {
  $('review-tbody').innerHTML = `<tr><td colspan="11"><div class="loading"><span class="spinner"></span></div></td></tr>`;

  const cf = $('review-comp-filter');
  if (cf && cf.options.length === 1) {
    const { data: comps } = await sb.from('competitors').select('id,name').eq('active',true).order('name');
    (comps||[]).forEach(c => {
      const opt = document.createElement('option');
      opt.value = c.name; opt.textContent = c.name;
      cf.appendChild(opt);
    });
  }

  try {
    const [{ data: matches, error: err1 }, { data: snaps, error: err2 }] = await Promise.all([
      sb.from('competitor_matches')
        .select(`
          id, sku_id, competitor_id, competitor_url, competitor_title,
          competitor_image_url, confidence, match_status, match_source,
          human_reviewed, reviewed_at, updated_at, notes, previous_url,
          indicative_price,
          skus!inner(sku_id, short_title, price_ex_vat, product_url, image_url, slug, unit_qty),
          competitors!inner(name, domain, vat_status)
        `)
        .order('updated_at', { ascending: false })
        .range(0, 4999),
      sb.from('latest_snapshots')
        .select('sku_id, competitor_id, competitor_price, competitor_vat, competitor_vat_default, diff_pct, diff_pct_normalised, availability, scraped_at'),
    ]);

    if (err1) throw new Error(err1.message);
    if (err2) throw new Error(err2.message);

    const snapMap = {};
    (snaps||[]).forEach(s => { snapMap[`${s.sku_id}__${s.competitor_id}`] = s; });

    reviewAllRows = (matches||[]).map(m => ({
      ...m,
      _snap: snapMap[`${m.sku_id}__${m.competitor_id}`] || {},
    }));

    reviewLoaded = true;
    updateMatchTabCounts();
    filterReview();
  } catch(e) {
    $('review-tbody').innerHTML = `<tr><td colspan="13" style="color:var(--red);padding:8px">${e.message}</td></tr>`;
  }
}

function updateMatchTabCounts() {
  const counts = { review:0, auto:0, human:0, amended:0, rejected:0 };
  reviewAllRows.forEach(r => {
    if      (r.match_status === 'rejected')                              counts.rejected++;
    else if (r.match_status === 'amended')                               counts.amended++;
    else if (r.match_status === 'matched' && r.human_reviewed === true)  counts.human++;
    else if (r.match_status === 'matched' && r.human_reviewed === false) counts.auto++;
    else if (r.match_status === 'review'  && r.human_reviewed === false) counts.review++;
  });
  Object.entries(counts).forEach(([k,v]) => {
    const el = $('mtab-n-'+k); if (el) el.textContent = v.toLocaleString();
  });
  const nb = $('nav-review-badge');
  if (nb) { nb.textContent = counts.review; nb.style.display = counts.review > 0 ? '' : 'none'; }
}

function filterReview() {
  const q    = ($('review-search')?.value||'').toLowerCase().trim();
  const comp = $('review-comp-filter')?.value || '';

  let rows = reviewAllRows.filter(r => {
    if (matchTab === 'rejected') return r.match_status === 'rejected';
    if (matchTab === 'human')    return r.match_status === 'matched' && r.human_reviewed === true;
    if (matchTab === 'auto')     return r.match_status === 'matched' && r.human_reviewed === false;
    if (matchTab === 'amended')  return r.match_status === 'amended';
    return r.match_status === 'review' && r.human_reviewed === false;
  });

  if (q) rows = rows.filter(r =>
    r.sku_id?.toLowerCase().includes(q) ||
    (r.skus?.short_title||'').toLowerCase().includes(q) ||
    (r.competitors?.name||'').toLowerCase().includes(q) ||
    (r.competitor_title||'').toLowerCase().includes(q)
  );
  if (comp) rows = rows.filter(r => r.competitors?.name === comp);
  const listSkus = slcSavedList();
  $('review-list-n').textContent = listSkus.length ? `(${listSkus.length})` : '(empty)';
  const listOn = !!$('review-list-filter')?.checked && listSkus.length > 0;
  if (listOn) {
    const set = new Set(listSkus.map(s => s.toUpperCase()));
    rows = rows.filter(r => set.has((r.sku_id || '').toUpperCase()));
  }

  const showing = rows.length;
  const tabLabel = {review:'needs review',auto:'AI matched',human:'confirmed',amended:'needs rescrape',rejected:'rejected'}[matchTab];
  $('review-sub').textContent = (q||comp||listOn) ? `${showing} ${tabLabel}${listOn ? ' for your SKU list' : ''} (filtered)` : `${showing} ${tabLabel}`;
const sendAllBtn = $('send-all-rescrape');
  if (matchTab === 'amended') {
    if (!sendAllBtn) {
      const btn = document.createElement('button');
      btn.className = 'btn sm prim';
      btn.id = 'send-all-rescrape';
      btn.innerHTML = '<i class="ti ti-player-play"></i> Send all for rescrape';
      btn.onclick = sendAllForRescrape;
      document.querySelector('#p-review .cmd-actions').appendChild(btn);
    }
  } else {
    if (sendAllBtn) sendAllBtn.remove();
  }
   
  if (!rows.length) {
    const msgs = {
      review:   ['ti-circle-check','var(--grn)','All caught up — no matches need review'],
      auto:     ['ti-robot','var(--blu)','No AI-matched pairs yet'],
      human:    ['ti-user-check','var(--grn)','No confirmed matches yet'],
      amended:  ['ti-clock','var(--amb)','No amended URLs awaiting rescrape'],
      rejected: ['ti-x','var(--t3)','No rejected matches'],
    };
    const [icon, color, text] = msgs[matchTab] || ['ti-circle-check','var(--t2)','Nothing here'];

    // When a filter returns 0, check other tabs so user knows where to find matches
    let crossTabHint = '';
    if (q || comp) {
      const tabDefs = [
        { key: 'review',   label: 'Needs review',   test: r => r.match_status === 'review'  && r.human_reviewed === false },
        { key: 'human',    label: 'Confirmed',       test: r => r.match_status === 'matched' && r.human_reviewed === true  },
        { key: 'auto',     label: 'AI matched',      test: r => r.match_status === 'matched' && r.human_reviewed === false },
        { key: 'amended',  label: 'Needs rescrape',  test: r => r.match_status === 'amended' },
        { key: 'rejected', label: 'Rejected',        test: r => r.match_status === 'rejected' },
      ];
      const textMatches = r =>
        (!q || r.sku_id?.toLowerCase().includes(q) ||
          (r.skus?.short_title||'').toLowerCase().includes(q) ||
          (r.competitors?.name||'').toLowerCase().includes(q) ||
          (r.competitor_title||'').toLowerCase().includes(q)) &&
        (!comp || r.competitors?.name === comp);

      const found = tabDefs.filter(t => t.key !== matchTab && reviewAllRows.filter(t.test).filter(textMatches).length > 0);
      if (found.length) {
        crossTabHint = `<div style="margin-top:10px;font-size:12px">Found in: ${
          found.map(t => `<a href="#" style="color:var(--blu);text-decoration:underline" onclick="event.preventDefault();setMatchTab('${t.key}')">${t.label}</a>`).join(', ')
        }</div>`;
      }
    }

    $('review-tbody').innerHTML = `<tr><td colspan="13"><div style="text-align:center;color:var(--t2);padding:40px">
      <i class="ti ${icon}" style="font-size:28px;display:block;margin-bottom:8px;color:${color}"></i>
      ${q||comp ? 'No matches for that filter on this tab' : text}
      ${crossTabHint}
    </div></td></tr>`;
    $('review-pagination').innerHTML = '';
    return;
  }

  reviewData = rows;

  // Re-apply active sort so column-sort choice survives tab switches and filter changes
  const rs = sortState.review;
  if (rs?.col) {
    const getV = r => {
      const sku  = r.skus || {};
      const v    = reviewView(r);
      const snap = v.snap;
      if (rs.col === 'sku_id')          return r.sku_id||'';
      if (rs.col === 'short_title')     return (sku.short_title||'').toLowerCase();
      if (rs.col === 'competitor_name') return (r.competitors?.name||'').toLowerCase();
      if (rs.col === 'our_price')       return parseFloat(sku.price_ex_vat||0);
      if (rs.col === 'their_price')     return v.theirEx ?? 999999;
      if (rs.col === 'diff')            return v.diff ?? 999999;
      if (rs.col === 'confidence')      return parseFloat(r.confidence||0);
      if (rs.col === 'match_source')    return r.match_source||'';
      if (rs.col === 'reviewed_at')     return r.reviewed_at ? new Date(r.reviewed_at).getTime() : 0;
      if (rs.col === 'availability')    return (snap.availability||'').toLowerCase();
      if (rs.col === 'scraped_at')      return snap.scraped_at ? new Date(snap.scraped_at).getTime() : 0;
      return '';
    };
    reviewData.sort((a, b) => cmpVal(getV(a), getV(b), rs.dir));
  }

  renderReviewPage();
}

function renderReviewPage() {
  const lim   = reviewLimit || reviewData.length || 1;
  const pages = Math.max(1, Math.ceil(reviewData.length / lim));
  reviewPage  = Math.min(Math.max(1, reviewPage), pages);
  const start = (reviewPage-1) * lim;
  renderReviewRows(reviewData.slice(start, start+lim));
  $('review-pagination').innerHTML = pagerHtml(reviewData.length, reviewPage, reviewLimit, 'reviewSetSize', 'reviewGoPage', 'matches');
}

// Single source of truth for what a Match Manager row displays: price, VAT, gap.
// Used by BOTH the row renderer and the column sorts so sorting always matches the screen.
// Review rows with an indicative price ignore any stored snapshot (it predates the
// current variant-level URL, so it is stale).
function reviewView(r) {
  const sku  = r.skus || {};
  const comp = r.competitors || {};
  const useIndicative = r.match_status === 'review' && r.indicative_price != null;
  const snap = useIndicative ? {} : (r._snap || {});
  const ourPriceEx = sku.price_ex_vat ? parseFloat(sku.price_ex_vat) : null;
  const hasSnap    = !!snap.competitor_price;
  const indicative = !hasSnap && r.indicative_price ? parseFloat(r.indicative_price) : null;
  const theirRaw   = hasSnap ? parseFloat(snap.competitor_price) : indicative;
  const theirVat   = snap.competitor_vat || snap.competitor_vat_default || comp.vat_status || 'unknown';
  const theirEx    = theirRaw ? normalisePrice(theirRaw, theirVat) : null;
  const indDiff    = (indicative && theirEx && ourPriceEx) ? ((theirEx - ourPriceEx) / ourPriceEx) * 100 : null;
  const diff       = snap.diff_pct_normalised ?? snap.diff_pct ?? indDiff;
  return { snap, ourPriceEx, indicative, theirRaw, theirVat, theirEx, diff };
}

// Flags written by the scraper / Visual Displays repair into competitor_matches.notes
// (exact marker text — see scraper/visual_displays.py). Shown on Needs review rows only.
function matchNoteFlags(r) {
  const n = r.notes || '';
  if (!n || r.match_status !== 'review') return '';
  const pill = (bg, fg, icon, text, tip) =>
    `<div style="padding:0 10px 8px"><span title="${tip.replace(/"/g,'&quot;')}" style="background:${bg};color:${fg};border-radius:4px;padding:2px 7px;font-size:11px;font-weight:600;display:inline-flex;align-items:center;gap:4px"><i class="ti ${icon}" style="font-size:12px"></i>${text}</span></div>`;
  let out = '';
  if (n.includes('SKU not on this page'))
    out += pill('#fee2e2', '#b91c1c', 'ti-alert-triangle', 'SKU not on this page',
                'Our SKU is not one of the variants on this competitor page — wrong page matched');
  if (n.includes('Back in Visual Displays catalogue'))
    out += pill('var(--ab)', 'var(--amb)', 'ti-rotate-clockwise', 'Back in catalogue',
                'Was archived as removed from Visual Displays; the product is back — check and confirm');
  return out;
}

function renderReviewRows(rows) {
  $('review-tbody').innerHTML = rows.map(r => {
    const sku   = r.skus        || {};
    const comp  = r.competitors || {};
    const view  = reviewView(r);
    const snap  = view.snap;

    const ourPriceEx = sku.price_ex_vat ? parseFloat(sku.price_ex_vat) : null;
    const unitQty    = sku.unit_qty && sku.unit_qty > 1 ? sku.unit_qty : null;
    const ourPerUnit = (unitQty && ourPriceEx) ? ourPriceEx / unitQty : null;
    const ourUrl     = ukposUrl(sku.sku_id, sku.product_url, sku.slug);
    const ourThumb   = thumbUrl(sku.image_url||'', 50, 50);

    const { indicative, theirRaw, theirVat, theirEx } = view;
    const theirPerU = (unitQty && theirEx) ? theirEx / unitQty : null;
    const diff = view.diff;

    const statusPill = {
      review:   `<span style="background:var(--ab);color:var(--amb);border-radius:4px;padding:2px 7px;font-size:11px;font-weight:500">Needs review</span>`,
      matched:  r.human_reviewed
                ? `<span style="background:var(--gb);color:var(--grn);border-radius:4px;padding:2px 7px;font-size:11px;font-weight:500">✓ Confirmed</span>`
                : `<span style="background:var(--bb);color:var(--blu);border-radius:4px;padding:2px 7px;font-size:11px;font-weight:500">🤖 AI matched</span>`,
      rejected: `<span style="background:var(--bg);color:var(--t3);border-radius:4px;padding:2px 7px;font-size:11px;border:1px solid var(--border)">Rejected</span>`,
      amended:  `<span style="background:var(--ab);color:var(--amb);border-radius:4px;padding:2px 7px;font-size:11px;font-weight:500"><i class="ti ti-clock" style="font-size:11px"></i> Needs rescrape</span>`,
    }[r.match_status] || '—';

    /* ── Action cell ── */
    const actions = matchTab === 'amended' ? `
      <div style="font-size:11px;color:var(--amb);padding:4px 0;display:flex;align-items:center;gap:6px">
        <i class="ti ti-clock" style="font-size:13px"></i>
        Queued for rescrape
        ${r.previous_url ? `<span style="font-size:10px;color:var(--t3);margin-left:4px" title="Previous URL: ${r.previous_url}">↩ URL updated</span>` : ''}
      </div>` : matchTab === 'review' ? `
      <div style="display:flex;gap:4px;flex-wrap:wrap">
        <button class="btn sm prim"   style="font-size:11px;padding:3px 7px" onclick="event.stopPropagation();quickApprove(${r.id},this)"><i class="ti ti-check"></i> Confirm</button>
        <button class="btn sm"        style="font-size:11px;padding:3px 7px" onclick="event.stopPropagation();showUpdateUrl(${r.id})"><i class="ti ti-link"></i> Update URL</button>
        <button class="btn sm danger" style="font-size:11px;padding:3px 7px" onclick="event.stopPropagation();quickRejectNoProduct(${r.id},this)" title="Competitor doesn't sell this product"><i class="ti ti-x"></i> Reject</button>
      </div>
      <div id="rrow-update-${r.id}" style="display:none;margin-top:6px">
        <div style="font-size:11px;color:var(--t2);margin-bottom:4px">Paste the correct competitor product URL:</div>
        <div style="display:flex;gap:4px;flex-wrap:wrap">
          <input id="rrow-url-${r.id}" type="text" value="${(r.competitor_url||'').replace(/"/g,'&quot;')}" placeholder="https://competitor.com/product"
            autocomplete="new-password" spellcheck="false"
            style="flex:1;min-width:200px;padding:5px 8px;font-size:11px;border:1px solid var(--bm);border-radius:var(--r);font-family:inherit;outline:none">
          <button class="btn sm prim"  style="font-size:11px" onclick="event.stopPropagation();quickReject(${r.id},this,true)"><i class="ti ti-device-floppy"></i> Save</button>
          <button class="btn sm ghost" style="font-size:11px" onclick="event.stopPropagation();hideUpdateUrl(${r.id})">Cancel</button>
        </div>
      </div>` : matchTab !== 'rejected' ? `
      <button class="btn sm ghost" style="font-size:11px" onclick="event.stopPropagation();revertToReview(${r.id},this)">
        <i class="ti ti-rotate-clockwise"></i> Re-review
      </button>` : '';

    return `<tr class="${rowClass(diff)} tr-link" id="rrow-${r.id}" onclick="go('sku-detail',{skuId:'${r.sku_id}',fromPanel:'review'})">
      <td style="padding:4px 8px;width:58px">
        <div style="width:50px;height:50px;border:1px solid var(--border);border-radius:5px;overflow:hidden;background:var(--bb);display:flex;align-items:center;justify-content:center;flex-shrink:0">
          ${ourThumb ? `<img src="${ourThumb}" style="width:100%;height:100%;object-fit:contain" onerror="this.style.display='none'">` : `<i class="ti ti-photo" style="font-size:16px;color:var(--t3)"></i>`}
        </div>
      </td>
      <td style="min-width:140px">
        <a href="${ourUrl}" target="_blank" rel="noopener" onclick="event.stopPropagation()"
          style="display:inline-flex;align-items:center;gap:4px;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:var(--blu);text-decoration:none;font-weight:600">
          ${r.sku_id}<i class="ti ti-arrow-up-right" style="font-size:13px"></i>
        </a>
        <a href="${ourUrl}" target="_blank" rel="noopener" onclick="event.stopPropagation()"
          style="font-size:12px;color:var(--t2);display:block;line-height:1.3;text-decoration:none;margin-top:2px">
          ${sku.short_title||''}
        </a>
      </td>
      <td style="white-space:nowrap;font-weight:500">
        ${ourPriceEx ? fmtPrice(ourPriceEx) : '—'} <span class="vat vex" style="font-size:10px">ex</span>
        ${ourPerUnit ? `<div style="font-size:11px;font-weight:600;background:#fef08a;color:#854d0e;border-radius:3px;padding:1px 5px;display:inline-block;margin-top:2px">${fmtPrice(ourPerUnit)}/unit</div>` : ''}
      </td>
      <td style="min-width:140px;padding:0">
        ${r.competitor_url
          ? `<a href="${r.competitor_url}" target="_blank" rel="noopener" onclick="event.stopPropagation()"
              style="display:block;padding:8px 10px;text-decoration:none;height:100%">
              <div style="font-weight:600;color:var(--blu);display:flex;align-items:center;gap:4px">
                ${comp.name||'—'}<i class="ti ti-arrow-up-right" style="font-size:13px;flex-shrink:0"></i>
              </div>
              <div style="font-size:11px;color:var(--t3);margin-top:2px;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                ${r.competitor_url.replace('https://','').replace('http://','').slice(0,50)}
              </div>
             </a>`
          : `<div style="padding:8px 10px">
              <div style="font-weight:500;color:var(--t2)">${comp.name||'—'}</div>
              <div style="font-size:11px;color:var(--t3);margin-top:2px">No URL set</div>
             </div>`}
        ${matchNoteFlags(r)}
      </td>
      <td style="white-space:nowrap;font-weight:500">
        ${theirEx
          ? `${fmtPrice(theirEx)} ${vatPill(theirVat)}
             ${indicative ? `<div style="font-size:10px;font-weight:600;color:var(--amb);margin-top:2px" title="Read from the competitor's variant data, not yet scraped">INDICATIVE</div>` : ''}
             ${theirPerU ? `<div style="font-size:11px;font-weight:600;background:#fef08a;color:#854d0e;border-radius:3px;padding:1px 5px;display:inline-block;margin-top:2px">${fmtPrice(theirPerU)}/unit</div>` : ''}`
          : `<span style="color:var(--t3);font-size:12px">Not yet scraped</span>`}
      </td>
      <td>${diff != null ? `<span class="${diffClass(diff)}">${diffLabel(diff)}</span>` : '—'}</td>
      <td>${confWidget(r.confidence)}</td>
      <td onclick="event.stopPropagation()" style="min-width:220px">${actions}</td>
      <td style="white-space:nowrap">${statusPill}</td>
      <td style="font-size:12px;color:var(--t3);white-space:nowrap">${ts(r.reviewed_at||r.updated_at)}</td>
      <td>${stockBadge(snap.availability)}</td>
      <td style="font-size:12px;color:var(--t3);white-space:nowrap">${ts(snap.scraped_at)}</td>
      <td><button class="btn sm ghost" onclick="event.stopPropagation();openDrawer('${r.sku_id}','${(sku.short_title||'').replace(/'/g,"\\'")}','${fmtPrice(ourPriceEx)}','review')"
        style="font-size:11px;padding:4px 8px">Quick view</button></td>
    </tr>`;
  }).join('');
}

function sortReviewTable(col) {
  const dir = (sortState.review?.col === col && sortState.review?.dir === 1) ? -1 : 1;
  sortState.review = { col, dir };
  updateSortHeaders('review-table', 'review', col);
  const getV = r => {
    const sku  = r.skus || {};
    const comp = r.competitors || {};
    const v    = reviewView(r);
    const snap = v.snap;
    if (col === 'sku_id')          return r.sku_id||'';
    if (col === 'short_title')     return (sku.short_title||'').toLowerCase();
    if (col === 'competitor_name') return (comp.name||'').toLowerCase();
    if (col === 'our_price')       return parseFloat(sku.price_ex_vat||0);
    if (col === 'their_price')     return v.theirEx ?? 999999;
    if (col === 'diff')            return v.diff ?? 999999;
    if (col === 'confidence')      return parseFloat(r.confidence||0);
    if (col === 'match_source')    return r.match_source||'';
    if (col === 'reviewed_at')     return r.reviewed_at ? new Date(r.reviewed_at).getTime() : 0;
    if (col === 'availability')    return (snap.availability||'').toLowerCase();
    if (col === 'scraped_at')      return snap.scraped_at ? new Date(snap.scraped_at).getTime() : 0;
    return '';
  };
  reviewData.sort((a,b) => cmpVal(getV(a), getV(b), dir));
  reviewPage = 1;
  renderReviewPage();
}

function showUpdateUrl(id)  { $(`rrow-update-${id}`).style.display = ''; $(`rrow-url-${id}`)?.focus(); }
function hideUpdateUrl(id)  { $(`rrow-update-${id}`).style.display = 'none'; }
function showRejectOptions(id) { showUpdateUrl(id); }
function hideRejectOptions(id) { hideUpdateUrl(id); }

async function quickRejectNoProduct(matchId, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<i class="ti ti-loader"></i>';
  try {
    await authPost(`/review/${matchId}`, { decision: 'reject' });
    await sb.from('competitor_matches').update({
      match_source: 'human', human_reviewed: true,
      reviewed_at:  new Date().toISOString(),
      competitor_url: null,
    }).eq('id', matchId);
    const r = reviewAllRows.find(r => r.id === matchId);
    if (r) { r.match_status='rejected'; r.human_reviewed=true; r.match_source='human'; r.reviewed_at=new Date().toISOString(); r.competitor_url=null; }
    const row = $(`rrow-${matchId}`);
    if (row) row.remove();
    updateMatchTabCounts(); filterReview(); loadDashboard();
  } catch(e) { btn.disabled=false; btn.innerHTML=orig; alert(e.message); }
}

async function quickApprove(matchId, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<i class="ti ti-loader"></i>';
  try {
    await authPost(`/review/${matchId}`, { decision: 'approve' });
    await sb.from('competitor_matches').update({ match_source:'human', human_reviewed:true, reviewed_at:new Date().toISOString() }).eq('id', matchId);
    const r = reviewAllRows.find(r => r.id === matchId);
    if (r) { r.match_status='matched'; r.human_reviewed=true; r.match_source='human'; r.reviewed_at=new Date().toISOString(); }
    const row = $(`rrow-${matchId}`);
    if (row) row.remove();
    updateMatchTabCounts(); filterReview(); loadDashboard();
  } catch(e) { btn.disabled=false; btn.innerHTML=orig; alert(e.message); }
}

async function quickReject(matchId, btn, saveUrl) {
  const orig = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<i class="ti ti-loader"></i>';
  try {
    const urlInput = $(`rrow-url-${matchId}`);
    const newUrl   = saveUrl && urlInput ? urlInput.value.trim() : null;

    if (newUrl && newUrl.startsWith('http')) {
      // URL provided — route through /correct: status becomes 'amended', not 'rejected'
      const json = await authPost(`/review/${matchId}/correct`, { url: newUrl });
      if (!json.ok) throw new Error(json.error || 'Save failed');
      const r = reviewAllRows.find(r => r.id === matchId);
      if (r) { r.match_status='amended'; r.human_reviewed=true; r.competitor_url=newUrl; }
    } else {
      // No URL — straight reject
      await authPost(`/review/${matchId}`, { decision: 'reject' });
      await sb.from('competitor_matches').update({
        match_source:'human', human_reviewed:true, reviewed_at:new Date().toISOString()
      }).eq('id', matchId);
      const r = reviewAllRows.find(r => r.id === matchId);
      if (r) { r.match_status='rejected'; r.human_reviewed=true; r.match_source='human'; r.reviewed_at=new Date().toISOString(); }
    }

    const row = $(`rrow-${matchId}`);
    if (row) row.remove();
    updateMatchTabCounts(); filterReview(); loadDashboard();
  } catch(e) { btn.disabled=false; btn.innerHTML=orig; alert(e.message); }
}

async function revertToReview(matchId, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<i class="ti ti-loader"></i>';
  try {
    await sb.from('competitor_matches').update({ match_status:'review', match_source:'scraper_search', human_reviewed:false, reviewed_at:null }).eq('id', matchId);
    const r = reviewAllRows.find(r => r.id === matchId);
    if (r) { r.match_status='review'; r.human_reviewed=false; r.match_source='scraper_search'; r.reviewed_at=null; }
    updateMatchTabCounts(); filterReview();
  } catch(e) { btn.disabled=false; btn.innerHTML=orig; alert(e.message); }
}

async function reviewDecision(matchId, decision, btn) {
  btn.disabled = true;
  try {
    await authPost(`/review/${matchId}`, { decision });
    await sb.from('competitor_matches').update({
      match_source:   'human',
      human_reviewed: true,
      reviewed_at:    new Date().toISOString(),
    }).eq('id', matchId);
    const row = $(`rev-${matchId}`);
    if (row) { row.style.opacity = '.4'; row.style.pointerEvents = 'none'; btn.textContent = decision === 'approve' ? '✓ Confirmed' : 'Rejected'; }
    reviewAllRows = reviewAllRows.filter(r => r.id !== matchId);
    loadDashboard();
  } catch (e) { btn.disabled = false; alert(e.message); }
}

function skipReview(matchId) {
  const row = $(`rev-${matchId}`);
  if (row) row.style.display = 'none';
}

function showCorrectUrl(matchId) {
  $(`rev-actions-${matchId}`).style.display = 'none';
  $(`rev-url-wrap-${matchId}`).style.display = 'block';
  const input = $(`rev-url-${matchId}`);
  if (input) input.focus();
}

function cancelReject(matchId) {
  $(`rev-actions-${matchId}`).style.display = 'flex';
  $(`rev-url-wrap-${matchId}`).style.display = 'none';
}

async function saveCorrectUrl(matchId, btn) {
  const input  = $(`rev-url-${matchId}`);
  const newUrl = (input?.value || '').trim();
  if (!newUrl || !newUrl.startsWith('http')) {
    input.style.borderColor = 'var(--red)';
    input.placeholder = 'Must be a valid URL starting with https://…';
    return;
  }
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Saving…';
  try {
    // POST to edge function — sets status='amended', saves previous_url,
    // sets awaiting_scrape=true. Row leaves review queue immediately.
    const json = await authPost(`/review/${matchId}/correct`, { url: newUrl });
    if (!json.ok) throw new Error(json.error || 'Save failed');
    // Optimistic removal from review queue DOM
    const row = $(`rev-${matchId}`);
    if (row) row.remove();
    // Update local cache so tab counts update correctly
    const cached = reviewAllRows.find(r => r.id === matchId);
    if (cached) { cached.match_status = 'amended'; cached.human_reviewed = true; cached.competitor_url = newUrl; }
    updateMatchTabCounts();
    filterReview();
    loadDashboard();
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    alert('Save failed: ' + e.message);
  }
}

/* ════════════════════════════════════════
   BY CATEGORY
════════════════════════════════════════ */
let allSkus = [], catL4 = null, catL5 = null;

async function loadByCategory() {
  if (!allSkus.length) {
    const { data } = await sb.from('skus').select('sku_id,short_title,price_ex_vat,product_url,availability,cat_l4,cat_l5,image_url,slug').eq('active',true).order('sku_id');
    allSkus = data || [];
  }
  catL4 = null; catL5 = null;
  renderCategoryLevel();
}

let catPage = 1;
const catPageSize = 50;

function renderCategoryLevel() {
  const sub     = $('bycat-sub');
  const content = $('bycat-content');

  if (!catL4) {
    catPage = 1;
    sub.textContent = `${allSkus.length.toLocaleString()} SKUs across ${new Set(allSkus.map(s=>s.cat_l4).filter(Boolean)).size} categories`;
    const counts = {};
    allSkus.forEach(s => { if (s.cat_l4) counts[s.cat_l4] = (counts[s.cat_l4]||0) + 1; });
    const cats = Object.entries(counts).sort((a,b)=>a[0].localeCompare(b[0]));
    content.innerHTML = `<div class="cat-grid">${cats.map(([name, count]) => {
      const safe = name.replace(/'/g,"\\'");
      return `<div class="cat-tile" onclick="selectCat4('${safe}')">
        <div style="font-weight:500;font-size:14px;margin-bottom:3px">${name}</div>
        <div class="ct-count">${count} SKUs</div>
      </div>`;
    }).join('')}</div>`;
    return;
  }

  const skusInCat = allSkus.filter(s => s.cat_l4 === catL4 && (!catL5 || (s.cat_l5||'(other)') === catL5));
  const sub5s = [...new Set(allSkus.filter(s=>s.cat_l4===catL4&&s.cat_l5).map(s=>s.cat_l5))].sort();

  const breadcrumb = `
    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:12px">
      <button class="btn sm ghost" onclick="catL4=null;catL5=null;catPage=1;renderCategoryLevel()"><i class="ti ti-arrow-left"></i> All categories</button>
      <span style="color:var(--t3)">/</span>
      ${catL5
        ? `<span onclick="catL5=null;catPage=1;renderCategoryLevel()" style="cursor:pointer;color:var(--blu)">${catL4}</span>
           <span style="color:var(--t3)">/</span>
           <span style="font-weight:500">${catL5}</span>`
        : `<span style="font-weight:500">${catL4}</span>`}
    </div>`;

  let subTiles = '';
  if (!catL5 && sub5s.length > 1) {
    const counts = {};
    allSkus.filter(s=>s.cat_l4===catL4).forEach(s=>{ const k=s.cat_l5||'(other)'; counts[k]=(counts[k]||0)+1; });
    subTiles = `<div class="cat-grid" style="margin-bottom:16px">${
      Object.entries(counts).sort((a,b)=>a[0].localeCompare(b[0])).map(([name,count]) => {
        const safe = name.replace(/'/g,"\\'");
        return `<div class="cat-tile" onclick="selectCat5('${safe}')">
          <div style="font-weight:500;font-size:14px;margin-bottom:3px">${name}</div>
          <div class="ct-count">${count} SKUs</div>
        </div>`;
      }).join('')
    }</div>`;
  }

  sub.textContent = `${skusInCat.length} SKUs${catL5 ? ' in '+catL5 : ' in '+catL4}`;
  const start  = (catPage - 1) * catPageSize;
  const page   = skusInCat.slice(start, start + catPageSize);
  const from   = start + 1;
  const to     = start + page.length;

  const table = `
    <div style="font-size:13px;color:var(--t2);margin-bottom:8px">${from}–${to} of ${skusInCat.length} SKUs</div>
    <div class="card-0p">
      <table><thead><tr>
        <th style="border-left:3px solid transparent">SKU ID</th>
        <th>Product</th>
        <th>Our price</th>
        <th>Stock</th>
        <th style="width:50px"></th>
      </tr></thead><tbody>${page.map(s => `
        <tr class="tr-link" onclick="go('sku-detail',{skuId:'${s.sku_id}',fromPanel:'bycat'})">
          <td><span style="font-family:Arial,Helvetica,sans-serif;color:var(--blu)">${s.sku_id}</span></td>
          <td style="color:var(--text)">${s.short_title||''}</td>
          <td style="font-weight:500">${fmtPrice(s.price_ex_vat)} <span class="vat vex">ex</span></td>
          <td>${stockBadge(s.availability)}</td>
          <td>→</td>
        </tr>`).join('')}
      </tbody></table>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 0;font-size:13px;color:var(--t2)">
      <span>${from}–${to} of ${skusInCat.length}</span>
      <div style="display:flex;gap:6px">
        ${catPage>1 ? `<button class="btn sm" onclick="catPage--;renderCategoryLevel()">← Prev</button>` : ''}
        ${to<skusInCat.length ? `<button class="btn sm" onclick="catPage++;renderCategoryLevel()">Next →</button>` : ''}
      </div>
    </div>`;

  content.innerHTML = breadcrumb + subTiles + table;
}

// Keep the By-competitor numbers fresh while that page is open (new scrapes land every few minutes)
setInterval(() => {
  const p = document.getElementById('p-bycomp');
  if (p && p.classList.contains('active') && !document.hidden) loadByCompetitor(true);
}, 60000);
document.addEventListener('visibilitychange', () => {
  const p = document.getElementById('p-bycomp');
  if (!document.hidden && p && p.classList.contains('active')) loadByCompetitor(true);
});

function selectCat4(name) { catL4 = name; catL5 = null; catPage = 1; renderCategoryLevel(); }
function selectCat5(name) { catL5 = name; catPage = 1; renderCategoryLevel(); }

/* ════════════════════════════════════════
   BY COMPETITOR (list)
════════════════════════════════════════ */
async function loadByCompetitor(silent = false) {
  try {
    const [{ data: comps }, { data: snaps }, { data: druns }] = await Promise.all([
      sb.from('competitors').select('id,name,domain,vat_status,active').eq('active',true).order('name'),
      sb.from('latest_snapshots').select('competitor_id,diff_pct_normalised,diff_pct,competitor_price').not('competitor_price','is',null),
      sb.from('discovery_runs').select('competitor_id,status,completed_at,urls_found').order('started_at', {ascending:false}),
    ]);

    if (!comps?.length) {
      $('bycomp-tbody').innerHTML = '<tr><td colspan="10" style="padding:20px;text-align:center;color:var(--t2)">No competitors found</td></tr>';
      return;
    }

    // Keep only the most recent run per competitor
    const discoveryMap = {};
    (druns || []).forEach(r => {
      if (!discoveryMap[r.competitor_id]) discoveryMap[r.competitor_id] = r;
    });

    const stats = {};
    (snaps || []).forEach(s => {
      const cid  = s.competitor_id;
      const diff = s.diff_pct_normalised ?? s.diff_pct ?? 0;
      if (!stats[cid]) stats[cid] = { matched:0, critical:0, warning:0, cheaper:0, parity:0 };
      stats[cid].matched++;
      if      (diff <= -T.red)               stats[cid].critical++;
      else if (diff <  -T.par)               stats[cid].warning++;   // includes the 'watch' band (-par to -amb)
      else if (diff >   T.par)               stats[cid].cheaper++;
      else                                   stats[cid].parity++;
    });

    bycompData = comps.map(c => ({
      ...c,
      _discovery: discoveryMap[c.id] || null,
      _matched:    stats[c.id]?.matched  ?? 0,
      _critical:   stats[c.id]?.critical ?? 0,
      _warning:    stats[c.id]?.warning  ?? 0,
      _cheaper:    stats[c.id]?.cheaper  ?? 0,
      _parity:     stats[c.id]?.parity   ?? 0,
    }));

    const keepCol = silent ? sortState.bycomp.col : null;
    if (keepCol) {
      // refresh in place and keep the user's current sort (toggleSort flips direction, so pre-flip it)
      sortState.bycomp.dir = -sortState.bycomp.dir;
      sortByCompTable(keepCol);
    } else {
      sortState.bycomp = { col: null, dir: 1 };
      renderByCompRows(bycompData);
      updateSortHeaders('bycomp-table', 'bycomp', null);
    }
    const sub = document.querySelector('#p-bycomp .cmd-sub');
    if (sub) sub.textContent = `Click a competitor to view their matched SKUs · numbers refresh automatically · updated ${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})}`;
  } catch (e) {
    if (silent) return;
    $('bycomp-tbody').innerHTML = `<tr><td colspan="10" style="color:var(--red);padding:8px">${e.message}</td></tr>`;
  }
}

/* ════════════════════════════════════════
   COMPETITOR DETAIL PAGE
════════════════════════════════════════ */
async function loadCompDetail(opts) {
  currentCompId   = opts.compId;
  currentCompName = opts.compName;
  currentCompSlug = opts.compSlug || slugify(opts.compName||'');
  const domain    = opts.compDomain || '';
  const vat       = opts.compVat || 'unknown';

  $('comp-detail-url').textContent = `pricewatch.ukpos.com/competitor/${currentCompSlug}`;
  $('comp-detail-name').textContent = currentCompName;
  $('comp-detail-sub').textContent = `${domain} · ${vat}-VAT`;
  history.replaceState(null, '', '#competitor/' + currentCompSlug);

  buildLegend('comp-detail-legend');

  $('comp-detail-stats').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  $('comp-sku-grid').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  $('comp-sku-tbody').innerHTML = '<tr><td colspan="8"><div class="loading"><span class="spinner"></span></div></td></tr>';

  try {
    const { data: snaps } = await sb.from('latest_snapshots').select('*').eq('competitor_id', currentCompId).not('competitor_price','is',null).order('diff_pct_normalised', {ascending:true, nullsFirst:false});
    compSkusAll = snaps || [];
    compSkusFiltered = [...compSkusAll];
    compTierFilter.clear();
    sortState.compSku = { col: null, dir: 1 };
    updateSortHeaders('comp-sku-table', 'compSku', null);
    renderCompDetail();
  } catch (e) {
    $('comp-sku-grid').innerHTML = `<div style="color:var(--red);padding:8px">${e.message}</div>`;
  }

  const defaultGrid = $('pref-default-grid')?.checked !== false;
  setCompView(defaultGrid ? 'grid' : 'list');
}

function compTierOf(s) {
  const t = getTier(s.diff_pct_normalised ?? s.diff_pct);
  return t === 'par' ? 'p' : t;
}

function compSortValue(r, col) {
  const diff = r.diff_pct_normalised ?? r.diff_pct;
  const raw  = r.competitor_price ? parseFloat(r.competitor_price) : null;
  const vat  = r.competitor_vat || r.competitor_vat_default || 'unknown';
  const ex   = raw ? normalisePrice(raw, vat) : null;
  if (col === 'sku_id')      return (r.sku_id||'').toLowerCase();
  if (col === 'short_title') return (r.short_title||'').toLowerCase();
  if (col === 'our_price')   return parseFloat(r.our_price||0);
  if (col === 'their_price') return ex ?? 999999;
  if (col === 'diff')        return parseFloat(diff??0);
  if (col === 'availability')return (r.availability||'').toLowerCase();
  if (col === 'scraped_at')  return r.scraped_at ? new Date(r.scraped_at).getTime() : 0;
  return '';
}

// Rows currently shown: search filter, then selected tiles (none selected = all), then column sort.
function compVisibleRows() {
  let rows = compTierFilter.size ? compSkusFiltered.filter(s => compTierFilter.has(compTierOf(s))) : [...compSkusFiltered];
  const { col, dir } = sortState.compSku || {};
  if (col) rows.sort((a, b) => cmpVal(compSortValue(a, col), compSortValue(b, col), dir));
  return rows;
}

function toggleCompTier(t) {
  if (t === 'all') compTierFilter.clear();
  else if (compTierFilter.has(t)) compTierFilter.delete(t);
  else compTierFilter.add(t);
  renderCompDetail();
}

// Shaded distribution of % difference (x) vs number of SKUs (y), 2%-wide bins, ends clamp at ±30%.
function compDistSvg(rows) {
  const LO = -30, HI = 30, BIN = 2, N = (HI - LO) / BIN;
  const bins = new Array(N).fill(0);
  rows.forEach(r => {
    const d = r.diff_pct_normalised ?? r.diff_pct;
    if (d === null || d === undefined) return;
    bins[Math.max(0, Math.min(N - 1, Math.floor((d - LO) / BIN)))]++;
  });
  const max = Math.max(1, ...bins);
  const W = 760, H = 144, pl = 30, pr = 8, pt = 6, pb = 28;
  const pw = W - pl - pr, ph = H - pt - pb;
  const X = v => pl + ((v - LO) / (HI - LO)) * pw;
  const Y = c => pt + ph - (c / max) * ph;
  const pts = bins.map((c, i) => [X(LO + i * BIN + BIN / 2), Y(c)]);
  let line = `M${X(LO)},${Y(bins[0])} L${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], mx = (x0 + x1) / 2;
    line += ` C${mx},${y0} ${mx},${y1} ${x1},${y1}`;
  }
  line += ` L${X(HI)},${Y(bins[N - 1])}`;
  const area = `${line} L${X(HI)},${pt + ph} L${X(LO)},${pt + ph} Z`;
  const zone = (a, b, fill) => `<rect x="${X(Math.max(a, LO))}" y="${pt}" width="${X(Math.min(b, HI)) - X(Math.max(a, LO))}" height="${ph}" fill="${fill}"/>`;
  const zones = zone(LO, -T.red, 'var(--rb)') + zone(-T.red, -T.amb, 'var(--ab)') + zone(-T.amb, -T.par, 'var(--wb)')
              + zone(-T.par, T.par, 'var(--bg)') + zone(T.par, HI, 'var(--gb)');
  // Selected tiles darken their band by 10%
  const bands = { r:[LO,-T.red], a:[-T.red,-T.amb], m:[-T.amb,-T.par], p:[-T.par,T.par], g:[T.par,HI] };
  const shade = [...compTierFilter].filter(t => bands[t]).map(t => zone(bands[t][0], bands[t][1], 'rgba(0,0,0,.10)')).join('');
  const ticks = [-30, -20, -10, 0, 10, 20, 30].map(v =>
    `<line x1="${X(v)}" x2="${X(v)}" y1="${pt + ph}" y2="${pt + ph + 3}" stroke="var(--t3)"/>
     <text x="${X(v)}" y="${pt + ph + 12}" text-anchor="middle" font-size="9" fill="var(--t2)">${v > 0 ? '+' + v : v}</text>`).join('');
  const hits = bins.map((c, i) => {
    const a = LO + i * BIN;
    return `<rect x="${X(a)}" y="${pt}" width="${pw / N}" height="${ph}" fill="transparent"><title>${a <= LO ? '≤' : ''}${a}% to ${a + BIN >= HI ? '≥' : ''}${a + BIN}%: ${c} SKU${c === 1 ? '' : 's'}</title></rect>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Distribution of price difference across matched SKUs">
    ${zones}${shade}
    <line x1="${pl}" x2="${W - pr}" y1="${pt + ph}" y2="${pt + ph}" stroke="var(--t3)"/>
    <line x1="${pl}" x2="${pl}" y1="${pt}" y2="${pt + ph}" stroke="var(--t3)"/>
    <path d="${area}" fill="var(--t2)" fill-opacity=".28"/>
    <line x1="${X(0)}" x2="${X(0)}" y1="${pt}" y2="${pt + ph}" stroke="var(--t2)" stroke-width="1" stroke-dasharray="2 3"/>
    <path d="${line}" fill="none" stroke="var(--t2)" stroke-width="1.5" stroke-linejoin="round"/>
    <text x="${pl - 4}" y="${pt + 8}" text-anchor="end" font-size="9" fill="var(--t2)">${max}</text>
    <text x="${pl - 4}" y="${pt + ph}" text-anchor="end" font-size="9" fill="var(--t2)">0</text>
    <text transform="translate(8 ${pt + ph / 2}) rotate(-90)" text-anchor="middle" font-size="9" fill="var(--t3)">SKUs</text>
    ${ticks}
    <text x="${pl + pw / 2}" y="${H - 3}" text-anchor="middle" font-size="9" fill="var(--t3)">% difference (negative = they are cheaper)</text>
    ${hits}
  </svg>`;
}

function renderCompDetail() {
  // Counts come from the search-filtered set so the tiles stay stable while tiles are toggled
  const base = compSkusFiltered;
  let crit=0, warn=0, watch=0, par=0, good=0;
  base.forEach(s => {
    const t = compTierOf(s);
    if(t==='r')crit++; else if(t==='a')warn++; else if(t==='m')watch++; else if(t==='g')good++; else par++;
  });

  const skus  = compVisibleRows();
  const total = base.length;
  const pctOf = n => total ? ((n / total) * 100).toFixed(1) + '%' : '0.0%';
  const sel   = compTierFilter;
  const tile  = (key, val, color, pct, label) => `
    <button type="button" class="comp-stat cs-tile${sel.has(key)?' active':''}" aria-pressed="${sel.has(key)}" onclick="toggleCompTier('${key}')" title="Click to filter by ${label.toLowerCase()} (select several to combine)">
      <div class="cs-val" style="color:${color}">${val}</div><div class="cs-pct">${pct}</div><div class="cs-label">${label}</div>
    </button>`;

  $('comp-detail-stats').innerHTML = `
    <button type="button" class="comp-stat cs-tile cs-all${sel.size?'':' active'}" aria-pressed="${!sel.size}" onclick="toggleCompTier('all')" title="Show all matched SKUs">
      <div class="cs-val">${sel.size ? skus.length : total}</div><div class="cs-pct">${sel.size ? `of ${total} · clear filter` : '&nbsp;'}</div><div class="cs-label">${sel.size ? 'Showing' : 'Matched SKUs'}</div>
    </button>
    ${tile('r', crit, 'var(--red)', pctOf(crit), 'Critical')}
    ${tile('a', warn, 'var(--amb)', pctOf(warn), 'Warning')}
    ${tile('m', watch,'var(--amb)', pctOf(watch),'Watch')}
    ${tile('p', par,  'var(--t2)',  pctOf(par),  'Parity')}
    ${tile('g', good, 'var(--grn)', pctOf(good), "We're cheaper")}
    <div class="comp-dist" id="comp-dist">${compDistSvg(base)}</div>`;

  $('comp-sku-grid').innerHTML = skus.length ? skus.map(s => {
    const diff = s.diff_pct_normalised ?? s.diff_pct;
    const tier = getTier(diff);
    const raw  = s.competitor_price ? parseFloat(s.competitor_price) : null;
    const vat  = s.competitor_vat || s.competitor_vat_default || 'unknown';
    const ex   = raw ? normalisePrice(raw, vat) : null;
    return `<div class="sku-card tier-${tier}" onclick="openDrawer('${s.sku_id}','${(s.short_title||'').replace(/'/g,"\\'")}','${fmtPrice(s.our_price)}','comp-detail')">
      <div class="sc-id">${s.sku_id}</div>
      <div class="sc-name">${s.short_title||''}</div>
      <div class="sc-prices"><span>Ours: ${fmtPrice(s.our_price)}</span><span>Theirs: ${ex?fmtPrice(ex):'—'}</span></div>
      <div class="sc-diff">${diffLabel(diff)}</div>
      ${s.availability==='out_of_stock'?'<div class="sc-oos">OOS at competitor</div>':''}
    </div>`;
  }).join('') : '<div style="color:var(--t2);font-size:12px;padding:20px;text-align:center">No matched SKUs found</div>';

  $('comp-sku-tbody').innerHTML = skus.length ? skus.map(s => {
    const diff = s.diff_pct_normalised ?? s.diff_pct;
    const raw  = s.competitor_price ? parseFloat(s.competitor_price) : null;
    const vat  = s.competitor_vat || s.competitor_vat_default || 'unknown';
    const ex   = raw ? normalisePrice(raw, vat) : null;
    return `<tr class="${rowClass(diff)} tr-link" onclick="openDrawer('${s.sku_id}','${(s.short_title||'').replace(/'/g,"\\'")}','${fmtPrice(s.our_price)}','comp-detail')">
      <td><span style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:var(--blu)">${s.sku_id}</span></td>
      <td style="font-size:11px;color:var(--t2);max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${s.short_title||''}</td>
      <td style="font-weight:500">${fmtPrice(s.our_price)}</td>
      <td style="font-weight:500">${ex?fmtPrice(ex):'—'}</td>
      <td><span class="${diffClass(diff)}">${diffLabel(diff)}</span></td>
      <td>${stockBadge(s.availability)}</td>
      <td style="font-size:10px;color:var(--t3)">${ts(s.scraped_at)}</td>
      <td><button class="btn sm ghost" onclick="event.stopPropagation();openDrawer('${s.sku_id}','${(s.short_title||'').replace(/'/g,"\\'")}','${fmtPrice(s.our_price)}','comp-detail')">→</button></td>
    </tr>`;
  }).join('') : '<tr><td colspan="8" style="text-align:center;color:var(--t2);padding:20px">No matched SKUs</td></tr>';
}

function setCompView(mode) {
  compViewMode = mode;
  $('comp-grid-wrap').style.display = mode === 'grid' ? '' : 'none';
  $('comp-list-wrap').style.display = mode === 'list' ? '' : 'none';
  $('tog-grid').classList.toggle('active', mode === 'grid');
  $('tog-list').classList.toggle('active', mode === 'list');
}

function filterCompSKUs(q) {
  compSkusFiltered = q
    ? compSkusAll.filter(s => s.sku_id.toLowerCase().includes(q.toLowerCase()) || (s.short_title||'').toLowerCase().includes(q.toLowerCase()))
    : [...compSkusAll];
  renderCompDetail();
}

// Exports exactly what is on screen: the search box, any selected tiles, and the current column sort.
function exportCompSkus() {
  const rows = compVisibleRows();
  if (!rows.length) { alert('No SKUs to export for the current filter.'); return; }
  const tierName = { r:'Critical', a:'Warning', m:'Watch', p:'Parity', g:"We're cheaper" };
  const out = [['SKU ID','Product','Our price (ex VAT)','Their price (ex VAT)','Their price (as listed)','Their VAT basis','Gap %','Status','Stock','Competitor URL','Last scraped']];
  rows.forEach(s => {
    const diff = s.diff_pct_normalised ?? s.diff_pct;
    const raw  = s.competitor_price ? parseFloat(s.competitor_price) : null;
    const vat  = s.competitor_vat || s.competitor_vat_default || 'unknown';
    const ex   = raw ? normalisePrice(raw, vat) : null;
    out.push([
      s.sku_id,
      s.short_title || '',
      s.our_price != null ? parseFloat(s.our_price).toFixed(2) : '',
      ex != null ? ex.toFixed(2) : '',
      raw != null ? raw.toFixed(2) : '',
      vat,
      diff != null ? parseFloat(diff).toFixed(1) : '',
      tierName[compTierOf(s)] || '',
      s.availability || '',
      s.competitor_url || '',
      s.scraped_at || ''
    ]);
  });
  const csv  = '﻿' + out.map(r => r.map(v => `"${String(v ?? '').replace(/"/g,'""')}"`).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  const tiers = compTierFilter.size ? '-' + [...compTierFilter].map(t => tierName[t]).join('+').toLowerCase().replace(/[^a-z+]/g,'') : '';
  a.href = url;
  a.download = `${currentCompSlug || 'competitor'}${tiers}-${new Date().toISOString().slice(0,10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ════════════════════════════════════════
   SKU DETAIL PAGE
════════════════════════════════════════ */
async function loadSkuDetail(opts) {
  currentSkuId = opts.skuId;
  $('sku-detail-url').textContent = `pricewatch.ukpos.com/sku/${currentSkuId}`;
  history.replaceState(null, '', '#sku/' + currentSkuId);
  buildLegend('sku-detail-legend');

  $('sku-hero-content').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  $('sku-comp-tbody').innerHTML = '<tr><td colspan="8"><div class="loading"><span class="spinner"></span></div></td></tr>';

  const backBtn = $('sku-detail-back');
  if (opts.fromPanel === 'comp-detail' && currentCompName) {
    backBtn.innerHTML = `<i class="ti ti-arrow-left"></i> ${currentCompName}`;
    backBtn.onclick = () => go('comp-detail', { compId: currentCompId, compName: currentCompName, compSlug: currentCompSlug });
  } else if (opts.fromPanel === 'bycat') {
    backBtn.innerHTML = '<i class="ti ti-arrow-left"></i> Category';
    backBtn.onclick = () => go('bycat');
  } else {
    backBtn.innerHTML = '<i class="ti ti-arrow-left"></i> All SKUs';
    backBtn.onclick = () => go('skus');
  }

  try {
    const { data: skuArr } = await sb.from('skus').select('*').eq('sku_id', currentSkuId).limit(1);
    const sku = skuArr?.[0];
    if (!sku) throw new Error('SKU not found');

    const ourPriceEx  = parseFloat(sku.price_ex_vat || 0);
    const ourPriceInc = ourPriceEx * 1.2;
    const unitQty     = sku.unit_qty && sku.unit_qty > 1 ? sku.unit_qty : null;
    const ourPerUnit  = unitQty ? ourPriceEx / unitQty : null;
    const siteUrl = ukposUrl(sku.sku_id, sku.product_url, sku.slug);
    $('sku-site-link').href = siteUrl;

    $('sku-hero-content').innerHTML = `
      <div class="sku-img">${sku.image_url
        ? `<img src="${thumbUrl(sku.image_url,144,144)}" style="width:100%;height:100%;object-fit:contain;border-radius:var(--r)" onerror="this.style.display='none'">`
        : `<i class="ti ti-photo" style="font-size:24px"></i>`}</div>
      <div style="flex:1">
        <div class="sku-id-badge">${sku.sku_id}</div>
        <div class="sku-name">${sku.short_title||sku.sku_id}</div>
        <div style="display:flex;align-items:baseline;gap:8px;margin:4px 0;flex-wrap:wrap">
          <span class="sku-price-main">${fmtPrice(ourPriceEx)}</span>
          <span class="vat vex">ex-VAT</span>
          <span style="font-size:12px;color:var(--t2)">${fmtPrice(ourPriceInc)} inc-VAT</span>
          ${ourPerUnit ? `<span style="font-size:12px;background:var(--ab);color:var(--amb);border-radius:4px;padding:1px 7px;font-weight:500">${fmtPrice(ourPerUnit)} per unit (pack of ${unitQty})</span>` : ''}
        </div>
        <div class="sku-attrs">
          ${sku.category ? `<span class="sku-attr">${sku.category}</span>` : ''}
          ${sku.material ? `<span class="sku-attr">${sku.material}</span>` : ''}
          ${sku.color    ? `<span class="sku-attr">${sku.color}</span>`    : ''}
          ${unitQty      ? `<span class="sku-attr" style="background:var(--ab);color:var(--amb);border-color:var(--abd)">Pack of ${unitQty}</span>` : ''}
          ${sku.mpn      ? `<span class="sku-attr">MPN: ${sku.mpn}</span>` : ''}
        </div>
      </div>`;

const [{ data: snaps }, { data: allComps }, { data: skuMatches }] = await Promise.all([
      sb.from('latest_snapshots').select('*,skus(unit_qty)').eq('sku_id', currentSkuId).order('diff_pct_normalised', {ascending:true, nullsFirst:false}),
      sb.from('competitors').select('id,name,domain,vat_status').eq('active', true).order('name'),
      sb.from('competitor_matches').select('competitor_id,match_status,competitor_url,notes,match_source,human_reviewed').eq('sku_id', currentSkuId),
    ]);

    const snapMap = {};
    (snaps || []).forEach(s => { snapMap[s.competitor_id] = s; });
    const matchMap = {};
    (skuMatches || []).forEach(m => { matchMap[m.competitor_id] = m; });

    const rows = (allComps || []).map(c => {
      const snap = snapMap[c.id];
      const m    = matchMap[c.id] || null;
      return snap
        ? { ...snap, _hasMatch: true, _match: m, competitor_url: snap.competitor_url || m?.competitor_url || null }
        : {
            sku_id: currentSkuId,
            competitor_id: c.id,
            competitor_name: c.name,
            competitor_domain: c.domain,
            competitor_vat: c.vat_status,
            competitor_price: null,
            competitor_url: null,
            diff_pct: null,
            diff_pct_normalised: null,
            availability: null,
            scraped_at: null,
            confidence: null,
            _hasMatch: false,
            _match: m,
            competitor_url: m && !['rejected','unavailable'].includes(m.match_status) ? m.competitor_url : null,
          };
    });

    skuCompData = rows;
    sortState.skuComp = { col: null, dir: 1 };
    updateSortHeaders('sku-comp-table', 'skuComp', null);
    renderSkuCompRows(rows);

  } catch (e) {
    $('sku-hero-content').innerHTML = `<div style="color:var(--red);padding:8px">${e.message}</div>`;
  }
}

/* ════════════════════════════════════════
   DRAWER
════════════════════════════════════════ */
async function openDrawer(skuId, name, price, fromPanel) {
  drawerSkuId  = skuId;
  drawerFromPanel = fromPanel;
  $('dr-id').textContent    = skuId;
  $('dr-name').textContent  = name;
  $('dr-price').textContent = price;

  const fpHandler = () => { closeDrawer(); go('sku-detail', { skuId, fromPanel }); };
  $('dr-fullpage-btn').onclick  = fpHandler;
  $('dr-fullpage-btn2').onclick = fpHandler;
  $('dr-scrape-btn').onclick = () => lookupSKU(skuId, $('dr-scrape-btn'));
  $('dr-review-btn').onclick = () => { closeDrawer(); go('review'); };

  $('drawer-overlay').classList.add('open');
  $('sku-drawer').classList.add('open');
  $('dr-rows').innerHTML = '<div class="loading"><span class="spinner"></span></div>';

  try {
    const { data: snaps } = await sb.from('latest_snapshots').select('*').eq('sku_id', skuId).order('diff_pct_normalised', {ascending:true, nullsFirst:false});
    const rows = snaps || [];
    if (!rows.length) {
      $('dr-rows').innerHTML = '<div style="color:var(--t2);font-size:12px;padding:8px">No competitor data yet — run a scrape first.</div>';
      return;
    }

    const ourPriceEx = rows[0]?.our_price ? parseFloat(rows[0].our_price) : null;

    const entries = rows
      .filter(r => r.competitor_price)
      .map(r => {
        const raw = parseFloat(r.competitor_price);
        const vat = r.competitor_vat || r.competitor_vat_default || 'unknown';
        const ex  = normalisePrice(raw, vat);
        return { name: r.competitor_name||'—', domain: r.competitor_domain||'', vat, ex, raw, diff: r.diff_pct_normalised??r.diff_pct, avail: r.availability, isUs: false };
      });

    if (ourPriceEx) {
      entries.push({ name: 'UKPOS', domain: 'ukpos.com', vat: 'ex', ex: ourPriceEx, raw: ourPriceEx, diff: 0, avail: 'in_stock', isUs: true });
    }

    entries.sort((a, b) => (a.ex||999999) - (b.ex||999999));

    $('dr-rows').innerHTML = entries.map((e, i) => {
      const rank = i + 1;
      const tier = e.isUs ? 'us' : getTier(e.diff);
      const tierColors = {
        r: { bg: 'var(--rb)', border: 'var(--rbd)', txt: 'var(--red)' },
        a: { bg: 'var(--ab)', border: 'var(--abd)', txt: 'var(--amb)' },
        m: { bg: 'var(--wb)', border: 'var(--wbd)', txt: 'var(--amb)' },
        g: { bg: 'var(--gb)', border: 'var(--gbd)', txt: 'var(--grn)' },
        p: { bg: 'var(--bg)', border: 'var(--border)', txt: 'var(--t2)' },
        us:{ bg: '#111110',   border: 'var(--orange)', txt: '#fff' },
      };
      const c = tierColors[tier] || tierColors.p;
      const rankColor = rank === 1 ? '#f59e0b' : e.isUs ? 'rgba(255,255,255,.5)' : 'var(--t3)';
      const diffHtml = e.isUs
        ? `<span style="font-size:10px;color:rgba(255,255,255,.4)">our price</span>`
        : `<span class="${diffClass(e.diff)}" style="${tier==='us'?'color:#fff':''}">${diffLabel(e.diff)}</span>`;
      const oosHtml = e.avail === 'out_of_stock' ? `<span style="font-size:10px;opacity:.55;margin-top:2px;display:block">OOS</span>` : '';

      return `<div style="display:grid;grid-template-columns:28px 1fr auto;align-items:center;gap:10px;padding:9px 12px;border-radius:var(--r);border:1px solid ${c.border};background:${c.bg};margin-bottom:6px${e.isUs?';box-shadow:0 0 0 2px var(--orange)':''}">
        <div style="font-size:13px;font-weight:700;color:${rankColor};text-align:center;line-height:1">${rank}</div>
        <div>
          <div style="font-weight:${e.isUs?'700':'500'};font-size:12px;color:${e.isUs?'#fff':'var(--text)'}">${e.name}</div>
          <div style="font-size:10px;color:${e.isUs?'rgba(255,255,255,.45)':'var(--t2)'}">${e.domain} ${e.isUs?'':vatPill(e.vat)}</div>
          ${oosHtml}
        </div>
        <div style="text-align:right">
          <div style="font-size:16px;font-weight:600;color:${e.isUs?'#fff':'var(--text)'}">${e.ex ? fmtPrice(e.ex) : '—'}</div>
          <div style="margin-top:2px">${diffHtml}</div>
        </div>
      </div>`;
    }).join('');

  } catch (e) {
    $('dr-rows').innerHTML = `<div style="color:var(--red);font-size:12px;padding:8px">${e.message}</div>`;
  }
}

function closeDrawer() {
  $('drawer-overlay').classList.remove('open');
  $('sku-drawer').classList.remove('open');
}

/* ════════════════════════════════════════
   SCHEDULE + RUN HISTORY
════════════════════════════════════════ */
async function loadRuns() {
  try {
    const [{ data: rows }, { data: progress }] = await Promise.all([
      sb.from('sync_runs').select('*').order('started_at', {ascending: false}).limit(20),
      sb.from('scrape_progress').select('batch_id,sku_id').order('attempted_at', {ascending: false}).limit(5000),
    ]);

    const totalSkus = 2634;
    if (progress?.length) {
      const batches = {};
      progress.forEach(p => { batches[p.batch_id] = (batches[p.batch_id]||0) + 1; });
      const batchLines = Object.entries(batches).map(([id, done]) => {
        const pct  = Math.round(done / totalSkus * 100);
        const remaining = totalSkus - done;
        const estDate   = new Date(Date.now() + (remaining/570)*24*60*60*1000);
        const estStr    = estDate.toLocaleDateString('en-GB',{day:'numeric',month:'short'});
        return `<div style="margin-bottom:10px">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">
            <span style="font-weight:500">Batch: ${id}</span>
            <span style="color:var(--t2)">${done.toLocaleString()} / ${totalSkus.toLocaleString()} SKUs · ${pct}% · est. complete ${estStr}</span>
          </div>
          <div style="height:8px;background:var(--bb);border-radius:4px;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:var(--blu);border-radius:4px;transition:width .3s"></div>
          </div>
        </div>`;
      }).join('');
      $('run-summary-cards').insertAdjacentHTML('beforebegin', `
        <div class="card" style="margin-bottom:14px;padding:14px 16px">
          <div class="card-hd" style="padding:0 0 10px"><div class="card-title">Full crawl progress</div></div>
          ${batchLines}
        </div>`);
    }

    if (!rows?.length) {
      $('run-history').innerHTML = '<div style="color:var(--t2);padding:8px">No runs yet.</div>';
      return;
    }

    const last = rows.find(r => r.status === 'complete') || rows[0];
    const dur  = last.completed_at
      ? Math.round((new Date(last.completed_at) - new Date(last.started_at)) / 60000)
      : null;

    const cards = [
      { label: 'Pairs attempted',   val: (last.pairs_attempted||last.skus_attempted||0).toLocaleString(), icon: 'ti-refresh',      color: 'var(--blu)' },
      { label: 'Prices found',      val: (last.prices_found||0).toLocaleString(),                         icon: 'ti-currency-pound',color: 'var(--grn)' },
      { label: 'Confirmed matches', val: (last.matches_confirmed||0).toLocaleString(),                    icon: 'ti-circle-check', color: 'var(--grn)' },
      { label: 'In review queue',   val: (last.matches_review||last.review_queue||0).toLocaleString(),    icon: 'ti-eye-check',    color: 'var(--amb)' },
      { label: 'Failed',            val: (last.skus_failed||0).toLocaleString(),                          icon: 'ti-alert-circle', color: 'var(--red)' },
      { label: 'OOS flagged',       val: (last.oos_flagged||0).toLocaleString(),                          icon: 'ti-package-off',  color: 'var(--t2)'  },
      { label: 'Duration',          val: dur != null ? dur+'m' : '—',                                     icon: 'ti-clock',        color: 'var(--t2)'  },
      { label: 'Mode',              val: last.scrape_mode || last.trigger || '—',                         icon: 'ti-settings',     color: 'var(--t2)'  },
    ];
    $('run-summary-cards').innerHTML = cards.map(c => `
      <div class="card" style="padding:12px 14px">
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:4px">
          <i class="ti ${c.icon}" style="font-size:14px;color:${c.color}"></i>
          <span style="font-size:12px;color:var(--t2)">${c.label}</span>
        </div>
        <div style="font-size:22px;font-weight:600;color:${c.color}">${c.val}</div>
        <div style="font-size:11px;color:var(--t3);margin-top:2px">last run · ${ts(last.started_at)}</div>
      </div>`).join('');

    $('run-history-sub').textContent = `${rows.length} most recent runs`;
    $('run-history').innerHTML = `
      <div style="overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:13px"><thead><tr>
          <th style="text-align:left;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Started</th>
          <th style="text-align:left;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Mode</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Pairs</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Prices found</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Confirmed</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Review</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Failed</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">OOS</th>
          <th style="text-align:right;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Duration</th>
          <th style="text-align:left;padding:6px 10px;border-bottom:1px solid var(--border);color:var(--t2)">Status</th>
        </tr></thead><tbody>
        ${rows.map(r => {
          const d    = r.completed_at ? Math.round((new Date(r.completed_at)-new Date(r.started_at))/60000)+'m' : '…';
          const bc   = r.status==='complete'?'b-g':r.status==='running'?'b-blu':'b-a';
          const pairs = r.pairs_attempted || r.skus_attempted || 0;
          const pricePct = pairs > 0 ? Math.round((r.prices_found||0)/pairs*100) : null;
          return `<tr style="border-bottom:1px solid var(--border)">
            <td style="padding:7px 10px">${ts(r.started_at)}</td>
            <td style="padding:7px 10px;color:var(--t2)">${r.scrape_mode||r.trigger||'—'}</td>
            <td style="padding:7px 10px;text-align:right">${pairs.toLocaleString()}</td>
            <td style="padding:7px 10px;text-align:right">
              ${(r.prices_found||0).toLocaleString()}
              ${pricePct!=null ? `<span style="font-size:11px;color:var(--t3);margin-left:4px">${pricePct}%</span>` : ''}
            </td>
            <td style="padding:7px 10px;text-align:right;color:var(--grn);font-weight:500">${(r.matches_confirmed||0).toLocaleString()}</td>
            <td style="padding:7px 10px;text-align:right;color:var(--amb)">${(r.matches_review||r.review_queue||0).toLocaleString()}</td>
            <td style="padding:7px 10px;text-align:right;color:${r.skus_failed>0?'var(--red)':'var(--t3)'}">${(r.skus_failed||0).toLocaleString()}</td>
            <td style="padding:7px 10px;text-align:right;color:var(--t2)">${(r.oos_flagged||0).toLocaleString()}</td>
            <td style="padding:7px 10px;text-align:right;color:var(--t2)">${d}</td>
            <td style="padding:7px 10px"><span class="badge ${bc}">${r.status||'—'}</span></td>
          </tr>`;
        }).join('')}
        </tbody></table>
      </div>`;
  } catch (e) {
    $('run-history').innerHTML = `<div style="color:var(--red);padding:8px">${e.message}</div>`;
  }
}

/* ════════════════════════════════════════
   SETTINGS — COMPETITORS
════════════════════════════════════════ */
async function loadCompetitorSettings() {
  try {
    const { data: comps } = await sb.from('competitors').select('*').order('name');
    if (!comps?.length) return;
    const unknown = comps.filter(c=>c.vat_status==='unknown').length;
    $('comp-sett-sub').textContent = `${comps.filter(c=>c.active).length} active · ${unknown} unknown VAT`;
    if (unknown > 0) {
      $('comp-vat-note-text').textContent = `${unknown} competitor${unknown>1?'s':''} have unknown VAT status — set these before trusting differentials.`;
      $('comp-vat-note').style.display = '';
    }
    $('comp-sett-tbody').innerHTML = comps.map(c => {
      const exCls  = c.vat_status==='ex'  ? 's-ex'  : '';
      const incCls = c.vat_status==='inc' ? 's-inc' : '';
      const unkCls = c.vat_status==='unknown' ? 's-unk' : '';
      const rowBg  = c.vat_status==='unknown' ? 'background:rgba(133,79,11,.03)' : '';
      return `<tr style="${rowBg}${!c.active?';opacity:.5':''}">
        <td style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:var(--t3)">${c.id}</td>
        <td style="font-weight:500">${c.name}</td>
        <td style="font-size:11px;color:var(--t2)">${c.domain}</td>
        <td>
          <div class="vat-toggle" id="vtog-${c.id}">
            <button class="vt-opt ${exCls}"  onclick="setVatStatus(${c.id},'ex')">ex</button>
            <button class="vt-opt ${incCls}" onclick="setVatStatus(${c.id},'inc')">inc</button>
            <button class="vt-opt ${unkCls}" onclick="setVatStatus(${c.id},'unknown')">?</button>
          </div>
        </td>
        <td><span class="badge ${c.feed_url?'b-g':'b-gray'}" style="font-size:9px">${c.feed_url?'Feed':'Scrape'}</span></td>
        <td><input type="checkbox" ${c.active?'checked':''} style="accent-color:var(--orange)" onchange="setCompActive(${c.id},this.checked)"></td>
      </tr>`;
    }).join('');
  } catch (e) { $('comp-sett-tbody').innerHTML = `<tr><td colspan="6" style="color:var(--red);padding:8px">${e.message}</td></tr>`; }
}

async function setVatStatus(compId, val) {
  try {
    const { error } = await sb.from('competitors').update({ vat_status: val }).eq('id', compId);
    if (error) throw new Error(error.message);
    const tog = $('vtog-'+compId);
    if (tog) {
      tog.querySelectorAll('.vt-opt').forEach(b => {
        b.className = 'vt-opt';
        if (b.textContent.trim()==='ex'  && val==='ex')      b.className='vt-opt s-ex';
        if (b.textContent.trim()==='inc' && val==='inc')     b.className='vt-opt s-inc';
        if (b.textContent.trim()==='?'   && val==='unknown') b.className='vt-opt s-unk';
      });
    }
  } catch (e) { alert('VAT update failed: '+e.message); }
}

async function setCompActive(compId, active) {
  try {
    const { error } = await sb.from('competitors').update({ active }).eq('id', compId);
    if (error) throw new Error(error.message);
  } catch (e) { alert('Update failed: '+e.message); }
}

/* ════════════════════════════════════════
   SETTINGS — USERS
════════════════════════════════════════ */
async function loadUsers() {
  const isAdmin = currentProfile?.role === 'super_admin';
  const isAuditor = (currentProfile?.email || '').toLowerCase() === AUDIT_VIEWER;
  if (!isAdmin && !isAuditor) {
    $('users-list').innerHTML = '<div style="color:var(--t2);font-size:12px;padding:12px">Admin access required to manage users.</div>';
    $('pending-list').innerHTML = '';
    return;
  }
  try {
    const { data: profiles } = await sb.from('profiles').select('*').eq('status','approved').order('requested_at');
    const { data: requests } = isAdmin ? await sb.from('access_requests').select('*').order('requested_at') : { data: [] };
    $('users-sub').textContent = `${(profiles||[]).length} active users`;
    const canAudit = (currentProfile?.email || '').toLowerCase() === AUDIT_VIEWER;
    if (!canAudit && $('audit-panel')) $('audit-panel').style.display = 'none';

    $('users-list').innerHTML = (profiles||[]).map(p => {
      const initials = (p.full_name||p.email||'?').split(/[\s@]/)[0].slice(0,2).toUpperCase();
      const isMe = p.id === currentProfile.id;
      return `<div class="user-row${canAudit?' clickable':''}" id="urow-${p.id}" ${canAudit?`onclick="showAudit('${p.id}','${(p.email||'').replace(/'/g,'')}')"`:''} style="padding:10px 14px">
        <div class="avatar" style="${p.role==='super_admin'?'background:var(--os);color:var(--orange)':''}">${initials}</div>
        <div style="flex:1">
          <div style="font-weight:500;font-size:12px">${p.email}</div>
          <div style="font-size:11px;color:var(--t2)">${p.full_name||'—'} · ${p.role==='super_admin'?'Admin':'User'}</div>
        </div>
        <span class="badge ${p.role==='super_admin'?'':'b-g'}" style="${p.role==='super_admin'?'background:var(--os);color:var(--orange)':''}">${p.role==='super_admin'?'Admin':'Active'}</span>
        ${!isMe && isAdmin ? `<button class="btn sm ghost danger" onclick="event.stopPropagation();revokeUser('${p.id}',this)"><i class="ti ti-user-off"></i></button>` : ''}
      </div>`;
    }).join('') || '<div style="color:var(--t2);font-size:12px;padding:12px">No approved users.</div>';

    $('pending-list').innerHTML = (requests||[]).length ? (requests||[]).map(r => `
      <div class="user-row" style="padding:10px 14px">
        <div class="avatar" style="background:var(--ab);color:var(--amb)">${(r.email||'?').slice(0,2).toUpperCase()}</div>
        <div style="flex:1">
          <div style="font-weight:500;font-size:12px">${r.email}</div>
          <div style="font-size:11px;color:var(--t2)">${r.full_name||'—'} · Requested ${ts(r.requested_at)}</div>
        </div>
        <button class="btn sm prim" onclick="approveUser('${r.email}',this)"><i class="ti ti-check"></i> Approve</button>
        <button class="btn sm danger" onclick="rejectUser('${r.email}',this)"><i class="ti ti-x"></i> Reject</button>
      </div>`).join('') :
      '<div style="text-align:center;padding:24px;color:var(--t3);font-size:12px"><i class="ti ti-circle-check" style="font-size:22px;display:block;margin-bottom:6px;color:var(--grn)"></i>No pending requests</div>';
  } catch (e) {
    $('users-list').innerHTML = `<div style="color:var(--red);font-size:12px;padding:12px">${e.message}</div>`;
  }
}

const AUDIT_VIEWER = 'apritchard@ukpos.com'; // UI hint only — the get_login_audit() database function enforces this

function auditPlace(r) {
  const p = [r.city, r.region, r.country].filter(Boolean);
  return p.length ? p.join(', ') : 'Unknown location';
}

async function showAudit(userId, email) {
  const panel = $('audit-panel'), body = $('audit-body');
  if (!panel) return;
  document.querySelectorAll('#users-list .user-row').forEach(r => r.classList.remove('sel'));
  $('urow-' + userId)?.classList.add('sel');
  panel.style.display = '';
  $('audit-title').textContent = 'Login audit — ' + email;
  body.innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  try {
    const { data, error } = await sb.rpc('get_login_audit', { p_user_id: userId });
    if (error) throw new Error(error.message);
    body.innerHTML = (data || []).map(r => `<div class="audit-row">
        <div class="a-when">${new Date(r.logged_in_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</div>
        <div class="a-meta">${auditPlace(r)}${r.ip ? ' · ' + r.ip : ''}</div>
      </div>`).join('') || '<div style="color:var(--t2);font-size:12px;padding:12px 0">No logins recorded yet — history starts from today.</div>';
  } catch (e) {
    body.innerHTML = `<div style="color:var(--red);font-size:12px;padding:12px 0">${e.message}</div>`;
  }
}

async function logLogin(session) {
  try {
    const key = session.access_token.slice(-16);
    if (sessionStorage.getItem('pw_login_logged')) return;
    let g = {};
    try { g = await (await fetch('/api/geo')).json(); } catch (e) {}
    const { error } = await sb.rpc('record_login', {
      p_city: g.city || null, p_region: g.region || null, p_country: g.country || null,
      p_ua: navigator.userAgent,
    });
    if (!error) sessionStorage.setItem('pw_login_logged', key);
  } catch (e) { /* never block the app */ }
}

async function approveUser(email, btn) {
  btn.disabled = true;
  try {
    const { data: { session } } = await sb.auth.getSession();
    const res = await fetch(`${SUPABASE_URL}/functions/v1/approve-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + session.access_token },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) { const err = await res.json().catch(()=>{}); throw new Error(err?.error || 'Approve failed'); }
    await loadUsers();
  } catch (e) { alert('Approve failed: '+e.message); btn.disabled = false; }
}

async function rejectUser(email, btn) {
  if (!confirm(`Reject access request from ${email}?`)) return;
  btn.disabled = true;
  try {
    await sb.from('access_requests').delete().eq('email', email);
    await loadUsers();
  } catch (e) { alert('Reject failed: '+e.message); btn.disabled = false; }
}

async function revokeUser(id, btn) {
  if (!confirm('Revoke access for this user?')) return;
  btn.disabled = true;
  try {
    await sb.from('profiles').update({ status: 'rejected', rejected_at: new Date().toISOString() }).eq('id', id);
    await loadUsers();
  } catch (e) { alert('Revoke failed: '+e.message); btn.disabled = false; }
}

/* ════════════════════════════════════════
   THRESHOLDS (configurables)
════════════════════════════════════════ */
function updateThreshPreview() {
  const r = parseInt($('t-red').value) || 10;
  const a = parseInt($('t-amb').value) || 5;
  const p = parseInt($('t-par').value) || 1;
  $('t-grn-derived').textContent = p;
  $('prev-r').textContent = `-${(r+2.4).toFixed(1)}%`;
  $('prev-a').textContent = `-${((r+a)/2).toFixed(1)}%`;
  $('prev-p').textContent = `±${(p*0.6).toFixed(1)}%`;

  const live = $('thresh-live');
  if (!live) return;
  const testDiff = -8;
  let label, fg, bg;
  if (testDiff <= -r)      { label='Critical'; fg='var(--red)'; bg='var(--rb)'; }
  else if (testDiff <= -a) { label='Warning';  fg='var(--amb)'; bg='var(--ab)'; }
  else if (testDiff < -p)  { label='Watch';    fg='var(--amb)'; bg='var(--wb)'; }
  else if (Math.abs(testDiff) <= p) { label='Parity'; fg='var(--t2)'; bg='var(--bg)'; }
  else                     { label='We\'re cheaper'; fg='var(--grn)'; bg='var(--gb)'; }
  live.innerHTML = `<span style="color:var(--t2)">A <strong>−8%</strong> differential would be classified as:</span> <span style="padding:3px 10px;border-radius:5px;font-weight:600;background:${bg};color:${fg}">${label}</span>`;
}

function saveThresholds() {
  T.red = parseInt($('t-red').value) || 10;
  T.amb = parseInt($('t-amb').value) || 5;
  T.par = parseInt($('t-par').value) || 1;
  try { localStorage.setItem('pw_thresholds_v2', JSON.stringify(T)); } catch(e) {}
  applyThresholdCSS();
  buildLegend('comp-detail-legend');
  buildLegend('sku-detail-legend');
  if (compSkusAll.length) renderCompDetail();
  loadDashboard();   // recount tiles and chart with the new thresholds
  const btn = event.target;
  const orig = btn.innerHTML;
  btn.innerHTML = '<i class="ti ti-check"></i> Saved';
  setTimeout(() => btn.innerHTML = orig, 1500);
}

function resetThresholds() {
  $('t-red').value = 10;
  $('t-amb').value = 5;
  $('t-par').value = 1;
  updateThreshPreview();
}

/* ════════════════════════════════════════
   MANUAL LOOKUP / REFRESH
════════════════════════════════════════ */
async function lookupSKU(skuId, btn) {
  const orig = btn.innerHTML;
  btn.innerHTML = '<i class="ti ti-loader"></i> Scraping…';
  btn.disabled = true;
  try {
    await authFetch('/lookup', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({sku_id: skuId}) });
    setTimeout(() => { btn.innerHTML = orig; btn.disabled = false; }, 5000);
  } catch { btn.innerHTML = orig; btn.disabled = false; }
}

async function scrapeRow(skuId, competitorId, btn) {
  const orig = btn.innerHTML;
  btn.innerHTML = '<i class="ti ti-loader" style="font-size:13px"></i>';
  btn.disabled = true;
  try {
    await authFetch('/lookup', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({sku_id: skuId, competitor_id: competitorId}) });
    setTimeout(async () => {
      btn.innerHTML = '<i class="ti ti-check" style="font-size:13px;color:var(--grn)"></i>';
      await loadSkuDetail({ skuId, fromPanel: drawerFromPanel });
    }, 4000);
  } catch (e) {
    btn.innerHTML = orig;
    btn.disabled = false;
    alert('Scrape failed: ' + e.message);
  }
}
async function queueRescrape(skuId, competitorId, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader" style="font-size:13px"></i>';
  try {
    const { error } = await sb.from('competitor_matches')
      .update({ match_status: 'amended', updated_at: new Date().toISOString() })
      .eq('sku_id', skuId)
      .eq('competitor_id', competitorId);
    if (error) throw new Error(error.message);
    btn.innerHTML = '<i class="ti ti-check" style="font-size:13px;color:var(--grn)"></i> Queued';
  } catch(e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    alert('Failed to queue: ' + e.message);
  }
}
async function sendAllForRescrape() {
  const btn = $('send-all-rescrape');
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Dispatching…';
  try {
    const token = await getToken();
    const res = await fetch('https://uaqakssusydpjzrcznhb.supabase.co/functions/v1/smart-function', {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Dispatch failed');
    btn.innerHTML = '<i class="ti ti-check"></i> Queued for rescrape';
    setTimeout(() => { btn.innerHTML = orig; btn.disabled = false; }, 10000);
  } catch(e) {
    btn.innerHTML = orig;
    btn.disabled = false;
    alert('Failed to dispatch: ' + e.message);
  }
}
async function manualRefresh() {
  const btn = event.target.closest('button');
  const orig = btn.innerHTML;
  btn.innerHTML = '<i class="ti ti-loader" style="font-size:12px"></i> Refreshing…';
  btn.disabled = true;
  await loadDashboard();
  btn.innerHTML = orig;
  btn.disabled = false;
}

/* ════════════════════════════════════════
   SORTING ENGINE
════════════════════════════════════════ */
const sortState = {
  bycomp:   { col: null, dir: 1 },
  skus:     { col: null, dir: 1 },
  compSku:  { col: null, dir: 1 },
  skuComp:  { col: null, dir: 1 },
};

let bycompData   = [];
let skusData     = [];
let skuCompData  = [];

function updateSortHeaders(tableId, stateKey, col) {
  const tbl = document.getElementById(tableId);
  if (!tbl) return;
  tbl.querySelectorAll('th.sortable').forEach(th => {
    th.classList.remove('sort-asc','sort-desc');
    const fn = th.getAttribute('onclick') || '';
    const m  = fn.match(/'([^']+)'/);
    if (m && m[1] === col) {
      th.classList.add(sortState[stateKey].dir === 1 ? 'sort-asc' : 'sort-desc');
    }
  });
}

function toggleSort(stateKey, col) {
  const s = sortState[stateKey];
  if (s.col === col) s.dir = s.dir === 1 ? -1 : 1;
  else { s.col = col; s.dir = 1; }
}

function cmpVal(a, b, dir) {
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b) * dir;
  return (a - b) * dir;
}

function sortByCompTable(col) {
  toggleSort('bycomp', col);
  updateSortHeaders('bycomp-table', 'bycomp', col);
  const { dir } = sortState.bycomp;
  const sorted = [...bycompData].sort((a, b) => {
    const getV = r => {
      if (col === 'id')         return r.id ?? 0;
      if (col === 'name')       return (r.name||'').toLowerCase();
      if (col === 'domain')     return (r.domain||'').toLowerCase();
      if (col === 'vat_status') return (r.vat_status||'').toLowerCase();
      if (col === 'discovered') return r._discovery?.completed_at || '';
      if (col === 'matched')    return r._matched  ?? 0;
      if (col === 'critical') return r._critical ?? 0;
      if (col === 'warning')  return r._warning  ?? 0;
      if (col === 'cheaper')  return r._cheaper  ?? 0;
      if (col === 'parity')   return r._parity   ?? 0;
      return '';
    };
    return cmpVal(getV(a), getV(b), dir);
  });
  renderByCompRows(sorted);
}

function renderByCompRows(comps) {
  const totals = comps.reduce((acc, c) => {
    acc.matched  += c._matched  ?? 0;
    acc.critical += c._critical ?? 0;
    acc.warning  += c._warning  ?? 0;
    acc.cheaper  += c._cheaper  ?? 0;
    acc.parity   += c._parity   ?? 0;
    return acc;
  }, { matched:0, critical:0, warning:0, cheaper:0, parity:0 });

  $('bycomp-tbody').innerHTML = comps.map(c => {
    const slug = slugify(c.name);
    const noMatch = c._matched === 0;
      const dr = c._discovery;
      let discoverCell;
      if (!dr) {
        discoverCell = '<span style="color:var(--t3)">—</span>';
      } else if (dr.status === 'running') {
        discoverCell = '<span style="color:var(--amb)">⏳ Running</span>';
      } else if (dr.status === 'failed') {
        discoverCell = '<span style="color:var(--red)">⚠ Failed</span>';
      } else {
        const dateStr = dr.completed_at
          ? new Date(dr.completed_at).toLocaleDateString('en-GB',{day:'numeric',month:'short'})
          : '—';
        const urlCount = dr.urls_found != null ? dr.urls_found.toLocaleString() : '—';
        discoverCell = `<span style="font-weight:500">${urlCount}</span><div style="font-size:10px;color:var(--t3)">${dateStr}</div>`;
      }
    return `<tr class="tr-link" onclick="go('comp-detail',{compId:${c.id},compName:'${c.name.replace(/'/g,"\\'")}',compSlug:'${slug}',compDomain:'${c.domain}',compVat:'${c.vat_status}'})">
      <td style="color:var(--t3);font-size:11px">${c.id}</td>
      <td style="font-weight:500">${c.name}</td>
      <td style="font-size:11px;color:var(--t2)">${c.domain}</td>
      <td>${vatPill(c.vat_status)}</td>
      <td>${discoverCell}</td>
      <td style="color:var(--t2)">${noMatch ? '<span style="color:var(--t3)">—</span>' : c._matched}</td>
      <td style="font-weight:600">${noMatch ? '<span style="color:var(--t3)">—</span>' : (c._critical > 0 ? `<span style="color:var(--red)">${c._critical}</span>` : '<span style="color:var(--t3)">0</span>')}</td>
      <td>${noMatch ? '<span style="color:var(--t3)">—</span>' : (c._warning > 0 ? `<span style="color:var(--amb);font-weight:500">${c._warning}</span>` : '<span style="color:var(--t3)">0</span>')}</td>
      <td>${noMatch ? '<span style="color:var(--t3)">—</span>' : (c._cheaper > 0 ? `<span style="color:var(--grn)">${c._cheaper}</span>` : '<span style="color:var(--t3)">0</span>')}</td>
      <td style="color:var(--t2)">${noMatch ? '<span style="color:var(--t3)">—</span>' : c._parity}</td>
    </tr>`;
  }).join('') + `<tr style="border-top:2px solid var(--border);font-weight:600;background:var(--bg)">
    <td></td>
    <td style="color:var(--t2);font-size:11px">Total</td>
    <td></td>
    <td></td>
    <td></td>
    <td>${totals.matched}</td>
    <td style="color:var(--red)">${totals.critical}</td>
    <td style="color:var(--amb)">${totals.warning}</td>
    <td style="color:var(--grn)">${totals.cheaper}</td>
    <td style="color:var(--t2)">${totals.parity}</td>
  </tr>`;
}

function sortSkusTable(col) {
  toggleSort('skus', col);
  updateSortHeaders('skus-table', 'skus', col);
  const { dir } = sortState.skus;
  const sorted = [...skusData].sort((a, b) => {
    const getV = r => {
      if (col === 'sku_id')        return (r.sku_id||'').toLowerCase();
      if (col === 'short_title')   return (r.short_title||'').toLowerCase();
      if (col === 'our_price')     return parseFloat(r.our_price||0);
      if (col === 'competitor_name') return (r.competitor_name||'').toLowerCase();
      if (col === 'their_price')   { const raw = r.competitor_price ? parseFloat(r.competitor_price) : null; const vat = r.competitor_vat || r.competitor_vat_default || 'unknown'; return raw ? normalisePrice(raw, vat) : 999999; }
      if (col === 'diff')          return parseFloat(r.diff_pct_normalised??r.diff_pct??0);
      if (col === 'confidence')   return parseFloat(r.confidence??0);
      if (col === 'match_status') { const ms = r._ms; if (!ms) return 0; return (ms.human*3) + (ms.auto*2) + (ms.review); }
      if (col === 'reviewed_at')  { return r._ms?.last_reviewed ? new Date(r._ms.last_reviewed).getTime() : 0; }
      if (col === 'availability')  return (r.availability||'').toLowerCase();
      if (col === 'scraped_at')    return r.scraped_at ? new Date(r.scraped_at).getTime() : 0;
      return '';
    };
    return cmpVal(getV(a), getV(b), dir);
  });
  renderSkusRows(sorted);
}

function renderSkusRows(rows) {
  $('sku-tbody').innerHTML = rows.map(r => {
    const diff     = r.diff_pct_normalised ?? r.diff_pct;
    const raw      = r.competitor_price ? parseFloat(r.competitor_price) : null;
    const vat      = r.competitor_vat || r.competitor_vat_default || 'unknown';
    const ex       = raw ? normalisePrice(raw, vat) : null;
    const thumb    = thumbUrl(r.image_url || '', 50, 50);
    const unitQty  = r.unit_qty && r.unit_qty > 1 ? r.unit_qty : null;

    const normDiff   = r.diff_pct_normalised;
    const packDiff   = r.diff_pct;
    const showPerUnit = unitQty && normDiff != null && packDiff != null
                        && Math.abs(normDiff - packDiff) > 0.5;

    const ourPrice  = r.our_price ? parseFloat(r.our_price) : null;
    const ourPerUnit = (showPerUnit && ourPrice) ? ourPrice / unitQty : null;

    return `<tr class="${rowClass(diff)} tr-link" onclick="go('sku-detail',{skuId:'${r.sku_id}',fromPanel:'skus'})">
      <td style="padding:4px 8px;width:58px">
        <div style="width:50px;height:50px;border:1px solid var(--border);border-radius:5px;overflow:hidden;background:var(--bb);display:flex;align-items:center;justify-content:center;flex-shrink:0">
          ${thumb
            ? `<img src="${thumb}" style="width:100%;height:100%;object-fit:contain" onerror="this.style.display='none'">`
            : `<i class="ti ti-photo" style="font-size:16px;color:var(--t3)"></i>`}
        </div>
      </td>
      <td>${skuLink(r)}</td>
      <td style="color:var(--t2);max-width:160px;white-space:normal;line-height:1.3">${r.short_title||''}</td>
      <td style="font-weight:500">
        ${fmtPrice(r.our_price)}
        ${ourPerUnit ? `<div style="font-size:12px;color:var(--t2)">${fmtPrice(ourPerUnit)}/unit</div>` : ''}
      </td>
      <td style="color:var(--t2)">${r.competitor_name||'—'}</td>
      <td style="font-weight:500;white-space:nowrap">${ex ? (r.competitor_url
        ? `<a href="${r.competitor_url}" target="_blank" rel="noopener" title="Opens ${r.competitor_name || 'the competitor'} in a new tab" style="color:var(--text);text-decoration:underline;text-decoration-color:rgba(0,0,0,.2);text-underline-offset:2px" onclick="event.stopPropagation()">${fmtPrice(ex)} <i class="ti ti-external-link" style="font-size:10px;color:var(--t3)"></i></a>`
        : fmtPrice(ex)) : '—'}${ex ? ` <span style="font-size:9px;color:var(--t3)">${vatPill(vat)}</span>` : ''}</td>
      <td>
        <span class="${diffClass(diff)}">${diffLabel(diff)}</span>
        ${showPerUnit ? `<div style="font-size:12px;color:var(--t2)" title="Pack of ${unitQty} vs per-unit comparison">per unit · pack: <span class="${diffClass(packDiff)}">${diffLabel(packDiff)}</span></div>` : ''}
      </td>
      <td>${confWidget(r.confidence)}</td>
      <td style="white-space:nowrap">
        ${r._ms ? matchStatusMini(r._ms) : '<span style="color:var(--t3);font-size:12px">—</span>'}
      </td>
      <td style="font-size:12px;color:var(--t3)">${r._ms?.last_reviewed ? ts(r._ms.last_reviewed) : '—'}</td>
      <td>${stockBadge(r.availability)}</td>
      <td style="color:var(--t3)">${ts(r.scraped_at)}</td>
      <td style="white-space:nowrap"><button class="btn sm ghost" onclick="event.stopPropagation();openDrawer('${r.sku_id}','${(r.short_title||'').replace(/'/g,"\\'")}','${fmtPrice(r.our_price)}','skus')" style="font-size:11px;padding:4px 8px">Quick view</button></td>
    </tr>`;
  }).join('');
}

function sortCompSkuTable(col) {
  toggleSort('compSku', col);
  updateSortHeaders('comp-sku-table', 'compSku', col);
  renderCompDetail();   // applies the sort to both table and cards, honouring selected tiles
}

function sortSkuCompTable(col) {
  toggleSort('skuComp', col);
  updateSortHeaders('sku-comp-table', 'skuComp', col);
  const { dir } = sortState.skuComp;
  const sorted = [...skuCompData].sort((a, b) => {
    const getV = r => {
      const diff = r.diff_pct_normalised ?? r.diff_pct;
      const raw  = r.competitor_price ? parseFloat(r.competitor_price) : null;
      const vat  = r.competitor_vat || r.competitor_vat_default || 'unknown';
      const ex   = raw ? normalisePrice(raw, vat) : null;
      if (col === 'name')        return (r.competitor_name||'').toLowerCase();
      if (col === 'price')       return ex ?? 999999;
      if (col === 'vat')         return (vat||'').toLowerCase();
      if (col === 'diff')        return parseFloat(diff??0);
      if (col === 'availability')return (r.availability||'').toLowerCase();
      if (col === 'confidence')  return parseFloat(r.confidence||0);
      if (col === 'scraped_at')  return r.scraped_at ? new Date(r.scraped_at).getTime() : 0;
      return '';
    };
    return cmpVal(getV(a), getV(b), dir);
  });
  renderSkuCompRows(sorted);
}

function renderSkuCompRows(rows) {
  $('sku-comp-tbody').innerHTML = rows.map(r => {
    const diff  = r.diff_pct_normalised ?? r.diff_pct;
    const raw   = r.competitor_price ? parseFloat(r.competitor_price) : null;
    const vat   = r.competitor_vat || r.competitor_vat_default || 'unknown';
    const ex    = raw ? normalisePrice(raw, vat) : null;
    const tier  = getTier(diff);
    const barW  = Math.min(100, Math.abs(diff||0) * 4);
    const barC  = {r:'var(--red)',a:'var(--amb)',m:'var(--amb)',g:'var(--grn)',p:'var(--t3)'}[tier];
    const rowId = `${r.sku_id}-${r.competitor_id}`;
    const hasUrl = !!r.competitor_url;
    const q      = matchQuery(r._match);
    const queued = r._match?.match_status === 'amended';
    return `<tr class="${rowClass(diff)}" id="skurow-${rowId}">
      <td style="font-weight:500">${r.competitor_name||'—'}<div style="font-size:10px;color:var(--t2)">${r.competitor_domain||''}</div>
        ${queued ? `<div style="margin-top:4px"><span style="background:var(--bb);color:var(--blu);border-radius:4px;padding:1px 6px;font-size:10px;font-weight:600"><i class="ti ti-clock" style="font-size:11px"></i> Rescrape queued</span></div>` : ''}
        ${q ? `<div style="margin-top:6px;max-width:320px;white-space:normal;background:var(--ab);border:1px solid var(--abd);border-radius:var(--r);padding:6px 8px;font-weight:400">
            <div style="font-size:11px;font-weight:700;color:var(--amb);margin-bottom:3px"><i class="ti ti-help-circle" style="font-size:12px"></i> Query this</div>
            <div style="font-size:11px;color:var(--text);line-height:1.35">${escHtml(q.text)}</div>
            <div style="display:flex;gap:6px;margin-top:6px;flex-wrap:wrap">
              ${q.url ? `<button class="btn sm prim" style="font-size:10px;padding:3px 7px" onclick="useSuggestedUrl('${rowId}','${r.sku_id}',${r.competitor_id},'${q.url.replace(/'/g,"\\'")}',this)"><i class="ti ti-check"></i> Use this variant</button>
              <a class="btn sm ghost" style="font-size:10px;padding:3px 7px" href="${q.url}" target="_blank" rel="noopener"><i class="ti ti-external-link"></i> View</a>` : ''}
              <button class="btn sm ghost" style="font-size:10px;padding:3px 7px" onclick="editMatchUrl('${rowId}','${r.sku_id}',${r.competitor_id},'${(r._match?.competitor_url||'').replace(/'/g,"\\'")}',this)"><i class="ti ti-pencil"></i> Edit URL</button>
            </div>
          </div>` : ''}
      </td>
      <td style="font-weight:500">${ex
        ? (r.competitor_url
            ? `<a href="${r.competitor_url}" target="_blank" rel="noopener" style="color:var(--text);text-decoration:underline;text-decoration-color:rgba(0,0,0,.2);text-underline-offset:2px" onclick="event.stopPropagation()">${fmtPrice(ex)} <i class="ti ti-external-link" style="font-size:10px;color:var(--t3)"></i></a>`
            : fmtPrice(ex))
        : '—'}</td>
      <td>${vatPill(vat)}</td>
      <td><span class="${diffClass(diff)}">${diffLabel(diff)}</span></td>
      <td><div class="dbar-wrap"><div class="dbar-track"><div class="dbar-fill" style="width:${barW}%;background:${barC}"></div></div></div></td>
      <td>${stockBadge(r.availability)}</td>
      <td>${confWidget(r.confidence)}</td>
      <td style="font-size:10px;color:var(--t3)">${ts(r.scraped_at)}</td>
      <td>
        <button class="btn sm ghost" onclick="editMatchUrl('${rowId}','${r.sku_id}',${r.competitor_id},'${((r._match?.competitor_url)||r.competitor_url||'').replace(/'/g,"\\'")}',this)"
          style="font-size:10px;color:${hasUrl?'var(--grn)':'var(--t3)'}" title="${hasUrl?'Edit matching URL':'Add matching URL'}">
          <i class="ti ${hasUrl?'ti-link':'ti-link-plus'}" style="font-size:13px"></i>
          ${hasUrl?'Edit URL':'Add URL'}
        </button>
      </td>
      <td><button class="btn sm ghost" id="scrape-${rowId}" onclick="queueRescrape('${r.sku_id}',${r.competitor_id},this)" title="Rescrape"><i class="ti ti-refresh" style="font-size:13px"></i> Rescrape</button></td>
      </tr>
    <tr id="skurow-edit-${rowId}" style="display:none;background:var(--bb)">
      <td colspan="10" style="padding:10px 12px">
        <div style="font-size:11px;font-weight:500;margin-bottom:6px;color:var(--blu)">
          <i class="ti ti-link" style="font-size:12px;margin-right:4px"></i>
          Match URL for <strong>${r.competitor_name}</strong> — paste the exact product page URL
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <input id="match-url-${rowId}" type="text" value="${r.competitor_url||''}" placeholder="https://competitor.com/product-page"
            autocomplete="new-password" spellcheck="false"
            style="flex:1;min-width:260px;padding:6px 10px;font-size:12px;border:1px solid var(--bbd);border-radius:var(--r);font-family:inherit;outline:none;background:var(--surface)"
            onkeydown="if(event.key==='Enter')saveMatchUrl('${rowId}','${r.sku_id}',${r.competitor_id},this.closest('tr').previousElementSibling,event)">
          <button class="btn sm prim" onclick="saveMatchUrl('${rowId}','${r.sku_id}',${r.competitor_id},this)">
            <i class="ti ti-device-floppy"></i> Save &amp; scrape
          </button>
          <button class="btn sm ghost" onclick="cancelEditUrl('${rowId}')">Cancel</button>
        </div>
        <div id="match-url-msg-${rowId}" style="font-size:11px;margin-top:6px;display:none"></div>
      </td>
    </tr>`;
  }).join('');
}

function editMatchUrl(rowId, skuId, competitorId, currentUrl, btn) {
  document.querySelectorAll('[id^="skurow-edit-"]').forEach(r => r.style.display = 'none');
  const editRow = $(`skurow-edit-${rowId}`);
  if (editRow) {
    editRow.style.display = '';
    const input = $(`match-url-${rowId}`);
    if (input) { input.value = currentUrl; input.focus(); input.select(); }
  }
}

function cancelEditUrl(rowId) {
  const editRow = $(`skurow-edit-${rowId}`);
  if (editRow) editRow.style.display = 'none';
}

async function saveMatchUrl(rowId, skuId, competitorId, btn) {
  const input = $(`match-url-${rowId}`);
  const msgEl = $(`match-url-msg-${rowId}`);
  const url   = (input?.value || '').trim();

  if (!url || !url.startsWith('http')) {
    input.style.borderColor = 'var(--red)';
    if (msgEl) { msgEl.textContent = 'Must be a valid URL starting with https://'; msgEl.style.color = 'var(--red)'; msgEl.style.display = ''; }
    return;
  }

  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Saving…';
  if (msgEl) msgEl.style.display = 'none';

  try {
    await saveMatchUrlAndRescrape(skuId, competitorId, url);
    if (msgEl) { msgEl.textContent = '✓ Saved — rescrape started; the new price appears when the run finishes'; msgEl.style.color = 'var(--grn)'; msgEl.style.display = ''; }
    setTimeout(async () => {
      cancelEditUrl(rowId);
      await loadSkuDetail({ skuId, fromPanel: drawerFromPanel });
    }, 2500);

  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    if (msgEl) { msgEl.textContent = 'Save failed: ' + e.message; msgEl.style.color = 'var(--red)'; msgEl.style.display = ''; }
  }
}

// Saves a person's URL for a match: their choice (manual_correction), queued
// for rescrape ('amended'), Query / not-on-page notes cleared; then starts the
// rescrape run (same as Match Manager → Send all for rescrape).
async function saveMatchUrlAndRescrape(skuId, competitorId, url) {
  const { data: cur } = await sb.from('competitor_matches').select('notes')
    .eq('sku_id', skuId).eq('competitor_id', competitorId).maybeSingle();
  const notes = stripMatchNotes(cur?.notes, ['Query this', 'SKU not on this page']);
  const now = new Date().toISOString();
  const { error } = await sb.from('competitor_matches').upsert({
    sku_id:          skuId,
    competitor_id:   competitorId,
    competitor_url:  url,
    match_status:    'amended',
    match_source:    'manual_correction',
    human_reviewed:  true,
    awaiting_scrape: true,
    reviewed_at:     now,
    updated_at:      now,
    notes,
  }, { onConflict: 'sku_id,competitor_id' });
  if (error) throw new Error(error.message);
  try {
    const token = await getToken();
    await fetch(`${SUPABASE_URL}/functions/v1/smart-function`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
  } catch (e) { /* stays queued for the next rescrape / scheduled run */ }
}

async function useSuggestedUrl(rowId, skuId, competitorId, url, btn) {
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Saving…';
  try {
    await saveMatchUrlAndRescrape(skuId, competitorId, url);
    btn.innerHTML = '<i class="ti ti-check"></i> Saved — rescraping';
    setTimeout(() => loadSkuDetail({ skuId, fromPanel: drawerFromPanel }), 2000);
  } catch (e) {
    btn.disabled = false;
    btn.innerHTML = orig;
    alert('Save failed: ' + e.message);
  }
}

function escHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// "[YYYY-MM-DD] Query this: … https://…" note written by the scraper
function matchQuery(m) {
  const n = m?.notes || '';
  const i = n.lastIndexOf('Query this:');
  if (i < 0) return null;
  let text = n.slice(i + 'Query this:'.length);
  const next = text.search(/\s*\[\d{4}-\d{2}-\d{2}\]/);
  if (next >= 0) text = text.slice(0, next);
  text = text.trim();
  const urls = text.match(/https?:\/\/\S+/g);
  const url = urls ? urls[urls.length - 1] : null;
  return { text: url ? text.replace(url, '').trim() : text, url };
}

function stripMatchNotes(notes, markers) {
  if (!notes) return notes || null;
  const alt = markers.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`\\s*\\[\\d{4}-\\d{2}-\\d{2}\\]\\s*(?:${alt})[\\s\\S]*?(?=\\s*\\[\\d{4}-\\d{2}-\\d{2}\\]|$)`, 'g');
  const out = notes.replace(re, '').trim();
  return out || null;
}

let skusLoaded = false;

/* ════════════════════════════════════════
   INIT
════════════════════════════════════════ */
updateThreshPreview();
bootstrap();

/* ════════════════════════════════════════
   SKU LIST CHECK — paste / CSV a list of SKUs, pick competitors, run a targeted
   price check (rescrape existing matches + discovery per competitor) and view results.
════════════════════════════════════════ */
let slcSkuIndex = null;          // UPPER(sku_id) -> { sku_id, short_title }
let slcComps = [];               // active competitors
let slcList = [];                // canonical sku_ids in the current list
let slcSelComps = new Set();     // chosen competitor ids
let slcRows = [];                // last rendered result rows (for export)
const debouncedSlcParse = debounce(() => slcParse(), 250);
const SLC_KEY = 'pw_sku_list_check_v1';
const SLC_LIST_KEY = 'pw_sku_list_skus_v1';   // canonical sku_ids of the current list, for Match Manager
function slcSavedList() {
  try { return JSON.parse(localStorage.getItem(SLC_LIST_KEY) || '[]'); } catch (e) { return []; }
}
const SLC_MAX = 300;

function slcSave() {
  try { localStorage.setItem(SLC_KEY, JSON.stringify({ text: $('slc-text').value, comps: [...slcSelComps] })); } catch (e) {}
}
function slcLoadSaved() {
  try { return JSON.parse(localStorage.getItem(SLC_KEY) || 'null'); } catch (e) { return null; }
}

async function slcFetchAll(table, cols, filterFn) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = sb.from(table).select(cols).range(from, from + 999);
    if (filterFn) q = filterFn(q);
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

async function loadSkuListCheck() {
  if (!slcSkuIndex) {
    $('slc-comps').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
    try {
      const [skus, comps] = await Promise.all([
        slcFetchAll('skus', 'sku_id,short_title,active'),
        sb.from('competitors').select('id,name,domain').eq('active', true).order('name').then(r => r.data || []),
      ]);
      slcSkuIndex = {};
      skus.forEach(s => { slcSkuIndex[s.sku_id.toUpperCase()] = s; });
      slcComps = comps;
    } catch (e) {
      $('slc-comps').innerHTML = `<div style="color:var(--red)">Could not load SKUs/competitors: ${e.message}</div>`;
      return;
    }
    const saved = slcLoadSaved();
    if (saved) {
      if (saved.text && !$('slc-text').value) $('slc-text').value = saved.text;
      (saved.comps || []).forEach(id => { if (slcComps.some(c => c.id === id)) slcSelComps.add(id); });
    }
  }
  slcRenderComps();
  slcParse();
  slcRefreshProgress();
}

function slcRenderComps() {
  $('slc-comps').innerHTML = slcComps.map(c => `
    <label style="display:flex;align-items:center;gap:6px;font-size:12px;padding:3px 0;cursor:pointer">
      <input type="checkbox" ${slcSelComps.has(c.id) ? 'checked' : ''} onchange="slcToggleComp(${c.id}, this.checked)">
      <span>${c.name}</span><span style="color:var(--t3);font-size:11px">#${c.id}</span>
    </label>`).join('');
  $('slc-comp-count').textContent = `${slcSelComps.size} of ${slcComps.length} selected`;
}
function slcToggleComp(id, on) { on ? slcSelComps.add(id) : slcSelComps.delete(id); slcRenderComps(); slcSave(); }
function slcAllComps(on) { slcSelComps = new Set(on ? slcComps.map(c => c.id) : []); slcRenderComps(); slcSave(); }

// Accepts SKUs separated by commas, new lines, tabs, semicolons or spaces.
// For CSV text, uses the column headed "sku"/"sku_id"/"child_sku" if present, else the first column.
function slcTokens(text) {
  const lines = (text || '').split(/\r?\n/).filter(l => l.trim());
  if (lines.length > 1 && /[,\t;]/.test(lines[0])) {
    const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') ? ';' : ',';
    const head = lines[0].split(sep).map(h => h.trim().replace(/^"|"$/g, '').toLowerCase());
    const idx = head.findIndex(h => ['sku', 'sku_id', 'child_sku', 'sku id', 'child sku'].includes(h));
    if (idx >= 0) {
      return lines.slice(1).map(l => (l.split(sep)[idx] || '').trim().replace(/^"|"$/g, '')).filter(Boolean);
    }
  }
  return (text || '').split(/[\s,;]+/).map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

function slcParse() {
  if (!slcSkuIndex) return;
  const toks = slcTokens($('slc-text').value);
  const seen = new Set(), unknown = [];
  slcList = [];
  toks.forEach(t => {
    const hit = slcSkuIndex[t.toUpperCase()];
    if (!hit) { if (!/^(sku|sku_id|child_sku)$/i.test(t)) unknown.push(t); return; }
    if (seen.has(hit.sku_id)) return;
    seen.add(hit.sku_id); slcList.push(hit.sku_id);
  });
  try { localStorage.setItem(SLC_LIST_KEY, JSON.stringify(slcList)); } catch (e) {}
  const over = slcList.length > SLC_MAX;
  $('slc-parse').innerHTML = `
    <strong>${slcList.length}</strong> SKUs recognised${over ? ` <span style="color:var(--red)">(max ${SLC_MAX} per check)</span>` : ''}
    ${unknown.length ? `· <span style="color:var(--amb)">${unknown.length} not in PriceWatch:</span>
      <span style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:var(--t2)">${[...new Set(unknown)].slice(0, 40).join(', ')}${unknown.length > 40 ? '…' : ''}</span>` : ''}`;
  slcSave();
}

function slcFile(input) {
  const f = input.files?.[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => { $('slc-text').value = String(rd.result || ''); slcParse(); input.value = ''; };
  rd.readAsText(f);
}

async function slcRun(btn) {
  slcParse();
  if (!slcList.length) return alert('Add some SKUs first.');
  if (slcList.length > SLC_MAX) return alert(`Max ${SLC_MAX} SKUs per check — split the list.`);
  if (!slcSelComps.size) return alert('Choose at least one competitor.');
  const n = slcSelComps.size;
  if (!confirm(`Start a price check for ${slcList.length} SKUs against ${n} competitor${n > 1 ? 's' : ''}?\n\n` +
               `This starts ${n} run${n > 1 ? 's' : ''} on GitHub, one per competitor: discovery first, then a rescrape of that competitor's matches. ` +
               `New matches arrive in Match Manager for review; discovery can take an hour or more per competitor.`)) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Dispatching…';
  try {
    const token = await getToken();
    const res = await fetch(`${SUPABASE_URL}/functions/v1/smart-function`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'check', skus: slcList, competitor_ids: [...slcSelComps] }),
    });
    const data = await res.json();
    if (!data.ok && !data.dispatched) throw new Error(data.error || 'Dispatch failed');
    try { localStorage.setItem(SLC_SINCE_KEY, new Date(Date.now() - 5000).toISOString()); } catch (e) {}
    slcProgressInit(true);
    $('slc-status').innerHTML = `<i class="ti ti-check" style="color:var(--grn)"></i> ${data.dispatched} run${data.dispatched === 1 ? '' : 's'} started ${new Date().toLocaleTimeString('en-GB', {hour:'2-digit', minute:'2-digit'})}` +
      (data.failed?.length ? ` · <span style="color:var(--red)">${data.failed.length} failed to start: ${data.error}</span>` : '') +
      ` — follow progress below; review new matches in Match Manager, then press <strong>Show results</strong>.`;
  } catch (e) {
    alert('Failed to start the price check: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

async function slcResults() {
  slcParse();
  if (!slcList.length) return alert('Add some SKUs first.');
  const comps = slcComps.filter(c => slcSelComps.size ? slcSelComps.has(c.id) : true);
  const compIds = comps.map(c => c.id);
  $('slc-results').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  try {
    const skus = [], snaps = [], matches = [];
    for (let i = 0; i < slcList.length; i += 100) {
      const chunk = slcList.slice(i, i + 100);
      const [a, b, c] = await Promise.all([
        sb.from('skus').select('sku_id,short_title,price_ex_vat,regular_price_ex_vat,on_sale,availability,product_url,slug').in('sku_id', chunk),
        sb.from('latest_snapshots').select('sku_id,competitor_id,competitor_price,competitor_vat,competitor_vat_default,diff_pct_normalised,scraped_at,competitor_url,availability').in('sku_id', chunk).in('competitor_id', compIds),
        sb.from('competitor_matches').select('sku_id,competitor_id,match_status').in('sku_id', chunk).in('competitor_id', compIds),
      ]);
      [a, b, c].forEach(r => { if (r.error) throw new Error(r.error.message); });
      skus.push(...a.data); snaps.push(...b.data); matches.push(...c.data);
    }
    const skuMap = Object.fromEntries(skus.map(s => [s.sku_id, s]));
    const snapMap = {}, msMap = {};
    snaps.forEach(s => { snapMap[`${s.sku_id}__${s.competitor_id}`] = s; });
    matches.forEach(m => { msMap[`${m.sku_id}__${m.competitor_id}`] = m.match_status; });

    slcRows = slcList.map(id => {
      const s = skuMap[id] || { sku_id: id };
      const cells = comps.map(c => {
        const k = `${id}__${c.id}`, snap = snapMap[k], ms = msMap[k] || null;
        const usable = snap && snap.competitor_price && (ms === 'matched' || ms === 'amended' || ms === 'review');
        const raw = usable ? parseFloat(snap.competitor_price) : null;
        const vat = snap ? (snap.competitor_vat || snap.competitor_vat_default || 'unknown') : 'unknown';
        return {
          comp: c, status: ms, confirmed: ms === 'matched' || ms === 'amended',
          ex: raw ? normalisePrice(raw, vat) : null,
          diff: usable && snap.diff_pct_normalised !== null ? parseFloat(snap.diff_pct_normalised) : null,
          at: snap?.scraped_at, url: snap?.competitor_url,
        };
      });
      const conf = cells.filter(c => c.confirmed && c.diff !== null);
      const worst = conf.length ? conf.reduce((a, b) => (b.diff < a.diff ? b : a)) : null;
      return { sku: s, cells, nConfirmed: conf.length, nReview: cells.filter(c => c.status === 'review').length, worst };
    });
    slcRenderResults(comps);
  } catch (e) {
    $('slc-results').innerHTML = `<div style="color:var(--red)">Could not load results: ${e.message}</div>`;
  }
}

function slcRenderResults(comps) {
  const priced = slcRows.filter(r => r.nConfirmed).length;
  const dearer = slcRows.filter(r => r.worst && r.worst.diff < -T.par).length;
  const head = comps.map(c => `<th title="${c.domain || ''}">${c.name}</th>`).join('');
  const body = slcRows.map(r => {
    const s = r.sku;
    const cells = r.cells.map(c => {
      if (c.ex === null) {
        return `<td style="color:var(--t3);font-size:11px">${c.status === 'review' ? '<span title="Match waiting in Match Manager" style="color:var(--amb)"><i class="ti ti-eye"></i> review</span>' : '—'}</td>`;
      }
      const tag = c.confirmed ? '' : ' <span title="Unconfirmed match — check in Match Manager" style="color:var(--amb);font-size:10px">(review)</span>';
      const link = c.url ? `<a href="${c.url}" target="_blank" rel="noopener" style="color:inherit">${fmtPrice(c.ex)}</a>` : fmtPrice(c.ex);
      // Option chosen via "#option:" (Indigo) — the site can't preselect it, so say which one we priced
      const optM = /#option:([^#&]+)/i.exec(c.url || '');
      const optTag = optM ? ` <span title="Price for this dropdown option (base + option add-on)" style="font-size:10px;color:var(--t2);background:var(--bg);border-radius:3px;padding:0 4px">${decodeURIComponent(optM[1]).toUpperCase().replace(/</g, '&lt;')}</span>` : '';
      return `<td style="white-space:nowrap">${link}${optTag}${tag}<div><span class="diff ${diffClass(c.diff)}">${diffLabel(c.diff)}</span> <span style="font-size:10px;color:var(--t3)">${ts(c.at)}</span></div></td>`;
    }).join('');
    const w = r.worst;
    return `<tr class="${w ? rowClass(w.diff) : ''}">
      <td>${skuLink({ sku_id: s.sku_id, short_title: s.short_title, product_url: s.product_url, slug: s.slug })}</td>
      <td style="white-space:nowrap">${fmtPrice(s.price_ex_vat)}${s.on_sale ? ' <span class="badge b-a" title="On sale — list ' + fmtPrice(s.regular_price_ex_vat) + '">sale</span>' : ''} ${stockBadge((s.availability || '').trim().replace(/ /g, '_'))}</td>
      <td>${r.nConfirmed}${r.nReview ? ` <span style="color:var(--amb);font-size:11px">+${r.nReview} review</span>` : ''}</td>
      <td style="white-space:nowrap">${w ? `<span class="diff ${diffClass(w.diff)}">${diffLabel(w.diff)}</span> <span style="font-size:11px;color:var(--t2)">${w.comp.name}</span>` : '—'}</td>
      ${cells}</tr>`;
  }).join('');
  $('slc-results').innerHTML = `
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap">
      <div style="font-size:13px"><strong>${slcRows.length}</strong> SKUs · <strong>${priced}</strong> with a confirmed competitor price · <strong>${dearer}</strong> where a competitor is cheaper</div>
      <div id="slc-legend" class="legend" style="margin-left:auto"></div>
      <button class="btn sm" onclick="slcExport()"><i class="ti ti-download"></i> Export CSV</button>
    </div>
    <div class="tw"><table><thead><tr><th>SKU</th><th>Our price (ex VAT)</th><th>Competitors priced</th><th>Biggest gap</th>${head}</tr></thead>
    <tbody>${body}</tbody></table></div>
    <div style="font-size:11px;color:var(--t3);margin-top:8px">Gap = competitor price vs ours, VAT- and pack-normalised. Negative = competitor cheaper. "(review)" prices come from matches not yet confirmed in Match Manager and are not counted in the summary.</div>`;
  buildLegend('slc-legend');
}

function slcExport() {
  if (!slcRows.length) return;
  const comps = slcRows[0].cells.map(c => c.comp);
  const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const hdr = ['sku', 'title', 'our_price_ex_vat', 'on_sale', 'availability', 'competitors_priced', 'biggest_gap_pct', 'biggest_gap_competitor',
    ...comps.flatMap(c => [`${c.name} price_ex_vat`, `${c.name} gap_pct`, `${c.name} status`])];
  const lines = slcRows.map(r => [r.sku.sku_id, r.sku.short_title, r.sku.price_ex_vat, r.sku.on_sale ? 'yes' : '', r.sku.availability,
    r.nConfirmed, r.worst ? r.worst.diff : '', r.worst ? r.worst.comp.name : '',
    ...r.cells.flatMap(c => [c.ex !== null ? c.ex.toFixed(2) : '', c.diff ?? '', c.status || 'no match'])].map(esc).join(','));
  const blob = new Blob([[hdr.map(esc).join(','), ...lines].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pricewatch-sku-list-check-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ── SKU list check: run progress (GitHub run status + discovery results) ── */
const SLC_SINCE_KEY = 'pw_slc_dispatched_at_v1';
let slcPollTimer = null;
let slcProgressBusy = false;

function slcSince() {
  try {
    const s = localStorage.getItem(SLC_SINCE_KEY);
    if (s && Date.now() - Date.parse(s) < 3 * 24 * 3600 * 1000) return s;  // show runs from the last 3 days
  } catch (e) {}
  return null;
}

function slcProgressInit(force) {
  if (!slcSince()) { slcSetBadge(0); return; }
  slcRefreshProgress(force);
}

function slcSetBadge(n) {
  const nav = $('nav-skucheck');
  if (!nav) return;
  let b = $('nav-skucheck-badge');
  if (!b) {
    b = document.createElement('span');
    b.id = 'nav-skucheck-badge';
    b.className = 'nbadge nb-a';
    b.title = 'Price check runs queued or running';
    nav.insertBefore(b, nav.querySelector('.nav-tip'));
  }
  b.textContent = n;
  b.style.display = n > 0 ? '' : 'none';
}

function slcRunInfo(name) {
  // run-name from scraper.yml: "discover · competitors 24 · SKU list"
  const m = /^(\w+)\s*·\s*competitors\s*([\d,]+|all)/i.exec(name || '');
  if (!m) return { job: name || 'run', compIds: [] };
  return { job: m[1].toLowerCase(), compIds: m[2] === 'all' ? [] : m[2].split(',').map(Number) };
}

function slcStatusBadge(r) {
  if (r.status === 'completed') {
    if (r.conclusion === 'success') return '<span class="badge b-g">Done</span>';
    if (r.conclusion === 'cancelled') return '<span class="badge b-gray">Cancelled</span>';
    return `<span class="badge b-r" style="background:var(--rb);color:var(--red)">${r.conclusion === 'timed_out' ? 'Timed out' : 'Failed'}</span>`;
  }
  if (r.status === 'in_progress') return '<span class="badge b-a"><i class="ti ti-loader" style="font-size:10px"></i> Running</span>';
  return '<span class="badge b-gray">Queued</span>';
}

function slcDur(a, b) {
  if (!a) return '—';
  const ms = (b ? Date.parse(b) : Date.now()) - Date.parse(a);
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

async function slcRefreshProgress(force) {
  const since = slcSince();
  const box = $('slc-progress');
  if (!since) {
    if (box) box.innerHTML = '<div style="font-size:12px;color:var(--t3)">No price check started in the last 3 days.</div>';
    slcSetBadge(0);
    return;
  }
  if (slcProgressBusy && !force) return;
  slcProgressBusy = true;
  try {
    const token = await getToken();
    const [gh, disc] = await Promise.all([
      fetch(`${SUPABASE_URL}/functions/v1/smart-function`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'status', since }),
      }).then(r => r.json()),
      sb.from('discovery_runs').select('competitor_id,status,started_at,completed_at,urls_found,matches_written,notes')
        .gte('started_at', new Date(Date.parse(since) - 120000).toISOString()).order('started_at', { ascending: false }),
    ]);
    if (!gh.ok) throw new Error(gh.error || 'Could not read run status');
    const runs = gh.runs || [];
    const active = runs.filter(r => r.status !== 'completed').length;
    slcSetBadge(active);

    if (box) {
      const compName = id => (slcComps.find(c => c.id === id) || {}).name || `#${id}`;
      const discRows = (disc.data || []).slice().sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
      const usedDisc = new Set();
      const discFor = r => {
        const info = slcRunInfo(r.name);
        if (!['discover', 'check'].includes(info.job) || info.compIds.length !== 1) return null;
        const from = Date.parse(r.created_at), to = r.status === 'completed' ? Date.parse(r.updated_at) + 60000 : Infinity;
        const hit = discRows.find(d => d.competitor_id === info.compIds[0] && !usedDisc.has(d)
          && Date.parse(d.started_at) >= from && Date.parse(d.started_at) <= to);
        if (hit) usedDisc.add(hit);
        return hit || null;
      };
      const runDisc = new Map(runs.slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).map(r => [r.id, discFor(r)]));
      const n = s => runs.filter(s).length;
      const done = n(r => r.status === 'completed' && r.conclusion === 'success');
      const failed = n(r => r.status === 'completed' && r.conclusion !== 'success');
      const running = n(r => r.status === 'in_progress');
      const queued = runs.length - done - failed - running;
      const matches = [...runDisc.values()].reduce((t, d) => t + ((d && d.matches_written) || 0), 0);
      const pct = runs.length ? Math.round(100 * (done + failed) / runs.length) : 0;
      const rows = runs.slice().sort((a, b) => (a.status === 'completed') - (b.status === 'completed') || Date.parse(a.created_at) - Date.parse(b.created_at)).map(r => {
        const info = slcRunInfo(r.name);
        const who = info.compIds.length ? info.compIds.map(compName).join(', ') : 'All competitors';
        const d = runDisc.get(r.id) || null;
        const outcome = d && d.status === 'complete'
          ? `${d.matches_written || 0} new match${d.matches_written === 1 ? '' : 'es'} · ${d.urls_found || 0} pages`
          : d && d.status === 'failed' ? `<span style="color:var(--red)">${(d.notes || 'Failed').replace(/</g, '&lt;')}</span>` : '';
        return `<tr>
          <td>${info.job === 'check' ? '<i class="ti ti-search"></i> Discover → rescrape' : info.job === 'discover' ? '<i class="ti ti-search"></i> Discovery' : '<i class="ti ti-refresh"></i> Rescrape'}</td>
          <td>${who}</td>
          <td>${d && d.status === 'failed' && r.status === 'completed' ? '<span class="badge b-r">Failed</span>' : slcStatusBadge(r)}</td>
          <td style="white-space:nowrap">${slcDur(r.started_at || r.created_at, r.status === 'completed' ? r.updated_at : null)}</td>
          <td style="font-size:11px;color:var(--t2)">${outcome}</td>
          <td><a href="${r.url}" target="_blank" rel="noopener" style="font-size:11px">Log <i class="ti ti-external-link" style="font-size:10px"></i></a></td>
        </tr>`;
      }).join('');
      box.innerHTML = runs.length ? `
        <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12px;margin-bottom:8px">
          <span>Started ${ts(since)}</span>
          <span><strong>${done}</strong> done</span>
          <span><strong>${running}</strong> running</span>
          <span><strong>${queued}</strong> queued</span>
          ${failed ? `<span style="color:var(--red)"><strong>${failed}</strong> failed</span>` : ''}
          <span><strong>${matches}</strong> new matches so far</span>
          <button class="btn sm" style="margin-left:auto" onclick="slcRefreshProgress(true)"><i class="ti ti-refresh"></i> Refresh</button>
        </div>
        <div style="height:6px;background:var(--bg);border-radius:3px;overflow:hidden;margin-bottom:10px">
          <div style="height:100%;width:${pct}%;background:var(--grn);transition:width .4s"></div>
        </div>
        <div class="tw" style="max-height:320px;overflow-y:auto"><table><thead><tr><th>Run</th><th>Competitor</th><th>Status</th><th>Time</th><th>Result</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
        ${active === 0 ? '<div style="font-size:12px;color:var(--t2);margin-top:8px"><i class="ti ti-check" style="color:var(--grn)"></i> All runs finished — confirm new matches in Match Manager, then press <strong>Show results</strong>.</div>' : '<div style="font-size:11px;color:var(--t3);margin-top:8px">Updates every 30 seconds. Discovery can take an hour or more per competitor; GitHub may queue some runs.</div>'}`
        : '<div style="font-size:12px;color:var(--t2)">Waiting for GitHub to register the runs…</div>';
    }

    clearTimeout(slcPollTimer);
    if (active > 0 || !runs.length) slcPollTimer = setTimeout(() => slcRefreshProgress(), 30000);
  } catch (e) {
    if (box) box.innerHTML = `<div style="font-size:12px;color:var(--red)">Could not read run progress: ${e.message}</div>`;
  } finally {
    slcProgressBusy = false;
  }
}

// SKU list check → open Match Manager filtered to the list (Needs review tab)
function slcOpenReview() {
  slcParse();
  if (!slcList.length) return alert('Add some SKUs first.');
  const cb = $('review-list-filter');
  if (cb) cb.checked = true;
  go('review');
  if (typeof setMatchTab === 'function') setMatchTab('review');
  if (typeof filterReview === 'function' && typeof reviewAllRows !== 'undefined' && reviewAllRows.length) filterReview();
}


/* ════════════════════════════════════════
   CHECK COMPETITOR STOCK
   Competitor dropdown (stock checking is built for Harrison Products, id 10, only so far —
   other competitors show the same tables with a "not set up yet" message).
   One table, In stock / Out of stock toggle:
     In stock     → SKU, name, price, UKPOS price (if matched), Price +/-, stock level now,
                    previous stock level, previous check, est daily sales
     Out of stock → code, name, price, OOS since
   "Run stock check" → harrison_stock job, check=oos (reads every Harrison URL in scope, so items
   that come back in stock are seen). The old "Run stock levels" (check=levels, skipped URLs last
   seen out of stock) was removed from the app: it could miss items coming back in stock. Old runs
   of that type still show as "Stock levels (old)" in the run line.
   Both dispatched via smart-function; scraper/harrison_stock.py writes harrison_stock_runs +
   harrison_stock; the table reads the harrison_stock_latest view.
════════════════════════════════════════ */
const CS_SUPPORTED = { 10: true };        // competitor ids with a stock scraper
let csRows = [], csLastRun = null, csRunning = null, csPollTimer = null, csOurs = {};
let csView = 'in', csDispatchedAt = null, csCompsLoaded = false;
// Dashboard date range (Dates bar). ccsApplied = dates last applied with Go; ccsHist = each
// code's checks around those dates (key = Harrison code, else address); ccsMode as on the SKU page.
let ccsApplied = null, ccsMode = 'all', ccsHist = null, ccsHistFor = '', ccsHistLoading = false;
// Codes whose history for the applied dates hasn't arrived yet (shown as "…"), and a token so a
// newer load (Go pressed again, Refresh) stops an older one part-way.
let ccsPending = new Set(), ccsToken = 0;
const csEsc = v => String(v ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const csMoney = v => (v === null || v === undefined || v === '') ? '—' : '£' + Number(v).toFixed(2);
// Whole pounds / whole units for sales figures on screen (unit prices keep pence via csMoney;
// CSVs keep the exact figures). Under 0.5 a day but above 0 shows "<1" rather than a misleading 0.
const csMoney0 = v => (v === null || v === undefined || v === '') ? '—' : '£' + Math.round(Number(v)).toLocaleString('en-GB');
const csUnits0 = v => (v === null || v === undefined) ? '—' : (v > 0 && v < 0.5) ? '<1' : Math.round(v).toLocaleString('en-GB');
// Dates on screen are short: "18th Nov" (year added only if not this year). csWhen adds the
// time on hover; csDayTxt is plain text (chart labels, CSV-free places).
const csOrd = n => n + ((n % 100 >= 11 && n % 100 <= 13) ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'));
function csDayTxt(t) {
  if (!t) return '—';
  const d = new Date(t);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric' })
    .formatToParts(d).map(x => [x.type, x.value]));
  const thisYear = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric' }).format(new Date());
  return `${csOrd(Number(parts.day))} ${parts.month}${parts.year !== thisYear ? ' ' + parts.year : ''}`;
}
const csFull = t => new Date(t).toLocaleString('en-GB', { timeZone: 'Europe/London', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const csWhen = t => t ? `<span title="${csFull(t)}">${csDayTxt(t)}</span>` : '—';
const csDay  = t => csDayTxt(t);
const csCompId = () => parseInt(($('cs-comp') || {}).value || '10', 10);
const csCompName = () => { const o = $('cs-comp'); return o && o.selectedOptions[0] ? o.selectedOptions[0].textContent.replace(/ \(not set up\)$/, '') : 'Harrison Products'; };

async function csLoadComps() {
  if (csCompsLoaded) return;
  const { data } = await sb.from('competitors').select('id,name').eq('active', true).order('name');
  if (!data || !data.length) return;
  const sel = $('cs-comp'), cur = sel.value || '10';
  sel.innerHTML = data.map(c => `<option value="${c.id}">${csEsc(c.name)}${CS_SUPPORTED[c.id] ? '' : ' (not set up)'}</option>`).join('');
  sel.value = data.some(c => String(c.id) === cur) ? cur : '10';
  csCompsLoaded = true;
}

function csSwitchComp() {
  csRows = []; csLastRun = null; csRunning = null; csOurs = {};
  loadCompStock();
}

function csSetView(v) {
  csView = v;
  csRender();
}

async function loadCompStock() {
  try { await csLoadComps(); } catch (e) { /* keep the default option */ }
  const cid = csCompId();
  const supported = !!CS_SUPPORTED[cid];
  document.querySelectorAll('#p-compstock .cs-run').forEach(b => { b.disabled = !supported; });
  $('cs-scope').disabled = !supported;
  if (!supported) { csRows = []; csLastRun = null; csRunning = null; csRender(); csStopPoll(); return; }

  if (!csRows.length) $('cs-table').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  try {
    const [runsRes, rows] = await Promise.all([
      sb.from('harrison_stock_runs').select('*').order('started_at', { ascending: false }).limit(20),
      (async () => {
        const out = [];
        for (let from = 0; ; from += 1000) {
          const { data, error } = await sb.from('harrison_stock_latest').select('*')
            .order('product_name', { ascending: true }).range(from, from + 999);
          if (error) throw error;
          out.push(...(data || []));
          if (!data || data.length < 1000) break;
        }
        return out;
      })(),
    ]);
    if (runsRes.error) throw runsRes.error;
    const runs = runsRes.data || [];
    csLastRun = runs.find(r => r.status !== 'running' && !r.is_test) || null;
    csRunning = runs.find(r => r.status === 'running') || null;
    if (csDispatchedAt && runs.some(r => Date.parse(r.started_at) >= csDispatchedAt - 120000)) csDispatchedAt = null;
    if (csDispatchedAt && Date.now() - csDispatchedAt > 6 * 3600 * 1000) csDispatchedAt = null;
    csRows = rows;
    await csLoadOurs(rows);
    ccsInitDates();
    if (!csRunning || !ccsHist) ccsLoadProgressive();   // renders straight away, fills in page by page
    else csRender();
    if (csRunning || csDispatchedAt) csStartPoll(); else csStopPoll();
  } catch (e) {
    $('cs-table').innerHTML = `<div style="color:var(--red)">Could not load stock data: ${csEsc(e.message)}</div>`;
  }
}

// UKPOS price (skus.price_ex_vat) and title, for "UKPOS price (if matched)" and "Price +/-".
async function csLoadOurs(rows) {
  const ids = [...new Set(rows.flatMap(r => r.ukpos_skus || []))];
  csOurs = {};
  for (let i = 0; i < ids.length; i += 100) {
    const { data } = await sb.from('skus').select('sku_id,price_ex_vat,short_title').in('sku_id', ids.slice(i, i + 100));
    (data || []).forEach(x => { csOurs[x.sku_id] = { price: x.price_ex_vat, title: x.short_title || '' }; });
  }
}

// Pack size from the title: "Pack of 100" / "Roll of 1000" anywhere, or a trailing "x 100".
// Titles are used rather than skus.unit_qty / snapshot quantities, which are stale for some SKUs.
function csPackQty(title) {
  const t = String(title || '');
  const m = /\b(?:pack|box|roll|bag|set)\s+of\s+(\d{1,5})\b/i.exec(t) || /\bx\s*(\d{1,5})\s*$/i.exec(t);
  const n = m ? parseInt(m[1], 10) : 1;
  return n > 0 ? n : 1;
}

// First matched UKPOS SKU's price, and competitor vs UKPOS % (+ = competitor dearer, − = cheaper).
// When pack sizes differ the comparison is per unit.
function csCompare(r) {
  const sku = (r.ukpos_skus || [])[0];
  const o = sku && csOurs[sku];
  if (!o || o.price === null || o.price === undefined) return { ours: null, diff: null, note: '' };
  const ours = Number(o.price);
  if (r.price_ex_vat === null || r.price_ex_vat === undefined || !ours) return { ours, diff: null, note: '' };
  const theirs = Number(r.price_ex_vat);
  const oq = csPackQty(o.title), cq = csPackQty(r.product_name);
  const diff = ((theirs / cq) - (ours / oq)) / (ours / oq) * 100;
  return { ours, diff, note: oq !== cq ? `Per unit: UKPOS pack of ${oq} vs competitor pack of ${cq}` : '' };
}

// "Their price is": "48.6% cheaper" (red — they undercut us), "12.0% dearer" (green), parity = within ±1%
function csDiffWords(d) {
  if (Math.abs(d) <= 1) return 'Same (±1%)';
  return `${Math.abs(d).toFixed(1)}% ${d < 0 ? 'cheaper' : 'dearer'}`;
}
function csDiffCell(c) {
  if (c.diff === null) return '—';
  const tip = `${csCompName()} price vs UKPOS price` + (c.note ? ` — ${c.note}` : '');
  return `<span class="${diffClass(c.diff)}" title="${csEsc(tip)}">${csDiffWords(c.diff)}${c.note ? ' *' : ''}</span>`;
}

// Est daily sales = (previous level − level now) ÷ days between the two checks
function csDaily(r) {
  if (r.stock_level === null || r.stock_level === undefined || r.prev_stock_level === null || r.prev_stock_level === undefined) return '—';
  const days = (Date.parse(r.scraped_at) - Date.parse(r.prev_scraped_at)) / 86400000;
  if (days < 1) return '<span style="color:var(--t3)" title="Less than a day between checks">—</span>';
  const sold = r.prev_stock_level - r.stock_level;
  if (sold < 0) return `<span style="color:var(--t3)" title="Inferred: stock rose between checks. The delivery may have been bigger if it kept selling before it arrived.">Restocked ≥ +${(-sold).toLocaleString('en-GB')}</span>`;
  return (sold / days).toLocaleString('en-GB', { maximumFractionDigits: 1 });
}
// Est daily sales value = est daily sales (units) × their price ex VAT; null when either is unknown.
function csDailyValueNum(r) {
  if (r.stock_level === null || r.stock_level === undefined || r.prev_stock_level === null || r.prev_stock_level === undefined) return null;
  const days = (Date.parse(r.scraped_at) - Date.parse(r.prev_scraped_at)) / 86400000;
  const sold = r.prev_stock_level - r.stock_level;
  if (days < 1 || sold < 0 || r.price_ex_vat === null || r.price_ex_vat === undefined) return null;
  return sold / days * Number(r.price_ex_vat);
}
const csDailyValue = r => { const v = csDailyValueNum(r); return v === null ? '—' : csMoney(v); };

function csLastRunText() {
  if (!CS_SUPPORTED[csCompId()]) return '';
  const r = csLastRun;
  if (!r) return 'No check has run yet';
  // Just the date (time on hover). A failed run says so in red, with the reason on hover.
  if (r.status === 'failed') return `<span style="color:var(--red)" title="${csEsc(r.error_message || 'unknown error')}">Last run ${csWhen(r.finished_at || r.started_at)} failed</span>`;
  return `Last run ${csWhen(r.finished_at || r.started_at)}`;
}

function csRunStateText() {
  if (csDispatchedAt && !csRunning) return '<i class="ti ti-loader"></i> Queued on GitHub — this updates automatically once it starts.';
  if (csRunning) {
    const what = csRunning.check_type === 'levels' ? 'Stock levels (old)' : 'Stock check';
    return `<i class="ti ti-loader"></i> ${what} running since ${csWhen(csRunning.started_at)}` +
           (csRunning.url_count ? ` — ${csRunning.url_count} products to read` : '') + '. The table updates when it finishes.';
  }
  return '';
}

function csFiltered() {
  const q = ($('cs-q').value || '').trim().toLowerCase();
  const want = csView === 'oos' ? 'out_of_stock' : 'in_stock';
  return csRows.filter(r => r.stock_status === want &&
    (!q || (r.product_name || '').toLowerCase().includes(q) ||
           (r.harrison_sku || '').toLowerCase().includes(q) ||
           (r.ukpos_skus || []).some(x => x.toLowerCase().includes(q))));
}

// Their code, and our SKU(s) when matched
const csTheirCode = r => r.harrison_sku
  ? `<a href="#harrison/${encodeURIComponent(r.harrison_sku)}" title="Stock history for ${csEsc(r.harrison_sku)}" onclick="event.preventDefault();go('csdetail',{hsku:${csEsc(JSON.stringify(r.harrison_sku))}})">${csEsc(r.harrison_sku)}</a>`
  : '—';
const csOurSku = r => (r.ukpos_skus || []).length ? `<strong>${csEsc(r.ukpos_skus.join(', '))}</strong>` : '';
// Whole row opens the SKU page, except the Name cell (opens Harrison) and the checkbox / links.
const csRowAttrs = r => ` data-k="${csEsc(ccsKey(r))}"` + (r.harrison_sku
  ? ` class="cs-row" data-h="${csEsc(r.harrison_sku)}" onclick="csRowClick(event,this)" title="Open stock history for ${csEsc(r.harrison_sku)}"`
  : '');
function csRowClick(e, tr) {
  if (e.target.closest('td.cs-name, input, a, button, label')) return;
  go('csdetail', { hsku: tr.dataset.h });
}
const csName = r => `<a href="${csEsc(r.competitor_url)}" target="_blank" rel="noopener" style="color:var(--text)">${csEsc(r.product_name || r.competitor_url)}</a>`;
const csOosSince = r => r.oos_since
  ? (r.seen_in_stock_before ? csDay(r.oos_since) : `${csDay(r.oos_since)} <span style="font-size:11px;color:var(--t3)">(first check)</span>`)
  : '—';
// Next stock due: earliest Harrison delivery dated today or later, with quantity.
// '(range)' = product has sizes/colours and Harrison doesn't say which size the delivery is for.
const csDue = r => !r.next_due_date ? '—'
  : `${csDay(r.next_due_date)}${r.next_due_qty ? ` <span style="color:var(--t3)">· ${Number(r.next_due_qty).toLocaleString('en-GB')}</span>` : ''}` +
    (r.due_scope === 'range' ? ` <span style="font-size:11px;color:var(--t3)" title="Harrison lists deliveries for the whole product range, not per size or colour">(range)</span>` : '');
const csLevel = v => (v === null || v === undefined) ? '—' : Number(v).toLocaleString('en-GB');

// Columns either side of the date columns (Start/End, or Day 1…N in Show all)
const CS_HEAD = {
  in:  { lead: ['Their code', 'Our SKU', 'Name', 'Price (ex VAT)', 'UKPOS price (if matched)', 'Their price is', 'Stock level now'],
         tail: ['Change', 'Units sold (min)', 'Value sold (min, ex VAT)', 'Inferred restock (min)', 'Est daily sales', 'Est daily sales value', 'Next stock due'] },
  oos: { lead: ['Their code', 'Our SKU', 'Name', 'Price (ex VAT)', 'OOS since'],
         tail: ['Change', 'Units sold (min)', 'Value sold (min, ex VAT)', 'Inferred restock (min)', 'Next stock due'] },
};

/* ── Dashboard Dates bar ──────────────────────────────────────────────
   Same rules as the SKU page: each day = that day's last check (UK time); units sold = every
   fall between checks; value sold = each fall × their price at the time; rises = inferred
   restocks; est daily sales = units sold ÷ days between the first and last check in range. */
function ccsInitDates() {
  if (ccsApplied) return;
  const end = csdKey(new Date());
  $('ccs-end').value = end;
  $('ccs-start').value = csdAddDays(end, -6);
  ccsApplied = { start: $('ccs-start').value, end };
  ccsMarkPreset();
}
function ccsMarkPreset() {
  const s = $('ccs-start').value, e = $('ccs-end').value;
  const n = s && e ? Math.round((Date.parse(e) - Date.parse(s)) / 86400000) + 1 : 0;
  ['1', '7', '30'].forEach(k => $('ccs-p-' + k).classList.toggle('active', n === (k === '1' ? 2 : Number(k))));
  $('ccs-v-ends').classList.toggle('active', ccsMode === 'ends');
  $('ccs-v-all').classList.toggle('active', ccsMode === 'all');
}
function ccsPreset(n) {
  const end = $('ccs-end').value || csdKey(new Date());
  $('ccs-end').value = end;
  $('ccs-start').value = csdAddDays(end, n === 1 ? -1 : -(n - 1));
  ccsMarkPreset();
}
function ccsSetMode(m) { ccsMode = m; ccsMarkPreset(); csRender(); }
async function ccsGo() {
  let start = $('ccs-start').value, end = $('ccs-end').value;
  if (!start || !end) return;
  if (start > end) { [start, end] = [end, start]; $('ccs-start').value = start; $('ccs-end').value = end; }
  ccsApplied = { start, end };
  ccsMarkPreset();
  ccsLoadProgressive();
}
// Checks for each code from 3 days before Start (so Day 1 can show a restock) to the day after End.
// Loads the codes on the page being looked at FIRST and shows them, then carries on through the
// rest (next pages, then the other tab) 100 codes at a time, updating those rows in place so the
// current page and any sort stay as they are.
const ccsKey = r => r.harrison_sku || r.competitor_url;
async function ccsFetchHist(keys, from, to) {
  const codes = keys.filter(k => !/^https?:/.test(k)), urls = keys.filter(k => /^https?:/.test(k));
  const out = [];
  for (const [col, vals] of [['harrison_sku', codes], ['competitor_url', urls]]) {
    if (!vals.length) continue;
    for (let i = 0; ; i += 1000) {
      const { data, error } = await sb.from('harrison_stock')
        .select('run_id,scraped_at,competitor_url,harrison_sku,price_ex_vat,stock_level,stock_status,is_test')
        .in(col, vals).gte('scraped_at', from).lt('scraped_at', to).neq('stock_status', 'error')
        .order('scraped_at', { ascending: true }).order('id', { ascending: true }).range(i, i + 999);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
  }
  return out;
}
async function ccsLoadProgressive() {
  if (!ccsApplied || !CS_SUPPORTED[csCompId()]) { csRender(); return; }
  const tok = ++ccsToken;
  const key = ccsApplied.start + '|' + ccsApplied.end;
  const byKey = {};
  csRows.forEach(r => { byKey[ccsKey(r)] = r; });
  ccsHist = {};
  ccsHistFor = key;
  ccsPending = new Set(Object.keys(byKey));
  ccsHistLoading = true;
  csRender();                                                  // table straight away, "…" in the date columns

  // Order: rows on the page being looked at, then the rest of this tab in screen order, then the other tab
  const domRows = csDataRows();
  const shown = domRows.filter(tr => tr.style.display !== 'none').map(tr => tr.dataset.k);
  const rest = domRows.map(tr => tr.dataset.k).filter(k => !shown.includes(k));
  const others = Object.keys(byKey).filter(k => !shown.includes(k) && !rest.includes(k));
  const order = [...shown, ...rest, ...others].filter(Boolean);
  const chunks = [];
  const first = shown.length && shown.length <= 100 ? shown.length : 100;
  chunks.push(order.slice(0, first));
  for (let i = first; i < order.length; i += 100) chunks.push(order.slice(i, i + 100));

  const from = csdAddDays(ccsApplied.start, -3) + 'T00:00:00Z';
  const to = csdAddDays(ccsApplied.end, 2) + 'T00:00:00Z';
  const total = order.length;
  let done = 0;
  $('ccs-status').textContent = `Loading stock history… 0 of ${total.toLocaleString('en-GB')} products`;
  try {
    for (const chunk of chunks) {
      if (!chunk.length) continue;
      const data = await ccsFetchHist(chunk, from, to);
      if (tok !== ccsToken) return;                            // a newer load has started
      const by = {};
      data.forEach(r => { const k = ccsKey(r); (by[k] = by[k] || []).push(r); });
      chunk.forEach(k => { ccsHist[k] = csdChecks(by[k] || []); ccsPending.delete(k); });
      done += chunk.length;
      chunk.forEach(k => {                                     // refresh just these rows, in place
        const tr = document.querySelector(`#cs-table tr[data-k="${CSS.escape(k)}"]`);
        if (!tr || !byKey[k]) return;
        const t = document.createElement('tbody');
        t.innerHTML = csRowHtml(byKey[k]);
        const nt = t.firstElementChild;
        if (!nt) return;
        nt.style.display = tr.style.display;
        tr.replaceWith(nt);
      });
      topScrollSync('cs-table', 'cs-scroll-top');
      $('ccs-status').textContent = done < total ? `Loading stock history… ${done.toLocaleString('en-GB')} of ${total.toLocaleString('en-GB')} products` : '';
    }
    tsReapply(document.querySelector('#cs-table table'));   // figures are complete: sort again
    csSelUpdate();
  } catch (e) {
    if (tok === ccsToken) $('ccs-status').innerHTML = `<span style="color:var(--red)">Could not load stock history: ${csEsc(e.message)}</span>`;
  } finally {
    if (tok === ccsToken) ccsHistLoading = false;
  }
}
function ccsPeriod(r) {
  if (!ccsApplied || !ccsHist) return null;
  if (ccsPending.has(ccsKey(r))) return 'pending';
  return csdPeriodFor(ccsHist[r.harrison_sku || r.competitor_url] || [], ccsApplied.start, ccsApplied.end,
    r.price_ex_vat === null || r.price_ex_vat === undefined ? null : Number(r.price_ex_vat));
}
function ccsDays() {
  if (!ccsApplied) return [];
  const out = [];
  for (let d = ccsApplied.start; d <= ccsApplied.end; d = csdAddDays(d, 1)) out.push(d);
  return out;
}
// The date and figure cells for one row (HTML), and the same as plain values for the CSV
function ccsCells(r, p) {
  const two = ccsMode === 'all';
  if (p === 'pending') {
    const n = two ? ccsDays().length : 2;
    const dots = '<span style="color:var(--t3)" title="Loading…">…</span>';
    return { lvl: Array.from({ length: n }, () => `<td${two ? ' style="text-align:center"' : ''}>${dots}</td>`).join(''),
             change: dots, sold: dots, value: dots, restock: dots, daily: dots, dailyValue: dots, csv: null };
  }
  const cells = !p ? [] : two ? p.cells : [p.startRow, p.endRow];
  const rises = !p ? [] : two ? p.rises : [0, 0];
  const change = p && p.startRow && p.endRow ? csdLvl(p.endRow) - csdLvl(p.startRow) : null;
  const price = r.price_ex_vat === null || r.price_ex_vat === undefined ? null : Number(r.price_ex_vat);
  const has = p && p.readings >= 2;
  return {
    lvl: cells.map((c, i) => `<td${two ? ' style="text-align:center"' : ''}>${csdCell(c, rises[i], two ? csdDayTip(p, i) : csdEndTip(p, i))}</td>`).join(''),
    change: change === null ? '—' : `<span style="color:${change < 0 ? 'var(--red)' : change > 0 ? 'var(--grn)' : 'var(--t3)'}">${change > 0 ? '+' : ''}${change.toLocaleString('en-GB')}</span>`,
    sold: has ? p.sold.toLocaleString('en-GB') : '—',
    value: p ? csdValueSold(p) : '—',
    restock: has ? (p.restock ? '<span style="background:lightgreen;font-weight:600;padding:3px;">+' + p.restock.toLocaleString('en-GB') + '</span>' : '0') : '—',
    daily: p && p.daily !== null ? csUnits0(p.daily) : '—',
    dailyValue: p && p.daily !== null && price !== null ? csMoney0(p.daily * price) : '—',
    csv: {
      lvl: cells.map(c => c ? csdLvl(c) : ''),
      change: change === null ? '' : change,
      sold: has ? p.sold : '',
      value: p && p.soldValue !== null ? p.soldValue.toFixed(2) : '',
      restockFlag: has ? csdRestockFlag(p) : '',
      restock: has ? p.restock : '',
      daily: p && p.daily !== null ? p.daily.toFixed(1) : '',
      dailyValue: p && p.daily !== null && price !== null ? (p.daily * price).toFixed(2) : '',
    },
  };
}

// Paging for the dashboard table: every row is drawn, rows outside the page are hidden, so
// a column sort still sorts all rows (then goes back to page 1).
let csPage = 1, csLimit = pagerLoad('ccs', 50);
function csSetSize(n) { csLimit = n; csPage = 1; pagerSave('ccs', n); csApplyPage(); }
function csGoPage(n) { csPage = n; csApplyPage(); }
function csDataRows() { return [...document.querySelectorAll('#cs-table tbody tr')].filter(tr => ![...tr.cells].some(c => c.colSpan > 1)); }
function csApplyPage() {
  const rows = csDataRows();
  const lim = csLimit || rows.length || 1;
  const pages = Math.max(1, Math.ceil(rows.length / lim));
  csPage = Math.min(Math.max(1, csPage), pages);
  rows.forEach((tr, i) => { tr.style.display = (i >= (csPage - 1) * lim && i < csPage * lim) ? '' : 'none'; });
  const html = rows.length ? pagerHtml(rows.length, csPage, csLimit, 'csSetSize', 'csGoPage', 'products') : '';
  ['cs-pagination', 'cs-pagination-top'].forEach(id => { if ($(id)) $(id).innerHTML = html; });
  topScrollSync('cs-table', 'cs-scroll-top');
  csSelUpdate();
}
document.addEventListener('tablesorted', e => { if (e.target.closest && e.target.closest('#cs-table')) { csPage = 1; csApplyPage(); } });
const csShownBoxes = () => [...document.querySelectorAll('#cs-table .cs-cb')].filter(b => b.closest('tr').style.display !== 'none');

// Ticked rows (by Harrison code) for "View detail". Kept while you move around the app.
const csSel = new Set();
const csBox = r => r.harrison_sku
  ? `<input type="checkbox" class="cs-cb" data-h="${csEsc(r.harrison_sku)}" ${csSel.has(r.harrison_sku) ? 'checked' : ''} onclick="csSelToggle(this)">`
  : '<input type="checkbox" disabled title="No Harrison code">';
function csSelToggle(cb) {
  const h = cb.dataset.h;
  if (cb.checked) csSel.add(h); else csSel.delete(h);
  csSelUpdate();
}
function csSelAll(cb) {
  csShownBoxes().forEach(x => { x.checked = cb.checked; if (cb.checked) csSel.add(x.dataset.h); else csSel.delete(x.dataset.h); });
  csSelUpdate();
}
function csSelClear() { csSel.clear(); document.querySelectorAll('#cs-table .cs-cb, #cs-cb-all').forEach(x => { x.checked = false; }); csSelUpdate(); }
function csSelUpdate() {
  const n = csSel.size;
  $('cs-view-detail').style.display = n ? '' : 'none';
  $('cs-sel-clear').style.display = n ? '' : 'none';
  $('cs-sel-info').style.display = n ? '' : 'none';
  $('cs-sel-info').textContent = `${n} selected`;
  $('cs-view-detail').innerHTML = `<i class="ti ti-chart-line"></i> View detail (${n})`;
  const boxes = csShownBoxes();
  const all = $('cs-cb-all');
  if (all) { all.checked = boxes.length > 0 && boxes.every(b => b.checked); all.indeterminate = !all.checked && boxes.some(b => b.checked); }
}
function csViewDetail() {
  if (!csSel.size) return;
  go('csmulti', { hskus: [...csSel] });
}

// One dashboard row (the In stock or Out of stock layout, by the current tab)
function csRowHtml(r) {
  const x = ccsCells(r, ccsPeriod(r));
  if (csView === 'oos') {
    return `<tr${csRowAttrs(r)}><td>${csBox(r)}</td><td>${csTheirCode(r)}</td><td>${csOurSku(r)}</td><td class="cs-name">${csName(r)}</td><td>${csMoney(r.price_ex_vat)}</td><td>${csOosSince(r)}</td>
      ${x.lvl}<td>${x.change}</td><td>${x.sold}</td><td>${x.value}</td><td>${x.restock}</td><td>${csDue(r)}</td></tr>`;
  }
  const c = csCompare(r);
  return `<tr${csRowAttrs(r)}><td>${csBox(r)}</td><td>${csTheirCode(r)}</td><td>${csOurSku(r)}</td><td class="cs-name">${csName(r)}</td><td>${csMoney(r.price_ex_vat)}</td>
      <td>${c.ours === null ? '—' : csMoney(c.ours)}</td>
      <td>${csDiffCell(c)}</td>
      <td>${csLevel(r.stock_level)}</td>
      ${x.lvl}<td>${x.change}</td><td>${x.sold}</td><td>${x.value}</td><td>${x.restock}</td><td>${x.daily}</td><td>${x.dailyValue}</td><td>${csDue(r)}</td></tr>`;
}

function csRender() {
  $('cs-tog-in').classList.toggle('active', csView === 'in');
  $('cs-tog-oos').classList.toggle('active', csView === 'oos');
  const nIn = csRows.filter(r => r.stock_status === 'in_stock').length;
  const nOos = csRows.filter(r => r.stock_status === 'out_of_stock').length;
  $('cs-tog-in').textContent  = `In stock${csRows.length ? ` (${nIn})` : ''}`;
  $('cs-tog-oos').textContent = `Out of stock${csRows.length ? ` (${nOos})` : ''}`;
  $('cs-lastrun').innerHTML  = csLastRunText();
  $('cs-runstate').innerHTML = csRunStateText();

  const H = CS_HEAD[csView];
  const days = ccsDays();
  const two = ccsMode === 'all';
  const lvlHeads = two ? days.map((d, i) => `<span title="${csdNice(d)}">${i + 1}</span>`)
    : ccsApplied ? [`<span title="${csdNice(ccsApplied.start)}">Start</span>`, `<span title="${csdNice(ccsApplied.end)}">End</span>`] : [];
  const cols = H.lead.length + lvlHeads.length + H.tail.length + 1;
  const emptyRow = msg => `<tr><td colspan="${cols}" style="color:var(--t3);text-align:center;padding:18px">${msg}</td></tr>`;
  let body;
  if (!CS_SUPPORTED[csCompId()]) {
    body = emptyRow(`Stock checking isn't set up for ${csEsc(csCompName())} yet — only Harrison Products so far.`);
  } else {
    const rows = csFiltered();
    if (!rows.length) {
      body = emptyRow(!csRows.length ? 'No stock data yet — press <strong>Run stock check</strong>.'
        : csView === 'oos' ? 'No out-of-stock items.' : 'No in-stock items.');
    } else {
      body = rows.map(csRowHtml).join('');
    }
  }
  const rs = two ? ' rowspan="2" style="vertical-align:bottom"' : '';
  const ctr = 'text-align:center;white-space:nowrap';
  const box = `<th${two ? ' rowspan="2" style="width:26px;vertical-align:bottom"' : ' style="width:26px"'}><input type="checkbox" id="cs-cb-all" title="Select all shown" onclick="csSelAll(this)"></th>`;
  const thead = two && lvlHeads.length
    ? `<tr>${box}${H.lead.map(h => `<th${rs}>${h}</th>`).join('')}<th colspan="${lvlHeads.length}" style="${ctr};border-bottom:1px solid var(--border)">Day</th>${H.tail.map(h => `<th${rs}>${h}</th>`).join('')}</tr>
       <tr>${lvlHeads.map(h => `<th class="th-tight" style="${ctr}">${h}</th>`).join('')}</tr>`
    : `<tr>${box}${[...H.lead, ...lvlHeads, ...H.tail].map(h => `<th>${h}</th>`).join('')}</tr>`;
  $('cs-table').innerHTML = `<div class="tw"><table><thead>${thead}</thead><tbody>${body}</tbody></table></div>`;
  csApplyPage();
  csSelUpdate();
}

async function csRun(btn, check) {
  if (!CS_SUPPORTED[csCompId()]) return;
  const scope = $('cs-scope').value;
  const what = check === 'oos'
    ? 'Run stock check: reads every product page (stock level, in/out of stock, price, next delivery).'
    : 'Stock levels (old): re-reads only the items last seen in stock.';
  if (!confirm(`${csCompName()}\n\n${what}\n\nScope: ${scope === 'catalogue' ? 'whole catalogue' : 'discovered URLs'}. Runs on GitHub and usually takes a few minutes. Start now?`)) return;
  const orig = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader"></i> Starting…';
  try {
    const token = await getToken();
    const res = await fetch(`${SUPABASE_URL}/functions/v1/smart-function`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'harrison_stock', check, scope }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || 'Dispatch failed');
    csDispatchedAt = Date.now();
    if (check === 'oos') csView = 'oos'; else csView = 'in';
    csRender();
    csStartPoll();
  } catch (e) {
    alert('Failed to start: ' + e.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = orig;
  }
}

function csStartPoll() {
  if (csPollTimer) return;
  csPollTimer = setInterval(() => {
    if (!$('p-compstock').classList.contains('active')) { csStopPoll(); return; }
    loadCompStock();
  }, 15000);
}

function csStopPoll() {
  if (csPollTimer) { clearInterval(csPollTimer); csPollTimer = null; }
}

function csExport() {
  const rows = CS_SUPPORTED[csCompId()] ? csFiltered() : [];
  if (!rows.length) return alert('Nothing to export.');
  if (ccsPending.size) {
    $('ccs-status').innerHTML = `<span style="color:#b7791f;font-weight:600">Still loading stock history (${ccsPending.size.toLocaleString('en-GB')} products to go) — export once it finishes.</span>`;
    return;
  }
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const two = ccsMode === 'all';
  const lvlHead = !ccsApplied ? [] : two ? ccsDays().map((d, i) => `Day ${i + 1} (${d})`) : [`Start (${ccsApplied.start})`, `End (${ccsApplied.end})`];
  const period = ['Change', 'Units sold (min)', 'Value sold (min, ex VAT)', 'Includes likely restock', 'Inferred restock (min)'];
  const head = csView === 'oos'
    ? ['Their code','Our SKU','Name','Price ex VAT','OOS since','OOS since first check', ...lvlHead, ...period, 'Next stock due','Next due qty','Due for','URL']
    : ['Their code','Our SKU','Name','Price ex VAT','UKPOS price','Their price is (%; minus = cheaper than us)','Their price is','Stock level now', ...lvlHead, ...period,
       'Est daily sales (units)','Est daily sales value (ex VAT)','Next stock due','Next due qty','Due for','URL'];
  const body = rows.map(r => {
    const x = ccsCells(r, ccsPeriod(r)).csv;
    const per = [...x.lvl, x.change, x.sold, x.value, x.restockFlag, x.restock];
    const due = [r.next_due_date, r.next_due_qty, r.next_due_date ? (r.due_scope === 'range' ? 'product range' : 'this item') : ''];
    if (csView === 'oos') return [r.harrison_sku, (r.ukpos_skus || []).join(' '), r.product_name, r.price_ex_vat, r.oos_since, r.seen_in_stock_before ? '' : 'yes', ...per, ...due, r.competitor_url];
    const c = csCompare(r);
    return [r.harrison_sku, (r.ukpos_skus || []).join(' '), r.product_name, r.price_ex_vat, c.ours,
      c.diff === null ? '' : c.diff.toFixed(1), c.diff === null ? '' : csDiffWords(c.diff), r.stock_level, ...per,
      x.daily, x.dailyValue, ...due, r.competitor_url];
  }).map(row => row.map(q).join(','));
  const blob = new Blob([[head.map(q).join(','), ...body].join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${csCompName().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${csView === 'oos' ? 'out-of-stock' : 'in-stock'}` +
    (ccsApplied ? `-${ccsApplied.start}-to-${ccsApplied.end}-${two ? 'all-days' : 'start-end'}` : '') + '.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}


/* ════════════════════════════════════════
   HARRISON SKU PAGE — scraped stock history for one Harrison SKU
   Route: #harrison/<harrison_sku>. Opened from "Their code" on Check Competitor Stock.
   Reads every harrison_stock row for the SKU; one point per check (a run can read the
   same SKU more than once, e.g. once per variant URL — the last read in a run counts).
════════════════════════════════════════ */
let csdChart = null;
let csdData = null;                 // { hsku, name, url, price, checks } for the period view + CSV
let csdMode = 'all';                // 'ends' = Show start/end, 'all' = Show all (Day 1…N)
let csdApplied = null;              // { start, end } last applied with Go — the table and CSV use this

function csdChecks(rows) {
  const byRun = new Map();
  rows.forEach(r => {
    const k = r.run_id || r.scraped_at.slice(0, 16);
    const prev = byRun.get(k);
    if (!prev || r.scraped_at > prev.scraped_at) byRun.set(k, r);
  });
  return [...byRun.values()].sort((x, y) => x.scraped_at.localeCompare(y.scraped_at));
}

const CSD_STATUS = {
  in_stock: '<span class="badge b-g">In stock</span>',
  out_of_stock: '<span class="badge b-r" style="background:var(--rb);color:var(--red)">Out of stock</span>',
};
const csdStatus = s => CSD_STATUS[s] || `<span class="badge b-gray">${csEsc((s || 'unknown').replace(/_/g, ' '))}</span>`;

async function loadCsDetail(opts) {
  const hsku = opts.hsku;
  $('csd-title').textContent = hsku || '—';
  $('csd-sub').textContent = 'Harrison Products · loading…';
  $('csd-url').textContent = 'pricewatch.ukpos.com/harrison/' + (hsku || '');
  $('csd-metrics').innerHTML = '';
  $('csd-table').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  if (csdChart) { csdChart.destroy(); csdChart = null; }
  if (!hsku) return;
  try {
    const { data, error } = await sb.from('harrison_stock')
      .select('run_id,scraped_at,competitor_url,product_name,harrison_sku,price_ex_vat,stock_level,stock_status,next_due_date,next_due_qty,due_scope,error_message,ukpos_skus,is_test')
      .eq('harrison_sku', hsku).order('scraped_at', { ascending: true }).limit(5000);
    if (error) throw error;
    if (!data || !data.length) {
      $('csd-sub').textContent = 'Harrison Products';
      $('csd-table').innerHTML = '<div style="padding:18px;color:var(--t2)">No stock checks found for this Harrison code.</div>';
      return;
    }
    const checks = csdChecks(data);
    const last = checks[checks.length - 1];
    const name = [...checks].reverse().find(r => r.product_name)?.product_name || '';
    const url = last.competitor_url;
    const ours = [...new Set(checks.flatMap(r => r.ukpos_skus || []))];
    $('csd-sub').innerHTML = `Harrison Products${name ? ' · ' + csEsc(name) : ''}${ours.length ? ` · our SKU ${ours.map(s => `<a href="#sku/${encodeURIComponent(s)}" onclick="event.preventDefault();go('sku-detail',{skuId:'${csEsc(s)}'})">${csEsc(s)}</a>`).join(', ')}` : ''}`;
    $('csd-site-link').href = url || '#';
    // Test data (is_test) is shown in red everywhere on this page, until it is deleted.
    const tests = checks.filter(r => r.is_test);
    $('csd-test-note').style.display = tests.length ? '' : 'none';
    $('csd-test-note').innerHTML = tests.length
      ? `<i class="ti ti-flask"></i> <strong>Includes test data:</strong> ${tests.length} made-up check${tests.length === 1 ? '' : 's'}, ${csDay(tests[0].scraped_at)} – ${csDay(tests[tests.length - 1].scraped_at)}, shown in red. The figures above include them. They will be deleted later.`
      : '';

    // Headline figures. A check that found it out of stock counts as a level of 0.
    const lvl = r => r.stock_status === 'out_of_stock' ? 0 : r.stock_level;
    const levels = checks.filter(r => lvl(r) !== null && lvl(r) !== undefined);
    const lastL = [...checks].reverse().find(r => r.stock_level !== null && r.stock_level !== undefined);
    // Est daily sales: stock that went down between checks, per day. Restocks (rises) are
    // left out, so a delivery between checks doesn't hide the sales either side of it.
    let daily = null;
    if (levels.length >= 2) {
      let sold = 0;
      for (let i = 1; i < levels.length; i++) sold += Math.max(0, lvl(levels[i - 1]) - lvl(levels[i]));
      const days = (Date.parse(levels[levels.length - 1].scraped_at) - Date.parse(levels[0].scraped_at)) / 86400000;
      if (days >= 0.5) daily = sold / days;
    }
    const priceRow = [...checks].reverse().find(r => r.price_ex_vat !== null && r.price_ex_vat !== undefined);
    const price = priceRow ? Number(priceRow.price_ex_vat) : null;
    const lastIn = [...checks].reverse().find(r => r.stock_status === 'in_stock');
    const oos = last.stock_status === 'out_of_stock';
    let oosSince = null;
    if (oos) {
      for (let i = checks.length - 1; i >= 0 && checks[i].stock_status === 'out_of_stock'; i--) oosSince = checks[i].scraped_at;
    }
    const metric = (label, value, sub) => `<div class="metric" style="background:var(--surface);border-color:var(--border)"><span class="ml" style="color:var(--t2)">${label}</span><span class="mv">${value}</span><span class="ms" style="color:var(--t2)">${sub || '&nbsp;'}</span></div>`;
    $('csd-metrics').style.gridTemplateColumns = 'repeat(7,minmax(0,1fr))';
    $('csd-metrics').innerHTML = [
      metric('Status now', csdStatus(last.stock_status), csWhen(last.scraped_at)),
      metric('Stock level now', csLevel(last.stock_level), lastL && lastL !== last ? `last known ${csLevel(lastL.stock_level)} on ${csDay(lastL.scraped_at)}` : ''),
      metric('Est daily sales', daily === null ? '—' : csUnits0(daily), levels.length >= 2 ? `units/day · from ${levels.length} readings` : 'needs 2+ readings a day apart'),
      metric('Est daily sales value', daily === null || price === null ? '—' : csMoney0(daily * price), daily === null ? '' : `at their price ${csMoney(price)} ex VAT`),
      metric(oos ? 'Out of stock since' : 'Last seen in stock', oos ? csDay(oosSince) : (lastIn ? csDay(lastIn.scraped_at) : '—'), oos && !lastIn ? 'never seen in stock' : ''),
      metric('Price (ex VAT)', csMoney(price), ''),
      metric('Next stock due', last.next_due_date ? csDay(last.next_due_date) : '—', last.next_due_date ? `${last.next_due_qty ? Number(last.next_due_qty).toLocaleString('en-GB') + ' units' : ''}${last.due_scope === 'range' ? ' · whole range' : ''}` : ''),
    ].join('');

    // Table: every check, newest first, with change since the previous level reading
    const rowsHtml = [...checks].map((r, i) => {
      let change = '';
      const cur = lvl(r);
      if (cur !== null && cur !== undefined) {
        const prev = checks.slice(0, i).reverse().find(p => lvl(p) !== null && lvl(p) !== undefined);
        if (prev) {
          const d = cur - lvl(prev);
          change = d === 0 ? '<span style="color:var(--t3)">no change</span>'
            : `<span style="color:${d < 0 ? 'var(--red)' : 'var(--grn)'}">${d > 0 ? '+' : ''}${d.toLocaleString('en-GB')}</span>` +
              (d > 0 ? ` <span style="font-size:11px;color:var(--t3)" title="Inferred: stock rose by ${d.toLocaleString('en-GB')} between checks. The real delivery may have been bigger if it kept selling before the delivery arrived.">inferred restock ≥ ${d.toLocaleString('en-GB')}</span>` : cur === 0 && r.stock_status === 'out_of_stock' ? ' <span style="font-size:11px;color:var(--t3)">sold out</span>' : '');
        }
      }
      const due = r.next_due_date ? `${csDay(r.next_due_date)}${r.next_due_qty ? ` · ${Number(r.next_due_qty).toLocaleString('en-GB')}` : ''}${r.due_scope === 'range' ? ' <span style="font-size:11px;color:var(--t3)">(range)</span>' : ''}` : '—';
      const tst = r.is_test ? ' style="color:var(--red);background:var(--rb)" title="Test data — will be deleted"' : '';
      return `<tr${tst}><td style="white-space:nowrap">${csWhen(r.scraped_at)}${r.is_test ? ' <span class="badge b-r" style="font-size:10px">TEST</span>' : ''}</td><td>${csdStatus(r.stock_status)}</td><td>${csLevel(r.stock_level)}</td><td>${change}</td><td>${csMoney(r.price_ex_vat)}</td><td>${due}</td><td style="font-size:11px;color:var(--red)">${csEsc(r.error_message || '')}</td></tr>`;
    }).reverse().join('');
    csdData = { hsku, name, url, price, checks };
    csdInitPeriod();
    $('csd-table').innerHTML = `<table><thead><tr><th>Checked</th><th>Status</th><th>Stock level</th><th>Change</th><th>Price (ex VAT)</th><th>Next stock due</th><th>Error</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
  } catch (e) {
    $('csd-table').innerHTML = `<div style="padding:18px;color:var(--red)">Could not load stock history: ${csEsc(e.message)}</div>`;
  }
}

// Chart: stock level per check within the applied date range (the date picker above it);
// out-of-stock checks plotted at 0.
function csdDrawChart() {
  if (csdChart) { csdChart.destroy(); csdChart = null; }
  if (!csdData) return;
  const checks = csdData.checks.filter(r => {
    if (!csdApplied) return true;
    const k = csdKey(new Date(r.scraped_at));
    return k >= csdApplied.start && k <= csdApplied.end;
  });
  if (!checks.length) { $('csd-chart-note').textContent = 'No checks between these dates'; return; }
  // Chart: stock level per check; out-of-stock checks plotted at 0
  const pts = checks.map(r => ({ x: r.scraped_at, y: r.stock_status === 'out_of_stock' ? 0 : r.stock_level, oos: r.stock_status === 'out_of_stock', test: !!r.is_test }));
  const plotted = pts.filter(p => p.y !== null && p.y !== undefined);
  $('csd-chart-note').textContent = plotted.length
    ? `${checks.length} check${checks.length === 1 ? '' : 's'} ${csDay(checks[0].scraped_at)} – ${csDay(checks[checks.length - 1].scraped_at)} · out of stock shown as 0`
    : `${checks.length} check${checks.length === 1 ? '' : 's'} · Harrison shows no stock number for this item`;
  csdChart = new Chart($('csd-chart'), {
    type: 'line',
    data: {
      labels: plotted.map(p => csDayTxt(p.x)),
      datasets: [{
        data: plotted.map(p => p.y), borderColor: '#378ADD', backgroundColor: 'rgba(55,138,221,.08)', fill: true,
        tension: 0, stepped: false, pointRadius: 4,
        // Red = out of stock (filled at 0) or test data (hollow red ring)
        pointBackgroundColor: plotted.map(p => p.oos ? '#A32D2D' : p.test ? '#fff' : '#378ADD'),
        pointBorderColor: plotted.map(p => (p.oos || p.test) ? '#A32D2D' : '#378ADD'),
        pointBorderWidth: plotted.map(p => p.test ? 2 : 1),
        segment: { borderColor: c => (plotted[c.p0DataIndex].test || plotted[c.p1DataIndex].test) ? '#A32D2D' : '#378ADD',
                   borderDash: c => (plotted[c.p0DataIndex].test || plotted[c.p1DataIndex].test) ? [4, 3] : undefined },
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { callbacks: { title: it => it.length ? csFull(plotted[it[0].dataIndex].x) : '', label: c => (plotted[c.dataIndex].test ? 'TEST DATA · ' : '') + (plotted[c.dataIndex].oos ? 'Out of stock' : `${Number(c.parsed.y).toLocaleString('en-GB')} in stock`) } } },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#6b6a64', font: { size: 9 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } },
        y: { beginAtZero: true, grid: { color: 'rgba(0,0,0,.05)' }, ticks: { color: '#6b6a64', font: { size: 9 }, precision: 0 } },
      },
    },
  });
}

/* ── Harrison SKU page: stock position by date ──────────────────────────────
   Start/End date pickers, Daily / Weekly / Monthly presets (start = end − 1 / 6 / 29 days,
   so Weekly = 7 day columns and Monthly = 30), and a toggle:
     Show start/end → stock level on the start date and on the end date
     Show all       → one column per day, "Day 1" = start date (date on hover)
   A day's stock level = the last check that day (UK time); out of stock = 0; no check = blank.
   Units sold = sum of the drops between checks in the period; Inferred restock = sum of the
   rises. Both are minimums: if stock fell and was then topped up between two checks, we only
   see the net move (e.g. 40 → 70 is "restock ≥ 30"; it could have gone 40 → 30 → 70).
   The CSV export follows the dates and the toggle. Built here first, for the whole
   Check Competitor Stock table later.
────────────────────────────────────────────────────────────────────────────── */
const csdLvl = r => r.stock_status === 'out_of_stock' ? 0 : r.stock_level;
const csdKey = d => d.toLocaleDateString('en-CA', { timeZone: 'Europe/London' });          // YYYY-MM-DD, UK time
const csdAddDays = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const csdNice = iso => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });

function csdInitPeriod() {
  const today = csdKey(new Date());
  const first = csdData.checks.length ? csdKey(new Date(csdData.checks[0].scraped_at)) : today;
  if (!$('csd-end').value) $('csd-end').value = today;
  if (!$('csd-start').value) $('csd-start').value = first < $('csd-end').value ? first : csdAddDays($('csd-end').value, -1);
  csdGo();
}

// Go: apply the date boxes. Until then, editing dates or clicking Daily/Weekly/Monthly only
// fills in the boxes (and shows "Press Go to apply").
function csdGo() {
  let start = $('csd-start').value, end = $('csd-end').value;
  if (!start || !end) return;
  if (start > end) { [start, end] = [end, start]; $('csd-start').value = start; $('csd-end').value = end; }
  csdApplied = { start, end };
  csdRenderPeriod();
  csdDrawChart();
}
function csdMarkPending() {
  const s = $('csd-start').value, e = $('csd-end').value;
  const n = s && e ? Math.round((Date.parse(e) - Date.parse(s)) / 86400000) + 1 : 0;
  ['1', '7', '30'].forEach(k => $('csd-p-' + k).classList.toggle('active', n === (k === '1' ? 2 : Number(k))));
}

function csdPreset(n) {
  const end = $('csd-end').value || csdKey(new Date());
  $('csd-end').value = end;
  $('csd-start').value = csdAddDays(end, n === 1 ? -1 : -(n - 1));
  csdMarkPending();
}
function csdPeriodChanged() { csdMarkPending(); }
function csdSetMode(m) { csdMode = m; csdRenderPeriod(); }

// Everything the period table and the CSV need, for one SKU.
function csdPeriod() {
  if (!csdApplied || !csdData) return null;
  return csdPeriodFor(csdData.checks, csdApplied.start, csdApplied.end, csdData.price);
}
// Same figures for any one SKU's checks (used by the SKU page and the multi-SKU page).
function csdPeriodFor(checks, start, end, fallbackPrice = null) {
  const days = [];
  for (let d = start; d <= end && days.length < 400; d = csdAddDays(d, 1)) days.push(d);
  // last reading per UK day
  const byDay = {};
  checks.forEach(r => { const k = csdKey(new Date(r.scraped_at)); if (csdLvl(r) !== null && csdLvl(r) !== undefined) byDay[k] = r; });
  const cells = days.map(d => byDay[d] || null);
  // readings inside the period (every check, not just one per day) for sold / restock
  const inP = checks.filter(r => { const k = csdKey(new Date(r.scraped_at)); return k >= start && k <= end && csdLvl(r) !== null && csdLvl(r) !== undefined; });
  // Units sold = every fall between one check and the next (rises = likely restocks, not sales).
  // Value sold = each fall × Harrison's ex-VAT price at that check (falls back to the earlier
  // check's price, then the page price). Both are minimums.
  let sold = 0, restock = 0, soldValue = 0, priced = true;
  const priceAt = i => [inP[i]?.price_ex_vat, inP[i - 1]?.price_ex_vat, fallbackPrice].find(v => v !== null && v !== undefined && v !== '');
  for (let i = 1; i < inP.length; i++) {
    const d = csdLvl(inP[i]) - csdLvl(inP[i - 1]);
    if (d < 0) {
      sold += -d;
      const pr = priceAt(i);
      if (pr === undefined) priced = false; else soldValue += -d * Number(pr);
    } else restock += d;
  }
  // The simple (start − end) × price figure, shown on hover when a restock makes it misleading
  const simpleUnits = inP.length >= 2 ? csdLvl(inP[0]) - csdLvl(inP[inP.length - 1]) : null;
  const lastPrice = inP.length ? priceAt(inP.length - 1) : undefined;
  const simpleValue = simpleUnits !== null && lastPrice !== undefined ? simpleUnits * Number(lastPrice) : null;
  const spanDays = inP.length >= 2 ? (Date.parse(inP[inP.length - 1].scraped_at) - Date.parse(inP[0].scraped_at)) / 86400000 : 0;
  const daily = spanDays >= 0.5 ? sold / spanDays : null;
  const startRow = cells[0], endRow = cells[cells.length - 1];
  const dues = [...new Set(checks.filter(r => r.next_due_date && r.next_due_date >= start && r.next_due_date <= end)
    .map(r => `${r.next_due_date}${r.next_due_qty ? ' (' + r.next_due_qty + ')' : ''}`))];
  const tests = inP.filter(r => r.is_test).length;
  // Likely restock per day column: that day's level is higher than the previous reading shown
  // (for Day 1, the last reading before the start date).
  let prevR = [...checks].reverse().find(r => csdKey(new Date(r.scraped_at)) < start && csdLvl(r) !== null && csdLvl(r) !== undefined) || null;
  const rises = cells.map(r => { if (!r) return 0; const d = prevR ? csdLvl(r) - csdLvl(prevR) : 0; prevR = r; return d > 0 ? d : 0; });
  return { start, end, days, cells, rises, startRow, endRow, sold, restock, daily, readings: inP.length, tests, dues,
           soldValue: inP.length >= 2 && priced ? soldValue : null, simpleUnits, simpleValue };
}

// Value sold cell: minimum £ sold in the dates; tagged "incl. restock" when stock rose in between.
function csdValueSold(p) {
  if (p.readings < 2 || p.soldValue === null) return '—';
  let html = csMoney0(p.soldValue);
  if (p.restock > 0) {
    const simple = p.simpleValue === null ? '' : ` A simple (start − end) × price would give ${p.simpleUnits.toLocaleString('en-GB')} units, ${csMoney0(p.simpleValue)}.`;
    const tip = `Stock went up during these dates: likely restock of at least +${p.restock.toLocaleString('en-GB')}. ` +
      `Value sold adds up every fall between checks (${p.sold.toLocaleString('en-GB')} units) at Harrison's price at the time, so the restock doesn't cancel out sales. ` +
      `It's still a minimum: sales hidden by a top-up between two checks can't be seen.` + simple;
    html += ` <span style="background:lightgreen;font-size:9px;font-weight:600;padding:1px 4px;border-radius:3px;white-space:nowrap;cursor:help" title="${csEsc(tip)}">incl. restock</span>`;
  }
  return html;
}
const csdRestockFlag = p => p.restock > 0 ? 'yes' : 'no';

// Hover text for a date column cell: "Day 3 · Wed, 25 Nov 2026 · read at 07:49" (or "not checked")
function csdWhenTip(label, dayIso, r) {
  const t = r ? new Date(r.scraped_at).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }) : null;
  return `${label} · ${csdNice(dayIso)} · ${t ? 'read at ' + t : 'not checked'}`;
}
const csdDayTip = (p, i) => csdWhenTip(`Day ${i + 1}`, p.days[i], p.cells[i]);
const csdEndTip = (p, which) => which === 0 ? csdWhenTip('Start', p.start, p.startRow) : csdWhenTip('End', p.end, p.endRow);

// One date-column cell. rise > 0 = likely restock since the previous reading → green background
// (test data keeps its red dotted underline). when = hover text with the actual date and time.
const csdCell = (r, rise, when) => {
  const w = when ? csEsc(when) : '';
  const pre = w ? w + ' · ' : '';
  if (!r) return w ? `<span title="${w}">—</span>` : '—';
  if (rise > 0) return `<span style="${r.is_test ? 'color:var(--red);' : ''}background:lightgreen;font-weight:600;${r.is_test ? 'text-decoration:underline dotted;' : ''}padding:3px;" title="${pre}Likely restock: up ${rise.toLocaleString('en-GB')} since the previous check${r.is_test ? ' · test data' : ''}">${csLevel(r.stock_level)}</span>`;
  if (r.is_test) return `<span style="color:var(--red);text-decoration:underline dotted" title="${pre}Test data — will be deleted">${r.stock_status === 'out_of_stock' ? 0 : csLevel(r.stock_level)}</span>`;
  if (r.stock_status === 'out_of_stock') return `<span style="color:var(--red)" title="${pre}Out of stock">0</span>`;
  return w ? `<span title="${w}">${csLevel(r.stock_level)}</span>` : csLevel(r.stock_level);
};

function csdRenderPeriod(preset) {
  const p = csdPeriod();
  csdMarkPending();
  $('csd-v-ends').classList.toggle('active', csdMode === 'ends');
  $('csd-v-all').classList.toggle('active', csdMode === 'all');
  if (!p) { $('csd-period').innerHTML = ''; return; }
  const price = csdData.price;
  const lvlCols = csdMode === 'all'
    ? p.days.map((d, i) => ({ head: `<span title="${csdNice(d)}">${i + 1}</span>`, cell: csdCell(p.cells[i], p.rises[i], csdDayTip(p, i)) }))
    : [{ head: `<span title="${csdNice(p.start)}">Start</span>`, cell: csdCell(p.startRow, 0, csdEndTip(p, 0)) },
       { head: `<span title="${csdNice(p.end)}">End</span>`, cell: csdCell(p.endRow, 0, csdEndTip(p, 1)) }];
  const change = p.startRow && p.endRow ? csdLvl(p.endRow) - csdLvl(p.startRow) : null;
  const tail = [
    ['Change', change === null ? '—' : `<span style="color:${change < 0 ? 'var(--red)' : change > 0 ? 'var(--grn)' : 'var(--t3)'}">${change > 0 ? '+' : ''}${change.toLocaleString('en-GB')}</span>`],
    ['Units sold (min)', p.readings >= 2 ? p.sold.toLocaleString('en-GB') : '—'],
    ['Value sold (min, ex VAT)', csdValueSold(p)],
    ['Inferred restock (min)', p.readings >= 2 ? (p.restock ? '<span style="background:lightgreen;font-weight:600;padding:3px;">+' + p.restock.toLocaleString('en-GB') + '</span>' : '0') : '—'],
    ['Est daily sales', p.daily === null ? '—' : csUnits0(p.daily)],
    ['Est daily sales value', p.daily === null || price === null ? '—' : csMoney0(p.daily * price)],
    ['Published due in period', p.dues.length ? p.dues.map(x => csEsc(x)).join('<br>') : '—'],
  ];
  // Show all: "Day" spans the day columns, with 1, 2, 3… underneath (date on hover)
  const two = csdMode === 'all';
  const rs = two ? ' rowspan="2" style="vertical-align:bottom"' : '';
  const ctr = 'text-align:center;white-space:nowrap';
  const head = two
    ? `<tr><th${rs}>Their code</th><th${rs}>Price (ex VAT)</th><th colspan="${lvlCols.length}" style="${ctr};border-bottom:1px solid var(--border)">Day</th>${tail.map(t => `<th${rs}>${t[0]}</th>`).join('')}</tr>
       <tr>${lvlCols.map(c => `<th class="th-tight" style="${ctr}">${c.head}</th>`).join('')}</tr>`
    : `<tr><th>Their code</th><th>Price (ex VAT)</th>${lvlCols.map(c => `<th style="white-space:nowrap">${c.head}</th>`).join('')}${tail.map(t => `<th>${t[0]}</th>`).join('')}</tr>`;
  $('csd-period').innerHTML = `<table><thead>${head}</thead>
    <tbody><tr><td>${csEsc(csdData.hsku)}</td><td>${csMoney(price)}</td>${lvlCols.map(c => `<td${two ? ' style="text-align:center"' : ''}>${c.cell}</td>`).join('')}${tail.map(t => `<td>${t[1]}</td>`).join('')}</tr></tbody></table>`;
  $('csd-period-note').innerHTML = `${csdNice(p.start)} → ${csdNice(p.end)} (${p.days.length} days, Day 1 = ${csdNice(p.start)}). ` +
    `Each day shows that day's last check; — = not checked that day; 0 in red = out of stock; <span style="background:lightgreen;font-weight:600;padding:3px;">green background</span> = likely restock (higher than the check before). ` +
    `Units sold, value sold and inferred restock are minimums: a rise like 40 → 70 counts as a restock of at least 30, because stock may have kept falling before the delivery arrived. ` +
    `Value sold adds up every fall between checks at Harrison's price at the time, so a restock doesn't cancel out sales; <span style="background:lightgreen;padding:1px 4px;border-radius:3px">incl. restock</span> means stock went up in these dates (hover for details).` +
    (p.readings < 2 ? ' <strong>Needs at least 2 checks inside these dates for sales figures.</strong>' : '') +
    (p.tests ? ` <strong style="color:var(--red)">${p.tests} of the ${p.readings} readings in these dates are test data (red).</strong>` : '');
}

function csdExport() {
  const p = csdPeriod();
  if (!p) return;
  const val = r => !r ? '' : r.stock_status === 'out_of_stock' ? 0 : r.stock_level;
  const lvlHead = csdMode === 'all' ? p.days.map((d, i) => `Day ${i + 1} (${d})`) : [`Start (${p.start})`, `End (${p.end})`];
  const lvlVals = csdMode === 'all' ? p.cells.map(val) : [val(p.startRow), val(p.endRow)];
  const change = p.startRow && p.endRow ? csdLvl(p.endRow) - csdLvl(p.startRow) : '';
  const head = ['Their code', 'Name', 'Price ex VAT', ...lvlHead, 'Change', 'Units sold (min)', 'Value sold (min, ex VAT)', 'Includes likely restock', 'Inferred restock (min)', 'Est daily sales (units)', 'Est daily sales value (ex VAT)', 'Published due in period', 'Test readings in period', 'URL'];
  const row = [csdData.hsku, csdData.name, csdData.price ?? '', ...lvlVals, change, p.readings >= 2 ? p.sold : '', p.soldValue === null ? '' : p.soldValue.toFixed(2), p.readings >= 2 ? csdRestockFlag(p) : '', p.readings >= 2 ? p.restock : '',
    p.daily === null ? '' : p.daily.toFixed(1), p.daily === null || csdData.price === null ? '' : (p.daily * csdData.price).toFixed(2), p.dues.join('; '), p.tests ? `${p.tests} of ${p.readings} (test data)` : 0, csdData.url];
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const blob = new Blob(['\ufeff' + [head.map(q).join(','), row.map(q).join(',')].join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `harrison-${String(csdData.hsku).replace(/[^a-z0-9.]+/gi, '-')}-${p.start}-to-${p.end}-${csdMode === 'all' ? 'all-days' : 'start-end'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}


/* ════════════════════════════════════════
   HARRISON MULTI-SKU PAGE — stock history for the codes ticked on Check Competitor Stock
   Route: #harrison-multi/<code>,<code>,…  (shareable)
   Layout: Dates bar (Go applies) → totals for the period → graph (one line per code, one
   point per day = that day's last check) → Stock position by date (one row per code,
   Show start/end or Show all with Day 1…N, plus a Total row) → Export CSV.
   Figures per code are worked out exactly as on the single SKU page (csdPeriodFor).
   Test data (is_test) is shown in red.
════════════════════════════════════════ */
let csmChart = null;
let csmData = [];                   // [{ hsku, name, url, price, ours, last, checks }]
let csmApplied = null;
let csmMode = 'all';
const CSM_COLOURS = ['#378ADD', '#1D9E75', '#D85A30', '#7F77DD', '#BA7517', '#D4537E', '#0F6E56', '#185FA5', '#639922', '#888780'];

async function loadCsMulti(opts) {
  const codes = [...new Set((opts.hskus || []).filter(Boolean))];
  $('csm-title').textContent = `${codes.length} Harrison SKU${codes.length === 1 ? '' : 's'}`;
  $('csm-sub').textContent = 'Harrison Products · loading…';
  $('csm-url').textContent = 'pricewatch.ukpos.com/harrison-multi/' + codes.join(',');
  $('csm-metrics').innerHTML = '';
  $('csm-period').innerHTML = '<div class="loading"><span class="spinner"></span></div>';
  $('csm-period-note').innerHTML = '';
  if (csmChart) { csmChart.destroy(); csmChart = null; }
  if (!codes.length) { $('csm-period').innerHTML = '<div style="padding:18px;color:var(--t2)">No codes selected.</div>'; return; }
  // keep the dashboard ticks in step with what's on this page
  csSel.clear(); codes.forEach(c => csSel.add(c));
  try {
    const rows = [];
    for (let i = 0; i < codes.length; i += 100) {
      const chunk = codes.slice(i, i + 100);
      for (let from = 0; ; from += 1000) {
        const { data, error } = await sb.from('harrison_stock')
          .select('run_id,scraped_at,competitor_url,product_name,harrison_sku,price_ex_vat,stock_level,stock_status,next_due_date,next_due_qty,due_scope,ukpos_skus,is_test')
          .in('harrison_sku', chunk).order('scraped_at', { ascending: true }).range(from, from + 999);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
    }
    const by = {};
    rows.forEach(r => { (by[r.harrison_sku] = by[r.harrison_sku] || []).push(r); });
    csmData = codes.map(h => {
      const checks = csdChecks(by[h] || []);
      const last = checks[checks.length - 1] || null;
      const name = [...checks].reverse().find(r => r.product_name)?.product_name || '';
      const priceRow = [...checks].reverse().find(r => r.price_ex_vat !== null && r.price_ex_vat !== undefined);
      return { hsku: h, name, url: last ? last.competitor_url : '', price: priceRow ? Number(priceRow.price_ex_vat) : null,
               ours: [...new Set(checks.flatMap(r => r.ukpos_skus || []))], last, checks };
    });
    const missing = csmData.filter(d => !d.checks.length).length;
    $('csm-sub').textContent = `Harrison Products · ${csmData.map(d => d.hsku).join(', ')}` + (missing ? ` · ${missing} with no checks` : '');

    const tests = csmData.flatMap(d => d.checks.filter(r => r.is_test));
    $('csm-test-note').style.display = tests.length ? '' : 'none';
    if (tests.length) {
      const t = tests.map(r => r.scraped_at).sort();
      $('csm-test-note').innerHTML = `<i class="ti ti-flask"></i> <strong>Includes test data:</strong> ${tests.length} made-up checks, ${csDay(t[0])} – ${csDay(t[t.length - 1])}, shown in red. The figures include them. They will be deleted later.`;
    }

    // default dates: first check → today (kept if already set)
    const firsts = csmData.filter(d => d.checks.length).map(d => csdKey(new Date(d.checks[0].scraped_at))).sort();
    const today = csdKey(new Date());
    if (!$('csm-end').value) $('csm-end').value = today;
    if (!$('csm-start').value) $('csm-start').value = firsts.length && firsts[0] < $('csm-end').value ? firsts[0] : csdAddDays($('csm-end').value, -1);
    csmGo();
  } catch (e) {
    $('csm-period').innerHTML = `<div style="padding:18px;color:var(--red)">Could not load stock history: ${csEsc(e.message)}</div>`;
  }
}

function csmGo() {
  let start = $('csm-start').value, end = $('csm-end').value;
  if (!start || !end) return;
  if (start > end) { [start, end] = [end, start]; $('csm-start').value = start; $('csm-end').value = end; }
  csmApplied = { start, end };
  csmRender();
}
function csmMarkPending() {
  const s = $('csm-start').value, e = $('csm-end').value;
  const n = s && e ? Math.round((Date.parse(e) - Date.parse(s)) / 86400000) + 1 : 0;
  ['1', '7', '30'].forEach(k => $('csm-p-' + k).classList.toggle('active', n === (k === '1' ? 2 : Number(k))));
}
function csmPreset(n) {
  const end = $('csm-end').value || csdKey(new Date());
  $('csm-end').value = end;
  $('csm-start').value = csdAddDays(end, n === 1 ? -1 : -(n - 1));
  csmMarkPending();
}
function csmSetMode(m) { csmMode = m; csmRenderTable(); }

function csmPeriods() {
  if (!csmApplied) return [];
  return csmData.map(d => ({ d, p: csdPeriodFor(d.checks, csmApplied.start, csmApplied.end, d.price) }));
}

function csmRender() {
  csmMarkPending();
  const list = csmPeriods();
  if (!list.length) return;
  // Totals for the period
  const sum = f => list.reduce((a, x) => a + (f(x) || 0), 0);
  const withSales = list.filter(x => x.p.daily !== null);
  const inNow = csmData.filter(d => d.last && d.last.stock_status === 'in_stock').length;
  const oosNow = csmData.filter(d => d.last && d.last.stock_status === 'out_of_stock').length;
  const endStock = sum(x => x.p.endRow ? csdLvl(x.p.endRow) : 0);
  const daily = sum(x => x.p.daily);
  const value = sum(x => x.p.daily !== null && x.d.price !== null ? x.p.daily * x.d.price : 0);
  const restock = sum(x => x.p.readings >= 2 ? x.p.restock : 0);
  const sold = sum(x => x.p.readings >= 2 ? x.p.sold : 0);
  const soldVal = sum(x => x.p.soldValue || 0);
  const withRestock = list.filter(x => x.p.restock > 0).length;
  const metric = (label, v, sub) => `<div class="metric" style="background:var(--surface);border-color:var(--border)"><span class="ml" style="color:var(--t2)">${label}</span><span class="mv">${v}</span><span class="ms" style="color:var(--t2)">${sub || '&nbsp;'}</span></div>`;
  $('csm-metrics').style.gridTemplateColumns = 'repeat(7,minmax(0,1fr))';
  $('csm-metrics').innerHTML = [
    metric('Status now', `${inNow} <span style="font-size:13px;font-weight:400;color:var(--t2)">in</span> · <span style="color:var(--red)">${oosNow}</span> <span style="font-size:13px;font-weight:400;color:var(--t2)">out</span>`, `of ${csmData.length} codes`),
    metric('Stock on end date', endStock.toLocaleString('en-GB'), `total · ${csDay(csmApplied.end)}`),
    metric('Units sold (min)', sold.toLocaleString('en-GB'), 'in these dates'),
    metric('Value sold (min)', csMoney0(soldVal), withRestock ? `ex VAT · <span style="background:lightgreen;padding:1px 4px;border-radius:3px;white-space:nowrap">${withRestock} incl. restock</span>` : 'ex VAT, at their prices'),
    metric('Est daily sales', withSales.length ? csUnits0(daily) : '—', `units/day · ${withSales.length} of ${list.length} codes`),
    metric('Est daily sales value', withSales.length ? csMoney0(value) : '—', 'at their prices, ex VAT'),
    metric('Inferred restock (min)', restock ? '+' + restock.toLocaleString('en-GB') : '0', 'in these dates'),
  ].join('');
  csmDrawChart(list);
  csmRenderTable();
}

function csmDrawChart(list) {
  if (csmChart) { csmChart.destroy(); csmChart = null; }
  const days = list[0].p.days;
  const datasets = list.map((x, i) => {
    const col = CSM_COLOURS[i % CSM_COLOURS.length];
    const cells = x.p.cells;
    return {
      label: x.d.hsku, data: cells.map(r => r ? csdLvl(r) : null), borderColor: col, backgroundColor: col,
      tension: 0, spanGaps: true, pointRadius: 3, borderWidth: 2,
      pointBackgroundColor: cells.map(r => r && r.is_test ? '#fff' : col),
      pointBorderColor: cells.map(r => r && (r.is_test || r.stock_status === 'out_of_stock') ? '#A32D2D' : col),
      pointBorderWidth: cells.map(r => r && r.is_test ? 2 : 1),
      segment: { borderDash: c => (cells[c.p0DataIndex]?.is_test || cells[c.p1DataIndex]?.is_test) ? [4, 3] : undefined },
      _cells: cells, _name: x.d.name,
    };
  });
  const checked = list.reduce((a, x) => a + x.p.readings, 0);
  $('csm-chart-note').textContent = `${checked} checks · ${csDay(csmApplied.start)} – ${csDay(csmApplied.end)} · one point per day (that day's last check) · test data dashed with red rings`;
  csmChart = new Chart($('csm-chart'), {
    type: 'line',
    data: { labels: days.map(d => csDayTxt(d + 'T12:00:00Z')), datasets },
    options: {
      responsive: true, maintainAspectRatio: false, interaction: { mode: 'nearest', intersect: false },
      plugins: {
        legend: { display: true, position: 'bottom', labels: { boxWidth: 10, font: { size: 10 } } },
        tooltip: { callbacks: {
          title: it => it.length ? csdNice(days[it[0].dataIndex]) : '',
          label: c => { const r = c.dataset._cells[c.dataIndex]; return `${c.dataset.label}: ${r && r.is_test ? 'TEST DATA · ' : ''}${r && r.stock_status === 'out_of_stock' ? 'out of stock' : Number(c.parsed.y).toLocaleString('en-GB')}`; },
        } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { color: '#6b6a64', font: { size: 9 }, maxRotation: 0, autoSkip: true, maxTicksLimit: 10 } },
        y: { beginAtZero: true, grid: { color: 'rgba(0,0,0,.05)' }, ticks: { color: '#6b6a64', font: { size: 9 }, precision: 0 } },
      },
    },
  });
}

function csmRenderTable() {
  $('csm-v-ends').classList.toggle('active', csmMode === 'ends');
  $('csm-v-all').classList.toggle('active', csmMode === 'all');
  const list = csmPeriods();
  if (!list.length) return;
  const days = list[0].p.days;
  const two = csmMode === 'all';
  const rs = two ? ' rowspan="2" style="vertical-align:bottom"' : '';
  const ctr = 'text-align:center;white-space:nowrap';
  const lead = ['Their code', 'Name', 'Price (ex VAT)', 'Status now'];
  const tail = ['Change', 'Units sold (min)', 'Value sold (min, ex VAT)', 'Inferred restock (min)', 'Est daily sales', 'Est daily sales value', 'Published due in period'];
  const lvlHeads = two ? days.map((d, i) => `<span title="${csdNice(d)}">${i + 1}</span>`)
    : [`<span title="${csdNice(csmApplied.start)}">Start</span>`, `<span title="${csdNice(csmApplied.end)}">End</span>`];
  const head = two
    ? `<tr>${lead.map(h => `<th${rs}>${h}</th>`).join('')}<th colspan="${days.length}" style="${ctr};border-bottom:1px solid var(--border)">Day</th>${tail.map(h => `<th${rs}>${h}</th>`).join('')}</tr>
       <tr>${lvlHeads.map(h => `<th class="th-tight" style="${ctr}">${h}</th>`).join('')}</tr>`
    : `<tr>${lead.map(h => `<th>${h}</th>`).join('')}${lvlHeads.map(h => `<th>${h}</th>`).join('')}${tail.map(h => `<th>${h}</th>`).join('')}</tr>`;

  const tot = { lv: lvlHeads.map(() => 0), lvAny: lvlHeads.map(() => false), change: 0, sold: 0, soldValue: 0, restock: 0, daily: 0, value: 0, any: false };
  const body = list.map(({ d, p }) => {
    const cells = two ? p.cells : [p.startRow, p.endRow];
    cells.forEach((r, i) => { if (r) { tot.lv[i] += csdLvl(r); tot.lvAny[i] = true; } });
    const change = p.startRow && p.endRow ? csdLvl(p.endRow) - csdLvl(p.startRow) : null;
    if (change !== null) tot.change += change;
    if (p.readings >= 2) { tot.sold += p.sold; tot.restock += p.restock; }
    if (p.soldValue !== null) tot.soldValue += p.soldValue;
    if (p.daily !== null) { tot.daily += p.daily; tot.any = true; if (d.price !== null) tot.value += p.daily * d.price; }
    const code = `<a href="#harrison/${encodeURIComponent(d.hsku)}" onclick="event.preventDefault();go('csdetail',{hsku:${csEsc(JSON.stringify(d.hsku))}})">${csEsc(d.hsku)}</a>`;
    const name = `<span title="${csEsc(d.name)}">${csEsc(d.name.length > 42 ? d.name.slice(0, 40) + '…' : d.name)}</span>`;
    return `<tr><td>${code}</td><td>${name}</td><td>${csMoney(d.price)}</td><td>${d.last ? csdStatus(d.last.stock_status) : '—'}</td>
      ${cells.map((r, i) => `<td${two ? ' style="text-align:center"' : ''}>${csdCell(r, two ? p.rises[i] : 0, two ? csdDayTip(p, i) : csdEndTip(p, i))}</td>`).join('')}
      <td>${change === null ? '—' : `<span style="color:${change < 0 ? 'var(--red)' : change > 0 ? 'var(--grn)' : 'var(--t3)'}">${change > 0 ? '+' : ''}${change.toLocaleString('en-GB')}</span>`}</td>
      <td>${p.readings >= 2 ? p.sold.toLocaleString('en-GB') : '—'}</td>
      <td>${csdValueSold(p)}</td>
      <td>${p.readings >= 2 ? (p.restock ? '<span style="background:lightgreen;font-weight:600;padding:3px;">+' + p.restock.toLocaleString('en-GB') + '</span>' : '0') : '—'}</td>
      <td>${p.daily === null ? '—' : csUnits0(p.daily)}</td>
      <td>${p.daily === null || d.price === null ? '—' : csMoney0(p.daily * d.price)}</td>
      <td>${p.dues.length ? p.dues.map(x => csEsc(x)).join('<br>') : '—'}</td></tr>`;
  }).join('');
  const totRow = list.length > 1 ? `<tr style="font-weight:600;border-top:2px solid var(--border)"><td colspan="4">Total (${list.length} codes)</td>
      ${tot.lv.map((v, i) => `<td${two ? ' style="text-align:center"' : ''}>${tot.lvAny[i] ? v.toLocaleString('en-GB') : '—'}</td>`).join('')}
      <td>${tot.change > 0 ? '+' : ''}${tot.change.toLocaleString('en-GB')}</td><td>${tot.sold.toLocaleString('en-GB')}</td><td>${csMoney0(tot.soldValue)}</td>
      <td>${tot.restock ? '<span style="background:lightgreen;padding:3px;">+' + tot.restock.toLocaleString('en-GB') + '</span>' : '0'}</td><td>${tot.any ? csUnits0(tot.daily) : '—'}</td>
      <td>${tot.any ? csMoney0(tot.value) : '—'}</td><td></td></tr>` : '';
  $('csm-period').innerHTML = `<table><thead>${head}</thead><tbody>${body}${totRow}</tbody></table>`;
  const tests = list.reduce((a, x) => a + x.p.tests, 0), readings = list.reduce((a, x) => a + x.p.readings, 0);
  $('csm-period-note').innerHTML = `${csdNice(csmApplied.start)} → ${csdNice(csmApplied.end)} (${days.length} days, Day 1 = ${csdNice(csmApplied.start)}). ` +
    `Each day shows that day's last check; — = not checked that day; 0 in red = out of stock; <span style="background:lightgreen;font-weight:600;padding:3px;">green background</span> = likely restock (higher than the check before). Totals add up the codes that have a figure. ` +
    `Units sold, value sold and inferred restock are minimums (a rise like 40 → 70 is a restock of at least 30). Value sold adds up every fall between checks at Harrison's price at the time, so a restock doesn't cancel out sales; <span style="background:lightgreen;padding:1px 4px;border-radius:3px">incl. restock</span> marks a code whose stock went up in these dates (hover for details).` +
    (tests ? ` <strong style="color:var(--red)">${tests} of the ${readings} readings in these dates are test data (red).</strong>` : '');
}

function csmExport() {
  const list = csmPeriods();
  if (!list.length) return;
  const two = csmMode === 'all';
  const days = list[0].p.days;
  const val = r => !r ? '' : csdLvl(r);
  const lvlHead = two ? days.map((d, i) => `Day ${i + 1} (${d})`) : [`Start (${csmApplied.start})`, `End (${csmApplied.end})`];
  const head = ['Their code', 'Name', 'Our SKU', 'Price ex VAT', 'Status now', ...lvlHead, 'Change', 'Units sold (min)', 'Inferred restock (min)',
    'Est daily sales (units)', 'Est daily sales value (ex VAT)', 'Published due in period', 'Test readings in period', 'URL'];
  head.splice(head.indexOf('Inferred restock (min)'), 0, 'Value sold (min, ex VAT)', 'Includes likely restock');
  const rows = list.map(({ d, p }) => {
    const cells = two ? p.cells : [p.startRow, p.endRow];
    const change = p.startRow && p.endRow ? csdLvl(p.endRow) - csdLvl(p.startRow) : '';
    return [d.hsku, d.name, d.ours.join(' '), d.price ?? '', d.last ? d.last.stock_status.replace(/_/g, ' ') : '', ...cells.map(val), change,
      p.readings >= 2 ? p.sold : '', p.soldValue === null ? '' : p.soldValue.toFixed(2), p.readings >= 2 ? csdRestockFlag(p) : '',
      p.readings >= 2 ? p.restock : '', p.daily === null ? '' : p.daily.toFixed(1),
      p.daily === null || d.price === null ? '' : (p.daily * d.price).toFixed(2), p.dues.join('; '),
      p.tests ? `${p.tests} of ${p.readings} (test data)` : 0, d.url];
  });
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const blob = new Blob(['﻿' + [head, ...rows].map(r => r.map(q).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `harrison-${list.length}-skus-${csmApplied.start}-to-${csmApplied.end}-${two ? 'all-days' : 'start-end'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}


/* ════════════════════════════════════════
   SORT ANY TABLE — click a column heading to sort by it, click again to reverse.
   Applies to every table whose heading has no sort handler of its own (All SKUs and
   Needs Review keep theirs). Works on what's shown: numbers (£, %, +, commas ignored),
   dates like "18th Nov", then text. Blank / "—" always go last. Group headings that span
   several columns (e.g. "Day") and rows that span columns (e.g. Total) aren't sorted.
   A cell can set data-sort="…" to give its own sort value.
════════════════════════════════════════ */
const TS_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function tsValue(td) {
  if (!td) return null;
  const raw = (td.dataset.sort ?? td.textContent).replace(/\s+/g, ' ').trim();
  if (!raw || raw === '—' || raw === '-' || raw === '–') return null;
  const d = raw.match(/^(\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]{3})[a-z]*\.?(?: (\d{4}))?(?:,? (\d{1,2}):(\d{2}))?/);
  if (d && TS_MONTHS[d[2].toLowerCase()] !== undefined) {
    return Date.UTC(d[3] ? +d[3] : new Date().getFullYear(), TS_MONTHS[d[2].toLowerCase()], +d[1], d[4] ? +d[4] : 0, d[5] ? +d[5] : 0);
  }
  const n = raw.replace(/[−–]/g, '-').match(/^(?:≥\s*)?([+-])?\s*£?\s*(-?[\d,]*\.?\d+)/);
  if (n) { const v = parseFloat(n[2].replace(/,/g, '')); if (!isNaN(v)) return n[1] === '-' ? -v : v; }
  return raw.toLowerCase();
}
function tsColumnIndex(th) {
  const table = th.closest('table');
  const head = th.closest('thead') ? [...th.closest('thead').rows] : [th.parentElement];
  const grid = [];
  for (let ri = 0; ri < head.length; ri++) {
    let col = 0;
    for (const cell of head[ri].cells) {
      grid[ri] = grid[ri] || [];
      while (grid[ri][col]) col++;
      for (let i = 0; i < cell.rowSpan; i++) for (let j = 0; j < cell.colSpan; j++) {
        grid[ri + i] = grid[ri + i] || [];
        grid[ri + i][col + j] = cell;
      }
      if (cell === th) return cell.colSpan === 1 ? col : -1;
      col += cell.colSpan;
    }
  }
  return -1;
}
function tsCellAt(tr, idx) {
  let col = 0;
  for (const c of tr.cells) { if (col === idx) return c; col += c.colSpan; if (col > idx) return null; }
  return null;
}
// Sort one table by a heading (desc = largest first), marking the heading ↑/↓.
function tsSort(table, th, desc) {
  const idx = tsColumnIndex(th);
  if (idx < 0 || !table.tBodies.length) return false;
  table.querySelectorAll('th.sort-asc, th.sort-desc').forEach(x => x.classList.remove('sort-asc', 'sort-desc'));
  th.classList.add(desc ? 'sort-desc' : 'sort-asc');
  const body = table.tBodies[0];
  const all = [...body.rows];
  const headRows = all.filter(tr => tr.querySelector('th'));               // header rows kept in tbody stay on top
  const fixed = all.filter(tr => !headRows.includes(tr) && [...tr.cells].some(c => c.colSpan > 1)); // totals / notes stay at the bottom
  const rows = all.filter(tr => !headRows.includes(tr) && !fixed.includes(tr));
  const keyed = rows.map((tr, i) => ({ tr, i, v: tsValue(tsCellAt(tr, idx)) }));
  keyed.sort((a, b) => {
    if (a.v === null && b.v === null) return a.i - b.i;
    if (a.v === null) return 1;
    if (b.v === null) return -1;
    let r;
    if (typeof a.v === 'number' && typeof b.v === 'number') r = a.v - b.v;
    else if (typeof a.v === 'number') r = -1;
    else if (typeof b.v === 'number') r = 1;
    else r = a.v.localeCompare(b.v, 'en-GB', { numeric: true });
    return (desc ? -r : r) || a.i - b.i;
  });
  headRows.forEach(tr => body.appendChild(tr));
  keyed.forEach(k => body.appendChild(k.tr));
  fixed.forEach(tr => body.appendChild(tr));
  table.dispatchEvent(new CustomEvent('tablesorted', { bubbles: true }));
  return true;
}
// The chosen sort is remembered per table (by the id of the box holding it) and put back
// whenever that table is drawn again — Refresh, Go, tab switch, or reopening the app.
const tsHome = table => table.closest('[id]');
const tsLabel = th => th.textContent.replace(/\s+/g, ' ').trim();
function tsSave(table, th, desc) {
  const home = tsHome(table);
  if (!home) return;
  try { localStorage.setItem('pw_sort_' + home.id, JSON.stringify({ label: tsLabel(th), idx: tsColumnIndex(th), desc })); } catch (e) {}
}
function tsReapply(table) {
  const home = table && tsHome(table);
  if (!home || !table.tBodies.length) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem('pw_sort_' + home.id) || 'null'); } catch (e) {}
  if (!saved) return;
  const ths = [...table.querySelectorAll('thead th')].filter(t => !t.hasAttribute('onclick') && t.colSpan === 1);
  const th = ths.find(t => tsLabel(t) === saved.label && tsColumnIndex(t) === saved.idx)
          || ths.find(t => tsLabel(t) === saved.label);
  if (th) tsSort(table, th, saved.desc);
}
document.addEventListener('click', e => {
  const th = e.target.closest('th');
  if (!th || th.hasAttribute('onclick') || th.closest('.no-sort')) return;
  if (e.target.closest('input,button,select,a')) return;
  const table = th.closest('table');
  if (!table || !table.tBodies.length) return;
  const desc = th.classList.contains('sort-asc');
  if (tsSort(table, th, desc)) tsSave(table, th, desc);
});


/* Wrap each table heading's content in <span class="th-w"> so long headings wrap (styles.css
   caps the span's width) without narrowing the column. Runs for every table, including ones
   drawn later. Group headings (colspan, e.g. "Day") are left as they are. */
function thWrapAll(root) {
  (root.querySelectorAll ? root : document).querySelectorAll('th:not([data-w]):not([colspan])').forEach(th => {
    th.dataset.w = '1';
    if (th.querySelector('input,select,button')) return;
    const span = document.createElement('span');
    span.className = 'th-w';
    while (th.firstChild) span.appendChild(th.firstChild);
    th.appendChild(span);
  });
}
thWrapAll(document);
new MutationObserver(muts => {
  const tables = new Set();
  for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) {
    thWrapAll(n.tagName === 'TH' ? n.parentElement || n : n);
    if (n.tagName === 'TABLE') tables.add(n);
    else if (n.querySelectorAll) n.querySelectorAll('table').forEach(t => tables.add(t));
  }
  tables.forEach(tsReapply);                       // put back the remembered sort on a freshly drawn table
}).observe(document.body, { childList: true, subtree: true });
