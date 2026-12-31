// Test seam for credential races. Production never sets a hook, so raceHook() is a no-op there. Tests set one to run
// a password reset, or disable the account, at an exact point inside whatever opens a session or creates a token, so the
// interleaving that a real attacker would need luck for is reproduced deterministically.
export type RacePoint =
  | 'register:created'
  | 'invite:claimed'
  | 'login:verified'
  | 'refresh:claimed'
  | 'change:verified'
  | 'apiToken:create'
  | 'connection:rotate';

let hook: ((point: RacePoint) => Promise<void>) | null = null;

export function setRaceHookForTests(fn: ((point: RacePoint) => Promise<void>) | null): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('setRaceHookForTests is only allowed when NODE_ENV=test');
  }
  hook = fn;
}

export async function raceHook(point: RacePoint): Promise<void> {
  if (hook) await hook(point);
}
