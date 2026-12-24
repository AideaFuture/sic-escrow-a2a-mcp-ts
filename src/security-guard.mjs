// @ts-check

/**
 * Security guardrails for sic-escrow A2A + MCP workflows.
 *
 * Guarantees:
 * 1. Base Mainnet (8453) is strictly READ-ONLY unless SIC_MAINNET === 'true'.
 * 2. Hard risk caps mirror sic-escrow defaults: 100 USDC/task, 1,000 USDC cumulative.
 * 3. Protocol fee is locked to 50 bps (0.50%), charged ONLY on worker payout.
 * 4. Secrets/private keys/mnemonics are redacted before logging or throwing errors.
 */

export const USDC_DECIMALS = 6;
export const MICRO_USDC_PER_USDC = 1_000_000n;
export const PROTOCOL_MAX_TASK_MICRO_USDC = 100n * MICRO_USDC_PER_USDC; // 100 USDC
export const PROTOCOL_MAX_TOTAL_MICRO_USDC = 1_000n * MICRO_USDC_PER_USDC; // 1,000 USDC
export const PROTOCOL_FEE_BPS = 50n; // 0.50%
export const BPS_DENOMINATOR = 10_000n;
export const MAINNET_REVIEW_WINDOW_SECONDS = 3 * 24 * 60 * 60; // 3 days

/** @type {ReadonlySet<string>} */
export const READ_ONLY_TOOLS = new Set([
  'sic_list_tasks',
  'sic_get_task',
  'sic_get_balance',
]);

/** @type {ReadonlySet<string>} */
export const WRITE_TOOLS = new Set([
  'sic_create_task',
  'sic_accept_task',
  'sic_submit_work',
  'sic_accept',
  'sic_finalize',
  'sic_refund',
]);

const SENSITIVE_KEY_PATTERN =
  /(private.?key|mnemonic|seed.?phrase|password|authorization|api.?key|bearer|signing.?key)/i;
const SAFE_BOOLEAN_META_PATTERN = /(verified|check|enabled|disabled|status|redacted)$/i;

const KNOWN_SECRET_ENV_KEYS = [
  'PRIVATE_KEY',
  'SIC_PRIVATE_KEY',
  'AGENT_A_PRIVATE_KEY',
  'AGENT_B_PRIVATE_KEY',
  'MNEMONIC',
  'WALLET_MNEMONIC',
];

const PLACEHOLDER_MARKER_PATTERN = /^<PLACEHOLDER_[A-Z0-9_]+>$/;

export class SecurityGuardError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'SecurityGuardError';
    this.code = code;
  }
}

/**
 * @param {string | undefined} raw
 * @returns {{ network: 'anvil-local' | 'base-sepolia' | 'base-mainnet', chainId: 31337 | 84532 | 8453 }}
 */
export function resolveNetwork(raw = 'anvil-local') {
  const normalized = String(raw).trim().toLowerCase();
  if (
    normalized === 'anvil-local' ||
    normalized === 'anvil' ||
    normalized === 'hardhat' ||
    normalized === 'localhost' ||
    normalized === '31337'
  ) {
    return { network: 'anvil-local', chainId: 31337 };
  }
  if (normalized === 'base-sepolia' || normalized === '84532') {
    return { network: 'base-sepolia', chainId: 84532 };
  }
  if (normalized === 'base' || normalized === 'base-mainnet' || normalized === '8453') {
    return { network: 'base-mainnet', chainId: 8453 };
  }
  throw new SecurityGuardError(
    'UNSUPPORTED_NETWORK',
    `Unsupported SIC_NETWORK value "${raw}". Allowed: anvil-local (31337), base-sepolia (84532), base (8453).`
  );
}

/**
 * Parse a decimal USDC string (e.g. "25", "25.5", "0.125000") into exact BigInt micro-USDC.
 * @param {string | number | bigint} value
 * @returns {bigint}
 */
