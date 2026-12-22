package registry

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	cacheTimeout = 150 * time.Millisecond
	cacheTTL     = 15 * time.Minute
	snapshotSQL  = "jsonb_build_array(data_schema, view_schema, action_schema)::text"
	rowSQL       = " FROM forma_sys.sys_schemas WHERE workspace_id=$1 AND resource=$2"
)

func cacheKey(workspace, resource string, revision int32) string {
	return fmt.Sprintf("forma:registry:v1:%s:%s:%d", workspace, resource, revision)
}

// Invalidate runs after commit. A failed eviction cannot change the version
// returned by load, which always resolves the current revision in PostgreSQL.
func Invalidate(ctx context.Context, cache *redis.Client, workspace, resource string, revision int32) {
	if cache == nil || revision == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, cacheTimeout)
	defer cancel()
	_ = cache.Del(ctx, cacheKey(workspace, resource, revision)).Err()
}

// PostgreSQL owns both the current version and the contents. A cache hit must
// match the exact PG bytes, including permissionKey and all action bindings.
// The digest also rejects a previous database's data after a restore.
func (s *Server) load(ctx context.Context, workspace, resource string) (int32, []byte, error) {
	var revision int32
	var raw []byte
	canFill := s.cache != nil
	if canFill {
		var digest []byte
		err := s.db.QueryRow(ctx, "SELECT current_revision, sha256(convert_to("+snapshotSQL+", 'UTF8'))"+rowSQL,
			workspace, resource).Scan(&revision, &digest)
		if err != nil {
			return 0, nil, err
		}
		read, cancel := context.WithTimeout(ctx, cacheTimeout)
		cached, err := s.cache.Get(read, cacheKey(workspace, resource, revision)).Bytes()
		cancel()
		if err == nil {
			sum := sha256.Sum256(cached)
			if bytes.Equal(digest, sum[:]) {
				return revision, cached, nil
			}
		}
		// Don't spend another timeout on an unavailable Redis.
		canFill = err == nil || err == redis.Nil
	}

	// Read revision and bytes in the same statement. A concurrent publication
	// between the two queries must never populate the previous version's key.
	err := s.db.QueryRow(ctx, "SELECT current_revision, "+snapshotSQL+rowSQL,
		workspace, resource).Scan(&revision, &raw)
	if err != nil {
		return 0, nil, err
	}
	if canFill {
		write, cancel := context.WithTimeout(ctx, cacheTimeout)
		defer cancel()
		_ = s.cache.Set(write, cacheKey(workspace, resource, revision), raw, cacheTTL).Err()
	}
	return revision, raw, nil
}
