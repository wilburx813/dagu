// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/goccy/go-yaml"
)

type TemplateSummary struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	NodeCount   int    `json:"nodeCount"`
	EdgeCount   int    `json:"edgeCount"`
	LoopCount   int    `json:"loopCount"`
	UpdatedAt   string `json:"updatedAt"`
}

func (e *Engine) templateFilePath(id string) string {
	return filepath.Join(e.templatesDir, id+".yaml")
}

// --- Node Presets CRUD ---

func normalizeNodePreset(p *NodePreset, fallbackID string) error {
	p.ID = strings.TrimSpace(p.ID)
	if p.ID == "" {
		p.ID = fallbackID
	}
	id, err := sanitizeSessionID(p.ID)
	if err != nil {
		return err
	}
	p.ID = id
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" {
		p.Name = p.ID
	}
	if p.Kind == "" {
		p.Kind = NodeKindAgent
	}
	if p.Kind != NodeKindAgent && p.Kind != NodeKindHuman {
		return fmt.Errorf("预制节点仅支持 agent 或 human 类型")
	}
	if p.Kind == NodeKindAgent {
		h := strings.ToLower(strings.TrimSpace(p.Harness))
		if h == "" {
			h = "codex"
		}
		if h != "codex" && h != "agy" {
			return fmt.Errorf("预制节点 harness %q 不受支持（仅支持 codex 或 agy）", p.Harness)
		}
		p.Harness = h
	} else {
		p.Harness = ""
		p.Model = ""
		p.Effort = ""
	}
	return nil
}

func (e *Engine) ListNodePresets() ([]NodePreset, error) {
	data, err := os.ReadFile(e.presetsFile)
	if err != nil {
		if os.IsNotExist(err) {
			return []NodePreset{}, nil
		}
		return nil, err
	}
	var wrapper NodePresetsFile
	if err := yaml.Unmarshal(data, &wrapper); err != nil {
		// Also tolerate bare YAML array if edited manually
		var list []NodePreset
		if err2 := yaml.Unmarshal(data, &list); err2 != nil {
			return nil, fmt.Errorf("解析预制节点 YAML 失败: %w", err)
		}
		wrapper.Presets = list
	}
	if wrapper.Presets == nil {
		return []NodePreset{}, nil
	}
	out := make([]NodePreset, 0, len(wrapper.Presets))
	for i := range wrapper.Presets {
		p := wrapper.Presets[i]
		if err := normalizeNodePreset(&p, fmt.Sprintf("preset-%d", i+1)); err == nil {
			out = append(out, p)
		}
	}
	return out, nil
}

func (e *Engine) writeNodePresets(list []NodePreset) error {
	if list == nil {
		list = []NodePreset{}
	}
	raw, err := yaml.Marshal(&NodePresetsFile{Presets: list})
	if err != nil {
		return err
	}
	tmp := e.presetsFile + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, e.presetsFile)
}

func (e *Engine) UpsertNodePreset(p NodePreset) ([]NodePreset, NodePreset, error) {
	list, err := e.ListNodePresets()
	if err != nil {
		list = []NodePreset{}
	}
	fallbackID := fmt.Sprintf("preset-%s", time.Now().Format("20060102-150405"))
	if strings.TrimSpace(p.ID) == "" {
		prefix := "human"
		if p.Kind == "" || p.Kind == NodeKindAgent {
			if strings.EqualFold(p.Harness, "agy") {
				prefix = "agy"
			} else {
				prefix = "codex"
			}
		}
		fallbackID = fmt.Sprintf("%s-%s", prefix, time.Now().Format("0102-150405"))
	}
	if err := normalizeNodePreset(&p, fallbackID); err != nil {
		return nil, NodePreset{}, err
	}

	replaced := false
	for i := range list {
		if list[i].ID == p.ID {
			list[i] = p
			replaced = true
			break
		}
	}
	if !replaced {
		list = append(list, p)
	}
	if err := e.writeNodePresets(list); err != nil {
		return nil, NodePreset{}, err
	}
	e.broadcast(SSEEvent{Type: "presets_updated"})
	return list, p, nil
}

func (e *Engine) DeleteNodePreset(rawID string) ([]NodePreset, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, err
	}
	list, err := e.ListNodePresets()
	if err != nil {
		return nil, err
	}
	next := make([]NodePreset, 0, len(list))
	for _, item := range list {
		if item.ID != id {
			next = append(next, item)
		}
	}
	if err := e.writeNodePresets(next); err != nil {
		return nil, err
	}
	e.broadcast(SSEEvent{Type: "presets_updated"})
	return next, nil
}

