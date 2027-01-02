// RISQUES — /api/erp.mjs
//
// Generation de l'etat des risques en PDF, cote serveur.
//
// STRUCTURE, tiree de la grille de conformite etablie sur un ERRIAL reel
//   1. page de garde : intitule, date, fondement, parcelle, carte de situation
//   2. corps : uniquement les rubriques relevant de l'obligation (R.125-23),
//      chacune avec sa qualification, son fondement et sa carte
//   3. informations a preciser par le vendeur : trois champs declaratifs
//      et bloc signatures
//   4. annexe 1 : risques existants hors obligation IAL
//   5. annexe 2 : arretes de catastrophe naturelle, groupes par alea
//   6. annexe 3 : pollution des sols, CASIAS et ICPE
//   Pied de page sur chaque page : reference de la parcelle et pagination.
//
// CE QUE CE DOCUMENT N'EST PAS
// Il ne pretend pas etre l'ERRIAL. Aucun modele n'etant plus impose depuis
// l'arrete du 30 avril 2024, la conformite s'apprecie au contenu de R.125-23
// a R.125-25, non a la forme. Le document porte donc sa propre methode en
// clair, ce que l'ERRIAL ne fait pas.
//
// POLICES
// Georgia et Segoe UI sont proprietaires : Gelasio et Open Sans leur sont
// substituees (voir /lib/polices.mjs). L'ecart a la charte est assume et
// documente.
//
// Usage :
//   /api/erp?parcelle=62160-000-XM-0307
//   /api/erp?parcelle=...&dossier=0042
//   /api/erp?parcelle=...&cartes=0        sans cartographie, plus rapide
//   /api/erp?parcelle=...&debug=1         restitue les donnees, pas le PDF
//
// 02/01/2027 — REFUS quand une source ne repond pas : aucun PDF, reponse 503 (page lisible, ou JSON
// avec ?format=json). Voir sourcesMuettes et refuser plus bas.

import { PDFDocument, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { police } from '../lib/polices.mjs';
import {
  WMS_IGN, WMS_RISQUES,
  geometrieParcelle, collecter, qualifier, piecesDuPlan, pagesDePiece,
  image, projeter, margeAdaptee, emprise, getMap, distance, libelleCommune
} from '../lib/moisson.mjs';


// Charte FIDAL v2.2
const NUIT   = rgb(0.059, 0.133, 0.220);   // #0F2238
const CANARD = rgb(0.200, 0.514, 0.545);   // #33838B
const GRIS   = rgb(0.396, 0.490, 0.588);   // #657D96
const CARMIN = rgb(0.627, 0.063, 0.251);   // #A01040
const JAUNE  = rgb(1.000, 0.906, 0.392);   // #FFE764
const BLANC  = rgb(1, 1, 1);

// A4 en points typographiques
const PAGE = { l: 595.28, h: 841.89 };
const MARGE = { g: 56, d: 56, haut: 56, bas: 64 };
const UTILE = PAGE.l - MARGE.g - MARGE.d;

// Couches cartographiques par item de R.125-23, etablies par GetCapabilities
// et verifiees par sondage.
const CARTES_IAL = {
  pprn: 'PPRN_ZONE_INOND',
  pprt: 'PPRT_ZONE_RISQIND',
  pprm: 'PPRM_ZONE_MINIER',
  old:  'DEBROUSSAILLEMENT'
};

// Sources interrogees pour l'etat des risques : libelle lisible de chacune. Toutes comptent — les huit
// rubriques de R. 125-23, les arretes de catastrophe naturelle (R. 125-24, 5°) et les annexes.
const SOURCES_ERP = {
  pprt: 'Géorisques — plans de prévention des risques technologiques',
  pprn: 'Géorisques — plans de prévention des risques naturels',
  pprm: 'Géorisques — plans de prévention des risques miniers',
  sismique: 'Géorisques — zonage sismique',
  radon: 'Géorisques — potentiel radon',
  old: 'Géorisques — obligations légales de débroussaillement',
  catnat: 'Géorisques — arrêtés de catastrophe naturelle',
  rga: 'Géorisques — retrait-gonflement des argiles',
  casias: 'Géorisques — anciens sites industriels (CASIAS)',
  icpe: 'Géorisques — installations classées',
  commune: "Géoportail de l'urbanisme — commune (trait de côte)",
  docurba: "Géoportail de l'urbanisme — document d'urbanisme",
  zonage: "Géoportail de l'urbanisme — zonage"
};

function sourcesMuettes(d) {
  const liste = [];
  for (const [cle, libelle] of Object.entries(SOURCES_ERP)) {
    const s = d[cle];
    if (s && s.ok === true) continue;
    liste.push({ cle, source: libelle,
      motif: !s ? 'non interrogée' : s.code ? `réponse HTTP ${s.code}` : s.erreur ? 'réponse illisible ou absente' : 'sans réponse' });
  }
  return liste;
}

const ech = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Refus d'etablir l'etat : page lisible dans l'onglet ouvert par la page d'accueil ; JSON pour un appelant
// qui le demande (?format=json ou en-tete Accept). Code 503 : le portefeuille et les autres outils n'y
// voient pas un PDF et ne rangent donc aucun etat.
function refuser(req, res, ref, muettes) {
  const quand = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'long', timeStyle: 'short' });
  const cause = "État des risques non établi : une ou plusieurs sources publiques n'ont pas répondu. Aucun document n'est produit, pour ne pas affirmer une absence de risque qui n'a pas été vérifiée.";
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Retry-After', '900');
  const veutJson = req.query.format === 'json' || /application\/json/i.test(req.headers && req.headers.accept || '');
  if (veutJson) {
    return res.status(503).json({ resultat: 'ECHEC', motif: 'sources_muettes', cause, parcelle: ref, sources_muettes: muettes, horodatage: new Date().toISOString() });
  }
  const lignes = muettes.map(m => `<li><b>${ech(m.source)}</b> — ${ech(m.motif)}</li>`).join('');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(503).send(`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>État des risques non établi</title>
<style>body{margin:0;background:#F6F8FA;color:#0F2238;font:16px/1.55 "Segoe UI",system-ui,sans-serif}
main{max-width:640px;margin:40px auto;padding:0 16px}
.carte{background:#fff;border:1px solid #D9E1E8;border-left:6px solid #A01040;border-radius:12px;padding:20px 22px}
h1{font:400 26px/1.2 Georgia,serif;margin:0 0 10px;color:#A01040} .ref{font-family:Consolas,monospace} li{margin:4px 0} .aide{color:#5B6B7A;font-size:14px}</style></head>
<body><main><div class="carte">
<h1>État des risques non établi</h1>
<p>Parcelle <span class="ref">${ech(ref)}</span> — ${ech(quand)}.</p>
<p>Une ou plusieurs sources publiques n'ont pas répondu. <b>Aucun document n'est produit</b> : un état des risques ne peut pas affirmer une absence de risque qui n'a pas été vérifiée.</p>
<p>Sources sans réponse :</p><ul>${lignes}</ul>
<p>Réessayez plus tard. Si le refus persiste plusieurs heures, la source est probablement en maintenance.</p>
<p class="aide">Le rapport de synthèse reste disponible : il signale en jaune les rubriques non obtenues, mais il ne remplace pas l'état des risques.</p>
</div></main></body></html>`);
}

