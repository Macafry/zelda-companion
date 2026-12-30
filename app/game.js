/* Game companion: renders any game's data.json (built from games/<slug>/).
   No game-specific code lives here. Progress is kept in localStorage. */
'use strict';
(() => {
  const STORE = 'companion:progress:';
  const TIERS = ['Nudge', 'Area', 'Spot', 'Tutorial'];
  const VALUE = { 3: 'Major', 2: 'Useful', 1: 'Minor' };
  const DISC = { natural: 0, explore: 1, hidden: 2, obscure: 3 };
  const GROUP_LABELS = {
    health: 'Health', collectibles: 'Collectibles', quests: 'Side quests',
    triggers: 'Hidden triggers', gear: 'Gear & upgrades', warnings: 'Warnings',
  };

  let G, FACTS = [], MAPS = { maps: [], landmarks: [] }, COL = null;
  const M = {}, AREA = {}, ITEM = {}, TYPE = {}, FACT = {}, LM = {}, MAP = {}, GROUPS = {}, ORDER = {}, WORLD = {};
  let S, DONE = new Set(), STEPS = new Set(), storageOK = true, firstRun = false;
  const expanded = new Set();   // fact ids expanded (this session)
  const revealed = new Set();   // sections whose upcoming items are shown (this session)
  const unveiled = new Set();   // marked maps the player chose to show (this session)
  let listGroup = 'all', listStatus = 'open';
  let areasView = 'list', worldSel = null;
  const invOpen = new Set();     // inventory lines expanded (this session)
  const invMsg = {};             // last message per inventory line
  const HEART = new Set();       // entries that give a heart or part of one
  const DEPS = {};               // fact id -> entries that need it first
  const shownPics = new Set();   // pictures the player asked to see (this session)
  let PICS = {};                 // the private picture pack, if one was loaded in this browser

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const titleCase = s => String(s).replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

  // ---------------------------------------------------------------- story steps
  // Progress is the set of story steps done, not a position on a line, so non-linear games work and the
  // app never picks a route. Each step needs other steps first (default: the one listed before it).
  const list = x => (x == null ? [] : Array.isArray(x) ? x : [x]);
  const has = id => STEPS.has(id);
  const allDone = ids => list(ids).every(has);
  const anyDone = ids => list(ids).some(has);
  const needsOf = m => m.needs;
  function withNeeds(ids) {                       // the steps and everything they depend on
    const out = new Set(), walk = id => { if (M[id] && !out.has(id)) { out.add(id); needsOf(M[id]).forEach(walk); } };
    ids.forEach(walk);
    return out;
  }
  function withDependents(id) {                   // the step and everything that depends on it
    const out = new Set([id]);
    for (const m of G.milestones) if (needsOf(m).some(n => out.has(n))) out.add(m.id);
    return out;
  }
  const ordered = set => G.milestones.filter(m => set.has(m.id)).map(m => m.id);
  const nextSteps = () => G.milestones.filter(m => !has(m.id) && needsOf(m).every(has));
  const frontier = () => G.milestones.filter(m => has(m.id) && !G.milestones.some(o => has(o.id) && needsOf(o).includes(m.id)));
  const aliasOf = id => (G.stepAliases && G.stepAliases[id]) || [id];   // renamed or split steps
  const names = ids => list(ids).map(mlabel).join(' + ');

  // ---------------------------------------------------------------- state
  function defaultState() {
    return { v: 2, st: [G.milestones[0].id], d: [], h: {}, s: { future: false, markers: false } };
  }
  function cleanState(s) {
    const base = defaultState();
    if (!s || typeof s !== 'object') return base;
    // v1 stored one position ("m"); it becomes that step plus everything before it.
    const ids = Array.isArray(s.st) ? s.st : (s.m ? [s.m] : base.st);
    const steps = ordered(withNeeds(ids.flatMap(aliasOf)));
    return {
      v: 2,
      st: steps.length ? steps : base.st,
      d: Array.isArray(s.d) ? s.d.filter(x => typeof x === 'string') : [],
      h: s.h && typeof s.h === 'object' ? s.h : {},
      s: Object.assign(base.s, s.s && typeof s.s === 'object' ? s.s : {}),
      // Pieces of Heart on the player's meter, which can be more than they have matched to entries.
      ...(Number.isInteger(s.claim) && s.claim >= 0 ? { claim: s.claim } : {}),
    };
  }
  // Returns null on a first visit (nothing saved yet), so the app can ask where the player is.
  function loadState() {
    try {
      const raw = localStorage.getItem(STORE + G.slug);
      return raw ? cleanState(JSON.parse(raw)) : null;
    } catch (e) { storageOK = false; return null; }
  }
  function sync() { DONE = new Set(S.d); STEPS = new Set(S.st); }
  function save() {
    sync();
    try { localStorage.setItem(STORE + G.slug, JSON.stringify(S)); }
    catch (e) { storageOK = false; toast('This browser is not saving progress'); }
  }

  // ---------------------------------------------------------------- facts
  const mi = id => (id && M[id]) ? M[id].i : null;
  const mlabel = id => (M[id] ? M[id].label : id);
  const opensOf = f => list(f.window && f.window.opens);
  const closesOf = f => list(f.window && f.window.closes);
  const opensAt = f => Math.max(0, ...opensOf(f).map(id => mi(id) ?? 0));
  const closesAt = f => Math.min(Infinity, ...closesOf(f).map(id => mi(id) ?? Infinity));
  const closingNext = f => closesOf(f).some(id => nextSteps().some(m => m.id === id));
  // Other entries this one depends on (e.g. a chest needs its cube) that aren't ticked yet.
  const waitingOn = f => (f.requires || []).filter(r => FACT[r] && !DONE.has(r));
  const groupOf = f => (TYPE[f.type] && TYPE[f.type].group) || 'other';
  const nameOf = id => (ITEM[id] ? ITEM[id].name : FACT[id] ? FACT[id].name : titleCase(id));
  const groupLabel = g => (G.groups && G.groups[g]) || GROUP_LABELS[g] || titleCase(g);
  const isRisky = f => f.availability !== 'safe' || closesAt(f) !== Infinity;

  function status(f) {
    if (DONE.has(f.id)) return 'done';
    if (f.group && (GROUPS[f.group] || []).some(o => o.id !== f.id && DONE.has(o.id))) return 'locked';
    if (anyDone(closesOf(f))) return 'missed';
    if (!allDone(opensOf(f))) return 'future';
    return 'open';
  }
  function sortFacts(list) {
    return list.slice().sort((a, b) =>
      (closesAt(a) - closesAt(b) || 0) ||
      (b.value || 0) - (a.value || 0) ||
      (DISC[b.discover] || 0) - (DISC[a.discover] || 0) ||
      opensAt(a) - opensAt(b) ||
      ORDER[a.id] - ORDER[b.id]);
  }
  const byStatus = (list, st) => list.filter(f => status(f) === st);

  // ---------------------------------------------------------------- hearts
  const pieceLine = () => (COL && COL.hearts ? findLine(COL.hearts.pieces) : null);
  // Pieces on the meter that aren't matched to a ticked entry yet.
  function unmatched() {
    const hp = pieceLine();
    return hp && S.claim != null ? Math.max(0, S.claim - lineStats(hp).have) : 0;
  }
  const isPiece = id => !!(pieceLine() && pieceLine().members.some(m => m.fact === id));
  const maybeMine = f => unmatched() > 0 && isPiece(f.id) && status(f) === 'open';

  // ---------------------------------------------------------------- pieces
  const badge = (text, cls = '') => `<span class="b ${cls}">${esc(text)}</span>`;

  function badges(f, st) {
    const out = [];
    const t = TYPE[f.type];
    out.push(badge(t ? t.label : titleCase(f.type)));
    if (HEART.has(f.id)) out.push(badge('♥ Heart', 'heart'));
    if (maybeMine(f)) out.push(badge('Could be one of yours', 'heart solid'));
    if (PICS[f.id]) out.push(badge('📷 Picture'));
    if (AREA[f.area]) out.push(badge(AREA[f.area].name));
    if (f.time === 'night') out.push(badge('Night only', 'night'));
    else if (f.time === 'day') out.push(badge('Daytime only'));
    if (f.availability === 'missable') out.push(badge('Missable', 'red'));
    else if (f.availability === 'choice') out.push(badge('Choice', 'violet'));
    else if (f.availability === 'temporary') out.push(badge('Temporary', 'amber'));
    if (f.postgame === false && f.availability === 'safe') out.push(badge('Before the ending', 'amber'));
    if (f.discover === 'obscure') out.push(badge('Hard to find alone', 'amber'));
    else if (f.discover === 'hidden') out.push(badge('Easy to miss', 'amber'));
    if (f.confidence !== 'confirmed') out.push(badge('Unverified', 'amber'));
    if (st === 'future') out.push(badge('Opens: ' + names(opensOf(f))));
    if (st === 'open' && closesOf(f).length)
      out.push(badge('Gone at: ' + names(closesOf(f)), closingNext(f) ? 'red' : 'amber'));
    if (st === 'open' && waitingOn(f).length) out.push(badge('Needs first: ' + waitingOn(f).map(nameOf).join(', '), 'amber'));
    if (st === 'missed') out.push(badge('Missed', 'red'));
    if (st === 'locked') out.push(badge('Other choice taken'));
    return out.join('');
  }

  function card(f) {
    const st = status(f), open = expanded.has(f.id);
    const stars = f.value ? '★'.repeat(f.value) : '';
    const heart = HEART.has(f.id) ? ' heart' + (maybeMine(f) ? ' maybe' : '') : '';
    return `<article class="fact st-${st}${open ? ' open' : ''}${heart}" data-id="${esc(f.id)}">
      <div class="head">
        <button class="tick" data-act="done" aria-label="Mark ${esc(f.name)} done" aria-pressed="${st === 'done'}"></button>
        <div class="main" data-act="expand">
          <div class="name"><span>${esc(f.name)}</span><span class="val" title="${esc(VALUE[f.value] || '')}">${stars}</span></div>
          <div class="badges">${badges(f, st)}</div>
          ${f.summary ? `<p class="sum">${esc(f.summary)}</p>` : ''}
        </div>
        <span class="chev" data-act="expand" aria-hidden="true">›</span>
      </div>
      ${open ? `<div class="body">${body(f)}</div>` : ''}
    </article>`;
  }

  function windowText(f) {
    const o = opensOf(f), c = closesOf(f);
    const from = `Opens at: ${o.length ? esc(names(o)) : 'the start'}`;
    return c.length ? `${from}<br>Gone at: ${esc(names(c))}` : `${from}<br>Never closes`;
  }

  function body(f) {
    const rows = [];
    if (f.giver) rows.push(['From', esc(f.giver)]);
    if (f.reward) rows.push(['Reward', esc(f.reward)]);
    const link = o => `${esc(o.name)}${AREA[o.area] ? ` in <a href="#area/${esc(o.area)}">${esc(AREA[o.area].name)}</a>` : ''}`;
    if (f.requires && f.requires.length) rows.push(['Needs', f.requires.map(r => (FACT[r] ? link(FACT[r]) : esc(nameOf(r)))).join(', ')]);
    if (DEPS[f.id]) rows.push(['Then', `${DEPS[f.id].map(link).join(', ')} <span class="muted">(separate checkbox)</span>`]);
    rows.push(['Window', windowText(f)]);
    if (f.postgame === true) rows.push(['After ending', 'Still obtainable']);
    if (f.postgame === false) rows.push(['After ending', 'Not obtainable. Get it before the ending']);
    if (f.group) {
      const others = (GROUPS[f.group] || []).filter(o => o.id !== f.id).map(o => esc(o.name));
      if (others.length) rows.push(['Choice', `Picking this rules out: ${others.join(', ')}`]);
    }
    let html = `<dl class="meta">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
    if (TYPE[f.type] && TYPE[f.type].tickWhen) html += `<p class="small"><b>${esc(TYPE[f.type].tickWhen)}</b></p>`;
    if (f.conflict) html += `<p class="conflict">Unverified: ${esc(f.conflict)}</p>`;

    const tier = Math.max(0, Math.min(Number(S.h[f.id]) || 0, 4));
    const hints = Array.isArray(f.hints) ? f.hints : [];
    if (PICS[f.id] && tier < 3) {
      html += shownPics.has(f.id) ? picsHTML(f) : `<button class="btn" style="width:100%" data-act="pics">📷 Show me the spot</button>`;
    }
    html += '<div class="hints">';
    for (let i = 0; i < tier && i < hints.length; i++) {
      html += `<div class="hint t${i + 1}"><div class="tier">${i + 1} · ${TIERS[i]}</div>${i === 3 ? tutorialHTML(f) : hintHTML(hints[i])}${visualFor(f, i + 1)}</div>`;
    }
    if (tier < Math.min(4, hints.length)) {
      const label = tier === 0 ? 'Show a nudge' : tier === 3 ? 'Show the tutorial' : 'Stronger hint';
      html += `<div class="row"><button class="btn" data-act="hint">${label} (${tier + 1}/4)</button>`;
      if (tier > 0) html += `<button class="btn ghost" data-act="unhint">Hide hints</button>`;
      html += '</div>';
    } else if (tier > 0) {
      html += `<button class="btn ghost" data-act="unhint">Hide hints</button>`;
    }
    html += '</div>';

    if (f.sources && f.sources.length) {
      html += `<details class="src"><summary>${f.sources.length} source${f.sources.length > 1 ? 's' : ''} · ${esc(f.confidence || 'uncertain')} <span class="muted">(pages may show other spoilers)</span></summary><ul>${
        f.sources.map(s => `<li><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.name || s.url)}</a></li>`).join('')}</ul></details>`;
    }
    return html;
  }

  function hintHTML(text) {
    return esc(text).replace(/\{lm:([a-z0-9-]+)\}/g, (_, id) =>
      `<button class="lm" data-act="lm" data-lm="${id}">⌖ ${esc(LM[id] ? LM[id].name : titleCase(id))}</button>`);
  }

  function visualFor(f, tier) {
    const v = f.visual || {};
    let html = '';
    if (tier === 2 && v.map && v.region) html += mapFigure(v.map, { region: v.region });
    if (tier === 3) {
      html += picsHTML(f);
      if (v.map && (v.pin || v.region)) html += mapFigure(v.map, { pin: v.pin, region: v.pin ? null : v.region });
      if (f.media && f.media.spot) html += mediaHTML(f.media.spot, 'What it looks like');
    }
    return html;
  }

  // ---------------------------------------------------------------- pictures, clips, tutorials
  const fmtTime = sec => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
  // Nothing is copied: pictures load from the page that published them (credited, linked);
  // clips are YouTube embeds that play only start..end, and load only when tapped.
  function mediaHTML(m, label) {
    if (!m) return '';
    const credit = m.page ? `<a href="${esc(m.page)}" target="_blank" rel="noopener noreferrer">${esc(m.credit || 'source')}</a>` : esc(m.credit || '');
    if (m.youtube) {
      const len = Math.max(1, (Number(m.end) || 0) - (Number(m.start) || 0));
      return `<div class="media"><button class="vid" data-act="video" data-yt="${esc(m.youtube)}" data-start="${Number(m.start) || 0}" data-end="${Number(m.end) || 0}">`
        + `<span class="play">▶</span><span>${esc(m.title || 'Play clip')}<br><small>${fmtTime(len)} clip</small></span></button>`
        + `<div class="mcap">${label ? esc(label) + ' · ' : ''}Video: ${esc(m.credit || 'YouTube')}</div></div>`;
    }
    return `<figure class="media"><img src="${esc(m.src)}" alt="${esc(m.alt || '')}" loading="lazy" referrerpolicy="no-referrer" data-act="zoomimg" onerror="this.closest('figure').classList.add('broken')">`
      + `<div class="broken-msg">This picture can't be shown here. <a href="${esc(m.page || m.src)}" target="_blank" rel="noopener noreferrer">View it on ${esc(m.credit || 'the source')}</a>.</div>`
      + `<figcaption class="mcap">${label ? esc(label) + ' · ' : ''}Picture: ${credit}</figcaption></figure>`;
  }
  // Pictures from the player's own pack: held in this browser only, never part of the site.
  function picsHTML(f) {
    return (PICS[f.id] || []).filter(p => /^data:image\//.test(p.data || '')).map(p =>
      `<figure class="media"><img src="${esc(p.data)}" alt="${esc(p.caption || f.name)}" data-act="zoomimg">`
      + `<figcaption class="mcap">${esc(p.caption || '')}${p.page ? ` · <a href="${esc(p.page)}" target="_blank" rel="noopener noreferrer">${esc(p.credit || 'source')}</a>` : ''}</figcaption></figure>`).join('');
  }
  function packDB(mode, run) {
    return new Promise((ok, fail) => {
      const req = indexedDB.open('companion-pictures', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('packs');
      req.onerror = () => fail(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction('packs', mode), r = run(tx.objectStore('packs'));
        tx.oncomplete = () => { req.result.close(); ok(r.result); };
        tx.onerror = () => fail(tx.error);
      };
    });
  }
  async function loadPack(file) {
    let pack;
    try { pack = JSON.parse(await file.text()); } catch (e) { return toast("That file isn't a picture pack"); }
    if (!pack || pack.game !== G.slug || !pack.pictures) return toast("That pack isn't for this game");
    try {
      await packDB('readwrite', st => st.put(pack.pictures, G.slug));
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    } catch (e) { toast('Pictures loaded for now, but this browser is not saving them'); PICS = pack.pictures; return render(); }
    PICS = pack.pictures; render(); toast(`Pictures loaded for ${Object.keys(PICS).length} entries`);
  }
  function tutorialHTML(f) {
    const t = f.tutorial;
    if (!t || !Array.isArray(t.steps) || !t.steps.length) {
      return hintHTML((f.hints || [])[3] || '') + (f.video ? mediaHTML(f.video, 'Walkthrough') : '');
    }
    let h = '';
    if (t.needs && t.needs.length) h += `<div class="needs"><b>Before you start:</b> ${t.needs.map(x => `<span class="b">${esc(x)}</span>`).join(' ')}</div>`;
    if (f.video) h += mediaHTML(f.video, 'Whole quest');
    h += `<ol class="steps">${t.steps.map(st => `<li>${hintHTML(st.text)}${mediaHTML(st.image)}${mediaHTML(st.video)}</li>`).join('')}</ol>`;
    if (t.mistakes && t.mistakes.length) h += `<div class="tips"><b>Where people get stuck</b><ul>${t.mistakes.map(x => `<li>${hintHTML(x)}</li>`).join('')}</ul></div>`;
    if (t.controls && t.controls.length) h += `<div class="tips"><b>Controls (HD)</b><ul>${t.controls.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div>`;
    return h;
  }

  function mapFigure(mapId, marks = {}, interactive = true) {
    const m = MAP[mapId];
    if (!m) return `<p class="muted small">No map of this place yet.</p>`;
    // Marker sizes are fractions of the image width, so they look the same at any resolution.
    const W = m.width || 1000, H = m.height || 1000, s = W / 40;
    let svg = '';
    if (marks.region) {
      const r = marks.region;
      svg += `<circle cx="${r.x * W}" cy="${r.y * H}" r="${(r.r || 0.1) * W}" fill="rgba(227,181,77,.20)" stroke="#e3b54d" stroke-width="${W / 260}" stroke-dasharray="${W / 90} ${W / 130}"/>`;
    }
    const lms = marks.landmarks || [];
    for (const l of lms) {
      if (lms.length === 1) svg += `<circle cx="${l.x * W}" cy="${l.y * H}" r="${s * 1.6}" fill="none" stroke="#7cc7e8" stroke-width="${s / 4}" opacity=".8"/>`;
      svg += `<circle cx="${l.x * W}" cy="${l.y * H}" r="${s * 0.5}" fill="#7cc7e8" stroke="#08141a" stroke-width="${s / 5}"/>`;
      if (marks.labels) svg += `<text x="${l.x * W + s * 0.8}" y="${l.y * H + s * 0.4}" font-size="${s * (lms.length === 1 ? 1.2 : 0.95)}" fill="#fff" stroke="#000" stroke-width="${s / 4}" paint-order="stroke" font-family="sans-serif">${esc(l.name)}</text>`;
    }
    if (marks.pin) {
      const p = marks.pin;
      svg += `<circle cx="${p.x * W}" cy="${p.y * H}" r="${s * 1.4}" fill="none" stroke="#ee7a72" stroke-width="${s / 4}" opacity=".8"/>`
           + `<circle cx="${p.x * W}" cy="${p.y * H}" r="${s * 0.5}" fill="#ee7a72" stroke="#fff" stroke-width="${s / 5}"/>`;
    }
    const cap = esc(m.title) + (marks.pin && marks.pin.approx ? ' · pin is approximate' : '');
    // Maps that print other collectibles' positions stay blurred until the player taps them.
    const veiled = m.markers && !S.s.markers && !unveiled.has(mapId);
    const attrs = veiled ? ` data-act="unveil" data-map="${esc(mapId)}"`
      : interactive ? ` data-act="map" data-map="${esc(mapId)}" data-marks="${esc(JSON.stringify(marks))}"` : '';
    const veil = veiled ? `<div class="veil"><b>This map shows other items' locations</b><span>Tap to show it</span></div>` : '';
    return `<figure class="mapfig${veiled ? ' veiled' : ''}"${attrs}><img src="${esc(m.file)}" alt="${esc(m.title)} map" width="${W}" height="${H}" loading="lazy">`
      + `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${svg}</svg><figcaption class="cap">${cap}</figcaption>${veil}</figure>`;
  }

  function section(title, facts, opts = {}) {
    if (!facts.length && !opts.always) return '';
    const head = `<h2>${esc(title)} <span class="count">${facts.length}</span></h2>`;
    const intro = opts.intro ? `<p class="muted small">${opts.intro}</p>` : '';
    const key = opts.key || title;
    const cut = opts.limit && facts.length > opts.limit + 2 && !revealed.has('more-' + key);
    const shown = cut ? facts.slice(0, opts.limit) : facts;
    let list = shown.length ? shown.map(card).join('') : `<p class="empty">${esc(opts.empty || 'Nothing here.')}</p>`;
    if (cut) list += `<button class="btn" style="width:100%" data-act="reveal" data-key="more-${esc(key)}">Show ${facts.length - opts.limit} more</button>`;
    return head + intro + list;
  }

  function futureSection(title, facts, key) {
    if (!facts.length) return '';
    if (S.s.future || revealed.has(key)) return section(title, sortFacts(facts));
    return `<h2>${esc(title)} <span class="count">${facts.length}</span></h2>
      <p class="muted small">${facts.length} later in the game. Hidden so you only see what you've reached. <button class="link" data-act="reveal" data-key="${esc(key)}">Show names</button></p>`;
  }

  // ---------------------------------------------------------------- views
  function stepLocks(m) { return sortFacts(FACTS.filter(f => status(f) === 'open' && closesOf(f).includes(m.id))); }
  function stepCard(m, only) {
    const lost = stepLocks(m);
    const tone = m.pointOfNoReturn || lost.length ? 'red' : m.warning ? 'amber' : '';
    let html = `<div class="card ${tone}"><h3>${esc(m.label)}</h3>`;
    if (m.pointOfNoReturn) html += '<p class="small"><b>Point of no return.</b></p>';
    if (m.warning) html += `<p class="small">${esc(m.warning)}</p>`;
    html += lost.length
      ? `<p class="small"><b>Doing this locks ${lost.length} thing${lost.length > 1 ? 's' : ''}</b>: ${lost.map(f => esc(f.name)).join(', ')}.</p>`
      : '<p class="small muted">Doing this locks nothing you can get now.</p>';
    if (m.prep) html += `<p class="small"><b>Be ready:</b> ${esc(m.prep)}</p>`;
    if (m.check) html += `<details class="src"><summary>How to tell you've done it</summary><p>${esc(m.check)}</p></details>`;
    html += `<div class="row" style="margin-top:8px"><button class="btn${only ? ' primary' : ''}" data-act="advance" data-to="${esc(m.id)}">I've done this</button></div>`;
    return html + '</div>';
  }
  function renderNow() {
    const open = FACTS.filter(f => status(f) === 'open');
    const next = nextSteps(), here = frontier();
    const shown = new Set();
    const take = fs => { const out = sortFacts(fs.filter(f => !shown.has(f.id))); out.forEach(f => shown.add(f.id)); return out; };

    const urgent = take(open.filter(closingNext));
    const choices = take(open.filter(f => f.availability === 'choice'));
    const closingLater = take(open.filter(f => closesOf(f).length));
    const easyMiss = take(open.filter(f => f.discover === 'hidden' || f.discover === 'obscure'));
    const gear = take(open.filter(f => groupOf(f) === 'gear' && (f.value || 0) >= 2));

    let html = '';
    if (!FACTS.length) html += `<div class="notice">Research is still in progress. There are no tracked entries yet.</div>`;
    html += `<div class="card"><div class="eyebrow">Latest story progress</div>${here.map(m => `<div class="big">${esc(m.label)}</div>`).join('')}
      <p class="muted small">${S.st.length} of ${G.milestones.length} story steps done.</p>
      <button class="btn" data-act="nav" data-to="more">Change</button></div>`;
    if (next.length) {
      html += `<h2>${next.length > 1 ? 'You could do next' : 'Next up'} <span class="count">${next.length}</span></h2>`;
      if (next.length > 1) html += '<p class="muted small">In any order. Pick whichever you like.</p>';
      html += next.map(m => stepCard(m, next.length === 1)).join('');
    } else html += '<div class="card green"><p style="margin:0">Every story step is done.</p></div>';

    html += section('Gone if you take the next step', urgent, { intro: 'Get these first.' });
    html += section('Choices open now', choices, { intro: 'Mutually exclusive. Picking one rules out the others.' });
    html += section('Missable later', closingLater, { intro: 'Not urgent yet, but these close at a later step.', limit: 5 });
    html += section('Easy to miss, open now', easyMiss, { intro: 'Things you might not find just by exploring. Most valuable first.', limit: 5 });
    html += section('Gear worth getting now', gear, { limit: 5 });

    const rest = open.filter(f => !shown.has(f.id));
    const byArea = {};
    rest.forEach(f => { (byArea[f.area] = byArea[f.area] || []).push(f); });
    const areaIds = Object.keys(byArea).sort((a, b) => byArea[b].length - byArea[a].length);
    html += `<h2>Everything else open now <span class="count">${rest.length}</span></h2>`;
    html += areaIds.length
      ? `<div class="arealist">${areaIds.map(id => `<a class="area" href="#area/${encodeURIComponent(id)}"><span class="dot grey"></span><div><div class="n">${esc(AREA[id] ? AREA[id].name : id)}</div><div class="s">${byArea[id].length} open</div></div><span class="go">›</span></a>`).join('')}</div>`
      : `<p class="empty">Nothing else open right now.</p>`;
    return html;
  }

  function areaInfo(a) {
    const facts = FACTS.filter(f => f.area === a.id);
    const open = facts.filter(f => status(f) === 'open');
    const urgent = open.filter(closingNext);
    const later = open.filter(f => closesOf(f).length && !closingNext(f));
    const unverified = open.filter(f => f.confidence !== 'confirmed').length;
    const many = n => (n > 1 ? 's' : '');
    let level, short, verdict;
    if (urgent.length) {
      const by = [...new Set(urgent.flatMap(closesOf))].filter(id => nextSteps().some(m => m.id === id));
      level = 'red'; short = `${urgent.length} at risk on the next step`;
      verdict = `Not yet. ${urgent.length} thing${many(urgent.length)} here ${urgent.length > 1 ? 'are' : 'is'} gone once you do: ${by.map(mlabel).join(' or ')}.`;
    } else if (later.length) {
      level = 'amber'; short = `${open.length} open · ${later.length} missable later`;
      verdict = `Yes, for now. ${later.length} thing${many(later.length)} here can be lost later, at: ${[...new Set(later.flatMap(closesOf))].map(mlabel).join(', ')}.`;
    } else if (open.length) {
      level = 'grey'; short = `${open.length} open · safe to come back`;
      verdict = `Yes. ${open.length} thing${many(open.length)} left here, and you can come back for all of them.`;
    } else {
      level = 'green'; short = 'Nothing left here for now';
      verdict = "Yes. You've got everything available here for now.";
    }
    if (unverified) verdict += ` (${unverified} of these ${unverified > 1 ? 'are' : 'is'} unverified.)`;
    return { facts, open, urgent, level, short, verdict };
  }

  function renderAreas() {
    const reached = (G.areas || []).filter(a => allDone(a.opens));
    const ahead = (G.areas || []).filter(a => !allDone(a.opens));
    const worlds = MAPS.worlds || [];
    let html = worlds.length ? `<div class="chips"><button class="chip${areasView === 'list' ? ' on' : ''}" data-act="aview" data-v="list">List</button><button class="chip${areasView === 'map' ? ' on' : ''}" data-act="aview" data-v="map">World map</button></div>` : '';
    if (areasView === 'map' && worlds.length) return html + renderWorldView();
    html += '<h2>Can I safely leave?</h2><p class="muted small">Leaving an area is safe unless something there closes on a next step. Tap an area for its checklist.</p>';
    let lastGroup = null;
    html += '<div class="arealist">';
    for (const a of reached) {
      if (a.group && a.group !== lastGroup) { html += `<div class="grouphead">${esc(a.group)}</div>`; lastGroup = a.group; }
      const info = areaInfo(a);
      html += `<a class="area" href="#area/${encodeURIComponent(a.id)}"><span class="dot ${info.level}"></span><div><div class="n">${esc(a.name)}</div><div class="s">${esc(info.short)}</div>${a.about ? `<div class="about">${esc(a.about)}</div>` : ''}</div><span class="go">›</span></a>`;
    }
    html += '</div>';
    if (ahead.length) {
      html += S.s.future || revealed.has('areas')
        ? `<h2>Not reached yet <span class="count">${ahead.length}</span></h2><div class="arealist">${ahead.map(a => `<a class="area" href="#area/${encodeURIComponent(a.id)}"><span class="dot grey"></span><div><div class="n">${esc(a.name)}</div><div class="s">Opens at ${esc(names(a.opens))}</div></div><span class="go">›</span></a>`).join('')}</div>`
        : `<p class="muted small" style="margin-top:16px">${ahead.length} more areas later in the game. <button class="link" data-act="reveal" data-key="areas">Show names</button></p>`;
    }
    return html;
  }

  // ---------------------------------------------------------------- world maps (drawn, no images)
  function pillarColor(p) {
    const t = `${p.label} ${p.area || ''}`.toLowerCase();
    return /faron|green/.test(t) ? '#5fd38a' : /eldin|red/.test(t) ? '#ff6b57' : /lanayru|yellow/.test(t) ? '#ffd04d' : '#ffffff';
  }
  function worldSVG(wid, opts = {}) {
    const w = WORLD[wid];
    if (!w) return '';
    const W = 1000, H = Math.round(W / (w.aspect || 1.6)), sky = w.style !== 'land';
    let svg = `<svg class="world" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(w.title)}">`
      + (sky ? `<defs><linearGradient id="sky-${esc(wid)}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3a78bd"/><stop offset="1" stop-color="#a3cdee"/></linearGradient></defs><rect width="${W}" height="${H}" fill="url(#sky-${esc(wid)})"/>`
             : `<rect width="${W}" height="${H}" fill="#cbbb8e"/>`);
    const wanted = [];                              // labels, placed after all shapes so none overlap
    const mini = !!(opts.highlight || opts.at);
    for (const p of w.places || []) {
      const x = p.x * W, y = p.y * H, r = Math.max(10, (p.r || 0.02) * W);
      const a = p.area ? AREA[p.area] : null;
      const reached = !a || allDone(a.opens);
      const named = reached || S.s.future || revealed.has('areas');
      const hl = opts.highlight && p.area === opts.highlight;
      let shape;
      if (p.kind === 'cloud') shape = `<ellipse cx="${x}" cy="${y}" rx="${r * 1.4}" ry="${r}" fill="#eef2f6" opacity=".9"/>`;
      else if (p.kind === 'pillar') shape = `<rect x="${x - 7}" y="${y - r * 2}" width="14" height="${r * 2}" fill="${pillarColor(p)}" opacity=".85"/><circle cx="${x}" cy="${y}" r="10" fill="${pillarColor(p)}"/>`;
      else if (p.kind === 'town') shape = `<circle cx="${x}" cy="${y}" r="${r}" fill="#8fbf6a" stroke="#f4e3a1" stroke-width="6"/>`;
      else if (p.kind === 'dungeon') shape = `<rect x="${x - r * 0.75}" y="${y - r * 0.75}" width="${r * 1.5}" height="${r * 1.5}" rx="5" fill="#6b5a4a" stroke="#f4e3a1" stroke-width="3"/>`;
      else if (p.kind === 'region') shape = `<circle cx="${x}" cy="${y}" r="${r}" fill="${sky ? '#ffffff' : '#6f9a4f'}" opacity=".4"/>`;
      else shape = `<circle cx="${x}" cy="${y}" r="${r}" fill="${sky ? '#7fae5c' : '#8a9a5b'}" stroke="#40592f" stroke-width="2"/>`;
      if (!reached) shape = `<g opacity=".35">${shape}</g>`;
      let extra = '';
      if (hl) extra += `<circle cx="${x}" cy="${y}" r="${r + 18}" fill="none" stroke="#ee7a72" stroke-width="7"/>`;
      if (opts.status && a && reached) {
        const lv = areaInfo(a).level;
        extra += `<circle cx="${x + r * 0.8}" cy="${y - r * 0.8}" r="10" style="fill:var(--${lv === 'grey' ? 'muted' : lv})" stroke="#000" stroke-opacity=".5" stroke-width="2"/>`;
      }
      const g = shape + extra;
      svg += a && opts.links ? `<a href="#area/${encodeURIComponent(a.id)}">${g}</a>` : g;
      // Small "where is it" maps only name the place itself and what you'd steer by.
      if (named && (!mini || hl || p.kind === 'town' || p.kind === 'pillar')) {
        wanted.push({ x, y, r, hl, text: mini && p.kind === 'pillar' ? p.label.replace(/^To | \(.*\)$/g, '') : p.label, rank: hl ? 0 : p.kind === 'town' ? 1 : p.area ? 2 : p.kind === 'pillar' ? 3 : 4 });
      }
    }
    if (opts.at) svg += `<circle cx="${opts.at.x * W}" cy="${opts.at.y * H}" r="26" fill="none" stroke="#ee7a72" stroke-width="7"/>`;
    return svg + placeLabels(wanted, W, H) + '</svg>';
  }
  // Try below, above, right, left, then further out; a label with no free spot is left off (the shape
  // still links to the place), so names never sit on top of each other.
  function placeLabels(wanted, W, H) {
    const taken = [];
    let out = '';
    for (const l of wanted.sort((a, b) => a.rank - b.rank)) {
      const fs = l.hl ? 34 : 27, wd = l.text.length * fs * 0.55, g = l.r + 8;
      const spots = [[0, g + fs], [0, -g], [g + wd / 2, fs / 3], [-g - wd / 2, fs / 3], [0, g + fs * 2.2], [0, -g - fs * 1.2]];
      for (let i = 0; i < spots.length; i++) {
        const cx = Math.min(W - wd / 2 - 4, Math.max(wd / 2 + 4, l.x + spots[i][0])), y = l.y + spots[i][1];
        const box = [cx - wd / 2, y - fs * 0.85, cx + wd / 2, y + fs * 0.25];
        if (box[1] < 0 || box[3] > H) continue;
        if (taken.some(t => box[0] < t[2] && box[2] > t[0] && box[1] < t[3] && box[3] > t[1])) continue;
        taken.push(box);
        out += `<text x="${cx}" y="${y}" text-anchor="middle" font-size="${fs}" font-weight="${l.hl ? 700 : 600}" fill="#fff" stroke="#0b1a26" stroke-width="6" paint-order="stroke" font-family="sans-serif">${esc(l.text)}</text>`;
        break;
      }
    }
    return out;
  }
  function locatorHTML(a) {
    const loc = a.locator;
    if (!loc) return '';
    if (loc.world && WORLD[loc.world]) {
      const inWorld = (WORLD[loc.world].places || []).some(p => p.area === a.id);
      return `<div class="worldwrap mini">${worldSVG(loc.world, inWorld ? { highlight: a.id } : { at: loc })}</div><p class="muted small" style="margin:4px 0 0">Where it is: ${esc(WORLD[loc.world].title)}</p>`;
    }
    if (loc.landmark && LM[loc.landmark]) {
      const l = LM[loc.landmark];
      return mapFigure(loc.map || l.map, { landmarks: [l], labels: true });
    }
    return '';
  }
  function renderWorldView() {
    const worlds = MAPS.worlds || [];
    if (!worldSel || !WORLD[worldSel]) worldSel = worlds[0].id;
    let html = `<div class="chips" style="padding-top:4px">${worlds.map(w => `<button class="chip${w.id === worldSel ? ' on' : ''}" data-act="world" data-w="${esc(w.id)}">${esc(w.title)}</button>`).join('')}</div>`;
    html += `<div class="worldwrap">${worldSVG(worldSel, { links: true, status: true })}</div>`;
    html += `<p class="muted small"><span class="dot red inline"></span> something here closes on a next step · <span class="dot amber inline"></span> missable later · <span class="dot grey inline"></span> things left, safe to come back · <span class="dot green inline"></span> nothing left for now. Faded places aren't reached yet. Tap a place for its checklist.</p>`;
    const w = WORLD[worldSel];
    if (w.source) html += `<p class="muted small">Drawn from positions: ${w.source.url ? `<a href="${esc(w.source.url)}" target="_blank" rel="noopener noreferrer">${esc(w.source.name || 'source')}</a>` : esc(w.source.name || '')}</p>`;
    return html;
  }

  // ---------------------------------------------------------------- inventory
  function memberState(m) {
    if (m.item) {
      const it = ITEM[m.item];
      return { name: it ? it.name : titleCase(m.item), st: it && list(it.obtained).length && allDone(it.obtained) ? 'have' : 'later', weight: 1, item: true, opens: it && it.obtained };
    }
    const f = FACT[m.fact];
    if (!f) return null;
    const st = status(f);
    return { f, name: f.name, st: st === 'done' ? 'have' : st === 'open' ? 'open' : st === 'future' ? 'later' : 'lost', weight: m.weight || 1, group: f.group, opens: f.window && f.window.opens };
  }
  function lineStats(line) {
    const ms = (line.members || []).map(memberState).filter(Boolean);
    const rank = { have: 0, open: 1, later: 2, lost: 3 }, byGroup = new Map(), units = [];
    for (const m of ms) {
      if (!m.group) { units.push(m); continue; }          // a choice group counts once, at its best state
      const prev = byGroup.get(m.group);
      if (!prev) { byGroup.set(m.group, m); units.push(m); }
      else if (rank[m.st] < rank[prev.st]) { units[units.indexOf(prev)] = m; byGroup.set(m.group, m); }
    }
    const sum = sts => units.filter(u => sts.includes(u.st)).reduce((a, u) => a + u.weight, 0);
    return { ms, have: sum(['have']), open: sum(['open']), later: sum(['later']), lost: sum(['lost']), total: sum(['have', 'open', 'later', 'lost']) };
  }
  function findLine(label) {
    for (const s of (COL && COL.sections) || []) for (const l of s.lines) if (l.label === label) return l;
    return null;
  }
  function renderInventory() {
    if (!COL) return '<p class="empty">No inventory list for this game yet.</p>';
    let html = '';
    const h = COL.hearts;
    if (h) {
      const hc = findLine(h.containers), hp = findLine(h.pieces);
      if (hc && hp) {
        const a = lineStats(hc), b = lineStats(hp), per = h.perHeart || 4;
        const mine = S.claim != null ? S.claim : b.have;
        const now = h.base + a.have + Math.floor(mine / per), extra = mine % per;
        const todo = unmatched(), over = mine < b.have ? b.have - mine : 0;
        const cands = todo ? sortFacts(b.ms.filter(m => m.f && m.st === 'open').map(m => m.f)) : [];
        const full = h.base + a.total + Math.floor(b.total / per);
        html += `<div class="card"><div class="eyebrow">Hearts</div><div class="big">${now}${extra ? ` <span class="muted small">+ ${extra}/${per} of a heart</span>` : ''} <span class="muted small">of ${full} at most</span></div>
          <p class="muted small">${a.open || b.open ? `Available now and not ticked: ${a.open ? `${a.open} Heart Container${a.open > 1 ? 's' : ''}` : ''}${a.open && b.open ? ', ' : ''}${b.open ? `${b.open} Piece${b.open > 1 ? 's' : ''} of Heart` : ''}.` : 'Nothing heart-related is waiting for you right now.'}</p>
          <div class="row count"><label>I have <input type="number" inputmode="numeric" min="${h.base}" max="${full}" value="${now}" id="hearts-n"> hearts</label>
          <label>and <input type="number" inputmode="numeric" min="0" max="${per - 1}" value="${extra}" id="hearts-p"> pieces</label>
          <button class="btn" data-act="hearts">Apply</button></div>
          <p class="muted small" style="margin:6px 0 0">As on your heart meter: full hearts, plus the pieces in the part-filled one.</p>
          ${invMsg.hearts ? `<p class="notice" style="margin-top:8px">${esc(invMsg.hearts)}</p>` : ''}
          ${over ? `<p class="notice" style="margin-top:8px">You've ticked ${over} more piece${over > 1 ? 's' : ''} than your meter shows. Untick what you don't have.</p>` : ''}</div>`;
        if (todo) {
          html += `<h2 class="heartText">● ${todo} piece${todo > 1 ? 's' : ''} to match <span class="count">${cands.length} could be yours</span></h2>
            <p class="muted small">Tick the ones you've already got.${todo > cands.length ? ' There are fewer here than you need, so your story progress (under More) may be behind.' : ''}</p>
            ${cands.map(card).join('')}`;
        }
      }
    }
    html += `<p class="muted small">What a full inventory looks like, and where you stand. Things later in the game are greyed out by name only. Tap a line for its entries.</p>`;
    COL.sections.forEach((sec, si) => {
      html += `<h2>${esc(sec.title)}</h2>`;
      sec.lines.forEach((line, li) => { html += invLine(line, `${si}-${li}`); });
    });
    return html;
  }
  function invLine(line, key) {
    const st = lineStats(line), open = invOpen.has(key);
    const pct = v => (st.total ? (100 * v / st.total) : 0).toFixed(1);
    const bits = [];
    if (st.open) bits.push(`<span class="amberText">${st.open} available now</span>`);
    if (st.later) bits.push(`${st.later} later`);
    if (st.lost) bits.push(`${st.lost} missed`);
    let html = `<div class="invline${open ? ' open' : ''}"><button class="invhead" data-act="invline" data-key="${key}">
      <span class="n">${esc(line.label)}</span><span class="frac">${st.have}<span class="muted"> / ${st.total}</span></span>
      <span class="bar"><i style="width:${pct(st.have)}%"></i><i class="o" style="width:${pct(st.open)}%"></i></span>
      <span class="s">${bits.join(' · ') || (st.have === st.total ? 'Complete' : '')}</span></button>`;
    if (!open) return html + '</div>';
    html += '<div class="invbody">';
    if (line.note) html += `<p class="muted small">${esc(line.note)}</p>`;
    if (line.chain) {
      html += `<div class="chain">${st.ms.map(m => `<span class="step s-${m.st}">${m.st === 'have' ? '✓ ' : ''}${esc(m.name)}</span>`).join('<span class="arrow">→</span>')}</div>`;
    }
    if (line.count) {
      html += `<div class="row count"><label>I have <input type="number" inputmode="numeric" min="0" max="${st.total}" value="${st.have}" id="cnt-${key}"></label><button class="btn" data-act="invcount" data-key="${key}">Apply</button></div>`;
    }
    if (invMsg[key]) html += `<p class="notice" style="margin-top:6px">${esc(invMsg[key])}</p>`;
    const facts = st.ms.filter(m => m.f);
    const openF = facts.filter(m => m.st === 'open'), haveF = facts.filter(m => m.st === 'have');
    html += openF.map(m => card(m.f)).join('') + haveF.map(m => card(m.f)).join('');
    const later = st.ms.filter(m => m.st === 'later'), lost = st.ms.filter(m => m.st === 'lost');
    if (later.length) html += `<p class="muted small">Later: ${later.map(m => `${esc(m.name)}${m.opens ? ` <span class="muted">(${esc(names(m.opens))})</span>` : ''}`).join(', ')}</p>`;
    if (lost.length) html += `<p class="muted small">Missed or ruled out: ${lost.map(m => esc(m.name)).join(', ')}</p>`;
    if (!line.chain && st.ms.some(m => m.item && m.st === 'have')) html += `<p class="muted small">Have: ${st.ms.filter(m => m.item && m.st === 'have').map(m => esc(m.name)).join(', ')}</p>`;
    return html + '</div></div>';
  }
  function lineByKey(key) {
    const [si, li] = key.split('-').map(Number);
    return COL && COL.sections[si] && COL.sections[si].lines[li];
  }
  function applyCount(key, n) {
    const line = lineByKey(key);
    if (!line || !Number.isFinite(n) || n < 0) return;
    const st = lineStats(line), avail = st.have + st.open;
    const tickAll = () => {
      let ambiguous = 0;
      for (const m of st.ms) {
        if (m.st !== 'open' || !m.f) continue;
        if (m.group) { ambiguous++; continue; }        // which ending? the player has to pick
        if (!DONE.has(m.f.id)) S.d.push(m.f.id);
      }
      save();
      return ambiguous;
    };
    let msg;
    if (n > avail) {
      const amb = tickAll();
      msg = `That's more than the ${avail} available at this point in your story progress, so everything available is ticked. Are you further along? You can change your story progress under More.${amb ? ' Tick the ending you did on the choice quests below.' : ''}`;
    } else if (n === avail) {
      const amb = tickAll();
      msg = amb ? 'Ticked. For the choice quests below, tick the ending you did.' : 'All ticked.';
    } else if (n === st.have) msg = 'That already matches what\'s ticked.';
    else if (n < st.have) msg = `You've ticked ${st.have}. Untick the ones you haven't got below.`;
    else msg = `Tick ${n - st.have} more of the ones below. Not sure which? Open a card and tap "Show a nudge": it describes the thing without saying where.`;
    invMsg[key] = msg;
    keepScrollRender();
  }
  // "I have N hearts and P pieces" -> Heart Containers + Pieces of Heart. Containers come from bosses,
  // so every one available at the player's progress is assumed had; the rest of the meter is pieces.
  function applyHearts(hearts, pieces) {
    const h = COL.hearts, hc = findLine(h.containers), hp = findLine(h.pieces);
    if (!hc || !hp || !Number.isFinite(hearts) || !Number.isFinite(pieces)) return;
    const per = h.perHeart || 4, cs = lineStats(hc);
    const containers = cs.have + cs.open;
    const total = (hearts - h.base - containers) * per + pieces;
    if (total < 0) {
      invMsg.hearts = `That's fewer than the ${h.base} you start with plus the ${containers} Heart Container${containers === 1 ? '' : 's'} from bosses at this point in your story progress. Check the numbers, or your story progress under More.`;
      return keepScrollRender();
    }
    const hps = lineStats(hp);
    if (total > hps.total) {
      invMsg.hearts = `That works out to ${total} Pieces of Heart, and the game only has ${hps.total}. Check the numbers.`;
      return keepScrollRender();
    }
    for (const m of cs.ms) if (m.f && m.st === 'open' && !DONE.has(m.f.id)) S.d.push(m.f.id);
    S.claim = total;
    save();
    invMsg.hearts = `Saved: ${hearts} hearts and ${pieces} piece${pieces === 1 ? '' : 's'}. That's ${containers} Heart Container${containers === 1 ? '' : 's'} from bosses (ticked) and ${total} Piece${total === 1 ? '' : 's'} of Heart.`;
    keepScrollRender();
  }
  function lineKeys() {
    const out = {};
    ((COL && COL.sections) || []).forEach((s, si) => s.lines.forEach((l, li) => { out[`${si}-${li}`] = l; }));
    return out;
  }
  function keepScrollRender() { const y = scrollY; render(); scrollTo(0, y); }

  function renderArea(id) {
    const a = AREA[id];
    if (!a) return '<p class="empty">Unknown area.</p>';
    const info = areaInfo(a);
    let html = `<p style="margin-top:14px"><a href="#areas">‹ All areas</a></p><h2 style="font-size:1.3rem;margin-top:6px">${esc(a.name)}</h2>`;
    // Where it is and how to get there stays hidden for places not reached yet, unless asked.
    const known = allDone(a.opens) || S.s.future || revealed.has('about-' + id);
    if (!known) {
      html += `<div class="card small">You haven't reached this place yet. <button class="link" data-act="reveal" data-key="about-${esc(id)}">Show where it is (minor story spoiler)</button></div>`;
    } else if (a.about || a.getThere || a.locator) {
      html += `<div class="card small">${a.about ? `<p>${esc(a.about)}</p>` : ''}${a.getThere ? `<p style="margin:0"><b>Getting there:</b> ${esc(a.getThere)}</p>` : ''}${locatorHTML(a)}</div>`;
    }
    html += `<div class="card ${info.level === 'grey' ? '' : info.level}"><div class="eyebrow">Can I safely leave?</div><p style="margin:0">${esc(info.verdict)}</p></div>`;
    const changes = (a.changes || []).filter(ch => mi(ch.at) != null);
    for (const ch of changes.filter(ch => has(ch.at))) {
      html += `<div class="card small"><b>Changed at ${esc(mlabel(ch.at))}:</b> ${esc(ch.note)}</div>`;
    }
    const upcoming = changes.filter(ch => !has(ch.at));
    if (upcoming.length) {
      html += S.s.future || revealed.has('chg-' + id)
        ? upcoming.map(ch => `<div class="card amber small"><b>Changes at ${esc(mlabel(ch.at))}:</b> ${esc(ch.note)}</div>`).join('')
        : `<div class="card small">This area changes later in the game, so some of it is worth a revisit. <button class="link" data-act="reveal" data-key="chg-${esc(id)}">Show how (minor story spoiler)</button></div>`;
    }
    const maps = (a.maps || []).filter(mid => MAP[mid]);
    if (maps.length) {
      html += `<div class="row" style="margin:6px 0">${maps.map(mid => `<button class="btn" data-act="mapall" data-map="${esc(mid)}">Map: ${esc(MAP[mid].title)}</button>`).join('')}</div>`;
    }
    html += section('Gone if you take the next step', sortFacts(info.urgent));
    html += section('Open now', sortFacts(info.open.filter(f => !info.urgent.includes(f))), { always: true, empty: 'Nothing open here right now.' });
    html += futureSection('Coming later', byStatus(info.facts, 'future'), 'area-' + id);
    const done = byStatus(info.facts, 'done'), lost = info.facts.filter(f => ['missed', 'locked'].includes(status(f)));
    html += section('Missed', lost);
    if (done.length) html += revealed.has('done-' + id)
      ? section('Done', done)
      : `<p class="muted small">${done.length} done. <button class="link" data-act="reveal" data-key="done-${esc(id)}">Show</button></p>`;
    return html;
  }

  function renderLists() {
    const groups = [...new Set((G.types || []).map(t => t.group).filter(Boolean))];
    const gchips = ['all', ...groups, 'postgame'].map(g =>
      `<button class="chip${listGroup === g ? ' on' : ''}" data-act="lgroup" data-g="${esc(g)}">${esc(g === 'all' ? 'All' : g === 'postgame' ? 'Postgame' : groupLabel(g))}</button>`).join('');
    let html = `<div class="chips">${gchips}</div>`;

    if (listGroup === 'postgame') {
      const left = FACTS.filter(f => !['done', 'missed', 'locked'].includes(status(f)));
      const before = left.filter(f => f.postgame === false);
      const after = left.filter(f => f.postgame === true);
      const unknown = left.filter(f => f.postgame == null);
      if (G.postgameNote) html += `<div class="card small">${esc(G.postgameNote)}</div>`;
      html += section('Get before the ending', sortFacts(before.filter(f => status(f) === 'open')), { intro: 'Not obtainable after the ending.' });
      html += futureSection('Get before the ending (later in the game)', before.filter(f => status(f) === 'future'), 'pg-before');
      html += section('Cleanup after the ending', sortFacts(after.filter(f => status(f) === 'open')), { intro: 'Safe to leave for after the main story.' });
      html += futureSection('Cleanup after the ending (later in the game)', after.filter(f => status(f) === 'future'), 'pg-after');
      html += section('Unknown after the ending', sortFacts(unknown));
      return html;
    }

    const schips = [['open', 'Open now'], ['future', 'Upcoming'], ['done', 'Done'], ['missed', 'Missed'], ['all', 'All']]
      .map(([k, l]) => `<button class="chip${listStatus === k ? ' on' : ''}" data-act="lstatus" data-s="${k}">${l}</button>`).join('');
    html += `<div class="chips" style="padding-top:4px">${schips}</div>`;
    const pool = FACTS.filter(f => listGroup === 'all' || groupOf(f) === listGroup);
    const title = listGroup === 'all' ? 'Everything' : groupLabel(listGroup);
    if (listStatus === 'future') return html + futureSection(title + ': upcoming', byStatus(pool, 'future'), 'list-' + listGroup);
    if (listStatus === 'missed') return html + section(title + ': missed', sortFacts(pool.filter(f => ['missed', 'locked'].includes(status(f)))), { always: true, empty: 'Nothing missed.' });
    if (listStatus === 'all') {
      return html + section(title + ': open now', sortFacts(byStatus(pool, 'open')))
        + futureSection(title + ': upcoming', byStatus(pool, 'future'), 'list-' + listGroup)
        + section(title + ': done', sortFacts(byStatus(pool, 'done')))
        + section(title + ': missed', sortFacts(pool.filter(f => ['missed', 'locked'].includes(status(f)))));
    }
    return html + section(`${title}: ${listStatus === 'open' ? 'open now' : 'done'}`, sortFacts(byStatus(pool, listStatus)), { always: true, empty: 'Nothing here.' });
  }

  function renderMissables() {
    const risky = FACTS.filter(isRisky);
    let html = `<h2>Missables and choices</h2><p class="muted small">Everything that can be lost for good, every mutually exclusive choice, and every point of no return. Saying these exist isn't a spoiler, so they're always listed by name.</p>`;
    const ponr = G.milestones.filter(m => m.pointOfNoReturn);
    if (ponr.length) {
      html += `<h2>Points of no return <span class="count">${ponr.length}</span></h2>`;
      html += ponr.map(m => `<div class="card ${has(m.id) ? '' : 'red'} small"><b>${esc(m.label)}</b>${has(m.id) ? ' <span class="muted">(passed)</span>' : ''}${m.warning ? `<p style="margin:4px 0 0">${esc(m.warning)}</p>` : ''}</div>`).join('');
    }
    html += section('Open now: act before they close', sortFacts(byStatus(risky, 'open')), { always: true, empty: 'Nothing missable is open right now.' });
    html += futureSection('Later in the game', byStatus(risky, 'future'), 'missables');
    html += section('Missed or ruled out', sortFacts(risky.filter(f => ['missed', 'locked'].includes(status(f)))));
    const done = byStatus(risky, 'done');
    if (done.length) html += revealed.has('miss-done') ? section('Done', done)
      : `<p class="muted small">${done.length} done. <button class="link" data-act="reveal" data-key="miss-done">Show</button></p>`;
    return html;
  }

  function stepChecklist(steps) {
    // The "how to tell" text mentions items, so it stays folded: names only until asked.
    return `<div class="steplist">${G.milestones.map(m => `<div class="step-row"><label><input type="checkbox" data-act="pick" value="${esc(m.id)}"${steps.has(m.id) ? ' checked' : ''}> <b>${esc(m.label)}</b></label>
      ${m.check ? `<details class="src"><summary>How to tell</summary>${esc(m.check)}</details>` : ''}</div>`).join('')}</div>`;
  }
  const pickedSteps = () => [...document.querySelectorAll('input[data-act="pick"]:checked')].map(x => x.value);

  function renderMore() {
    const unverified = FACTS.filter(f => f.confidence !== 'confirmed').length;
    let html = '';
    const nPics = Object.keys(PICS).length;
    html += `<h2>Picture pack</h2><div class="card"><p class="small muted">${nPics ? `Pictures loaded for ${nPics} entries. They stay in this browser.` : 'Load your own picture file to see the spots. It stays in this browser and is never uploaded.'}</p>
      <div class="row"><label class="btn">${nPics ? 'Replace' : 'Load picture file'}<input type="file" accept=".json,application/json" id="packfile" hidden></label>${nPics ? '<button class="btn ghost" data-act="droppack">Remove pictures</button>' : ''}</div></div>`;
    if (!storageOK) html += `<div class="notice">This browser isn't saving progress (private browsing?). Export a backup before closing.</div>`;
    html += `<h2>Story progress</h2><div class="card"><p class="muted small">Tick what you've done, in whatever order you did it. Ticking a step also ticks what it needs. Saving new steps first checks whether anything gets locked.</p>
      ${stepChecklist(STEPS)}<div class="row" style="margin-top:10px"><button class="btn primary" data-act="move">Save progress</button></div></div>`;
    html += `<h2>Spoilers</h2><div class="card"><label class="switch"><input type="checkbox" data-act="future"${S.s.future ? ' checked' : ''}> Always show upcoming content by name</label>
      <label class="switch" style="margin-top:10px"><input type="checkbox" data-act="markers"${S.s.markers ? ' checked' : ''}> Show maps that mark other items without blurring them</label>
      <p class="muted small" style="margin:8px 0 0">Off: content you haven't reached shows as a count until you tap "Show names". Hints are always one tier at a time.</p></div>`;
    html += `<h2>How hints work</h2><div class="card small">
      <p><b>1 Nudge:</b> what to look for, or which tool or time of day matters. No place.</p>
      <p><b>2 Area:</b> the sub-area, with a highlighted region on the map.</p>
      <p><b>3 Spot:</b> the exact spot, with a pin.</p>
      <p style="margin:0"><b>4 Solution:</b> full steps, including what happens.</p>
      <p class="muted" style="margin:8px 0 0">Tap a ⌖ place name to see it on a map.</p></div>`;
    if (MAPS.maps.length) {
      html += `<h2>Maps</h2><div class="row">${MAPS.maps.map(m => `<button class="btn" data-act="mapall" data-map="${esc(m.id)}">${esc(m.title)}</button>`).join('')}</div>`;
    }
    html += `<h2>Backup</h2><div class="card">
      <p class="small muted">Progress is saved in this browser only. To move it to another device, export here and import there.</p>
      <div class="row"><button class="btn" data-act="export">Export code</button><button class="btn" data-act="import">Import code</button><button class="btn danger" data-act="reset">Reset progress</button></div></div>`;
    html += `<h2>About this data</h2><div class="card small">
      <p>${FACTS.length} tracked entries, ${G.milestones.length} story steps, ${(G.areas || []).length} areas. ${unverified ? `${unverified} entries are marked unverified, meaning sources disagree or only one source was found.` : 'Every entry is confirmed by at least two sources.'}</p>
      <p class="muted" style="margin:0">Researched ${esc(G.researchedOn || '')} for ${esc(G.platform || '')}. Each entry lists its sources.</p></div>`;
    return html;
  }

  function renderSetup() {
    const first = G.milestones[0];
    return `<div class="hero" style="padding-top:22px"><h1 style="font-size:1.4rem">Where are you in the game?</h1>
      <p class="muted">This is asked once. It decides what the tracker shows, so nothing past your point is listed. You can change it any time under More.</p></div>
      <div class="card"><h3>Starting fresh</h3><p class="muted small">Begin at: ${esc(first.label)}.</p>
        <button class="btn primary" data-act="setup" data-to="${esc(first.id)}">I'm just starting</button></div>
      <div class="card"><h3>Already playing</h3>
        <p class="muted small">Tick the furthest thing you've done. Everything it needs is ticked for you. These are names of places and dungeons only.</p>
        ${stepChecklist(new Set([first.id]))}
        <div class="row" style="margin-top:10px"><button class="btn primary" data-act="setup">Start from here</button></div></div>
      <div class="card"><h3>Have a backup code?</h3><p class="muted small">Restore progress you exported on another device.</p>
        <button class="btn" data-act="import">Import code</button></div>`;
  }

  // ---------------------------------------------------------------- actions
  function setSteps(ids, message) {
    S.st = ordered(withNeeds(ids)); if (!S.st.length) S.st = [G.milestones[0].id];
    save(); render(); toast(message);
  }
  // Apply a new set of steps, warning first if the newly added ones lock anything.
  function tryMove(ids) {
    const target = withNeeds(ids);
    const added = G.milestones.filter(m => target.has(m.id) && !has(m.id));
    if (!added.length) return setSteps([...target], 'Progress saved');
    const gone = new Set(added.map(m => m.id));
    const lost = sortFacts(FACTS.filter(f => status(f) === 'open' && closesOf(f).some(id => gone.has(id))));
    const warns = added.filter(m => m.pointOfNoReturn || m.warning);
    if (!lost.length && !warns.length) return setSteps([...target], 'Saved. Nothing was locked.');
    let html = '';
    for (const m of warns) html += `<div class="card red small"><b>${esc(m.label)}</b>${m.pointOfNoReturn ? ' is a point of no return.' : ''}${m.warning ? `<p style="margin:4px 0 0">${esc(m.warning)}</p>` : ''}</div>`;
    if (lost.length) {
      html += `<p>Doing <b>${esc(added.map(m => m.label).join(', '))}</b> means these are gone for good:</p><ul>${lost.map(f =>
        `<li><b>${esc(f.name)}</b> <span class="muted">· ${esc((TYPE[f.type] || {}).label || f.type)} · ${esc(AREA[f.area] ? AREA[f.area].name : f.area)}</span></li>`).join('')}</ul>`;
    }
    html += `<div class="row"><button class="btn" data-act="close">Not yet</button><button class="btn primary" data-act="confirm-move" data-to="${esc(ordered(target).join(' '))}">I've done it anyway</button></div>`;
    openDialog('Before you move on', html);
  }
  function refreshCards(id) {
    const f = FACT[id];
    if (!f) return;
    document.querySelectorAll(`.fact[data-id="${CSS.escape(id)}"]`).forEach(el => { el.outerHTML = card(f); });
  }
  // how: 'new' (just collected, so the meter goes up) or 'had' (one of the pieces already on it).
  function toggleDone(id, how) {
    const ticking = !DONE.has(id);
    // While pieces are unmatched a tick could mean either, so ask rather than guess.
    if (ticking && !how && unmatched() > 0 && isPiece(id)) {
      openDialog('Piece of Heart', `<p>Did you just get this one, or did you already have it?</p>
        <div class="row"><button class="btn primary" data-act="piece" data-id="${esc(id)}" data-how="had">Already had it</button>
        <button class="btn" data-act="piece" data-id="${esc(id)}" data-how="new">Just got it</button></div>
        <p class="muted small" style="margin-top:10px">"Already had it" matches one of the pieces on your meter. "Just got it" adds one to your meter.</p>`);
      return;
    }
    if (ticking) S.d.push(id);
    else S.d = S.d.filter(x => x !== id);
    save();
    if (HEART.has(id)) {
      // A tick beyond what the meter showed is a newly found piece, so the meter goes up with it.
      if (ticking && S.claim != null && isPiece(id)) {
        const hp = lineStats(pieceLine());
        S.claim = Math.min(hp.total, Math.max(how === 'new' ? S.claim + 1 : S.claim, hp.have));
        save();
      }
      delete invMsg.hearts;
      return keepScrollRender();
    }
    refreshCards(id);
    const f = FACT[id];
    if (f && f.group) (GROUPS[f.group] || []).forEach(o => refreshCards(o.id));
  }

  const b64e = s => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const b64d = s => new TextDecoder().decode(Uint8Array.from(atob(s.trim()), ch => ch.charCodeAt(0)));

  function openDialog(title, html) {
    $('dlg-title').textContent = title;
    $('dlg-body').innerHTML = html;
    const d = $('dlg');
    if (!d.open) d.showModal();
  }
  function closeDialog() { const d = $('dlg'); if (d.open) d.close(); }

  function showMap(mapId, marks) {
    const m = MAP[mapId];
    if (!m) return;
    openDialog(m.title, `<div class="mapscroll" data-act="zoom">${mapFigure(mapId, marks, false)}</div><p class="muted small" style="margin-top:8px">Tap the map to zoom.${m.source ? ` Map: <a href="${esc(m.source.url)}" target="_blank" rel="noopener noreferrer">${esc(m.source.name || 'source')}</a>.` : ''}</p>`);
  }
  function showAllLandmarks(mapId) {
    const lms = MAPS.landmarks.filter(l => l.map === mapId);
    showMap(mapId, { landmarks: lms, labels: true });
    if (lms.length) $('dlg-body').insertAdjacentHTML('beforeend', `<ul class="small">${lms.map(l => `<li><b>${esc(l.name)}</b>${l.inGame ? '' : ' <span class="muted">(not an in-game map name)</span>'}${l.look ? `: ${esc(l.look)}` : ''}</li>`).join('')}</ul>`);
  }
  function showLandmark(id) {
    const l = LM[id];
    if (!l) return toast('No map entry for that place yet');
    showMap(l.map, { landmarks: [l], labels: true });
    $('dlg-title').textContent = l.name;
    $('dlg-body').insertAdjacentHTML('beforeend', `${l.image ? mediaHTML(l.image, 'What it looks like') : ''}<p>${l.look ? esc(l.look) : ''}</p><p class="muted small">${l.inGame ? 'This name appears on the in-game map.' : 'This name is ours, not the game\'s.'}</p>`);
  }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const act = el.dataset.act;
    const factEl = el.closest('.fact');
    const fid = factEl && factEl.dataset.id;
    const keepScroll = fn => { const y = scrollY; fn(); scrollTo(0, y); };
    switch (act) {
      case 'done': toggleDone(fid); break;
      case 'piece': closeDialog(); toggleDone(el.dataset.id, el.dataset.how); break;
      case 'expand': expanded.has(fid) ? expanded.delete(fid) : expanded.add(fid); refreshCards(fid); break;
      case 'hint': S.h[fid] = Math.min(4, (Number(S.h[fid]) || 0) + 1); save(); expanded.add(fid); refreshCards(fid); break;
      case 'unhint': delete S.h[fid]; save(); refreshCards(fid); break;
      case 'lm': e.stopPropagation(); showLandmark(el.dataset.lm); break;
      case 'map': try { showMap(el.dataset.map, JSON.parse(el.dataset.marks || '{}')); } catch (err) { showMap(el.dataset.map, {}); } break;
      case 'mapall': showAllLandmarks(el.dataset.map); break;
      case 'zoom': el.classList.toggle('zoom'); break;
      case 'unveil': {
        // Re-render the dialog or the hint the map sits in, now unblurred.
        e.stopPropagation(); unveiled.add(el.dataset.map);
        if (fid) refreshCards(fid);
        else if ($('dlg').open) { const fig = el; fig.classList.remove('veiled'); fig.removeAttribute('data-act'); const v = fig.querySelector('.veil'); if (v) v.remove(); }
        break;
      }
      case 'close': closeDialog(); break;
      case 'advance': tryMove([...S.st, el.dataset.to]); break;
      case 'move': tryMove(pickedSteps()); break;
      case 'confirm-move': closeDialog(); setSteps(el.dataset.to.split(' '), 'Progress saved'); break;
      case 'reveal': revealed.add(el.dataset.key); keepScroll(render); break;
      case 'nav': location.hash = el.dataset.to; break;
      case 'lgroup': listGroup = el.dataset.g; render(); break;
      case 'lstatus': listStatus = el.dataset.s; render(); break;
      case 'aview': areasView = el.dataset.v; render(); break;
      case 'world': worldSel = el.dataset.w; render(); break;
      case 'invline': invOpen.has(el.dataset.key) ? invOpen.delete(el.dataset.key) : invOpen.add(el.dataset.key); keepScrollRender(); break;
      case 'hearts': applyHearts(parseInt($('hearts-n').value, 10), parseInt($('hearts-p').value, 10)); break;
      case 'invcount': { const inp = $('cnt-' + el.dataset.key); applyCount(el.dataset.key, parseInt(inp && inp.value, 10)); break; }
      case 'video': {
        const id = el.dataset.yt;
        if (!/^[A-Za-z0-9_-]{11}$/.test(id)) break;
        const q = `start=${Number(el.dataset.start) || 0}&end=${Number(el.dataset.end) || 0}&autoplay=1&rel=0&playsinline=1`;
        el.outerHTML = `<div class="vframe"><iframe src="https://www.youtube-nocookie.com/embed/${id}?${q}" title="Video clip" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>`;
        break;
      }
      case 'zoomimg': openDialog(el.alt || 'Picture', `<img src="${esc(el.currentSrc || el.src)}" alt="${esc(el.alt)}" referrerpolicy="no-referrer" style="width:100%;border-radius:10px">`); break;
      case 'pics': shownPics.add(fid); refreshCards(fid); break;
      case 'droppack': packDB('readwrite', st => st.delete(G.slug)).catch(() => {}); PICS = {}; render(); toast('Pictures removed'); break;
      case 'export':
        openDialog('Export progress', `<p class="small">Copy this code and import it on another device or address.</p><textarea readonly id="xcode">${esc(b64e(JSON.stringify(S)))}</textarea><div class="row" style="margin-top:8px"><button class="btn primary" data-act="copy">Copy</button></div>`);
        break;
      case 'copy': {
        const ta = $('xcode'); ta.select();
        (navigator.clipboard ? navigator.clipboard.writeText(ta.value) : Promise.reject()).then(() => toast('Copied'), () => { document.execCommand('copy'); toast('Copied'); });
        break;
      }
      case 'import':
        openDialog('Import progress', `<p class="small">Paste an exported code. It replaces the progress saved in this browser.</p><textarea id="icode"></textarea><div class="row" style="margin-top:8px"><button class="btn primary" data-act="do-import">Import</button></div>`);
        break;
      case 'do-import':
        try {
          const raw = $('icode').value.trim();
          const obj = JSON.parse(raw.startsWith('{') ? raw : b64d(raw));
          S = cleanState(obj); firstRun = false; save(); closeDialog(); location.hash = 'now'; render(); toast('Progress imported');
        } catch (err) { toast("That code didn't work"); }
        break;
      case 'setup': {
        const ids = el.dataset.to ? [el.dataset.to] : pickedSteps();
        if (!ids.length) { toast('Tick at least one step'); break; }
        firstRun = false; location.hash = 'now'; setSteps(ids, 'Tracking started');
        break;
      }
      case 'reset':
        if (confirm('Reset all progress for this game in this browser?')) {
          try { localStorage.removeItem(STORE + G.slug); } catch (err) { /* nothing saved */ }
          S = defaultState(); sync(); firstRun = true; render(); toast('Progress reset');
        }
        break;
    }
  });
  document.addEventListener('change', e => {
    if (e.target.id === 'packfile' && e.target.files[0]) loadPack(e.target.files[0]);
    if (e.target.dataset && e.target.dataset.act === 'future') { S.s.future = e.target.checked; save(); }
    if (e.target.dataset && e.target.dataset.act === 'markers') { S.s.markers = e.target.checked; save(); }
    // Ticking a step ticks what it needs; unticking one unticks what depends on it.
    if (e.target.dataset && e.target.dataset.act === 'pick') {
      const on = e.target.checked, ids = on ? withNeeds([e.target.value]) : withDependents(e.target.value);
      document.querySelectorAll('input[data-act="pick"]').forEach(x => { if (ids.has(x.value)) x.checked = on; });
    }
  });
  $('dlg').addEventListener('click', e => { if (e.target === $('dlg')) closeDialog(); });

  // ---------------------------------------------------------------- routing
  function render() {
    if (firstRun) {
      $('view').innerHTML = renderSetup();
      document.querySelectorAll('nav.tabs a').forEach(a => a.classList.remove('on'));
      $('where').textContent = 'Not set up';
      return;
    }
    const [tab, arg] = (location.hash.slice(1) || 'now').split('/');
    const views = {
      now: renderNow, areas: renderAreas, area: () => renderArea(decodeURIComponent(arg || '')),
      lists: renderLists, missables: renderMissables, more: renderMore, inventory: renderInventory,
    };
    $('view').innerHTML = (views[tab] || renderNow)();
    const active = tab === 'area' ? 'areas' : (views[tab] ? tab : 'now');
    document.querySelectorAll('nav.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === active));
    const inv = document.querySelector('nav.tabs a[data-tab="inventory"]'), todo = unmatched();
    if (todo) inv.dataset.count = todo; else delete inv.dataset.count;
    const f = frontier();
    $('where').textContent = f.length > 1 ? `${mlabel(f[f.length - 1].id)} +${f.length - 1}` : mlabel(f.length ? f[0].id : G.milestones[0].id);
  }
  window.addEventListener('hashchange', () => { render(); scrollTo(0, 0); });

  // ---------------------------------------------------------------- boot
  fetch('data.json', { cache: 'no-cache' })
    .then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .then(data => {
      G = data.game; FACTS = data.facts || []; MAPS = data.maps || MAPS; COL = data.collection || null;
      (MAPS.worlds || []).forEach(w => { WORLD[w.id] = w; });
      G.milestones.forEach((m, i) => { m.i = i; m.needs = m.needs || (i ? [G.milestones[i - 1].id] : []); M[m.id] = m; });
      (G.areas || []).forEach(a => { AREA[a.id] = a; });
      (G.items || []).forEach(x => { ITEM[x.id] = x; });
      (G.types || []).forEach(t => { TYPE[t.id] = t; });
      (MAPS.maps || []).forEach(m => { MAP[m.id] = m; });
      (MAPS.landmarks || []).forEach(l => { LM[l.id] = l; });
      FACTS.forEach((f, i) => { FACT[f.id] = f; ORDER[f.id] = i; if (f.group) (GROUPS[f.group] = GROUPS[f.group] || []).push(f); });
      for (const f of FACTS) for (const r of f.requires || []) if (FACT[r]) (DEPS[r] = DEPS[r] || []).push(f);
      if (COL && COL.hearts) for (const label of [COL.hearts.containers, COL.hearts.pieces]) {
        const line = findLine(label);
        if (line) line.members.forEach(m => m.fact && HEART.add(m.fact));
      }
      S = loadState();
      if (!S) { S = defaultState(); firstRun = true; }
      sync();
      packDB('readonly', st => st.get(G.slug)).then(p => { if (p) { PICS = p; render(); } }).catch(() => {});
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      document.title = G.shortTitle || G.title;
      $('title').textContent = G.shortTitle || G.title;
      render();
    })
    .catch(err => { $('view').innerHTML = `<p class="empty">Couldn't load this game's data (${esc(err.message)}).</p>`; });
})();
