// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/dagucloud/dagu/v2/internal/sessionflow"
	"github.com/go-chi/chi/v5"
)

const harnessCacheTTL = 5 * time.Minute

type localHarnessModel struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
}

type localHarnessInfo struct {
	ID           string              `json:"id"`
	Label        string              `json:"label"`
	Installed    bool                `json:"installed"`
	DefaultModel string              `json:"defaultModel,omitempty"`
	Models       []localHarnessModel `json:"models"`
	Efforts      []string            `json:"efforts"`
}

type localHarnessesResponse struct {
	Harnesses []localHarnessInfo `json:"harnesses"`
}

var (
	harnessCacheMu      sync.Mutex
	harnessCacheExpires time.Time
	harnessCacheData    *localHarnessesResponse
)

func (srv *Server) setupLocalWorkspaceRoutes(ctx context.Context, r *chi.Mux, apiV1BasePath string) {
	r.Get(path.Join(apiV1BasePath, "local-harnesses"), srv.handleGetLocalHarnesses)

	daguRoot := filepath.Dir(strings.TrimRight(srv.config.Paths.DAGsDir, "/\\"))
	if daguRoot == "" || daguRoot == "." {
		home, _ := os.UserHomeDir()
		daguRoot = filepath.Join(home, ".dagu")
	}
	sessionsDir := filepath.Join(daguRoot, "sessions")
	runsDir := filepath.Join(srv.config.Paths.DataDir, "sessionflow-runs")
	defaultCwd := resolveDefaultWorkspaceDir()

	eng, err := sessionflow.NewEngine(sessionsDir, runsDir, defaultCwd, nil)
	if err == nil {
		eng.StartFileWatcher(ctx)
		r.Route(path.Join(apiV1BasePath, "sessionflow"), func(sr chi.Router) {
			eng.MountRoutes(sr)
		})
	}
}

func resolveDefaultWorkspaceDir() string {
	home, _ := os.UserHomeDir()
	ws := filepath.Join(home, "Desktop", "workspace")
	if info, err := os.Stat(ws); err == nil && info.IsDir() {
		return ws
	}
	if home != "" {
		return home
	}
	return os.TempDir()
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func (srv *Server) handleGetLocalHarnesses(w http.ResponseWriter, r *http.Request) {
	refresh := r.URL.Query().Get("refresh") == "1"
	harnessCacheMu.Lock()
	if !refresh && harnessCacheData != nil && time.Now().Before(harnessCacheExpires) {
		cached := *harnessCacheData
		harnessCacheMu.Unlock()
		writeJSON(w, http.StatusOK, cached)
		return
	}
	harnessCacheMu.Unlock()

	resp := discoverLocalHarnesses(r.Context())

	harnessCacheMu.Lock()
	harnessCacheData = &resp
	harnessCacheExpires = time.Now().Add(harnessCacheTTL)
	harnessCacheMu.Unlock()

	writeJSON(w, http.StatusOK, resp)
}

func extendedSearchPath() string {
	home, _ := os.UserHomeDir()
	extra := []string{
		filepath.Join(home, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
	}
	cur := os.Getenv("PATH")
	if cur != "" {
		extra = append([]string{cur}, extra...)
	}
	return strings.Join(extra, string(os.PathListSeparator))
}

func findLocalBinary(name string) string {
	for _, dir := range filepath.SplitList(extendedSearchPath()) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, name)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	return ""
}

func discoverLocalHarnesses(ctx context.Context) localHarnessesResponse {
	codexBin := findLocalBinary("codex")
	agyBin := findLocalBinary("agy")

	codexDefault, codexModels := discoverCodexModels()
	agyModels := discoverAgyModels(ctx, agyBin)

	return localHarnessesResponse{
		Harnesses: []localHarnessInfo{
			{
				ID:           "codex",
				Label:        "Codex (OAuth)",
				Installed:    codexBin != "",
				DefaultModel: codexDefault,
				Models:       codexModels,
				Efforts:      []string{"low", "medium", "high", "xhigh"},
			},
			{
				ID:        "agy",
				Label:     "AGY (OAuth)",
				Installed: agyBin != "",
				Models:    agyModels,
				Efforts:   []string{"low", "medium", "high", "xhigh", "max"},
			},
		},
	}
}

func discoverCodexModels() (string, []localHarnessModel) {
	home, _ := os.UserHomeDir()
	var defaultModel string
	if data, err := os.ReadFile(filepath.Join(home, ".codex", "config.toml")); err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "[") {
				break
			}
			if strings.HasPrefix(trimmed, "model") {
				key, val, ok := strings.Cut(trimmed, "=")
				if ok && strings.TrimSpace(key) == "model" {
					defaultModel = strings.Trim(strings.TrimSpace(val), `"'`)
				}
			}
		}
	}
	seen := map[string]bool{}
	var models []localHarnessModel
	add := func(id, label string) {
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		models = append(models, localHarnessModel{ID: id, DisplayName: label})
	}
	if defaultModel != "" {
		add(defaultModel, defaultModel+"（本机默认）")
	}
	add("gpt-5.4", "GPT-5.4")
	add("gpt-5.3-codex", "GPT-5.3 Codex")
	add("gpt-5.2-codex", "GPT-5.2 Codex")
	add("o3", "o3")
	return defaultModel, models
}

func discoverAgyModels(ctx context.Context, agyBin string) []localHarnessModel {
	if agyBin == "" {
		return nil
	}
	subCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(subCtx, agyBin, "models") //nolint:gosec
	cmd.Env = append(os.Environ(), "PATH="+extendedSearchPath())
	out, err := cmd.Output()
	if err != nil {
		return nil
	}
	var models []localHarnessModel
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "Fetching ") {
			continue
		}
		id, display, ok := strings.Cut(line, "\t")
		id = strings.TrimSpace(id)
		display = strings.TrimSpace(display)
		if !ok || id == "" {
			continue
		}
		if display == "" {
			display = id
		}
		models = append(models, localHarnessModel{ID: id, DisplayName: display})
	}
	return models
}
