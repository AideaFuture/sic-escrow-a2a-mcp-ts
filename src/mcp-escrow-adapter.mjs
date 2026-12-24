// @ts-check

import { createHash } from 'node:crypto';
import {
  SecurityGuardError,
  assertAmountWithinCaps,
  assertToolAllowed,
  computePayoutSplit,
  formatMicroToUsdc,
  isValidEvmAddress,
  parseUsdcToMicro,
} from './security-guard.mjs';

export const DEFAULT_TOOL_MAP = Object.freeze({
  sic_list_tasks: 'sic_list_tasks',
  sic_get_task: 'sic_get_task',
  sic_get_balance: 'sic_get_balance',
  sic_create_task: 'sic_create_task',
  sic_accept_task: 'sic_accept_task',
  sic_submit_work: 'sic_submit_work',
  sic_accept: 'sic_accept',
  sic_finalize: 'sic_finalize',
  sic_refund: 'sic_refund',
});

/**
 * Compute deterministic 0x-prefixed SHA-256 commitment hash for task specs or deliverables.
 * @param {string | Buffer} content
 * @returns {string}
 */
export function sha256Hex(content) {
  return '0x' + createHash('sha256').update(content).digest('hex');
}

/**
 * Normalize an Ethereum address key for case-insensitive ledger accounting.
 * @param {string} address
 * @returns {string}
 */
function addrKey(address) {
  if (!isValidEvmAddress(address)) {
    throw new SecurityGuardError('INVALID_ADDRESS', `Invalid EVM address "${address}".`);
  }
  return address.toLowerCase();
}

/**
 * Deterministic local Anvil-compatible Mock USDC (6 decimals) escrow backend.
 * Enforces sic-escrow invariants:
 * - Hard caps: 100 USDC/task, 1,000 USDC cumulative volume
 * - 0.50% (50 bps) fee charged ONLY on worker payout (0% fee on refund)
 * - 3-day review window enabling permissionless sic_finalize after expiry
 * - Strict token conservation invariant across all accounts
 */
export class LocalAnvilMockEscrowBackend {
  /**
   * @param {{
   *   policy: import('./types.d.ts').SecurityPolicy,
   *   escrowVaultAddress: string,
   *   feeRecipientAddress: string,
   *   initialBalancesUsdc: Record<string, string | number | bigint>,
   *   startTimestampSec?: number,
   * }} options
   */
  constructor(options) {
    this.policy = options.policy;
    this.escrowVaultAddress = addrKey(options.escrowVaultAddress);
    this.feeRecipientAddress = addrKey(options.feeRecipientAddress);
    this.nowSec = options.startTimestampSec ?? 1_766_480_400; // 2025-12-23T09:00:00Z deterministic default
    this.txCounter = 0;
    this.taskCounter = 0;
    this.cumulativeEscrowedMicroUsdc = 0n;

    /** @type {Map<string, bigint>} */
    this.balances = new Map();
    this.balances.set(this.escrowVaultAddress, 0n);
    this.balances.set(this.feeRecipientAddress, 0n);

    let totalSupply = 0n;
    for (const [address, amount] of Object.entries(options.initialBalancesUsdc)) {
      const normalized = addrKey(address);
      const micro =
        typeof amount === 'bigint'
          ? amount
          : /^0+(\.0{1,6})?$/.test(String(amount).trim())
            ? 0n
            : parseUsdcToMicro(amount);
      const current = this.balances.get(normalized) ?? 0n;
      this.balances.set(normalized, current + micro);
      totalSupply += micro;
    }
    this.totalSupplyMicroUsdc = totalSupply;

    /** @type {Map<string, import('./types.d.ts').EscrowTaskRecord>} */
    this.tasks = new Map();
  }

  /**
   * Advance simulated block timestamp (e.g., to test 3-day review window expiry).
   * @param {number} deltaSeconds
   */
  advanceTime(deltaSeconds) {
    if (!Number.isFinite(deltaSeconds) || deltaSeconds < 0) {
      throw new SecurityGuardError('INVALID_TIME', 'advanceTime requires a non-negative number.');
    }
    this.nowSec += Math.floor(deltaSeconds);
  }

  /**
   * @param {string} label
   * @returns {string}
   */
  nextTxHash(label) {
    this.txCounter += 1;
    return sha256Hex(`${this.policy.chainId}:${this.txCounter}:${this.nowSec}:${label}`);
  }

  /**
   * @param {string} address
   * @returns {bigint}
   */
  getBalanceRaw(address) {
    return this.balances.get(addrKey(address)) ?? 0n;
  }

