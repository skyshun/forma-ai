package models

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"strings"

	pb "github.com/forma-ai/forma/services/core-engine/gen/forma/v1"
	"github.com/forma-ai/forma/services/core-engine/internal/gateway"
	"github.com/jackc/pgx/v5"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	routingModeDefaultOnly  = "default_only"
	routingModeTaskRole     = "task_role"
	routingModeWeightedPool = "weighted_pool"
	maxWeightedPoolSize     = 8
	minWeightedPoolSize     = 2
	maxPoolWeight           = 100
)

var (
	policyInUse        = status.Error(codes.FailedPrecondition, "remove model from active routing policy first")
	policyCrossOrigin  = status.Error(codes.FailedPrecondition, "cross-provider routing requires explicit admin approval")
	policyInvalid      = status.Error(codes.InvalidArgument, "invalid model routing policy")
	policyDisabledRef  = status.Error(codes.FailedPrecondition, "routing policy must reference enabled, allowed workspace models")
)

type poolEntryJSON struct {
	ModelConfigID string `json:"model_config_id"`
	Weight        int32  `json:"weight"`
}

type storedRoutingPolicy struct {
	mode               string
	routeModelID       string
	queryModelID       string
	generateModelID    string
	repairModelID      string
	pool               []poolEntryJSON
	allowCrossProvider bool
	version            int32
	exists             bool
}

type workspaceModelInfo struct {
	id        string
	baseURL   string
	enabled   bool
	isDefault bool
}

