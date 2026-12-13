(() => {
  'use strict';

  const stage = document.getElementById('stage');
  const refreshBtn = document.getElementById('refresh');
  const downloadBtn = document.getElementById('download');
  const modeBtn = document.getElementById('mode');
  const note = document.getElementById('note');
  const caption = document.getElementById('caption');
  const capSummary = document.getElementById('cap-summary');
  const capDetails = document.getElementById('cap-details');
  const capClose = document.getElementById('cap-close');
  const capTitle = document.getElementById('cap-title');
  const capMeta = document.getElementById('cap-meta');
  const capMedium = document.getElementById('cap-medium');
  const capCredit = document.getElementById('cap-credit');
  const capLink = document.getElementById('cap-link');

  const params = new URLSearchParams(location.search);
  const onViewOnly = params.get('onview') === '1';
  // Deep enough to feel unlimited; bounded so hours of browsing can't pile up
  // hundreds of decoded JPEGs on low-memory devices.
  const MAX_LAYERS = 30;

  let meta = null;
  let preloaded = null; // { record, image } fetched ahead of time
  let errorStreak = 0;
  const layers = []; // bottom -> top, mirroring DOM order in #stage
  const records = new WeakMap(); // layer element -> the record it shows
  const shardCache = new Map();

  async function fetchJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res.json();
  }

  async function getShard(n) {
    if (!shardCache.has(n)) {
      shardCache.set(n, await fetchJSON(`data/shard-${n}.json`));
    }
    return shardCache.get(n);
  }

  async function pickRandom() {
    for (let attempt = 0; attempt < 25; attempt++) {
      const n = Math.floor(Math.random() * meta.shardCount);
      let records;
      try {
        records = await getShard(n);
      } catch {
        continue;
      }
      if (onViewOnly) records = records.filter((r) => r.OnView);
      if (records.length) {
        return records[Math.floor(Math.random() * records.length)];
      }
    }
    throw new Error('No works found');
  }

  let current = null;

  // Same work -> same resting place: a deterministic offset keeps the pile
  // aligned (never rotated) without looking mechanical.
  function settle(el) {
    const h = Math.imul(Number(el.dataset.id) || 1, 2654435761) >>> 0;
    const dx = ((h % 61) - 30) / 10; // ±3% of the work's width
    const dy = (((h >>> 8) % 41) - 20) / 10; // ±2% of the work's height
    el.style.setProperty('--dx', dx + '%');
    el.style.setProperty('--dy', dy + '%');
    el.classList.add('settled');
    el.alt = ''; // the pile is decorative; screen readers get the top work only
  }

  function removeLayer(el) {
    const i = layers.indexOf(el);
    if (i !== -1) layers.splice(i, 1);
    el.remove();
  }

  // Put a new layer on top of the pile; whatever was on top settles beneath.
  function pile(el) {
    const prevTop = layers[layers.length - 1];
    if (prevTop) settle(prevTop);
    layers.push(el);
    stage.append(el);
    while (layers.length > MAX_LAYERS) {
      const oldest = layers.shift();
      oldest.classList.add('gone');
      setTimeout(() => oldest.remove(), 500);
    }
  }

  function renderCaption(record) {
    if (record.kind === 'drawing') {
      capTitle.textContent = '';
      capMeta.textContent = drawingLabel(record);
      return;
    }
    capTitle.textContent = record.Title || 'Untitled';
    const meta = [record.Artist, record.Date].filter(Boolean).join(', ');
    capMeta.textContent = meta ? ', ' + meta : '';
    capMedium.textContent = record.Medium;
    capCredit.textContent = record.CreditLine;
    capLink.hidden = !record.URL;
    if (record.URL) capLink.href = record.URL;
  }

  function show(record, preImg) {
    current = record;

    const image = preImg && preImg.src === record.ImageURL ? preImg : new Image();
    image.className = 'work';
    image.decoding = 'async';
    image.dataset.id = record.ObjectID;
    image.alt = [record.Title, record.Artist].filter(Boolean).join(' — ');
    image.addEventListener('load', () => {
      errorStreak = 0;
      image.classList.add('loaded');
    });
    // Some image URLs will have rotted; silently move on to another work.
    image.addEventListener('error', () => {
      const wasTop = layers[layers.length - 1] === image;
      removeLayer(image);
      if (wasTop && ++errorStreak <= 10) next();
    });
    if (!image.src) image.src = record.ImageURL;

    records.set(image, record);
    pile(image);
    if (image.complete && image.naturalWidth > 0) {
      // Preloaded and already decoded; the load event fired before we listened.
      errorStreak = 0;
      requestAnimationFrame(() => image.classList.add('loaded'));
    }

    renderCaption(record);

    if (window.posthog) {
      posthog.capture('artwork_viewed', {
        object_id: record.ObjectID,
        title: record.Title || 'Untitled',
        artist: record.Artist,
        date: record.Date,
        on_view: !!record.OnView,
        onview_filter: onViewOnly,
      });
    }

    const url = new URL(location);
    url.searchParams.set('id', record.ObjectID);
    history.replaceState(null, '', url);

    // One pageview per work: the URL now carries ?id=, so each artwork shows as
    // its own page in PostHog's Pages report (auto-capture is off in init).
    if (window.posthog) posthog.capture('$pageview');
  }

  function preloadNext() {
    pickRandom().then((record) => {
      const image = new Image();
      image.src = record.ImageURL;
      preloaded = { record, image };
    }, () => {});
  }

  async function next() {
    let candidate = preloaded;
    preloaded = null;
    if (candidate && candidate.image.complete && candidate.image.naturalWidth === 0) {
      candidate = null; // the preloaded URL had rotted; pick fresh
    }
    if (candidate) show(candidate.record, candidate.image);
    else show(await pickRandom());
    preloadNext();
  }

  function setDetailsOpen(open) {
    if (open && (drawMode || current?.kind === 'drawing')) return; // nothing more to tell
    capDetails.hidden = !open;
    caption.classList.toggle('open', open);
    capSummary.setAttribute('aria-expanded', String(open));
    if (open && window.posthog) {
      posthog.capture('artwork_info_opened', {
        object_id: current?.ObjectID,
        title: current?.Title || 'Untitled',
        artist: current?.Artist,
      });
    }
  }

  // Queue this work to be printed on the thermal printer at home.
  //
  // Deliberately not routed through analytics. Brave blocks PostHog outright,
  // and this site is meant to live in a Brave new tab, so the analytics event
  // never fires for most of its audience. This calls the printer's send_print
  // function instead: the visitor pressed Download, so printing it is
  // application behaviour, not tracking. Every printer subscribed to
  // "showmemo" gets the card; a work downloaded again prints as more strips.
  //
  // The key is a publishable key, made to ship in client code: it can only
  // call the printer.* functions (no table access), and the database caps how
  // many prints per hour it accepts. sb_ keys are not JWTs, so it goes in the
  // apikey header only, with no Authorization header.
  const PRINT_URL = 'https://ciotlnezfmdcgirfyjsh.supabase.co/rest/v1/rpc/send_print';
  const PRINT_KEY = 'sb_publishable_ZdhtMeVhUMZbsKaIP1Gbhg_3AAVHo1I';

  function queueForPrint(payload) {
    fetch(PRINT_URL, {
      method: 'POST',
      headers: {
        apikey: PRINT_KEY,
        'Content-Profile': 'printer',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        source: 'showmemo',
        template: 'showmemo',
        payload,
      }),
      keepalive: true,
    }).catch(() => {});   // printing is a bonus; never let it touch the download
  }

  let downloading = false;
  async function downloadImage() {
    if (!current || downloading) return;
    if (current.kind === 'drawing') return downloadDrawing(current);
    downloading = true;
    try {
      const res = await fetch(current.ImageURL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blobURL = URL.createObjectURL(await res.blob());
      const a = document.createElement('a');
      a.href = blobURL;
      a.download = `moma-${current.ObjectID}.jpg`;
      a.click();
      if (window.posthog) {
        posthog.capture('artwork_downloaded', {
          object_id: current.ObjectID,
          title: current.Title || 'Untitled',
          artist: current.Artist,
        });
      }
      queueForPrint({
        object_id: current.ObjectID,
        title: current.Title || 'Untitled',
        artist: current.Artist,
        date: current.Date,
        image_url: current.ImageURL,
      });
      setTimeout(() => URL.revokeObjectURL(blobURL), 10000);
    } catch {
      open(current.ImageURL, '_blank', 'noopener');
    } finally {
      downloading = false;
    }
  }

  // ---- Drawing -----------------------------------------------------------
  //
  // The hand opens a blank sheet on top of the pile, in a random format like
  // the works themselves; the eye returns to looking. A sheet that was drawn
  // on stays in the pile as a work of its own. Strokes come from Signature
  // Pad (pointer events, so mouse, pen and finger all draw).

  let drawMode = false;

  function today() {
    return new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  }

  // The writing field is free text in the shape "Artist, Title, Year".
  // Left empty, the sheet is dated today and has no artist: the card is then
  // signed with the address the drawing was made at, if that is known.
  function drawingCredits(rec) {
    const parts = rec.text.split(',').map((p) => p.trim()).filter(Boolean);
    return {
      artist: parts[0] || '',
      title: parts[1] || 'Untitled', // the card always carries a title line
      date: parts.slice(2).join(', ') || today(),
    };
  }

  // Where and in what weather the drawing is made, for the printed card. The
  // printer only prints what it is handed, so the looking-up happens here:
  // ipwho.is tells the visitor's address and rough position, Open-Meteo the
  // weather there. Both are asked when the drawing page opens, so the answer
  // is waiting by the time of the download; nothing ever waits for them, and
  // a blocked or failed lookup just leaves that part off the card.
  const WMO = {
    0: 'Clear', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
    45: 'Fog', 48: 'Rime fog', 51: 'Light drizzle', 53: 'Drizzle',
    55: 'Heavy drizzle', 61: 'Light rain', 63: 'Rain', 65: 'Heavy rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 80: 'Showers',
    81: 'Showers', 82: 'Violent showers', 95: 'Thunderstorm',
    96: 'Thunderstorm, hail', 99: 'Thunderstorm, hail',
  };
  const HERE_TTL = 15 * 60 * 1000;
  let here = {};          // { ip, south, temp, sky }, whatever is known so far
  let hereAt = 0;

  async function getJSON(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${res.status}`);
    return res.json();
  }

  async function lookAround() {
    if (Date.now() - hereAt < HERE_TTL) return;
    hereAt = Date.now();
    const found = {};
    here = found;
    try {
      let lat, lon;
      try {
        const who = await getJSON('https://ipwho.is/');
        if (who.ip) found.ip = String(who.ip);
        if (Number.isFinite(who.latitude) && Number.isFinite(who.longitude)) {
          lat = who.latitude;
          lon = who.longitude;
        }
      } catch (e) { /* blocked or down: try the time zone's city instead */ }
      if (lat === undefined) {
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
        const city = zone.split('/').pop().replace(/_/g, ' ');
        if (!city || !zone.includes('/')) throw new Error('nowhere');
        const geo = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?count=1&name=${encodeURIComponent(city)}`);
        const place = geo.results && geo.results[0];
        if (!place) throw new Error('nowhere');
        lat = place.latitude;
        lon = place.longitude;
      }
      found.south = lat < 0;
      const w = await getJSON(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code`);
      if (Number.isFinite(w.current?.temperature_2m)) {
        found.temp = w.current.temperature_2m;
        found.sky = WMO[w.current.weather_code] || '';
      }
    } catch (e) {
      if (!found.ip) hereAt = 0;   // learned nothing: ask again next time
    }
  }

  // The line under the date on the card: season, time, and the weather if known.
  function stamp() {
    const now = new Date();
    const season = ['Winter', 'Spring', 'Summer', 'Autumn'][(Math.floor((now.getMonth() + 1) % 12 / 3) + (here.south ? 2 : 0)) % 4];
    const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const parts = [`${season} ${now.getFullYear()}`, time];
    if (here.temp !== undefined) parts.push(`${Math.round(here.temp)}°C`);
    if (here.sky) parts.push(here.sky);
    return parts.join(', ');
  }

  function drawingLabel(rec) {
    const c = drawingCredits(rec);
    return [c.artist || c.title, c.artist && c.title, c.date].filter(Boolean).join(', ');
  }

  // Match the canvas bitmap to the sheet's size on screen. Strokes are kept
  // as points, so a resized or rotated window redraws them crisp, in place.
  function fitCanvas(rec) {
    const w = rec.sheet.clientWidth;
    const h = rec.sheet.clientHeight;
    if (!w || !h || (w === rec.w && h === rec.h)) return;
    const dpr = Math.max(window.devicePixelRatio || 1, 1);
    const data = rec.pad.toData();
    const k = rec.w ? w / rec.w : 1;
    for (const group of data) {
      for (const p of group.points) {
        p.x *= k;
        p.y *= k;
      }
    }
    rec.canvas.width = Math.round(w * dpr);
    rec.canvas.height = Math.round(h * dpr);
    rec.canvas.getContext('2d').scale(dpr, dpr);
    rec.pad.fromData(data);
    rec.w = w;
    rec.h = h;
  }

  function newSheet() {
    const sheet = document.createElement('div');
    sheet.className = 'work sheet';
    sheet.dataset.id = String(1 + Math.floor(Math.random() * 1e9));
    // Anything from a tall page to a wide one, never quite filling the stage.
    const ratio = Math.exp((Math.random() * 2 - 1) * Math.log(1.6));
    sheet.style.setProperty('--ratio', ratio.toFixed(3));
    sheet.style.setProperty('--fit', (0.82 + Math.random() * 0.18).toFixed(3));
    const canvas = document.createElement('canvas');
    sheet.append(canvas);

    const rec = { kind: 'drawing', sheet, canvas, text: '', w: 0, h: 0 };
    records.set(sheet, rec);
    pile(sheet);
    rec.pad = new SignaturePad(canvas, { minWidth: 1.6, maxWidth: 1.6, penColor: '#000' });
    rec.observer = new ResizeObserver(() => fitCanvas(rec));
    rec.observer.observe(sheet);
    fitCanvas(rec);
    requestAnimationFrame(() => sheet.classList.add('loaded'));

    current = rec;
    note.value = '';
  }

  // Done with the top sheet: a drawn one stays in the pile as it is, an
  // untouched one is simply taken away again.
  function finishSheet(rec) {
    rec.observer.disconnect();
    rec.pad.off();
    if (rec.pad.isEmpty()) {
      removeLayer(rec.sheet);
      return false;
    }
    rec.sheet.classList.add('frozen');
    return true;
  }

  function setDrawMode(on) {
    drawMode = on;
    document.body.classList.toggle('draw', on);
    modeBtn.setAttribute('aria-label', on ? 'Back to looking' : 'Draw something');
    modeBtn.title = on ? 'Back to looking (Esc)' : 'Draw (D)';
    refreshBtn.title = on ? 'New sheet (R)' : 'Another work (R)';
    downloadBtn.title = on ? 'Download and print drawing' : 'Download image';
    refreshBtn.setAttribute('aria-label', on ? 'New sheet' : 'Show another work');
    downloadBtn.setAttribute('aria-label', on ? 'Download and print drawing' : 'Download image');
  }

  function enterDraw() {
    setDetailsOpen(false);
    setDrawMode(true);
    lookAround();
    newSheet();
    if (window.posthog) posthog.capture('drawing_opened');
  }

  // Back to looking: a drawn sheet stays in the pile, and a new work lands on
  // top of it straight away.
  function exitDraw() {
    setDrawMode(false);
    note.blur();
    finishSheet(current);
    next();
  }

  function refresh(source) {
    if (drawMode) {
      finishSheet(current);
      newSheet();
      return;
    }
    if (window.posthog) posthog.capture('artwork_refreshed', source);
    next();
  }

  // The sheet as an image: white paper under the ink, optionally scaled down.
  function flatten(canvas, maxSide = Infinity) {
    const k = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    const out = document.createElement('canvas');
    out.width = Math.round(canvas.width * k);
    out.height = Math.round(canvas.height * k);
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0, out.width, out.height);
    return out;
  }

  // The drawing for the printer: pure black on white (a thermal head has no
  // greys, and it compresses far better), at the paper's 576 dots across. The
  // print queue refuses payloads over 64 KB, so a very busy sheet steps down
  // in size until it fits.
  function printImage(canvas) {
    let url = '';
    for (const side of [576, 480, 384, 288, 192]) {
      const c = flatten(canvas, side);
      const ctx = c.getContext('2d');
      const px = ctx.getImageData(0, 0, c.width, c.height);
      const d = px.data;
      for (let i = 0; i < d.length; i += 4) {
        d[i] = d[i + 1] = d[i + 2] = d[i] < 160 ? 0 : 255;
      }
      ctx.putImageData(px, 0, 0);
      url = c.toDataURL('image/png');
      if (url.length <= 56000) break;
    }
    return url;
  }

  async function downloadDrawing(rec) {
    if (rec.pad.isEmpty()) return; // a blank sheet is not worth the paper
    downloading = true;
    try {
      // The print request goes out first, and as a keepalive request. On a
      // phone, saving the file can hand the page over to a download sheet or
      // an image view, and a request started after that never leaves.
      //
      // A drawing has no address for the printer to fetch, so the picture
      // itself travels in image_url as a data: URL. printImage keeps it under
      // the 64 KB that both the print queue and keepalive requests allow.
      const credits = drawingCredits(rec);
      queueForPrint({
        object_id: Number(rec.sheet.dataset.id),
        show_id: false,       // a sheet's id is ours, not a catalogue number
        ...credits,
        artist: credits.artist || here.ip || '',
        stamp: stamp(),       // the maker's own time and weather, not MoMA's
        image_url: printImage(rec.canvas),
      });
      if (window.posthog) posthog.capture('drawing_downloaded', { has_text: !!rec.text.trim() });

      const blob = await new Promise((resolve) => flatten(rec.canvas).toBlob(resolve, 'image/png'));
      const blobURL = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobURL;
      a.download = `showmemo-drawing-${Date.now()}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobURL), 10000);
    } finally {
      downloading = false;
    }
  }

  note.addEventListener('input', () => {
    if (current?.kind === 'drawing') current.text = note.value;
  });
  modeBtn.addEventListener('click', () => (drawMode ? exitDraw() : enterDraw()));
  refreshBtn.addEventListener('click', () => refresh({ source: 'button' }));
  downloadBtn.addEventListener('click', downloadImage);
  capSummary.addEventListener('click', () => {
    if (capDetails.hidden) setDetailsOpen(true);
  });
  capClose.addEventListener('click', () => setDetailsOpen(false));
  capLink.addEventListener('click', () => {
    if (window.posthog) {
      posthog.capture('artwork_moma_link_clicked', {
        object_id: current?.ObjectID,
        title: current?.Title || 'Untitled',
        artist: current?.Artist,
      });
    }
  });

  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (e.target === note) {
      // Typing a caption: letters are letters. Enter or Esc puts the pen down.
      if (key === 'escape' || key === 'enter') note.blur();
      return;
    }
    if (key === ' ' || key === 'r') {
      e.preventDefault();
      refresh({ source: 'keyboard', key: key === ' ' ? 'space' : 'r' });
    } else if (key === 'd') {
      if (!drawMode) enterDraw();
    } else if (key === 'i') {
      setDetailsOpen(capDetails.hidden);
    } else if (key === 'escape') {
      if (drawMode) exitDraw();
      else setDetailsOpen(false);
    }
  });

  (async function init() {
    try {
      meta = await fetchJSON('data/meta.json');
    } catch (err) {
      if (window.posthog) posthog.captureException(err, { additional_properties: { context: 'meta_load' } });
      throw err;
    }
    let record = null;
    const idParam = params.get('id');
    if (idParam && /^\d+$/.test(idParam)) {
      const id = Number(idParam);
      try {
        const records = await getShard(id % meta.shardCount);
        record = records.find((r) => r.ObjectID === id) || null;
      } catch {}
    }
    show(record || (await pickRandom()));
    preloadNext();
  })();
})();
