import { promises as dns, type LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { isLoopbackHost } from "./address.ts";
import type { Resolver } from "./limits.ts";

/** Error code carried by a lookup that refused its answer. */
export const REFUSED_LOOKUP = "ERAIL402_DESTINATION_NOT_ALLOWED";

/** Addresses kept of one answer: a name can list any number, and each one is remembered. */
const MAX_ADDRESSES = 32;
/** Names looked up at once by one resolver; more fail at once instead of queuing. */
const MAX_LOOKUPS = 128;

type Address = Awaited<ReturnType<Resolver>>[number];

const system = async (hostname: string): Promise<Address[]> =>
  (await dns.lookup(hostname, { all: true, verbatim: true })).map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));

/**
 * Looks names up over DNS on sockets of its own, with a short timeout. The system's lookup
 * (`getaddrinfo`) runs on the few threads every other lookup of the process shares and cannot be
 * cancelled, so names whose servers never answer would stall all of them.
 */
function dnsResolver(): Resolver {
  const resolver = new dns.Resolver({ timeout: 2_000, tries: 2 });
  let running = 0;
  return async (hostname) => {
    // Only the system knows names of this machine; a policy has to allow them explicitly.
    if (isLoopbackHost(hostname)) return system(hostname);
    if (running >= MAX_LOOKUPS)
      throw Object.assign(new Error("too many lookups at once"), { code: "EAI_AGAIN" });
    running++;
    try {
      const [four, six] = await Promise.allSettled([
        resolver.resolve4(hostname),
        resolver.resolve6(hostname),
      ]);
      const addresses: Address[] = [
        ...(four.status === "fulfilled"
          ? four.value.map((address) => ({ address, family: 4 as const }))
          : []),
        ...(six.status === "fulfilled" ? six.value.map((address) => ({ address, family: 6 as const })) : []),
      ];
      if (addresses.length === 0 && four.status === "rejected") {
        // No name server to ask (a machine that resolves names in another way): only the system can.
        if ((four.reason as { code?: string }).code === "ECONNREFUSED") return await system(hostname);
        throw four.reason;
      }
      return addresses;
    } finally {
      running--;
    }
  };
}

/**
 * A `lookup` for `http.request` and `net.connect` that resolves the host itself and refuses the whole
 * answer when it is empty or when **any** address fails `isAllowed`, so a host with one public and one
 * private address cannot be used to reach the private one. The addresses it returns are the ones the
 * socket dials: the check and the connection cannot disagree (no DNS rebinding window). It honours
 * `options.all`, so happy-eyeballs only ever tries validated addresses.
 *
 * The error never names the refused address, only the host that was asked for. `observe` receives
 * every accepted answer (its first 32 addresses, all of them checked), so callers can assert the
 * connected address later.
 */
export function pinnedLookup(
  isAllowed: (address: string) => boolean,
  resolve: Resolver = dnsResolver(),
  observe?: (hostname: string, addresses: readonly LookupAddress[]) => void,
): LookupFunction {
  return (hostname, options, callback) => {
    const answer = (error: NodeJS.ErrnoException | null, addresses: readonly LookupAddress[]) => {
      if (error !== null) {
        callback(error, "", 0);
        return;
      }
      // Every address is checked, whatever family was asked for: a mixed answer is refused whole.
      const family = options.family === 4 || options.family === 6 ? options.family : undefined;
      const candidates = (
        family === undefined ? addresses : addresses.filter((entry) => entry.family === family)
      ).slice(0, MAX_ADDRESSES);
      if (candidates.length === 0 || addresses.some((entry) => !isAllowed(entry.address))) {
        const refused = Object.assign(
          new Error(`refused to connect to ${hostname}: it resolves to a private, local or reserved address`),
          { code: REFUSED_LOOKUP },
        );
        callback(refused, "", 0);
        return;
      }
      observe?.(hostname, candidates);
      if (options.all === true) {
        callback(null, [...candidates]);
      } else {
        const [first] = candidates as [LookupAddress];
        callback(null, first.address, first.family);
      }
    };

    resolve(hostname).then(
      (addresses) => {
        answer(null, addresses);
      },
      (error: unknown) => {
        answer(
          Object.assign(new Error(`could not resolve ${hostname}`), { code: "ENOTFOUND", cause: error }),
          [],
        );
      },
    );
  };
}
