package crud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
)

func (s *Server) CreateRecord(ctx context.Context, req *pb.CreateRecordRequest) (*pb.CreateRecordResponse, error) {
	id, record, err := s.write(ctx, req.Resource, "create", "", 0, req.PayloadJson)
	if err != nil {
		return nil, err
	}
	return &pb.CreateRecordResponse{RecordId: id, RecordJson: record}, nil
}

func (s *Server) UpdateRecord(ctx context.Context, req *pb.UpdateRecordRequest) (*pb.UpdateRecordResponse, error) {
	id, record, err := s.write(ctx, req.Resource, "update", req.RecordId, req.ExpectedRowVersion, req.PayloadJson)
	if err != nil {
		return nil, err
	}
	return &pb.UpdateRecordResponse{RecordId: id, RecordJson: record}, nil
}

func (s *Server) DeleteRecord(ctx context.Context, req *pb.DeleteRecordRequest) (*pb.DeleteRecordResponse, error) {
	_, _, err := s.write(ctx, req.Resource, "delete", req.RecordId, req.ExpectedRowVersion, nil)
	if err != nil {
		return nil, err
	}
	return &pb.DeleteRecordResponse{Deleted: true}, nil
}

func (s *Server) write(ctx context.Context, name, operation, id string, version int64, payload []byte) (string, []byte, error) {
	if operation != "create" && (version < 1 || id == "" || !utf8.ValidString(id) || strings.IndexByte(id, 0) >= 0) {
		return "", nil, badRequest
	}
	var input map[string]json.RawMessage
	if operation != "delete" && (!validJSON(payload, 33) || json.Unmarshal(payload, &input) != nil || input == nil || (operation == "update" && len(input) == 0)) {
		return "", nil, badRequest
	}
	var record []byte
	err := s.run(ctx, name, operation, func(tx pgx.Tx, r resource) error {
		query, args, err := r.statement(operation, id, version, input)
		if err != nil {
			return err
		}
		if operation == "delete" || r.projection == "" {
			// A write-only grant does not entitle the caller to a copy of the row.
			err = tx.QueryRow(ctx, query+" RETURNING id", args...).Scan(&id)
			record = []byte("{}")
		} else {
			query = "WITH changed AS (" + query + " RETURNING " + r.projection + ") SELECT id,row_to_json(changed.*) FROM changed"
			err = tx.QueryRow(ctx, query, args...).Scan(&id, &record)
		}
		if errors.Is(err, pgx.ErrNoRows) && operation != "create" {
			// Only report a version conflict if the record is active AND visible under row policies.
			probeWhere := "WHERE id=$1 AND deleted_at IS NULL"
			probeArgs := []any{id}
			rowWhere, rowArgs, rowErr := r.principal.RowFilterSQL(name, operation, "", r.active, len(probeArgs))
			if rowErr != nil {
				return rowErr
			}
			if rowWhere != "" {
				probeWhere += " AND " + rowWhere
				probeArgs = append(probeArgs, rowArgs...)
			}
			var active bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+r.table+" "+probeWhere+")", probeArgs...).Scan(&active); err != nil {
				return err
			}
			if active {
				return conflict
			}
		}
		if err != nil {
			return err
		}
		if operation == "update" {
			// Ensure an update did not move a row outside the caller's row policy scope.
			checkWhere, checkArgs, rowErr := r.principal.RowFilterSQL(name, operation, "", r.active, 1)
			if rowErr != nil {
				return rowErr
			}
			if checkWhere != "" {
				var inScope bool
				allArgs := append([]any{id}, checkArgs...)
				if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT FROM "+r.table+" WHERE id=$1 AND deleted_at IS NULL AND "+checkWhere+")", allArgs...).Scan(&inScope); err != nil {
					return err
				}
				if !inScope {
					return denied
				}
			}
		}
		return gateway.AuditRecord(ctx, tx, name, id)
	})
	return id, record, err
}

// Bind in schema order. Only declared, active business fields can contribute
// identifiers and only validated parameters can contribute values.
func (r resource) statement(operation, id string, version int64, input map[string]json.RawMessage) (string, []any, error) {
	var columns, params, sets []string
	var args []any
	written := make(map[string]any)
	name := r.schema.Data["resource"].(string)
	if operation == "delete" {
		sets = append(sets, "deleted_at=now()")
	} else {
		for _, item := range r.schema.Data["fields"].([]any) {
			field := item.(map[string]any)
			if field["systemManaged"] == true || field["deprecatedAt"] != nil {
				continue
			}
			key := field["name"].(string)
			raw, present := input[key]
			rules := field["validation"].(map[string]any)
			required := operation == "create" && rules["required"] == true && field["defaultValue"] == nil
			if !present && !required {
				continue
			}
			grant, _ := field["permissionKey"].(string)
			if !r.principal.AllowsFieldNamed(name, key, operation, grant) {
				return "", nil, denied
			}
			if !present {
				return "", nil, badRequest
			}
			param, value, err := bindValue(field, raw, len(args)+1, false)
			if err != nil {
				return "", nil, err
			}
			column := pgx.Identifier{key}.Sanitize()
			args = append(args, value)
			written[key] = value
			if operation == "create" {
				columns = append(columns, column)
				params = append(params, param)
			} else {
				sets = append(sets, column+"="+param)
			}
		}
		if len(input) != len(args) {
			return "", nil, badRequest
		}
	}
	if operation == "create" {
		ok, err := r.principal.RowMatchesRecord(name, "create", r.active, written)
		if err != nil {
			return "", nil, err
		}
		if !ok {
			return "", nil, denied
		}
		query := "INSERT INTO " + r.table
		if len(columns) == 0 {
			return query + " DEFAULT VALUES", nil, nil
		}
		return query + " (" + strings.Join(columns, ",") + ") VALUES (" + strings.Join(params, ",") + ")", args, nil
	}
	sets = append(sets, "row_version=row_version+1", "updated_at=now()")
	predicate := fmt.Sprintf(" WHERE id=$%d AND row_version=$%d AND deleted_at IS NULL", len(args)+1, len(args)+2)
	args = append(args, id, version)
	rowWhere, rowArgs, err := r.principal.RowFilterSQL(name, operation, "", r.active, len(args))
	if err != nil {
		return "", nil, err
	}
	if rowWhere != "" {
		predicate += " AND " + rowWhere
		args = append(args, rowArgs...)
	}
	return "UPDATE " + r.table + " SET " + strings.Join(sets, ", ") + predicate, args, nil
}
