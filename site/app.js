(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  // On a weak signal a request can hang forever, so give up after a minute and let the queue retry.
  const fetchWithLimit = (url, o = {}) => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 60000);
    if (o.signal) o.signal.addEventListener('abort', () => stop.abort());
    return fetch(url, { ...o, signal: stop.signal }).finally(() => clearTimeout(timer));
  };
  const db = supabase.createClient(CONFIG.url, CONFIG.key, { global: { fetch: fetchWithLimit } });
  const BUCKET = 'photos';
  const TOTAL = 100;

  let me = null;          // signed-in (anonymous) user id
  let session = null;     // { id, code, name, owner }
  let pending = null;     // what the name-and-color screen is for: 'create', 'join' or 'edit'
  let color = '';
  let channel = null;
  let retry = null;
  let current = null;     // number open in the dialog
  let collageUrl = null;
  const squares = new Map();
  const members = new Map();
  const busy = new Set();
  const tiles = [];

  const COLORS = [
    ['Tomato', '#e4572e'], ['Amber', '#f2a03d'], ['Yellow', '#f4d35e'], ['Sage', '#9cbf7a'],
    ['Green', '#3c8d5a'], ['Teal', '#4fb3bf'], ['Sky', '#7db4e6'], ['Blue', '#3d5a98'],
    ['Purple', '#8e6bbf'], ['Pink', '#eb9dbb'], ['Berry', '#b23a62'], ['Brown', '#8a6552'],
    ['Lime', '#c3d63c'], ['Mint', '#a5e3cb'], ['Lavender', '#c6b4ec'], ['Magenta', '#d43d9c'], ['Navy', '#1f2f57'], ['Gray', '#8b929c']
  ];

  // ---------- Small helpers ----------
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} }
  };
  const LOCALE = 'en-GB';
  // Fills in {n} and similar.
  const t = (text, v = {}) => text.replace(/\{(\w+)\}/g, (_, k) => v[k]);

  // ---------- Mixed-up letters ----------
  // Each letter gets a color and a tilt. The same text always looks the same.
  const INKS = ['#ee5558', '#e8930a', '#2f9f95', '#1b93cc'];
  const roll = seed => { let x = Math.imul(seed ^ 0x9E3779B9, 0x85EBCA6B); x ^= x >>> 13; x = Math.imul(x, 0xC2B2AE35); return ((x ^ x >>> 16) >>> 0) / 4294967296; };
  const split = (text, by) => window.Intl && Intl.Segmenter
    ? [...new Intl.Segmenter(LOCALE, { granularity: by }).segment(text)].map(s => s.segment)
    : by === 'word' ? text.split(/(\s+)/) : [...text];
  function jumble(text, inks = INKS) {
    let seed = 7, last = -1, deck = [];
    for (const c of text) seed = Math.imul(seed, 31) + c.codePointAt(0) | 0;
    return split(text, 'grapheme').map((ch, i) => {
      if (/^\s+$/.test(ch)) return { ch };
      const b = roll(seed + i * 3 + 1), c = roll(seed + i * 3 + 2);
      // Deal colors like cards: all four in random order before any comes back, never two alike in a row.
      if (!deck.length) {
        deck = [0, 1, 2, 3].sort((p, q) => roll(seed + i * 13 + p * 101) - roll(seed + i * 13 + q * 101));
        if (deck[0] === last) deck.push(deck.shift());
      }
      const ink = last = deck.shift();
      // Thai stays nearly upright so its marks can be read. Digits never flip: 6 and 9 would swap.
      const most = /[\u0E00-\u0E7F]/.test(ch) ? 7 : /[17]/.test(ch) ? 7 : /\d/.test(ch) ? 16 : 24;
      const turn = Math.round((b * 2 - 1) * most);
      return { ch, color: inks[ink], turn, lift: Math.round((c * 2 - 1) * 6) / 100 };
    });
  }
  function letter(u) {
    const l = document.createElement('span');
    l.className = 'l'; l.textContent = u.ch;
    if (u.color) l.style.color = u.color;
    l.style.transform = `translateY(${u.lift}em) rotate(${u.turn}deg)`;
    return l;
  }
  function paint(el, text) {
    el.setAttribute('aria-label', text);
    const units = jumble(text), out = [];
    let i = 0;
    for (const word of split(text, 'word')) {
      const n = split(word, 'grapheme').length, part = units.slice(i, i + n); i += n;
      if (!part.length) continue;
      if (part.every(u => !u.color)) { out.push(' '); continue; }
      const w = document.createElement('span');
      w.className = 'w'; w.append(...part.map(letter));
      out.push(w);
    }
    el.replaceChildren(...out);
  }
  // One color per number, like a keycap, avoiding the same color next to it, above or below.
  const numberInk = [], used = [0, 0, 0, 0];
  for (let n = 1; n <= TOTAL; n++) {
    const clash = k => (numberInk[n - 1] === k) * 9 + (numberInk[n - 4] === k) * 3 + (numberInk[n - 10] === k) * 3 + (numberInk[n - 5] === k) * 2 + (used[k] - Math.min(...used)) * .8 + roll(n * 11 + k);
    numberInk[n] = [0, 1, 2, 3].map(k => [clash(k), k]).sort((a, b) => a[0] - b[0])[0][1];
    used[numberInk[n]]++;
  }
  // 1 and 7 tilt less, because a leaning 1 looks like a 7.
  const digits = n => [...String(n)].map((ch, i) => ({ ch, turn: Math.round((roll(n * 5 + i) * 2 - 1) * (/[17]/.test(ch) ? 7 : 16)), lift: Math.round((roll(n * 7 + i) * 2 - 1) * 8) / 100 }));

  let toastTimer;
  function toast(text) {
    const box = $('toast');
    // An open dialog covers the page, so show the message inside it.
    (document.querySelector('dialog[open]') || document.body).append(box);
    box.textContent = text; box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.hidden = true; }, 4500);
  }
  function explain(e) {
    const code = (e && e.code) || '', msg = (e && e.message) || String(e);
    if (code === 'anonymous_provider_disabled') return 'Setup needed: turn on "Allow anonymous sign-ins" in Supabase.';
    if (code === 'over_request_rate_limit' || (e && e.status === 429)) return t('Too many people joined from this network. Wait a while and try again.');
    if (code === 'PGRST202') return 'Setup needed: run setup.sql in the Supabase SQL Editor.';
    if (/fetch|network|load failed|abort/i.test(msg)) return t("Can't reach the server. Check your connection and try again.");
    if (/row-level security/i.test(msg)) return t('This session is full. Clear some photos or delete old ones.');
    return msg;
  }
  const path = (n, key, size) => `${session.id}/${n}-${key}-${size}.jpg`;
  const photoUrl = (n, key, size) => db.storage.from(BUCKET).getPublicUrl(path(n, key, size)).data.publicUrl;
  // LINE opens links in its own browser, where people would count as someone new. This makes it use the normal one.
  const joinLink = () => `${location.origin}${location.pathname}?join=${session.code}&openExternalBrowser=1`;

  async function call(name, args) {
    const { data, error } = await db.rpc(name, args);
    if (error) throw error;
    return data;
  }
  async function signIn() {
    const { data, error } = await db.auth.getSession();
    // No signal while renewing the sign-in. Never sign in as a new person because of that.
    if (error && /retryable|fetch|network/i.test(`${error.name} ${error.message}`)) throw error;
    let user = data.session && data.session.user;
    if (!user) {
      const res = await db.auth.signInAnonymously();
      if (res.error) throw res.error;
      user = res.data.user;
    }
    me = user.id;
    await db.realtime.setAuth();
  }

  const SCREENS = ['loading', 'home', 'profile', 'board'];
  function show(id) { SCREENS.forEach(s => { $(s).hidden = s !== id; }); window.scrollTo(0, 0); }
  function setUrl(q) { if (CONFIG.demo) return; try { history.replaceState(null, '', location.pathname + q); } catch {} }
  function light(hex) {
    const [r, g, b] = [1, 3, 5].map(i => {
      const v = parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
    });
    return .2126 * r + .7152 * g + .0722 * b;
  }
  // Dark or light text, whichever reads better on a color.
  const isDark = hex => light(hex) <= .221;
  const textOn = hex => isDark(hex) ? '#ffffff' : '#2b2622';
  // Letter colors for a card: the usual ones on sand, pale ones on dark cards, deep ones on bright cards.
  const PALE = ['#ffd9d9', '#fff0a8', '#c9f7ec', '#cdeaff'],
    MID = ['#b3152c', '#7a3f00', '#0a6158', '#0b4f9e'], DEEP = ['#8a0f1f', '#5c3000', '#07443e', '#0a3570'];
  const cardInks = hex => !hex ? INKS : isDark(hex) ? PALE : light(hex) > .4 ? MID : DEEP;

  // ---------- Home ----------
  let tab = 'play', listing = 0;
  function showHome(message = '') { show('home'); openTab(message ? 'play' : tab); $('homeError').textContent = message; }
  function openTab(name) {
    tab = name;
    const past = name === 'past';
    $('playTab').setAttribute('aria-selected', !past); $('pastTab').setAttribute('aria-selected', past);
    $('codeForm').hidden = $('rules').hidden = past; $('past').hidden = !past;
    if (past) listSessions();
  }
  // Every session this person joined on this device, latest first.
  async function listSessions() {
    const turn = ++listing, note = $('pastNote'), list = $('pastList');
    if (!list.children.length) note.textContent = t('Loading…');
    let rows = [];
    try {
      // Looking at an empty list should not create a sign-in.
      const { data, error } = await db.auth.getSession();
      if (error) throw error;
      if (data.session) rows = await call('my_sessions');
    } catch (e) {
      if (turn === listing) { list.textContent = ''; note.textContent = explain(e); }
      return;
    }
    if (turn !== listing) return;
    list.textContent = '';
    note.textContent = rows.length ? '' : t('No sessions yet. The ones you join on this device show up here.');
    for (const r of rows) {
      const li = document.createElement('li'), b = document.createElement('button'), text = document.createElement('span'),
        name = document.createElement('b'), info = document.createElement('small'), found = document.createElement('em');
      b.type = 'button';
      name.textContent = r.name;
      info.textContent = [r.owner ? t('Host') : '', r.people === 1 ? t('1 person') : t('{n} people', { n: r.people }),
        new Date(r.last_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })].filter(Boolean).join(' · ');
      found.textContent = `${r.found}/${TOTAL}`;
      text.append(name, info); b.append(text, found);
      b.addEventListener('click', async () => {
        for (const x of list.querySelectorAll('button')) x.disabled = true;
        await join(r.code);
        for (const x of list.querySelectorAll('button')) x.disabled = false;
      });
      li.append(b); list.append(li);
    }
  }
  const PROBLEMS = {
    username: t('Enter your name.'),
    long: t('Names can have up to 3 letters.'),
    color: t('Someone just took that color. Pick another one.'),
    full: t('This session is full. Every color is taken.'),
    taken: t('Someone in this session already has that name. Try another one.'),
    removed: t('The host removed you from this session.'),
    not_found: t('No session has that code. Check it and try again.'),
    too_many: t('Too many tries. Wait an hour and try again.')
  };
  async function join(code) {
    code = code.trim().toUpperCase();
    if (code.length !== 6) { showHome(t('Enter the 6-character code.')); $('code').focus(); return; }
    $('joinBtn').disabled = true;
    try {
      await signIn();
      const res = await call('join_session', { p_code: code });
      if (res.error) {
        if (res.error === 'not_found' || res.error === 'removed') store.del('n100.code');
        return showHome(PROBLEMS[res.error] || t('Something went wrong. Try again.'));
      }
      session = res;
      if (res.username) { store.set('n100.code', res.code); await openBoard(); }
      else { await loadMembers(); openProfile('join'); }
    } catch (e) {
      session = null;
      if (noSignal(e) && await openSaved(code)) return;
      showHome(explain(e));
    } finally { $('joinBtn').disabled = false; }
  }

  // ---------- QR scanner ----------
  let stream = null, scanTurn = 0, readerJs;
  const loadReader = () => window.jsQR ? Promise.resolve() : readerJs || (readerJs = new Promise((done, fail) => {
    const js = document.createElement('script'); js.src = 'vendor/jsqr.js'; js.onload = done;
    js.onerror = () => { readerJs = null; js.remove(); fail(new Error('network')); };
    document.head.append(js);
  }));
  // Only a session code is ever taken from a QR code. Its link is never opened.
  function codeIn(text) {
    let code = text.trim();
    try { code = new URL(code).searchParams.get('join') || ''; } catch {}
    code = code.toUpperCase();
    return /^[A-Z0-9]{6}$/.test(code) ? code : '';
  }
  function stopScan() {
    scanTurn++;
    if (stream) stream.getTracks().forEach(x => x.stop());
    stream = null; $('scVideo').srcObject = null;
  }
  async function scan() {
    stopScan();
    const turn = scanTurn, video = $('scVideo'), note = $('scNote'), over = () => turn !== scanTurn;
    note.textContent = t('Starting the camera…');
    $('homeError').textContent = '';
    if (!$('scanDlg').open) $('scanDlg').showModal();
    try {
      const media = navigator.mediaDevices;
      if (!CONFIG.camera && !(media && media.getUserMedia)) throw new DOMException('', 'NotSupportedError');
      const [cam] = await Promise.all([
        (CONFIG.camera ? CONFIG.camera() : media.getUserMedia({ audio: false, video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } } }))
          .then(cam => { if (over()) cam.getTracks().forEach(x => x.stop()); else stream = cam; return cam; }),
        loadReader()]);
      if (over()) return;
      video.srcObject = cam;
      await video.play();
    } catch (e) {
      if (over()) return;
      stopScan();
      note.textContent = e.name === 'NotAllowedError' ? t('Camera access is off. Allow it in your browser settings, or type the code.')
        : /^(NotFound|Overconstrained)Error$/.test(e.name) ? t('No camera found. Type the code instead.')
        : e.message === 'network' ? explain(e)
        : t("The camera can't open here. Use your phone's camera app, or type the code.");
      return;
    }
    if (over()) return;
    const hint = t('Point at the QR code on the Invite screen.');
    note.textContent = hint;
    const c = document.createElement('canvas'), x = c.getContext('2d', { willReadFrequently: true });
    let wrongAt = 0;
    const look = () => {
      if (over()) return;
      const w = video.videoWidth, h = video.videoHeight, side = Math.min(w, h);
      if (side && video.readyState >= 2) {
        // Reads the same centered square that is on screen.
        c.width = c.height = Math.min(side, 560);
        x.drawImage(video, (w - side) / 2, (h - side) / 2, side, side, 0, 0, c.width, c.height);
        const hit = jsQR(x.getImageData(0, 0, c.width, c.height).data, c.width, c.height, { inversionAttempts: 'dontInvert' });
        const code = hit && hit.data ? codeIn(hit.data) : '';
        if (code) {
          $('scanDlg').close(); stopScan();
          $('code').value = code; join(code);
          return;
        }
        if (hit && hit.data) { wrongAt = Date.now(); note.textContent = t("That QR code isn't a session invite."); }
        else if (wrongAt && Date.now() - wrongAt > 2500) { wrongAt = 0; note.textContent = hint; }
      }
      setTimeout(look, 150);
    };
    look();
  }

  // ---------- Name and color ----------
  const NAME_MAX = 3;
  const shorten = name => split(name.trim(), 'grapheme').slice(0, NAME_MAX).join('');
  const takenColors = () => new Set([...members.values()].filter(m => m.user_id !== me && !m.removed).map(m => m.color));
  // Crosses out colors that others have and moves off one that was just taken.
  function drawColors() {
    const gone = takenColors();
    for (const b of $('colors').children) b.disabled = gone.has(b.dataset.hex);
    if (gone.has(color)) { const free = COLORS.find(c => !gone.has(c[1])); pickColor(free ? free[1] : ''); }
    return gone.size < COLORS.length;
  }
  function pickColor(hex) {
    color = hex;
    for (const b of $('colors').children) {
      const on = b.dataset.hex === hex;
      b.setAttribute('aria-checked', on); b.tabIndex = on ? 0 : -1;
    }
  }
  function openProfile(why) {
    pending = why;
    const mine = why === 'edit' && members.get(me);
    paint($('pfTitle'), { create: t('New session'), join: why === 'join' ? session.name : '', edit: t('You') }[why]);
    $('pfSession').hidden = why !== 'create';
    $('pfGo').textContent = { create: t('Create session'), join: t('Enter session'), edit: t('Save') }[why];
    $('username').value = shorten(mine ? mine.username : store.get('n100.name') || '');
    $('pfError').textContent = '';
    pickColor((mine && mine.color) || COLORS[0][1]);
    if (!drawColors()) $('pfError').textContent = PROBLEMS.full;
    show('profile');
    (why === 'create' ? $('sessionName') : $('username')).focus();
  }
  async function saveProfile() {
    const name = shorten($('username').value);
    $('username').value = name;
    if (!color) { $('pfError').textContent = PROBLEMS.full; return; }
    if (!name) { $('pfError').textContent = PROBLEMS.username; $('username').focus(); return; }
    $('pfGo').disabled = true; $('pfError').textContent = '';
    try {
      await signIn();
      if (pending === 'create') {
        const res = await call('create_session', { p_name: $('sessionName').value });
        if (res.error) { $('pfError').textContent = PROBLEMS[res.error]; return; }
        session = res;
      }
      const row = await call('set_profile', { p_session: session.id, p_username: name, p_color: color });
      if (row.error) {
        if (row.error === 'color') { await loadMembers(); drawColors(); } else $('username').select();
        // The session exists now, so trying again must not create another one.
        if (pending === 'create') { pending = 'join'; $('pfSession').hidden = true; }
        $('pfError').textContent = PROBLEMS[row.error] || t('Something went wrong. Try again.');
        return;
      }
      store.set('n100.name', name); store.set('n100.code', session.code);
      if (pending === 'edit') { applyMember(row); show('board'); }
      else {
        const created = pending === 'create';
        await openBoard();
        if (created) {
          openShare();
          if (!store.get('n100.hint')) $('shareDlg').addEventListener('close', () => {
            store.set('n100.hint', '1'); toast('Tip: hold the title to rename it.');
          }, { once: true });
        }
      }
    } catch (e) {
      // The session may already exist, so a second try must not create another one.
      if (pending === 'create' && session) { pending = 'join'; $('pfSession').hidden = true; }
      if ($('profile').hidden) { closeChannel(); session = null; showHome(explain(e)); }
      else $('pfError').textContent = explain(e);
    } finally { $('pfGo').disabled = false; }
  }
  function profileBack() {
    if (pending === 'edit') return show('board');
    session = null; showHome();
  }

  // ---------- Board ----------
  function buildGrid() {
    for (let n = 1; n <= TOTAL; n++) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'sq';
      const s = document.createElement('span');
      s.className = 'n'; s.style.color = INKS[numberInk[n]]; s.append(...digits(n).map(letter));
      b.append(s);
      pressable(b, n);
      tiles[n] = b;
      $('grid').append(b);
    }
  }
  // Mouse: hover shows the card. Touch: hold shows it until you let go. Click or tap opens the menu.
  const isTouch = e => e.pointerType !== 'mouse' || CONFIG.touch;
  function pressable(b, n) {
    let timer, x, y, touch = false, held = false;
    const stop = () => { clearTimeout(timer); hidePeek(); };
    b.addEventListener('pointerenter', e => {
      if (!isTouch(e)) timer = setTimeout(() => showPeek(n, false), 60);
    });
    b.addEventListener('pointerdown', e => {
      touch = isTouch(e); held = false;
      if (e.button || !touch) return;
      x = e.clientX; y = e.clientY; clearTimeout(timer);
      timer = setTimeout(() => { held = showPeek(n, true); }, 280);
    });
    b.addEventListener('pointermove', e => {
      if (touch && !held && Math.hypot(e.clientX - x, e.clientY - y) > 10) clearTimeout(timer);
    });
    b.addEventListener('pointerup', () => { if (touch) stop(); });
    b.addEventListener('pointercancel', stop);
    b.addEventListener('pointerleave', stop);
    // Keep the page still while a card is being held open.
    b.addEventListener('touchmove', e => { if (held && !$('peek').hidden) e.preventDefault(); }, { passive: false });
    b.addEventListener('contextmenu', e => { if (touch) e.preventDefault(); });
    b.addEventListener('click', () => {
      stop();
      if (held) { held = false; return; }   // letting go of a held card is not a tap
      openView(n);
    });
  }
  let peekTimer;
  function showPeek(n, hold) {
    const p = $('peek');
    if (!shown(n) || document.querySelector('dialog[open]')) return false;
    p.classList.toggle('held', hold);
    p.hidden = false;
    fillCard(p, n, hold);
    if (!hold) {
      const r = tiles[n].getBoundingClientRect(), w = p.offsetWidth, h = p.offsetHeight;
      const fit = (v, size, max) => Math.max(8, Math.min(max - size - 8, v));
      p.style.left = fit(r.left + r.width / 2 - w / 2, w, document.documentElement.clientWidth) + 'px';
      p.style.top = fit(r.top + r.height / 2 - h / 2, h, window.innerHeight) + 'px';
      // Load the sharp version only if the mouse stays, to save data.
      clearTimeout(peekTimer);
      peekTimer = setTimeout(() => { if (!p.hidden) fillCard(p, n, true); }, 300);
    }
    return true;
  }
  function hidePeek() { clearTimeout(peekTimer); $('peek').hidden = true; }
  // Colors a card and writes its number and name, shrinking long names to fit.
  const when = d => new Date(d).toLocaleString(LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '');
  function dressCard(root, n, name, hex, note) {
    const box = root.querySelector('.cIn'), label = root.querySelector('.cName');
    box.style.setProperty('--c', hex || '#ece2d4');
    box.style.setProperty('--on', hex ? textOn(hex) : '#2b2622');
    const inks = cardInks(hex);
    root.querySelector('.cNum').replaceChildren(...digits(n).map((u, i) => letter({ ...u, color: inks[(numberInk[n] + i) % 4] })));
    label.replaceChildren(...jumble(name, inks).map(u => u.color ? letter(u) : u.ch));
    root.querySelector('.cTime').textContent = note || '';
    // Measure the letters upright, because tilted ones stick out and make a short name look too long.
    let k = 1;
    label.classList.add('flat'); label.style.setProperty('--fit', k);
    const row = label.parentElement, room = row.clientWidth - root.querySelector('.cNum').offsetWidth - row.clientWidth * .08;
    while (k > .28 && label.offsetWidth > room) label.style.setProperty('--fit', k -= .05);
    label.classList.remove('flat');
  }
  const author = sq => members.get(sq.user_id) || { username: sq.username, color: '' };
  const finder = sq => members.get(sq.found_by) || { username: sq.found_name || sq.username, color: '' };
  const foundAt = sq => sq.found_at || sq.updated_at;
  // What to show for a number: a photo waiting on this phone, else the one on the board.
  function shown(n) {
    const mine = session && queue.get(`${session.id}:${n}`);
    if (mine) return { key: mine.key, thumb: mine.thumbUrl, full: mine.fullUrl, who: members.get(me) || { username: '', color: '' },
      note: busy.has(n) ? t('Uploading') : t('Waiting') };
    const sq = squares.get(n);
    if (!sq || !sq.photo_key) return null;
    const note = when(foundAt(sq));
    return { key: sq.photo_key, thumb: photoUrl(n, sq.photo_key, 'thumb'), full: photoUrl(n, sq.photo_key, 'full'), who: author(sq),
      note: sq.found_by && sq.found_by !== sq.user_id ? `${t('First found by {name}', { name: finder(sq).username })} - ${note}` : note };
  }
  function fillCard(root, n, sharp) {
    const p = shown(n), pic = root.querySelector('.cPic'), img = pic.querySelector('img');
    dressCard(root, n, p ? p.who.username : '', p && p.who.color, p && p.note);
    pic.style.backgroundImage = p ? `url("${p.thumb}")` : '';
    pic.querySelector('span').hidden = !!p;
    img.hidden = !p || !sharp;
    if (img.hidden) { img.removeAttribute('src'); return; }
    if (img.getAttribute('src') !== p.full) { img.removeAttribute('src'); img.src = p.full; }
    img.alt = `${n}, ${p.who.username}`;
  }
  function drawTile(n) {
    const b = tiles[n], p = shown(n), waiting = !!session && queue.has(`${session.id}:${n}`);
    b.classList.toggle('busy', busy.has(n));
    b.classList.toggle('wait', waiting && !busy.has(n));
    b.style.setProperty('--busy', JSON.stringify(busy.has(n) ? t('Uploading') : t('Waiting')));
    b.classList.toggle('has', !!p);
    b.setAttribute('aria-label', p ? `${n}, ${p.who.username}` : `${n}, ${t('No photo yet')}`);
    let img = b.querySelector('img');
    if (!p) { if (img) img.remove(); return; }
    if (!img) { img = new Image(); img.crossOrigin = 'anonymous'; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; b.prepend(img); }
    if (img.getAttribute('src') !== p.thumb) { img.dataset.key = p.key; img.src = p.thumb; }
  }
  const found = () => [...squares.values()].filter(q => q.photo_key);
  let lastCount = 0, ready = false;
  function drawCount() {
    const c = found().length;
    $('count').textContent = t('{n} of 100 found', { n: c });
    $('showMissing').textContent = t('Missing {n}', { n: TOTAL - c });
    if (ready && lastCount < TOTAL && c === TOTAL) celebrate();
    lastCount = c;
  }
  function filter(missing) {
    $('grid').classList.toggle('missing', missing);
    $('showAll').setAttribute('aria-pressed', !missing); $('showMissing').setAttribute('aria-pressed', missing);
  }
  // How many numbers each person found first.
  function tally() {
    const n = new Map();
    for (const q of found()) { const id = q.found_by || q.user_id; n.set(id, (n.get(id) || 0) + 1); }
    return n;
  }
  // People in the session, plus removed ones who still have finds when `all` is set.
  const ranked = all => { const n = tally(); return [...members.values()].map(m => ({ m, n: n.get(m.user_id) || 0 }))
    .filter(({ m, n }) => !m.removed || (all && n)).sort((a, b) => b.n - a.n); };
  let newsTimer;
  function news(row) {
    const old = squares.get(row.number);
    if (!row.photo_key || row.user_id === me || (old && old.photo_key === row.photo_key)) return;
    const who = author(row), box = $('news'), dot = document.createElement('i');
    dot.style.setProperty('--c', who.color || '#ece2d4');
    box.replaceChildren(dot, t(old && old.photo_key ? '{name} added a new photo for {n}' : '{name} found {n}', { name: who.username, n: row.number }));
    box.hidden = false;
    clearTimeout(newsTimer);
    newsTimer = setTimeout(() => { box.hidden = true; }, 3500);
  }
  function apply(row) {
    if (!session || row.session_id !== session.id) return;
    const old = squares.get(row.number);
    // Messages can arrive out of order. Never go back to an older photo.
    if (old && Date.parse(old.updated_at) > Date.parse(row.updated_at)) return;
    squares.set(row.number, row);
    drawTile(row.number); drawCount(); if (ready) saveBoard();
    if (current === row.number && $('viewDlg').open) drawView();
  }
  function applyMember(row) {
    if (!session || row.session_id !== session.id) return;
    if (row.username) members.set(row.user_id, row); else if (!members.delete(row.user_id)) return;
    for (const sq of squares.values()) if (sq.user_id === row.user_id) drawTile(sq.number);
    if ($('viewDlg').open) drawView();
    if (!$('profile').hidden) drawColors();
    drawPlayers();
  }
  function applySession(row) {
    if (!session || row.id !== session.id) return;
    const wasLocked = session.locked;
    session.name = row.name; session.locked = !!row.locked;
    $('lockNote').hidden = !session.locked;
    $('lockBtn').textContent = session.locked ? t('Unlock board') : t('Lock board');
    const wasOn = session.show_location;
    session.show_location = !!row.show_location;
    $('whereBtn').textContent = session.show_location ? t('Turn off locations') : t('Turn on locations');
    if (row !== session && !wasOn && session.show_location && !$('board').hidden)
      toast(t('Locations are on. New photos can show where they were taken.'));
    if ($('viewDlg').open) drawView();
    if (wasLocked && !session.locked) flush();
    if ($('title').getAttribute('aria-label') !== row.name) paint($('title'), row.name);
    if (!$('board').hidden) document.title = row.name;
  }
  async function fetchRows(table, column, id) {
    const { data, error } = await db.from(table).select('*').eq(column, id);
    if (error) throw error;
    return session && session.id === id ? data : [];
  }
  async function loadMembers() {
    members.clear();
    (await fetchRows('members', 'session_id', session.id)).forEach(applyMember);
  }
  async function loadBoard() {
    const id = session.id;
    const [s, m, q] = await Promise.all([
      fetchRows('sessions', 'id', id), fetchRows('members', 'session_id', id), fetchRows('squares', 'session_id', id)
    ]);
    s.forEach(applySession); m.forEach(applyMember); q.forEach(apply);
    saveBoard();
    return s.length > 0;
  }
  // The last board seen is kept on the phone, so it can be opened without signal.
  let saveTimer;
  function saveBoard() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (ready) keepThumbs();
      if (session) store.set('n100.board', JSON.stringify({ me, session, members: [...members.values()], squares: [...squares.values()] }));
    }, 300);
  }
  // Fetches the small photos further down the board too, so the service worker has all of them for later.
  const kept = new Set();
  async function keepThumbs() {
    if (CONFIG.demo || !navigator.serviceWorker || !navigator.serviceWorker.controller) return;
    for (const q of found()) {
      if (!session || document.hidden) return;
      if (kept.has(q.photo_key)) continue;
      try { await fetch(photoUrl(q.number, q.photo_key, 'thumb')); kept.add(q.photo_key); } catch { return; }
    }
  }
  const noSignal = e => /fetch|network|load failed|abort/i.test(`${e && e.name} ${e && e.message}`);
  async function openSaved(code) {
    let b;
    try { b = JSON.parse(store.get('n100.board')); } catch {}
    if (!b || b.session.code !== code) return false;
    me = b.me; session = b.session;
    await openBoard(b);
    return true;
  }
  async function openBoard(saved) {
    ready = false; lastCount = 0; filter(false);
    squares.clear(); members.clear(); busy.clear();
    await loadQueue();
    for (let n = 1; n <= TOTAL; n++) drawTile(n);
    drawCount();
    if (saved) { saved.members.forEach(applyMember); saved.squares.forEach(apply); }
    else await loadBoard();
    ready = true;
    $('deleteBtn').hidden = $('lockBtn').hidden = $('whereBtn').hidden = !session.owner;
    const h = $('title');
    h.classList.toggle('mine', session.owner);
    if (session.owner) { h.tabIndex = 0; h.title = 'Hold to rename'; } else { h.removeAttribute('tabindex'); h.removeAttribute('title'); }
    renaming(false);
    show('board');
    applySession(session);
    setUrl(`?join=${session.code}`);
    $('offline').hidden = !saved;
    connect();
    flush();
    if (!saved) setTimeout(keepThumbs, 2000);
  }
  async function closeChannel() {
    clearTimeout(retry);
    const old = channel; channel = null;
    if (old) await db.removeChannel(old);
  }
  function connect() {
    const ch = channel = db.channel(`board:${session.id}`, { config: { presence: { key: me } } });
    ch.on('postgres_changes',
        { event: '*', schema: 'public', table: 'squares', filter: `session_id=eq.${session.id}` },
        p => { if (p.new && p.new.number) { news(p.new); apply(p.new); } })
      .on('postgres_changes',
        { event: '*', schema: 'public', table: 'members', filter: `session_id=eq.${session.id}` },
        p => { if (p.new && p.new.user_id) applyMember(p.new); })
      .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${session.id}` },
        p => { if (p.new && p.new.id) applySession(p.new); })
      .on('presence', { event: 'sync' }, drawPlayers)
      .on('broadcast', { event: 'check' }, stillIn)
      .subscribe(status => {
        if (channel !== ch) return;
        const ok = status === 'SUBSCRIBED';
        $('offline').hidden = ok;
        if (ok) {
          ch.track({ here: true });
          loadBoard().then(there => { if (!there) stillIn(); }, () => {});   // catch up on anything missed
          flush();
        } else {
          clearTimeout(retry);
          retry = setTimeout(async () => {
            if (channel !== ch) return;
            await closeChannel();
            if (session && !channel) connect();
          }, 4000);
        }
      });
  }
  // Phones freeze a page in the background, which drops the live connection.
  // On return, load what was missed at once and open a fresh connection.
  let hiddenAt = 0, waking = false;
  async function wake(force) {
    if (!session || $('board').hidden && pending !== 'edit' || waking) return;
    waking = true;
    try {
      const catchUp = loadBoard().then(there => { if (!there) return stillIn(); }, () => {});
      if (force || !channel || channel.state !== 'joined') {
        await db.realtime.disconnect();
        await closeChannel();
        if (session) connect();
      }
      await catchUp;
      flush();
    } finally { waking = false; }
  }
  function drawPlayers() {
    const here = channel ? channel.presenceState() : {};
    const list = $('players'), now = ranked(); list.textContent = '';
    $('peopleBtn').textContent = now.length ? t('People {n}', { n: now.length }) : t('People');
    // The host also sees who was removed, to let someone back in after a mistake.
    const out = session && session.owner ? [...members.values()].filter(m => m.removed).map(m => ({ m })) : [];
    for (const { m, n } of [...now, ...out]) {
      const li = document.createElement('li'), dot = document.createElement('i'), name = document.createElement('span');
      dot.style.setProperty('--c', m.color || '#ece2d4');
      name.textContent = m.username + (m.user_id === me ? ` (${t('You')})` : '');
      li.classList.toggle('out', !!m.removed);
      const note = document.createElement('small');
      note.textContent = m.removed ? t('Removed') : t('{n} found', { n }) + (m.user_id === me || here[m.user_id] ? '' : ` · ${t('Away')}`);
      li.append(dot, name, note);
      if (session && session.owner && m.user_id !== me) {
        const b = document.createElement('button'), sure = asking === m.user_id;
        b.type = 'button'; b.classList.toggle('sure', sure);
        b.textContent = m.removed ? t('Let back in') : sure ? t('Sure?') : t('Remove');
        b.setAttribute('aria-label', `${b.textContent} ${m.username}`);
        b.addEventListener('click', () => kick(m, b));
        li.append(b);
      }
      list.append(li);
    }
  }
  // Removing takes two taps. The person's photos stay on the board.
  let asking = null, askTimer;
  async function kick(m, b) {
    clearTimeout(askTimer);
    if (!m.removed && asking !== m.user_id) {
      asking = m.user_id; drawPlayers();
      askTimer = setTimeout(() => { asking = null; drawPlayers(); }, 4000);
      return;
    }
    asking = null; b.disabled = true;
    try {
      applyMember(await call('remove_member', { p_session: session.id, p_user: m.user_id, p_removed: !m.removed }));
      if (channel) channel.send({ type: 'broadcast', event: 'check', payload: {} });
    } catch (e) { toast(explain(e)); }
    drawPlayers();
  }
  // Asks the server whether this person is still in. A message from another phone alone is never trusted.
  async function stillIn() {
    if (!session) return;
    const id = session.id, code = session.code;
    try {
      if ((await fetchRows('sessions', 'id', id)).length || !session || session.id !== id) return;
      const res = await call('join_session', { p_code: code });
      if (!session || session.id !== id || !res.error) return;
      leave(res.error === 'removed' ? PROBLEMS.removed : t('This session was deleted.'), true);
    } catch {}
  }
  async function leave(message, gone) {
    clearTimeout(saveTimer); store.del('n100.board');
    if (gone && window.caches) caches.delete('n100-photos').catch(() => {});
    if (gone && session) for (const q of [...queue.values()]) if (q.sid === session.id) dequeue(q);
    document.querySelectorAll('dialog[open]').forEach(d => d.close());
    store.del('n100.code');
    session = null; members.clear();
    setUrl(''); document.title = '100 Numbers';
    $('code').value = '';
    showHome(message);
    await closeChannel();
  }
  // Opening on release, not during the hold, lets phones show the keyboard right away.
  function holdToRename() {
    const h = $('title'); let timer, armed = false, x, y;
    const off = () => { clearTimeout(timer); armed = false; h.classList.remove('armed'); };
    h.addEventListener('pointerdown', e => {
      off();
      if (e.button || !session || !session.owner) return;
      x = e.clientX; y = e.clientY;
      timer = setTimeout(() => { armed = true; h.classList.add('armed'); }, 400);
    });
    h.addEventListener('pointermove', e => { if (Math.hypot(e.clientX - x, e.clientY - y) > 10) off(); });
    h.addEventListener('pointerup', () => { const go = armed; off(); if (go) renaming(true); });
    ['pointercancel', 'pointerleave'].forEach(t => h.addEventListener(t, off));
    h.addEventListener('contextmenu', e => { if (session && session.owner) e.preventDefault(); });
    h.addEventListener('keydown', e => { if (e.key === 'Enter' && session && session.owner) { e.preventDefault(); renaming(true); } });
  }
  async function rename() {
    const name = $('renameInput').value.trim();
    if (name && name !== session.name) {
      try { applySession(await call('rename_session', { p_session: session.id, p_name: name })); }
      catch (e) { return toast(explain(e)); }
    }
    renaming(false);
  }
  function renaming(on) {
    $('renameForm').hidden = !on; $('title').hidden = on;
    if (on) { $('renameInput').value = session.name; $('renameInput').focus(); $('renameInput').select(); }
  }

  // ---------- One photo ----------
  function drawView() {
    const sq = squares.get(current), key = sq && sq.photo_key, waiting = queue.has(`${session.id}:${current}`);
    $('uploadBtn').hidden = $('cameraBtn').hidden = session.locked;
    $('downloadBtn').hidden = !key || waiting;
    $('trashBtn').hidden = !waiting && (!key || session.locked || !(session.owner || sq.user_id === me));
    fillCard($('viewDlg'), current, true);
    // With no photo yet, the buttons sit where the photo would be, big and easy to hit.
    const empty = !shown(current), box = $('viewDlg').querySelector('.vBtns'), pic = $('viewDlg').querySelector('.cPic');
    if (empty && box.parentElement !== pic) pic.append(box);
    if (!empty && box.parentElement === pic) $('viewDlg').querySelector('.card').after(box);
    if (empty) pic.querySelector('span').hidden = !session.locked;
    drawPlace(waiting ? null : sq);
  }
  function openView(n) {
    if (busy.has(n) || $('viewDlg').open) return;
    current = n; trashAsk(false); placing = false; $('viewDlg').showModal(); $('viewDlg').scrollTop = 0; drawView();
  }
  function saveFile(blob, name) {
    if (CONFIG.demo) return toast(t('Saving works on the real site, not in this preview.'));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  async function download() {
    const n = current, sq = squares.get(n);
    if (CONFIG.demo) return saveFile();
    try {
      const r = await fetch(photoUrl(n, sq.photo_key, 'full'));
      if (!r.ok) throw new Error(t('The photo could not be downloaded.'));
      saveFile(await r.blob(), `number-${n}.jpg`);
    } catch (e) { toast(explain(e)); }
  }
  async function decode(file) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch {}
    const url = URL.createObjectURL(file);
    try { const img = new Image(); img.src = url; await img.decode(); return img; }
    catch { throw new Error(t("That photo can't be opened. Try a JPEG or PNG.")); }
    finally { URL.revokeObjectURL(url); }
  }
  function toJpeg(src, sx, sy, sw, sh, w, h, q) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, w, h);
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, sx, sy, sw, sh, 0, 0, w, h);
    return new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(new Error('Could not prepare the photo.')), 'image/jpeg', q));
  }

  // ---------- Crop ----------
  // The photo always covers a square frame. View = zoom level plus the photo point at the frame's center.
  const crop = { n: 0, src: null, z: 1, x: 0, y: 0 };
  const frameSize = () => $('frame').clientWidth;
  const cropScale = () => frameSize() / Math.min(crop.src.width, crop.src.height) * crop.z;
  function drawCrop() {
    if (!crop.src) return;
    const s = cropScale(), half = frameSize() / 2 / s, { width: w, height: h } = crop.src;
    crop.x = Math.min(w - half, Math.max(half, crop.x));
    crop.y = Math.min(h - half, Math.max(half, crop.y));
    crop.src.style.transform = `translate(${(half - crop.x) * s}px, ${(half - crop.y) * s}px) scale(${s})`;
    $('zoom').value = crop.z;
  }
  // Zoom while keeping the point under the fingers or mouse in place.
  function zoomTo(z, px = frameSize() / 2, py = frameSize() / 2) {
    const c = frameSize() / 2, before = cropScale();
    crop.z = Math.min(5, Math.max(1, z));
    const after = cropScale();
    crop.x += (px - c) / before - (px - c) / after;
    crop.y += (py - c) / before - (py - c) / after;
    drawCrop();
  }
  async function openCrop(n, file, taken) {
    let img;
    toast(t('Opening photo…'));
    try { img = await decode(file); } catch (e) { return toast(e.message); }
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    // Very large photos can crash a phone browser, so work on a smaller copy.
    const k = Math.min(1, 2600 / Math.max(w, h)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k)); c.height = Math.max(1, Math.round(h * k));
    const x = c.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
    x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
    if (img.close) img.close();
    if (!session) return;
    Object.assign(crop, { n, src: c, z: 1, x: c.width / 2, y: c.height / 2 });
    $('frame').replaceChildren(c);
    const mine = members.get(me) || { username: '', color: '' };
    $('toast').hidden = true;
    $('viewDlg').close(); $('cropDlg').showModal();
    // A photo just taken was taken here. An older one may carry its own location.
    if (session.show_location) askLocation(taken ? phoneLocation() : photoLocation(file)); else askLocation(null);
    dressCard($('cropDlg'), n, mine.username, mine.color); drawCrop();
  }
  async function saveCrop() {
    const { n, src, x, y, where } = crop;
    if (!src) return;
    const side = frameSize() / cropScale(), out = Math.round(Math.min(1080, Math.max(300, side)));
    const at = [src, x - side / 2, y - side / 2, side, side];
    $('cropSave').disabled = true;
    try {
      const full = await toJpeg(...at, out, out, .8), thumb = await toJpeg(...at, 300, 300, .78);
      $('cropDlg').close();
      await enqueue(n, full, thumb, where);
    } catch (e) { toast(explain(e)); }
    finally { $('cropSave').disabled = false; }
  }
  function wireCrop() {
    const f = $('frame'), fingers = new Map();
    const spot = e => { const r = f.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    f.addEventListener('pointerdown', e => {
      try { f.setPointerCapture(e.pointerId); } catch {}
      fingers.set(e.pointerId, spot(e));
    });
    f.addEventListener('pointermove', e => {
      const old = fingers.get(e.pointerId);
      if (!old || !crop.src) return;
      const now = spot(e), s = cropScale();
      const other = [...fingers].find(([id]) => id !== e.pointerId);
      fingers.set(e.pointerId, now);
      if (!other) { crop.x -= (now[0] - old[0]) / s; crop.y -= (now[1] - old[1]) / s; return drawCrop(); }
      const o = other[1], gap = p => Math.hypot(p[0] - o[0], p[1] - o[1]) || 1;
      crop.x -= (now[0] - old[0]) / 2 / s; crop.y -= (now[1] - old[1]) / 2 / s;
      zoomTo(crop.z * gap(now) / gap(old), (now[0] + o[0]) / 2, (now[1] + o[1]) / 2);
    });
    ['pointerup', 'pointercancel'].forEach(t => f.addEventListener(t, e => fingers.delete(e.pointerId)));
    f.addEventListener('wheel', e => { e.preventDefault(); if (crop.src) zoomTo(crop.z * Math.exp(-e.deltaY * .002), ...spot(e)); }, { passive: false });
    f.addEventListener('keydown', e => {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!step) return;
      e.preventDefault();
      crop.x += step[0] * 16 / cropScale(); crop.y += step[1] * 16 / cropScale(); drawCrop();
    });
    $('zoom').addEventListener('input', () => zoomTo(+$('zoom').value));
    $('cropSave').addEventListener('click', saveCrop);
    $('cropDlg').addEventListener('close', () => { crop.src = null; fingers.clear(); $('frame').replaceChildren(); });
    new ResizeObserver(drawCrop).observe(f);
  }
  const deleteFiles = (n, key, sid = session.id) =>
    db.storage.from(BUCKET).remove([`${sid}/${n}-${key}-full.jpg`, `${sid}/${n}-${key}-thumb.jpg`]).catch(() => {});

  // ---------- Upload queue ----------
  // Every photo is first saved on the phone (IndexedDB), then sent. It is removed only after the server has it,
  // so losing signal, refreshing or closing the page does not lose photos.
  const queue = new Map();   // 'session:number' -> { id, sid, n, key, at, full, thumb, fullUrl, thumbUrl }
  let sending = false, sendTimer;
  function disk(mode, job) {
    return new Promise((ok, no) => {
      const open = indexedDB.open('n100', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('queue', { keyPath: 'id' });
      open.onerror = () => no(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('queue', mode), r = job(tx.objectStore('queue'));
        tx.oncomplete = () => { open.result.close(); ok(r && r.result); };
        tx.onabort = tx.onerror = () => { open.result.close(); no(tx.error); };
      };
    });
  }
  function remember(item) {
    const old = queue.get(item.id);
    if (old) { URL.revokeObjectURL(old.fullUrl); URL.revokeObjectURL(old.thumbUrl); }
    const url = data => URL.createObjectURL(new Blob([data], { type: 'image/jpeg' }));
    queue.set(item.id, { ...item, fullUrl: url(item.full), thumbUrl: url(item.thumb) });
  }
  async function loadQueue() {
    try { for (const item of await disk('readonly', q => q.getAll())) if (!queue.has(item.id)) remember(item); } catch {}
  }
  async function enqueue(n, fullBlob, thumbBlob, where) {
    const item = {
      id: `${session.id}:${n}`, sid: session.id, n, at: Date.now(),
      key: Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join(''),
      full: await fullBlob.arrayBuffer(), thumb: await thumbBlob.arrayBuffer(),
      loc: (where && where.on && where.loc) || null
    };
    try { await disk('readwrite', q => q.put(item)); } catch {}   // still sent from memory
    remember(item); drawTile(n);
    flush(true);
    // The phone was still looking for the location. Add it when it is found.
    if (where && where.on && !where.loc && where.done) {
      const loc = await where.done;
      if (!loc || !where.on) return;
      const waiting = queue.get(item.id);
      if (waiting && waiting.key === item.key) { waiting.loc = loc; item.loc = loc; disk('readwrite', q => q.put(item)).catch(() => {}); }
      for (let i = 0; i < 20; i++) {
        const sq = session && session.id === item.sid && squares.get(n);
        if (sq && sq.photo_key === item.key) { if (sq.lat == null) saveLocation(n, item.key, loc).catch(() => {}); return; }
        if (queue.get(item.id) === waiting && !busy.has(n)) return;   // still waiting for signal, so it is sent with the photo
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }
  function dequeue(item) {
    if (queue.get(item.id) !== item) return;   // a newer photo took its place while sending
    queue.delete(item.id);
    disk('readwrite', q => q.delete(item.id)).catch(() => {});
    URL.revokeObjectURL(item.fullUrl); URL.revokeObjectURL(item.thumbUrl);
  }
  async function send(item) {
    const opts = { contentType: 'image/jpeg', cacheControl: '86400' };
    const results = await Promise.all(['full', 'thumb'].map(size =>
      db.storage.from(BUCKET).upload(`${item.sid}/${item.n}-${item.key}-${size}.jpg`, new Blob([item[size]], { type: 'image/jpeg' }), opts)));
    // "Already exists" means an earlier try got through but its answer was lost.
    const bad = results.find(r => r.error && !/exists|duplicate/i.test(r.error.message || ''));
    if (bad) throw bad.error;
    return call('set_square', { p_session: item.sid, p_number: item.n, p_key: item.key, p_age: Math.max(0, Math.round((Date.now() - item.at) / 1000)),
      ...(item.loc ? { p_lat: item.loc.lat, p_lng: item.loc.lng } : {}) });
  }
  async function flush(fresh) {
    clearTimeout(sendTimer);
    if (sending || !session) return;
    const sid = session.id, tried = new Set();
    sending = true;
    try {
      for (;;) {
        if (!session || session.id !== sid) return;
        const item = [...queue.values()].find(q => q.sid === sid && !tried.has(q.key));
        if (!item) return;
        tried.add(item.key);
        const { n } = item;
        if (session.locked) { if (fresh) toast(t('The board is locked. Your photo stays on this phone until it is unlocked.')); return; }
        busy.add(n); drawTile(n);
        let res, error;
        try { res = await send(item); } catch (e) { error = e; }
        busy.delete(n);
        if (error) {
          if (/not a member/i.test(error.message || '')) stillIn();
          // Only a clear "no" from the server drops the photo. Anything else is tried again.
          if (/row-level security|not a member|bad key|mime type|maximum allowed size/i.test(error.message || '')) {
            dequeue(item); toast(t('Number {n} was not saved. {why}', { n, why: explain(error) }));
          } else {
            if (fresh) toast(t('No signal. Number {n} is saved on this phone and will upload by itself.', { n }));
            if (session && session.id === sid) drawTile(n);
            return;
          }
        } else if (res.error === 'locked') {
          deleteFiles(n, item.key, sid);
          if (session && session.id === sid) { session.locked = true; drawTile(n); }
          toast(t('The board is locked. Your photo stays on this phone until it is unlocked.'));
          return;
        } else {
          dequeue(item);
          if (session && session.id === sid) apply(res.row);
          if (res.ignored) { deleteFiles(n, item.key, sid); toast(t('Someone already added a newer photo for {n}, so that one stays.', { n })); }
          else if (res.old_key && res.old_key !== item.key) deleteFiles(n, res.old_key, sid);
        }
        if (session && session.id === sid) drawTile(n);
      }
    } finally {
      sending = false;
      if (session && [...queue.values()].some(q => q.sid === session.id)) sendTimer = setTimeout(() => flush(), 8000);
    }
  }
  // Clearing takes two taps: the icon first turns into a red "Clear?" button.
  let sureTimer;
  function trashAsk(on) {
    clearTimeout(sureTimer);
    $('trashBtn').classList.toggle('sure', on);
    $('trashBtn').querySelector('span').hidden = !on;
    if (on) sureTimer = setTimeout(() => trashAsk(false), 4000);
  }
  async function clearPhoto() {
    const b = $('trashBtn'), n = current;
    if (!b.classList.contains('sure')) return trashAsk(true);
    trashAsk(false);
    const waiting = queue.get(`${session.id}:${n}`);
    if (waiting) { dequeue(waiting); drawTile(n); $('viewDlg').close(); return; }
    b.disabled = true;
    try {
      const res = await call('remove_square', { p_session: session.id, p_number: n });
      if (res.error === 'locked') return toast(t('The board is locked.'));
      if (res.row) { apply(res.row); deleteFiles(n, res.old_key); }
      $('viewDlg').close();
    } catch (e) { toast(explain(e)); }
    finally { b.disabled = false; }
  }
  // ---------- Where a photo was taken ----------
  // Asks the phone. Resolves to null if the person says no or it cannot tell.
  const phoneLocation = () => CONFIG.where ? CONFIG.where() : new Promise(ok => {
    if (!navigator.geolocation) return ok(null);
    navigator.geolocation.getCurrentPosition(
      p => ok({ lat: p.coords.latitude, lng: p.coords.longitude }), () => ok(null),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 });
  });
  // Reads the location stored inside a JPEG, if the phone left it in.
  async function photoLocation(file) {
    try {
      const v = new DataView(await file.slice(0, 262144).arrayBuffer());
      if (v.getUint16(0) !== 0xFFD8) return null;
      let at = 2;
      while (v.getUint16(at) !== 0xFFE1 || v.getUint32(at + 4) !== 0x45786966) {
        if (v.getUint8(at) !== 0xFF || v.getUint8(at + 1) === 0xDA) return null;
        at += 2 + v.getUint16(at + 2);
      }
      const base = at + 10, le = v.getUint16(base) === 0x4949;
      const u16 = o => v.getUint16(base + o, le), u32 = o => v.getUint32(base + o, le);
      const entries = dir => Array.from({ length: u16(dir) }, (_, i) => dir + 2 + i * 12);
      const gps = entries(u32(4)).find(e => u16(e) === 0x8825);
      if (!gps) return null;
      const tag = {};
      for (const e of entries(u32(gps + 8))) tag[u16(e)] = e;
      const degrees = (value, ref, minus) => {
        const o = u32(tag[value] + 8), part = i => u32(o + i * 8) / (u32(o + i * 8 + 4) || 1);
        const d = part(0) + part(1) / 60 + part(2) / 3600;
        return String.fromCharCode(v.getUint8(base + tag[ref] + 8)) === minus ? -d : d;
      };
      const lat = degrees(2, 1, 'S'), lng = degrees(4, 3, 'W');
      return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng) ? { lat, lng } : null;
    } catch { return null; }
  }
  // The location button on the crop screen, so each person decides for each photo.
  function askLocation(source) {
    const b = $('locBtn'), my = crop.where = { on: false, loc: null, done: null };
    b.hidden = !session.show_location;
    if (b.hidden) return;
    const draw = () => { if (crop.where === my) { b.setAttribute('aria-pressed', my.on); b.textContent = my.on ? t('Location will be added') : t('Add location'); } };
    b.disabled = true; b.setAttribute('aria-pressed', false); b.textContent = t('Finding location…');
    my.on = true;
    my.done = source.then(loc => {
      my.loc = loc;
      if (crop.where !== my) return loc;
      if (loc) { b.disabled = false; draw(); }
      else { my.on = false; b.textContent = t('No location found. You can add a pin later.'); }
      return loc;
    });
    b.onclick = () => { my.on = !my.on; draw(); };
  }

  const PIN = hex => `<svg viewBox="0 0 36 46" width="36" height="46"><path d="M18 1.500C8.900 1.500 1.500 8.800 1.500 17.900 1.500 29.500 18 44.500 18 44.500s16.500-15 16.500-26.600C34.500 8.800 27.100 1.500 18 1.500z" fill="${hex}" stroke="#fff" stroke-width="2.500"/><circle cx="18" cy="17.800" r="6" fill="#fff"/></svg>`;
  let map = null, marker = null, mapShows = '', placing = false;
  function loadLeaflet() {
    if (window.L) return Promise.resolve();
    return loadLeaflet.job ||= new Promise((ok, no) => {
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'vendor/leaflet.css';
      const js = document.createElement('script'); js.src = 'vendor/leaflet.js';
      js.onload = ok; js.onerror = () => { loadLeaflet.job = null; js.remove(); no(new Error('map')); };
      document.head.append(css, js);
    });
  }
  function freeMap(on) {
    $('mapTap').hidden = on;
    if (map) for (const k of ['dragging', 'touchZoom', 'scrollWheelZoom', 'doubleClickZoom']) map[k][on ? 'enable' : 'disable']();
  }
  async function showMap(lat, lng, zoom, pin) {
    try { await loadLeaflet(); } catch { $('placeNote').textContent = t('The map needs internet.'); return; }
    if (!$('viewDlg').open) return;
    if (!map) {
      map = L.map('map', { zoomControl: false, attributionControl: true });
      map.attributionControl.setPrefix(false);
      (CONFIG.tiles ? CONFIG.tiles() : L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
      })).addTo(map);
      L.control.zoom({ position: 'topright' }).addTo(map);
      map.on('click', e => { if (placing) movePin(e.latlng); });
    }
    map.invalidateSize();
    map.setView([lat, lng], zoom);
    if (marker) { marker.remove(); marker = null; }
    if (pin) movePin([lat, lng]);
    freeMap(placing);
  }
  function movePin(at) {
    const sq = squares.get(current), hex = (sq && author(sq).color) || '#2b2622';
    if (marker) { marker.setLatLng(at); return; }
    marker = L.marker(at, { icon: L.divIcon({ className: 'pin', html: PIN(hex) }), draggable: placing, keyboard: false }).addTo(map);
    $('pinSave').disabled = false;
  }
  function drawPlace(sq) {
    const on = !!(session.show_location && sq && sq.photo_key), mine = on && sq.user_id === me && !session.locked;
    const has = on && sq.lat != null && sq.lng != null;
    if (!on) placing = false;
    $('place').hidden = !on || (!has && !mine);
    $('viewDlg').classList.toggle('places', !$('place').hidden);
    if ($('place').hidden) { mapShows = ''; return; }
    if (placing) return;   // do not disturb someone who is placing a pin
    $('mapBox').hidden = !has;
    $('placeNote').textContent = has ? '' : t('This photo has no location yet.');
    $('mapsLink').hidden = !has;
    $('hereBtn').hidden = has || !mine;
    $('pinBtn').hidden = !mine; $('pinBtn').textContent = has ? t('Move pin') : t('Place a pin');
    $('unpinBtn').hidden = !has || !(sq.user_id === me || session.owner);
    $('pinSave').hidden = $('pinCancel').hidden = true;
    if (!has) { mapShows = ''; return; }
    $('mapsLink').href = `https://www.google.com/maps/search/?api=1&query=${sq.lat},${sq.lng}`;
    const id = [sq.number, sq.photo_key, sq.lat, sq.lng, author(sq).color].join();
    if (mapShows !== id) { mapShows = id; showMap(sq.lat, sq.lng, 16, true); }
  }
  // Starts at the photo's pin, else near the other pins, else in Bangkok.
  function startPlacing() {
    const sq = squares.get(current), pins = found().filter(q => q.lat != null), has = sq.lat != null;
    const near = has ? sq : pins[pins.length - 1];
    placing = true; mapShows = '';
    $('mapBox').hidden = $('pinSave').hidden = $('pinCancel').hidden = false;
    $('mapsLink').hidden = $('hereBtn').hidden = $('pinBtn').hidden = $('unpinBtn').hidden = true;
    $('pinSave').disabled = !has;
    $('placeNote').textContent = t('Tap the map to put the pin where the photo was taken.');
    showMap(near ? near.lat : 13.7563, near ? near.lng : 100.5018, has ? 16 : near ? 14 : 11, has);
  }
  function stopPlacing() { placing = false; mapShows = ''; drawView(); }
  async function saveLocation(n, key, loc) {
    const res = await call('set_location', { p_session: session.id, p_number: n, p_key: key, p_lat: loc && loc.lat, p_lng: loc && loc.lng });
    if (res.row) apply(res.row);
    return res;
  }
  async function changeLocation(get) {
    const n = current, key = squares.get(n).photo_key, all = [...$('place').querySelectorAll('button')];
    all.forEach(b => { b.disabled = true; });
    try {
      const loc = await get();
      if (loc === undefined) return toast(t('Your phone did not share a location. You can place a pin instead.'));
      const res = await saveLocation(n, key, loc);
      if (res.error) toast(res.error === 'locked' ? t('The board is locked.') : t('Something went wrong. Try again.'));
      placing = false;
    } catch (e) { toast(explain(e)); }
    finally {
      all.forEach(b => { b.disabled = false; });
      if (current === n && $('viewDlg').open) { mapShows = placing ? mapShows : ''; drawView(); }
    }
  }
  async function toggleWhere() {
    const b = $('whereBtn'); b.disabled = true;
    try { applySession(await call('use_locations', { p_session: session.id, p_on: !session.show_location })); }
    catch (e) { toast(explain(e)); }
    finally { b.disabled = false; }
  }

  function picked(e) {
    const file = e.target.files[0], n = current;
    e.target.value = '';
    if (!file || !session || !n) return;
    openCrop(n, file, e.target.id === 'camera');
  }

  // ---------- Share, delete, collage ----------
  function openShare() {
    const q = qrcode(0, 'M'); q.addData(joinLink()); q.make();
    $('qr').innerHTML = q.createSvgTag({ cellSize: 6, margin: 12, scalable: true, alt: 'QR code to join this session' });
    $('bigCode').textContent = session.code;
    $('shareDlg').showModal();
  }
  async function copyLink() {
    try { await navigator.clipboard.writeText(joinLink()); toast(t('Join link copied.')); }
    catch { toast(joinLink()); }
  }
  function calm() { delete $('deleteBtn').dataset.sure; $('deleteBtn').textContent = t('Delete session'); }
  async function deleteSession() {
    const b = $('deleteBtn');
    if (!b.dataset.sure) {
      b.dataset.sure = '1'; b.textContent = t('Delete all photos for everyone?');
      return;
    }
    const id = session.id;
    $('deleteBtn').disabled = true;
    try {
      await call('clear_session', { p_session: id });
      for (;;) {
        const { data, error } = await db.storage.from(BUCKET).list(id, { limit: 100 });
        if (error) throw error;
        if (!data.length) break;
        const res = await db.storage.from(BUCKET).remove(data.map(f => `${id}/${f.name}`));
        if (res.error) throw res.error;
        if (!res.data.length) throw new Error('Some photos could not be deleted. Try again.');
      }
      await call('delete_session', { p_session: id });
      if (channel) await channel.send({ type: 'broadcast', event: 'check', payload: {} });
      await leave(t('Session deleted.'), true);
    } catch (e) { toast(explain(e)); }
    finally { $('deleteBtn').disabled = false; calm(); }
  }
  async function toggleLock() {
    const b = $('lockBtn'); b.disabled = true;
    try { applySession(await call('lock_session', { p_session: session.id, p_locked: !session.locked })); }
    catch (e) { toast(explain(e)); }
    finally { b.disabled = false; }
  }

  // ---------- All 100 found ----------
  function celebrate() {
    const at = found().map(q => Date.parse(foundAt(q))), min = Math.round((Math.max(...at) - Math.min(...at)) / 60000);
    const d = Math.floor(min / 1440), h = Math.floor(min / 60);
    $('ptTime').textContent = d ? t('From first to last: {d} days {h} hours', { d, h: h % 24 })
      : t('From first to last: {h} hours {m} minutes', { h, m: min % 60 });
    $('ptTop').replaceChildren(...ranked(true).slice(0, 5).filter(r => r.n).map(({ m, n }) => {
      const li = document.createElement('li'), dot = document.createElement('i');
      dot.style.setProperty('--c', m.color);
      li.append(dot, `${m.username} ${n}`);
      return li;
    }));
    if (!$('partyDlg').open) $('partyDlg').showModal();
    confetti();
  }
  function confetti() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const c = $('confetti'), x = c.getContext('2d'), W = c.width = c.clientWidth, H = c.height = c.clientHeight;
    const colors = [...members.values()].map(m => m.color).filter(Boolean);
    const bits = Array.from({ length: 110 }, () => ({
      x: Math.random() * W, y: -Math.random() * H, s: 10 + Math.random() * 16, v: 2 + Math.random() * 3,
      a: Math.random() * 6, r: Math.random() * .1 - .05, c: colors[Math.random() * colors.length | 0]
    }));
    const end = performance.now() + 7000;
    (function frame(now) {
      x.clearRect(0, 0, W, H);
      if (now > end || !$('partyDlg').open) return;
      for (const b of bits) {
        b.y += b.v; b.a += b.r; b.x += Math.sin(b.a) * .8;
        x.save(); x.translate(b.x, b.y); x.rotate(b.a); x.fillStyle = b.c;
        x.beginPath(); x.roundRect(-b.s / 2, -b.s / 2, b.s, b.s, b.s * .3); x.fill(); x.restore();
      }
      requestAnimationFrame(frame);
    })(performance.now());
  }

  // ---------- All photos as one ZIP file ----------
  const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? n >>> 1 ^ 0xEDB88320 : n >>> 1; return n >>> 0; });
  function zip(files) {
    const parts = [], index = []; let at = 0;
    for (const { name, data } of files) {
      const title = new TextEncoder().encode(name);
      let crc = -1;
      for (const b of data) crc = crc >>> 8 ^ CRC[(crc ^ b) & 255];
      crc = ~crc >>> 0;
      const head = dir => {
        const v = new DataView(new ArrayBuffer(dir ? 46 : 30)), o = dir ? 2 : 0;
        v.setUint32(0, dir ? 0x02014b50 : 0x04034b50, true);
        if (dir) v.setUint16(4, 20, true);
        v.setUint16(4 + o, 20, true); v.setUint16(6 + o, 0x0800, true);   // names are UTF-8
        v.setUint16(12 + o, 0x21, true);
        v.setUint32(14 + o, crc, true); v.setUint32(18 + o, data.length, true); v.setUint32(22 + o, data.length, true);
        v.setUint16(26 + o, title.length, true);
        if (dir) v.setUint32(42, at, true);
        return v.buffer;
      };
      index.push(head(true), title);
      parts.push(head(false), title, data);
      at += 30 + title.length + data.length;
    }
    const size = index.reduce((n, p) => n + p.byteLength, 0), end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, size, true); end.setUint32(16, at, true);
    return new Blob([...parts, ...index, end.buffer], { type: 'application/zip' });
  }
  async function saveAll() {
    const list = found().sort((a, b) => a.number - b.number), b = $('saveAll');
    if (!list.length) return toast(t('No numbers found yet.'));
    if (CONFIG.demo) return saveFile();
    b.disabled = true;
    try {
      const files = [];
      for (let i = 0; i < list.length; i += 5) {
        b.textContent = t('Getting photos: {n} of {total}', { n: i, total: list.length });
        files.push(...await Promise.all(list.slice(i, i + 5).map(async q => {
          const r = await fetch(photoUrl(q.number, q.photo_key, 'full'));
          if (!r.ok) throw new Error(t('The photo could not be downloaded.'));
          const who = author(q).username.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
          return { name: `${String(q.number).padStart(3, '0')} ${who}.jpg`, data: new Uint8Array(await r.arrayBuffer()) };
        })));
      }
      saveFile(zip(files), '100-numbers-photos.zip');
    } catch (e) { toast(explain(e)); }
    finally { b.disabled = false; b.textContent = t('Save all photos'); }
  }
  async function loadThumb(n) {
    const sq = squares.get(n);
    if (!sq || !sq.photo_key) return null;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.src = photoUrl(n, sq.photo_key, 'thumb');
    await img.decode();
    return img;
  }
  // The day the photos were taken, or the first and last day.
  function dates() {
    const at = found().map(q => Date.parse(foundAt(q)));
    const f = d => new Date(d).toLocaleDateString(LOCALE, { day: 'numeric', month: 'long', year: 'numeric' });
    if (!at.length) return f(Date.now());
    const a = f(Math.min(...at)), b = f(Math.max(...at));
    return a === b ? a : `${a} – ${b}`;
  }
  let order = 'number', making = 0;
  const ORDERS = { byNumber: 'number', byTime: 'time', byStory: 'story' };
  function setOrder(to) {
    order = to;
    for (const id in ORDERS) $(id).setAttribute('aria-pressed', ORDERS[id] === to);
    makeCollage();
  }
  async function makeCollage() {
    const run = ++making;   // switching order quickly must not show an older result
    // Story is a tall 9:16 picture that fills a phone screen, with room left for the app's own buttons.
    const byTime = order === 'time', story = order === 'story';
    const W = story ? 2160 : 3000, PAD = story ? 90 : 110, GAP = story ? 20 : 26, CELL = (W - 2 * PAD - 9 * GAP) / 10, R = CELL * .29;
    const status = $('coStatus');
    $('coImg').hidden = $('coSave').hidden = $('coShare').hidden = true;
    status.textContent = t('Making your collage…');
    if (!$('collageDlg').open) $('collageDlg').showModal();
    try {
      await Promise.all(['400 60px "Fira Sans"', '60px "Tokyo Matcha"', '600 60px Fredoka', '500 60px Mitr']
        .map(f => document.fonts.load(f, 'A1ก').catch(() => {})));
      const c = document.createElement('canvas'), x = c.getContext('2d');
      const font = (w, s) => { x.font = `${w} ${s}px "Fira Sans", system-ui, "Noto Sans Thai", sans-serif`; };
      const play = size => { x.font = `${size}px "Tokyo Matcha", Fredoka, Mitr, system-ui, sans-serif`; };
      // Draws letters one by one with their color and tilt. Returns the width.
      const scatter = (units, px, py, size, ink) => {
        const start = px, align = x.textAlign;
        play(size); x.textAlign = 'center';
        for (const u of units) {
          const w = x.measureText(u.ch).width;
          if (u.turn !== undefined) {
            x.save(); x.translate(px + w / 2, py + (u.lift - .35) * size); x.rotate(u.turn * Math.PI / 180);
            x.fillStyle = u.color || ink; x.fillText(u.ch, 0, size * .35); x.restore();
          }
          px += w + size * .03;
        }
        x.textAlign = align;
        return px - start;
      };
      const box = (px, py, w, h, r, fill) => { x.beginPath(); x.roundRect(px, py, w, h, r); x.fillStyle = fill; x.fill(); };

      // By number: all 100 squares. By time: only found numbers, earliest first.
      const list = byTime
        ? found().sort((a, b) => Date.parse(foundAt(a)) - Date.parse(foundAt(b))).map(q => q.number)
        : Array.from({ length: TOTAL }, (_, i) => i + 1);
      if (!list.length) { status.textContent = t('No numbers found yet.'); return; }
      const rows = Math.ceil(list.length / 10), days = dates().includes('–');   // more than one day: add the date

      // Lay out the names first, because they decide the height.
      const small = story ? 60 : 52;
      play(small);
      const people = []; let px = PAD, line = 0;
      for (const { m, n } of ranked(true)) {
        const label = `${m.username} ${n}`, w = 78 + x.measureText(label).width;
        if (px > PAD && px + w > W - PAD) { px = PAD; line++; }
        if (story && line > 3) break;
        people.push({ m, label, px, line }); px += w + 70;
      }
      const gridHigh = CELL * rows + GAP * (rows - 1), namesHigh = 110 + (Math.min(line, story ? 3 : 99) + 1) * 100;

      // The title fits on one line, or up to two on a story.
      const units = jumble(session.name), breaks = [0];
      units.forEach((u, i) => { if (!u.color) breaks.push(i + 1); });
      const wide = part => part.reduce((sum, u) => sum + x.measureText(u.ch).width + size * .03, 0);
      const layout = () => {
        play(size);
        if (!story || wide(units) <= W - 2 * PAD) return [units];
        const splits = breaks.slice(1).map(b => [units.slice(0, b - 1), units.slice(b)]);
        return splits.sort((a, b) => Math.max(...a.map(wide)) - Math.max(...b.map(wide)))[0] || [units];
      };
      let size = story ? 306 : 186, title;
      do { size -= 6; title = layout(); } while (Math.max(...title.map(wide)) > W - 2 * PAD && size > 60);

      let top = 220, gridTop = 400;
      c.width = W;
      if (story) {
        c.height = 3840;
        const titleHigh = title.length * size * 1.12, all = titleHigh + 190 + gridHigh + namesHigh;
        top = Math.max(330, 3840 / 2 - 60 - all / 2) + size * .85;
        gridTop = top - size * .85 + titleHigh + 190;
      } else c.height = Math.round(gridTop + gridHigh + namesHigh + 60);
      const gridEnd = gridTop + gridHigh;
      x.fillStyle = '#faf5ee'; x.fillRect(0, 0, c.width, c.height);
      x.textBaseline = 'alphabetic';
      title.forEach((part, i) => scatter(part, PAD, top + i * size * 1.12, size));
      font(400, story ? 72 : 64); x.fillStyle = '#6f655b';
      x.fillText(dates() + (byTime ? `, ${t('first to last found')}` : ''), PAD, gridTop - (story ? 90 : 80));

      let failed = 0, filled = 0;
      x.textAlign = 'center';
      for (let row = 0; row < rows; row++) {
        const nums = list.slice(row * 10, row * 10 + 10);
        const imgs = await Promise.all(nums.map(n => loadThumb(n).catch(() => { failed++; return null; })));
        nums.forEach((n, i) => {
          const cx = PAD + i * (CELL + GAP), cy = gridTop + row * (CELL + GAP);
          box(cx, cy, CELL, CELL, R, '#ece2d4');
          if (imgs[i]) {
            filled++;
            x.save(); x.clip(); x.drawImage(imgs[i], cx, cy, CELL, CELL); x.restore();
            if (byTime) {   // the time order needs the number and time to make sense
              const at = new Date(foundAt(squares.get(n)));
              const text = `${n} · ` +
                (days ? at.toLocaleDateString('en-GB', { day: 'numeric', month: 'numeric' }) + ' ' : '') +
                at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
              let fs = 34;
              do font(600, fs--); while (x.measureText(text).width + 44 > CELL - 16 && fs > 20);
              const w = x.measureText(text).width + 44;
              box(cx + (CELL - w) / 2, cy + CELL - 72, w, 52, 26, '#faf5ee');
              x.fillStyle = '#2b2622'; x.fillText(text, cx + CELL / 2, cy + CELL - 34);
            }
          } else {
            const big = story ? 78 : 100;
            play(big);
            const w = x.measureText(String(n)).width + String(n).length * 3;
            scatter(digits(n), cx + (CELL - w) / 2, cy + CELL / 2 + big * .35, big, INKS[numberInk[n]]);
          }
        });
      }
      x.textAlign = 'left';
      for (const p of people) {
        const y = gridEnd + 150 + p.line * 100;
        box(p.px, y - 48, 56, 56, 20, p.m.color || '#ece2d4');
        play(small); x.fillStyle = '#2b2622'; x.fillText(p.label, p.px + 78, y);
      }
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', .9));
      if (run !== making) return;
      if (!blob) throw new Error('no image');
      if (collageUrl) URL.revokeObjectURL(collageUrl);
      collageUrl = URL.createObjectURL(blob);
      const fileName = { number: '100-numbers.jpg', time: '100-numbers-by-time.jpg', story: '100-numbers-story.jpg' }[order];
      $('coSave').onclick = () => saveFile(blob, fileName);
      // Phones can send the picture straight to LINE, Instagram or Photos.
      const file = new File([blob], fileName, { type: 'image/jpeg' });
      const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
      $('coShare').onclick = async () => {
        if (CONFIG.demo) return toast(t('Sharing works on the real site, not in this preview.'));
        try { await navigator.share({ files: [file] }); }
        catch (e) { if (e.name !== 'AbortError') toast(t('Sharing did not work. Use Save image instead.')); }
      };
      $('coImg').src = collageUrl;
      $('coImg').hidden = $('coSave').hidden = false;
      $('coShare').hidden = !canShare && !CONFIG.demo;
      status.textContent = failed
        ? t('{n} photos could not load. Close this and try again.', { n: failed })
        : t('{n} of 100 found', { n: filled });
    } catch { if (run === making) status.textContent = t('The collage could not be made. Close this and try again.'); }
  }

  // ---------- Wire up ----------
  document.querySelectorAll('.mix').forEach(e => { if (e.textContent) paint(e, e.textContent); });
  buildGrid();
  for (const [name, hex] of COLORS) {
    const b = document.createElement('button');
    b.type = 'button'; b.dataset.hex = hex;
    b.setAttribute('role', 'radio'); b.setAttribute('aria-label', name);
    b.style.setProperty('--c', hex);
    b.addEventListener('click', () => pickColor(hex));
    $('colors').append(b);
  }
  $('colors').addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = COLORS.findIndex(c => c[1] === color), next = (i + step + COLORS.length) % COLORS.length;
    pickColor(COLORS[next][1]); $('colors').children[next].focus();
  });
  $('scanBtn').addEventListener('click', scan);
  $('scanDlg').addEventListener('close', stopScan);
  $('codeForm').addEventListener('submit', e => { e.preventDefault(); join($('code').value); });
  $('createBtn').addEventListener('click', () => { session = null; members.clear(); openProfile('create'); });
  $('profileForm').addEventListener('submit', e => { e.preventDefault(); saveProfile(); });
  $('pfBack').addEventListener('click', profileBack);
  holdToRename();
  $('renameForm').addEventListener('submit', e => { e.preventDefault(); rename(); });
  $('renameInput').addEventListener('keydown', e => { if (e.key === 'Escape') renaming(false); });
  $('shareBtn').addEventListener('click', openShare);
  $('copyBtn').addEventListener('click', copyLink);
  $('peopleBtn').addEventListener('click', () => { asking = null; drawPlayers(); $('peopleDlg').showModal(); });
  $('playTab').addEventListener('click', () => openTab('play'));
  $('pastTab').addEventListener('click', () => { $('homeError').textContent = ''; openTab('past'); });
  $('settingsBtn').addEventListener('click', () => { calm(); $('settingsDlg').showModal(); });
  $('editBtn').addEventListener('click', () => { $('settingsDlg').close(); openProfile('edit'); });
  $('leaveBtn').addEventListener('click', () => leave(''));
  $('deleteBtn').addEventListener('click', deleteSession);
  $('collageBtn').addEventListener('click', makeCollage);
  for (const id in ORDERS) $(id).addEventListener('click', () => setOrder(ORDERS[id]));
  $('saveAll').addEventListener('click', saveAll);
  $('lockBtn').addEventListener('click', toggleLock);
  $('showAll').addEventListener('click', () => filter(false));
  $('showMissing').addEventListener('click', () => filter(true));
  $('ptGo').addEventListener('click', () => { $('partyDlg').close(); makeCollage(); });
  $('uploadBtn').addEventListener('click', () => $('file').click());
  $('downloadBtn').addEventListener('click', download);
  $('whereBtn').addEventListener('click', toggleWhere);
  $('mapTap').addEventListener('click', () => freeMap(true));
  // Scrolling the page hands one-finger moves back to the page.
  $('viewDlg').addEventListener('scroll', () => { if (map && !placing && $('mapTap').hidden) freeMap(false); }, { passive: true });
  $('viewDlg').addEventListener('close', () => { placing = false; mapShows = ''; });
  $('hereBtn').addEventListener('click', () => changeLocation(async () => (await phoneLocation()) || undefined));
  $('pinBtn').addEventListener('click', startPlacing);
  $('pinCancel').addEventListener('click', stopPlacing);
  $('pinSave').addEventListener('click', () => { const at = marker && marker.getLatLng(); if (at) changeLocation(async () => { const w = at.wrap(); return { lat: w.lat, lng: w.lng }; }); });
  $('unpinBtn').addEventListener('click', () => changeLocation(async () => null));
  $('trashBtn').addEventListener('click', clearPhoto);
  $('cameraBtn').addEventListener('click', () => $('camera').click());
  $('file').addEventListener('change', picked);
  $('camera').addEventListener('change', picked);
  document.body.classList.toggle('touch', !!CONFIG.touch || matchMedia('(pointer: coarse)').matches);
  // Stops at 3 letters while typing, but waits for keyboards that build a letter in steps.
  const limitName = e => { const i = $('username'); if (!e.isComposing && shorten(i.value) !== i.value.trim()) i.value = shorten(i.value); };
  $('username').addEventListener('input', limitName);
  $('username').addEventListener('compositionend', limitName);
  // Cards sized before the fonts arrived are measured again.
  document.fonts.ready.then(() => { if (session && $('viewDlg').open) drawView(); });
  wireCrop();
  document.querySelectorAll('dialog').forEach(d => {
    d.querySelector('.close').addEventListener('click', () => d.close());
    d.addEventListener('click', e => { if (e.target === d) d.close(); });
  });
  document.addEventListener('visibilitychange', () => {
    // The camera never stays on in the background.
    if (document.hidden && $('scanDlg').open) $('scanDlg').close();
    if (document.hidden) hiddenAt = Date.now();
    else wake(Date.now() - hiddenAt > 10000);
  });
  window.addEventListener('scroll', hidePeek, { passive: true });
  window.addEventListener('online', () => wake(true));

  // Keeps a copy of the site on the phone, so it opens without signal after the first visit.
  if ('serviceWorker' in navigator && !CONFIG.demo) navigator.serviceWorker.register('sw.js').catch(() => {});

  // A refresh goes straight back in. A new invite link asks for a name and color first.
  const invited = (new URLSearchParams(location.search).get('join') || '').toUpperCase().slice(0, 6);
  const start = invited || store.get('n100.code') || CONFIG.start || '';
  $('code').value = start;
  if (start) join(start); else showHome();
})();
