// @ts-check

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LocalAnvilMockEscrowBackend,
  PLACEHOLDER_ACCOUNTS,
  StdioMcpEscrowClient,
  assertToolAllowed,
  computePayoutSplit,
  createSecurityPolicy,
  createWorkerA2AServer,
  formatMicroToUsdc,
  parseUsdcToMicro,
  postA2ARpc,
  redactSecrets,
  runEndToEndSettlement,
  sha256Hex,
} from '../src/index.mjs';

test('default policy blocks Base mainnet writes unless SIC_MAINNET=true', () => {
  const defaultPolicy = createSecurityPolicy({ SIC_NETWORK: 'base' });
  assert.equal(defaultPolicy.chainId, 8453);
  assert.equal(defaultPolicy.mainnetWritesEnabled, false);

  // Read-only tools stay permitted on mainnet.
  assert.doesNotThrow(() => assertToolAllowed(defaultPolicy, 'sic_list_tasks'));
  assert.doesNotThrow(() => assertToolAllowed(defaultPolicy, 'sic_get_task'));
  assert.doesNotThrow(() => assertToolAllowed(defaultPolicy, 'sic_get_balance'));

  // All write tools are refused without explicit opt-in.
  for (const tool of [
    'sic_create_task',
    'sic_accept_task',
    'sic_submit_work',
    'sic_accept',
    'sic_finalize',
    'sic_refund',
  ]) {
    assert.throws(
      () => assertToolAllowed(defaultPolicy, tool),
      (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'MAINNET_WRITE_BLOCKED'
    );
  }

  // Explicit opt-in permits writes while still enforcing unrecognized tool blocking.
  const optInPolicy = createSecurityPolicy({ SIC_NETWORK: 'base', SIC_MAINNET: 'true' });
  assert.doesNotThrow(() => assertToolAllowed(optInPolicy, 'sic_create_task'));
  assert.throws(
    () => assertToolAllowed(optInPolicy, 'sic_withdraw_everything'),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'UNKNOWN_MCP_TOOL'
  );
});

test('secret redaction scrubs private keys, mnemonics, and bearer tokens', () => {
  const fakeKey = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const input = {
    privateKey: fakeKey,
    nested: {
      mnemonic: 'word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12',
      header: 'Authorization: Bearer secret_jwt_token_12345',
      rawNote: `leaked PRIVATE_KEY=${fakeKey}`,
    },
    artifactHash: sha256Hex('deliverable-payload'),
  };
  const sanitized = redactSecrets(input, [fakeKey]);
  const text = JSON.stringify(sanitized);

  assert.equal(text.includes(fakeKey), false);
  assert.equal(text.includes('word1 word2'), false);
  assert.equal(text.includes('secret_jwt_token_12345'), false);
  assert.equal(sanitized.privateKey, '[REDACTED]');
  // Non-sensitive SHA-256 artifact commitment hash remains intact.
  assert.equal(sanitized.artifactHash, input.artifactHash);
});

test('payout fee math matches 0.50% (50 bps) with exact micro-USDC BigInt precision', () => {
  const gross = parseUsdcToMicro('25.000000');
  const { feeMicroUsdc, workerPayoutMicroUsdc } = computePayoutSplit(gross);
  assert.equal(formatMicroToUsdc(feeMicroUsdc), '0.125000');
  assert.equal(formatMicroToUsdc(workerPayoutMicroUsdc), '24.875000');
  assert.equal(feeMicroUsdc + workerPayoutMicroUsdc, gross);
});

test('enforces 100 USDC/task and 1,000 USDC cumulative hard caps', async () => {
  const policy = createSecurityPolicy({ SIC_NETWORK: 'anvil-local' });
  const escrow = new LocalAnvilMockEscrowBackend({
    policy,
    escrowVaultAddress: PLACEHOLDER_ACCOUNTS.escrowVault,
    feeRecipientAddress: PLACEHOLDER_ACCOUNTS.protocolFee,
    initialBalancesUsdc: {
      [PLACEHOLDER_ACCOUNTS.agentA]: '1500.000000',
      [PLACEHOLDER_ACCOUNTS.agentB]: '0.000000',
    },
  });

  // Single task > 100 USDC rejected.
  await assert.rejects(
    () =>
      escrow.callTool('sic_create_task', {
        poster: PLACEHOLDER_ACCOUNTS.agentA,
        worker: PLACEHOLDER_ACCOUNTS.agentB,
        a2aTaskId: 'a2a-over',
        amountUsdc: '100.000001',
        specHash: sha256Hex('over-cap'),
      }),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'TASK_CAP_EXCEEDED'
  );

  // Create 10 tasks of 100 USDC = 1,000 USDC exact ceiling.
  for (let i = 0; i < 10; i += 1) {
    await escrow.callTool('sic_create_task', {
      poster: PLACEHOLDER_ACCOUNTS.agentA,
      worker: PLACEHOLDER_ACCOUNTS.agentB,
      a2aTaskId: `a2a-${i}`,
      amountUsdc: '100.000000',
      specHash: sha256Hex(`spec-${i}`),
    });
  }

  // 11th task pushes cumulative over 1,000 USDC and must fail.
  await assert.rejects(
    () =>
      escrow.callTool('sic_create_task', {
        poster: PLACEHOLDER_ACCOUNTS.agentA,
        worker: PLACEHOLDER_ACCOUNTS.agentB,
        a2aTaskId: 'a2a-10',
        amountUsdc: '0.000001',
        specHash: sha256Hex('spec-10'),
      }),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'TOTAL_CAP_EXCEEDED'
  );

  // Policy config cannot raise caps above protocol maximums.
  assert.throws(
    () => createSecurityPolicy({ SIC_MAX_TASK_USDC: '150' }),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'CAP_EXCEEDS_PROTOCOL_LIMIT'
  );
});

test('full A2A + MCP escrow lifecycle conserves total USDC supply', async () => {
  const report = await runEndToEndSettlement({
    amountUsdc: '25.000000',
    initialAgentABalanceUsdc: '100.000000',
  });

  assert.equal(report.mainnetWriteBlockedVerified, true);
  assert.equal(report.secretRedactionVerified, true);
  assert.equal(report.supplyInvariantHolds, true);
  assert.equal(report.workerPayoutUsdc, '24.875000');
  assert.equal(report.protocolFeeUsdc, '0.125000');
  assert.equal(
    formatMicroToUsdc(report.afterSettle.balancesMicroUsdc[PLACEHOLDER_ACCOUNTS.agentA]),
    '75.000000'
  );
  assert.equal(
    formatMicroToUsdc(report.afterSettle.balancesMicroUsdc[PLACEHOLDER_ACCOUNTS.agentB]),
    '24.875000'
  );
  assert.equal(
    formatMicroToUsdc(report.afterSettle.balancesMicroUsdc[PLACEHOLDER_ACCOUNTS.escrowVault]),
    '0.000000'
  );
  assert.equal(
    formatMicroToUsdc(report.afterSettle.balancesMicroUsdc[PLACEHOLDER_ACCOUNTS.protocolFee]),
    '0.125000'
  );
});

test('rejects tampered artifact hash and supports 0%-fee refund & timeout sic_finalize', async () => {
  const policy = createSecurityPolicy({ SIC_NETWORK: 'anvil-local' });
  const escrow = new LocalAnvilMockEscrowBackend({
    policy,
    escrowVaultAddress: PLACEHOLDER_ACCOUNTS.escrowVault,
    feeRecipientAddress: PLACEHOLDER_ACCOUNTS.protocolFee,
    initialBalancesUsdc: {
      [PLACEHOLDER_ACCOUNTS.agentA]: '80.000000',
      [PLACEHOLDER_ACCOUNTS.agentB]: '0.000000',
    },
  });

  // Refund path: 0% fee charged.
  const t1 = await escrow.callTool('sic_create_task', {
    poster: PLACEHOLDER_ACCOUNTS.agentA,
    worker: PLACEHOLDER_ACCOUNTS.agentB,
    a2aTaskId: 'a2a-refund',
    amountUsdc: '30.000000',
    specHash: sha256Hex('refund-spec'),
  });
  const t1Id = String(/** @type {Record<string, unknown>} */ (t1.task).taskId);
  const refundRes = await escrow.callTool('sic_refund', {
    taskId: t1Id,
    poster: PLACEHOLDER_ACCOUNTS.agentA,
  });
  assert.equal(refundRes.feeUsdc, '0.000000');
  assert.equal(refundRes.refundedUsdc, '30.000000');
  assert.equal(formatMicroToUsdc(escrow.getBalanceRaw(PLACEHOLDER_ACCOUNTS.agentA)), '80.000000');

  // Hash mismatch + review window finalize path.
  const t2 = await escrow.callTool('sic_create_task', {
    poster: PLACEHOLDER_ACCOUNTS.agentA,
    worker: PLACEHOLDER_ACCOUNTS.agentB,
    a2aTaskId: 'a2a-finalize',
    amountUsdc: '20.000000',
    specHash: sha256Hex('finalize-spec'),
  });
  const t2Id = String(/** @type {Record<string, unknown>} */ (t2.task).taskId);
  await escrow.callTool('sic_accept_task', { taskId: t2Id, worker: PLACEHOLDER_ACCOUNTS.agentB });
  const goodHash = sha256Hex('authentic-deliverable');
  await escrow.callTool('sic_submit_work', {
    taskId: t2Id,
    worker: PLACEHOLDER_ACCOUNTS.agentB,
    artifactHash: goodHash,
  });

  await assert.rejects(
    () =>
      escrow.callTool('sic_accept', {
        taskId: t2Id,
        poster: PLACEHOLDER_ACCOUNTS.agentA,
        verifiedArtifactHash: sha256Hex('tampered-deliverable'),
      }),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'ARTIFACT_HASH_MISMATCH'
  );

  // Cannot finalize before 3-day review window expires.
  await assert.rejects(
    () => escrow.callTool('sic_finalize', { taskId: t2Id }),
    (err) => err instanceof Error && /** @type {{ code?: string }} */ (err).code === 'REVIEW_WINDOW_ACTIVE'
  );

  // Advance clock by 3 days -> permissionless finalize succeeds with 0.50% fee.
  escrow.advanceTime(policy.reviewWindowSeconds);
  const fin = await escrow.callTool('sic_finalize', { taskId: t2Id });
  assert.equal(fin.workerPayoutUsdc, '19.900000');
  assert.equal(fin.protocolFeeUsdc, '0.100000');
  assert.equal(escrow.snapshot().totalSupplyMicroUsdc, parseUsdcToMicro('80.000000'));
});

test('A2A tasks/get, tasks/cancel, and StdioMcpEscrowClient guardrail forwarding work', async () => {
  const policy = createSecurityPolicy({ SIC_NETWORK: 'anvil-local' });
  const escrow = new LocalAnvilMockEscrowBackend({
    policy,
    escrowVaultAddress: PLACEHOLDER_ACCOUNTS.escrowVault,
    feeRecipientAddress: PLACEHOLDER_ACCOUNTS.protocolFee,
    initialBalancesUsdc: {
      [PLACEHOLDER_ACCOUNTS.agentA]: '50.000000',
      [PLACEHOLDER_ACCOUNTS.agentB]: '0.000000',
    },
  });
  const a2aServer = createWorkerA2AServer({
    workerAddress: PLACEHOLDER_ACCOUNTS.agentB,
    policy,
    escrow,
  });
  const baseUrl = await a2aServer.listenLocal();
  try {
    const quote = await postA2ARpc(
      `${baseUrl}/a2a`,
      'tasks/send',
      {
        message: {
          role: 'user',
          parts: [
            { kind: 'text', text: 'Cancelable draft quote' },
            { kind: 'data', data: { action: 'quote', budgetUsdc: '10.000000' } },
          ],
        },
      },
      10
    );
    assert.ok(quote.result);
    const fetched = await postA2ARpc(`${baseUrl}/a2a`, 'tasks/get', { id: quote.result.id }, 11);
    assert.equal(fetched.result?.state, 'input-required');

    const canceled = await postA2ARpc(`${baseUrl}/a2a`, 'tasks/cancel', { id: quote.result.id }, 12);
    assert.equal(canceled.result?.state, 'canceled');
  } finally {
    await a2aServer.close();
  }

  /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
  const calls = [];
  const mainnetGuardedClient = new StdioMcpEscrowClient({
    policy: createSecurityPolicy({ SIC_NETWORK: 'base', SIC_MAINNET: 'false' }),
    transport: async (method, params) => {
      calls.push({ method, params });
      return { ok: true };
    },
  });

  await assert.rejects(() =>
    mainnetGuardedClient.callTool('sic_create_task', { amountUsdc: '10.000000' })
  );
  assert.equal(calls.length, 0);

  await mainnetGuardedClient.callTool('sic_list_tasks', {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.name, 'sic_list_tasks');
});
