// Mailcampagne naar fietszaken: bewaart de ontvangers in D1 en verstuurt gepersonaliseerde mails in kleine groepen.
// Er gaat nooit iets weg zonder drie stappen van de eigenaar: laden, goedkeuren, versturen.
//
// POST /api/campagne (JSON, met de header x-campagne-code), veld actie:
//   laden      rijen: [{regio, bedrijf, plaats, aan, onderwerp, tekst}]  zet nieuwe ontvangers klaar als concept
//   status     telt per regio en status
//   goedkeuren regio (naam) of alle: true   concept wordt klaar om te versturen
//   proef      stuurt de eerste mail als proef naar MAIL_NAAR (standaard info@muurslot.com), verandert niets
//   verstuur   aantal (hoogstens 50)         verstuurt de volgende klaar-mails, hoogstens DAGMAX per dag
// GET  /api/campagne?afmelden=<id>.<code>   afmeldlink in elke mail
// POST /api/campagne?afmelden=<id>.<code>   dezelfde afmelding, voor de afmeldknop van mailprogramma's
//
// Nodig in Cloudflare: D1 gekoppeld als DB, RESEND_API_KEY, en CAMPAGNE_CODE (zelf te kiezen, als geheim).
// Optioneel: MAIL_VAN, MAIL_NAAR, MAIL_ANTWOORD, DAGMAX (standaard 25).
// Wie zich afmeldt krijgt nooit meer een mail: de afmelding blijft staan, ook als een lijst opnieuw wordt geladen.

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function sha(x) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(x)))); }
async function zelfde(a, b) {
  const [x, y] = await Promise.all([sha(a), sha(b)]);
  let v = 0;
  for (let i = 0; i < x.length; i++) v |= x[i] ^ y[i];
  return v === 0;
}

async function teken(code, id) {
  const sleutel = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', sleutel, new TextEncoder().encode('afmelden:' + id))).slice(0, 24);
}

const antwoord = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
});

const pagina = (tekst) => new Response(
  '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">' +
  '<title>Afmelden | Muurslot</title><body style="font:18px system-ui;max-width:32rem;margin:15vh auto;padding:0 1rem"><p>' + tekst + '</p></body>',
  { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });

let schemaKlaar = null;
function schema(db) {
  if (!schemaKlaar) {
    schemaKlaar = db.batch([
      db.prepare('CREATE TABLE IF NOT EXISTS ontvangers (id INTEGER PRIMARY KEY AUTOINCREMENT, aan TEXT NOT NULL UNIQUE, regio TEXT NOT NULL DEFAULT \'\', bedrijf TEXT NOT NULL DEFAULT \'\', plaats TEXT NOT NULL DEFAULT \'\', onderwerp TEXT NOT NULL, tekst TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'concept\', tijd TEXT, resend_id TEXT, fout TEXT)'),
      db.prepare('CREATE INDEX IF NOT EXISTS ontvangers_status ON ontvangers (status, id)'),
    ]).catch((e) => { schemaKlaar = null; throw e; });
  }
  return schemaKlaar;
}

const adres = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;

// Op verzoek van de eigenaar staat er geen afmeldzin in de tekst: wie niet reageert krijgt niets meer.
// Een eventuele afmeldzin uit het conceptbestand wordt eruit gehaald. Er gaat ook geen afmeldkop mee.
function metAfmeldregel(tekst) {
  return tekst.replace(/\n*Wilt u geen mail meer van ons[^\n]*/, '').replace(/\s+$/, '');
}