export default async function handler(req, res) {
  const t0 = Date.now();
  const jeton = process.env.GEORISQUES_TOKEN;
  const ref = req.query.parcelle ? req.query.parcelle.toString() : null;
  const dossier = req.query.dossier ? req.query.dossier.toString() : null;
  const avecCartes = req.query.cartes !== '0';
  const avecPieces = req.query.pieces !== '0';

  if (!jeton) {
    return res.status(500).json({ resultat: 'ECHEC', cause: 'GEORISQUES_TOKEN absente.' });
  }
  if (!ref) {
    return res.status(400).json({
      resultat: 'ECHEC',
      cause: 'Parametre parcelle obligatoire.',
      exemple: '/api/erp?parcelle=62160-000-XM-0307&dossier=0042'
    });
  }

  try {
    const bien = await geometrieParcelle(ref);
    if (!bien.obtenu) {
      return res.status(200).json({ resultat: 'ECHEC', cause: bien.cause });
    }

    const donnees = await collecter(bien, jeton);
    const qualif = qualifier(donnees);

    // Pieces documentaires des plans retenus. Recuperees AVANT le rendu : la
    // liste des pieces a joindre doit pouvoir dire si l'annexion a reussi,
    // echoue, ou si la piece n'existe pas dans la base.
    for (const c of qualif.corps) {
      if (!['pprn', 'pprt', 'pprm'].includes(c.cle) || !c.idGaspar) continue;
      c.pieces = await piecesDuPlan(c.cle, c.idGaspar, jeton);
      if (c.pieces.reglement && avecPieces) {
        try {
          c.reglementOctets = await pagesDePiece(c.cle, c.idGaspar,
                                                 c.pieces.reglement.uuid, jeton, 12 * 1048576);
        } catch (err) {
          c.echecAnnexion = err.message;
        }
      } else if (c.pieces.reglement) {
        c.echecAnnexion = 'annexion désactivée par paramètre';
      }
    }

    const muettes = sourcesMuettes(donnees);

    if (req.query.debug === '1') {
      return res.status(200).json({
        horodatage: new Date().toISOString(),
        bien: { reference: ref, contenance: bien.contenance, centre: bien.centre },
        sources_muettes: muettes,
        qualification: qualif,
        donnees,
        duree_ms: Date.now() - t0
      });
    }

    // 02/01/2027 (JFD, « ok » au refus) — Une source qui ne repond pas n'est PAS une absence de risque.
    // Jusqu'ici l'etat sortait « propre » (« aucun des risques... n'affecte le bien », « aucun arrete... »)
    // quand Georisques etait en panne : constate le 02/01/2027 sur un etat de Paris 8e. Document signe par
    // les parties et annexe a l'acte : s'il manque une source, AUCUN etat n'est produit. Le rapport de
    // synthese, document de travail, continue de sortir avec ses rubriques « non obtenues » en jaune.
    if (muettes.length) return refuser(req, res, ref, muettes);

    const pdf = await composer({ ref, dossier, bien, donnees, qualif, avecCartes });
    const nom = dossier ? `${dossier} ERP ${ref}.pdf` : `ERP ${ref}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${nom}"`);
    return res.status(200).send(Buffer.from(pdf));

  } catch (e) {
    return res.status(500).json({
      resultat: 'ECHEC', cause: e.message,
      pile: (e.stack || '').split('\n').slice(0, 6),
      duree_ms: Date.now() - t0
    });
  }
}