  /**
   * Sum all ledger balances and verify exact conservation against initial supply.
   * @returns {import('./types.d.ts').LedgerSnapshot}
   */
  snapshot() {
    /** @type {Record<string, bigint>} */
    const balancesMicroUsdc = {};
    let sum = 0n;
    for (const [addr, bal] of this.balances.entries()) {
      balancesMicroUsdc[addr] = bal;
      sum += bal;
    }
    if (sum !== this.totalSupplyMicroUsdc) {
      throw new SecurityGuardError(
        'CONSERVATION_VIOLATION',
        `USDC supply invariant broken: sum=${sum.toString()} !== initial=${this.totalSupplyMicroUsdc.toString()}`
      );
    }
    return {
      chainId: this.policy.chainId,
      network: this.policy.network,
      totalSupplyMicroUsdc: this.totalSupplyMicroUsdc,
      balancesMicroUsdc,
      cumulativeEscrowedMicroUsdc: this.cumulativeEscrowedMicroUsdc,
      timestampSec: this.nowSec,
    };
  }

  /**
   * Execute a sic-escrow MCP tool call against the local Anvil mock ledger.
   * Always enforces SecurityGuard checks first.
   * @param {import('./types.d.ts').EscrowToolName} toolName
   * @param {Record<string, unknown>} args
   * @returns {Promise<Record<string, unknown>>}
   */
  async callTool(toolName, args = {}) {
    assertToolAllowed(this.policy, toolName);

    switch (toolName) {
      case 'sic_list_tasks':
        return {
          chainId: this.policy.chainId,
          network: this.policy.network,
          tasks: [...this.tasks.values()].map(serializeTask),
        };

      case 'sic_get_task': {
        const task = this.requireTask(String(args.taskId ?? ''));
        return { task: serializeTask(task) };
      }

      case 'sic_get_balance': {
        const address = String(args.address ?? '');
        const raw = this.getBalanceRaw(address);
        return {
          address: addrKey(address),
          balanceMicroUsdc: raw.toString(),
          balanceUsdc: formatMicroToUsdc(raw),
        };
      }

      case 'sic_create_task': {
        const poster = addrKey(String(args.poster ?? ''));
        const worker = addrKey(String(args.worker ?? ''));
        const a2aTaskId = String(args.a2aTaskId ?? '');
        const specHash = String(args.specHash ?? '');
        const amountMicro = parseUsdcToMicro(/** @type {string | number | bigint} */ (args.amountUsdc));

        if (poster === worker) {
          throw new SecurityGuardError('SELF_ESCROW_DENIED', 'Poster and worker addresses must differ.');
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(specHash)) {
          throw new SecurityGuardError('INVALID_SPEC_HASH', 'specHash must be a 32-byte 0x hex digest.');
        }

        assertAmountWithinCaps(this.policy, amountMicro, this.cumulativeEscrowedMicroUsdc);
        const posterBal = this.getBalanceRaw(poster);
        if (posterBal < amountMicro) {
          throw new SecurityGuardError(
            'INSUFFICIENT_USDC',
            `Poster ${poster} has ${formatMicroToUsdc(posterBal)} USDC, needs ${formatMicroToUsdc(amountMicro)} USDC.`
          );
        }

        this.balances.set(poster, posterBal - amountMicro);
        this.balances.set(this.escrowVaultAddress, this.getBalanceRaw(this.escrowVaultAddress) + amountMicro);
        this.cumulativeEscrowedMicroUsdc += amountMicro;

        this.taskCounter += 1;
        const taskId = `sic-${this.taskCounter}`;
        const txHash = this.nextTxHash(`create:${taskId}:${poster}:${amountMicro}`);
        /** @type {import('./types.d.ts').EscrowTaskRecord} */
        const record = {
          taskId,
          a2aTaskId,
          poster,
          worker,
          amountMicroUsdc: amountMicro,
          specHash,
          artifactHash: null,
          status: 'OPEN',
          createdAtSec: this.nowSec,
          acceptedAtSec: null,
          submittedAtSec: null,
          settledAtSec: null,
          txHashes: [txHash],
          feePaidMicroUsdc: 0n,
          workerPaidMicroUsdc: 0n,
          refundedMicroUsdc: 0n,
        };
        this.tasks.set(taskId, record);
        this.snapshot();
        return { txHash, task: serializeTask(record) };
      }

      case 'sic_accept_task': {
        const task = this.requireTask(String(args.taskId ?? ''));
        const caller = addrKey(String(args.worker ?? ''));
        if (task.status !== 'OPEN') {
          throw new SecurityGuardError('INVALID_STATE', `Task ${task.taskId} cannot be accepted from state ${task.status}.`);
        }
        if (caller !== task.worker) {
          throw new SecurityGuardError('UNAUTHORIZED', `Only designated worker ${task.worker} may accept task ${task.taskId}.`);
        }
        const txHash = this.nextTxHash(`accept_task:${task.taskId}:${caller}`);
        task.status = 'ACCEPTED';
        task.acceptedAtSec = this.nowSec;
        task.txHashes.push(txHash);
        return { txHash, task: serializeTask(task) };
      }

      case 'sic_submit_work': {
        const task = this.requireTask(String(args.taskId ?? ''));
        const caller = addrKey(String(args.worker ?? ''));
        const artifactHash = String(args.artifactHash ?? '');
        if (task.status !== 'ACCEPTED') {
          throw new SecurityGuardError('INVALID_STATE', `Task ${task.taskId} cannot accept work submission from state ${task.status}.`);
        }
        if (caller !== task.worker) {
          throw new SecurityGuardError('UNAUTHORIZED', `Only worker ${task.worker} may submit work for task ${task.taskId}.`);
        }
        if (!/^0x[0-9a-fA-F]{64}$/.test(artifactHash)) {
          throw new SecurityGuardError('INVALID_ARTIFACT_HASH', 'artifactHash must be a 32-byte 0x hex digest.');
        }
        const txHash = this.nextTxHash(`submit:${task.taskId}:${artifactHash}`);
        task.status = 'SUBMITTED';
        task.artifactHash = artifactHash.toLowerCase();
        task.submittedAtSec = this.nowSec;
        task.txHashes.push(txHash);
        return { txHash, task: serializeTask(task) };
      }

      case 'sic_accept': {
        const task = this.requireTask(String(args.taskId ?? ''));
        const caller = addrKey(String(args.poster ?? ''));
        const verifiedArtifactHash = String(args.verifiedArtifactHash ?? '').toLowerCase();
        if (task.status !== 'SUBMITTED') {
          throw new SecurityGuardError('INVALID_STATE', `Task ${task.taskId} cannot be accepted/released from state ${task.status}.`);
        }
        if (caller !== task.poster) {
          throw new SecurityGuardError('UNAUTHORIZED', `Only poster ${task.poster} may call sic_accept on ${task.taskId}.`);
        }
        if (!verifiedArtifactHash || verifiedArtifactHash !== task.artifactHash) {
          throw new SecurityGuardError(
            'ARTIFACT_HASH_MISMATCH',
            `Delivered artifact hash mismatch for ${task.taskId}: expected ${task.artifactHash}, got ${verifiedArtifactHash || '<empty>'}.`
          );
        }
        return this.settlePayout(task, 'RELEASED', `release:${task.taskId}`);
      }

      case 'sic_finalize': {
        const task = this.requireTask(String(args.taskId ?? ''));
        if (task.status !== 'SUBMITTED' || task.submittedAtSec === null) {
          throw new SecurityGuardError('INVALID_STATE', `Task ${task.taskId} is not awaiting review finalization.`);
        }
        const elapsed = this.nowSec - task.submittedAtSec;
        if (elapsed < this.policy.reviewWindowSeconds) {
          throw new SecurityGuardError(
            'REVIEW_WINDOW_ACTIVE',
            `Review window still active for ${task.taskId}: ${this.policy.reviewWindowSeconds - elapsed}s remaining.`
          );
        }
        return this.settlePayout(task, 'FINALIZED', `finalize:${task.taskId}`);
      }

      case 'sic_refund': {
        const task = this.requireTask(String(args.taskId ?? ''));
        const caller = addrKey(String(args.poster ?? ''));
        if (task.status !== 'OPEN' && task.status !== 'ACCEPTED') {
          throw new SecurityGuardError(
            'INVALID_STATE',
            `Task ${task.taskId} cannot be refunded from state ${task.status}.`
          );
        }
        if (caller !== task.poster) {
          throw new SecurityGuardError('UNAUTHORIZED', `Only poster ${task.poster} may refund ${task.taskId}.`);
        }
        const vaultBal = this.getBalanceRaw(this.escrowVaultAddress);
        if (vaultBal < task.amountMicroUsdc) {
          throw new SecurityGuardError('VAULT_INSUFFICIENT', 'Escrow vault balance invariant failure.');
        }
        this.balances.set(this.escrowVaultAddress, vaultBal - task.amountMicroUsdc);
        this.balances.set(task.poster, this.getBalanceRaw(task.poster) + task.amountMicroUsdc);

        const txHash = this.nextTxHash(`refund:${task.taskId}`);
        task.status = 'REFUNDED';
        task.settledAtSec = this.nowSec;
        task.refundedMicroUsdc = task.amountMicroUsdc;
        task.feePaidMicroUsdc = 0n;
        task.txHashes.push(txHash);
        this.snapshot();
        return {
          txHash,
          feeUsdc: '0.000000',
          refundedUsdc: formatMicroToUsdc(task.amountMicroUsdc),
          task: serializeTask(task),
        };
      }

      default:
        throw new SecurityGuardError('UNKNOWN_MCP_TOOL', `Unsupported tool ${toolName}.`);
    }
  }

