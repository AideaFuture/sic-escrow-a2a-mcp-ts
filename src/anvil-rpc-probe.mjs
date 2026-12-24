// @ts-check

/**
 * Localhost-only probe for Foundry Anvil (chainId 31337).
 * Strictly rejects non-loopback URLs so offline tests never touch external RPC endpoints.
 */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * @param {string} rpcUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<{ available: boolean, chainId?: number, reason?: string }>}
 */
export async function probeLocalAnvil(rpcUrl = 'http://127.0.0.1:8545', timeoutMs = 400) {
  let parsed;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    return { available: false, reason: `Invalid ANVIL_RPC_URL: ${rpcUrl}` };
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    return {
      available: false,
      reason: `Refused non-loopback RPC host "${parsed.hostname}" during local Anvil probe.`,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(parsed.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return { available: false, reason: `HTTP ${res.status} from local RPC` };
    }
    const payload = /** @type {{ result?: string }} */ (await res.json());
    if (typeof payload.result !== 'string') {
      return { available: false, reason: 'Unexpected eth_chainId payload' };
    }
    const chainId = Number.parseInt(payload.result, 16);
    if (chainId !== 31337) {
      return { available: false, reason: `Expected chainId 31337, received ${chainId}` };
    }
    return { available: true, chainId };
  } catch (err) {
    return {
      available: false,
      reason: err instanceof Error ? err.message : 'Local Anvil RPC unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}