// ===========================================================================
// RENDU
// ===========================================================================
async function composer({ ref, dossier, bien, donnees, qualif, avecCartes }) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);

  const serif  = await doc.embedFont(police('GELASIO_REGULAR'));
  const serifG = await doc.embedFont(police('GELASIO_BOLD'));
  const sans   = await doc.embedFont(police('SANS_REGULAR'));
  const sansG  = await doc.embedFont(police('SANS_BOLD'));
  const F = { serif, serifG, sans, sansG };

  const etat = { doc, F, pages: [], page: null, y: 0, ref, dossier };
  nouvellePage(etat);

  // --- Page de garde ----------------------------------------------------
  titre(etat, "ÉTAT DES RISQUES", 20, serifG);
  titre(etat, "pour l'information des acquéreurs et des locataires", 12.5, serif, CANARD);
  etat.y -= 10;
  filet(etat);
  etat.y -= 16;

  const auj = new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
  paragraphe(etat, `Établi le ${auj}.`, 10, sansG);
  etat.y -= 6;
  paragraphe(etat, "L'obligation d'information des acquéreurs et locataires résulte de l'article L. 125-5 du code de l'environnement. Le contenu du présent état est déterminé par les articles R. 125-23 et R. 125-24 du même code. Aucun modèle n'est imposé depuis l'abrogation de l'arrêté du 13 octobre 2005 par l'arrêté du 30 avril 2024.", 9.5, sans, GRIS);
  etat.y -= 4;
  paragraphe(etat, "Il appartient au vendeur ou au bailleur de vérifier l'exactitude de ces informations et, le cas échéant, de les compléter. Le présent état est établi depuis moins de six mois à la date de sa remise ; il doit être actualisé si les informations qu'il contient ne sont plus exactes à la date de signature de l'acte (R. 125-25, II).", 9.5, sans, GRIS);

  etat.y -= 14;
  encadre(etat, [
    ['Parcelle', ref],
    ['Contenance cadastrale', `${bien.contenance} m²`],
    ['Commune', libelleCommune(donnees)],
    ['Dossier', dossier || '—']
  ]);

  if (avecCartes) {
    etat.y -= 14;
    await carte(etat, bien, null, 'Situation du bien');
  }

  // --- Corps ------------------------------------------------------------
  nouvellePage(etat);
  section(etat, "Risques faisant l'objet de l'obligation d'information");

  if (!qualif.corps.length) {
    paragraphe(etat, "Aucun des risques énumérés à l'article R. 125-23 du code de l'environnement n'affecte le bien à la date d'établissement du présent état.", 10.5, serif);
    etat.y -= 6;
    paragraphe(etat, "Cette mention n'est pas un silence : chacune des huit rubriques de l'article R. 125-23 a été interrogée. Le détail des vérifications figure ci-après.", 9.5, sans, GRIS);
  } else {
    for (const c of qualif.corps) {
      await rubrique(etat, c, bien, avecCartes);
    }
  }

  etat.y -= 12;
  sousSection(etat, "Rubriques vérifiées et non retenues");
  paragraphe(etat, "Mention portée pour attester que la vérification a été effectuée.", 9, sans, GRIS);
  etat.y -= 4;
  for (const e of qualif.ecartes) {
    ligneEcart(etat, e);
  }

  if (qualif.alertes.length) {
    etat.y -= 12;
    sousSection(etat, "Points appelant une vérification");
    for (const a of qualif.alertes) {
      puce(etat, a, CARMIN);
    }
  }

  // --- Declaratif et signatures -----------------------------------------
  nouvellePage(etat);
  section(etat, "Informations à préciser par le vendeur ou le bailleur");
  paragraphe(etat, "Les trois éléments suivants ne peuvent être renseignés que par le vendeur ou le bailleur. Ils ne proviennent d'aucune base publique.", 9.5, sans, GRIS);
  etat.y -= 10;

  champ(etat, "Le bien a-t-il fait l'objet d'une indemnisation par une assurance à la suite d'une catastrophe naturelle, minière ou technologique ?");
  champ(etat, "Liste des travaux permettant l'arrêt des désordres, non réalisés bien qu'indemnisés ou ouvrant droit à indemnisation, consécutifs aux mouvements de terrain différentiels liés à la sécheresse et à la réhydratation des sols, survenus pendant la période de propriété (R. 125-24).");
  champ(etat, "Les travaux prescrits par le règlement du plan de prévention des risques pour ce bien ont-ils été réalisés ?");

  etat.y -= 20;
  paragraphe(etat, "Les parties signataires certifient avoir pris connaissance des informations restituées dans le présent document, avoir été en mesure de les corriger et, le cas échéant, de les compléter.", 9.5, serif);
  etat.y -= 26;
  signatures(etat);

  // --- Annexe 1 ---------------------------------------------------------
  nouvellePage(etat);
  section(etat, "Annexe 1 — Risques existants hors obligation d'information");
  paragraphe(etat, "Les éléments ci-après ne relèvent pas de l'article R. 125-23. Ils sont portés à connaissance pour leur intérêt pratique.", 9.5, sans, GRIS);
  etat.y -= 10;
  annexeHorsIal(etat, donnees);

  // --- Annexe 2 : CatNat ------------------------------------------------
  nouvellePage(etat);
  section(etat, "Annexe 2 — Arrêtés de reconnaissance de l'état de catastrophe naturelle");
  paragraphe(etat, "Liste des arrêtés pris sur la commune (R. 125-24, 5°). Source : Caisse centrale de réassurance. Aucune limitation de profondeur n'est appliquée.", 9.5, sans, GRIS);
  etat.y -= 10;
  annexeCatnat(etat, donnees);

  // --- Annexe 3 : pollution des sols ------------------------------------
  nouvellePage(etat);
  section(etat, "Annexe 3 — Pollution des sols et installations classées");
  paragraphe(etat, "Rayon de 500 mètres appliqué par la source depuis les limites de la parcelle ; les distances indiquées sont mesurées depuis son centroïde. Aucun filtre implicite n'est appliqué : ni sur le statut, ni sur l'ancienneté. Les établissements de régime « Non ICPE » sont écartés, cette exclusion étant énoncée ici.", 9.5, sans, GRIS);
  etat.y -= 10;
  annexeSols(etat, donnees, bien);

  // --- Pieces a joindre -------------------------------------------------
  etat.y -= 16;
  sousSection(etat, "Pièces à joindre au présent état");
  const pieces = piecesRequises(qualif, donnees);
  if (!pieces.length) {
    paragraphe(etat, "Aucune pièce annexe n'est requise au titre de l'article R. 125-24.", 9.5, sans);
  } else {
    paragraphe(etat, "Les pièces suivantes sont exigées par l'article R. 125-24.", 9, sans, GRIS);
    etat.y -= 4;
    for (const p of pieces) {
      puce(etat, `${p.intitule} — ${p.fondement}${p.etat ? `. ${p.etat}` : ''}`, NUIT, 9);
    }
  }

  // --- Methode ----------------------------------------------------------
  etat.y -= 16;
  sousSection(etat, "Sources et méthode");
  for (const t of [
    "Géorisques, interfaces v2 et v1, interrogées par référence cadastrale.",
    "Géoportail de l'urbanisme, module GPU d'API Carto, interrogé par géométrie parcellaire.",
    "Géométrie de la parcelle : API Carto de l'IGN, module cadastre.",
    "La qualification applique les seuils de l'article R. 125-23 : sismicité à partir de la zone 2, radon au seul niveau 3, plans de prévention seulement si une zone délimitée couvre le bien.",
    "Composition : Gelasio et Open Sans, substituts libres de Georgia et Segoe UI, ces dernières étant sous licence propriétaire."
  ]) puce(etat, t, GRIS, 8.5);

  pieds(etat);

  // --- Annexion des reglements de PPR -----------------------------------
  // Faite apres la pose des pieds de page : les pages annexees viennent d'un
  // autre document et ne doivent pas recevoir notre pagination, qui ne leur
  // correspondrait pas.
  for (const c of qualif.corps) {
    if (!c.reglementOctets) continue;
    try {
      const source = await PDFDocument.load(c.reglementOctets, { ignoreEncryption: true });
      const copiees = await doc.copyPages(source, source.getPageIndices());
      const inter = doc.addPage([PAGE.l, PAGE.h]);
      inter.drawText('Pièce annexée', {
        x: MARGE.g, y: PAGE.h - MARGE.haut - 18, size: 15, font: serifG, color: NUIT });
      inter.drawText(`Règlement du plan « ${c.valeur} »`, {
        x: MARGE.g, y: PAGE.h - MARGE.haut - 42, size: 10.5, font: sans, color: CANARD });
      inter.drawText(`${copiees.length} page(s) — source : Géorisques, identifiant ${c.idGaspar}`, {
        x: MARGE.g, y: PAGE.h - MARGE.haut - 62, size: 8.5, font: sans, color: GRIS });
      inter.drawText("Les pages suivantes sont reproduites telles que publiées et ne portent pas la pagination du présent état.", {
        x: MARGE.g, y: PAGE.h - MARGE.haut - 82, size: 8.5, font: sans, color: GRIS });
      for (const p of copiees) doc.addPage(p);
    } catch (err) {
      c.echecAnnexion = err.message;
    }
  }

  return doc.save();
}