  /**
   * @param {string} taskId
   * @returns {import('./types.d.ts').EscrowTaskRecord}
   */
  requireTask(taskId) {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new SecurityGuardError('TASK_NOT_FOUND', `Escrow task "${taskId}" not found.`);
    }
    return task;
  }

  /**
   * @param {import('./types.d.ts').EscrowTaskRecord} task
   * @param {'RELEASED' | 'FINALIZED'} targetStatus
   * @param {string} label
   */
  settlePayout(task, targetStatus, label) {
    const { feeMicroUsdc, workerPayoutMicroUsdc } = computePayoutSplit(task.amountMicroUsdc);
    const vaultBal = this.getBalanceRaw(this.escrowVaultAddress);
    if (vaultBal < task.amountMicroUsdc) {
      throw new SecurityGuardError('VAULT_INSUFFICIENT', 'Escrow vault balance lower than task escrow.');
    }

    this.balances.set(this.escrowVaultAddress, vaultBal - task.amountMicroUsdc);
    this.balances.set(task.worker, this.getBalanceRaw(task.worker) + workerPayoutMicroUsdc);
    this.balances.set(this.feeRecipientAddress, this.getBalanceRaw(this.feeRecipientAddress) + feeMicroUsdc);

    const txHash = this.nextTxHash(label);
    task.status = targetStatus;
    task.settledAtSec = this.nowSec;
    task.workerPaidMicroUsdc = workerPayoutMicroUsdc;
    task.feePaidMicroUsdc = feeMicroUsdc;
    task.txHashes.push(txHash);

    this.snapshot();
    return {
      txHash,
      workerPayoutUsdc: formatMicroToUsdc(workerPayoutMicroUsdc),
      protocolFeeUsdc: formatMicroToUsdc(feeMicroUsdc),
      task: serializeTask(task),
    };
  }
}

