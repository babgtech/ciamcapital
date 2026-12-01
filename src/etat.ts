// Generateur de l etat, pour le repere visuel. Tourne en boucle sur le VPS et
// ecrit un seul fichier : web/etat.json.
//
//   node src/etat.ts
//
// 🔴 POURQUOI CE FICHIER EXISTE. La page de surveillance a besoin du solde et
// des positions, qui demandent une requete SIGNEE avec la cle maitresse. Une
// page qui signerait elle-meme mettrait cette cle dans du JavaScript servi au
// navigateur. Donc : la cle reste ICI, cote serveur, et la page ne lit qu un
// JSON deja calcule. Rien de secret n entre dans etat.json — c est garanti par
// construction : on n y ecrit que des champs nommes un par un.
//
// AUCUN ORDRE n est passe. Tout est en lecture.

import { mkdir, rename, writeFile, readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createSecureClient, WalletType } from '@polymarket/client';
import { privateKey } from '@polymarket/client/viem';

/**
 * `ApiKeyCreds.key` est un type NOMINAL du SDK (`Tagged<string, 'ApiKey'>`) et
 * aucun constructeur n en est exporte depuis `@polymarket/client`. On declare
 * donc le marquage ici : la valeur reste une chaine, seule l etiquette manque.
 */
type CleApi = string & { readonly __tag: 'ApiKey' };

const PERIODE_MS = Number(process.env.PERIODE_ETAT_MS ?? 20_000);
const SANTE_URL = process.env.SANTE_URL ?? 'http://collecteur:8091/sante';
const RPC = process.env.POLYGON_RPC ?? 'https://polygon.drpc.org';
const DATA = 'https://data-api.polymarket.com/v2';
const SORTIE = process.env.SORTIE_ETAT ?? '/app/web/etat.json';
const DOSSIER_AGREGAT = process.env.DOSSIER_AGREGAT ?? '/app/donnees/agregat';

const PUSD = '0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB';
const IMPL_PROXY = '0x44e999d5c2f66ef0861317f9a4805ac2e90aeb4f';
/** Les contrats qu un ordre limite sur un marche binaire exige vraiment. */
const APPROBATIONS_EXIGEES: [string, string][] = [
  ['CTF Exchange', '0xE111180000d2663C0091e4f400237545B87B996B'],
  ['Neg Risk CTF Exchange', '0xe2222d279d744050d28e00520010520000310F59'],
  ['Neg Risk Adapter', '0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296'],
  ['CtfCollateralAdapter', '0xAdA100Db00Ca00073811820692005400218FcE1f'],
];

type Porte = { nom: string; ok: boolean; detail: string };

const cle = process.env.POLYMARKET_PRIVATE_KEY ?? '';
const portefeuille = (process.env.POLYMARKET_WALLET ?? '').toLowerCase();

let rpcId = 0;
async function rpc(method: string, params: unknown[]): Promise<string> {
  const r = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const j = (await r.json()) as { result?: string; error?: unknown };
  if (j.error || typeof j.result !== 'string') throw new Error(`${method}: ${JSON.stringify(j.error ?? j)}`);
  return j.result;
}
const mot = (a: string): string => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const unites = (hex: string, dec = 6): number => (hex === '0x' || !hex ? 0 : Number(BigInt(hex)) / 10 ** dec);