// providerOrigin normalizes scheme://host[:port] (stripping default ports) to detect
// cross-provider dispatch reliably across paths (e.g. /v1 vs /v1/responses).
func providerOrigin(rawBase string) string {
	u, err := url.Parse(strings.TrimSpace(rawBase))
	if err != nil || u.Scheme == "" || u.Hostname() == "" {
		return strings.ToLower(strings.TrimSpace(rawBase))
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	if port != "" {
		return scheme + "://" + host + ":" + port
	}
	return scheme + "://" + host
}

func modeToProto(m string) pb.ModelRoutingMode {
	switch m {
	case routingModeTaskRole:
		return pb.ModelRoutingMode_MODEL_ROUTING_MODE_TASK_ROLE
	case routingModeWeightedPool:
		return pb.ModelRoutingMode_MODEL_ROUTING_MODE_WEIGHTED_POOL
	default:
		return pb.ModelRoutingMode_MODEL_ROUTING_MODE_DEFAULT_ONLY
	}
}

func modeFromProto(m pb.ModelRoutingMode) (string, bool) {
	switch m {
	case pb.ModelRoutingMode_MODEL_ROUTING_MODE_DEFAULT_ONLY:
		return routingModeDefaultOnly, true
	case pb.ModelRoutingMode_MODEL_ROUTING_MODE_TASK_ROLE:
		return routingModeTaskRole, true
	case pb.ModelRoutingMode_MODEL_ROUTING_MODE_WEIGHTED_POOL:
		return routingModeWeightedPool, true
	default:
		return "", false
	}
}

func (p storedRoutingPolicy) toProto() *pb.ModelRoutingPolicy {
	out := &pb.ModelRoutingPolicy{
		Mode:               modeToProto(p.mode),
		RouteModelId:       p.routeModelID,
		QueryModelId:       p.queryModelID,
		GenerateModelId:    p.generateModelID,
		RepairModelId:      p.repairModelID,
		AllowCrossProvider: p.allowCrossProvider,
		Version:            p.version,
	}
	if len(p.pool) > 0 {
		out.Pool = make([]*pb.ModelPoolEntry, 0, len(p.pool))
		for _, entry := range p.pool {
			out.Pool = append(out.Pool, &pb.ModelPoolEntry{
				ModelConfigId: entry.ModelConfigID,
				Weight:        entry.Weight,
			})
		}
	}
	return out
}

func (p storedRoutingPolicy) referencesModel(id string) bool {
	if id == "" || p.mode == routingModeDefaultOnly {
		return false
	}
	if p.routeModelID == id || p.queryModelID == id || p.generateModelID == id || p.repairModelID == id {
		return true
	}
	for _, entry := range p.pool {
		if entry.ModelConfigID == id {
			return true
		}
	}
	return false
}

func (p storedRoutingPolicy) referencedIDs() []string {
	seen := make(map[string]struct{})
	var ids []string
	add := func(id string) {
		if id == "" {
			return
		}
		if _, ok := seen[id]; ok {
			return
		}
		seen[id] = struct{}{}
		ids = append(ids, id)
	}
	add(p.routeModelID)
	add(p.queryModelID)
	add(p.generateModelID)
	add(p.repairModelID)
	for _, entry := range p.pool {
		add(entry.ModelConfigID)
	}
	return ids
}

func loadRoutingPolicyTx(ctx context.Context, tx pgx.Tx, workspace string) (storedRoutingPolicy, error) {
	var (
		out      storedRoutingPolicy
		routeID  *string
		queryID  *string
		genID    *string
		repairID *string
		poolRaw  []byte
	)
	err := tx.QueryRow(ctx, `SELECT mode, route_model_id::text, query_model_id::text,
		generate_model_id::text, repair_model_id::text, pool_json, allow_cross_provider, version
		FROM forma_sys.sys_model_routing_policies WHERE workspace_id=$1`, workspace).
		Scan(&out.mode, &routeID, &queryID, &genID, &repairID, &poolRaw, &out.allowCrossProvider, &out.version)
	if errors.Is(err, pgx.ErrNoRows) {
		return storedRoutingPolicy{mode: routingModeDefaultOnly}, nil
	}
	if err != nil {
		return storedRoutingPolicy{}, err
	}
	out.exists = true
	if routeID != nil {
		out.routeModelID = *routeID
	}
	if queryID != nil {
		out.queryModelID = *queryID
	}
	if genID != nil {
		out.generateModelID = *genID
	}
	if repairID != nil {
		out.repairModelID = *repairID
	}
	if len(poolRaw) > 0 {
		if err := json.Unmarshal(poolRaw, &out.pool); err != nil {
			return storedRoutingPolicy{}, err
		}
	}
	return out, nil
}

func loadWorkspaceModelsTx(ctx context.Context, tx pgx.Tx, workspace string) (map[string]workspaceModelInfo, string, error) {
	rows, err := tx.Query(ctx, `SELECT id::text, base_url, enabled, is_default
		FROM forma_sys.sys_models WHERE workspace_id=$1`, workspace)
	if err != nil {
		return nil, "", err
	}
	defer rows.Close()
	byID := make(map[string]workspaceModelInfo)
	defaultID := ""
	for rows.Next() {
		var m workspaceModelInfo
		if err := rows.Scan(&m.id, &m.baseURL, &m.enabled, &m.isDefault); err != nil {
			return nil, "", err
		}
		byID[m.id] = m
		if m.isDefault {
			defaultID = m.id
		}
	}
	return byID, defaultID, rows.Err()
}

func hasMultipleOrigins(urls ...string) bool {
	first := ""
	for _, raw := range urls {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		origin := providerOrigin(raw)
		if first == "" {
			first = origin
		} else if origin != first {
			return true
		}
	}
	return false
}

// GetModelRoutingPolicy returns the workspace's explicit multi-model routing policy (human admin only).
func (s *Server) GetModelRoutingPolicy(ctx context.Context, r *pb.GetModelRoutingPolicyRequest) (*pb.GetModelRoutingPolicyResponse, error) {
	resp := new(pb.GetModelRoutingPolicyResponse)
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		policy, err := loadRoutingPolicyTx(ctx, tx, w)
		if err != nil {
			return err
		}
		resp.Policy = policy.toProto()
		return gateway.AuditRecord(ctx, tx, "ai_model_policy", "")
	})
	return resp, err
}

