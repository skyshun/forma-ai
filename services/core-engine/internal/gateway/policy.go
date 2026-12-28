package gateway

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"time"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
)

var (
	resourceName    = regexp.MustCompile("^[a-z][a-z0-9_]{1,62}$")
	fieldKey        = regexp.MustCompile("^[a-z0-9_.:-]+$")
	actionIDPattern = regexp.MustCompile("^[a-z][a-z0-9_-]{1,50}$")
	sha256Pattern   = regexp.MustCompile("^[0-9a-f]{64}$")
)

// An administrator is still subject to explicit sensitive field grants.
var adminPermissions = []string{
	"sys:schema:propose", "sys:schema:approve",
	"app:*:read", "app:*:create", "app:*:update", "app:*:delete", "app:*:export",
}

type Principal struct {
	UserID, WorkspaceID, Service, Scope string
	Roles, Permissions                  []string
	RoleGrants                          []RoleGrant
	FieldPolicies                       []FieldPolicy
	RowPolicies                         []RowPolicy
	Export                              *ExportBinding
	version               int64
	expires               time.Time
	legacyResolveDisabled bool
}
type principalKey struct{}

func FromContext(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(principalKey{}).(Principal)
	return p, ok
}

// AuthVersion returns the user's current server-authoritative grant version.
func (p Principal) AuthVersion() int64 { return p.version }

// Expires returns the verified token expiration timestamp.
func (p Principal) Expires() time.Time { return p.expires }

// IsAIService reports whether the caller authenticated as an AI orchestrator service.
func (p Principal) IsAIService() bool { return isAIService(p.Service) }

// LegacyResolveDisabled reports whether plaintext credential resolution is revoked.
func (p Principal) LegacyResolveDisabled() bool { return p.legacyResolveDisabled }

func validResource(name string) bool {
	return resourceName.MatchString(name) && !strings.HasPrefix(name, "pg_") && !strings.HasPrefix(name, "sys_")
}

// ValidResource exposes safe published business resource identifier validation.
func ValidResource(name string) bool {
	return validResource(name)
}

func validDelegation(scope string) bool {
	return scope == "catalog" || scope == "propose" || scope == "route" || scope == "model_test" || scope == "generate" || scope == "query" || scope == "export"
}

// CanGenerate is checked against current grants, including after transactional refreshes.
func (p Principal) CanGenerate() bool {
	return p.IsAIService() && p.Scope == "generate" && slices.Contains(p.Permissions, "sys:schema:propose")
}

// CanQuery marks a dedicated read-only ChatBI delegation.
func (p Principal) CanQuery() bool {
	return p.IsAIService() && p.Scope == "query"
}

// CanExport marks a dedicated export delegation bound to one resource, action, revision, and filter digest.
func (p Principal) CanExport() bool {
	return p.IsAIService() && p.Scope == "export" && p.Export != nil
}

// AuthorizeExport checks that the request matches the bound export delegation and current grants.
func (p Principal) AuthorizeExport(req *pb.StreamExportRequest) bool {
	return req != nil && p.CanExport() &&
		req.Resource == p.Export.Resource &&
		req.ActionId == p.Export.ActionID &&
		req.ExpectedRevision == p.Export.Revision &&
		p.Allows("app:"+req.Resource+":export")
}

// MayAccessModel distinguishes human management from internal credential resolution.
// Routing, generation and read-only queries can resolve only the current default.
func (p Principal) MayAccessModel(req any) bool {
	canManageModel := slices.Contains(p.Roles, "admin") ||
		slices.Contains(p.Roles, "super_admin") ||
		slices.Contains(p.Permissions, "sys:model:manage")
	switch r := req.(type) {
	case *pb.ListModelsRequest, *pb.SaveModelRequest, *pb.DeleteModelRequest, *pb.SetDefaultModelRequest,
		*pb.GetModelRoutingPolicyRequest, *pb.SaveModelRoutingPolicyRequest:
		return p.Service == bff && p.Scope == "human" && canManageModel
	case *pb.ResolveModelRequest:
		// Go-path ai_gateway callers NEVER receive plaintext credentials.
		// Once CORE_DISABLE_LEGACY_MODEL_RESOLVE=1 is enabled, legacy "ai" is also revoked.
		if p.Service != ai || p.legacyResolveDisabled {
			return false
		}
		return ((p.Scope == "route" || p.CanGenerate() || p.CanQuery()) && r.Id == "") ||
			(p.Scope == "model_test" && canManageModel && r.Id != "")
	case *pb.ReportModelTestRequest:
		return p.IsAIService() && p.Scope == "model_test" && canManageModel
	}
	return false
}

