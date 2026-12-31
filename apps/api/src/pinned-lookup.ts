import type { LookupFunction } from 'node:net';

/**
 * The `lookup` of a request to an address that has been checked already: always that address, whatever the name, so
 * nothing is resolved a second time. It answers a moment later, never in the same one. When the network refuses the
 * connection at once (no way to the address), it would otherwise fail inside https.request, before anybody can listen for
 * the error, and that ends the whole process.
 */
export function pinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) process.nextTick(callback, null, [{ address, family }]);
    else process.nextTick(callback, null, address, family);
  };
}
