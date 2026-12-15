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

// EnsureDefaultLibrary seeds starter Node Presets (~/.dagu/presets/nodes.yaml)
// and starter Session Templates (~/.dagu/templates/*.yaml) on first boot when
// those paths do not yet exist.
func (e *Engine) EnsureDefaultLibrary() {
	if _, err := os.Stat(e.presetsFile); os.IsNotExist(err) {
		_ = e.writeNodePresets(defaultStarterNodePresets())
	}

	entries, err := os.ReadDir(e.templatesDir)
	if err == nil {
		hasYAML := false
		for _, ent := range entries {
			if !ent.IsDir() && (strings.HasSuffix(ent.Name(), ".yaml") || strings.HasSuffix(ent.Name(), ".yml")) {
				hasYAML = true
				break
			}
		}
		if !hasYAML {
			for _, tpl := range defaultStarterTemplates() {
				_, _, _ = e.SaveTemplateGraph(tpl.ID, tpl)
			}
		}
	}
}

func defaultStarterNodePresets() []NodePreset {
	return []NodePreset{
		{
			ID:          "codex-architect",
			Name:        "Codex · 架构方案",
			Description: "梳理模块结构，给出简洁清晰的架构与实现方案",
			Kind:        NodeKindAgent,
			Harness:     "codex",
			Effort:      "high",
			Prompt:      "梳理相关代码结构，给出简洁清晰的实现方案、关键改动点与取舍。",
		},
		{
			ID:          "codex-implementer",
			Name:        "Codex · 编码落地",
			Description: "按上游拍板方案与反馈意见完成代码实现与自测",
			Kind:        NodeKindAgent,
			Harness:     "codex",
			Effort:      "xhigh",
			Prompt:      "按照上游确认的方案与修改意见完成代码改动，并做好自测验证。",
		},
		{
			ID:          "agy-critic",
			Name:        "AGY · 独立挑刺",
			Description: "独立审视边界漏洞、性能隐患或过度设计",
			Kind:        NodeKindAgent,
			Harness:     "agy",
			Effort:      "high",
			Prompt:      "独立审视上游方案或代码改动，指出边界问题、潜在风险或更优雅的实现方式。",
		},
		{
			ID:          "agy-researcher",
			Name:        "AGY · 代码调研",
			Description: "快速定位调用链与关键文件，输出结构化上下文",
			Kind:        NodeKindAgent,
			Harness:     "agy",
			Effort:      "medium",
			Prompt:      "快速定位相关模块、调用链与关键文件，输出简洁清晰的结构化调研摘要。",
		},
		{
			ID:          "human-gate",
			Name:        "人类拍板 / 打回",
			Description: "人工审阅上游输出，选择继续流转或打回任意节点循环",
			Kind:        NodeKindHuman,
			Prompt:      "审阅上游输出，确认继续或填写修改意见跳回上游节点继续迭代。",
		},
	}
}

