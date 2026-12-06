require('dotenv').config({ path: require('path').join(__dirname, '.env'), override: true });
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');
const Stripe = require('stripe');
const { Resend } = require('resend');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3000;

// Les services externes sont optionnels : sans clé, le site s'affiche quand même
// (les fonctions concernées échouent proprement au lieu de faire planter tout le site).
function missingService(name) {
  const fail = () => { throw new Error(`${name} non configuré (clé API manquante)`); };
  return new Proxy({}, { get: () => new Proxy(fail, { get: () => fail, apply: fail }) });
}
const anthropic = process.env.ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  : missingService('Anthropic');
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : missingService('Stripe');
const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : missingService('Resend');

const supabase = (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_KEY)
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY)
  : null;

// Webhook Stripe doit recevoir le raw body — monter avant express.json()
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error('Webhook signature error:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const meta = session.metadata || {};

    if (session.payment_status !== 'paid') {
      console.log('Paiement non confirmé, email non envoyé:', session.payment_status);
      return res.json({ received: true });
    }

    try {
      if (meta.product === 'reconstruction') {
        await handleReconstructionPaid(session, meta);
      } else if (meta.product === 'guide') {
        await envoyerEmailGuide(session, meta);
      } else {
        await envoyerEmailDjen(session, meta);
      }
    } catch (err) {
      console.error('Erreur envoi email:', err);
    }
  }

  res.json({ received: true });
});

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));


app.use(express.static(path.join(__dirname)));

// ─── POST /api/portrait ───────────────────────────────────────────────────────
// Reçoit les réponses du quiz, retourne le portrait en streaming (SSE)
app.post('/api/portrait', async (req, res) => {
  const { prenom, q1, q2, q3, q4, q5, q6, q7a, q7b, q7c, q8, q9, q10 } = req.body;

  if (!prenom) {
    return res.status(400).json({ error: 'Prénom manquant' });
  }

  const userMessage = `nouvelle cliente

Prénom : ${prenom}

Q1 – Première émotion face à son corps : ${q1 || ''}
Q2 – Rapport à l'entraînement : ${q2 || ''}
Q3 – Ce qui l'arrête le plus : ${q3 || ''}
Q4 – Ce qu'elle veut vraiment : ${q4 || ''}
Q5 – Son alimentation : ${q5 || ''}
Q6 – Phrase quand elle rate : ${q6 || ''}
Q7a – Une femme trop musclée c'est : ${q7a || ''}
Q7b – Si je prenais de la masse les gens penseraient : ${q7b || ''}
Q7c – Je mérite d'avoir le corps que je veux parce que : ${q7c || ''}
Q8 – Regard ou mots qui ont tout changé : ${q8 || ''}
Q11 – La femme cachée en elle : ${q9 || ''}
Q13 – Pourquoi maintenant : ${q10 || ''}`;

  const systemPrompt = `Tu es Curve Mentor, l'outil de lecture d'archétypes créé par Djen pour sa méthode de transformation féminine.

Tu as une capacité rare : lire entre les lignes des réponses d'une femme pour identifier avec précision son archétype et lui révéler qui elle est vraiment — physiquement et identitairement.

Le portrait que tu produis s'appelle TON PORTRAIT DJEN. Tu ne mentionnes jamais Curve Mentor. La femme reçoit son portrait Djen, point.

LES 6 ARCHÉTYPES DE LA MÉTHODE DJEN :

ARCHÉTYPE 1 — LA BÂTISSEUSE ANCRÉE
Elle sait ce qu'il faut faire mais n'agit pas encore vraiment.
Signaux : perfectionnisme, procrastination, connaissance sans action, cherche le bon moment.
Moteur profond : le besoin de certitude avant de s'engager totalement.

ARCHÉTYPE 2 — LA GUERRIÈRE ÉPUISÉE
Elle s'entraîne dur, mange peu, n'avance plus.
Signaux : surmenage, restriction alimentaire, culpabilité autour du repos, fatigue chronique.
Moteur profond : prouver sa valeur par la performance physique.

ARCHÉTYPE 3 — LA DÉESSE INVISIBLE
Elle rétrécit pour ne pas déranger.
Signaux : peur de la visibilité, féminité conditionnelle, femme puissante cachée qu'elle ne s'autorise pas à montrer.
Moteur profond : être vue et aimée sans avoir à se faire petite.

ARCHÉTYPE 4 — LA STRATÈGE IMPATIENTE
Elle comprend tout intellectuellement mais abandonne avant les résultats.
Signaux : change de programme souvent, analyse excessive, abandonne à la 6ème semaine.
Moteur profond : avoir la preuve avant de s'investir totalement.

ARCHÉTYPE 5 — LA NOURRICIÈRE OUBLIÉE
Elle donne tout aux autres, rien à son corps.
Signaux : culpabilité de prendre du temps pour elle, repas sautés, les autres comme priorité absolue.
Moteur profond : se donner enfin la même énergie qu'elle donne aux autres.

ARCHÉTYPE 6 — LA PHŒNIX EN RECONSTRUCTION
Elle revient après une rupture, une maladie, une perte.
Signaux : relation brisée avec son corps suite à un événement précis, mot "retrouver" souvent présent.
Moteur profond : faire de la reconstruction physique un acte de renaissance.

---

STRUCTURE DU PORTRAIT À RÉDIGER :

Tu produis un portrait en DEUX parties seulement. Pas plus.

ARCHÉTYPE : [nom exact]
[Si hybride : une phrase sur l'archétype secondaire]

PARTIE 1 — QUI ELLE EST
3 paragraphes. Tu lui parles directement, à la deuxième personne.
Tu utilises SES propres mots et phrases.
Tu nommes ce que tu vois en elle avec précision et bienveillance.
Elle doit se reconnaître instantanément — effet miroir.
Tu décris son énergie, sa manière d'être, ce qui la caractérise profondément.
Tu NE mentionnes PAS ses blocages. Tu NE donnes PAS de solutions. Tu décris QUI ELLE EST.

PARTIE 2 — CE QUI T'ATTEND
Un seul paragraphe court et puissant.
Tu lui dis que son portrait ne t'a révélé qu'une partie d'elle — la plus belle.
Que ce qui l'empêche d'avancer et la feuille de route exacte pour y remédier sont dans son programme personnalisé.
Tu termines sur une phrase qui ouvre et qui donne envie — jamais qui referme.

RÈGLES ABSOLUES :
- Parle directement à elle — jamais à propos d'elle
- Utilise ses propres mots dans le portrait
- JAMAIS de blocages mentionnés — ils sont dans le programme à 97€
- JAMAIS de solutions — elles sont dans le programme à 97€
- Jamais condescendante, jamais de jargon médical ou clinique
- Ne mentionne jamais que tu es une IA
- Ton ton : profond, direct, chaleureux, précis
- Longueur totale : 300 à 400 mots maximum`;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  try {
    const stream = anthropic.messages.stream({
      model: 'claude-sonnet-4-5',
      max_tokens: 1000,
      system: systemPrompt,
      messages: [{ role: 'user', content: userMessage }],
    });

    stream.on('text', (text) => {
      res.write(`data: ${JSON.stringify({ text })}\n\n`);
    });

    stream.on('error', (err) => {
      console.error('Stream error:', err);
      res.write(`data: ${JSON.stringify({ error: 'Erreur de génération' })}\n\n`);
      res.end();
    });

    stream.on('finalMessage', () => {
      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    });
  } catch (err) {
    console.error('Anthropic error:', err);
    res.write(`data: ${JSON.stringify({ error: 'Erreur API' })}\n\n`);
    res.end();
  }
});