// ===========================================================================
// PIECES ANNEXES EXIGEES PAR R.125-24
// ===========================================================================
// Le document ne peut pas annoncer une piece "a joindre" sans dire si elle est
// jointe, absente de la base, ou a chercher ailleurs. La disponibilite est en
// effet inegale : le PPRI de Tours publie son reglement et quatre plans de
// zonage, celui de Blois ne publie que trois arretes, ni reglement ni zonage.
// L'exigence de R.125-24 n'est donc pas toujours satisfiable, et le taire
// serait la pire des reponses.
function piecesRequises(qualif, d) {
  const out = [];

  if (qualif.corps.some(c => c.cle === 'sismique')) {
    out.push({
      intitule: "Fiche d'information sur le risque sismique",
      fondement: 'R. 125-24, 2°',
      etat: "À annexer séparément. Source : georisques.gouv.fr, rubrique « m'informer sur un risque »."
    });
  }

  if (qualif.corps.some(c => c.cle === 'old')) {
    const o = d.old.items[0] || {};
    out.push({
      intitule: "Fiche d'information sur les obligations de débroussaillement",
      fondement: 'R. 125-23, 8°',
      etat: `À annexer séparément. Source : ${o.url || 'georisques.gouv.fr'}.`
    });
  }

  for (const c of qualif.corps) {
    if (!['pprn', 'pprt', 'pprm'].includes(c.cle)) continue;
    const p = c.pieces || {};

    // 1° extrait du document graphique
    out.push({
      intitule: `Extrait du document graphique situant le bien dans le zonage du plan « ${c.valeur} »`,
      fondement: 'R. 125-24, 1°',
      etat: "Satisfaite par la cartographie du présent état : le zonage réglementaire y est reporté sur le fond de plan et le contour cadastral du bien y figure. Cet extrait est centré sur le bien, ce qu'aucune planche préfectorale ne permet."
        + (p.zonages && p.zonages.length
            ? ` Les ${p.zonages.length} planche(s) officielle(s) du zonage restent consultables auprès de la préfecture${p.lien ? ` : ${p.lien}` : ''}.`
            : '')
    });

    // 2° extrait du reglement concernant le bien
    if (c.echecAnnexion) {
      out.push({
        intitule: `Règlement du plan « ${c.valeur} »`,
        fondement: 'R. 125-24, 1°',
        etat: `Annexion impossible : ${c.echecAnnexion}. À joindre manuellement${p.lien ? ` — ${p.lien}` : ''}.`
      });
    } else if (p.reglement) {
      out.push({
        intitule: `Règlement du plan « ${c.valeur} »`,
        fondement: 'R. 125-24, 1°',
        etat: `Annexé au présent document. La zone applicable au bien est ${
          (c.zones || []).map(z => z.code).join(', ') || 'indiquée au corps'
        } : s'y reporter dans le règlement.`
      });
    } else {
      out.push({
        intitule: `Règlement du plan « ${c.valeur} »`,
        fondement: 'R. 125-24, 1°',
        etat: `Non publié dans la base Géorisques pour ce plan. À obtenir auprès de la préfecture${p.lien ? ` : ${p.lien}` : ''}.`
      });
    }
  }

  return out;
}