async function mail(env, body) {
  const r = await fetch(env.RESEND_ADRES || 'https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const tekst = await r.text();
  let id = null;
  try { id = JSON.parse(tekst).id || null; } catch { /* geen json */ }
  if (!r.ok) throw new Error('Resend ' + r.status + ' ' + tekst.slice(0, 200));
  return id;
}

async function afmelden(request, env, db) {
  const sleutel = new URL(request.url).searchParams.get('afmelden') || '';
  const [id, code] = sleutel.split('.');
  const code0 = String(env.CAMPAGNE_CODE ?? '').trim();
  if (!/^\d+$/.test(id || '') || !code || !code0 || !(await zelfde(code, await teken(code0, id)))) return pagina('Deze afmeldlink klopt niet. Stuur een mail naar info@muurslot.com met het woord afmelden, dan regelen we het.');
  await db.prepare('UPDATE ontvangers SET status = \'afgemeld\', tijd = ?2 WHERE id = ?1').bind(Number(id), new Date().toISOString()).run();
  return pagina('U bent afgemeld. U krijgt geen mail meer van Muurslot.com.');
}

export async function onRequest({ request, env }) {
  const db = env.DB;
  if (!db) return antwoord({ fout: 'geen database (DB)' }, 500);
  const url = new URL(request.url);
  try { await schema(db); } catch (e) { return antwoord({ fout: 'opslag' }, 500); }

  if (url.searchParams.has('afmelden')) {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405 });
    return afmelden(request, env, db);
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });

  const code = String(env.CAMPAGNE_CODE ?? '').trim();
  if (!code) return antwoord({ fout: 'geen-code' }, 503);
  if (!(await zelfde((request.headers.get('x-campagne-code') || '').trim(), code))) return antwoord({ fout: 'code' }, 401);

  let g;
  try { g = await request.json(); } catch { return antwoord({ fout: 'ongeldig' }, 400); }
  const van = env.MAIL_VAN || 'Muurslot <info@muurslot.com>';
  const antwoordAan = env.MAIL_ANTWOORD || 'info@muurslot.com';

  if (g.actie === 'laden') {
    const rijen = Array.isArray(g.rijen) ? g.rijen.slice(0, 500) : [];
    const stuk = [];
    let overgeslagen = 0;
    for (const r of rijen) {
      const aan = String(r.aan || '').trim().toLowerCase();
      if (!adres.test(aan) || !r.onderwerp || !r.tekst) { overgeslagen++; continue; }
      stuk.push(db.prepare('INSERT OR IGNORE INTO ontvangers (aan, regio, bedrijf, plaats, onderwerp, tekst) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
        .bind(aan, String(r.regio || ''), String(r.bedrijf || ''), String(r.plaats || ''), String(r.onderwerp).slice(0, 200), String(r.tekst).slice(0, 5000)));
    }
    const uit = stuk.length ? await db.batch(stuk) : [];
    const nieuw = uit.reduce((n, x) => n + (x.meta && x.meta.changes ? 1 : 0), 0);
    return antwoord({ nieuw, alAanwezig: stuk.length - nieuw, overgeslagen });
  }

  if (g.actie === 'status') {
    const { results } = await db.prepare('SELECT regio, status, COUNT(*) AS n FROM ontvangers GROUP BY regio, status ORDER BY regio, status').all();
    const laatste24 = (await db.prepare('SELECT COUNT(*) AS n FROM ontvangers WHERE status = \'verzonden\' AND tijd > ?1').bind(new Date(Date.now() - 86400000).toISOString()).first()).n;
    return antwoord({ regels: results, laatste24uur: laatste24 });
  }

  if (g.actie === 'goedkeuren') {
    let r;
    if (g.alle === true) r = await db.prepare('UPDATE ontvangers SET status = \'klaar\' WHERE status = \'concept\'').run();
    else if (typeof g.regio === 'string' && g.regio) r = await db.prepare('UPDATE ontvangers SET status = \'klaar\' WHERE status = \'concept\' AND regio = ?1').bind(g.regio).run();
    else return antwoord({ fout: 'geef regio of alle: true' }, 400);
    return antwoord({ goedgekeurd: r.meta.changes });
  }

  if (!env.RESEND_API_KEY) return antwoord({ fout: 'mail nog niet ingesteld' }, 503);

  if (g.actie === 'proef') {
    const r = await db.prepare('SELECT id, aan, onderwerp, tekst FROM ontvangers WHERE status != \'afgemeld\' ORDER BY id LIMIT 1').first();
    if (!r) return antwoord({ fout: 'geen ontvangers' }, 404);
    const naar = env.MAIL_NAAR || 'info@muurslot.com';
    const link = url.origin + '/api/campagne?afmelden=' + r.id + '.' + await teken(code, r.id);
    try {
      await mail(env, { from: van, to: [naar], reply_to: antwoordAan, subject: '[PROEF, was bedoeld voor ' + r.aan + '] ' + r.onderwerp, text: metAfmeldregel(r.tekst) });
    } catch (e) { return antwoord({ fout: 'versturen mislukt', detail: String(e.message).slice(0, 200) }, 502); }
    return antwoord({ verstuurdNaar: naar });
  }

  if (g.actie === 'verstuur') {
    const dagmax = Math.min(Math.max(parseInt(env.DAGMAX, 10) || 25, 1), 50);
    const gevraagd = Math.min(Math.max(parseInt(g.aantal, 10) || 1, 1), 50);
    const nu = new Date();
    // verzonden telt op Nederlandse dag; de tijd staat als UTC, dus tel alles van de afgelopen 24 uur mee
    const sinds = new Date(nu.getTime() - 86400000).toISOString();
    const gehad = (await db.prepare('SELECT COUNT(*) AS n FROM ontvangers WHERE status IN (\'verzonden\', \'bezig\') AND tijd > ?1').bind(sinds).first()).n;
    const ruimte = dagmax - gehad;
    if (ruimte <= 0) return antwoord({ verstuurd: 0, reden: 'daglimiet bereikt (' + dagmax + ' per 24 uur)' });
    const aantal = Math.min(gevraagd, ruimte);
    const { results } = await db.prepare('SELECT id, aan, onderwerp, tekst FROM ontvangers WHERE status = \'klaar\' ORDER BY id LIMIT ?1').bind(aantal).all();
    let gelukt = 0; const mislukt = [];
    for (const r of results) {
      // eerst claimen, zodat twee tegelijke aanroepen nooit dezelfde mail sturen
      const c = await db.prepare('UPDATE ontvangers SET status = \'bezig\', tijd = ?2 WHERE id = ?1 AND status = \'klaar\'').bind(r.id, nu.toISOString()).run();
      if (!c.meta.changes) continue;
      const link = url.origin + '/api/campagne?afmelden=' + r.id + '.' + await teken(code, r.id);
      try {
        const id = await mail(env, {
          from: van, to: [r.aan], reply_to: antwoordAan, subject: r.onderwerp, text: metAfmeldregel(r.tekst),
        });
        await db.prepare('UPDATE ontvangers SET status = \'verzonden\', resend_id = ?2, tijd = ?3 WHERE id = ?1').bind(r.id, id, new Date().toISOString()).run();
        gelukt++;
      } catch (e) {
        await db.prepare('UPDATE ontvangers SET status = \'mislukt\', fout = ?2 WHERE id = ?1').bind(r.id, String(e.message).slice(0, 300)).run();
        mislukt.push(r.aan);
      }
    }
    return antwoord({ verstuurd: gelukt, mislukt });
  }

  return antwoord({ fout: 'onbekende actie' }, 400);
}