// AuthorizeModelGateway enforces G06 boundaries for ModelGatewayService.
// Only authenticated AI services with a matching delegation scope may call
// inference or fixed-probe RPCs. Ordinary users cannot specify a model, and
// model_test delegations cannot submit arbitrary prompts.
func (p Principal) AuthorizeModelGateway(req any) bool {
	if !p.IsAIService() {
		return false
	}
	canManageModel := slices.Contains(p.Roles, "admin") ||
		slices.Contains(p.Roles, "super_admin") ||
		slices.Contains(p.Permissions, "sys:model:manage")
	switch r := req.(type) {
	case *pb.CompleteRequest:
		if r == nil {
			return false
		}
		return p.allowsModelTask(r.TaskType)
	case *pb.StreamCompleteRequest:
		if r == nil {
			return false
		}
		return p.allowsModelTask(r.TaskType)
	case *pb.ProbeModelRequest:
		return r != nil && p.Scope == "model_test" && canManageModel && r.ModelConfigId != ""
	}
	return false
}

func (p Principal) allowsModelTask(task pb.ModelTaskType) bool {
	switch task {
	case pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE:
		return p.Scope == "route"
	case pb.ModelTaskType_MODEL_TASK_TYPE_QUERY:
		return p.CanQuery()
	case pb.ModelTaskType_MODEL_TASK_TYPE_GENERATE:
		return p.CanGenerate()
	case pb.ModelTaskType_MODEL_TASK_TYPE_REPAIR:
		return p.CanQuery() || p.CanGenerate()
	default:
		return false
	}
}

// IsReservedRole reports whether code is a protected platform role that cannot be freely edited, deleted, or copied.
func IsReservedRole(code string) bool {
	return code == "super_admin" || code == "admin"
}

var systemPermissions = map[string]bool{
	"sys:super_admin:manage":  true,
	"sys:model:manage":        true,
	"sys:user:read":           true,
	"sys:user:write":          true,
	"sys:user:assign_role":    true,
	"sys:user:reset_password": true,
	"sys:role:read":           true,
	"sys:role:write":          true,
	"sys:policy:manage":       true,
	"sys:audit:read":          true,
	"sys:schema:propose":      true,
	"sys:schema:approve":      true,
}

func validGrant(code string) bool {
	if systemPermissions[code] {
		return true
	}
	if strings.HasPrefix(code, "field:") {
		key, verb, ok := splitField(code)
		return ok && fieldKey.MatchString(key) && (verb == "read" || verb == "write")
	}
	parts := strings.Split(code, ":")
	if len(parts) != 3 || parts[0] != "app" || !(parts[1] == "*" || validResource(parts[1])) {
		return false
	}
	switch parts[2] {
	case "read", "create", "update", "delete", "export", "ai_query":
		return true
	}
	return false
}

// ValidGrant exposes permission code whitelist validation for M5 services and contract tests.
func ValidGrant(code string) bool {
	return validGrant(code)
}

// IsAssignableCustomPermission rejects super_admin-only grants and cross-resource wildcards for ordinary/custom roles.
func IsAssignableCustomPermission(code string) bool {
	if !validGrant(code) {
		return false
	}
	if code == "sys:super_admin:manage" || strings.HasPrefix(code, "app:*:") {
		return false
	}
	return true
}