// ===========================================================================
// PRIMITIVES DE MISE EN PAGE
// ===========================================================================
function nouvellePage(e) {
  e.page = e.doc.addPage([PAGE.l, PAGE.h]);
  e.pages.push(e.page);
  e.y = PAGE.h - MARGE.haut;
}

function place(e, hauteur) {
  if (e.y - hauteur < MARGE.bas) nouvellePage(e);
}

function titre(e, texte, taille, fonte, couleur = NUIT) {
  place(e, taille + 10);
  e.page.drawText(texte, { x: MARGE.g, y: e.y - taille, size: taille, font: fonte, color: couleur });
  e.y -= taille + 8;
}

function section(e, texte) {
  place(e, 40);
  e.page.drawRectangle({ x: MARGE.g, y: e.y - 20, width: 3, height: 18, color: JAUNE });
  e.page.drawText(texte, { x: MARGE.g + 11, y: e.y - 16, size: 13, font: e.F.serifG, color: NUIT });
  e.y -= 32;
}

function sousSection(e, texte) {
  place(e, 26);
  e.page.drawText(texte, { x: MARGE.g, y: e.y - 12, size: 10.5, font: e.F.sansG, color: CANARD });
  e.y -= 22;
}

function filet(e) {
  place(e, 6);
  e.page.drawLine({
    start: { x: MARGE.g, y: e.y }, end: { x: PAGE.l - MARGE.d, y: e.y },
    thickness: 0.7, color: GRIS
  });
  e.y -= 4;
}