// SaveModelRoutingPolicy validates and persists an explicit workspace multi-model policy (human admin only).
// Cross-provider routing is rejected unless allow_cross_provider is explicitly set true by the admin.
func (s *Server) SaveModelRoutingPolicy(ctx context.Context, r *pb.SaveModelRoutingPolicyRequest) (*pb.SaveModelRoutingPolicyResponse, error) {
	resp := new(pb.SaveModelRoutingPolicyResponse)
	err := s.run(ctx, r, func(tx pgx.Tx, w string) error {
		if r == nil || r.Policy == nil {
			return policyInvalid
		}
		in := r.Policy
		mode, ok := modeFromProto(in.Mode)
		if !ok {
			return policyInvalid
		}

		current, err := loadRoutingPolicyTx(ctx, tx, w)
		if err != nil {
			return err
		}
		if (!current.exists && in.Version != 0) || (current.exists && in.Version != current.version) {
			return conflict
		}

		byID, defaultID, err := loadWorkspaceModelsTx(ctx, tx, w)
		if err != nil {
			return err
		}

		next := storedRoutingPolicy{
			mode:               mode,
			allowCrossProvider: in.AllowCrossProvider,
			version:            current.version + 1,
		}

		switch mode {
		case routingModeDefaultOnly:
			if in.RouteModelId != "" || in.QueryModelId != "" || in.GenerateModelId != "" || in.RepairModelId != "" || len(in.Pool) > 0 {
				return policyInvalid
			}
			next.allowCrossProvider = false
		case routingModeTaskRole:
			if len(in.Pool) > 0 {
				return policyInvalid
			}
			next.routeModelID = strings.TrimSpace(in.RouteModelId)
			next.queryModelID = strings.TrimSpace(in.QueryModelId)
			next.generateModelID = strings.TrimSpace(in.GenerateModelId)
			next.repairModelID = strings.TrimSpace(in.RepairModelId)
			ids := next.referencedIDs()
			if len(ids) == 0 {
				return policyInvalid
			}
			var origins []string
			if defaultID != "" {
				if def, ok := byID[defaultID]; ok && def.enabled {
					origins = append(origins, def.baseURL)
				}
			}
			for _, id := range ids {
				if !uuid.MatchString(id) {
					return policyInvalid
				}
				m, exists := byID[id]
				if !exists || !m.enabled || !s.isAllowed(m.baseURL) {
					return policyDisabledRef
				}
				origins = append(origins, m.baseURL)
			}
			if hasMultipleOrigins(origins...) && !next.allowCrossProvider {
				return policyCrossOrigin
			}
		case routingModeWeightedPool:
			if in.RouteModelId != "" || in.QueryModelId != "" || in.GenerateModelId != "" || in.RepairModelId != "" {
				return policyInvalid
			}
			if len(in.Pool) < minWeightedPoolSize || len(in.Pool) > maxWeightedPoolSize {
				return policyInvalid
			}
			seen := make(map[string]struct{}, len(in.Pool))
			var origins []string
			next.pool = make([]poolEntryJSON, 0, len(in.Pool))
			for _, entry := range in.Pool {
				if entry == nil {
					return policyInvalid
				}
				id := strings.TrimSpace(entry.ModelConfigId)
				if !uuid.MatchString(id) || entry.Weight < 1 || entry.Weight > maxPoolWeight {
					return policyInvalid
				}
				if _, dup := seen[id]; dup {
					return policyInvalid
				}
				seen[id] = struct{}{}
				m, exists := byID[id]
				if !exists || !m.enabled || !s.isAllowed(m.baseURL) {
					return policyDisabledRef
				}
				origins = append(origins, m.baseURL)
				next.pool = append(next.pool, poolEntryJSON{ModelConfigID: id, Weight: entry.Weight})
			}
			if hasMultipleOrigins(origins...) && !next.allowCrossProvider {
				return policyCrossOrigin
			}
		}

		poolJSON, err := json.Marshal(next.pool)
		if err != nil {
			return err
		}
		if next.pool == nil {
			poolJSON = []byte("[]")
		}
		nullUUID := func(id string) any {
			if id == "" {
				return nil
			}
			return id
		}
		_, err = tx.Exec(ctx, `INSERT INTO forma_sys.sys_model_routing_policies
			(workspace_id, mode, route_model_id, query_model_id, generate_model_id, repair_model_id, pool_json, allow_cross_provider, version, updated_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,now())
			ON CONFLICT (workspace_id) DO UPDATE SET
				mode=EXCLUDED.mode,
				route_model_id=EXCLUDED.route_model_id,
				query_model_id=EXCLUDED.query_model_id,
				generate_model_id=EXCLUDED.generate_model_id,
				repair_model_id=EXCLUDED.repair_model_id,
				pool_json=EXCLUDED.pool_json,
				allow_cross_provider=EXCLUDED.allow_cross_provider,
				version=EXCLUDED.version,
				updated_at=now()`,
			w, next.mode, nullUUID(next.routeModelID), nullUUID(next.queryModelID),
			nullUUID(next.generateModelID), nullUUID(next.repairModelID),
			string(poolJSON), next.allowCrossProvider, next.version)
		if err != nil {
			return err
		}
		next.exists = true
		resp.Policy = next.toProto()
		return gateway.AuditModelPolicy(ctx, tx, next.mode, next.allowCrossProvider, next.version)
	})
	return resp, err
}

