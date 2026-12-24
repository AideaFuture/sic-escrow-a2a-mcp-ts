// @ts-check

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { sha256Hex } from './mcp-escrow-adapter.mjs';
import { formatMicroToUsdc, parseUsdcToMicro } from './security-guard.mjs';

/**
 * Build a Google A2A v1.0-compliant AgentCard advertising Agent-B's skills and sic-escrow extension.
 * @param {{
 *   baseUrl: string,
 *   workerAddress: string,
 *   policy: import('./types.d.ts').SecurityPolicy,
 * }} options
 * @returns {import('./types.d.ts').A2AAgentCard}
 */
export function buildWorkerAgentCard(options) {
  return {
    name: 'SIC Escrow Audit Worker (Agent-B)',
    description:
      'Autonomous TypeScript agent accepting USDC-escrowed technical review and invoice/data normalization tasks via Google A2A JSON-RPC + sic-escrow-mcp.',
    version: '0.1.0',
    protocolVersion: '1.0',
    supportedInterfaces: [
      {
        url: `${options.baseUrl}/a2a`,
        protocolBinding: 'JSONRPC',
        protocolVersion: '1.0',
      },
    ],
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: true,
    },
    defaultInputModes: ['text/plain', 'application/json'],
    defaultOutputModes: ['text/plain', 'application/json'],
    skills: [
      {
        id: 'escrow-spec-audit',
        name: 'Escrowed Spec & Artifact Verification',
        description:
          'Quotes a fixed USDC fee, waits for verified sic-escrow deposit lock, executes deterministic audit output, commits SHA-256 artifact hash on escrow, and delivers A2A Artifact.',
        tags: ['sic-escrow', 'usdc', 'base', 'mcp', 'a2a'],
        inputModes: ['text/plain', 'application/json'],
        outputModes: ['application/json'],
      },
    ],
    extensions: {
      sicEscrow: {
        schema: 'sic-escrow/v1',
        network: options.policy.network,
        chainId: options.policy.chainId,
        workerAddress: options.workerAddress,
        currency: 'USDC',
        decimals: 6,
        maxTaskUsdc: formatMicroToUsdc(options.policy.maxTaskMicroUsdc),
        protocolFeeBps: options.policy.feeBps,
        mcpPackage: 'npx -y sic-escrow-mcp',
        docsUrl: 'https://siccfo.github.io/sic-escrow/',
      },
    },
  };
}

/**
 * Create an in-process HTTP server exposing Agent-B's A2A Agent Card and JSON-RPC 2.0 endpoint.
 * @param {{
 *   workerAddress: string,
 *   policy: import('./types.d.ts').SecurityPolicy,
 *   escrow: import('./mcp-escrow-adapter.mjs').LocalAnvilMockEscrowBackend,
 *   executeWork?: (promptText: string, taskId: string) => { summary: string, body: Record<string, unknown> },
 * }} options
 */