// --- Session Templates CRUD (~/.dagu/templates/*.yaml) ---

func (e *Engine) ListTemplates() ([]TemplateSummary, error) {
	entries, err := os.ReadDir(e.templatesDir)
	if err != nil {
		if os.IsNotExist(err) {
			return []TemplateSummary{}, nil
		}
		return nil, err
	}
	var out []TemplateSummary
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if !strings.HasSuffix(name, ".yaml") && !strings.HasSuffix(name, ".yml") {
			continue
		}
		id := strings.TrimSuffix(strings.TrimSuffix(name, ".yaml"), ".yml")
		g, _, err := e.LoadTemplate(id)
		if err != nil {
			continue
		}
		info, _ := ent.Info()
		updatedAt := ""
		if info != nil {
			updatedAt = info.ModTime().Format(time.RFC3339)
		}
		loopCnt := 0
		for _, ed := range g.Edges {
			if ed.Loop {
				loopCnt++
			}
		}
		out = append(out, TemplateSummary{
			ID:          id,
			Title:       g.Title,
			Description: g.Description,
			NodeCount:   len(g.Nodes),
			EdgeCount:   len(g.Edges),
			LoopCount:   loopCnt,
			UpdatedAt:   updatedAt,
		})
	}
	slices.SortFunc(out, func(a, b TemplateSummary) int {
		if c := strings.Compare(b.UpdatedAt, a.UpdatedAt); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out, nil
}

func (e *Engine) LoadTemplate(rawID string) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	p := e.templateFilePath(id)
	data, err := os.ReadFile(p)
	if err != nil {
		alt := filepath.Join(e.templatesDir, id+".yml")
		if data2, err2 := os.ReadFile(alt); err2 == nil {
			data = data2
		} else {
			return nil, "", err
		}
	}
	var g SessionGraph
	if err := yaml.Unmarshal(data, &g); err != nil {
		return nil, "", fmt.Errorf("解析模板 YAML 失败: %w", err)
	}
	if err := g.Normalize(id); err != nil {
		return nil, "", err
	}
	g.ID = id
	return &g, string(data), nil
}

func (e *Engine) SaveTemplateGraph(rawID string, g SessionGraph) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	g.ID = id
	// Templates remain workspace-agnostic; sessions get working_dir on instantiation.
	g.WorkingDir = ""
	if err := g.Normalize(id); err != nil {
		return nil, "", err
	}
	raw, err := yaml.Marshal(&g)
	if err != nil {
		return nil, "", err
	}
	p := e.templateFilePath(id)
	tmp := p + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return nil, "", err
	}
	if err := os.Rename(tmp, p); err != nil {
		return nil, "", err
	}
	e.broadcast(SSEEvent{Type: "templates_updated", SessionID: id})
	return &g, string(raw), nil
}

func (e *Engine) SaveTemplateYAML(rawID, yamlText string) (*SessionGraph, string, error) {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return nil, "", err
	}
	var g SessionGraph
	if err := yaml.Unmarshal([]byte(yamlText), &g); err != nil {
		return nil, "", fmt.Errorf("模板 YAML 语法错误: %w", err)
	}
	g.ID = id
	return e.SaveTemplateGraph(id, g)
}

func (e *Engine) CreateTemplate(rawID, title, description, sourceSessionID string, graph *SessionGraph) (*SessionGraph, string, error) {
	var base SessionGraph
	if graph != nil {
		base = *graph
	} else if strings.TrimSpace(sourceSessionID) != "" {
		src, _, err := e.LoadSession(sourceSessionID)
		if err != nil {
			return nil, "", fmt.Errorf("读取源 Session 失败: %w", err)
		}
		base = *src
	} else {
		base = SessionGraph{
			MaxSteps: DefaultMaxSteps,
			Nodes: []NodeSpec{
				{
					ID:      "codex_1",
					Name:    "Codex 节点",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "high",
					X:       120,
					Y:       180,
				},
				{
					ID:   "human_1",
					Name: "人类节点",
					Kind: NodeKindHuman,
					X:    440,
					Y:    180,
				},
			},
			Edges: []EdgeSpec{
				{From: "codex_1", To: "human_1"},
			},
		}
	}

	if strings.TrimSpace(title) != "" {
		base.Title = strings.TrimSpace(title)
	}
	if strings.TrimSpace(base.Title) == "" {
		base.Title = "新模板 " + time.Now().Format("01-02 15:04")
	}
	if strings.TrimSpace(description) != "" {
		base.Description = strings.TrimSpace(description)
	}

	id := strings.TrimSpace(rawID)
	if id == "" {
		id = fmt.Sprintf("tpl-%s", time.Now().Format("20060102-150405"))
		for k := 1; k < 50; k++ {
			if _, err := os.Stat(e.templateFilePath(id)); os.IsNotExist(err) {
				break
			}
			id = fmt.Sprintf("tpl-%s-%d", time.Now().Format("20060102-150405"), k)
		}
	}
	return e.SaveTemplateGraph(id, base)
}