/**
 * Guarded adapter for invoking the real `npx -y sic-escrow-mcp` stdio server (or an injected transport in tests).
 * All tool calls pass SecurityGuard BEFORE leaving the process.
 */
export class StdioMcpEscrowClient {
  /**
   * @param {{
   *   policy: import('./types.d.ts').SecurityPolicy,
   *   toolMap?: Partial<Record<import('./types.d.ts').EscrowToolName, string>>,
   *   transport: (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
   * }} options
   */
  constructor(options) {
    this.policy = options.policy;
    this.toolMap = { ...DEFAULT_TOOL_MAP, ...(options.toolMap ?? {}) };
    this.transport = options.transport;
  }

  /**
   * @param {import('./types.d.ts').EscrowToolName} toolName
   * @param {Record<string, unknown>} [args]
   */
  async callTool(toolName, args = {}) {
    assertToolAllowed(this.policy, toolName);
    if (toolName === 'sic_create_task' && args.amountUsdc !== undefined) {
      const amountMicro = parseUsdcToMicro(/** @type {string | number | bigint} */ (args.amountUsdc));
      assertAmountWithinCaps(this.policy, amountMicro, 0n);
    }
    const remoteToolName = this.toolMap[toolName];
    return this.transport('tools/call', {
      name: remoteToolName,
      arguments: args,
    });
  }
}

/**
 * @param {import('./types.d.ts').EscrowTaskRecord} task
 */
function serializeTask(task) {
  return {
    taskId: task.taskId,
    a2aTaskId: task.a2aTaskId,
    poster: task.poster,
    worker: task.worker,
    amountMicroUsdc: task.amountMicroUsdc.toString(),
    amountUsdc: formatMicroToUsdc(task.amountMicroUsdc),
    specHash: task.specHash,
    artifactHash: task.artifactHash,
    status: task.status,
    createdAtSec: task.createdAtSec,
    acceptedAtSec: task.acceptedAtSec,
    submittedAtSec: task.submittedAtSec,
    settledAtSec: task.settledAtSec,
    txHashes: [...task.txHashes],
    feePaidUsdc: formatMicroToUsdc(task.feePaidMicroUsdc),
    workerPaidUsdc: formatMicroToUsdc(task.workerPaidMicroUsdc),
    refundedUsdc: formatMicroToUsdc(task.refundedMicroUsdc),
  };
}
