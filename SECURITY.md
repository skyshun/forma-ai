# Security Policy

## AI & Architecture Security Guardrails

Forma is designed with defense-in-depth guardrails specifically for AI-driven enterprise admin systems:

1. **No Autonomous Privilege Escalation**: AI agents and Copilot flows are strictly prohibited from creating, modifying, or escalating administrator or super-administrator permissions. Account and RBAC mutations are restricted to human-operated management workflows.
2. **Proposal-Only AI Execution**: AI orchestrators can only propose structured metadata (`Data` / `View` / `Action`). The Go Core Engine validates against JSON Schema Draft 7, performs isolated DDL dry-runs in `preview-postgres`, computes diffs and risks, and applies changes atomically only after explicit human approval (with optional dual-person approval).
3. **Least-Privilege Database Isolation**:
   - Schema migrations use dedicated admin credentials isolated from runtime services.
   - ChatBI and read-only queries execute strictly through a dedicated `forma_readonly` connection pool inside read-only transactions with hard timeout and row limits.
4. **Encrypted Model Credentials**: Third-party LLM API keys are encrypted at rest with a master key separated from the database, masked in UI responses, and scrubbed from logs and audit records.
5. **Plugin & Custom View Isolation**: Frontend custom views execute inside isolated-origin `iframe` sandboxes with strict CSP and constrained postMessage channels; backend plugins execute in isolated workers with outbound allowlists.

## Reporting a Vulnerability

If you discover a security vulnerability in Forma, please **do not** open a public GitHub Issue.

Instead, report it privately via:
- **GitHub Security Advisories** (preferred, if enabled on the repository), or
- **Email**: `1223469134@qq.com` with subject `[Security][Forma] <short summary>`.

Please include reproduction steps, affected component (`web`, `bff`, `core-engine`, `ai-orchestrator`, `helm`, or `contracts`), and potential impact. We aim to acknowledge reports within 72 hours.
