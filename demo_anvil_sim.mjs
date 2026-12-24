// @ts-check

import { probeLocalAnvil } from './src/anvil-rpc-probe.mjs';
import { PLACEHOLDER_ACCOUNTS, runEndToEndSettlement } from './src/agent-runner.mjs';
import { formatMicroToUsdc, redactSecrets } from './src/security-guard.mjs';

async function main() {
  const anvilRpcUrl = process.env.ANVIL_RPC_URL ?? 'http://127.0.0.1:8545';
  const anvilProbe = await probeLocalAnvil(anvilRpcUrl);

  console.log('========================================================================');
  console.log(' sic-escrow-a2a-mcp-ts | Google A2A + MCP Multi-Agent Escrow Simulation ');
  console.log(' Docs: https://siccfo.github.io/sic-escrow/ | MCP: npx -y sic-escrow-mcp');
  console.log('========================================================================');
  console.log(
    `[ENV] Local Anvil RPC (${anvilRpcUrl}): ${
      anvilProbe.available
        ? `ONLINE (chainId ${anvilProbe.chainId}) — running deterministic ledger mirror`
        : `OFFLINE (${anvilProbe.reason}) — using in-process Anvil-compatible Mock USDC ledger`
    }`
  );
  console.log('[ENV] Keys: placeholder-only addresses (0x...aa01 / 0x...bb02 / 0x...ff03)');
  console.log('[ENV] Mainnet safety: default READ-ONLY unless SIC_MAINNET=true\n');

  const report = await runEndToEndSettlement({
    amountUsdc: '25.000000',
    initialAgentABalanceUsdc: '100.000000',
    onLog(step, payload) {
      console.log(`[STEP] ${step}`);
      console.log(`       ${JSON.stringify(redactSecrets(payload))}`);
    },
  });

  const accounts = [
    ['Agent-A (Poster/Buyer)', PLACEHOLDER_ACCOUNTS.agentA],
    ['Agent-B (Worker/Seller)', PLACEHOLDER_ACCOUNTS.agentB],
    ['Escrow Vault (Contract)', PLACEHOLDER_ACCOUNTS.escrowVault],
    ['Protocol Fee (0.50%)', PLACEHOLDER_ACCOUNTS.protocolFee],
  ];

  console.log('\n-------------------- LEDGER DIFF VERIFICATION (USDC) -------------------');
  console.log('Account                    | Before       | After Lock   | After Settle | Delta');
  console.log('---------------------------+--------------+--------------+--------------+--------------');

  let totalBefore = 0n;
  let totalAfter = 0n;
  for (const [label, addr] of accounts) {
    const b = report.before.balancesMicroUsdc[addr] ?? 0n;
    const l = report.afterLock.balancesMicroUsdc[addr] ?? 0n;
    const s = report.afterSettle.balancesMicroUsdc[addr] ?? 0n;
    const d = s - b;
    totalBefore += b;
    totalAfter += s;
    console.log(
      `${label.padEnd(26)} | ${formatMicroToUsdc(b).padStart(12)} | ${formatMicroToUsdc(l).padStart(12)} | ${formatMicroToUsdc(s).padStart(12)} | ${(d >= 0n ? '+' : '') + formatMicroToUsdc(d)}`
    );
  }
  console.log('---------------------------+--------------+--------------+--------------+--------------');
  const deltaTotal = totalAfter - totalBefore;
  console.log(
    `${'TOTAL SUPPLY CHECK'.padEnd(26)} | ${formatMicroToUsdc(totalBefore).padStart(12)} | ${formatMicroToUsdc(report.afterLock.totalSupplyMicroUsdc).padStart(12)} | ${formatMicroToUsdc(totalAfter).padStart(12)} | ${(deltaTotal >= 0n ? '+' : '') + formatMicroToUsdc(deltaTotal)}`
  );

  console.log('\n------------------------------ AUDIT SUMMARY ---------------------------');
  console.log(`A2A Task ID                 : ${report.a2aTaskId}`);
  console.log(`Escrow Task ID              : ${report.escrowTaskId}`);
  console.log(`Committed Artifact SHA-256  : ${report.artifactHash}`);
  console.log(`Escrowed Amount             : ${report.amountUsdc} USDC`);
  console.log(`Worker Payout (99.50%)      : ${report.workerPayoutUsdc} USDC`);
  console.log(`Protocol Fee (0.50%)        : ${report.protocolFeeUsdc} USDC`);
  console.log(`Supply Invariant Holds      : ${report.supplyInvariantHolds ? 'PASS' : 'FAIL'}`);
  console.log(`Mainnet Write Blocked (def) : ${report.mainnetWriteBlockedVerified ? 'PASS' : 'FAIL'}`);
  console.log(`Secret Redaction Verified   : ${report.secretRedactionVerified ? 'PASS' : 'FAIL'}`);

  if (
    !report.supplyInvariantHolds ||
    !report.mainnetWriteBlockedVerified ||
    !report.secretRedactionVerified ||
    deltaTotal !== 0n
  ) {
    process.exitCode = 1;
    console.error('\n[RESULT] FAIL — One or more invariants did not hold.');
    return;
  }
  console.log('\n[RESULT] PASS — Complete A2A + MCP escrow lifecycle verified with zero drift.');
}

main().catch((err) => {
  console.error('[FATAL]', redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
