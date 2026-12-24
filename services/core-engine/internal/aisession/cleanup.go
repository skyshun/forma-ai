package aisession

import (
	"context"
	"log/slog"
	"time"
)

// RunCleanup removes expired sessions at startup and once a minute. Reads
// and writes enforce expiry independently, including when cleanup is delayed.
func (s *Server) RunCleanup(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		if err := s.cleanup(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("AI session cleanup failed")
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Server) cleanup(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	_, err := s.db.Exec(ctx, `DELETE FROM forma_sys.sys_ai_sessions WHERE id IN (
		SELECT id FROM forma_sys.sys_ai_sessions WHERE expires_at<=now()
		ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
	)`)
	return err
}
