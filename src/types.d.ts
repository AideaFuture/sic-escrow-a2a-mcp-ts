export type SicNetworkAlias =
  | 'anvil-local'
  | 'anvil'
  | 'hardhat'
  | 'localhost'
  | '31337'
  | 'base-sepolia'
  | '84532'
  | 'base'
  | 'base-mainnet'
  | '8453';

export type CanonicalNetwork = 'anvil-local' | 'base-sepolia' | 'base-mainnet';

export type EscrowToolName =
  | 'sic_list_tasks'
  | 'sic_get_task'
  | 'sic_get_balance'
  | 'sic_create_task'
  | 'sic_accept_task'
  | 'sic_submit_work'
  | 'sic_accept'
  | 'sic_finalize'
  | 'sic_refund';

export type EscrowTaskStatus =
  | 'OPEN'
  | 'ACCEPTED'
  | 'SUBMITTED'
  | 'RELEASED'
  | 'FINALIZED'
  | 'REFUNDED';

export interface SecurityPolicy {
  network: CanonicalNetwork;
  chainId: 31337 | 84532 | 8453;
  mainnetWritesEnabled: boolean;
  maxTaskMicroUsdc: bigint;
  maxTotalMicroUsdc: bigint;
  feeBps: 50;
  reviewWindowSeconds: number;
}

export interface EscrowTaskRecord {
  taskId: string;
  a2aTaskId: string;
  poster: string;
  worker: string;
  amountMicroUsdc: bigint;
  specHash: string;
  artifactHash: string | null;
  status: EscrowTaskStatus;
  createdAtSec: number;
  acceptedAtSec: number | null;
  submittedAtSec: number | null;
  settledAtSec: number | null;
  txHashes: string[];
  feePaidMicroUsdc: bigint;
  workerPaidMicroUsdc: bigint;
  refundedMicroUsdc: bigint;
}

export interface LedgerSnapshot {
  chainId: number;
  network: CanonicalNetwork;
  totalSupplyMicroUsdc: bigint;
  balancesMicroUsdc: Record<string, bigint>;
  cumulativeEscrowedMicroUsdc: bigint;
  timestampSec: number;
}

export interface A2AAgentInterface {
  url: string;
  protocolBinding: 'JSONRPC';
  protocolVersion: string;
}

export interface A2ASkill {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  inputModes?: string[];
  outputModes?: string[];
}

export interface A2AAgentCard {
  name: string;
  description: string;
  version: string;
  protocolVersion: string;
  supportedInterfaces: A2AAgentInterface[];
  capabilities: {
    streaming: boolean;
    pushNotifications: boolean;
    stateTransitionHistory: boolean;
  };
  defaultInputModes: string[];
  defaultOutputModes: string[];
  skills: A2ASkill[];
  extensions?: {
    sicEscrow?: {
      schema: 'sic-escrow/v1';
      network: CanonicalNetwork;
      chainId: number;
      workerAddress: string;
      currency: 'USDC';
      decimals: 6;
      maxTaskUsdc: string;
      protocolFeeBps: number;
      mcpPackage: string;
      docsUrl: string;
    };
  };
}

export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'canceled';

export type A2APart =
  | { kind: 'text'; text: string }
  | { kind: 'data'; data: Record<string, unknown> };

export interface A2AMessage {
  role: 'user' | 'agent';
  parts: A2APart[];
}

export interface A2AArtifact {
  artifactId: string;
  name: string;
  parts: A2APart[];
  metadata?: Record<string, unknown>;
}

export interface A2ATask {
  id: string;
  contextId: string;
  state: A2ATaskState;
  statusMessage: A2AMessage;
  history: A2AMessage[];
  artifacts: A2AArtifact[];
  metadata: Record<string, unknown>;
  updatedAt: string;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface EscrowSettlementReport {
  mode: 'in-process-anvil-mock' | 'live-anvil-rpc';
  agentCardUrl: string;
  a2aTaskId: string;
  escrowTaskId: string;
  network: CanonicalNetwork;
  chainId: number;
  amountUsdc: string;
  workerPayoutUsdc: string;
  protocolFeeUsdc: string;
  artifactHash: string;
  before: LedgerSnapshot;
  afterLock: LedgerSnapshot;
  afterSettle: LedgerSnapshot;
  supplyInvariantHolds: boolean;
  mainnetWriteBlockedVerified: boolean;
  secretRedactionVerified: boolean;
}
