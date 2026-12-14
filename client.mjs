#!/usr/bin/env node
// Client de la création de fiches assistée (boutique Plaine Altitude). Appelé par la skill « fiche-produit » de Claude Code.
// Réglages : fichier .pa-fiches.json dans le dossier personnel (compte, mot de passe d'application ; « site » seulement pour un
// site d'essai, la boutique en production par défaut). Jamais affichés.
//
//   node client.mjs verifier                               teste la connexion et les droits
//   node client.mjs referentiel <famille> [fichier]        enregistre le référentiel (défaut : referentiel-<famille>.json)
//   node client.mjs doublons "<marque>" "<modele>" [famille]
//   node client.mjs planche <photos.txt> [titre]           page numérotée des photos trouvées (une adresse ou un fichier par
//                                                          ligne, puis une note facultative)
//   node client.mjs coloris <coloris.json> [famille]       analyse les photos des coloris (couleurs dominantes) ; page de
//                                                          validation des pastilles dès que chaque coloris a ses « couleurs »
//   node client.mjs envoyer <fiche.json> [--essai] [--confirmer-nouveaux] [--forcer-doublon]
//   node client.mjs publier <fiche.json>                   publie le brouillon de fiche.json (après accord de l'utilisateur)
//   node client.mjs modifier <fiche.json> [--essai] [--confirmer-nouveaux] [--garder=cle1,cle2]
//                                                          modifie sur place la fiche déjà envoyée (brouillon ou publiée) :
//                                                          seul ce qui change est écrit ; --essai liste les changements
//   node client.mjs produits [--categorie=…] [--ids=…] [--adresses=…] [--q=…] [--statuts=publish,draft] [--details] [--sortie=f.json]
//                                                          sélection de fiches existantes (n'importe lesquelles) : liste, et avec
//                                                          --details déclinaisons, prix, promo, stock, ventes croisées
//   node client.mjs action <action.json> [--essai] [--confirmer-nouveaux]
//                                                          action sur des fiches existantes : ventes_croisees, prix, stock,
//                                                          declinaisons (tailles, coloris), option (« Sans sac » / « Avec sac ») ;
//                                                          --essai : changements prévus, rien écrit
//
// Pages locales (planche, coloris) : ouvertes une seule fois dans le navigateur, puis rechargées d'elles-mêmes quand la commande
// est relancée (pas de nouvel onglet).
// « envoyer » sans --essai envoie d'abord les images et documents pas encore reçus (une requête par fichier), note leur
// identifiant dans fiche.json (une relance ne les renvoie pas), puis crée le brouillon et note son identifiant (« brouillon_id »).
// Une fiche déjà envoyée se corrige ensuite par « modifier » (même produit, même adresse). Le rapport du serveur est gardé dans
// rapport-essai.json, rapport-envoi.json ou rapport-modification.json, à côté de fiche.json. Code de sortie 1 si le serveur refuse.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const REGLAGES = join(homedir(), '.pa-fiches.json');
// Les brouillons partent sur la boutique en production (demande de Bastien du 2026-11-27). « site » dans les réglages ne sert
// qu'aux essais de Bastien sur le site de développement.
const PRODUCTION = 'https://boutique.plaine-altitude.com';
function reglages() {
  if (!existsSync(REGLAGES)) sortir(`Réglages absents : créer ${REGLAGES} (voir INSTALLATION.md).`);
  const r = JSON.parse(readFileSync(REGLAGES, 'utf8'));
  r.site = (r.site || PRODUCTION).replace(/\/$/, '');
  for (const k of ['compte', 'mot_de_passe_application']) if (!r[k]) sortir(`Réglage « ${k} » manquant dans ${REGLAGES}.`);
  return r;
}
const nomSite = () => { const s = reglages().site; return s === PRODUCTION ? `la boutique en production (${s})` : `un site d'ESSAI, pas la production (${s})`; };
// Arrêt : code de sortie posé, puis fin sans process.exit (qui plante Node sous Windows après un fetch)
class Arret extends Error {}
function sortir(msg, code = 1) { console.error(msg); process.exitCode = code; throw new Arret(msg); }
process.on('uncaughtException', e => { if (!(e instanceof Arret)) { console.error(e); process.exitCode = 1; } });

