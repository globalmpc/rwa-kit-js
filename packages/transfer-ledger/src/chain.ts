import { createRpc, fromQuantity, RpcError, WalkerError, type Endpoint, type Rpc, type RpcOptions } from "@globalmpc/evm-log-walker";
import { LedgerError } from "./errors.js";
import { redactEndpoints, redactSecrets, secretsFromHeaders } from "./redact.js";

/** `Rpc`s built by `connectSameChain`, whose endpoints are known to serve one chain. */
const sameChain = new WeakSet<Rpc>();

/**
 * Builds an `Rpc` like `createRpc`, after asking every endpoint, one at a time, which chain it
 * serves; throws `E_INVALID_ARGUMENT` unless they all agree. Returns the client and the shared
 * chain id.
 *
 * An `Rpc` built from several endpoints fails over between them call by call and does not say which
 * one answered, so a fallback on another chain could serve that chain's transfers into a round
 * labelled with the first one's chain id, and the round could be reported clean.
 * `fetchTransfersByTransaction` and `fetchTransfersByRange` therefore accept a client with more than
 * one endpoint only when it was built here. Every endpoint must answer: one that is down now could
 * come back mid-run and serve reads that were never checked.
 */
export async function connectSameChain(options: RpcOptions): Promise<{ rpc: Rpc; chainId: number }> {
  // Copied before the first await, so the client that is returned is built from exactly the
  // endpoints that were checked, even if the caller changes `options` while a check is pending.
  const endpoints = (Array.isArray(options.urls) ? [...options.urls] : [options.urls]).map(copyEndpoint);
  const snapshot: RpcOptions = {
    ...options,
    urls: endpoints,
    ...(options.headers === undefined ? {} : { headers: { ...options.headers } }),
  };
  if (endpoints.length === 0) throw new LedgerError("E_INVALID_ARGUMENT", "at least one endpoint is required");
  // Built once, before any request, so a malformed endpoint anywhere in the list is refused up front
  // with the walker's own message ("endpoint 2 of 2 is not an http(s) URL") rather than after the
  // earlier endpoints have been tried and have failed.
  const rpc = createRpc(snapshot);
  const ids: number[] = [];
  for (const endpoint of endpoints) {
    const index = ids.length;
    try {
      const single = createRpc({ ...snapshot, urls: [endpoint] });
      ids.push(fromQuantity(await single.call<unknown>("eth_chainId", [])));
    } catch (error) {
      // A client built for one endpoint cannot say which of the configured ones failed, and endpoints
      // may share an origin, so the failing one is named here, by its position. Its own numbering
      // ("endpoint 1 of 1") counts only itself and is replaced, and a message that names no endpoint
      // at all (a bad chain id, say) is prefixed with the position.
      // A fresh error, not the original with its message edited: the original's stack still opens with
      // the unmasked text, and an RpcError keeps the provider's raw answer as its cause.
      // A credential can travel in a header instead of the URL, and a provider may echo either back.
      const headers = secretsFromHeaders([snapshot.headers, typeof endpoint === "string" ? undefined : endpoint.headers]);
      const mask = (text: string): string => redactSecrets(redactEndpoints(text, endpoints.map((each, at) => (at === index ? endpointUrl(each) : ""))), headers);
      if (error instanceof RpcError) {
        // Still an RpcError, with its method, rpcCode, httpStatus and `refused`, so a caller can tell a
        // refusal from a transport failure. Its `url` is the position label rather than the origin.
        const details: ConstructorParameters<typeof RpcError>[0] = { method: error.method, url: `endpoint-${index + 1}`, message: mask(error.detail) };
        if (error.rpcCode !== undefined) details.rpcCode = error.rpcCode;
        if (error.httpStatus !== undefined) details.httpStatus = error.httpStatus;
        throw new RpcError(details);
      }
      const message = namePosition(mask(error instanceof Error ? error.message : String(error)), index);
      if (error instanceof WalkerError) throw new WalkerError(error.code, message);
      if (error instanceof LedgerError) throw new LedgerError(error.code, message);
      throw Object.assign(new Error(message), error instanceof Error ? { name: error.name } : {});
    }
  }
  if (new Set(ids).size > 1) {
    throw new LedgerError(
      "E_INVALID_ARGUMENT",
      `the endpoints are on different chains (${ids.map((id, index) => `endpoint-${index + 1}: ${id}`).join(", ")}); ` +
        "every endpoint given for one round must serve the same chain",
    );
  }
  sameChain.add(rpc);
  return { rpc, chainId: ids[0] as number };
}

function namePosition(message: string, index: number): string {
  const label = `endpoint-${index + 1}`;
  const named = message.replace(/\bendpoint \d+ of \d+\b/gi, label);
  return named.includes(label) ? named : `${label}: ${named}`;
}

function endpointUrl(endpoint: string | Endpoint): string {
  return typeof endpoint === "string" ? endpoint : endpoint.url;
}

function copyEndpoint(endpoint: string | Endpoint): string | Endpoint {
  return typeof endpoint === "string" ? endpoint : { ...endpoint, ...(endpoint.headers === undefined ? {} : { headers: { ...endpoint.headers } }) };
}

/**
 * Throws `E_INVALID_ARGUMENT` for a client with fallback endpoints that `connectSameChain` did not
 * check. A single endpoint is one chain by construction.
 */
export function assertSingleChain(rpc: Rpc): void {
  if (rpc.urls.length > 1 && !sameChain.has(rpc)) {
    throw new LedgerError(
      "E_INVALID_ARGUMENT",
      "an Rpc with fallback endpoints must be built with connectSameChain, which checks that every endpoint serves the same chain",
    );
  }
}
