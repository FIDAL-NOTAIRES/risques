// RISQUES — /api/ou.mjs
//
// Resolution d'un point ou d'une adresse en reference cadastrale.
//
// POURQUOI
// Chercher une parcelle par son numero suppose de connaitre sa section : le
// meme numero existe dans plusieurs sections d'une commune, et rien sur le
// fond de plan ne les distingue a l'echelle utile. Partir du point est la
// bonne methode — le module cadastre d'API Carto accepte une geometrie et
// renvoie la parcelle qui la contient.
//
// Cet endpoint sert aussi le MODE D'ENTREE 2 prevu au memo v1 : saisie d'une
// adresse d'immeuble avec resolution automatique de la parcelle. La Base
// Adresse Nationale fournit le geocodage, le cadastre la parcelle.
//
// Usage :
//   /api/ou?latlon=0.6848,47.3900
//   /api/ou?adresse=12 boulevard Béranger, Tours
//   /api/ou?adresse=...&n=5           plusieurs candidats d'adresse
//
// 01/01/2027 (JFD : « dans RISQUES ca ne genere pas la recherche automatique de
// la bonne adresse ») — deux ajouts, SANS changer les reponses existantes :
//   /api/ou?suggere=12 bd Beranger     propositions d'adresses pendant la frappe
//                                      (Base Adresse Nationale seule, pas de cadastre)
//   ...&elargir=1                      quand le point tombe sur la voirie, recherche
//                                      dans un cercle de 10 m puis de 25 m ; parcelles
//                                      rangees de la plus proche a la plus eloignee,
//                                      avec distance_m et elargi_m. Sans ce parametre,
//                                      rien ne change pour les outils qui appellent /api/ou.
//
// 02/01/2027 (JFD : « pourquoi tu ne trouves pas directement la bonne parcelle ? ») —
// avec elargir=1, la PARCELLE RATTACHEE A L'ADRESSE par la Base Adresse Nationale est
// demandee d'abord (fiche de l'adresse : plateforme.adresse.data.gouv.fr/lookup/<id>,
// champ « parcelles », renseigne par la commune). Quand elle existe, elle sort seule,
// avec source_parcelle = 'ban' ; si le point de l'adresse tombe dans une AUTRE parcelle,
// celle-ci est ajoutee dans « autres » avec au_point = true. Quand la base ne donne rien,
// la recherche par le point (puis 10 m, 25 m) reste la regle. Pour un appel par point :
//   /api/ou?latlon=lon,lat&elargir=1&id=<identifiant de l'adresse>

const BAN = 'https://api-adresse.data.gouv.fr/search';
const IGN_CADASTRE = 'https://apicarto.ign.fr/api/cadastre/parcelle';
const BAN_FICHE = 'https://plateforme.adresse.data.gouv.fr/lookup/';

export default async function handler(req, res) {
  const debut = Date.now();
  const elargir = req.query.elargir === '1';

  if (req.query.suggere) {
    const q = req.query.suggere.toString().trim().slice(0, 200);
    if (q.length < 3) return res.status(200).json({ suggestions: [] });
    const n = Math.max(1, Math.min(8, parseInt(req.query.n || '6', 10)));
    const adresses = await geocoder(q, n, true);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ recherche: q, suggestions: adresses, duree_ms: Date.now() - debut });
  }

  if (req.query.latlon) {
    const p = req.query.latlon.toString().split(',').map(Number);
    if (p.length !== 2 || p.some(isNaN)) {
      return res.status(400).json({
        resultat: 'ECHEC',
        cause: 'latlon attendu : longitude,latitude (séparateur décimal : le point)'
      });
    }
    const idAdresse = elargir && req.query.id ? req.query.id.toString() : '';
    const r = await parcellePourAdresse(p[0], p[1], elargir, idAdresse);
    return res.status(200).json({
      horodatage: new Date().toISOString(),
      point: { longitude: p[0], latitude: p[1] },
      ...r,
      duree_ms: Date.now() - debut
    });
  }

  if (req.query.adresse) {
    const n = Math.max(1, Math.min(10, parseInt(req.query.n || '3', 10)));
    const adresses = await geocoder(req.query.adresse.toString(), n);
    if (!adresses.length) {
      return res.status(200).json({
        resultat: 'ECHEC',
        cause: 'Adresse introuvable dans la Base Adresse Nationale.',
        duree_ms: Date.now() - debut
      });
    }
    const out = [];
    for (const a of adresses) {
      const r = await parcellePourAdresse(a.lon, a.lat, elargir, elargir ? a.id : '');
      out.push({ adresse: a, ...r });
      await pause(120);
    }
    return res.status(200).json({
      horodatage: new Date().toISOString(),
      recherche: req.query.adresse.toString(),
      candidats: out,
      lecture: "Le premier candidat est celui que la Base Adresse Nationale juge le plus probable. Vérifier la commune et le numéro avant de retenir une référence.",
      duree_ms: Date.now() - debut
    });
  }

  return res.status(400).json({
    resultat: 'ECHEC',
    cause: 'Fournir ?latlon=lon,lat ou ?adresse=...',
    exemples: [
      '/api/ou?latlon=0.6848,47.3900',
      '/api/ou?adresse=12 boulevard Béranger, Tours'
    ]
  });
}