export function createWorkerA2AServer(options) {
  /** @type {Map<string, import('./types.d.ts').A2ATask>} */
  const tasks = new Map();
  let baseUrl = 'http://127.0.0.1:0';

  const defaultExecuteWork = (/** @type {string} */ promptText, /** @type {string} */ taskId) => ({
    summary: `Completed deterministic security & schema audit for task ${taskId}.`,
    body: {
      schema: 'sic-escrow-deliverable/v1',
      a2aTaskId: taskId,
      promptDigest: sha256Hex(promptText),
      findings: [
        { id: 'SEC-001', status: 'PASS', note: 'Mainnet writes blocked unless SIC_MAINNET=true.' },
        { id: 'FEE-001', status: 'PASS', note: '0.50% fee applied only on payout, 0% on refund.' },
        { id: 'CAP-001', status: 'PASS', note: 'Task <= 100 USDC and cumulative <= 1,000 USDC enforced.' },
      ],
    },
  });

  const executeWork = options.executeWork ?? defaultExecuteWork;

  /**
   * @param {import('./types.d.ts').JsonRpcRequest} req
   * @returns {Promise<import('./types.d.ts').JsonRpcResponse>}
   */
  async function handleRpc(req) {
    if (!req || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: req?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' },
      };
    }

    const params = req.params ?? {};

    try {
      if (req.method === 'tasks/send' || req.method === 'message/send') {
        const message = /** @type {import('./types.d.ts').A2AMessage | undefined} */ (params.message);
        if (!message || !Array.isArray(message.parts)) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32602, message: 'params.message with parts array is required.' },
          };
        }

        const dataPart = message.parts.find((p) => p.kind === 'data');
        const textPart = message.parts.find((p) => p.kind === 'text');
        const action = String(dataPart?.data?.action ?? 'quote');
        const existingId = typeof params.id === 'string' ? params.id : undefined;

        if (action === 'quote') {
          const taskId = existingId ?? `a2a-${randomUUID().slice(0, 8)}`;
          const quotedUsdc = String(dataPart?.data?.budgetUsdc ?? '25.000000');
          const quotedMicro = parseUsdcToMicro(quotedUsdc);
          const promptText = textPart?.text ?? 'Escrowed agent deliverable';
          const specHash = sha256Hex(promptText);
          const nowIso = new Date().toISOString();

          const agentMsg = /** @type {import('./types.d.ts').A2AMessage} */ ({
            role: 'agent',
            parts: [
              {
                kind: 'text',
                text: `Quote ready: ${formatMicroToUsdc(quotedMicro)} USDC (0.50% sic-escrow fee deducted on payout). Please lock escrow and reply with action="escrow_locked".`,
              },
              {
                kind: 'data',
                data: {
                  schema: 'sic-escrow/v1',
                  phase: 'quote',
                  a2aTaskId: taskId,
                  workerAddress: options.workerAddress,
                  amountUsdc: formatMicroToUsdc(quotedMicro),
                  specHash,
                  protocolFeeBps: options.policy.feeBps,
                  chainId: options.policy.chainId,
                  network: options.policy.network,
                },
              },
            ],
          });

          /** @type {import('./types.d.ts').A2ATask} */
          const task = {
            id: taskId,
            contextId: String(params.contextId ?? `ctx-${taskId}`),
            state: 'input-required',
            statusMessage: agentMsg,
            history: [message, agentMsg],
            artifacts: [],
            metadata: {
              promptText,
              specHash,
              quotedUsdc: formatMicroToUsdc(quotedMicro),
            },
            updatedAt: nowIso,
          };
          tasks.set(taskId, task);
          return { jsonrpc: '2.0', id: req.id, result: task };
        }

        if (action === 'escrow_locked') {
          if (!existingId || !tasks.has(existingId)) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32001, message: `Unknown A2A task id "${existingId ?? ''}".` },
            };
          }
          const task = /** @type {import('./types.d.ts').A2ATask} */ (tasks.get(existingId));
          if (task.state === 'canceled') {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32002, message: `Task ${task.id} was canceled.` },
            };
          }

          const escrowTaskId = String(dataPart?.data?.escrowTaskId ?? '');
          const inspected = await options.escrow.callTool('sic_get_task', { taskId: escrowTaskId });
          const escrowTask = /** @type {Record<string, unknown>} */ (inspected.task);

          if (escrowTask.status !== 'OPEN') {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32003,
                message: `Escrow task ${escrowTaskId} must be OPEN before execution (found ${escrowTask.status}).`,
              },
            };
          }
          if (String(escrowTask.worker).toLowerCase() !== options.workerAddress.toLowerCase()) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32004, message: `Escrow worker address mismatch for ${escrowTaskId}.` },
            };
          }
          if (String(escrowTask.amountUsdc) !== String(task.metadata.quotedUsdc)) {
            return {
              jsonrpc: '2.0',
              id: req.id,
              error: {
                code: -32005,
                message: `Escrowed amount ${escrowTask.amountUsdc} USDC does not match quote ${task.metadata.quotedUsdc} USDC.`,
              },
            };
          }

          task.state = 'working';
          task.history.push(message);

          await options.escrow.callTool('sic_accept_task', {
            taskId: escrowTaskId,
            worker: options.workerAddress,
          });

          const deliverable = executeWork(String(task.metadata.promptText ?? ''), task.id);
          const canonicalJson = JSON.stringify(deliverable.body);
          const artifactHash = sha256Hex(canonicalJson);

          const submitReceipt = await options.escrow.callTool('sic_submit_work', {
            taskId: escrowTaskId,
            worker: options.workerAddress,
            artifactHash,
          });

          const artifact = /** @type {import('./types.d.ts').A2AArtifact} */ ({
            artifactId: `art-${task.id}`,
            name: 'sic-escrow-audit-report.json',
            parts: [
              { kind: 'text', text: deliverable.summary },
              { kind: 'data', data: deliverable.body },
            ],
            metadata: {
              escrowTaskId,
              artifactHash,
              canonicalJson,
              submitTxHash: submitReceipt.txHash,
            },
          });

          const doneMsg = /** @type {import('./types.d.ts').A2AMessage} */ ({
            role: 'agent',
            parts: [
              {
                kind: 'text',
                text: `Work completed and committed on escrow ${escrowTaskId} with hash ${artifactHash}. Ready for poster verification and sic_accept release.`,
              },
              {
                kind: 'data',
                data: {
                  schema: 'sic-escrow/v1',
                  phase: 'delivered',
                  escrowTaskId,
                  artifactHash,
                  submitTxHash: submitReceipt.txHash,
                },
              },
            ],
          });

          task.state = 'completed';
          task.statusMessage = doneMsg;
          task.history.push(doneMsg);
          task.artifacts = [artifact];
          task.metadata.escrowTaskId = escrowTaskId;
          task.metadata.artifactHash = artifactHash;
          task.updatedAt = new Date().toISOString();

          return { jsonrpc: '2.0', id: req.id, result: task };
        }

        return {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: `Unsupported sic-escrow action "${action}".` },
        };
      }

      if (req.method === 'tasks/get') {
        const taskId = String(params.id ?? '');
        const task = tasks.get(taskId);
        if (!task) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32001, message: `Task "${taskId}" not found.` },
          };
        }
        return { jsonrpc: '2.0', id: req.id, result: task };
      }

      if (req.method === 'tasks/cancel') {
        const taskId = String(params.id ?? '');
        const task = tasks.get(taskId);
        if (!task) {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32001, message: `Task "${taskId}" not found.` },
          };
        }
        if (task.state === 'completed') {
          return {
            jsonrpc: '2.0',
            id: req.id,
            error: { code: -32002, message: `Completed task "${taskId}" cannot be canceled.` },
          };
        }
        task.state = 'canceled';
        task.updatedAt = new Date().toISOString();
        task.statusMessage = {
          role: 'agent',
          parts: [{ kind: 'text', text: `Task ${taskId} canceled by client request.` }],
        };
        return { jsonrpc: '2.0', id: req.id, result: task };
      }

      return {
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: `Method "${req.method}" not found.` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : 'Internal A2A server error',
        },
      };
    }
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', baseUrl);

    if (
      req.method === 'GET' &&
      (reqUrl.pathname === '/.well-known/agent-card.json' || reqUrl.pathname === '/.well-known/agent.json')
    ) {
      const card = buildWorkerAgentCard({
        baseUrl,
        workerAddress: options.workerAddress,
        policy: options.policy,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(card, null, 2));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/a2a') {
      /** @type {Buffer[]} */
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON.' },
          })
        );
        return;
      }
      const rpcResponse = await handleRpc(payload);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(rpcResponse));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return {
    server,
    /**
     * @returns {Promise<string>}
     */
    async listenLocal() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind ephemeral localhost port for A2A server.');
      }
      baseUrl = `http://127.0.0.1:${addr.port}`;
      return baseUrl;
    },
    async close() {
      await new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve(undefined)))
      );
    },
  };
}
