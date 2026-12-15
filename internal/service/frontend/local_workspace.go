// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/dagucloud/dagu/v2/internal/project"
	"github.com/go-chi/chi/v5"
	"github.com/goccy/go-yaml"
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

type createSessionRequest struct {
	Title      string `json:"title"`
	WorkingDir string `json:"workingDir,omitempty"`
}

type createSessionResponse struct {
	FileName string `json:"fileName"`
	Title    string `json:"title"`
}

var (
	harnessCacheMu      sync.Mutex
	harnessCacheExpires time.Time
	harnessCacheData    *localHarnessesResponse
)

func (srv *Server) setupLocalWorkspaceRoutes(_ context.Context, r *chi.Mux, apiV1BasePath string) {
	r.Get(path.Join(apiV1BasePath, "local-harnesses"), srv.handleGetLocalHarnesses)
	r.Post(path.Join(apiV1BasePath, "local-sessions"), srv.handleCreateLocalSession)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{
		"code":    "local_workspace_error",
		"message": message,
	})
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
	claudeBin := findLocalBinary("claude")

	codexDefault, codexModels := discoverCodexModels()
	agyModels := discoverAgyModels(ctx, agyBin)

	return localHarnessesResponse{
		Harnesses: []localHarnessInfo{
			{
				ID:           "codex",
				Label:        "Codex",
				Installed:    codexBin != "",
				DefaultModel: codexDefault,
				Models:       codexModels,
				Efforts:      []string{"low", "medium", "high", "xhigh"},
			},
			{
				ID:        "agy",
				Label:     "AGY (Antigravity)",
				Installed: agyBin != "",
				Models:    agyModels,
				Efforts:   []string{"low", "medium", "high", "xhigh", "max"},
			},
			{
				ID:        "claude",
				Label:     "Claude Code",
				Installed: claudeBin != "",
				Models: []localHarnessModel{
					{ID: "sonnet", DisplayName: "Claude Sonnet"},
					{ID: "opus", DisplayName: "Claude Opus"},
					{ID: "haiku", DisplayName: "Claude Haiku"},
				},
				Efforts: []string{"low", "medium", "high", "max"},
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

func buildStarterSessionYAML(title, workingDir string) string {
	type step map[string]any
	doc := map[string]any{
		"description": title,
		"type":        "graph",
	}
	if strings.TrimSpace(workingDir) != "" {
		doc["working_dir"] = strings.TrimSpace(workingDir)
	}
	doc["steps"] = []step{
		{
			"id":     "agent_work",
			"name":   "Codex · 方案分析与执行",
			"action": "harness.run",
			"with": map[string]any{
				"provider": "codex",
				"effort":   "high",
				"prompt":   "请围绕任务「" + title + "」给出分析方案与可执行结果，直接输出完整 Markdown 报告。",
			},
			"stdout": map[string]any{"artifact": "result.md"},
		},
		{
			"id":      "human_review",
			"name":    "人类审核节点",
			"depends": []string{"agent_work"},
			"action":  "human.task",
			"with": map[string]any{
				"prompt":    "请审阅 result.md，确认通过或填写修改意见打回继续迭代。",
				"artifacts": []string{"result.md"},
				"push_back": map[string]any{
					"rewind_to": "agent_work",
					"form": map[string]any{
						"type":                 "object",
						"additionalProperties": false,
						"required":             []string{"feedback"},
						"properties": map[string]any{
							"feedback": map[string]any{
								"type":  "string",
								"title": "修改意见",
							},
						},
					},
				},
			},
		},
	}
	raw, err := yaml.Marshal(doc)
	if err != nil {
		return fmt.Sprintf("description: %q\ntype: graph\nsteps: []\n", title)
	}
	return string(raw)
}

func (srv *Server) handleCreateLocalSession(w http.ResponseWriter, r *http.Request) {
	if srv.dagRepository == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "DAG repository unavailable")
		return
	}
	var req createSessionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "请求参数解析失败: "+err.Error())
		return
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		title = "新任务 " + time.Now().Format("01-02 15:04")
	}

	workDir := strings.TrimSpace(req.WorkingDir)
	fileName := fmt.Sprintf("session-%s", time.Now().Format("20060102-150405"))
	for n := 1; n < 20; n++ {
		if existing, _ := srv.dagRepository.GetSpec(r.Context(), fileName); existing == "" {
			break
		}
		fileName = fmt.Sprintf("session-%s-%d", time.Now().Format("20060102-150405"), n)
	}

	if workDir == "" {
		defaultSessionDir := filepath.Join(srv.config.Paths.DataDir, "sessions", fileName)
		if err := os.MkdirAll(defaultSessionDir, 0o750); err == nil {
			workDir = defaultSessionDir
		}
	}

	starterYAML := buildStarterSessionYAML(title, workDir)
	if err := srv.dagRepository.Create(r.Context(), fileName, []byte(starterYAML)); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "创建 Session 失败: "+err.Error())
		return
	}
	srv.dagMutationWakes(project.DefaultName)(fileName)

	writeJSON(w, http.StatusCreated, createSessionResponse{
		FileName: fileName,
		Title:    title,
	})
}