// ---------------------------------------------------------------------------
// Parcelle d'une adresse : celle que la Base Adresse Nationale lui rattache, si elle existe ;
// sinon celle du point. Sans identifiant d'adresse (ou sans elargir), c'est parcelleAuPoint seule.
async function parcellePourAdresse(lon, lat, elargir, idAdresse) {
  const auPoint = await parcelleAuPoint(lon, lat, elargir);
  if (!idAdresse || !/^[0-9A-Za-z_\-]{6,40}$/.test(idAdresse)) return auPoint;
  const fiche = await ficheAdresse(idAdresse);
  if (!fiche || !fiche.parcelles.length) return auPoint;

  const trouvees = auPoint.resultat === 'SUCCES' ? [auPoint.parcelle, ...(auPoint.autres || [])] : [];
  const rattachees = [];
  for (const idu of fiche.parcelles.slice(0, 6)) {
    const connue = trouvees.find(x => x.idu === idu);
    rattachees.push(connue ? { ...connue, rattachee: true } : await parcelleParIdentifiant(idu));
  }
  // Le point tombe DANS une parcelle que la base ne cite pas : on la montre aussi, pour verification.
  const divergentes = (auPoint.resultat === 'SUCCES' && !auPoint.elargi_m)
    ? trouvees.filter(x => !fiche.parcelles.includes(x.idu)).map(x => ({ ...x, au_point: true }))
    : [];
  return {
    resultat: 'SUCCES',
    nombre: rattachees.length,
    parcelle: rattachees[0],
    autres: [...rattachees.slice(1), ...divergentes],
    source_parcelle: 'ban',
    adresse_certifiee: fiche.certifie,
    remarque: divergentes.length
      ? "La parcelle rattachée à l'adresse par la Base Adresse Nationale diffère de celle où tombe le point de l'adresse : à vérifier."
      : "Parcelle rattachée à l'adresse par la Base Adresse Nationale" + (fiche.certifie ? ' (adresse certifiée par la commune)' : '') + '. À vérifier avant de retenir.'
  };
}