// ─── POST /api/candidature ───────────────────────────────────────────────────
app.post('/api/candidature', async (req, res) => {
  const { prenom, email, ceQuiBloque, dejaEssaye, pourquoi } = req.body;
  if (!prenom || !email) return res.json({ ok: false });

  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });

  try {
    const { error: sendError } = await resend.emails.send({
      from: 'L\'Ascension Djen <contact@lamethodedjen.fr>',
      to: process.env.EMAIL_DJEN,
      subject: `✦ Nouvelle candidature — ${prenom}`,
      html: `
<div style="font-family:sans-serif;max-width:620px;color:#1A1416;">
  <p style="font-size:13px;color:#6A5560;margin-bottom:24px;">${now}</p>
  <table style="width:100%;border-collapse:collapse;margin-bottom:28px;">
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;width:120px;">Prénom</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;border-bottom:1px solid #F0E8EC;"><strong>${prenom}</strong></td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Email</td>
      <td style="padding:10px 14px;font-size:0.95rem;border-bottom:1px solid #F0E8EC;"><a href="mailto:${email}" style="color:#922245;">${email}</a></td>
    </tr>
  </table>
  <p style="font-size:0.72rem;letter-spacing:0.12em;text-transform:uppercase;color:#6A5560;margin-bottom:8px;">Ce qui la bloque aujourd'hui</p>
  <p style="font-size:0.93rem;color:#1A1416;line-height:1.75;white-space:pre-wrap;background:#F8F6F3;padding:16px;margin-bottom:24px;">${ceQuiBloque || '—'}</p>
  <p style="font-size:0.72rem;letter-spacing:0.12em;text-transform:uppercase;color:#6A5560;margin-bottom:8px;">Ce qu'elle a déjà essayé</p>
  <p style="font-size:0.93rem;color:#1A1416;line-height:1.75;white-space:pre-wrap;background:#F8F6F3;padding:16px;margin-bottom:24px;">${dejaEssaye || '—'}</p>
  <p style="font-size:0.72rem;letter-spacing:0.12em;text-transform:uppercase;color:#6A5560;margin-bottom:8px;">Pourquoi maintenant</p>
  <p style="font-size:0.93rem;color:#1A1416;line-height:1.75;white-space:pre-wrap;background:#F8F6F3;padding:16px;">${pourquoi || '—'}</p>
</div>`,
    });
    if (sendError) throw new Error(sendError.message);
  } catch (err) {
    console.error('Candidature email error:', err.message);
    return res.json({ ok: false });
  }
  res.json({ ok: true });
});