// MayAccessAdmin enforces M5 human-only boundaries on AdminService RPCs.
// ALL AI delegations are unconditionally denied regardless of scope or caller roles.
func (p Principal) MayAccessAdmin(req any) bool {
	if p.Service != bff || p.Scope != "human" {
		return false
	}
	switch r := req.(type) {
	case *pb.ListUsersRequest:
		return p.Allows("sys:user:read")
	case *pb.CreateUserRequest:
		if !p.Allows("sys:user:write") {
			return false
		}
		if len(r.RoleCodes) > 0 && !p.Allows("sys:user:assign_role") {
			return false
		}
		for _, code := range r.RoleCodes {
			if IsReservedRole(code) {
				return false
			}
		}
		return true
	case *pb.UpdateUserProfileRequest:
		return p.Allows("sys:user:write")
	case *pb.SetUserStatusRequest:
		if !p.Allows("sys:user:write") {
			return false
		}
		if r.UserId == p.UserID && r.Status == "disabled" {
			return false
		}
		return true
	case *pb.ResetUserPasswordRequest:
		return p.Allows("sys:user:reset_password")
	case *pb.AssignUserRolesRequest:
		if !p.Allows("sys:user:assign_role") || r.UserId == "" || r.UserId == p.UserID {
			return false
		}
		for _, code := range r.RoleCodes {
			if IsReservedRole(code) {
				return false
			}
		}
		return true
	case *pb.ChangePrivilegedRoleRequest:
		return slices.Contains(p.Roles, "super_admin") &&
			p.Allows("sys:super_admin:manage") &&
			r.TargetUserId != "" &&
			r.TargetUserId != p.UserID &&
			IsReservedRole(r.RoleCode)
	case *pb.VerifyReauthRequest:
		return p.Allows("sys:user:write") || p.Allows("sys:user:reset_password") || p.Allows("sys:super_admin:manage")
	case *pb.ListRolesRequest:
		return p.Allows("sys:role:read") || p.Allows("sys:policy:manage")
	case *pb.CreateRoleRequest:
		if !p.Allows("sys:role:write") || IsReservedRole(r.Code) {
			return false
		}
		for _, perm := range r.Permissions {
			if !IsAssignableCustomPermission(perm) {
				return false
			}
		}
		return true
	case *pb.UpdateRoleRequest:
		if !p.Allows("sys:role:write") {
			return false
		}
		for _, perm := range r.Permissions {
			if !IsAssignableCustomPermission(perm) {
				return false
			}
		}
		return true
	case *pb.DeleteRoleRequest:
		return p.Allows("sys:role:write")
	case *pb.GetRolePoliciesRequest:
		return p.Allows("sys:role:read") || p.Allows("sys:policy:manage")
	case *pb.ReplaceRolePoliciesRequest:
		return p.Allows("sys:policy:manage")
	case *pb.GetPermissionCatalogRequest:
		return p.Allows("sys:role:read") || p.Allows("sys:user:read") || p.Allows("sys:policy:manage")
	case *pb.PreviewEffectivePermissionsRequest:
		return p.Allows("sys:user:read") && (p.Allows("sys:role:read") || p.Allows("sys:policy:manage"))
	case *pb.ListAuditLogsRequest:
		return p.Allows("sys:audit:read")
	}
	return false
}

func splitField(code string) (string, string, bool) {
	body := strings.TrimPrefix(code, "field:")
	i := strings.LastIndexByte(body, ':')
	if i < 1 {
		return "", "", false
	}
	return body[:i], body[i+1:], true
}

func (p Principal) Allows(code string) bool {
	if !validGrant(code) {
		return false
	}
	if p.IsAIService() {
		if code == "sys:schema:propose" {
			return p.CanGenerate() || (p.Scope == "propose" && slices.Contains(p.Permissions, code))
		}
		if p.CanExport() {
			allowedTarget := code == "app:"+p.Export.Resource+":export" ||
				code == "app:"+p.Export.Resource+":read" ||
				(strings.HasPrefix(code, "field:") && strings.HasSuffix(code, ":read"))
			if !allowedTarget {
				return false
			}
		} else if (p.Scope != "catalog" && p.Scope != "route" && p.Scope != "query" && !p.CanGenerate()) ||
			(!strings.HasSuffix(code, ":read") && !strings.HasSuffix(code, ":ai_query")) {
			return false
		}
	} else if p.Service != bff || p.Scope != "human" {
		return false
	}
	if strings.HasPrefix(code, "app:") {
		parts := strings.Split(code, ":")
		if parts[1] == "*" {
			return false
		}
		if (parts[2] == "export" || parts[2] == "ai_query") && !p.Allows("app:"+parts[1]+":read") {
			return false
		}
		return slices.Contains(p.Permissions, code) || slices.Contains(p.Permissions, "app:*:"+parts[2])
	}
	return slices.Contains(p.Permissions, code)
}

// key must come from the trusted field definition, never a request parameter.
// Filtering, sorting, aggregation and export all require field read access.
func (p Principal) AllowsField(resource, operation, key string) bool {
	var verb string
	switch operation {
	case "filter", "sort", "aggregate", "read":
		operation = "read"
		verb = "read"
	case "export":
		verb = "read"
	case "create", "update":
		verb = "write"
	default:
		return false
	}
	return validResource(resource) && p.Allows("app:"+resource+":"+operation) &&
		(key == "" || p.Allows("field:"+key+":"+verb))
}

