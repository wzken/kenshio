/**
 * Deterministic Xorshift32 PRNG and property assertions with replayable seeds.
 * Zero external dependencies; conforms to Node 22 erasableSyntaxOnly + strict TS.
 */
export interface Rng {
  nextU32(): number;
  int(min: number, max: number): number;
  bool(): boolean;
  pick<T>(items: readonly T[]): T;
  string(alphabet: string, minLen: number, maxLen: number): string;
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0 || 0x9e3779b9;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  return {
    nextU32,
    int: (min, max) => min + (nextU32() % (max - min + 1)),
    bool: () => (nextU32() & 1) === 1,
    pick: (items) => items[nextU32() % items.length]!,
    string: (alphabet, minLen, maxLen) => {
      const len = minLen + (nextU32() % (maxLen - minLen + 1));
      let out = '';
      for (let i = 0; i < len; i += 1) out += alphabet[nextU32() % alphabet.length];
      return out;
    },
  };
}

const DEFAULT_SEED = 0x20261206;
type Options = { runs?: number; seed?: number };

function counterexample(name: string, seed: number, run: number, sample: unknown, cause: unknown): Error {
  return new Error(`[PBT:${name}] seed=0x${seed.toString(16)} run=${run}: ${JSON.stringify(sample)}`, { cause });
}

export function forall<T>(
  name: string,
  gen: (rng: Rng) => T,
  prop: (value: T) => boolean | void,
  { runs = 200, seed = DEFAULT_SEED }: Options = {},
): void {
  const rng = createRng(seed);
  for (let i = 0; i < runs; i += 1) {
    const sample = gen(rng);
    try {
      if (prop(sample) === false) throw new Error('property returned false');
    } catch (cause) {
      throw counterexample(name, seed, i + 1, sample, cause);
    }
  }
}

export async function forallAsync<T>(
  name: string,
  gen: (rng: Rng) => T,
  prop: (value: T) => Promise<boolean | void>,
  { runs = 200, seed = DEFAULT_SEED }: Options = {},
): Promise<void> {
  const rng = createRng(seed);
  for (let i = 0; i < runs; i += 1) {
    const sample = gen(rng);
    try {
      if (await prop(sample) === false) throw new Error('property returned false');
    } catch (cause) {
      throw counterexample(name, seed, i + 1, sample, cause);
    }
  }
}