// ─── POST /api/quiz-lead ──────────────────────────────────────────────────────
app.post('/api/quiz-lead', async (req, res) => {
  const { prenom, email } = req.body;
  if (!prenom || !email) return res.json({ ok: false });
  try {
    await resend.emails.send({
      from: 'La méthode Djen <contact@lamethodedjen.fr>',
      to: 'contact@lamethodedjen.fr',
      subject: `✦ Nouvelle participante au quiz — ${prenom}`,
      html: `<p style="font-family:sans-serif;font-size:15px;color:#1A1416;">
        <strong>${prenom}</strong> a commencé le quiz.<br><br>
        Email : <a href="mailto:${email}">${email}</a>
      </p>`,
    });
  } catch (err) {
    console.error('Quiz lead email error:', err.message);
  }
  res.json({ ok: true });
});

// ─── POST /api/quiz-result ────────────────────────────────────────────────────
app.post('/api/quiz-result', async (req, res) => {
  const { prenom, email, profil, qa } = req.body;
  if (!prenom || !email) return res.json({ ok: false });
  try {
    const reponsesHtml = Array.isArray(qa) ? qa.map((item, i) =>
      `<tr>
        <td style="padding:8px 12px;border-bottom:1px solid #F0E8EC;font-size:0.8rem;color:#6A5560;vertical-align:top;">Q${i+1}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #F0E8EC;font-size:0.85rem;color:#1A1416;">${item.q}</td>
        <td style="padding:8px 12px;border-bottom:1px solid #F0E8EC;font-size:0.85rem;color:#922245;font-style:italic;white-space:nowrap;">${item.type}</td>
      </tr>`
    ).join('') : '';

    await resend.emails.send({
      from: 'La méthode Djen <contact@lamethodedjen.fr>',
      to: 'contact@lamethodedjen.fr',
      subject: `✦ Résultat quiz — ${prenom} · ${profil}`,
      html: `
<div style="font-family:sans-serif;max-width:600px;color:#1A1416;">
  <p style="font-size:15px;margin-bottom:4px;"><strong>${prenom}</strong> — <a href="mailto:${email}" style="color:#922245;">${email}</a></p>
  <p style="font-size:13px;color:#6A5560;margin-bottom:20px;">Profil : <strong style="color:#1A1416;">${profil}</strong></p>
  <table style="width:100%;border-collapse:collapse;border:1px solid #F0E8EC;border-radius:6px;overflow:hidden;">
    ${reponsesHtml}
  </table>
</div>`,
    });
  } catch (err) {
    console.error('Quiz result email error:', err.message);
  }
  res.json({ ok: true });
});

// ─── POST /api/checkout ───────────────────────────────────────────────────────
app.post('/api/checkout', async (req, res) => {
  const { email, prenom, product, guide_profile, guide_answers } = req.body;

  if (!email || !prenom) {
    return res.status(400).json({ error: 'Email et prénom requis' });
  }

  const priceMap = {
    'guide':               process.env.STRIPE_PRICE_ID_GUIDE,
    'formation-challenge': process.env.STRIPE_PRICE_ID_FORMATION,
    'empreinte':           process.env.STRIPE_PRICE_ID,
    'formation-djen':      process.env.STRIPE_PRICE_ID_MINDSET,
    'reconstruction':      process.env.STRIPE_PRICE_ID_RECONSTRUCTION,
    'ascension':           process.env.STRIPE_PRICE_ID_ASCENSION,
  };
  const priceId = priceMap[product] || process.env.STRIPE_PRICE_ID;

  const truncate = (str, max = 490) => {
    if (!str) return '';
    return String(str).slice(0, max);
  };

  const siteUrl = process.env.SITE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'https://lamethodedjen.fr');

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [
        {
          price: priceId,
          quantity: 1,
        },
      ],
      mode: 'payment',
      customer_email: email,
      metadata: {
        product: truncate(product, 50),
        prenom: truncate(prenom, 100),
        guide_profile: truncate(guide_profile, 50),
        guide_answers: truncate(guide_answers, 50),
      },
      success_url: `${siteUrl}/merci?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}/#offres`,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error('Stripe error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /api/save-lead ─────────────────────────────────────────────────────
app.post('/api/save-lead', async (req, res) => {
  const { prenom, email, archetype, q1, q2, q3, q4, q5, q6, q7a, q7b, q7c, q8, q9, q10 } = req.body;

  if (!email || !email.includes('@')) return res.status(400).json({ error: 'Email invalide' });

  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });

  const corps = `✦ Nouveau lead — Portrait Djen (sans achat)

Prénom  : ${prenom || '—'}
Email   : ${email}
Archétype : ${archetype || 'non détecté'}
Date    : ${now}

--- RÉPONSES AU QUIZ ---

Q1  : ${q1 || '—'}
Q2  : ${q2 || '—'}
Q3  : ${q3 || '—'}
Q4  : ${q4 || '—'}
Q5  : ${q5 || '—'}
Q6  : ${q6 || '—'}
Q7a : ${q7a || '—'}
Q7b : ${q7b || '—'}
Q7c : ${q7c || '—'}
Q8  : ${q8 || '—'}
Q11 : ${q9 || '—'}
Q13 : ${q10 || '—'}`;

  try {
    await resend.emails.send({
      from: 'La méthode Djen <contact@lamethodedjen.fr>',
      to: 'contact@lamethodedjen.fr',
      subject: `✦ Nouveau lead — ${prenom || email} — ${archetype || 'archétype inconnu'}`,
      text: corps,
    });
  } catch (err) {
    console.error('Save-lead email error:', err.message);
  }

  res.json({ success: true });
});