func (e *Engine) DeleteTemplate(rawID string) error {
	id, err := sanitizeSessionID(rawID)
	if err != nil {
		return err
	}
	_ = os.Remove(e.templateFilePath(id))
	_ = os.Remove(filepath.Join(e.templatesDir, id+".yml"))
	e.broadcast(SSEEvent{Type: "templates_updated", SessionID: id})
	return nil
}

// --- HTTP Handlers for Presets & Templates ---

func (e *Engine) handleListNodePresets(w http.ResponseWriter, _ *http.Request) {
	list, err := e.ListNodePresets()
	if err != nil {
		writeHTTPErr(w, http.StatusInternalServerError, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"presets":     list,
		"presetsFile": e.presetsFile,
	})
}

func (e *Engine) handleUpsertNodePreset(w http.ResponseWriter, r *http.Request) {
	var body NodePreset
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	list, saved, err := e.UpsertNodePreset(body)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"preset":  saved,
		"presets": list,
	})
}

func (e *Engine) handleDeleteNodePreset(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "presetId")
	list, err := e.DeleteNodePreset(id)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"presets": list,
	})
}

func (e *Engine) handleListTemplates(w http.ResponseWriter, _ *http.Request) {
	list, err := e.ListTemplates()
	if err != nil {
		writeHTTPErr(w, http.StatusInternalServerError, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"templates":    list,
		"templatesDir": e.templatesDir,
	})
}

func (e *Engine) handleCreateTemplate(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID              string        `json:"id"`
		Title           string        `json:"title"`
		Description     string        `json:"description"`
		SourceSessionID string        `json:"sourceSessionId"`
		Graph           *SessionGraph `json:"graph"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	g, yml, err := e.CreateTemplate(body.ID, body.Title, body.Description, body.SourceSessionID, body.Graph)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusCreated, map[string]any{
		"graph":    g,
		"yaml":     yml,
		"filePath": e.templateFilePath(g.ID),
	})
}

func (e *Engine) handleGetTemplate(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	g, yml, err := e.LoadTemplate(id)
	if err != nil {
		status := http.StatusBadRequest
		if os.IsNotExist(err) {
			status = http.StatusNotFound
		}
		writeHTTPErr(w, status, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"graph":    g,
		"yaml":     yml,
		"filePath": e.templateFilePath(g.ID),
	})
}

func (e *Engine) handlePutTemplate(w http.ResponseWriter, r *http.Request) {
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
		g, yml, err = e.SaveTemplateGraph(id, *body.Graph)
	} else {
		g, yml, err = e.SaveTemplateYAML(id, body.YAML)
	}
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"graph":    g,
		"yaml":     yml,
		"filePath": e.templateFilePath(g.ID),
	})
}

func (e *Engine) handleDeleteTemplate(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if err := e.DeleteTemplate(id); err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type localFSEntry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	IsDir bool   `json:"isDir"`
}

func (e *Engine) handleListLocalFS(w http.ResponseWriter, r *http.Request) {
	dir := strings.TrimSpace(r.URL.Query().Get("dir"))
	if dir == "" {
		dir = e.defaultCwd
	}
	if strings.HasPrefix(dir, "~/") || dir == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			if dir == "~" {
				dir = home
			} else {
				dir = filepath.Join(home, dir[2:])
			}
		}
	}
	dir = filepath.Clean(dir)
	info, err := os.Stat(dir)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, fmt.Errorf("无法读取目录 %q: %w", dir, err))
		return
	}
	if !info.IsDir() {
		dir = filepath.Dir(dir)
	}

	rawEntries, err := os.ReadDir(dir)
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}

	skip := map[string]bool{
		".git":         true,
		".DS_Store":    true,
		"node_modules": true,
	}
	var out []localFSEntry
	for _, ent := range rawEntries {
		name := ent.Name()
		if skip[name] {
			continue
		}
		out = append(out, localFSEntry{
			Name:  name,
			Path:  filepath.Join(dir, name),
			IsDir: ent.IsDir(),
		})
	}
	slices.SortFunc(out, func(a, b localFSEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name))
	})
	if len(out) > 200 {
		out = out[:200]
	}

	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"dir":     dir,
		"parent":  filepath.Dir(dir),
		"entries": out,
	})
}