// checkPolicyBeforeModelEdit ensures disabling, deleting, or changing a model's base_url
// cannot silently break an active routing policy or bypass allow_cross_provider.
func (s *Server) checkPolicyBeforeModelEdit(ctx context.Context, tx pgx.Tx, workspace, modelID, nextBaseURL string, nextEnabled, isDeleting bool) error {
	policy, err := loadRoutingPolicyTx(ctx, tx, workspace)
	if err != nil || policy.mode == routingModeDefaultOnly {
		return err
	}
	referenced := policy.referencesModel(modelID)
	if referenced && (isDeleting || !nextEnabled) {
		return policyInUse
	}
	if policy.allowCrossProvider {
		return nil
	}
	byID, defaultID, err := loadWorkspaceModelsTx(ctx, tx, workspace)
	if err != nil {
		return err
	}
	if !referenced && !(policy.mode == routingModeTaskRole && modelID == defaultID) {
		return nil
	}
	var origins []string
	collect := func(id string) {
		if id == "" {
			return
		}
		if id == modelID {
			if !isDeleting && nextEnabled {
				origins = append(origins, nextBaseURL)
			}
			return
		}
		if m, ok := byID[id]; ok && m.enabled {
			origins = append(origins, m.baseURL)
		}
	}
	if policy.mode == routingModeTaskRole && defaultID != "" {
		collect(defaultID)
	}
	for _, id := range policy.referencedIDs() {
		collect(id)
	}
	if hasMultipleOrigins(origins...) {
		return policyCrossOrigin
	}
	return nil
}

func (s *Server) checkPolicyBeforeDefaultChange(ctx context.Context, tx pgx.Tx, workspace, newDefaultID, newDefaultBaseURL string) error {
	if newDefaultID == "" {
		return nil
	}
	policy, err := loadRoutingPolicyTx(ctx, tx, workspace)
	if err != nil || policy.mode != routingModeTaskRole || policy.allowCrossProvider {
		return err
	}
	byID, _, err := loadWorkspaceModelsTx(ctx, tx, workspace)
	if err != nil {
		return err
	}
	origins := []string{newDefaultBaseURL}
	for _, id := range policy.referencedIDs() {
		if m, ok := byID[id]; ok && m.enabled {
			origins = append(origins, m.baseURL)
		}
	}
	if hasMultipleOrigins(origins...) {
		return policyCrossOrigin
	}
	return nil
}

func taskSlotAndName(policy storedRoutingPolicy, task pb.ModelTaskType) (string, string) {
	switch task {
	case pb.ModelTaskType_MODEL_TASK_TYPE_ROUTE:
		return policy.routeModelID, "route"
	case pb.ModelTaskType_MODEL_TASK_TYPE_QUERY:
		return policy.queryModelID, "query"
	case pb.ModelTaskType_MODEL_TASK_TYPE_GENERATE:
		return policy.generateModelID, "generate"
	case pb.ModelTaskType_MODEL_TASK_TYPE_REPAIR:
		return policy.repairModelID, "repair"
	default:
		return "", "default"
	}
}

