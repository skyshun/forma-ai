import {
  ApproveProposalInput,
  ChangeProposalSchema,
  CreateProposalInput,
  RejectProposalInput,
  RollbackProposalInput,
} from '@forma-ai/schema';
import type { Context, Hono } from 'hono';
import { ProposalServiceService as proposals, type ProposalSummary } from './gen/forma/v1/core.js';
import { body, call, decodeJson, type Env, invalid, parse } from './http.js';

function idempotencyKey(c: Context<Env>) {
  const key = c.req.header('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) invalid('Idempotency-Key');
  return key;
}

async function withPath(c: Context<Env>, field: 'proposalId' | 'resource', value: string) {
  const input = await body(c);
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('body');
  if (Object.hasOwn(input, field)) invalid(field);
  return { ...input, [field]: value };
}

function preview({ proposal }: { proposal?: ProposalSummary }) {
  if (!proposal) throw new Error('Missing Core proposal');
  // Core returns the complete human review card, including SQL and all three diffs.
  return { proposal: ChangeProposalSchema.parse(decodeJson(proposal.proposalJson)) };
}

export function registerProposals(app: Hono<Env>) {
  app.post('/api/proposals', async (c) => {
    const key = idempotencyKey(c);
    const input = parse(CreateProposalInput, await body(c));
    const response = await call(c, proposals.createProposal, {
      idempotencyKey: key,
      proposalJson: Buffer.from(JSON.stringify(input)),
    });
    return c.json(preview(response));
  });

  app.get('/api/proposals/:id', async (c) => {
    const proposalId = parse(ApproveProposalInput.shape.proposalId, c.req.param('id'));
    return c.json(preview(await call(c, proposals.getProposal, { proposalId })));
  });

  app.post('/api/proposals/:id/approve', async (c) => {
    const input = parse(ApproveProposalInput, await withPath(c, 'proposalId', c.req.param('id')));
    const { result } = await call(c, proposals.approveAndApplyProposal, input);
    if (!result) throw new Error('Missing Core revision');
    return c.json({ result });
  });

  app.post('/api/proposals/:id/reject', async (c) => {
    const input = parse(RejectProposalInput, await withPath(c, 'proposalId', c.req.param('id')));
    if (!input.reason.trim()) invalid('reason');
    return c.json(preview(await call(c, proposals.rejectProposal, input)));
  });

  app.post('/api/resources/:resource/rollback-proposals', async (c) => {
    const key = idempotencyKey(c);
    const input = parse(RollbackProposalInput, await withPath(c, 'resource', c.req.param('resource')));
    const response = await call(c, proposals.createRollbackProposal, { ...input, idempotencyKey: key });
    return c.json(preview(response));
  });
}
