// @ts-check

import { createWorkerA2AServer } from './a2a-server.mjs';
import { LocalAnvilMockEscrowBackend, sha256Hex } from './mcp-escrow-adapter.mjs';
import {
  assertToolAllowed,
  createSecurityPolicy,
  formatMicroToUsdc,
  redactSecrets,
} from './security-guard.mjs';

export const PLACEHOLDER_ACCOUNTS = Object.freeze({
  agentA: '0x000000000000000000000000000000000000aa01',
  agentB: '0x000000000000000000000000000000000000bb02',
  escrowVault: '0x000000000000000000000000000000000000cc00',
  protocolFee: '0x000000000000000000000000000000000000ff03',
});

/**
 * Send a JSON-RPC 2.0 request to an A2A endpoint.
 * @param {string} url
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {number} id
 * @returns {Promise<import('./types.d.ts').JsonRpcResponse<import('./types.d.ts').A2ATask>>}
 */
export async function postA2ARpc(url, method, params, id) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return /** @type {import('./types.d.ts').JsonRpcResponse<import('./types.d.ts').A2ATask>} */ (
    await res.json()
  );
}

/**
 * Run the full Agent-A <-> Agent-B A2A + sic-escrow settlement lifecycle on localhost.
 * @param {{
 *   amountUsdc?: string,
 *   promptText?: string,
 *   initialAgentABalanceUsdc?: string,
 *   onLog?: (step: string, payload: Record<string, unknown>) => void,
 * }} [options]
 * @returns {Promise<import('./types.d.ts').EscrowSettlementReport>}
 */
