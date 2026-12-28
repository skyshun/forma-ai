package models

import (
	"context"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (s *Server) SaveModel(ctx context.Context, r *pb.SaveModelRequest) (*pb.SaveModelResponse, error) {
	resp := new(pb.SaveModelResponse)
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		base := strings.TrimRight(strings.TrimSpace(r.BaseUrl), "/")
		if !s.valid(r, base) {
			return invalid
		}
		id := r.Id
		if id == "" {
			if err := tx.QueryRow(ctx, "SELECT gen_random_uuid()::text").Scan(&id); err != nil {
				return err
			}
		} else {
			gateway.MutationTarget(ctx, "ai_model", id)
			current, err := scan(tx.QueryRow(ctx, `SELECT `+columns+` FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2`, w, id))
			if err != nil {
				return err
			}
			if current.Version != r.Version {
				return conflict
			}
			if current.IsDefault && !r.Enabled {
				return active
			}
			if current.BaseUrl != base && r.ApiKey == "" {
				return invalid
			}
			if err := s.checkPolicyBeforeModelEdit(ctx, tx, w, id, base, r.Enabled, false); err != nil {
				return err
			}
		}
		var encrypted []byte
		var keyMask *string
		if r.ApiKey != "" {
			encrypted = s.vault.Seal(nil, nil, []byte(r.ApiKey), aad(w, id, base))
			masked := mask(r.ApiKey)
			keyMask = &masked
		}
		// An omitted credential keeps both the ciphertext and its mask unchanged.
		query := `INSERT INTO forma_sys.sys_models
            (workspace_id,id,name,base_url,model_id,key_ciphertext,key_mask,timeout_seconds,max_retries,enabled)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`
		if r.Id != "" {
			query = `UPDATE forma_sys.sys_models SET name=$3,base_url=$4,model_id=$5,
                key_ciphertext=coalesce($6,key_ciphertext),key_mask=coalesce($7,key_mask),
                timeout_seconds=$8,max_retries=$9,enabled=$10,version=version+1,updated_at=now()
                WHERE workspace_id=$1 AND id=$2`
		}
		m, err := scan(tx.QueryRow(ctx, query+" RETURNING "+columns, w, id, strings.TrimSpace(r.Name), base, r.ModelId,
			encrypted, keyMask, r.TimeoutSeconds, r.MaxRetries, r.Enabled))
		if err != nil {
			return err
		}
		resp.Model = m
		return gateway.AuditModel(ctx, tx, id, m.Version, true)
	})
	return resp, err
}

func (s *Server) DeleteModel(ctx context.Context, r *pb.DeleteModelRequest) (*pb.DeleteModelResponse, error) {
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		if !uuid.MatchString(r.Id) || r.Version < 1 {
			return invalid
		}
		gateway.MutationTarget(ctx, "ai_model", r.Id)
		current, err := scan(tx.QueryRow(ctx, `SELECT `+columns+` FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2`, w, r.Id))
		if err != nil {
			return err
		}
		if current.Version != r.Version {
			return conflict
		}
		if current.IsDefault {
			return active
		}
		if err := s.checkPolicyBeforeModelEdit(ctx, tx, w, r.Id, current.BaseUrl, false, true); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2`, w, r.Id); err != nil {
			return err
		}
		return gateway.AuditModel(ctx, tx, r.Id, r.Version, true)
	})
	return &pb.DeleteModelResponse{}, err
}

func (s *Server) SetDefaultModel(ctx context.Context, r *pb.SetDefaultModelRequest) (*pb.SetDefaultModelResponse, error) {
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		if r.Id != "" && !uuid.MatchString(r.Id) {
			return invalid
		}
		gateway.MutationTarget(ctx, "ai_model", r.Id)
		if _, err := tx.Exec(ctx, `UPDATE forma_sys.sys_models SET is_default=false,updated_at=now()
            WHERE workspace_id=$1 AND is_default`, w); err != nil {
			return err
		}
		var version int32
		if r.Id != "" {
			var base string
			err := tx.QueryRow(ctx, `UPDATE forma_sys.sys_models SET is_default=true,updated_at=now()
                WHERE workspace_id=$1 AND id=$2 AND enabled RETURNING base_url,version`, w, r.Id).Scan(&base, &version)
			if err == pgx.ErrNoRows {
				return status.Error(codes.FailedPrecondition, "choose an enabled model")
			}
			if err != nil {
				return err
			}
			if !s.isAllowed(base) {
				return invalid
			}
			if err := s.checkPolicyBeforeDefaultChange(ctx, tx, w, r.Id, base); err != nil {
				return err
			}
		}
		return gateway.AuditModel(ctx, tx, r.Id, version, true)
	})
	return &pb.SetDefaultModelResponse{}, err
}