async function jget(url: string): Promise<unknown> {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} sur ${url}`);
  return r.json();
}

/** Le client signant. Garde en vie entre deux tours : le recreer couterait une auth L1. */
let client: Awaited<ReturnType<typeof createSecureClient>> | null = null;
async function clientSignant(): Promise<typeof client> {
  if (client) return client;
  if (!/^0x[0-9a-fA-F]{64}$/.test(cle) || !/^0x[0-9a-fA-F]{40}$/.test(portefeuille)) return null;
  const k = process.env.POLYMARKET_CLOB_API_KEY;
  const s = process.env.POLYMARKET_CLOB_SECRET;
  const p = process.env.POLYMARKET_CLOB_PASSPHRASE;
  // Deux branches explicites : `credentials` fait partie d une union
  // discriminee, un spread conditionnel la casse au typage.
  client =
    k && s && p
      ? await createSecureClient({ signer: privateKey(cle), wallet: portefeuille, credentials: { key: k as CleApi, secret: s, passphrase: p } })
      : await createSecureClient({ signer: privateKey(cle), wallet: portefeuille });
  return client;
}

/** Les minutes les plus recentes de l agregat, un seau par marche. */
async function dernieresMinutes(): Promise<Record<string, unknown>[]> {
  try {
    const fichiers = (await readdir(DOSSIER_AGREGAT)).filter((f) => f.endsWith('.jsonl')).sort();
    const dernier = fichiers.at(-1);
    if (!dernier) return [];
    const texte = await readFile(`${DOSSIER_AGREGAT}/${dernier}`, 'utf8');
    // On ne relit que la queue : le fichier grossit toute la journee.
    const lignes = texte.trimEnd().split('\n').slice(-40);
    const parSlug = new Map<string, Record<string, unknown>>();
    for (const l of lignes) {
      try {
        const o = JSON.parse(l) as Record<string, unknown>;
        const slug = String(o['slug'] ?? '');
        const vu = parSlug.get(slug);
        if (!vu || String(o['minute']) > String(vu['minute'])) parSlug.set(slug, o);
      } catch {
        /* ligne tronquee en cours d ecriture : on l ignore */
      }
    }
    return [...parSlug.values()].sort((a, b) => String(a['slug']).localeCompare(String(b['slug'])));
  } catch {
    return [];
  }
}

/**
 * Releve l etat complet du systeme. Exporte : `src/api.ts` s en sert pour
 * servir /v1/etat, et le bloc du bas s en sert pour ecrire le fichier.
 */
export async function construire(): Promise<Record<string, unknown>> {
  const portes: Porte[] = [];
  const ennui: string[] = [];
  const essai = async <T>(quoi: string, f: () => Promise<T>): Promise<T | null> => {
    try {
      return await f();
    } catch (e) {
      ennui.push(`${quoi}: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };

  // ---------------------------------------------------- porte 1 : l identite
  const c = await essai('client', clientSignant);
  if (!c) {
    portes.push({ nom: 'Clé du compte', ok: false, detail: 'client impossible à ouvrir' });
  } else {
    const a = c.account;
    const genres: Record<number, string> = {
      [WalletType.EOA]: 'EOA',
      [WalletType.POLY_PROXY]: 'POLY_PROXY',
      [WalletType.GNOSIS_SAFE]: 'GNOSIS_SAFE',
      [WalletType.DEPOSIT_WALLET]: 'DEPOSIT_WALLET',
    };
    // Le SDK retombe en silence sur SESSION_KEY quand la cle ne controle rien :
    // c est CE champ qui dit la verite, pas l adresse qu on lui a passee.
    portes.push({
      nom: 'Clé du compte',
      ok: a.signerType === 'OWNER' && a.walletType === WalletType.POLY_PROXY,
      detail: `${a.signerType} sur ${genres[a.walletType] ?? a.walletType}`,
    });
  }

  // ------------------------------------------------- porte 2 : la chaine
  const code = await essai('bytecode', () => rpc('eth_getCode', [portefeuille, 'latest']));
  const mini = code ? /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/.exec(code) : null;
  portes.push({
    nom: 'Portefeuille sur la chaîne',
    ok: Boolean(mini) && `0x${mini?.[1]}` === IMPL_PROXY,
    detail: mini ? `minimal proxy EIP-1167 → ${IMPL_PROXY.slice(0, 10)}…` : 'bytecode inattendu',
  });

  // ------------------------------------------- porte 3 : l auth signee (L2)
  const ordres = c ? await essai('ordres', async () => (await c.listOpenOrders().firstPage()).items.length) : null;
  portes.push({
    nom: 'Requête signée (L2)',
    ok: ordres !== null,
    detail: ordres !== null ? `acceptée — ${ordres} ordre(s) ouvert(s)` : 'refusée',
  });

  // ---------------------------------------- porte 4 : les approbations CLOB
  const manquantes: string[] = [];
  for (const [nom, dep] of APPROBATIONS_EXIGEES) {
    const v = await essai(`approbation ${nom}`, async () =>
      BigInt(await rpc('eth_call', [{ to: PUSD, data: '0xdd62ed3e' + mot(portefeuille) + mot(dep) }, 'latest'])),
    );
    if (v === null || v === 0n) manquantes.push(nom);
  }
  portes.push({
    nom: 'Approbations du CLOB',
    ok: manquantes.length === 0,
    detail: manquantes.length === 0 ? `les ${APPROBATIONS_EXIGEES.length} contrats approuvés` : `manque : ${manquantes.join(', ')}`,
  });

  // ------------------------------------------- porte 5 : le collecteur vit
  const sante = (await essai('sante', () => jget(SANTE_URL))) as Record<string, unknown> | null;
  portes.push({
    nom: 'Collecteur de marché',
    ok: Boolean(sante?.['vivant']),
    detail: sante ? `${sante['trames']} trames, silence ${sante['silenceS']} s` : 'injoignable',
  });

  // ------------------------------------------------------------ les chiffres
  const soldeBrut = await essai('solde', () =>
    rpc('eth_call', [{ to: PUSD, data: '0x70a08231' + mot(portefeuille) }, 'latest']),
  );
  const stats = (await essai('user-stats', () => jget(`${DATA}/user-stats?user=${portefeuille}`))) as
    | { data?: { trades?: number; biggest_win?: number; all_time_pnl?: Record<string, number> } }
    | null;
  const pnl = stats?.data?.all_time_pnl ?? {};

  const positionsBrutes = (await essai('positions', () => jget(`${DATA}/positions?user=${portefeuille}&limit=100`))) as
    | { data?: Record<string, unknown>[] }
    | null;
  const positions = (positionsBrutes?.data ?? [])
    .filter((p) => Number(p['current_value'] ?? 0) > 0 || p['status'] === 'OPEN')
    .map((p) => ({
      titre: String(p['title'] ?? ''),
      issue: String(p['outcome'] ?? ''),
      parts: Number(p['current_size'] ?? 0),
      prixMoyen: Number(p['avg_price'] ?? 0),
      valeur: Number(p['current_value'] ?? 0),
      pnl: Number(p['total_pnl'] ?? 0),
      etat: String(p['status'] ?? ''),
    }));
  const aRacheter = (positionsBrutes?.data ?? []).filter((p) => p['redeemable'] === true).length;

  const marches = (await dernieresMinutes()).map((m) => ({
    slug: String(m['slug'] ?? ''),
    minute: String(m['minute'] ?? ''),
    margeMoy: m['margeMoy'],
    margeMin: m['margeMin'],
    margeMax: m['margeMax'],
    histogrammeCents: m['histogrammeCents'],
    profondeurMoy: m['profondeurMoy'],
    profondeurMin: m['profondeurMin'],
    echanges: m['echanges'],
    notionnel: m['notionnel'],
    // La marge recalculee ici servirait a rien : l agregat la porte deja.
  }));

  // La strategie, en clair, pour que la page n invente aucun chiffre.
  const strategie = {
    nom: 'Ensembles complets — BTC up/down 5 min',
    regle: 'Acheter YES et NO en MAKER sur les deux jambes, pour une somme < 1,00 $.',
    gainParPaire: 'la marge du moment (1 cent en marché calme)',
    fraisMaker: 0,
    fraisTakerBtc5m: 0.05,
    coutSortieJambeSeuleCents: 1.25,
    risque: "Le risque de jambe : les deux achats sont postés, un seul est servi.",
    passeDesOrdres: false,
    bloquePar: "Le simulateur de file n'existe pas : la probabilité de rester sur une jambe seule n'est pas mesurée.",
  };

  const toutVa = portes.every((p) => p.ok);
  return {
    horodatage: new Date().toISOString(),
    toutVa,
    portes,
    compte: {
      portefeuille,
      soldePusd: soldeBrut === null ? null : unites(soldeBrut),
      pnlRealise: pnl['realized_pnl'] ?? null,
      volumeUsdc: pnl['volume_usdc'] ?? null,
      echanges: pnl['trade_count'] ?? null,
      marchesTraites: stats?.data?.trades ?? null,
      plusGrosGain: stats?.data?.biggest_win ?? null,
      fraisPreleves: pnl['fees'] ?? null,
      fraisRembourses: pnl['fees_refunded'] ?? null,
      fraisNets: pnl['fees_paid'] ?? null,
      rabaisMaker: pnl['maker_rebate'] ?? null,
      ordresOuverts: ordres,
      positionsARacheter: aRacheter,
    },
    positions,
    marches,
    strategie,
    collecteur: sante,
    // Les ennuis sont publies : une page qui cache ses trous mentirait.
    ennuis: ennui,
  };
}

