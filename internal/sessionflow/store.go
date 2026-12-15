// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/goccy/go-yaml"
)

var safeIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$`)

type SessionSummary struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	Description  string    `json:"description,omitempty"`
	WorkingDir   string    `json:"workingDir,omitempty"`
	NodeCount    int       `json:"nodeCount"`
	EdgeCount    int       `json:"edgeCount"`
	LoopCount    int       `json:"loopCount"`
	Status       RunStatus `json:"status"`
	WaitingNodes []string  `json:"waitingNodes,omitempty"`
	ActiveNodes  []string  `json:"activeNodes,omitempty"`
	UpdatedAt    string    `json:"updatedAt"`
}

func sanitizeSessionID(raw string) (string, error) {
	id := strings.TrimSpace(raw)
	id = strings.TrimSuffix(id, ".yaml")
	id = strings.TrimSuffix(id, ".yml")
	if !safeIDRe.MatchString(id) {
		return "", fmt.Errorf("无效的 Session ID %q（仅允许字母、数字、-、_、.）", raw)
	}
	return id, nil
}

func (e *Engine) sessionFilePath(id string) string {
	return filepath.Join(e.sessionsDir, id+".yaml")
}

func (e *Engine) runStateFilePath(id string) string {
	return filepath.Join(e.runsDir, id+".json")
}

func (e *Engine) ListSessions() ([]SessionSummary, error) {
	entries, err := os.ReadDir(e.sessionsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []SessionSummary{}, nil
		}
		return nil, err
	}

	var out []SessionSummary
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if !strings.HasSuffix(name, ".yaml") && !strings.HasSuffix(name, ".yml") {
			continue
		}
		id := strings.TrimSuffix(strings.TrimSuffix(name, ".yaml"), ".yml")
		g, _, err := e.LoadSession(id)
		if err != nil {
			continue
		}
		info, _ := ent.Info()
		updatedAt := ""
		if info != nil {
			updatedAt = info.ModTime().Format(time.RFC3339)
		}
		status := RunStatusIdle
		var waitingNodes, activeNodes []string
		if st, err := e.LoadRunState(id); err == nil && st != nil {
			status = st.Status
			waitingNodes = st.WaitingNodes
			activeNodes = st.ActiveNodes
			if st.UpdatedAt > updatedAt {
				updatedAt = st.UpdatedAt
			}
		}
		loopCnt := 0
		for _, ed := range g.Edges {
			if ed.Loop {
				loopCnt++
			}
		}
		out = append(out, SessionSummary{
			ID:           id,
			Title:        g.Title,
			Description:  g.Description,
			WorkingDir:   g.WorkingDir,
			NodeCount:    len(g.Nodes),
			EdgeCount:    len(g.Edges),
			LoopCount:    loopCnt,
			Status:       status,
			WaitingNodes: waitingNodes,
			ActiveNodes:  activeNodes,
			UpdatedAt:    updatedAt,
		})
	}

	rank := func(s RunStatus) int {
		switch s {
		case RunStatusWaitingHuman:
			return 0
		case RunStatusRunning:
			return 1
		case RunStatusFailed:
			return 2
		case RunStatusIdle:
			return 3
		default:
			return 4
		}
	}
	slices.SortFunc(out, func(a, b SessionSummary) int {
		if r := rank(a.Status) - rank(b.Status); r != 0 {
			return r
		}
		return strings.Compare(b.UpdatedAt, a.UpdatedAt)
	})
	return out, nil
}

func (e *Engine) LoadSession(rawID string) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	p := e.sessionFilePath(id)
	data, err := os.ReadFile(p)
	if err != nil {
		alt := filepath.Join(e.sessionsDir, id+".yml")
		if data2, err2 := os.ReadFile(alt); err2 == nil {
			data = data2
		} else {
			return nil, "", err
		}
	}
	var g SessionGraph
	if err := yaml.Unmarshal(data, &g); err != nil {
		return nil, "", fmt.Errorf("解析 YAML 失败: %w", err)
	}
	if err := g.Normalize(id); err != nil {
		return nil, "", err
	}
	g.ID = id
	return &g, string(data), nil
}

func (e *Engine) SaveSessionGraph(rawID string, g SessionGraph) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	g.ID = id
	if err := g.Normalize(id); err != nil {
		return nil, "", err
	}
	raw, err := yaml.Marshal(&g)
	if err != nil {
		return nil, "", err
	}
	p := e.sessionFilePath(id)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return nil, "", err
	}
	if err := os.Rename(tmp, p); err != nil {
		return nil, "", err
	}
	e.broadcast(SSEEvent{Type: "sessions_updated", SessionID: id})
	return &g, string(raw), nil
}

func (e *Engine) SaveSessionYAML(rawID, yamlText string) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	var g SessionGraph
	if err := yaml.Unmarshal([]byte(yamlText), &g); err != nil {
		return nil, "", fmt.Errorf("YAML 语法错误: %w", err)
	}
	g.ID = id
	if err := g.Normalize(id); err != nil {
		return nil, "", err
	}
	return e.SaveSessionGraph(id, g)
}

func (e *Engine) CreateSession(title, workingDir, templateID string) (*SessionGraph, string, error) {
	title = strings.TrimSpace(title)
	workDir := strings.TrimSpace(workingDir)
	if workDir == "" {
		workDir = e.defaultCwd
	}
	id := fmt.Sprintf("session-%s", time.Now().Format("20060102-150405"))
	for k := 1; k < 50; k++ {
		if _, err := os.Stat(e.sessionFilePath(id)); os.IsNotExist(err) {
			break
		}
		id = fmt.Sprintf("session-%s-%d", time.Now().Format("20060102-150405"), k)
	}

	if strings.TrimSpace(templateID) != "" {
		tpl, _, err := e.LoadTemplate(templateID)
		if err != nil {
			return nil, "", fmt.Errorf("读取模板 %q 失败: %w", templateID, err)
		}
		if title == "" {
			title = tpl.Title + " " + time.Now().Format("01-02 15:04")
		}
		cloned := SessionGraph{
			ID:          id,
			Title:       title,
			Description: tpl.Description,
			WorkingDir:  workDir,
			MaxSteps:    tpl.MaxSteps,
			Contexts:    slices.Clone(tpl.Contexts),
			Nodes:       slices.Clone(tpl.Nodes),
			Edges:       slices.Clone(tpl.Edges),
		}
		return e.SaveSessionGraph(id, cloned)
	}

	if title == "" {
		title = "新任务 " + time.Now().Format("01-02 15:04")
	}

	starter := SessionGraph{
		ID:         id,
		Title:      title,
		WorkingDir: workDir,
		MaxSteps:   DefaultMaxSteps,
		Nodes: []NodeSpec{
			{
				ID:      "step_1",
				Name:    "Codex 节点",
				Kind:    NodeKindAgent,
				Harness: "codex",
				Effort:  "high",
				Prompt:  "",
				X:       120,
				Y:       180,
			},
		},
		Edges: []EdgeSpec{},
	}
	return e.SaveSessionGraph(id, starter)
}

func (e *Engine) DeleteSession(rawID string) error {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return err
	}
	e.StopRun(id)
	_ = os.Remove(e.sessionFilePath(id))
	_ = os.Remove(filepath.Join(e.sessionsDir, id+".yml"))
	_ = os.Remove(e.runStateFilePath(id))
	e.broadcast(SSEEvent{Type: "sessions_updated", SessionID: id})
	return nil
}

func (e *Engine) LoadRunState(rawID string) (*RunState, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(e.runStateFilePath(id))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var st RunState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

func (e *Engine) saveRunState(st *RunState) error {
	if st == nil {
		return nil
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	p := e.runStateFilePath(st.SessionID)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

// StartFileWatcher polls ~/.dagu/sessions, ~/.dagu/templates, and ~/.dagu/presets/nodes.yaml
// every 1.2s to broadcast external YAML edits made by local CLI agents to browser tabs.
func (e *Engine) StartFileWatcher(ctx context.Context) {
	scanDir := func(dir string, prev map[string]int64) (map[string]int64, bool, string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return prev, false, ""
		}
		curr := make(map[string]int64, len(entries))
		changedID := ""
		changed := false
		for _, ent := range entries {
			if ent.IsDir() {
				continue
			}
			n := ent.Name()
			if !strings.HasSuffix(n, ".yaml") && !strings.HasSuffix(n, ".yml") {
				continue
			}
			info, err := ent.Info()
			if err != nil {
				continue
			}
			mt := info.ModTime().UnixNano()
			curr[n] = mt
			if old, ok := prev[n]; !ok || old != mt {
				changed = true
				changedID = strings.TrimSuffix(strings.TrimSuffix(n, ".yaml"), ".yml")
			}
		}
		if len(curr) != len(prev) {
			changed = true
		}
		return curr, changed, changedID
	}

	go func() {
		ticker := time.NewTicker(1200 * time.Millisecond)
		defer ticker.Stop()
		prevSessions := make(map[string]int64)
		prevTemplates := make(map[string]int64)
		var prevPresetsMtime int64
		initialized := false

		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				var sChanged, tChanged bool
				var sID, tID string
				prevSessions, sChanged, sID = scanDir(e.sessionsDir, prevSessions)
				prevTemplates, tChanged, tID = scanDir(e.templatesDir, prevTemplates)

				var curPresetsMtime int64
				if info, err := os.Stat(e.presetsFile); err == nil {
					curPresetsMtime = info.ModTime().UnixNano()
				}
				pChanged := curPresetsMtime != prevPresetsMtime
				prevPresetsMtime = curPresetsMtime

				if initialized {
					if sChanged {
						e.broadcast(SSEEvent{Type: "sessions_updated", SessionID: sID})
					}
					if tChanged {
						e.broadcast(SSEEvent{Type: "templates_updated", SessionID: tID})
					}
					if pChanged {
						e.broadcast(SSEEvent{Type: "presets_updated"})
					}
				}
				initialized = true

				// Also live-sync external CLI terminal turns back into idle/waiting Sessions
				// so manual `agy -r` / `codex resume` edits automatically reflect on the canvas!
				for name := range prevSessions {
					id := strings.TrimSuffix(strings.TrimSuffix(name, ".yaml"), ".yml")
					e.mu.Lock()
					_, active := e.activeRuns[id]
					e.mu.Unlock()
					if active {
						continue
					}
					if g, _, lErr := e.LoadSession(id); lErr == nil {
						st, _ := e.LoadRunState(id)
						if nextSt, synced := e.syncExternalCLISessionOutputs(g, st); synced && nextSt != nil {
							_ = e.saveRunState(nextSt)
							e.broadcast(SSEEvent{Type: "run_updated", SessionID: id})
						}
					}
				}
			}
		}
	}()
}

// MountRoutes registers the /sessionflow REST & SSE endpoints onto a chi.Router.
func (e *Engine) MountRoutes(r chi.Router) {
	r.Get("/sessions", e.handleListSessions)
	r.Post("/sessions", e.handleCreateSession)
	r.Get("/events", e.handleSSE)
	r.Get("/fs-list", e.handleListLocalFS)
	r.Get("/cli-sessions", e.handleListCLISessions)

	r.Get("/presets/nodes", e.handleListNodePresets)
	r.Post("/presets/nodes", e.handleUpsertNodePreset)
	r.Delete("/presets/nodes/{presetId}", e.handleDeleteNodePreset)

	r.Get("/templates", e.handleListTemplates)
	r.Post("/templates", e.handleCreateTemplate)
	r.Route("/templates/{id}", func(r chi.Router) {
		r.Get("/", e.handleGetTemplate)
		r.Put("/", e.handlePutTemplate)
		r.Delete("/", e.handleDeleteTemplate)
	})

	r.Route("/sessions/{id}", func(r chi.Router) {
		r.Get("/", e.handleGetSession)
		r.Put("/", e.handlePutSession)
		r.Delete("/", e.handleDeleteSession)
		r.Post("/start", e.handleStartRun)
		r.Post("/nodes/{nodeId}/run", e.handleRunSingleNode)
		r.Post("/stop", e.handleStopRun)
		r.Post("/reset", e.handleResetRun)
		r.Post("/human/{nodeId}", e.handleHumanDecision)
	})
}

func writeHTTPJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeHTTPErr(w http.ResponseWriter, code int, err error) {
	writeHTTPJSON(w, code, map[string]any{"message": err.Error()})
}

func (e *Engine) handleListSessions(w http.ResponseWriter, _ *http.Request) {
	list, err := e.ListSessions()
	if err != nil {
		writeHTTPErr(w, http.StatusInternalServerError, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"sessions":    list,
		"sessionsDir": e.sessionsDir,
	})
}

func (e *Engine) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Title      string `json:"title"`
		WorkingDir string `json:"workingDir"`
		TemplateID string `json:"templateId"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	g, yml, err := e.CreateSession(body.Title, body.WorkingDir, body.TemplateID)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusCreated, map[string]any{
		"graph": g,
		"yaml":  yml,
	})
}