// Fiche d'une adresse dans la Base Adresse Nationale : parcelles rattachees (identifiants a 14 caracteres).
async function ficheAdresse(id) {
  try {
    const r = await fetch(BAN_FICHE + encodeURIComponent(id), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (r.status !== 200) return null;
    const j = await r.json();
    const parcelles = (Array.isArray(j.parcelles) ? j.parcelles : []).map(String).filter(x => /^[0-9][0-9AB][0-9]{3}[0-9]{3}[0-9A-Z]{2}[0-9]{4}$/.test(x));
    return { parcelles, certifie: j.certifie === true };
  } catch { return null; }
}

// Fiche d'une parcelle connue par son identifiant (commune 5, prefixe 3, section 2, numero 4) ;
// la contenance est lue au cadastre quand il repond. Paris, Lyon, Marseille : commune + arrondissement.
async function parcelleParIdentifiant(idu) {
  const insee = idu.slice(0, 5), prefixe = idu.slice(5, 8), section = idu.slice(8, 10), numero = idu.slice(10, 14);
  const reference = `${insee}-${prefixe}-${section}-${numero}`;
  const fiche = {
    reference, commune: insee, section: section.replace(/^0/, ''), numero, contenance_m2: null, idu, rattachee: true,
    appels_suivants: { etat_des_risques: `/api/erp?parcelle=${reference}`, cartographie: `/api/carte?parcelle=${reference}` }
  };
  try {
    let q = `code_insee=${insee}`;
    if (/^751\d\d$/.test(insee)) q = `code_insee=75056&code_arr=${insee.slice(2)}`;
    else if (/^6938\d$/.test(insee)) q = `code_insee=69123&code_arr=${insee.slice(2)}`;
    else if (/^132\d\d$/.test(insee)) q = `code_insee=13055&code_arr=${insee.slice(2)}`;
    const r = await fetch(`${IGN_CADASTRE}?${q}&section=${section}&numero=${numero}&com_abs=${prefixe}&_limit=2`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6000) });
    if (r.status === 200) {
      const f = ((await r.json()).features || []).find(x => (x.properties || {}).idu === idu);
      if (f) fiche.contenance_m2 = f.properties.contenance ?? null; else fiche.non_retrouvee_au_cadastre = true;
    }
  } catch { /* contenance non lue : la reference reste donnee */ }
  return fiche;
}

async function parcelleAuPoint(lon, lat, elargir) {
  // Le module cadastre accepte une geometrie GeoJSON : un point suffit, et
  // l'API retourne la ou les parcelles qui l'intersectent.
  // Avec elargir : si le point ne touche aucune parcelle (trottoir, chaussee),
  // on cherche dans un cercle de 10 m, puis de 25 m, autour du point.
  const rayons = elargir ? [0, 10, 25] : [0];
  try {
    for (const rayon of rayons) {
      const geom = JSON.stringify(rayon ? cercle(lon, lat, rayon) : { type: 'Point', coordinates: [lon, lat] });
      const url = `${IGN_CADASTRE}?geom=${encodeURIComponent(geom)}&_limit=${rayon ? 12 : 5}`;
      const r = await fetch(url, { headers: { Accept: 'application/json' } });
      if (r.status !== 200) {
        return { resultat: 'ECHEC', code_http: r.status, cause: 'Le module cadastre a refusé la requête.' };
      }
      const j = await r.json();
      const traits = j.features || [];
      if (!traits.length) { if (rayon !== rayons[rayons.length - 1]) await pause(120); continue; }

      let parcelles = traits.map(f => {
        const p = f.properties || {};
        // La reference attendue par les endpoints v2 de Georisques suit le
        // format commune-prefixe-section-numero, chaque partie sur sa longueur
        // canonique : prefixe sur 3, section sur 2, numero sur 4.
        // 02/01/2027 — CORRIGE : a Paris, Lyon et Marseille le cadastre rend le code de la VILLE (75056) dans
        // code_insee et l'arrondissement a part ; la reference partait donc avec 75056 et l'etat des risques
        // etait etabli sur la parcelle de meme section et numero d'un AUTRE arrondissement (constate : BR 21
        // du 8e rendue comme BR 21 du 7e). L'identifiant « idu » du cadastre porte le bon code (75108) : on
        // le prend quand il est la ; ailleurs le resultat est identique a avant.
        const idu = /^[0-9][0-9AB][0-9]{3}[0-9]{3}[0-9A-Z]{2}[0-9]{4}$/.test(p.idu || '') ? p.idu : '';
        const insee = idu ? idu.slice(0, 5) : (p.code_insee || p.commune || '');
        const prefixe = idu ? idu.slice(5, 8) : (p.com_abs || p.prefixe || '000').padStart(3, '0');
        const section = idu ? idu.slice(8, 10) : (p.section || '').padStart(2, '0');
        const numero = idu ? idu.slice(10, 14) : (p.numero || '').padStart(4, '0');
        const fiche = {
          reference: `${insee}-${prefixe}-${section}-${numero}`,
          commune: insee,
          section: p.section || null,
          numero: p.numero || null,
          contenance_m2: p.contenance ?? null,
          appels_suivants: {
            etat_des_risques: `/api/erp?parcelle=${insee}-${prefixe}-${section}-${numero}`,
            cartographie: `/api/carte?parcelle=${insee}-${prefixe}-${section}-${numero}`
          }
        };
        if (elargir) { fiche.distance_m = rayon ? distanceAuContour(lon, lat, f.geometry) : 0; fiche.idu = p.idu || null; }
        return fiche;
      });

      if (rayon) {
        parcelles.sort((a, b) => (a.distance_m ?? 1e9) - (b.distance_m ?? 1e9));
        parcelles = parcelles.slice(0, 5);
        return {
          resultat: 'SUCCES',
          nombre: parcelles.length,
          parcelle: parcelles[0],
          autres: parcelles.slice(1),
          elargi_m: rayon,
          remarque: `Le point de l'adresse ne tombe sur aucune parcelle (voirie probable) : parcelles relevées dans un rayon de ${rayon} m, de la plus proche à la plus éloignée. À vérifier avant de retenir.`
        };
      }
      return {
        resultat: 'SUCCES',
        nombre: parcelles.length,
        parcelle: parcelles[0],
        autres: parcelles.slice(1),
        remarque: parcelles.length > 1
          ? "Plusieurs parcelles intersectent ce point : il tombe vraisemblablement sur une limite."
          : null
      };
    }
    return {
      resultat: 'ECHEC',
      cause: elargir
        ? 'Aucune parcelle cadastrale à ce point ni dans un rayon de 25 m. Domaine public, voirie ou cours d\'eau probable.'
        : 'Aucune parcelle cadastrale à ce point. Domaine public, voirie ou cours d\'eau probable.'
    };
  } catch (e) {
    return { resultat: 'ECHEC', cause: e.message };
  }
}

