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
	version                             int64
	expires                             time.Time
}
type principalKey struct{}

func FromContext(ctx context.Context) (Principal, bool) {
	p, ok := ctx.Value(principalKey{}).(Principal)
	return p, ok
}

func validResource(name string) bool {
	return resourceName.MatchString(name) && !strings.HasPrefix(name, "pg_") && !strings.HasPrefix(name, "sys_")
}

func validDelegation(scope string) bool {
	return scope == "catalog" || scope == "propose" || scope == "route" || scope == "model_test" || scope == "generate" || scope == "query" || scope == "export"
}

// CanGenerate is checked against current grants, including after transactional refreshes.
func (p Principal) CanGenerate() bool {
	return p.Service == ai && p.Scope == "generate" && slices.Contains(p.Permissions, "sys:schema:propose")
}

// CanQuery marks a dedicated read-only ChatBI delegation.
func (p Principal) CanQuery() bool {
	return p.Service == ai && p.Scope == "query"
}

// CanExport marks a dedicated export delegation bound to one resource, action, revision, and filter digest.
func (p Principal) CanExport() bool {
	return p.Service == ai && p.Scope == "export" && p.Export != nil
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
	admin := slices.Contains(p.Roles, "admin")
	switch r := req.(type) {
	case *pb.ListModelsRequest, *pb.SaveModelRequest, *pb.DeleteModelRequest, *pb.SetDefaultModelRequest:
		return p.Service == bff && p.Scope == "human" && admin
	case *pb.ResolveModelRequest:
		return p.Service == ai && (((p.Scope == "route" || p.CanGenerate() || p.CanQuery()) && r.Id == "") ||
			(p.Scope == "model_test" && admin && r.Id != ""))
	case *pb.ReportModelTestRequest:
		return p.Service == ai && p.Scope == "model_test" && admin
	}
	return false
}

func validGrant(code string) bool {
	if code == "sys:schema:propose" || code == "sys:schema:approve" {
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
	case "read", "create", "update", "delete", "export":
		return true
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
	if p.Service == ai {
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
		} else if (p.Scope != "catalog" && p.Scope != "route" && p.Scope != "query" && !p.CanGenerate()) || !strings.HasSuffix(code, ":read") {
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
		if parts[2] == "export" && !p.Allows("app:"+parts[1]+":read") {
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
			return slices.Contains(p.Roles, "admin")
		}
		return true
	case *pb.GetSessionRequest:
		return (p.Service == ai && (p.Scope == "route" || p.Scope == "query")) || p.CanGenerate()
	case *pb.CreateSessionRequest, *pb.AppendTurnRequest, *pb.CloseSessionRequest:
		return p.Service == ai && p.Scope == "route"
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
		return p.CanQuery() && validResource(r.Resource) && p.Allows("app:"+r.Resource+":read")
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
	return p.MayAccessModel(req)
}