type poolCandidate struct {
	model     *pb.ModelConfig
	encrypted []byte
	weight    int32
}

// ResolveForGatewayForTask resolves and decrypts the effective workspace model configuration
// for a Go Model Gateway call inside a short DB transaction closed BEFORE outbound HTTP starts.
// Policy enforcement guarantees zero silent cross-provider routing.
func (s *Server) ResolveForGatewayForTask(
	ctx context.Context,
	p gateway.Principal,
	task pb.ModelTaskType,
	configID string,
	skipOpen func(string) bool,
) (ResolvedGatewayConfig, error) {
	if s.vault == nil || s.db == nil {
		return ResolvedGatewayConfig{}, ErrVaultUnavailable
	}
	if configID != "" && !uuid.MatchString(configID) {
		return ResolvedGatewayConfig{}, invalid
	}
	var out ResolvedGatewayConfig
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		decryptAndWrap := func(model *pb.ModelConfig, encrypted []byte, selPolicy, selReason string) error {
			if !s.isAllowed(model.BaseUrl) {
				return ErrEndpointForbidden
			}
			key, err := s.vault.Open(nil, nil, encrypted, aad(p.WorkspaceID, model.Id, model.BaseUrl))
			if err != nil {
				return ErrVaultUnavailable
			}
			base := strings.TrimRight(strings.TrimSpace(model.BaseUrl), "/")
			out = ResolvedGatewayConfig{
				Model:           model,
				APIKey:          key,
				ExplicitAllowed: s.allowed[base],
				SelectionPolicy: selPolicy,
				SelectionReason: selReason,
			}
			return nil
		}

		// Explicit probe path (admin-only ProbeModel).
		if configID != "" {
			var encrypted []byte
			model, err := scan(tx.QueryRow(ctx, `SELECT `+columns+`,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2`, p.WorkspaceID, configID), &encrypted)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrModelNotFound
			}
			if err != nil {
				return err
			}
			return decryptAndWrap(model, encrypted, "explicit_probe", "probe")
		}

		resolveDefault := func(selPolicy, selReason string) error {
			var encrypted []byte
			model, err := scan(tx.QueryRow(ctx, `SELECT `+columns+`,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND is_default AND enabled`, p.WorkspaceID), &encrypted)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNoDefaultModel
			}
			if err != nil {
				return err
			}
			return decryptAndWrap(model, encrypted, selPolicy, selReason)
		}

		// Legacy ResolveForGateway callers passing UNSPECIFIED resolve workspace default directly.
		if task == pb.ModelTaskType_MODEL_TASK_TYPE_UNSPECIFIED {
			return resolveDefault(routingModeDefaultOnly, "default")
		}

		policy, err := loadRoutingPolicyTx(ctx, tx, p.WorkspaceID)
		if err != nil {
			return err
		}

		switch policy.mode {
		case routingModeTaskRole:
			overrideID, taskName := taskSlotAndName(policy, task)
			if overrideID == "" {
				return resolveDefault(routingModeTaskRole, "task_default:"+taskName)
			}
			var encrypted []byte
			model, err := scan(tx.QueryRow(ctx, `SELECT `+columns+`,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND id=$2 AND enabled`, p.WorkspaceID, overrideID), &encrypted)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrModelNotFound
			}
			if err != nil {
				return err
			}
			// Defense-in-depth: verify no silent cross-provider drift against workspace default.
			if !policy.allowCrossProvider {
				var defBase string
				defErr := tx.QueryRow(ctx, `SELECT base_url FROM forma_sys.sys_models WHERE workspace_id=$1 AND is_default AND enabled`, p.WorkspaceID).Scan(&defBase)
				if defErr == nil && hasMultipleOrigins(defBase, model.BaseUrl) {
					return ErrPolicyCrossProviderForbidden
				}
			}
			return decryptAndWrap(model, encrypted, routingModeTaskRole, "task_override:"+taskName)

		case routingModeWeightedPool:
			if len(policy.pool) == 0 {
				return ErrNoDefaultModel
			}
			ids := make([]string, 0, len(policy.pool))
			weightByID := make(map[string]int32, len(policy.pool))
			orderIdx := make(map[string]int, len(policy.pool))
			for idx, entry := range policy.pool {
				ids = append(ids, entry.ModelConfigID)
				weightByID[entry.ModelConfigID] = entry.Weight
				orderIdx[entry.ModelConfigID] = idx
			}
			rows, err := tx.Query(ctx, `SELECT `+columns+`,key_ciphertext FROM forma_sys.sys_models WHERE workspace_id=$1 AND enabled AND id = ANY($2::uuid[])`, p.WorkspaceID, ids)
			if err != nil {
				return err
			}
			loaded := make([]poolCandidate, len(policy.pool))
			present := make([]bool, len(policy.pool))
			var origins []string
			for rows.Next() {
				var enc []byte
				m, scanErr := scan(rows, &enc)
				if scanErr != nil {
					rows.Close()
					return scanErr
				}
				if !s.isAllowed(m.BaseUrl) {
					rows.Close()
					return ErrEndpointForbidden
				}
				origins = append(origins, m.BaseUrl)
				if pos, ok := orderIdx[m.Id]; ok {
					loaded[pos] = poolCandidate{model: m, encrypted: enc, weight: weightByID[m.Id]}
					present[pos] = true
				}
			}
			rows.Close()
			if err := rows.Err(); err != nil {
				return err
			}
			if !policy.allowCrossProvider && hasMultipleOrigins(origins...) {
				return ErrPolicyCrossProviderForbidden
			}
			allValid := make([]poolCandidate, 0, len(policy.pool))
			healthy := make([]poolCandidate, 0, len(policy.pool))
			for i, ok := range present {
				if !ok {
					continue
				}
				cand := loaded[i]
				allValid = append(allValid, cand)
				if skipOpen == nil || !skipOpen(cand.model.Id) {
					healthy = append(healthy, cand)
				}
			}
			if len(allValid) == 0 {
				return ErrNoDefaultModel
			}
			candidates := healthy
			reason := "weighted_pool"
			if len(candidates) == 0 {
				candidates = allValid
				reason = "weighted_pool_all_open"
			} else if len(candidates) < len(allValid) {
				reason = "weighted_pool_steered"
			}
			chosen := s.pickWeightedCandidate(p.WorkspaceID, candidates)
			return decryptAndWrap(chosen.model, chosen.encrypted, routingModeWeightedPool, reason)

		default:
			return resolveDefault(routingModeDefaultOnly, "default")
		}
	})
	if err != nil {
		return ResolvedGatewayConfig{}, err
	}
	return out, nil
}

// pickWeightedCandidate implements Nginx Smooth Weighted Round-Robin (SWRR) so
// bursts distribute smoothly according to weights instead of clumping on one model.
func (s *Server) pickWeightedCandidate(workspace string, candidates []poolCandidate) poolCandidate {
	if len(candidates) == 1 {
		return candidates[0]
	}
	s.swrrMu.Lock()
	defer s.swrrMu.Unlock()
	if s.swrrWeights == nil {
		s.swrrWeights = make(map[string]int32)
	}
	var total int32
	bestIdx := 0
	var bestWeight int32
	for i, c := range candidates {
		w := c.weight
		if w < 1 {
			w = 1
		}
		total += w
		key := workspace + ":" + c.model.Id
		cur := s.swrrWeights[key] + w
		s.swrrWeights[key] = cur
		if i == 0 || cur > bestWeight {
			bestWeight = cur
			bestIdx = i
		}
	}
	winKey := workspace + ":" + candidates[bestIdx].model.Id
	s.swrrWeights[winKey] -= total
	return candidates[bestIdx]
}