func (e *Engine) handleGetSession(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	g, yml, err := e.LoadSession(id)
	if err != nil {
		status := http.StatusBadRequest
		if os.IsNotExist(err) {
			status = http.StatusNotFound
		}
		writeHTTPErr(w, status, err)
		return
	}
	runState, _ := e.LoadRunState(id)
	e.mu.Lock()
	_, active := e.activeRuns[g.ID]
	e.mu.Unlock()
	if !active {
		if nextSt, synced := e.syncExternalCLISessionOutputs(g, runState); synced && nextSt != nil {
			runState = nextSt
			_ = e.saveRunState(runState)
		}
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"graph":    g,
		"yaml":     yml,
		"runState": runState,
		"filePath": e.sessionFilePath(g.ID),
	})
}

func (e *Engine) handlePutSession(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var body struct {
		Graph *SessionGraph `json:"graph"`
		YAML  string        `json:"yaml"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	var (
		g   *SessionGraph
		yml string
		err error
	)
	if body.Graph != nil {
		g, yml, err = e.SaveSessionGraph(id, *body.Graph)
	} else {
		g, yml, err = e.SaveSessionYAML(id, body.YAML)
	}
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	runState, _ := e.LoadRunState(id)
	e.mu.Lock()
	_, active := e.activeRuns[g.ID]
	e.mu.Unlock()
	if !active {
		if nextSt, synced := e.syncExternalCLISessionOutputs(g, runState); synced && nextSt != nil {
			runState = nextSt
			_ = e.saveRunState(runState)
		}
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"graph":    g,
		"yaml":     yml,
		"runState": runState,
	})
}

func (e *Engine) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := e.DeleteSession(id); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (e *Engine) handleStartRun(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	var body struct {
		FromNodeID string `json:"fromNodeId"`
		KeepState  bool   `json:"keepState"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	st, err := e.StartRun(id, strings.TrimSpace(body.FromNodeID), body.KeepState)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"runState": st})
}