export function parseUsdcToMicro(value) {
  if (typeof value === 'bigint') {
    if (value <= 0n) {
      throw new SecurityGuardError('INVALID_AMOUNT', 'USDC amount must be positive.');
    }
    return value;
  }
  const str = String(value).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(str)) {
    throw new SecurityGuardError(
      'INVALID_AMOUNT',
      `Invalid USDC amount "${str}". Expected positive decimal with up to 6 fractional digits.`
    );
  }
  const [wholePart, fracPart = ''] = str.split('.');
  const paddedFrac = fracPart.padEnd(USDC_DECIMALS, '0');
  const micro = BigInt(wholePart) * MICRO_USDC_PER_USDC + BigInt(paddedFrac);
  if (micro <= 0n) {
    throw new SecurityGuardError('INVALID_AMOUNT', 'USDC amount must be greater than zero.');
  }
  return micro;
}

/**
 * Format BigInt micro-USDC into exact 6-decimal string (e.g. 24875000n -> "24.875000").
 * @param {bigint} micro
 * @returns {string}
 */
export function formatMicroToUsdc(micro) {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const whole = abs / MICRO_USDC_PER_USDC;
  const frac = (abs % MICRO_USDC_PER_USDC).toString().padStart(USDC_DECIMALS, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/**
 * Compute exact protocol fee (0.50% = 50 bps) and worker net payout.
 * @param {bigint} grossMicroUsdc
 * @returns {{ feeMicroUsdc: bigint, workerPayoutMicroUsdc: bigint }}
 */
export function computePayoutSplit(grossMicroUsdc) {
  if (grossMicroUsdc <= 0n) {
    throw new SecurityGuardError('INVALID_AMOUNT', 'Gross payout must be positive.');
  }
  const feeMicroUsdc = (grossMicroUsdc * PROTOCOL_FEE_BPS) / BPS_DENOMINATOR;
  const workerPayoutMicroUsdc = grossMicroUsdc - feeMicroUsdc;
  return { feeMicroUsdc, workerPayoutMicroUsdc };
}

/**
 * @param {string} address
 * @returns {boolean}
 */
export function isValidEvmAddress(address) {
  return typeof address === 'string' && /^0x[0-9a-fA-F]{40}$/.test(address);
}

/**
 * Build an immutable security policy from process env (never reads or exposes private keys).
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {import('./types.d.ts').SecurityPolicy}
 */
export function createSecurityPolicy(env = process.env) {
  const { network, chainId } = resolveNetwork(env.SIC_NETWORK ?? 'anvil-local');
  const mainnetWritesEnabled = env.SIC_MAINNET === 'true';

  const configuredMaxTask = env.SIC_MAX_TASK_USDC
    ? parseUsdcToMicro(env.SIC_MAX_TASK_USDC)
    : PROTOCOL_MAX_TASK_MICRO_USDC;
  const configuredMaxTotal = env.SIC_MAX_TOTAL_USDC
    ? parseUsdcToMicro(env.SIC_MAX_TOTAL_USDC)
    : PROTOCOL_MAX_TOTAL_MICRO_USDC;

  if (configuredMaxTask > PROTOCOL_MAX_TASK_MICRO_USDC) {
    throw new SecurityGuardError(
      'CAP_EXCEEDS_PROTOCOL_LIMIT',
      `SIC_MAX_TASK_USDC (${formatMicroToUsdc(configuredMaxTask)}) exceeds sic-escrow hard cap of 100.000000 USDC.`
    );
  }
  if (configuredMaxTotal > PROTOCOL_MAX_TOTAL_MICRO_USDC) {
    throw new SecurityGuardError(
      'CAP_EXCEEDS_PROTOCOL_LIMIT',
      `SIC_MAX_TOTAL_USDC (${formatMicroToUsdc(configuredMaxTotal)}) exceeds sic-escrow hard cap of 1000.000000 USDC.`
    );
  }

  return Object.freeze({
    network,
    chainId,
    mainnetWritesEnabled,
    maxTaskMicroUsdc: configuredMaxTask,
    maxTotalMicroUsdc: configuredMaxTotal,
    feeBps: 50,
    reviewWindowSeconds: MAINNET_REVIEW_WINDOW_SECONDS,
  });
}

/**
 * Enforce read-only default on Base mainnet and validate known tool classification.
 * @param {import('./types.d.ts').SecurityPolicy} policy
 * @param {string} toolName
 */
export function assertToolAllowed(policy, toolName) {
  if (READ_ONLY_TOOLS.has(toolName)) {
    return;
  }
  if (!WRITE_TOOLS.has(toolName)) {
    throw new SecurityGuardError(
      'UNKNOWN_MCP_TOOL',
      `Blocked unrecognized MCP tool "${toolName}". Only registered sic_* tools are permitted.`
    );
  }
  if (policy.chainId === 8453 && !policy.mainnetWritesEnabled) {
    throw new SecurityGuardError(
      'MAINNET_WRITE_BLOCKED',
      `Refused state-changing tool "${toolName}" on Base Mainnet (8453). Default mode is READ-ONLY; set SIC_MAINNET=true explicitly to authorize live mainnet writes.`
    );
  }
}

/**
 * Enforce per-task and cumulative escrow risk caps.
 * @param {import('./types.d.ts').SecurityPolicy} policy
 * @param {bigint} amountMicroUsdc
 * @param {bigint} currentCumulativeMicroUsdc
 */
export function assertAmountWithinCaps(policy, amountMicroUsdc, currentCumulativeMicroUsdc = 0n) {
  if (amountMicroUsdc <= 0n) {
    throw new SecurityGuardError('INVALID_AMOUNT', 'Task escrow amount must be positive.');
  }
  if (amountMicroUsdc > policy.maxTaskMicroUsdc) {
    throw new SecurityGuardError(
      'TASK_CAP_EXCEEDED',
      `Task amount ${formatMicroToUsdc(amountMicroUsdc)} USDC exceeds cap ${formatMicroToUsdc(policy.maxTaskMicroUsdc)} USDC.`
    );
  }
  const projected = currentCumulativeMicroUsdc + amountMicroUsdc;
  if (projected > policy.maxTotalMicroUsdc) {
    throw new SecurityGuardError(
      'TOTAL_CAP_EXCEEDED',
      `Cumulative escrow ${formatMicroToUsdc(projected)} USDC exceeds cap ${formatMicroToUsdc(policy.maxTotalMicroUsdc)} USDC.`
    );
  }
}

/**
 * Collect exact non-placeholder secret values present in env so they can be scrubbed from any string.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
function collectKnownSecrets(env = process.env) {
  /** @type {string[]} */
  const secrets = [];
  for (const key of KNOWN_SECRET_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.length >= 8 && !PLACEHOLDER_MARKER_PATTERN.test(val)) {
      secrets.push(val);
    }
  }
  return secrets;
}

