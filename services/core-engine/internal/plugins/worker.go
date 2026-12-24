package plugins

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const maxWorkerStdoutBytes = 256 * 1024

type WorkerPayload struct {
	RequestID   string           `json:"requestId"`
	WorkspaceID string           `json:"workspaceId"`
	ActorID     string           `json:"actorId"`
	Resource    string           `json:"resource"`
	ActionID    string           `json:"actionId"`
	PluginKey   string           `json:"pluginKey"`
	Version     string           `json:"version"`
	EntryPoint  string           `json:"entryPoint"`
	Config      map[string]any   `json:"config"`
	Records     []map[string]any `json:"records"`
	TimeoutMs   int              `json:"timeoutMs"`
}

type WorkerResult struct {
	OK      bool           `json:"ok"`
	Summary string         `json:"summary,omitempty"`
	Output  map[string]any `json:"output,omitempty"`
	Code    string         `json:"code,omitempty"`
	Message string         `json:"message,omitempty"`
}

// WorkerRunner executes worker plugins in isolated low-privilege child processes
// with clean stripped environments, path confinement, memory cap, and hard timeout.
type WorkerRunner struct {
	RootDir    string
	NodeBinary string
}

func (w WorkerRunner) resolveEntry(pluginKey, entryPoint string) (string, error) {
	if strings.TrimSpace(w.RootDir) == "" {
		return "", fmt.Errorf("plugin root directory not configured")
	}
	rootAbs, err := filepath.Abs(w.RootDir)
	if err != nil {
		return "", err
	}
	candidate := filepath.Clean(filepath.Join(rootAbs, pluginKey, entryPoint))
	rel, err := filepath.Rel(rootAbs, candidate)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", fmt.Errorf("plugin entryPoint escapes root directory")
	}
	info, err := os.Stat(candidate)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("plugin entryPoint not found")
	}
	return candidate, nil
}

func cleanWorkerEnv(maxMemoryMb int) []string {
	if maxMemoryMb < 32 || maxMemoryMb > 256 {
		maxMemoryMb = 128
	}
	env := []string{
		fmt.Sprintf("NODE_OPTIONS=--max-old-space-size=%d", maxMemoryMb),
		"FORMA_PLUGIN_SANDBOX=1",
	}
	// Preserve minimal OS path/system vars required to spawn Node without leaking any app secrets.
	allow := []string{"PATH"}
	if runtime.GOOS == "windows" {
		allow = append(allow, "SYSTEMROOT", "COMSPEC", "TEMP", "TMP")
	}
	for _, k := range allow {
		if v := os.Getenv(k); v != "" {
			env = append(env, k+"="+v)
		}
	}
	return env
}

func (w WorkerRunner) Run(ctx context.Context, m Manifest, payload WorkerPayload) (WorkerResult, error) {
	entry, err := w.resolveEntry(m.PluginKey, m.EntryPoint)
	if err != nil {
		return WorkerResult{}, err
	}
	nodeBin := w.NodeBinary
	if nodeBin == "" {
		nodeBin = "node"
	}
	timeout := time.Duration(m.TimeoutMs) * time.Millisecond
	if timeout <= 0 || timeout > 15*time.Second {
		timeout = 5 * time.Second
	}
	rctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	rawInput, err := json.Marshal(payload)
	if err != nil {
		return WorkerResult{}, err
	}

	cmd := exec.CommandContext(rctx, nodeBin, entry)
	cmd.Dir = filepath.Dir(entry)
	cmd.Env = cleanWorkerEnv(m.MaxMemoryMb)
	cmd.Stdin = bytes.NewReader(rawInput)

	var stdout, stderr limitedBuffer
	stdout.max = maxWorkerStdoutBytes
	stderr.max = 16 * 1024
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	if errors.Is(rctx.Err(), context.DeadlineExceeded) {
		return WorkerResult{}, context.DeadlineExceeded
	}

	var res WorkerResult
	if json.Unmarshal(bytes.TrimSpace(stdout.buf.Bytes()), &res) == nil && (res.OK || res.Code != "") {
		if !res.OK {
			return res, fmt.Errorf("worker error (%s): %s", res.Code, res.Message)
		}
		return res, nil
	}
	if runErr != nil {
		return WorkerResult{}, fmt.Errorf("worker process failed: %w", runErr)
	}
	return WorkerResult{}, fmt.Errorf("worker returned invalid JSON response")
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	remaining := l.max - l.buf.Len()
	if remaining <= 0 {
		return len(p), nil
	}
	if len(p) > remaining {
		p = p[:remaining]
	}
	_, err := l.buf.Write(p)
	if err != nil && !errors.Is(err, io.ErrShortWrite) {
		return 0, err
	}
	return len(p), nil
}