func defaultStarterTemplates() []SessionGraph {
	return []SessionGraph{
		{
			ID:          "dual-review-loop",
			Title:       "双模型方案对撞 + 人类多分支拍板",
			Description: "Codex 与 AGY 并行分析后收敛汇总，人类可一键放行落地或打回任意上游循环迭代",
			MaxSteps:    DefaultMaxSteps,
			Nodes: []NodeSpec{
				{
					ID:      "codex_plan",
					Name:    "方案设计",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "high",
					Prompt:  "给出核心架构与执行方案。",
					X:       100,
					Y:       100,
				},
				{
					ID:      "agy_review",
					Name:    "独立挑刺",
					Kind:    NodeKindAgent,
					Harness: "agy",
					Effort:  "high",
					Prompt:  "审视潜在风险、边界条件与更优解法。",
					X:       100,
					Y:       280,
				},
				{
					ID:      "summary",
					Name:    "方案汇总",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "medium",
					Prompt:  "综合上游两份分析，收敛出一份清晰可执行的方案。",
					X:       430,
					Y:       190,
				},
				{
					ID:     "human_gate",
					Name:   "人类拍板",
					Kind:   NodeKindHuman,
					Prompt: "确认进入实现，或带着修改意见跳回任意上游节点循环迭代。",
					X:      750,
					Y:      190,
				},
				{
					ID:      "implement",
					Name:    "落地执行",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "xhigh",
					Prompt:  "按照拍板方案与人类补充意见完成实现与验证。",
					X:       1070,
					Y:       190,
				},
			},
			Edges: []EdgeSpec{
				{From: "codex_plan", To: "summary"},
				{From: "agy_review", To: "summary"},
				{From: "summary", To: "human_gate"},
				{From: "human_gate", To: "implement", Label: "确认通过"},
				{From: "human_gate", To: "codex_plan", Label: "打回重做方案", Loop: true, MaxLoops: 5},
				{From: "human_gate", To: "summary", Label: "打回重新汇总", Loop: true, MaxLoops: 5},
			},
		},
		{
			ID:          "plan-approve-iterate",
			Title:       "方案拍板 → 编码实现 → 验收循环",
			Description: "先出方案经人工拍板再写代码，最后经 AGY 复核与人工验收，不满意随时打回重改",
			MaxSteps:    DefaultMaxSteps,
			Nodes: []NodeSpec{
				{
					ID:      "plan",
					Name:    "调研与方案",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "high",
					Prompt:  "调研代码库并给出改动方案与涉及文件。",
					X:       100,
					Y:       180,
				},
				{
					ID:     "approve_plan",
					Name:   "拍板方案",
					Kind:   NodeKindHuman,
					Prompt: "确认方案可行性，或补充约束打回调整方案。",
					X:      400,
					Y:      180,
				},
				{
					ID:      "implement",
					Name:    "编码实现",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "xhigh",
					Prompt:  "按拍板方案与补充意见完成代码实现与自测。",
					X:       700,
					Y:       180,
				},
				{
					ID:      "review",
					Name:    "AGY 质量审查",
					Kind:    NodeKindAgent,
					Harness: "agy",
					Effort:  "high",
					Prompt:  "检查代码改动的正确性、边界条件与整洁度。",
					X:       1000,
					Y:       180,
				},
				{
					ID:     "final_accept",
					Name:   "人工验收",
					Kind:   NodeKindHuman,
					Prompt: "审阅实现与审查意见，验收完成或打回编码节点继续修改。",
					X:      1300,
					Y:      180,
				},
			},
			Edges: []EdgeSpec{
				{From: "plan", To: "approve_plan"},
				{From: "approve_plan", To: "implement", Label: "方案通过"},
				{From: "approve_plan", To: "plan", Label: "打回改方案", Loop: true, MaxLoops: 5},
				{From: "implement", To: "review"},
				{From: "review", To: "final_accept"},
				{From: "final_accept", To: "implement", Label: "打回继续修改", Loop: true, MaxLoops: 5},
			},
		},
		{
			ID:          "codex-agy-pingpong",
			Title:       "Codex 实现 ↔ AGY 自动挑刺闭环",
			Description: "Codex 实现后由 AGY 自动审查，发现问题自动带 [[NEXT: implement]] 回跳修复，收敛后交由人工终审",
			MaxSteps:    DefaultMaxSteps,
			Nodes: []NodeSpec{
				{
					ID:      "implement",
					Name:    "Codex 实现与修复",
					Kind:    NodeKindAgent,
					Harness: "codex",
					Effort:  "xhigh",
					Prompt:  "完成目标任务或根据上游审查意见逐项修复问题。",
					X:       120,
					Y:       180,
				},
				{
					ID:      "auto_critic",
					Name:    "AGY 自动审查路由",
					Kind:    NodeKindAgent,
					Harness: "agy",
					Effort:  "high",
					Prompt:  "严格审查上游实现。若仍有明显缺陷需要继续修复，列出具体修改点并在末尾单独输出 [[NEXT: implement]]；若质量达标可交付人工确认，则在末尾输出 [[NEXT: human_final]]。",
					X:       470,
					Y:       180,
				},
				{
					ID:     "human_final",
					Name:   "人类终审",
					Kind:   NodeKindHuman,
					Prompt: "查看收敛结果，确认完成或人工打回继续微调。",
					X:      820,
					Y:      180,
				},
			},
			Edges: []EdgeSpec{
				{From: "implement", To: "auto_critic"},
				{From: "auto_critic", To: "implement", Label: "发现问题自动回修", Loop: true, MaxLoops: 4},
				{From: "auto_critic", To: "human_final", Label: "审查通过"},
				{From: "human_final", To: "implement", Label: "人工补充打回", Loop: true, MaxLoops: 4},
			},
		},
	}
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