/**
 * Recursively redact private keys, mnemonics, tokens, and known env secrets from logs/objects.
 * @template T
 * @param {T} input
 * @param {string[]} [extraSecrets]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {T}
 */
export function redactSecrets(input, extraSecrets = [], env = process.env) {
  const knownSecrets = [...collectKnownSecrets(env), ...extraSecrets].filter(
    (s) => typeof s === 'string' && s.length >= 8
  );

  /** @param {string} text */
  const scrubString = (text) => {
    let out = text;
    for (const secret of knownSecrets) {
      out = out.split(secret).join('[REDACTED]');
    }
    out = out.replace(
      /(private.?key|mnemonic|seed.?phrase|secret|password|api.?key)(\s*[:=]\s*["']?)([^"'\s,}]+)/gi,
      '$1$2[REDACTED]'
    );
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
    return out;
  };

  /**
   * @param {unknown} value
   * @returns {unknown}
   */
  const walk = (value) => {
    if (typeof value === 'bigint') {
      return value.toString();
    }
    if (typeof value === 'string') {
      return scrubString(value);
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value && typeof value === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        const isSecretKey =
          SENSITIVE_KEY_PATTERN.test(k) ||
          (/secret/i.test(k) && !(typeof v === 'boolean' && SAFE_BOOLEAN_META_PATTERN.test(k)));
        if (isSecretKey) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return value;
  };

  return /** @type {T} */ (walk(input));
}