func (p Principal) authorize(req any) bool {
	if r, ok := req.(interface{ GetWorkspaceId() string }); ok && r.GetWorkspaceId() != "" && r.GetWorkspaceId() != workspace {
		return false
	}
	switch r := req.(type) {
	case *pb.VerifyTokenRequest:
		return p.Service == bff
	case *pb.CheckPermissionRequest:
		return p.Service == bff && (r.UserId == "" || r.UserId == p.UserID)
	case *pb.IssueDelegationRequest:
		if p.Service != bff || p.Scope != "human" || !validDelegation(r.Scope) {
			return false
		}
		if r.Scope == "export" {
			return validResource(r.Resource) && actionIDPattern.MatchString(r.ActionId) &&
				r.ExpectedRevision >= 1 && sha256Pattern.MatchString(r.FilterHash) &&
				p.Allows("app:"+r.Resource+":export")
		}
		if r.Resource != "" || r.ActionId != "" || r.ExpectedRevision != 0 || r.FilterHash != "" {
			return false
		}
		switch r.Scope {
		case "generate", "propose":
			return p.Allows("sys:schema:propose")
		case "model_test":
			return slices.Contains(p.Roles, "admin") || slices.Contains(p.Roles, "super_admin") || slices.Contains(p.Permissions, "sys:model:manage")
		}
		return true
	case *pb.GetSessionRequest:
		return (p.IsAIService() && (p.Scope == "route" || p.Scope == "query")) || p.CanGenerate()
	case *pb.CreateSessionRequest, *pb.AppendTurnRequest, *pb.CloseSessionRequest:
		return p.IsAIService() && p.Scope == "route"
	case *pb.ApproveAndApplyProposalRequest, *pb.RejectProposalRequest:
		return p.Service == bff && p.Allows("sys:schema:approve")
	case *pb.CreateRollbackProposalRequest:
		return p.Service == bff && validResource(r.Resource) && p.Allows("sys:schema:propose")
	case *pb.CreateProposalRequest:
		return p.Allows("sys:schema:propose")
	case *pb.GetProposalRequest:
		return p.Service == bff && (p.Allows("sys:schema:approve") || p.Allows("sys:schema:propose"))
	case *pb.ListResourcesRequest:
		return p.Service == bff || p.Scope == "catalog" || p.Scope == "route" || p.Scope == "query" || p.CanGenerate() // Registry filters each resource.
	case *pb.GetResourceSchemasRequest:
		return !p.CanExport() && p.Allows("app:"+r.Resource+":read")
	case *pb.ExecuteReadQueryRequest:
		return p.CanQuery() && validResource(r.Resource) && p.Allows("app:"+r.Resource+":read") && p.Allows("app:"+r.Resource+":ai_query")
	case *pb.StreamExportRequest:
		return p.AuthorizeExport(r)
	case *pb.ListRecordsRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":read")
	case *pb.CreateRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":create")
	case *pb.UpdateRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":update")
	case *pb.DeleteRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":delete")
	}
	if p.MayAccessCopilotThread(req) {
		return true
	}
	if p.MayAccessAdmin(req) {
		return true
	}
	if p.AuthorizeModelGateway(req) {
		return true
	}
	return p.MayAccessModel(req)
}

// MayAccessCopilotThread enforces M6 human-only, owner-scoped thread endpoints.
// AI delegation tokens can NEVER call CopilotThreadService RPCs.
func (p Principal) MayAccessCopilotThread(req any) bool {
	if p.Service != bff || p.Scope != "human" {
		return false
	}
	switch req.(type) {
	case *pb.ListCopilotThreadsRequest,
		*pb.GetCopilotThreadRequest,
		*pb.CreateCopilotThreadRequest,
		*pb.UpdateCopilotThreadRequest,
		*pb.DeleteCopilotThreadRequest,
		*pb.ClearCopilotThreadsRequest,
		*pb.ListCopilotTurnsRequest,
		*pb.BeginCopilotTurnRequest,
		*pb.CompleteCopilotTurnRequest,
		*pb.GetCopilotTurnRequest,
		*pb.BindCopilotSessionRequest,
		*pb.GetCopilotContextRequest,
		*pb.GetCopilotRetentionPolicyRequest:
		return true
	case *pb.RunCopilotCleanupRequest,
		*pb.UpdateCopilotRetentionPolicyRequest:
		return slices.Contains(p.Roles, "admin") || slices.Contains(p.Roles, "super_admin")
	default:
		return false
	}
}