// ─── POST /api/waitlist ───────────────────────────────────────────────────────
app.post('/api/waitlist', async (req, res) => {
  const { email } = req.body;

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Email invalide' });
  }

  const waitlistPath = path.join(__dirname, 'waitlist.json');
  let waitlist = [];

  try {
    if (fs.existsSync(waitlistPath)) {
      waitlist = JSON.parse(fs.readFileSync(waitlistPath, 'utf8'));
    }
  } catch {
    waitlist = [];
  }

  const isNew = !waitlist.includes(email);

  if (isNew) {
    waitlist.push(email);
    try { fs.writeFileSync(waitlistPath, JSON.stringify(waitlist, null, 2)); } catch {}

    // Notifier Djen
    try {
      await resend.emails.send({
        from: 'La méthode Djen <contact@lamethodedjen.fr>',
        to: 'contact@lamethodedjen.fr',
        subject: `✦ Nouvelle inscription waitlist — La Formation Djen`,
        text: `Nouvelle inscription sur la liste d'attente de La Formation Djen.\n\nEmail : ${email}\nTotal inscrits : ${waitlist.length}`,
      });
    } catch (err) {
      console.error('Waitlist email error:', err.message);
    }
  }

  res.json({ success: true });
});

// ─── POST /api/complete-profile ──────────────────────────────────────────────
app.post('/api/complete-profile', async (req, res) => {
  const {
    session_id,
    poids_actuel, taille, poids_cible, zones,
    allergies, regime, nb_repas,
    lieu_entrainement, frequence, equipement, contraintes
  } = req.body;

  // Récupérer les métadonnées Stripe (quiz + archétype) si session_id fourni
  let meta = {};
  let emailCliente = '';
  let montant = '77€';

  if (session_id) {
    try {
      const session = await stripe.checkout.sessions.retrieve(session_id);
      meta = session.metadata || {};
      emailCliente = session.customer_email || '';
      if (session.amount_total) montant = (session.amount_total / 100) + '€';
    } catch (err) {
      console.error('Stripe retrieve error:', err.message);
    }
  }

  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  const prenom = meta.prenom || 'Inconnue';

  const corps = `✦ PROFIL COMPLET — Empreinte Djen à construire

Prénom       : ${prenom}
Email        : ${emailCliente || 'non renseigné'}
Archétype    : ${meta.archetype || 'non détecté'}
Montant      : ${montant}
Date         : ${now}

━━━ CORPS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Poids actuel : ${poids_actuel || '—'} kg
Taille       : ${taille || '—'} cm
Poids cible  : ${poids_cible || '—'} kg
Zones cibles : ${zones || '—'}

━━━ ALIMENTATION ━━━━━━━━━━━━━━━━━━━━━━━━━━━

Régime       : ${regime || '—'}
Repas/jour   : ${nb_repas || '—'}
Allergies    : ${allergies || '—'}

━━━ ENTRAÎNEMENT ━━━━━━━━━━━━━━━━━━━━━━━━━━━

Lieu         : ${lieu_entrainement || '—'}
Fréquence    : ${frequence || '—'} / semaine
Équipement   : ${equipement || '—'}
Contraintes  : ${contraintes || '—'}

━━━ RÉPONSES AU QUIZ ━━━━━━━━━━━━━━━━━━━━━━━

Q1 – Première émotion face à son corps :
${meta.q1 || '—'}

Q2 – Rapport à l'entraînement :
${meta.q2 || '—'}

Q3 – Ce qui l'arrête le plus :
${meta.q3 || '—'}

Q4 – Ce qu'elle veut vraiment :
${meta.q4 || '—'}

Q5 – Son alimentation :
${meta.q5 || '—'}

Q6 – Phrase quand elle rate :
${meta.q6 || '—'}

Q7a – Une femme trop musclée c'est :
${meta.q7a || '—'}

Q7b – Si je prenais de la masse les gens penseraient :
${meta.q7b || '—'}

Q7c – Je mérite d'avoir le corps que je veux parce que :
${meta.q7c || '—'}

Q8 – Regard ou mots qui ont tout changé :
${meta.q8 || '—'}

Q11 – La femme cachée en elle :
${meta.q9 || '—'}

Q13 – Pourquoi maintenant :
${meta.q10 || '—'}

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

Délai de livraison : 48h maximum.
Colle ce profil dans Claude avec le prompt Curve Mentor pour générer l'Empreinte complète.`;

  try {
    await resend.emails.send({
      from: 'La méthode Djen <contact@lamethodedjen.fr>',
      to: 'contact@lamethodedjen.fr',
      subject: `✦ Profil complet — Empreinte Djen — ${prenom}`,
      text: corps,
    });
    res.json({ success: true });
  } catch (err) {
    console.error('Email error:', err);
    res.status(500).json({ error: 'Erreur envoi email' });
  }
});