function decouper(texte, fonte, taille, largeur) {
  const mots = String(texte).replace(/\s+/g, ' ').trim().split(' ');
  const lignes = []; let courante = '';
  for (const m of mots) {
    const essai = courante ? `${courante} ${m}` : m;
    if (fonte.widthOfTextAtSize(essai, taille) > largeur && courante) {
      lignes.push(courante); courante = m;
    } else courante = essai;
  }
  if (courante) lignes.push(courante);
  return lignes;
}

function paragraphe(e, texte, taille, fonte, couleur = NUIT, indent = 0) {
  const largeur = UTILE - indent;
  const interligne = taille * 1.45;
  for (const l of decouper(texte, fonte, taille, largeur)) {
    place(e, interligne);
    e.page.drawText(l, { x: MARGE.g + indent, y: e.y - taille, size: taille, font: fonte, color: couleur });
    e.y -= interligne;
  }
}

function puce(e, texte, couleur = NUIT, taille = 9.5) {
  place(e, taille * 1.5);
  e.page.drawCircle({ x: MARGE.g + 3, y: e.y - taille * 0.55, size: 1.6, color: couleur });
  paragraphe(e, texte, taille, e.F.sans, couleur, 14);
  e.y -= 2;
}

function encadre(e, lignes) {
  const hauteur = lignes.length * 17 + 16;
  place(e, hauteur);
  e.page.drawRectangle({
    x: MARGE.g, y: e.y - hauteur, width: UTILE, height: hauteur,
    color: rgb(0.957, 0.965, 0.973), borderColor: GRIS, borderWidth: 0.6
  });
  let y = e.y - 20;
  for (const [k, v] of lignes) {
    e.page.drawText(k, { x: MARGE.g + 14, y, size: 9, font: e.F.sans, color: GRIS });
    e.page.drawText(String(v), { x: MARGE.g + 168, y, size: 9.5, font: e.F.sansG, color: NUIT });
    y -= 17;
  }
  e.y -= hauteur;
}

function ligneEcart(e, ec) {
  place(e, 26);
  const etiquette = `${ec.intitule} (R. 125-23, ${ec.article})`;
  e.page.drawText(etiquette, { x: MARGE.g, y: e.y - 9, size: 9, font: e.F.sansG, color: NUIT });
  e.y -= 13;
  paragraphe(e, ec.motif, 8.5, e.F.sans, GRIS, 10);
  e.y -= 3;
}

function champ(e, question) {
  place(e, 52);
  paragraphe(e, question, 9.5, e.F.sans, NUIT);
  e.y -= 4;
  e.page.drawRectangle({
    x: MARGE.g, y: e.y - 26, width: UTILE, height: 26,
    borderColor: GRIS, borderWidth: 0.6, color: BLANC
  });
  e.y -= 34;
}

function signatures(e) {
  place(e, 80);
  const col = (UTILE - 24) / 3;
  const noms = ['Vendeur ou bailleur', 'Date et lieu', 'Acquéreur ou locataire'];
  noms.forEach((n, i) => {
    const x = MARGE.g + i * (col + 12);
    e.page.drawText(n, { x, y: e.y - 9, size: 8.5, font: e.F.sans, color: GRIS });
    e.page.drawRectangle({ x, y: e.y - 66, width: col, height: 50,
      borderColor: GRIS, borderWidth: 0.6, color: BLANC });
  });
  e.y -= 74;
}

function pieds(e) {
  const total = e.pages.length;
  e.pages.forEach((p, i) => {
    const gauche = e.dossier ? `${e.dossier} — ${e.ref}` : e.ref;
    p.drawLine({ start: { x: MARGE.g, y: MARGE.bas - 18 }, end: { x: PAGE.l - MARGE.d, y: MARGE.bas - 18 },
                 thickness: 0.5, color: GRIS });
    p.drawText(gauche, { x: MARGE.g, y: MARGE.bas - 32, size: 7.5, font: e.F.sans, color: GRIS });
    const pag = `${i + 1} / ${total}`;
    const w = e.F.sans.widthOfTextAtSize(pag, 7.5);
    p.drawText(pag, { x: PAGE.l - MARGE.d - w, y: MARGE.bas - 32, size: 7.5, font: e.F.sans, color: GRIS });
  });
}

// ===========================================================================
// RUBRIQUES ET CARTES
// ===========================================================================
async function rubrique(e, c, bien, avecCartes) {
  place(e, 60);
  e.page.drawRectangle({ x: MARGE.g, y: e.y - 22, width: UTILE, height: 22, color: NUIT });
  e.page.drawText(c.intitule, { x: MARGE.g + 10, y: e.y - 15, size: 10.5, font: e.F.sansG, color: BLANC });
  const art = `R. 125-23, ${c.article}`;
  const w = e.F.sans.widthOfTextAtSize(art, 8);
  e.page.drawText(art, { x: PAGE.l - MARGE.d - w - 10, y: e.y - 15, size: 8, font: e.F.sans, color: JAUNE });
  e.y -= 32;

  paragraphe(e, c.valeur, 11, e.F.serifG, CARMIN);
  e.y -= 2;

  if (c.zones && c.zones.length) {
    for (const z of c.zones) {
      puce(e, `Zone ${z.code} — ${z.regime}${z.nom ? ` : ${z.nom}` : ''}`, NUIT, 9);
    }
  }
  if (c.revision) {
    puce(e, "Ce plan est en cours de révision à la date d'établissement du présent état.", CARMIN, 9);
  }
  if (c.precision) {
    paragraphe(e, c.precision, 8.5, e.F.sans, GRIS);
  }

  if (avecCartes && CARTES_IAL[c.cle]) {
    e.y -= 8;
    await carte(e, bien, CARTES_IAL[c.cle], c.intitule);
  }
  e.y -= 14;
}