// Cercle de rayon donne (en metres) autour d'un point, en polygone a 24 cotes.
function cercle(lon, lat, rayon) {
  const dLat = rayon / 111320, dLon = rayon / (111320 * Math.cos(lat * Math.PI / 180));
  const pts = [];
  for (let k = 0; k < 24; k++) {
    const a = 2 * Math.PI * k / 24;
    pts.push([+(lon + dLon * Math.cos(a)).toFixed(7), +(lat + dLat * Math.sin(a)).toFixed(7)]);
  }
  pts.push(pts[0]);
  return { type: 'Polygon', coordinates: [pts] };
}

// Distance (en metres, arrondie) du point au contour d'une parcelle ; 0 si le point est dedans.
function distanceAuContour(lon, lat, geometrie) {
  if (!geometrie || !geometrie.coordinates) return null;
  const polys = geometrie.type === 'MultiPolygon' ? geometrie.coordinates : geometrie.type === 'Polygon' ? [geometrie.coordinates] : [];
  const kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 111320;
  let mini = Infinity, dedans = false;
  for (const poly of polys) {
    let dansCePoly = false;
    poly.forEach((anneau, rang) => {
      let impair = false;
      for (let i = 0, j = anneau.length - 1; i < anneau.length; j = i++) {
        const ax = (anneau[j][0] - lon) * kx, ay = (anneau[j][1] - lat) * ky;
        const bx = (anneau[i][0] - lon) * kx, by = (anneau[i][1] - lat) * ky;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        let t = l2 ? -(ax * dx + ay * dy) / l2 : 0; t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(ax + t * dx, ay + t * dy);
        if (d < mini) mini = d;
        if ((ay > 0) !== (by > 0) && 0 < ax + (0 - ay) * (bx - ax) / (by - ay)) impair = !impair;
      }
      if (rang === 0) dansCePoly = impair; else if (impair) dansCePoly = false;
    });
    if (dansCePoly) dedans = true;
  }
  if (dedans) return 0;
  return Number.isFinite(mini) ? Math.round(mini) : null;
}

async function geocoder(adresse, n, frappe) {
  const url = `${BAN}?q=${encodeURIComponent(adresse)}&limit=${n}${frappe ? '&autocomplete=1' : ''}`;
  try {
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    if (r.status !== 200) return [];
    const j = await r.json();
    return (j.features || []).map(f => ({
      libelle: f.properties.label,
      id: f.properties.id,
      type: f.properties.type,
      commune: f.properties.city,
      code_insee: f.properties.citycode,
      score: Math.round((f.properties.score || 0) * 100) / 100,
      lon: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1]
    }));
  } catch {
    return [];
  }
}

function pause(ms) { return new Promise(r => setTimeout(r, ms)); }