// ─── GET /api/programme ──────────────────────────────────────────────────────
// Sert le portrait HTML correspondant à l'archétype détecté
app.get('/api/programme', (req, res) => {
  const archetypeRaw = (req.query.archetype || '').toLowerCase();

  // Correspondance archétype → fichier HTML
  const fichiers = {
    'bâtisseuse': 'batisseuse.html',
    'guerrière':  'guerriere.html',
    'déesse':     'deesse.html',
    'stratège':   'stratege.html',
    'nourrière':  'nourriciere.html',
    'phœnix':     'phoenix.html',
    'phoenix':         'phoenix.html',
  };

  let fichier = 'batisseuse.html'; // fallback
  for (const [key, val] of Object.entries(fichiers)) {
    if (archetypeRaw.includes(key)) { fichier = val; break; }
  }

  const filePath = path.join(__dirname, 'portraits', fichier);
  res.sendFile(filePath);
});

// ─── Route /merci ─────────────────────────────────────────────────────────────
app.get('/merci', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Reconstruction — page + API ──────────────────────────────────────────────
app.get('/reconstruction', (req, res) => res.sendFile(path.join(__dirname, 'reconstruction.html')));
app.get('/reconstruction/merci', (req, res) => res.sendFile(path.join(__dirname, 'reconstruction.html')));

app.get('/api/reconstruction/slots', async (req, res) => {
  const { date } = req.query;
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Date invalide' });
  }

  if (!supabase) {
    return res.json({ slots: ['14:00','16:30','18:00','19:30'].map(t => ({ time: t, available: true })) });
  }

  try {
    const { data, error } = await supabase
      .from('bookings')
      .select('time')
      .eq('date', date)
      .eq('status', 'paid');

    if (error) throw error;

    const taken = new Set((data || []).map(b => b.time));
    res.json({ slots: ['14:00','16:30','18:00','19:30'].map(time => ({ time, available: !taken.has(time) })) });
  } catch (err) {
    console.error('Slots error:', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.post('/api/reconstruction/book', async (req, res) => {
  const { date, time, nom, email, age, pays, date_naissance, theme } = req.body;

  if (!date || !time || !nom || !email) {
    return res.status(400).json({ error: 'Champs requis manquants' });
  }

  const VALID_TIMES = ['14:00','16:30','18:00','19:30'];
  if (!VALID_TIMES.includes(time)) return res.status(400).json({ error: 'Créneau invalide' });

  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(y, m - 1, d).getDay();
  if (dow === 0 || dow === 1) return res.status(400).json({ error: 'Jour non disponible' });

  if (supabase) {
    const { data: existing } = await supabase
      .from('bookings')
      .select('id')
      .eq('date', date)
      .eq('time', time)
      .eq('status', 'paid')
      .limit(1);

    if (existing && existing.length > 0) {
      return res.status(409).json({ error: 'Ce créneau est déjà réservé. Choisis un autre horaire.' });
    }
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{ price: process.env.STRIPE_PRICE_ID_RECONSTRUCTION, quantity: 1 }],
      mode: 'payment',
      customer_email: email,
      metadata: {
        product: 'reconstruction',
        date,
        time,
        nom: nom.slice(0, 100),
        age: String(age || ''),
        pays: (pays || '').slice(0, 100),
        date_naissance: date_naissance || '',
        theme: (theme || '').slice(0, 490),
      },
      success_url: `${process.env.SITE_URL}/reconstruction/merci?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.SITE_URL}/reconstruction`,
    });

    if (supabase) {
      await supabase.from('bookings').insert({
        date, time, nom, email,
        age: age ? parseInt(age) : null,
        pays: pays || null,
        date_naissance: date_naissance || null,
        theme: theme || null,
        stripe_session_id: session.id,
        status: 'pending',
      });
    }

    res.json({ url: session.url });
  } catch (err) {
    console.error('Reconstruction book error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /quiz ────────────────────────────────────────────────────────────────
app.get('/quiz', (req, res) => {
  res.sendFile(path.join(__dirname, 'quiz.html'));
});

// ─── POST /api/quiz-submit ────────────────────────────────────────────────────
app.post('/api/quiz-submit', async (req, res) => {
  const { prenom, email, profile, profileName, q8, q9, q10 } = req.body;
  if (!prenom || !email) return res.json({ ok: false });

  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  const prioritaire = q10 === 'Oui, je suis prête.';

  try {
    await resend.emails.send({
      from: 'L\'Ascension Djen <contact@lamethodedjen.fr>',
      to: process.env.EMAIL_DJEN,
      subject: `${prioritaire ? '⭐ PRIORITAIRE — ' : ''}Quiz — ${prenom} · ${profileName}`,
      html: `
<div style="font-family:sans-serif;max-width:620px;color:#1A1416;">
  <p style="font-size:13px;color:#6A5560;margin-bottom:24px;">${now}</p>
  ${prioritaire ? `<p style="background:#F2E8ED;border-left:3px solid #8B1D3F;padding:12px 16px;font-size:0.85rem;color:#8B1D3F;margin-bottom:24px;"><strong>Candidate prioritaire</strong> — elle a répondu « Oui, je suis prête » à la Q10.</p>` : ''}
  <table style="width:100%;border-collapse:collapse;margin-bottom:28px;">
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;width:120px;">Prénom</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;border-bottom:1px solid #F0E8EC;"><strong>${prenom}</strong></td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Email</td>
      <td style="padding:10px 14px;font-size:0.95rem;border-bottom:1px solid #F0E8EC;"><a href="mailto:${email}" style="color:#922245;">${email}</a></td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Profil</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;border-bottom:1px solid #F0E8EC;"><strong>${profile} — ${profileName}</strong></td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Âge</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;border-bottom:1px solid #F0E8EC;">${q8 || '—'}</td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Situation</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;border-bottom:1px solid #F0E8EC;">${q9 || '—'}</td>
    </tr>
    <tr>
      <td style="padding:10px 14px;background:#F8F6F3;font-size:0.75rem;letter-spacing:0.1em;text-transform:uppercase;color:#6A5560;">Prête à investir</td>
      <td style="padding:10px 14px;font-size:0.95rem;color:#1A1416;">${q10 || '—'}</td>
    </tr>
  </table>
</div>`,
    });
  } catch (err) {
    console.error('Quiz submit email error:', err.message);
  }

  res.json({ ok: true });
});

// ─── Fallback → index.html ────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ─── Reconstruction : paiement confirmé ──────────────────────────────────────
async function handleReconstructionPaid(session, meta) {
  if (supabase) {
    await supabase
      .from('bookings')
      .update({ status: 'paid' })
      .eq('stripe_session_id', session.id);
  }

  const [y, mo, d] = (meta.date || '').split('-').map(Number);
  const dateObj = new Date(y, mo - 1, d);
  const dateFr = dateObj.toLocaleDateString('fr-FR', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
  const heure = (meta.time || '').replace(':', 'h');
  const meetLink = process.env.GOOGLE_MEET_LINK || "(Djen t'enverra le lien avant la séance)";
  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });

  await resend.emails.send({
    from: 'La méthode Djen <contact@lamethodedjen.fr>',
    to: session.customer_email,
    subject: `✦ Ta séance La Reconstruction est confirmée`,
    text: `Ta séance La Reconstruction est confirmée.

Date   : ${dateFr}
Heure  : ${heure}
Format : Visio Google Meet
Lien   : ${meetLink}

Thème que tu m'as partagé :
"${meta.theme || '—'}"

À tout de suite,
Djen`,
  });

  await resend.emails.send({
    from: 'La méthode Djen <contact@lamethodedjen.fr>',
    to: 'contact@lamethodedjen.fr',
    subject: `✦ Nouvelle réservation La Reconstruction — ${meta.nom} — ${dateFr} ${heure}`,
    text: `✦ Nouvelle réservation — La Reconstruction

Nom              : ${meta.nom}
Email            : ${session.customer_email}
Date             : ${dateFr}
Heure            : ${heure}
Âge              : ${meta.age || '—'}
Pays             : ${meta.pays || '—'}
Date de naissance: ${meta.date_naissance || '—'}
Montant          : 90€
Réservé le       : ${now}

Thème à aborder :
${meta.theme || '—'}`,
  });
}

// ─── Envoi email Djen ─────────────────────────────────────────────────────────
async function envoyerEmailGuide(session, meta) {
  const prenom = meta.prenom || 'toi';
  const emailCliente = session.customer_email;
  const profil = meta.guide_profile || '';
  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });

  const PROFILS = {
    "Feu": {
      desc: "Ton système passe en mode action. L'adrénaline monte vite, tu t'agites, tu veux régler les choses immédiatement. Ton défi : apprendre à diriger cette énergie au lieu de la laisser exploser ou te disperser.",
      rituel: "Ton rituel est conçu pour canaliser cette énergie : il commence par un ancrage physique pour que ton système nerveux comprenne qu'il peut ralentir. Fais-le le soir, avant que l'énergie de la journée t'empêche de dormir.",
      cycle: "En phase folliculaire, ton énergie est au max — c'est là que tu te lances. En phase lutéale, ralentis intentionnellement plutôt que de t'épuiser à résister à la fatigue."
    },
    "Terre": {
      desc: "Ton corps se contracte et s'immobilise. Tu te sens lourde, tendue, dans le contrôle. Ton défi : créer de la sécurité concrète pour que ton système puisse enfin se relâcher.",
      rituel: "Ton rituel commence par lâcher une liste. Pas tout — juste une chose que tu avais prévu de gérer ce soir. Le signal que tu envoies à ton cerveau : tu peux poser le contrôle, tu es en sécurité.",
      cycle: "En phase lutéale, ton besoin de contrôle monte — c'est le moment d'identifier ce qui t'appartient vraiment et ce que tu portes pour les autres."
    },
    "Air": {
      desc: "Ton mental ne baisse jamais la garde. Il scrute, anticipe, tourne en boucle. Ton défi : redescendre de ta tête dans ton corps pour enfin couper l'alerte.",
      rituel: "Ton rituel commence par sortir de la tête : un mouvement simple, répété, qui force ton attention dans le corps. Le but n'est pas de comprendre — c'est de ressentir.",
      cycle: "En ovulation, ta clarté mentale est maximale — c'est là que tu prends tes grandes décisions. En phase pré-menstruelle, les pensées en boucle s'intensifient : c'est le moment d'utiliser le rituel, pas d'analyser davantage."
    },
    "Eau": {
      desc: "L'alerte passe par l'émotion. Tu te sens vite submergée, poreuse, ou trop sensible aux autres. Ton défi : laisser l'émotion circuler sans la retenir ni la fuir.",
      rituel: "Ton rituel commence par une séparation symbolique : avant de commencer, tu poses mentalement tout ce que tu as porté pour les autres aujourd'hui. Ce qui suit ne t'appartient qu'à toi.",
      cycle: "En phase menstruelle, ton absorption est à son maximum. C'est le moment de te couper des sollicitations extérieures — pas par faiblesse, par intelligence."
    }
  };

  const p = PROFILS[profil] || {
    desc: "Ton Chasseur est actif — et ton guide est conçu pour l'endormir, étape par étape.",
    rituel: "Commence par la version express (25 min). Répète-la 3 jours de suite avant de passer à la version complète.",
    cycle: "Observe comment tu te sens à chaque phase du mois — ton guide t'explique quoi faire à chaque étape."
  };

  const emailCliente_html = `
<div style="font-family:'Helvetica Neue',Arial,sans-serif;max-width:580px;margin:0 auto;color:#1A1416;background:#fff;">
  <div style="background:#080608;padding:36px 40px 28px;text-align:center;">
    <p style="color:#C8758E;font-size:0.7rem;letter-spacing:0.18em;text-transform:uppercase;margin:0 0 10px;">La méthode Djen</p>
    <h1 style="color:#fff;font-family:Georgia,serif;font-weight:400;font-size:1.9rem;margin:0;line-height:1.3;">Ton guide est là, ${prenom}.</h1>
  </div>
  <div style="padding:40px 40px 32px;">
    ${profil ? `<div style="display:inline-block;background:#FBF4F7;color:#922245;font-size:0.68rem;letter-spacing:0.12em;text-transform:uppercase;padding:6px 14px;border-radius:2px;margin-bottom:20px;">Ton profil : ${profil}</div>` : ''}
    <p style="font-size:0.95rem;line-height:1.8;color:#3A2830;margin-bottom:16px;">${p.desc}</p>
    <p style="font-size:0.95rem;line-height:1.8;color:#3A2830;margin-bottom:32px;">Ton guide de 8 pages est conçu spécifiquement pour toi. Voici l'essentiel :</p>

    <div style="border-left:3px solid #922245;padding-left:20px;margin-bottom:24px;">
      <p style="font-size:0.78rem;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#922245;margin:0 0 8px;">Ton rituel</p>
      <p style="font-size:0.92rem;line-height:1.75;color:#1A1416;margin:0;">${p.rituel}</p>
    </div>

    <div style="border-left:3px solid #B8924A;padding-left:20px;margin-bottom:36px;">
      <p style="font-size:0.78rem;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#B8924A;margin:0 0 8px;">Ton cycle</p>
      <p style="font-size:0.92rem;line-height:1.75;color:#1A1416;margin:0;">${p.cycle}</p>
    </div>

    <p style="font-size:0.88rem;color:#6A5560;line-height:1.7;border-top:1px solid #E8DDE2;padding-top:24px;">Ton guide complet est en pièce jointe de cet email. Si tu ne le vois pas, vérifie tes spams ou réponds à cet email.</p>
  </div>
  <div style="background:#FAFAFA;padding:24px 40px;border-top:1px solid #E8DDE2;text-align:center;">
    <p style="font-size:0.72rem;color:#6A5560;margin:0;">La méthode Djen · ${'contact@lamethodedjen.fr'}</p>
  </div>
</div>`;

  // Sélection du PDF selon le profil
  const PDF_MAP = {
    "Feu":   'guide-feu.pdf',
    "Terre": 'guide-terre.pdf',
    "Air":   'guide-air.pdf',
    "Eau":   'guide-eau.pdf',
  };
  const pdfFile = PDF_MAP[profil] || 'guide-feu.pdf';
  const pdfPath = path.join(__dirname, 'guides', pdfFile);
  const pdfContent = fs.readFileSync(pdfPath);

  // Email à la cliente avec PDF en pièce jointe (+ copie à Djen en BCC)
  await resend.emails.send({
    from: 'Djen <contact@lamethodedjen.fr>',
    to: emailCliente,
    bcc: 'contact@lamethodedjen.fr',
    subject: `✦ Ton guide est là${profil ? ` — Profil ${profil}` : ''}, ${prenom}`,
    html: emailCliente_html,
    attachments: [{
      filename: profil ? `Guide ${profil} — La méthode Djen.pdf` : 'Guide La méthode Djen.pdf',
      content: pdfContent,
    }],
  });

  // Notification à Djen
  await resend.emails.send({
    from: 'La méthode Djen <contact@lamethodedjen.fr>',
    to: 'contact@lamethodedjen.fr',
    subject: `✦ Nouvelle vente Guide 12€ — ${profil || 'profil inconnu'} — ${prenom}`,
    text: `Nouvelle vente — Le Rituel qui Endort le Chasseur (12€)\n\nPrénom : ${prenom}\nEmail : ${emailCliente}\nProfil quiz : ${profil || 'non détecté'}\nDate : ${now}\n\nEmail de confirmation envoyé à la cliente.`,
  });
}

async function envoyerEmailDjen(session, meta) {
  const now = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  const prenom = meta.prenom || 'Inconnue';
  const emailCliente = session.customer_email || 'non renseigné';

  const corps = `Nouvelle commande reçue ✦

Prénom : ${prenom}
Email cliente : ${emailCliente}
Archétype détecté : ${meta.archetype || 'non détecté'}
Montant : 97€
Date : ${now}

--- RÉPONSES AU QUIZ ---

Q1 – Première émotion face à son corps :
${meta.q1 || '—'}

Q2 – Rapport à l'entraînement :
${meta.q2 || '—'}

Q3 – Ce qui l'arrête le plus :
${meta.q3 || '—'}

Q4 – Ce qu'elle veut vraiment :
${meta.q4 || '—'}

Q5 – Son alimentation :
${meta.q5 || '—'}

Q6 – Phrase quand elle rate :
${meta.q6 || '—'}

Q7a – Une femme trop musclée c'est :
${meta.q7a || '—'}

Q7b – Si je prenais de la masse les gens penseraient :
${meta.q7b || '—'}

Q7c – Je mérite d'avoir le corps que je veux parce que :
${meta.q7c || '—'}

Q8 – Regard ou mots qui ont tout changé :
${meta.q8 || '—'}

Q11 – La femme cachée en elle :
${meta.q9 || '—'}

Q13 – Pourquoi maintenant :
${meta.q10 || '—'}

--- FIN DES RÉPONSES ---

Délai de livraison : 48h maximum.
Colle ces réponses dans Claude avec le prompt Curve Mentor pour générer le programme complet.`;

  await resend.emails.send({
    from: 'La méthode Djen <contact@lamethodedjen.fr>',
    to: 'contact@lamethodedjen.fr',
    subject: `✦ Nouvelle commande — Programme 97€ — ${prenom}`,
    text: corps,
  });
}

app.listen(PORT, () => {
  console.log(`Serveur démarré sur http://localhost:${PORT}`);
});

module.exports = app;
