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
	resourceName = regexp.MustCompile("^[a-z][a-z0-9_]{1,62}$")
	fieldKey     = regexp.MustCompile("^[a-z0-9_.:-]+$")
)

// An administrator is still subject to explicit sensitive field grants.
var adminPermissions = []string{
	"sys:schema:propose", "sys:schema:approve",
	"app:*:read", "app:*:create", "app:*:update", "app:*:delete", "app:*:export",
}

type Principal struct {
	UserID, WorkspaceID, Service, Scope string
	Roles, Permissions                  []string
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
			return p.Scope == "propose" && slices.Contains(p.Permissions, code)
		}
		if p.Scope != "catalog" || !strings.HasSuffix(code, ":read") {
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
		return p.Service == bff && p.Scope == "human"
	case *pb.ApproveAndApplyProposalRequest, *pb.RejectProposalRequest:
		return p.Service == bff && p.Allows("sys:schema:approve")
	case *pb.CreateRollbackProposalRequest:
		return p.Service == bff && validResource(r.Resource) && p.Allows("sys:schema:propose")
	case *pb.CreateProposalRequest:
		return p.Allows("sys:schema:propose")
	case *pb.GetProposalRequest:
		return p.Service == bff && (p.Allows("sys:schema:approve") || p.Allows("sys:schema:propose"))
	case *pb.ListResourcesRequest:
		return p.Service == bff || p.Scope == "catalog" // Registry filters each resource.
	case *pb.GetResourceSchemasRequest:
		return p.Allows("app:" + r.Resource + ":read")
	case *pb.ListRecordsRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":read")
	case *pb.CreateRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":create")
	case *pb.UpdateRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":update")
	case *pb.DeleteRecordRequest:
		return p.Service == bff && p.Allows("app:"+r.Resource+":delete")
	}
	return false
}