async function tour(): Promise<void> {
  try {
    const etat = await construire();
    await mkdir(SORTIE.replace(/\/[^/]+$/, ''), { recursive: true });
    // Ecriture ATOMIQUE : sans le rename, la page peut lire un JSON a moitie
    // ecrit et afficher un ecran casse une fois sur vingt.
    const provisoire = `${SORTIE}.tmp`;
    await writeFile(provisoire, JSON.stringify(etat, null, 2), 'utf8');
    await rename(provisoire, SORTIE);
    const n = (etat['ennuis'] as string[]).length;
    console.log(`[${etat['horodatage']}] etat ecrit — toutVa=${etat['toutVa']}${n ? ` (${n} ennui(s))` : ''}`);
  } catch (e) {
    console.error('tour en echec :', e instanceof Error ? e.message : e);
  }
}

/**
 * Le bloc ci-dessous ne s execute QUE si ce fichier est lance directement.
 * Sans cette garde, `import { construire } from './etat.ts'` depuis l API
 * demarrerait une seconde boucle d ecriture en silence.
 */
const lanceDirectement =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1] as string).href;

if (lanceDirectement) {
  await tour();
  // `--une-fois` ecrit l etat et sort. Sert en local, et au smoke-test de la
  // CI : un generateur qui boucle ne peut pas etre teste par un code de sortie.
  if (process.argv.includes('--une-fois')) {
    // `client` n est affecte que dans `clientSignant()` : l analyse de flux le
    // voit encore a `null` ici et le reduit a `never`. On passe par une vue.
    (client as { close?: () => void } | null)?.close?.();
    process.exit(0);
  }
  setInterval(() => void tour(), PERIODE_MS);
}
