import { ALIASES, FIXTURES } from './market';

// One row of the tradable equity list (Alpaca's name as given).
export type ListedAsset = { symbol: string; name: string };

export type Resolution =
  // name = display name
  | { kind: 'symbol'; symbol: string; name: string }
  // A cashtag miss ($ZZZZ), or a message that is only one caps token (ZZZZ)
  | { kind: 'unknown'; token: string }
  // Nothing that looks like a symbol
  | null;

// bySymbol: symbol -> display name. byName: normalized name (or unique first word) -> symbol.
export type UniverseIndex = { bySymbol: Map<string, string>; byName: Map<string, string> };

// Everyday English words that are also the first word of some company name (Good Times, First Solar…):
// never a name match on their own. Full multi-word names still match.
export const COMMON_WORDS = new Set(
  `a about above across act action active after again against age ago air all almost alone along already also
  always am american among an and another any anything are area around as ask at away back bad bank base be
  because been before being below best better between big bit both bring build business but buy by call came
  can capital care case cash center change check city class clear close come common company could country
  course cover day deal deep did direct do does doing done down drive during each early east easy economy end
  energy enough even ever every fact fair far fast few field final financial find first five fly for form
  forward four free from front full fund future gain general get give global go going gold good great green
  group grow growth had half hand happy hard has have he health help her here high him his hold home hope
  hot house how if in income index into is it its just keep key kind know land large last late lead left
  less let life light like line little live long look lot low made main make man many market may me mean
  might mind money more most move much must my national near need net never new next nice no north not now
  number of off often old on once one only open or order other our out over own part pay people per place
  plan play plus point power price prime pro put quite rate real really red right rise run safe said same
  save say see sell service set share shares she should show side since six small smart so some south
  stand start state still stock stop street strong such sun sure take tell than that the their them then
  there these they thing think this those three through time to today too top total town trade trading
  trust try two under united up upon us use value very via want was water way we well were west what when
  where which while who whole why will win with work world would year yes yet you young your`.split(/\s+/),
);

// Legal-form words dropped from the end of a normalized name ("costco wholesale corporation" -> "costco wholesale").
const SUFFIXES = new Set(['inc', 'incorporated', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'plc', 'holdings', 'holding', 'group', 'common', 'stock', 'the']);

// Names longer than this many words only match by their unique first word.
const MAX_NAME_WORDS = 8;

// Share-class wording Alpaca appends to the company name.
const SHARE_CLASS =
  /\s*(?:(?:Class [A-Z] )?(?:Common Stock|Ordinary Shares)|American Depositary Shares\b.*)\s*$/i;

export function displayName(alpacaName: string): string {
  return alpacaName.replace(SHARE_CLASS, '').trim();
}

const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function nameKey(name: string): string {
  const words = normalize(displayName(name)).split(' ');
  if (words[0] === 'the') words.shift();
  while (words.length > 1 && SUFFIXES.has(words.at(-1)!)) words.pop();
  return words.join(' ');
}

// A one-word key that is an everyday word ("first", "good") would match ordinary sentences.
const usableKey = (key: string) => key.length > 0 && (key.includes(' ') || (key.length >= 3 && !COMMON_WORDS.has(key)));

// Two rows with the same name (share classes): the shorter, then alphabetically first symbol keeps it.
const preferred = (a: string, b: string) => (a.length !== b.length ? (a.length < b.length ? a : b) : a < b ? a : b);

export function buildIndex(assets: ListedAsset[]): UniverseIndex {
  const bySymbol = new Map<string, string>();
  const byName = new Map<string, string>();
  const firstWords = new Map<string, string[]>();

  for (const asset of assets) {
    const symbol = asset.symbol.toUpperCase();
    bySymbol.set(symbol, displayName(asset.name) || symbol);
    const key = nameKey(asset.name);
    if (usableKey(key)) {
      const held = byName.get(key);
      byName.set(key, held ? preferred(held, symbol) : symbol);
    }
    const first = key.split(' ')[0];
    if (first) firstWords.set(first, [...(firstWords.get(first) ?? []), symbol]);
  }
  for (const [word, symbols] of firstWords) {
    if (symbols.length === 1 && word.length >= 4 && !COMMON_WORDS.has(word) && !byName.has(word)) byName.set(word, symbols[0]);
  }

  // Fixtures are always in: crypto stays on fixtures (it beats an equity with the same ticker), and
  // lowercase fixture symbols ("nvda") keep resolving as names.
  for (const fixture of Object.values(FIXTURES)) {
    if (fixture.assetClass === 'crypto' || !bySymbol.has(fixture.symbol)) bySymbol.set(fixture.symbol, fixture.name);
    byName.set(fixture.symbol.toLowerCase(), fixture.symbol);
  }
  return { bySymbol, byName };
}

let fixtures: UniverseIndex | undefined;

// The five fixture symbols and their aliases only: no keys, or the list failed to load.
export function fixtureIndex(): UniverseIndex {
  return (fixtures ??= buildIndex([]));
}

const CASHTAG = /\$([A-Za-z]{1,5}(?:\.[A-Za-z])?)\b/;
const CAPS_WORD = /\b[A-Z]{1,5}(?:\.[A-Z])?\b/g;
const ONLY_CAPS_TOKEN = /^\s*([A-Z]{1,5}(?:\.[A-Z])?)[\s?!.]*$/;
// Caps "A" and "I" start sentences or are the pronoun; they only count as cashtags.
const NOT_TICKERS_IN_CAPS = new Set(['A', 'I']);

// The longest name key found in the message on word boundaries; ties go to the earlier one.
function matchName(index: UniverseIndex, message: string): string | null {
  const words = normalize(message).split(' ');
  let best: { key: string; symbol: string } | null = null;
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= MAX_NAME_WORDS && i + n <= words.length; n++) {
      const key = words.slice(i, i + n).join(' ');
      const symbol = index.byName.get(key);
      if (symbol && (!best || key.length > best.key.length)) best = { key, symbol };
    }
  }
  return best?.symbol ?? null;
}

// First hit wins: cashtag, caps word that is a real symbol, alias, company name, lone caps token.
export function resolveIn(index: UniverseIndex, message: string): Resolution {
  const found = (symbol: string): Resolution => ({ kind: 'symbol', symbol, name: index.bySymbol.get(symbol)! });

  const cashtag = CASHTAG.exec(message)?.[1].toUpperCase();
  if (cashtag) return index.bySymbol.has(cashtag) ? found(cashtag) : { kind: 'unknown', token: cashtag };

  for (const [word] of message.matchAll(CAPS_WORD)) {
    if (!NOT_TICKERS_IN_CAPS.has(word) && index.bySymbol.has(word)) return found(word);
  }

  const words = ` ${normalize(message)} `;
  for (const [alias, symbol] of Object.entries(ALIASES)) if (words.includes(` ${alias} `)) return found(symbol);
  const named = matchName(index, message);
  if (named) return found(named);

  const token = ONLY_CAPS_TOKEN.exec(message)?.[1];
  return token ? { kind: 'unknown', token } : null;
}