export async function runEndToEndSettlement(options = {}) {
  const amountUsdc = options.amountUsdc ?? '25.000000';
  const promptText =
    options.promptText ??
    'Audit sic-escrow A2A + MCP bridge invariants and return machine-verifiable JSON report.';
  const initialAgentABalanceUsdc = options.initialAgentABalanceUsdc ?? '100.000000';
  const log = options.onLog ?? (() => {});

  // 1. Verify mainnet read-only guardrail blocks state-changing write without SIC_MAINNET=true.
  const mainnetDefaultPolicy = createSecurityPolicy({ SIC_NETWORK: 'base', SIC_MAINNET: 'false' });
  let mainnetWriteBlockedVerified = false;
  try {
    assertToolAllowed(mainnetDefaultPolicy, 'sic_create_task');
  } catch (err) {
    if (err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'MAINNET_WRITE_BLOCKED') {
      mainnetWriteBlockedVerified = true;
    }
  }
  log('guardrail.mainnet_check', {
    network: mainnetDefaultPolicy.network,
    chainId: mainnetDefaultPolicy.chainId,
    mainnetWriteBlockedVerified,
  });

  // 2. Verify secret redaction never prints private keys.
  const fakeDemoSecret = '0xDEMO_NOT_REAL_PRIVATE_KEY_MATERIAL_999999';
  const redactedSample = redactSecrets(
    {
      agent: 'Agent-A',
      privateKey: fakeDemoSecret,
      note: `Header Bearer token_demo_abc123`,
    },
    [fakeDemoSecret]
  );
  const serializedSample = JSON.stringify(redactedSample);
  const secretRedactionVerified =
    !serializedSample.includes(fakeDemoSecret) && !serializedSample.includes('token_demo_abc123');
  log('guardrail.redaction_check', { secretRedactionVerified, sample: redactedSample });

  // 3. Spin up local Anvil-compatible mock escrow ledger (chainId 31337).
  const policy = createSecurityPolicy({ SIC_NETWORK: 'anvil-local', SIC_MAINNET: 'false' });
  const escrow = new LocalAnvilMockEscrowBackend({
    policy,
    escrowVaultAddress: PLACEHOLDER_ACCOUNTS.escrowVault,
    feeRecipientAddress: PLACEHOLDER_ACCOUNTS.protocolFee,
    initialBalancesUsdc: {
      [PLACEHOLDER_ACCOUNTS.agentA]: initialAgentABalanceUsdc,
      [PLACEHOLDER_ACCOUNTS.agentB]: '0.000000',
    },
  });

  const before = escrow.snapshot();
  const a2aServer = createWorkerA2AServer({
    workerAddress: PLACEHOLDER_ACCOUNTS.agentB,
    policy,
    escrow,
  });

  const baseUrl = await a2aServer.listenLocal();
  const agentCardUrl = `${baseUrl}/.well-known/agent-card.json`;

  try {
    // Step 1: Agent-A discovers Agent-B via Google A2A Agent Card.
    const cardRes = await fetch(agentCardUrl);
    const agentCard = /** @type {import('./types.d.ts').A2AAgentCard} */ (await cardRes.json());
    const rpcEndpoint = agentCard.supportedInterfaces[0].url;
    log('a2a.discover', {
      agentName: agentCard.name,
      protocolVersion: agentCard.protocolVersion,
      rpcEndpoint,
      escrowSchema: agentCard.extensions?.sicEscrow?.schema,
    });

    // Step 2: Agent-A requests quote via A2A JSON-RPC tasks/send.
    const quoteRpc = await postA2ARpc(
      rpcEndpoint,
      'tasks/send',
      {
        message: {
          role: 'user',
          parts: [
            { kind: 'text', text: promptText },
            { kind: 'data', data: { action: 'quote', budgetUsdc: amountUsdc } },
          ],
        },
      },
      1
    );
    if (quoteRpc.error || !quoteRpc.result) {
      throw new Error(`Quote failed: ${quoteRpc.error?.message ?? 'missing result'}`);
    }
    const quotedTask = quoteRpc.result;
    const quoteData = /** @type {Record<string, unknown>} */ (
      quotedTask.statusMessage.parts.find((p) => p.kind === 'data')?.data ?? {}
    );
    log('a2a.quote', {
      a2aTaskId: quotedTask.id,
      state: quotedTask.state,
      quotedAmountUsdc: quoteData.amountUsdc,
      specHash: quoteData.specHash,
    });

    // Step 3: Agent-A locks Mock USDC in escrow via sic_create_task.
    const createReceipt = await escrow.callTool('sic_create_task', {
      poster: PLACEHOLDER_ACCOUNTS.agentA,
      worker: String(quoteData.workerAddress),
      a2aTaskId: quotedTask.id,
      amountUsdc: String(quoteData.amountUsdc),
      specHash: String(quoteData.specHash),
    });
    const createdTask = /** @type {Record<string, unknown>} */ (createReceipt.task);
    const escrowTaskId = String(createdTask.taskId);
    const afterLock = escrow.snapshot();
    log('escrow.locked', {
      escrowTaskId,
      txHash: createReceipt.txHash,
      amountUsdc: createdTask.amountUsdc,
      vaultBalanceUsdc: formatMicroToUsdc(afterLock.balancesMicroUsdc[PLACEHOLDER_ACCOUNTS.escrowVault] ?? 0n),
    });

    // Step 4 & 5: Agent-A notifies Agent-B; Agent-B verifies escrow, accepts, executes, commits artifactHash.
    const deliverRpc = await postA2ARpc(
      rpcEndpoint,
      'tasks/send',
      {
        id: quotedTask.id,
        message: {
          role: 'user',
          parts: [
            { kind: 'text', text: `Escrow locked under ${escrowTaskId}. Proceed with execution.` },
            { kind: 'data', data: { action: 'escrow_locked', escrowTaskId } },
          ],
        },
      },
      2
    );
    if (deliverRpc.error || !deliverRpc.result) {
      throw new Error(`Delivery failed: ${deliverRpc.error?.message ?? 'missing result'}`);
    }
    const completedTask = deliverRpc.result;
    const artifact = completedTask.artifacts[0];
    const committedArtifactHash = String(artifact?.metadata?.artifactHash ?? '');
    const canonicalJson = String(artifact?.metadata?.canonicalJson ?? '');
    const recomputedHash = sha256Hex(canonicalJson);
    if (recomputedHash !== committedArtifactHash) {
      throw new Error('Artifact integrity check failed before release.');
    }
    log('a2a.delivered_and_committed', {
      a2aTaskId: completedTask.id,
      state: completedTask.state,
      artifactName: artifact.name,
      artifactHash: committedArtifactHash,
      recomputedMatches: recomputedHash === committedArtifactHash,
    });

    // Step 6: Agent-A verifies artifact hash and releases escrow via sic_accept (0.50% fee split).
    const releaseReceipt = await escrow.callTool('sic_accept', {
      taskId: escrowTaskId,
      poster: PLACEHOLDER_ACCOUNTS.agentA,
      verifiedArtifactHash: recomputedHash,
    });
    const afterSettle = escrow.snapshot();
    log('escrow.released', {
      escrowTaskId,
      txHash: releaseReceipt.txHash,
      workerPayoutUsdc: releaseReceipt.workerPayoutUsdc,
      protocolFeeUsdc: releaseReceipt.protocolFeeUsdc,
    });

    const sumAfter = Object.values(afterSettle.balancesMicroUsdc).reduce((acc, v) => acc + v, 0n);
    const supplyInvariantHolds = sumAfter === before.totalSupplyMicroUsdc;

    return {
      mode: 'in-process-anvil-mock',
      agentCardUrl,
      a2aTaskId: completedTask.id,
      escrowTaskId,
      network: policy.network,
      chainId: policy.chainId,
      amountUsdc: String(quoteData.amountUsdc),
      workerPayoutUsdc: String(releaseReceipt.workerPayoutUsdc),
      protocolFeeUsdc: String(releaseReceipt.protocolFeeUsdc),
      artifactHash: committedArtifactHash,
      before,
      afterLock,
      afterSettle,
      supplyInvariantHolds,
      mainnetWriteBlockedVerified,
      secretRedactionVerified,
    };
  } finally {
    await a2aServer.close();
  }
}
