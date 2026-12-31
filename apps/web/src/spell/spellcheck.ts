import type nspell from 'nspell';
import affUrl from './en.aff?url';
import dicUrl from './en.dic?url';

type Spell = ReturnType<typeof nspell>;

const DICT_KEY = 'jotbury.dictionary';
const MAX_DICT_ENTRIES = 2000;

let spellPromise: Promise<Spell> | null = null;

function loadPersonalDict(): string[] {
  try {
    const raw = localStorage.getItem(DICT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
      .slice(-MAX_DICT_ENTRIES);
  } catch {
    return [];
  }
}

/** Lazily load nspell and the local en-US Hunspell dictionary, then apply personal words. */
export function getSpell(): Promise<Spell> {
  if (!spellPromise) {
    spellPromise = (async () => {
      const [{ default: createNspell }, affRes, dicRes] = await Promise.all([
        import('nspell'),
        fetch(affUrl),
        fetch(dicUrl),
      ]);
      if (!affRes.ok || !dicRes.ok) {
        throw new Error('Could not load spelling dictionary');
      }
      const [affBuf, dicBuf] = await Promise.all([affRes.arrayBuffer(), dicRes.arrayBuffer()]);
      // nspell calls toString() on its inputs: a Uint8Array would stringify as "1,2,3" and mark every word wrong,
      // so hand it decoded text (verified against 'recieve' -> 'receive').
      const decoder = new TextDecoder();
      const aff = decoder.decode(affBuf);
      const dic = decoder.decode(dicBuf);
      const spell = (
        createNspell as unknown as (dict: { aff: string; dic: string }) => Spell
      )({ aff, dic });
      for (const word of loadPersonalDict()) {
        spell.add(word);
      }
      return spell;
    })().catch((err) => {
      spellPromise = null;
      throw err;
    });
  }
  return spellPromise;
}

/** Check a single word locally and return up to 5 suggestions when misspelled. */
export async function checkWord(word: string): Promise<{ misspelled: boolean; suggestions: string[] }> {
  const spell = await getSpell();
  const misspelled = !spell.correct(word);
  const suggestions = misspelled ? spell.suggest(word).slice(0, 5) : [];
  return { misspelled, suggestions };
}

/** Add a word to the active spellchecker and persist it to localStorage. */
export async function addToDictionary(word: string): Promise<void> {
  const clean = word.trim();
  if (!clean) return;
  const spell = await getSpell();
  spell.add(clean);
  const existing = loadPersonalDict();
  if (!existing.includes(clean)) {
    const next = [...existing, clean].slice(-MAX_DICT_ENTRIES);
    try {
      localStorage.setItem(DICT_KEY, JSON.stringify(next));
    } catch {
      /* ignore storage errors */
    }
  }
}