func (e *Engine) handleRunSingleNode(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	nodeID := strings.TrimSpace(chi.URLParam(r, "nodeId"))
	st, err := e.RunSingleNode(id, nodeID)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"runState": st})
}

func (e *Engine) handleStopRun(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	e.StopRun(id)
	st, _ := e.LoadRunState(id)
	writeHTTPJSON(w, http.StatusOK, map[string]any{"runState": st})
}

func (e *Engine) handleResetRun(w http.ResponseWriter, r *http.Request) {
	id, err := sanitizeSessionID(chi.URLParam(r, "id"))
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	e.StopRun(id)
	_ = os.Remove(e.runStateFilePath(id))
	e.broadcast(SSEEvent{Type: "run_updated", SessionID: id})
	writeHTTPJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (e *Engine) handleHumanDecision(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	nodeID := chi.URLParam(r, "nodeId")
	var req HumanDecisionRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	st, err := e.SubmitHumanDecision(id, nodeID, req)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"runState": st})
}

func (e *Engine) handleSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	ch, unsub := e.Subscribe()
	defer unsub()

	helloRaw, _ := json.Marshal(map[string]string{
		"type":   "hello",
		"bootId": e.bootID,
	})
	_, _ = fmt.Fprintf(w, "data: %s\n\n", helloRaw)
	flusher.Flush()

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-keepalive.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		case ev, ok := <-ch:
			if !ok {
				return
			}
			raw, _ := json.Marshal(ev)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", raw)
			flusher.Flush()
		}
	}
}