async function api(methode, route, corps, requete = {}) {
  const r = reglages();
  const url = new URL(r.site.replace(/\/$/, '') + '/wp-json/pa/v1/fiches/' + route);
  for (const [k, v] of Object.entries(requete)) if (v) url.searchParams.set(k, v);
  const auth = 'Basic ' + Buffer.from(r.compte + ':' + r.mot_de_passe_application.replace(/\s+/g, '')).toString('base64');
  const rep = await fetch(url, {
    method: methode,
    headers: { Authorization: auth, ...(corps ? { 'Content-Type': 'application/json' } : {}) },
    body: corps ? JSON.stringify(corps) : undefined,
  });
  const texte = await rep.text();
  let donnees;
  try { donnees = JSON.parse(texte); } catch { donnees = { message: texte.slice(0, 500) }; }
  if (rep.status === 401 || rep.status === 403) sortir(`Accès refusé (${rep.status}) : compte ou mot de passe d'application à vérifier. ${donnees.message || ''}`);
  return { statut: rep.status, donnees };
}

function esc(t) { return String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
// Adresse d'une photo : http(s) telle quelle, fichier local en adresse file:// encodée (espaces, accents : dossier « LIVI 2 », 2026-11-27)
function source(adresse, base) { return /^https?:/i.test(adresse) ? adresse : pathToFileURL(resolve(base, adresse)).href; }
// Ligne de photos.txt : adresse (ou chemin, espaces permis) puis note facultative. Un chemin local est le plus long début de ligne
// qui désigne un fichier existant ; une adresse s'arrête au premier espace.
function lignePhoto(l, base) {
  if (/^https?:/i.test(l)) { const [a, ...n] = l.split(/\s+/); return [a, n.join(' ')]; }
  const morceaux = l.split(/(\s+)/);
  for (let i = morceaux.length; i > 0; i -= 2) {
    const chemin = morceaux.slice(0, i).join('');
    if (existsSync(resolve(base, chemin))) return [chemin, morceaux.slice(i).join('').trim()];
  }
  return [l, ''];
}
// Contrôle du serveur après écriture (déclinaison sans coloris, attribut vide…) : affiché bien en vue
function alerteControle(d) {
  if (!d || !(d.controle || []).length) return;
  console.log('\nATTENTION, contrôle après envoi : la fiche a des déclinaisons incomplètes, à signaler à l\'utilisateur avant toute publication :');
  for (const x of d.controle) console.log(`- ${x}`);
  process.exitCode = 1;
}
// Images et documents pas encore reçus : une requête par fichier (limite d'envoi du serveur), identifiant noté dans fiche.json
async function envoyerFichiers(fiche, chemin) {
  const commun = { marque: fiche.marque, modele: fiche.modele, nom: fiche.nom };
  const envoyer = async (el, extra, etiquette) => {
    if (el.id) return;
    const corps = { ...commun, ...extra };
    if (el.url) corps.url = el.url;
    else if (el.fichier) corps.donnees = readFileSync(resolve(dirname(resolve(chemin)), el.fichier)).toString('base64');
    else sortir(`${etiquette} : ni « url » ni « fichier ».`);
    const { statut, donnees } = await api('POST', 'image', corps);
    if (statut !== 200) sortir(`${etiquette} refusé (${statut}) : ${donnees.message || ''}\nCorriger fiche.json puis relancer (les fichiers déjà reçus ne sont pas renvoyés).`);
    el.id = donnees.id;
    writeFileSync(chemin, JSON.stringify(fiche, null, 1));
    console.log(`${etiquette} reçu : ${donnees.fichier} (${donnees.largeur} x ${donnees.hauteur})`);
  };
  for (const [i, im] of (fiche.images || []).entries()) await envoyer(im, { coloris: im.coloris || '', rang: i + 1 }, `Image ${i + 1} (${im.url ? basename(new URL(im.url).pathname) : im.fichier})`);
  for (const [i, doc] of (fiche.documents || []).entries()) await envoyer(doc, { type: 'document', titre: doc.titre || '' }, `Document ${i + 1} (${doc.titre || ''})`);
}
function page(titre, corps) {
  return `<!doctype html><html lang="fr"><meta charset="utf-8"><title>${esc(titre)}</title><style>
body{font:16px/1.6 system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;color:#292728;background:#f8fafb}
h1{font-size:2rem;margin:.2rem 0}h2{margin-top:2rem;border-bottom:2px solid #20c4c3}.meta{color:#0b7a79}
.planche{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px}
figure{margin:0;background:#fff;border-radius:12px;overflow:hidden;position:relative;box-shadow:0 1px 3px #0002}
figure b{position:absolute;top:6px;left:6px;background:#292728;color:#fff;border-radius:6px;padding:0 8px;font-size:1.1rem}
figure img{width:100%;aspect-ratio:4/3;object-fit:contain;background:#eee;display:block}figcaption,figure small{display:block;padding:4px 8px;font-size:.85rem}
.pastille{width:48px;height:48px;border-radius:10px;border:1px solid #ccc;margin:0 auto 4px}.pastille.rond{border-radius:50%}.coloris{display:flex;gap:16px;margin:1rem 0}.coloris span{text-align:center;font-size:.9rem}img.desc{float:right;width:300px;margin:0 0 1rem 1.5rem;border-radius:12px}.description h3{clear:both}
table{border-collapse:collapse;background:#fff}td,th{border:1px solid #ddd;padding:4px 10px;text-align:left}
</style><h1>${esc(titre)}</h1>${corps}</html>`;
}
// Pastille telle que la fiche l'affichera : bandes horizontales (voile) ou couleur simple / bicolore (autres familles)
function pastilleHtml(cs, voile) {
  if (!cs || !cs.length) return '<div class="pastille vide">?</div>';
  if (voile && cs.length > 1) return `<div class="pastille" style="background:linear-gradient(${cs.map((x, i) => `${x} ${(i * 100 / cs.length).toFixed(1)}% ${((i + 1) * 100 / cs.length).toFixed(1)}%`).join(',')})"></div>`;
  return `<div class="pastille rond" style="background:${cs[1] ? `linear-gradient(135deg,${cs[0]} 50%,${cs[1]} 50%)` : cs[0]}"></div>`;
}
// Écrit une page locale qui se recharge seule quand elle est réécrite (fichier <nom>-version.js), et ne l'ouvre qu'une fois
function pageLocale(sortie, html, afficher = true) {
  const version = sortie.replace(/\.html$/, '-version.js');
  const nom = basename(version);
  const veille = `<script>setInterval(()=>{const s=document.createElement('script');s.src='${nom}?'+Date.now();s.onload=()=>{if(window.__v0===undefined)window.__v0=window.__v;else if(window.__v!==window.__v0)location.reload();s.remove()};document.head.appendChild(s)},2000)</script>`;
  writeFileSync(sortie, html.replace('</html>', veille + '</html>'));
  writeFileSync(version, `window.__v=${Date.now()};`);
  const marque = sortie + '.ouverte';
  if (afficher && !existsSync(marque)) { writeFileSync(marque, ''); ouvrir(sortie); }
}
function ouvrir(fichier) {
  if (process.env.PA_FICHES_SANS_OUVRIR) return;   // essais automatiques : pas de fenêtre
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', fichier]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [fichier]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref(); } catch { /* le chemin est affiché */ }
}

const [commande, ...args] = process.argv.slice(2);
const options = new Set(args.filter(a => a.startsWith('--')));
const positions = args.filter(a => !a.startsWith('--'));

if (commande === 'verifier') {
  const { statut, donnees } = await api('GET', 'referentiel');
  if (statut !== 200) sortir(`Échec (${statut}) : ${donnees.message || JSON.stringify(donnees)}`);
  console.log(`Connexion correcte, brouillons envoyés sur ${nomSite()} : ${donnees.categories.length} catégories, ${donnees.marques.length} marques.`);
} else if (commande === 'referentiel') {
  const famille = positions[0] || '';
  const fichier = positions[1] || `referentiel-${famille || 'general'}.json`;
  const { statut, donnees } = await api('GET', 'referentiel', null, { famille });
  if (statut !== 200) sortir(`Échec (${statut}) : ${donnees.message || ''}`);
  writeFileSync(fichier, JSON.stringify(donnees, null, 1));
  console.log(`Référentiel enregistré dans ${fichier} (${donnees.modeles.length} fiches modèles).`);
} else if (commande === 'doublons') {
  const [marque, modele, famille] = positions;
  if (!marque || !modele) sortir('Usage : doublons "<marque>" "<modele>" [famille]');
  const { donnees } = await api('GET', 'doublons', null, { marque, modele, famille });
  console.log(donnees.length ? JSON.stringify(donnees, null, 1) : 'Aucun produit proche.');
} else if (commande === 'planche') {
  const liste = positions[0];
  if (!liste || !existsSync(liste)) sortir('Usage : planche <photos.txt> [titre]');
  const base = dirname(resolve(liste));
  const lignes = readFileSync(liste, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  const cartes = lignes.map((l, i) => {
    const [adresse, note] = lignePhoto(l, base);
    return `<figure><b>${i + 1}</b><img src="${esc(source(adresse, base))}" loading="lazy" onload="this.nextElementSibling.textContent=this.naturalWidth+' x '+this.naturalHeight+' px'+(Math.max(this.naturalWidth,this.naturalHeight)<800?' : petite, floue en grand':'')" onerror="this.nextElementSibling.textContent='photo introuvable'"><figcaption>chargement…</figcaption>${note ? `<small>${esc(note)}</small>` : ''}</figure>`;
  }).join('');
  const sortie = resolve(base, 'planche.html');
  pageLocale(sortie, page(positions[1] || 'Photos trouvées', `<p>Notez les numéros à garder, dans l'ordre voulu (la première sera l'image principale), et celles à mettre dans la description.</p><div class="planche">${cartes}</div>`));
  console.log(`Planche de ${lignes.length} photos : ${sortie}`);
} else if (commande === 'coloris') {
  // coloris.json : [{ "nom": "Lou", "code": "LOU", "image": "<photo du coloris chez le fabricant>", "couleurs": ["#…"] }]
  // Sans « couleurs » : le serveur analyse la photo et propose ses couleurs dominantes (« proposees »), écrites dans le fichier.
  const chemin = positions[0];
  if (!chemin || !existsSync(chemin)) sortir('Usage : coloris <coloris.json> [famille]');
  const base = dirname(resolve(chemin));
  const famille = positions[1] || 'parapente';
  const liste = JSON.parse(readFileSync(chemin, 'utf8'));
  for (const c of liste) {
    if (c.proposees || !c.image) continue;
    const corps = /^https?:/i.test(c.image) ? { url: c.image } : { donnees: readFileSync(resolve(base, c.image)).toString('base64') };
    const { statut, donnees } = await api('POST', 'coloris', corps);
    if (statut !== 200) { console.error(`Coloris ${c.nom} : analyse impossible (${donnees.message || statut})`); continue; }
    c.proposees = donnees.couleurs;
  }
  writeFileSync(chemin, JSON.stringify(liste, null, 1));
  const pastille = (cs, voile) => pastilleHtml(cs, voile);
  const lignes = liste.map((c, i) => `<tr><td><b>${i + 1}</b></td><td>${c.image ? `<img src="${esc(source(c.image, base))}">` : ''}</td>
    <td><b>${esc(c.nom)}</b>${c.code ? `<br><small>code ${esc(c.code)}</small>` : ''}</td>
    <td>${(c.proposees || []).map(x => `<span class="ech" style="background:${esc(x.hex)}"></span>${esc(x.hex)} ${x.part} %`).join('<br>')}</td>
    <td>${pastille(c.couleurs, famille === 'parapente')}<small>${esc((c.couleurs || []).join(' · ') || 'à choisir')}</small></td></tr>`).join('');
  const sortie = resolve(base, 'coloris.html');
  const html = page('Coloris à valider', `<style>td img{width:180px;aspect-ratio:4/3;object-fit:contain;background:#fff}.pastille{width:64px;height:64px;border-radius:12px;border:1px solid #ccc;margin-bottom:4px}.pastille.rond{border-radius:50%}.vide{display:grid;place-items:center}.ech{display:inline-block;width:14px;height:14px;border-radius:3px;margin-right:6px;vertical-align:middle;border:1px solid #ccc}td{vertical-align:middle}</style>
    <p>Pour chaque coloris : la photo du fabricant, les couleurs relevées sur la photo (part de la surface), et la pastille proposée telle qu'elle apparaîtra sur la fiche${famille === 'parapente' ? ' (étiquette à bandes, couleur principale en haut)' : ''}. Vérifiez le nom et les couleurs.</p>
    <table><tr><th></th><th>Photo</th><th>Nom</th><th>Couleurs relevées</th><th>Pastille</th></tr>${lignes}</table>`);
  // Page montrée seulement quand chaque coloris a ses couleurs retenues (pas de page de pastilles vides)
  const pret = liste.every(c => (c.couleurs || []).length);
  pageLocale(sortie, html, pret);
  console.log(pret ? `${liste.length} coloris, page de validation : ${sortie}` : `${liste.length} coloris analysés : choisir les « couleurs » de chacun, puis relancer (la page s'ouvrira alors).`);
  for (const c of liste) console.log(`- ${c.nom} : relevées ${(c.proposees || []).slice(0, 5).map(x => x.hex + ' ' + x.part + '%').join(', ') || 'aucune'} ; retenues ${(c.couleurs || []).join(' ') || 'à choisir'}`);
} else if (commande === 'envoyer') {
  const chemin = positions[0];
  if (!chemin || !existsSync(chemin)) sortir('Usage : envoyer <fiche.json> [--essai] [--confirmer-nouveaux] [--forcer-doublon]');
  const fiche = JSON.parse(readFileSync(chemin, 'utf8'));
  const essai = options.has('--essai');
  const deja = fiche.brouillon_id || fiche.publie_id;
  if (deja) sortir(`Cette fiche est déjà envoyée (produit ${deja}) : les corrections passent par « modifier » (même produit, même adresse).`);
  if (!essai) await envoyerFichiers(fiche, chemin);
  const { brouillon_id, publie_id, ...donneesFiche } = fiche;
  const corps = { ...donneesFiche, essai, confirmer_nouveaux: options.has('--confirmer-nouveaux'), forcer_doublon: options.has('--forcer-doublon') };
  const { statut, donnees } = await api('POST', 'brouillon', corps);
  writeFileSync(resolve(dirname(resolve(chemin)), essai ? 'rapport-essai.json' : 'rapport-envoi.json'), JSON.stringify(donnees, null, 1));
  if (statut === 200 && donnees.id) { fiche.brouillon_id = donnees.id; writeFileSync(chemin, JSON.stringify(fiche, null, 1)); }
  console.log(JSON.stringify(donnees, null, 1));
  if (statut === 200 && donnees.id) console.log(`\nBrouillon ${donnees.id} sur ${nomSite()}\nAperçu : ${donnees.apercu}\nÉdition : ${donnees.edition}`);
  if (statut !== 200) process.exitCode = 1;   // pas de process.exit après fetch : plantage de Node sous Windows
  alerteControle(donnees);
} else if (commande === 'modifier') {
  const chemin = positions[0];
  if (!chemin || !existsSync(chemin)) sortir('Usage : modifier <fiche.json> [--essai] [--confirmer-nouveaux] [--garder=cle1,cle2]');
  const fiche = JSON.parse(readFileSync(chemin, 'utf8'));
  const id = fiche.publie_id || fiche.brouillon_id;
  if (!id) sortir("Pas de produit dans fiche.json (ni brouillon_id ni publie_id) : la créer d'abord avec « envoyer ».");
  const essai = options.has('--essai');
  // Fichiers d'abord, même pour l'essai : le serveur compare les photos par identifiant (une photo déjà reçue n'est pas renvoyée)
  await envoyerFichiers(fiche, chemin);
  const { brouillon_id, publie_id, ...donneesFiche } = fiche;
  const garder = args.filter(o => o.startsWith('--garder=')).flatMap(o => o.slice(9).split(',')).map(x => x.trim()).filter(Boolean);
  const { statut, donnees } = await api('POST', 'modifier', { ...donneesFiche, id, essai, garder, confirmer_nouveaux: options.has('--confirmer-nouveaux') });
  writeFileSync(resolve(dirname(resolve(chemin)), essai ? 'rapport-essai.json' : 'rapport-modification.json'), JSON.stringify(donnees, null, 1));
  if (statut !== 200) { console.log(JSON.stringify(donnees, null, 1)); process.exitCode = 1; }
  else {
    const ch = donnees.changements || [], dg = donnees.gardes || [], dc = donnees.declinaisons || {};
    console.log(`${essai ? "ESSAI, rien n'est écrit. " : ''}Produit ${id} (${donnees.statut === 'publish' ? 'en ligne' : 'brouillon'}) sur ${nomSite()}`);
    if (donnees.sans_historique) console.log("Fiche créée avant le suivi des envois : une différence peut venir d'une retouche faite à la main (la faire confirmer ; --garder=<clé> pour la garder).");
    console.log(ch.length ? `\n${essai ? 'Changements prévus' : 'Changé'} (${ch.length}) :` : '\nAucun champ à changer.');
    for (const c of ch) console.log(`- [${c.cle}] ${c.libelle} : ${c.avant}  ->  ${c.apres}`);
    if ((dc.ajoutees || []).length) console.log(`\nDéclinaisons ${essai ? 'à ajouter' : 'ajoutées'} : ${dc.ajoutees.join(', ')}`);
    if ((dc.supprimees || []).length) console.log(`Déclinaisons ${essai ? 'à supprimer' : 'supprimées'} : ${dc.supprimees.join(', ')}`);
    if ((donnees.anciens_modeles || []).length) console.log(`Anciens modèles à relier : ${donnees.anciens_modeles.map(x => x.nom).join(', ')}`);
    if (dg.length) { console.log('\nGardé tel quel sur le site :'); for (const g of dg) console.log(`- [${g.cle}] ${g.libelle} : ${g.sur_le_site} (${g.raison})`); }
    for (const a of donnees.avertissements || []) console.log(`Avertissement : ${a}`);
    for (const e of donnees.erreurs || []) console.log(`Erreur : ${e}`);
    if (donnees.pret === false) console.log("PAS PRÊT : corriger les erreurs ci-dessus (rien ne sera écrit).");
    if (!essai) console.log(`\n${donnees.lien ? `En ligne : ${donnees.lien}\n` : ''}Aperçu : ${donnees.apercu}\nÉdition : ${donnees.edition}`);
    alerteControle(donnees);
  }
} else if (commande === 'publier') {
  const chemin = positions[0];
  if (!chemin || !existsSync(chemin)) sortir('Usage : publier <fiche.json>');
  const fiche = JSON.parse(readFileSync(chemin, 'utf8'));
  if (!fiche.brouillon_id) sortir("Pas de brouillon dans fiche.json : l'envoyer d'abord.");
  const { statut, donnees } = await api('POST', 'publier', { id: fiche.brouillon_id });
  if (statut !== 200) sortir(`Publication refusée (${statut}) : ${donnees.message || ''}`);
  fiche.publie_id = fiche.brouillon_id; delete fiche.brouillon_id;
  writeFileSync(chemin, JSON.stringify(fiche, null, 1));
  console.log(`Publiée sur ${nomSite()} : ${donnees.lien}\nÉdition : ${donnees.edition}`);
} else if (commande === 'produits') {
  const opt = k => (args.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3);
  const requete = { categorie: opt('categorie'), ids: opt('ids'), adresses: opt('adresses'), q: opt('q'), statuts: opt('statuts'), exclure: opt('exclure'), details: options.has('--details') ? '1' : '' };
  const { statut, donnees } = await api('GET', 'produits', null, requete);
  if (statut !== 200) sortir(`Sélection refusée (${statut}) : ${donnees.message || ''}`);
  for (const e of donnees.erreurs || []) console.log(`Attention : ${e}`);
  console.log(`${donnees.nombre} fiche(s) sur ${nomSite()} :`);
  for (const p of donnees.produits) {
    console.log(`- ${p.id} ${p.nom} (${p.statut === 'publish' ? 'en ligne' : p.statut}${p.ancien_modele ? ', ancien modèle' : ''}${p.fiche_assistee ? ', créée par la skill' : ''}) ${p.lien}`);
    if (p.ventes_croisees) console.log(`    ventes croisées : ${p.ventes_croisees.map(x => x.nom).join(', ') || 'aucune'}`);
    const ligne = x => `${x.prix || 'sans prix'} €${x.promo ? ` (promo ${x.promo} €${x.promo_fin ? ` jusqu'au ${x.promo_fin}` : ''})` : ''}, ${x.stock_gere ? `stock ${x.quantite}` : `stock non géré (${x.etat_stock})`}${x.commande_sans_stock ? ', commande sans stock' : ''}`;
    if (p.declinaisons) for (const v of p.declinaisons) console.log(`    ${[v.taille, v.coloris, v.etat, v.option].filter(Boolean).join(' / ')} : ${ligne(v)}`);
    else if (p.prix !== undefined) console.log(`    ${ligne(p)}`);
  }
  const sortie = opt('sortie');
  if (sortie) { writeFileSync(sortie, JSON.stringify(donnees, null, 1)); console.log(`Enregistré dans ${sortie}`); }
} else if (commande === 'action') {
  const chemin = positions[0];
  if (!chemin || !existsSync(chemin)) sortir('Usage : action <action.json> [--essai] [--confirmer-nouveaux]');
  const act = JSON.parse(readFileSync(chemin, 'utf8'));
  const essai = options.has('--essai');
  // Photos des nouveaux coloris (« image_url » ou « image_fichier ») : envoyées une fois, identifiant noté dans action.json
  if (act.action === 'declinaisons' && !essai) {
    for (const c of act.coloris || []) {
      if (c.image || !(c.image_url || c.image_fichier)) continue;
      const corps = { marque: act.marque || '', modele: act.modele || '', nom: act.nom || act.modele || '', coloris: c.nom, rang: 1 };
      if (c.image_url) corps.url = c.image_url; else corps.donnees = readFileSync(resolve(dirname(resolve(chemin)), c.image_fichier)).toString('base64');
      const { statut, donnees } = await api('POST', 'image', corps);
      if (statut !== 200) sortir(`Photo du coloris ${c.nom} refusée (${statut}) : ${donnees.message || ''}`);
      c.image = donnees.id; writeFileSync(chemin, JSON.stringify(act, null, 1));
      console.log(`Photo du coloris ${c.nom} reçue : ${donnees.fichier}`);
    }
  }
  const corps = { ...act, essai, confirmer_nouveaux: options.has('--confirmer-nouveaux') };
  for (const c of corps.coloris || []) { delete c.image_url; delete c.image_fichier; }
  const { statut, donnees } = await api('POST', 'action', corps);
  writeFileSync(resolve(dirname(resolve(chemin)), essai ? 'rapport-action-essai.json' : 'rapport-action.json'), JSON.stringify(donnees, null, 1));
  if (!donnees.fiches) sortir(`Action refusée (${statut}) : ${donnees.message || JSON.stringify(donnees)}`);
  console.log(`${essai ? "ESSAI, rien n'est écrit. " : (donnees.ecrit ? '' : "RIEN N'EST ÉCRIT (refus). ")}Action « ${donnees.action} » sur ${donnees.nombre} fiche(s) de ${nomSite()} : ${donnees.a_changer} à changer.`);
  for (const e of donnees.erreurs || []) console.log(`Erreur : ${e}`);
  for (const a of donnees.avertissements || []) console.log(`Avertissement : ${a}`);
  if ((donnees.nouveaux?.tailles || []).length) console.log(`Tailles nouvelles sur le site (à faire valider, puis --confirmer-nouveaux) : ${donnees.nouveaux.tailles.join(', ')}`);
  for (const f of donnees.fiches) {
    if (!f.changements.length && !f.erreurs.length && !f.avertissements.length) continue;
    console.log(`\n${f.id} ${f.nom} (${f.statut === 'publish' ? 'en ligne' : f.statut}) ${f.lien}`);
    for (const c of f.changements) console.log(`  - ${c.quoi} : ${c.avant || '(rien)'}  ->  ${c.apres}`);
    for (const e of f.erreurs) console.log(`  Erreur : ${e}`);
    for (const a of f.avertissements) console.log(`  Avertissement : ${a}`);
    alerteControle(f);
  }
  const inchangees = donnees.fiches.filter(f => !f.changements.length).length;
  if (inchangees) console.log(`\n${inchangees} fiche(s) sans changement (déjà à jour).`);
  if (statut !== 200) process.exitCode = 1;
} else {
  sortir('Commandes : verifier, referentiel, doublons, planche, coloris, envoyer, modifier, publier, produits, action (voir l\'en-tête de client.mjs).');
}
