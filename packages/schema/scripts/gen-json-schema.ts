import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  ActionSchema,
  AdminRoleMutationInput,
  AdminUserMutationInput,
  AiCapabilityDeclarationSchema,
  ApproveProposalInput,
  ChangeProposalSchema,
  CopilotRetentionPolicySchema,
  CopilotThreadSchema,
  CopilotTurnSchema,
  CreateProposalInput,
  DataSchema,
  LoginInput,
  MigrationPreflightReportSchema,
  RejectProposalInput,
  ReplaceRolePoliciesInput,
  RollbackProposalInput,
  UpdateCopilotThreadInput,
  ViewSchema,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = process.env.FORMA_SCHEMA_OUT ?? resolve(__dirname, '../../../contracts/json-schema');
mkdirSync(outDir, { recursive: true });

const targets = [
  { name: 'create-proposal-input', title: 'CreateProposalInput', schema: CreateProposalInput },
  { name: 'approve-proposal-input', title: 'ApproveProposalInput', schema: ApproveProposalInput },
  { name: 'reject-proposal-input', title: 'RejectProposalInput', schema: RejectProposalInput },
  { name: 'rollback-proposal-input', title: 'RollbackProposalInput', schema: RollbackProposalInput },
  { name: 'login-input', title: 'LoginInput', schema: LoginInput },
  { name: 'data-schema', title: 'FormaDataSchema', schema: DataSchema },
  { name: 'view-schema', title: 'FormaViewSchema', schema: ViewSchema },
  { name: 'action-schema', title: 'FormaActionSchema', schema: ActionSchema },
  { name: 'change-proposal', title: 'FormaChangeProposal', schema: ChangeProposalSchema },
  { name: 'admin-user-input', title: 'AdminUserMutationInput', schema: AdminUserMutationInput },
  { name: 'admin-role-input', title: 'AdminRoleMutationInput', schema: AdminRoleMutationInput },
  { name: 'admin-policy-input', title: 'ReplaceRolePoliciesInput', schema: ReplaceRolePoliciesInput },
  { name: 'ai-capability-declaration', title: 'AiCapabilityDeclaration', schema: AiCapabilityDeclarationSchema },
  { name: 'migration-preflight-report', title: 'MigrationPreflightReport', schema: MigrationPreflightReportSchema },
  { name: 'copilot-thread', title: 'CopilotThread', schema: CopilotThreadSchema },
  { name: 'copilot-turn', title: 'CopilotTurn', schema: CopilotTurnSchema },
  { name: 'update-copilot-thread-input', title: 'UpdateCopilotThreadInput', schema: UpdateCopilotThreadInput },
  { name: 'copilot-retention-policy', title: 'CopilotRetentionPolicy', schema: CopilotRetentionPolicySchema },
] as const;

for (const target of targets) {
  const jsonSchema = zodToJsonSchema(target.schema, {
    name: target.title,
    target: 'jsonSchema7',
    $refStrategy: 'none',
  });
  const filePath = resolve(outDir, `${target.name}.json`);
  writeFileSync(filePath, `${JSON.stringify(jsonSchema, null, 2)}\n`, 'utf8');
  console.log(`[contracts] generated ${filePath}`);
}
