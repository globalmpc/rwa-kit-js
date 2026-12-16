import { createRpc, fromQuantity, RpcError, type Endpoint, type Rpc, type RpcOptions } from "@globalmpc/evm-log-walker";
import { GuardError } from "./errors.js";
import { redactSecrets, secretsFromEndpoints, secretsFromHeaders } from "./redact.js";

/** `Rpc`s built by `connectSameChain`, with the one chain id every endpoint of each reported. */
const checked = new WeakMap<Rpc, number>();

/**
 * Builds an `Rpc` like `createRpc`, after asking every endpoint, one at a time, which chain it
 * serves. Required for `rpcLogSource` when more than one endpoint is given: the client fails over
 * call by call without saying which endpoint answered, so a fallback on another chain would let a
 * verdict rest on another chain's history.
 *
 * Throws `E_INVALID_ARGUMENT` when the endpoints disagree, and `E_NO_SOURCE` when one does not
 * answer: an endpoint that is down now could come back during the read. Endpoints are named by
 * position in both messages.
 */
export async function connectSameChain(options: RpcOptions): Promise<{ rpc: Rpc; chainId: number }> {
  const rpc = createRpc(options); // validates every URL; its message names a bad one by position
  const endpoints = (Array.isArray(options.urls) ? options.urls : [options.urls]) as readonly (string | Endpoint)[];
  // Headers can carry the key instead of the URL, and a provider may echo either back.
  const headers = [options.headers, ...endpoints.map((endpoint) => (typeof endpoint === "string" ? undefined : endpoint.headers))];
  // A host can be the key too (`https://<key>.rpc.example`), and a network error may name it.
  const hosts = rpc.urls.map((url) => new URL(url).hostname);
  const secrets = [...new Set([...secretsFromEndpoints(rpc.urls), ...secretsFromHeaders(headers), ...hosts])].sort((a, b) => b.length - a.length);
  const ids: number[] = [];
  for (const [index, endpoint] of endpoints.entries()) {
    try {
      ids.push(await readChainId(createRpc({ ...options, urls: [endpoint] })));
    } catch (error) {
      // The original is not kept as a cause: it carries the provider's text unmasked. An `RpcError`'s
      // message also names the endpoint's origin, so only its detail is used.
      const text = error instanceof RpcError ? error.detail : error instanceof Error ? error.message : String(error);
      const reason = redactSecrets(text, secrets);
      throw new GuardError("E_NO_SOURCE", `endpoint-${index + 1} did not report its chain id: ${reason}`);
    }
  }
  if (new Set(ids).size > 1) {
    throw new GuardError(
      "E_INVALID_ARGUMENT",
      `the endpoints are on different chains (${ids.map((id, index) => `endpoint-${index + 1}: ${id}`).join(", ")}); ` +
        "every endpoint given for one history must serve the same chain",
    );
  }
  const chainId = ids[0] as number;
  checked.set(rpc, chainId);
  return { rpc, chainId };
}

/**
 * Throws `E_INVALID_ARGUMENT` for a client with fallback endpoints that `connectSameChain` did not
 * check. A single endpoint is one chain by construction.
 */
export function assertSingleChain(rpc: Rpc): void {
  if (rpc.urls.length > 1 && !checked.has(rpc)) {
    throw new GuardError(
      "E_INVALID_ARGUMENT",
      "an Rpc with fallback endpoints must be built with connectSameChain, which checks that every endpoint serves the same chain",
    );
  }
}

/** The chain a checked client serves; a single unchecked endpoint is asked. */
export async function chainIdOf(rpc: Rpc): Promise<number> {
  return checked.get(rpc) ?? readChainId(rpc);
}

async function readChainId(rpc: Rpc): Promise<number> {
  return fromQuantity(await rpc.call<unknown>("eth_chainId", []));
}
