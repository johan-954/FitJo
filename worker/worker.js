/*
  FitJo : serveur intermédiaire pour la photo d'assiette (Cloudflare Worker, offre gratuite).
  Il garde la clé Gemini secrète, vérifie que la personne est connectée à FitJo
  et limite le nombre de photos par personne et par jour.

  Réglages à faire dans Cloudflare (Settings > Variables and Secrets) :
    GEMINI_KEY        (Secret)   ta clé AI Studio
    FIREBASE_PROJECT  (Texte)    fitjo-af404
    ALLOWED_ORIGIN    (Texte)    https://johan-954.github.io
    DAILY_LIMIT       (Texte)    5     photos par jour et par personne
    OWNER_EMAILS      (Texte)    ton adresse Gmail (limite plus haute pour toi)
    OWNER_LIMIT       (Texte)    30
    MODEL             (Texte)    gemini-3.8-flash   (à changer si Google renomme ses modèles)
    FALLBACK_MODELS   (Texte)    facultatif : modèles de secours (par défaut gemini-3.5-flash,gemini-3.5-flash-lite)
    THINKING          (Texte)    facultatif : low (par défaut), minimal, medium, high ou default
    TEMPERATURE       (Texte)    facultatif : à laisser vide (1.0 par défaut, conseillé par Google)
  Et une liaison KV (Bindings > KV namespace) nommée QUOTA.
*/

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwksCache = { keys: null, until: 0 };

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? origin : allowed[0] || '',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Gemini-Key',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    if (!okOrigin) return json({ error: 'origin' }, 403);

    // 1. La personne doit être connectée à FitJo (jeton Firebase signé par Google)
    const auth = req.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    let user;
    try { user = await verifyFirebaseToken(token, env.FIREBASE_PROJECT); }
    catch (e) { return json({ error: 'auth', detail: String(e.message || e) }, 401); }

    // 2. Lecture de la requête
    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'body' }, 400); }
    const images = Array.isArray(body.images) ? body.images.slice(0, 2) : [];
    if (!images.length || images.some(i => typeof i !== 'string' || i.length > 3_000_000)) return json({ error: 'images' }, 400);

    // 3. Quota : la clé perso d'un utilisateur ne consomme pas le quota partagé
    const ownKey = (req.headers.get('X-Gemini-Key') || '').trim();
    const owners = (env.OWNER_EMAILS || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    const limit = owners.includes((user.email || '').toLowerCase()) ? +(env.OWNER_LIMIT || 30) : +(env.DAILY_LIMIT || 5);
    const day = new Date().toISOString().slice(0, 10);
    const qKey = `${user.uid}:${day}`;
    let used = 0;
    if (!ownKey) {
      used = +(await env.QUOTA.get(qKey)) || 0;
      if (used >= limit) return json({ error: 'quota', used, limit }, 429);
    }

    // 4. Appel à Gemini
    const prompt = buildPrompt(body);
    const parts = [{ text: prompt }, ...images.map(data => ({ inline_data: { mime_type: 'image/jpeg', data } }))];
    const model = env.MODEL || 'gemini-3.8-flash';
    const schema = {
      type: 'OBJECT',
      properties: {
        items: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              name: { type: 'STRING' }, grams: { type: 'NUMBER' },
              kcal_100g: { type: 'NUMBER' }, prot_100g: { type: 'NUMBER' }, gluc_100g: { type: 'NUMBER' }, lip_100g: { type: 'NUMBER' }
            },
            required: ['name', 'grams', 'kcal_100g', 'prot_100g', 'gluc_100g', 'lip_100g']
          }
        },
        comment: { type: 'STRING' }
      },
      required: ['items']
    };
    let g;
    try {
      let url;
      const t0 = Date.now();
      // chaque modèle a 20 s maximum ; s'il traîne (surcharge), on passe au suivant
      const call = (gen) => fetch(url, {
        method: 'POST', signal: AbortSignal.timeout(20000),
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ownKey || env.GEMINI_KEY },
        body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: gen })
      });
      const base = { responseMimeType: 'application/json', responseSchema: schema };
      // température par défaut (1.0), recommandée par Google pour ses modèles récents
      if (env.TEMPERATURE) base.temperature = +env.TEMPERATURE;
      const lvl = (env.THINKING || 'low').toLowerCase();
      // modèle principal, puis modèles de secours si Google est surchargé ou si le quota est épuisé
      const models = [...new Set([model, ...(env.FALLBACK_MODELS || 'gemini-3.5-flash,gemini-3.5-flash-lite').split(',').map(s => s.trim()).filter(Boolean)])];
      let r;
      for (const m of models) {
        if (Date.now() - t0 > 55000) break;
        url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`;
        // réflexion courte pour aller vite ; si le modèle refuse ce réglage, on relance sans
        try {
          r = lvl === 'default' ? await call(base) : await call({ ...base, thinkingConfig: { thinkingLevel: lvl } });
          if (r.status === 400 && lvl !== 'default') {
            const t = await r.clone().text();
            if (/thinking/i.test(t)) r = await call(base);
          }
        } catch (e) { console.log('modèle trop lent', m, Math.round((Date.now() - t0) / 1000) + ' s'); r = null; continue; }
        console.log('réponse', m, r.status, Math.round((Date.now() - t0) / 1000) + ' s');
        if (r.ok || ![404, 429, 500, 503].includes(r.status)) break;
      }
      if (!r) return json({ error: 'gemini', detail: 'Les modèles Gemini sont trop lents en ce moment, réessaie dans quelques minutes.' }, 504);
      g = await r.json();
      if (!r.ok) {
        console.log('gemini', r.status, JSON.stringify(g).slice(0, 300));
        const st = r.status === 429 ? 'gemini_quota' : 'gemini';
        return json({ error: st, detail: g && g.error && g.error.message || '' }, r.status === 429 ? 429 : 502);
      }
    } catch (e) { return json({ error: 'gemini', detail: String(e) }, 502); }

    let out;
    try { out = JSON.parse(g.candidates[0].content.parts.map(p => p.text || '').join('')); }
    catch (e) { return json({ error: 'parse' }, 502); }

    if (!ownKey) { used += 1; await env.QUOTA.put(qKey, String(used), { expirationTtl: 172800 }); }
    return json({ items: (out.items || []).slice(0, 15), comment: out.comment || '', used: ownKey ? null : used, limit: ownKey ? null : limit });
  }
};

function buildPrompt(b) {
  const ref = b.ref && b.ref.label ? `Un objet de référence est posé à côté de l'assiette : ${b.ref.label}. Utilise-le comme échelle pour estimer les tailles et les volumes.` : `Il n'y a pas d'objet de référence : suppose une assiette standard de 26 cm de diamètre.`;
  const two = (b.images || []).length > 1 ? `Tu reçois deux photos du même plat : la première vue du dessus (surface), la seconde de côté (hauteur des aliments). Combine-les pour estimer le volume.` : `Tu reçois une seule photo.`;
  const note = b.note ? `Précision donnée par l'utilisateur, prioritaire sur ce que tu vois : « ${String(b.note).slice(0, 300)} ».` : '';
  return `Tu es un nutritionniste. Analyse ce repas pour un suivi de calories.
${two}
${ref}
${note}
Méthode, étape par étape :
1. Repère chaque aliment, y compris ce qui est caché sous une sauce (regarde les formes et les reliefs).
2. Mesure ses dimensions (longueur, largeur, épaisseur ou hauteur du tas) en t'aidant de l'échelle, puis déduis son volume et son poids.
3. Compare avec les portions courantes en France pour vérifier : filet de poisson pané 100 à 130 g ; steak haché 100 à 125 g ; blanc de poulet 120 à 150 g ; assiette de pâtes, riz ou gnocchis cuits 180 à 250 g (le double pour une grosse assiette) ; pomme de terre moyenne 150 g ; portion de légumes 150 à 200 g ; tranche de pain 30 à 40 g ; œuf 55 g.
4. Matières grasses : tout ce qui est poêlé, sauté, pané ou frit a absorbé de l'huile ou du beurre. Ajoute une ligne séparée « huile » ou « beurre de cuisson » (10 à 15 g pour une poêlée, davantage pour une friture), même si elle ne se voit pas. Pour une sauce, estime ses ingrédients (crème, fromage, beurre) et donne-la sur une ligne avec ses valeurs moyennes.
5. Les estimations visuelles sont presque toujours trop basses, surtout pour les féculents, les sauces et l'huile : en cas de doute entre deux valeurs, prends la plus haute.
Pour chaque aliment, donne : son nom en français (court), son poids en grammes tel que servi (cuit si cuit), et ses valeurs pour 100 g (kcal, protéines, glucides, lipides) d'après les tables Ciqual.
Si l'utilisateur donne une précision (poids, ingrédients, quantité d'huile), elle passe avant ce que tu vois.
Dans "comment", une phrase courte sur la fiabilité de l'estimation (en français).`;
}

/* ----- vérification du jeton Firebase (RS256) avec les clés publiques de Google ----- */
function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '=';
  const bin = atob(s), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function getKeys() {
  if (jwksCache.keys && Date.now() < jwksCache.until) return jwksCache.keys;
  const r = await fetch(JWKS_URL);
  const j = await r.json();
  const cc = r.headers.get('Cache-Control') || '';
  const m = cc.match(/max-age=(\d+)/);
  jwksCache = { keys: j.keys || [], until: Date.now() + (m ? +m[1] * 1000 : 3600000) };
  return jwksCache.keys;
}
async function verifyFirebaseToken(token, projectId) {
  if (!token || !projectId) throw new Error('missing');
  const [h, p, s] = token.split('.');
  if (!s) throw new Error('format');
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  if (header.alg !== 'RS256') throw new Error('alg');
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== projectId) throw new Error('aud');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('iss');
  if (!payload.exp || payload.exp < now - 60) throw new Error('expired');
  if (!payload.sub) throw new Error('sub');
  const jwk = (await getKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error('signature');
  return { uid: payload.sub, email: payload.email || '' };
}