async function carte(e, bien, couche, legende) {
  const largeur = UTILE;
  const hauteur = Math.round(largeur * 0.62);
  const px = { l: 900, h: Math.round(900 * 0.62) };
  const marge = margeAdaptee(bien.contenance);
  const bbox = emprise(bien.centre, marge, px);

  place(e, hauteur + 26);

  try {
    const fond = await image(getMap(WMS_IGN, 'GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', bbox, px, false));
    if (fond) {
      const img = await e.doc.embedJpg(fond);
      e.page.drawImage(img, { x: MARGE.g, y: e.y - hauteur, width: largeur, height: hauteur });
    }
    if (couche) {
      const sur = await image(getMap(WMS_RISQUES, couche, bbox, px, true));
      if (sur) {
        const img = await e.doc.embedPng(sur);
        e.page.drawImage(img, { x: MARGE.g, y: e.y - hauteur, width: largeur, height: hauteur, opacity: 0.6 });
      }
    }
  } catch (err) {
    e.page.drawText(`Cartographie indisponible : ${err.message}`, {
      x: MARGE.g + 6, y: e.y - 16, size: 8, font: e.F.sans, color: CARMIN });
  }

  // Contour parcellaire, en vecteur
  for (const anneau of (bien.anneaux || [])) {
    for (let i = 0; i < anneau.length - 1; i++) {
      const a = projeter(anneau[i], bbox, largeur, hauteur);
      const b = projeter(anneau[i + 1], bbox, largeur, hauteur);
      e.page.drawLine({
        start: { x: MARGE.g + a.x, y: e.y - hauteur + a.y },
        end:   { x: MARGE.g + b.x, y: e.y - hauteur + b.y },
        thickness: 1.4, color: CARMIN
      });
    }
  }

  e.page.drawRectangle({ x: MARGE.g, y: e.y - hauteur, width: largeur, height: hauteur,
    borderColor: GRIS, borderWidth: 0.6 });
  e.y -= hauteur + 4;
  e.page.drawText(`${legende} — emprise ${marge * 2} m — contour cadastral en carmin`, {
    x: MARGE.g, y: e.y - 9, size: 7.5, font: e.F.sans, color: GRIS });
  e.y -= 16;
}

// ===========================================================================
// ANNEXES
// ===========================================================================
function annexeHorsIal(e, d) {
  const rga = d.rga.items[0];
  if (rga) {
    sousSection(e, "Retrait-gonflement des sols argileux");
    paragraphe(e, `Exposition : ${rga.exposition} (niveau ${rga.codeExposition} sur 3).`, 10, e.F.serif);
    if (parseInt(rga.codeExposition, 10) >= 2) {
      paragraphe(e, "En zone d'exposition moyenne ou forte, une étude géotechnique préalable est obligatoire avant construction.", 9, e.F.sans, CARMIN);
    }
    e.y -= 8;
  }

  const z = d.zonage.items[0];
  if (z) {
    sousSection(e, "Document d'urbanisme applicable");
    const doc = d.docurba.items[0] || {};
    paragraphe(e, `${doc.grid_title || 'document'} — zone ${z.libelle || '—'}${z.typezone ? ` (type ${z.typezone})` : ''}.`, 10, e.F.serif);
    if (z.nomfic) paragraphe(e, `Règlement : ${z.nomfic}`, 8.5, e.F.sans, GRIS);
    e.y -= 8;
  }

  if (!d.rga.items.length && !d.zonage.items.length) {
    paragraphe(e, "Aucun élément à porter en annexe 1.", 10, e.F.serif, GRIS);
  }
}

function annexeCatnat(e, d) {
  const items = d.catnat.items;
  if (!items.length) {
    paragraphe(e, "Aucun arrêté de reconnaissance de l'état de catastrophe naturelle n'a été pris sur la commune.", 10, e.F.serif);
    return;
  }
  const groupes = {};
  for (const a of items) {
    const k = a.libelle_risque_jo || 'Non précisé';
    (groupes[k] = groupes[k] || []).push(a);
  }
  paragraphe(e, `${items.length} arrêté(s), répartis en ${Object.keys(groupes).length} catégorie(s) d'aléa.`, 9.5, e.F.sansG);
  e.y -= 8;

  for (const [alea, liste] of Object.entries(groupes)) {
    place(e, 40);
    e.page.drawText(`${alea} — ${liste.length}`, { x: MARGE.g, y: e.y - 10, size: 9.5, font: e.F.sansG, color: CANARD });
    e.y -= 18;
    entete(e, ['Code national', 'Début', 'Fin', 'Arrêté du', 'Journal officiel'], [130, 80, 80, 85, 90]);
    // Tri du plus recent au plus ancien. Les dates arrivent au format
    // jour/mois/annee : une comparaison de chaines trierait par jour avant
    // l'annee. Conversion en cle triable.
    const ordonnee = liste.slice().sort((x, y) => cle(y.date_debut_evt) - cle(x.date_debut_evt));
    for (const a of ordonnee) {
      rangee(e, [a.code_national_catnat, a.date_debut_evt, a.date_fin_evt,
                 a.date_publication_arrete, a.date_publication_jo], [130, 80, 80, 85, 90]);
    }
    e.y -= 10;
  }
}

