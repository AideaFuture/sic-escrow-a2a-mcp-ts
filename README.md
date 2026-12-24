# sic-escrow-a2a-mcp-ts

A **Google A2A (Agent2Agent Protocol) + TypeScript-typed MCP bridge** for autonomous multi-agent USDC task escrow settlement built for [`sic-escrow`](https://siccfo.github.io/sic-escrow/) and `npx -y sic-escrow-mcp`.

> **Honest Scope Note:** This package runs **100% offline with zero external dependencies** using an in-process Anvil-compatible Mock USDC ledger (and automatically probes `http://127.0.0.1:8545` for local Foundry Anvil). It does **not** touch Base mainnet funds, deploy live contracts, or store real private keys.

## Why Google A2A + MCP?

- **MCP (`npx -y sic-escrow-mcp`)** connects an individual agent *downward* to escrow tools (`sic_create_task`, `sic_accept_task`, `sic_submit_work`, `sic_accept`, `sic_finalize`, `sic_refund`).
- **Google A2A (Agent2Agent Protocol)** connects independent agents *horizontally* across process and vendor boundaries (`/.well-known/agent-card.json` discovery + JSON-RPC 2.0 `tasks/send`, `tasks/get`, `tasks/cancel`).
- Together, **Agent-A (Poster/Buyer)** and **Agent-B (Worker/Executor)** can discover each other, negotiate a fixed USDC quote, lock escrow, commit a SHA-256 deliverable hash, verify the artifact, and settle payout atomically with **0.50% fee only on payout** and **0.00% fee on refund**.

## Architecture

```mermaid
sequenceDiagram
    participant A as Agent-A (Poster)
    participant B as Agent-B (A2A Worker)
    participant G as SecurityGuard
    participant E as sic-escrow-mcp / Anvil Mock

    A->>B: GET /.well-known/agent-card.json
    B-->>A: AgentCard (JSONRPC + sic-escrow/v1 extension)
    A->>B: POST /a2a tasks/send (action: "quote", 25 USDC)
    B-->>A: state: "input-required" (quote + specHash)
    A->>G: Assert !mainnet write (unless SIC_MAINNET=true) & caps
    G->>E: sic_create_task (locks 25.000000 USDC)
    A->>B: POST /a2a tasks/send (action: "escrow_locked", taskId)
    B->>E: sic_get_task -> verify OPEN, worker, amount
    B->>E: sic_accept_task
    B->>B: Execute work & compute SHA-256 artifactHash
    B->>E: sic_submit_work (commits artifactHash)
    B-->>A: state: "completed" (Artifact + metadata)
    A->>A: Recompute SHA-256 & match commitment
    A->>E: sic_accept (24.875000 -> Agent-B, 0.125000 -> 0.50% fee)
```

## Quickstart (Zero Dependencies)

Requires **Node.js >= 20** (tested on Node v26.15.0). No `npm install` needed to run the test suite or end-to-end simulation.

```bash
# Run full unit + integration + invariant test suite
node --test

# Run single-command Agent-A <-> Agent-B A2A + Mock USDC ledger diff demo
node demo_anvil_sim.mjs
```

Optional TypeScript type checking (checks all `.mjs` files via `// @ts-check` + `src/types.d.ts`):

```bash
npm run typecheck
```

## Connecting Upstream `sic-escrow-mcp`

This repository integrates with the official documentation at [`https://siccfo.github.io/sic-escrow/`](https://siccfo.github.io/sic-escrow/) and the MCP package invoked via:

```bash
npx -y sic-escrow-mcp
```

Use `StdioMcpEscrowClient` (`src/mcp-escrow-adapter.mjs`) to wrap your stdio MCP transport so every outbound tool call passes `SecurityGuard` checks *before* reaching the live server. Tool names are centralized in `DEFAULT_TOOL_MAP` so any upstream rename only requires updating one mapping object.

## Safety Defaults & Guardrails

| Guardrail | Behavior |
|---|---|
| **Read-Only Mainnet Default** | On Base Mainnet (`chainId: 8453`), all write tools (`sic_create_task`, `sic_accept_task`, `sic_submit_work`, `sic_accept`, `sic_finalize`, `sic_refund`) throw `MAINNET_WRITE_BLOCKED` unless `SIC_MAINNET=true` is explicitly set. Read-only calls (`sic_list_tasks`, `sic_get_task`, `sic_get_balance`) remain allowed. |
| **Hard Risk Caps** | Mirrors `sic-escrow` limits: max **100.000000 USDC** per task and **1,000.000000 USDC** cumulative volume. Config cannot raise caps above protocol maximums. |
| **Exact Fee & Supply Accounting** | All balances use integer `BigInt` micro-USDC (6 decimals). Protocol fee is **50 bps (0.50%)** on worker payout only; refunds incur **0.000000 USDC**. Every transition asserts `sum(balances) === totalSupply`. |
| **Artifact Hash Verification** | `sic_accept` refuses release if the delivered artifact SHA-256 digest differs from the committed `artifactHash`. |
| **Secret Redaction** | `redactSecrets()` scrubs sensitive keys (`privateKey`, `mnemonic`, `secret`, `password`, `apiKey`), `Bearer` tokens, and configured env secrets before logging. `.env.example` contains placeholder keys only. |
| **Loopback-Only Anvil Probe** | `probeLocalAnvil()` strictly refuses non-loopback RPC hosts during offline simulation. |

## Project Structure

```text
sic-escrow-a2a-mcp-ts/
├── package.json
├── tsconfig.json
├── .env.example              # Placeholder config only (SIC_MAINNET=false)
├── LICENSE                   # MIT
├── demo_anvil_sim.mjs        # Single-command A2A + Mock USDC ledger diff demo
├── PROPOSAL_ISSUE_111.md     # Ready-to-paste comment for siccfo/sic-escrow#111
├── src/
│   ├── index.mjs             # Public exports
│   ├── types.d.ts            # TypeScript definitions for A2A v1.0 & sic-escrow
│   ├── security-guard.mjs    # Read-only mainnet guard, caps, fee math, redaction
│   ├── anvil-rpc-probe.mjs   # Loopback-only Anvil (31337) probe
│   ├── mcp-escrow-adapter.mjs# LocalAnvilMockEscrowBackend + StdioMcpEscrowClient
│   ├── a2a-server.mjs        # A2A AgentCard + JSON-RPC 2.0 HTTP server (Agent-B)
│   └── agent-runner.mjs      # End-to-end Agent-A <-> Agent-B settlement runner
└── test/
    └── escrow-a2a.test.mjs   # node --test verification suite
```

## License

MIT