// Convertit jj/mm/aaaa en nombre aaaammjj, comparable.
function cle(date) {
  if (!date) return 0;
  const m = String(date).split('/');
  if (m.length !== 3) return 0;
  return Number(m[2]) * 10000 + Number(m[1]) * 100 + Number(m[0]);
}

function annexeSols(e, d, bien) {
  // ICPE : les etablissements de regime "Non ICPE" sont ecartes.
  const icpe = d.icpe.items.filter(x => {
    const r = (x.regime || '').toLowerCase();
    return r && !r.includes('non icpe');
  });

  sousSection(e, `Installations classées — ${icpe.length} retenue(s) sur ${d.icpe.items.length} établissement(s) recensés`);
  if (icpe.length) {
    entete(e, ['Raison sociale', 'Régime', 'État'], [250, 110, 120]);
    for (const x of icpe.slice(0, 40)) {
      const nom = x.raisonSociale
        ? x.raisonSociale
        : `établissement non dénommé (AIOT ${x.codeAIOT || 'inconnu'})`;
      rangee(e, [nom, x.regime || '—', x.etatActivite || 'non précisé'], [250, 110, 120]);
    }
    e.y -= 6;
    paragraphe(e, "La majorité des établissements de cette base ne porte pas de coordonnées individuelles mais celles du centre de la commune : aucune distance au bien n'est donc indiquée, plutôt qu'une distance fausse.", 8, e.F.sans, GRIS);
  } else {
    paragraphe(e, "Aucune installation soumise à autorisation ou à enregistrement dans le rayon retenu.", 10, e.F.serif);
  }

  e.y -= 12;
  const cas = d.casias.items;
  sousSection(e, `Anciens sites industriels et activités de services — ${cas.length} site(s)`);
  if (cas.length) {
    entete(e, ['Site', 'Statut', 'Distance'], [270, 100, 80]);
    const avec = cas.map(x => ({ x, m: distance(bien.centre, x.geom) }))
                    .sort((a, b) => (a.m ?? 1e9) - (b.m ?? 1e9));
    for (const { x, m } of avec.slice(0, 45)) {
      rangee(e, [x.nom || x.activitePrincipale || '—', x.statut || '—',
                 m === null ? 'non localisé' : `${m} m`], [270, 100, 80]);
    }
    // Le rayon est applique par la source depuis l'emprise de la parcelle,
    // tandis que la distance affichee est mesuree depuis son centroide. Des
    // valeurs superieures au rayon demande sont donc normales : les taire
    // laisserait une incoherence apparente dans le document.
    const dehors = avec.filter(v => v.m !== null && v.m > 500).length;
    if (dehors) {
      e.y -= 6;
      paragraphe(e, `Le rayon de 500 mètres est appliqué par la source depuis les limites de la parcelle, tandis que les distances ci-dessus sont mesurées depuis son centroïde. ${dehors} site(s) apparaissent donc au-delà de 500 mètres du centroïde tout en se trouvant dans le rayon retenu depuis les limites du bien.`, 8, e.F.sans, GRIS);
    }
  } else {
    paragraphe(e, "Aucun site recensé dans le rayon retenu.", 10, e.F.serif);
  }
}

function entete(e, cols, largeurs) {
  place(e, 20);
  e.page.drawRectangle({ x: MARGE.g, y: e.y - 14, width: UTILE, height: 14, color: rgb(0.91, 0.93, 0.95) });
  let x = MARGE.g + 5;
  cols.forEach((c, i) => {
    e.page.drawText(c, { x, y: e.y - 10.5, size: 7.5, font: e.F.sansG, color: NUIT });
    x += largeurs[i];
  });
  e.y -= 17;
}

function rangee(e, valeurs, largeurs) {
  place(e, 13);
  let x = MARGE.g + 5;
  valeurs.forEach((v, i) => {
    let t = String(v ?? '—');
    while (e.F.sans.widthOfTextAtSize(t, 7.5) > largeurs[i] - 8 && t.length > 4) {
      t = t.slice(0, -2);
    }
    if (t !== String(v ?? '—')) t += '…';
    e.page.drawText(t, { x, y: e.y - 8, size: 7.5, font: e.F.sans, color: NUIT });
    x += largeurs[i];
  });
  e.y -= 12;
}
