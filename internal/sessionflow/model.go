// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"fmt"
	"strings"
)

type NodeKind string

const (
	NodeKindAgent NodeKind = "agent"
	NodeKindHuman NodeKind = "human"
	NodeKindShell NodeKind = "shell"
)

const (
	DefaultMaxSteps    = 40
	DefaultEdgeMaxLoop = 5
)

// ContextNote is a lightweight persistent context note inside a Session
// (e.g. a spec file path, PR link, reference repo directory + short guidance).
// When Global is true, it is injected into all Agent nodes in the Session;
// otherwise it is injected only into Agent nodes that list its ID in NodeSpec.Contexts.
type ContextNote struct {
	ID      string `yaml:"id" json:"id"`
	Title   string `yaml:"title" json:"title"`
	Content string `yaml:"content" json:"content"`
	Global  bool   `yaml:"global,omitempty" json:"global,omitempty"`
}

// SessionGraph is the clean, human- and agent-friendly YAML representation of a
// cyclic/branching multi-agent workflow stored in ~/.dagu/sessions/<id>.yaml
// (and reusable as a Session Template in ~/.dagu/templates/<id>.yaml).
type SessionGraph struct {
	ID          string        `yaml:"id,omitempty" json:"id"`
	Title       string        `yaml:"title" json:"title"`
	Description string        `yaml:"description,omitempty" json:"description,omitempty"`
	WorkingDir  string        `yaml:"working_dir,omitempty" json:"workingDir,omitempty"`
	MaxSteps    int           `yaml:"max_steps,omitempty" json:"maxSteps,omitempty"`
	Contexts    []ContextNote `yaml:"contexts,omitempty" json:"contexts,omitempty"`
	Nodes       []NodeSpec    `yaml:"nodes" json:"nodes"`
	Edges       []EdgeSpec    `yaml:"edges" json:"edges"`
}

// NodePreset is a reusable node definition stored in ~/.dagu/presets/nodes.yaml
// that can be dragged or clicked directly into any Session or Template canvas.
type NodePreset struct {
	ID             string   `yaml:"id" json:"id"`
	Name           string   `yaml:"name" json:"name"`
	Description    string   `yaml:"description,omitempty" json:"description,omitempty"`
	Kind           NodeKind `yaml:"kind" json:"kind"`
	Harness        string   `yaml:"harness,omitempty" json:"harness,omitempty"`
	Model          string   `yaml:"model,omitempty" json:"model,omitempty"`
	Effort         string   `yaml:"effort,omitempty" json:"effort,omitempty"`
	Prompt         string   `yaml:"prompt,omitempty" json:"prompt,omitempty"`
	Contexts       []string `yaml:"contexts,omitempty" json:"contexts,omitempty"`
	IsolateContext bool     `yaml:"isolate_context,omitempty" json:"isolateContext,omitempty"`
}

type NodePresetsFile struct {
	Presets []NodePreset `yaml:"presets" json:"presets"`
}

type NodeSpec struct {
	ID             string   `yaml:"id" json:"id"`
	Name           string   `yaml:"name" json:"name"`
	Kind           NodeKind `yaml:"kind" json:"kind"`
	Harness        string   `yaml:"harness,omitempty" json:"harness,omitempty"` // "codex" | "agy"
	Model          string   `yaml:"model,omitempty" json:"model,omitempty"`
	Effort         string   `yaml:"effort,omitempty" json:"effort,omitempty"` // "low" | "medium" | "high" | "xhigh" | "max"
	Sandbox        string   `yaml:"sandbox,omitempty" json:"sandbox,omitempty"`
	SessionID      string   `yaml:"session_id,omitempty" json:"sessionId,omitempty"`
	Prompt         string   `yaml:"prompt,omitempty" json:"prompt,omitempty"`
	Contexts       []string `yaml:"contexts,omitempty" json:"contexts,omitempty"`
	IsolateContext bool     `yaml:"isolate_context,omitempty" json:"isolateContext,omitempty"`
	X              float64  `yaml:"x,omitempty" json:"x,omitempty"`
	Y              float64  `yaml:"y,omitempty" json:"y,omitempty"`
}

type EdgeSpec struct {
	ID        string `yaml:"id,omitempty" json:"id"`
	From      string `yaml:"from" json:"from"`
	To        string `yaml:"to" json:"to"`
	Label     string `yaml:"label,omitempty" json:"label,omitempty"`
	Condition string `yaml:"condition,omitempty" json:"condition,omitempty"` // "" | "route" | "exit_ok" | "exit_err"
	Loop      bool   `yaml:"loop,omitempty" json:"loop,omitempty"`
	MaxLoops  int    `yaml:"max_loops,omitempty" json:"maxLoops,omitempty"`
}

type RunStatus string

const (
	RunStatusIdle         RunStatus = "idle"
	RunStatusRunning      RunStatus = "running"
	RunStatusWaitingHuman RunStatus = "waiting_human"
	RunStatusSucceeded    RunStatus = "succeeded"
	RunStatusFailed       RunStatus = "failed"
	RunStatusStopped      RunStatus = "stopped"
)

type NodeTurnRecord struct {
	Round       int      `json:"round"`
	StartedAt   string   `json:"startedAt"`
	FinishedAt  string   `json:"finishedAt,omitempty"`
	TriggeredBy []string `json:"triggeredBy,omitempty"`
	HandoffIn   string   `json:"handoffIn,omitempty"`
	Output      string   `json:"output"`
	Log         string   `json:"log,omitempty"`
	ChosenNext  []string `json:"chosenNext,omitempty"`
	Error       string   `json:"error,omitempty"`
}

type NodeRunState struct {
	NodeID       string           `json:"nodeId"`
	Status       RunStatus        `json:"status"`
	Iterations   int              `json:"iterations"`
	CLISessionID string           `json:"cliSessionId,omitempty"`
	TmuxSession  string           `json:"tmuxSession,omitempty"`
	LatestOutput string           `json:"latestOutput,omitempty"`
	LatestLog    string           `json:"latestLog,omitempty"`
	LatestError  string           `json:"latestError,omitempty"`
	PendingFrom  []string         `json:"pendingFrom,omitempty"`
	History      []NodeTurnRecord `json:"history,omitempty"`
}

type RunState struct {
	RunID        string                   `json:"runId"`
	SessionID    string                   `json:"sessionId"`
	Status       RunStatus                `json:"status"`
	StartedAt    string                   `json:"startedAt,omitempty"`
	UpdatedAt    string                   `json:"updatedAt,omitempty"`
	FinishedAt   string                   `json:"finishedAt,omitempty"`
	Error        string                   `json:"error,omitempty"`
	TotalSteps   int                      `json:"totalSteps"`
	ActiveNodes  []string                 `json:"activeNodes"`
	WaitingNodes []string                 `json:"waitingNodes"`
	NodeStates   map[string]*NodeRunState `json:"nodeStates"`
	EdgeCounts   map[string]int           `json:"edgeCounts"`
}

// Normalize validates and fills canonical defaults on a SessionGraph.
func (g *SessionGraph) Normalize(fallbackID string) error {
	if strings.TrimSpace(g.ID) == "" {
		g.ID = fallbackID
	}
	if strings.TrimSpace(g.Title) == "" {
		g.Title = g.ID
	}
	if g.MaxSteps <= 0 {
		g.MaxSteps = DefaultMaxSteps
	}
	if g.Nodes == nil {
		g.Nodes = []NodeSpec{}
	}
	if g.Edges == nil {
		g.Edges = []EdgeSpec{}
	}

	ctxSet := make(map[string]bool, len(g.Contexts))
	for i := range g.Contexts {
		c := &g.Contexts[i]
		c.ID = strings.TrimSpace(c.ID)
		if c.ID == "" || ctxSet[c.ID] {
			for k := 1; ; k++ {
				cand := fmt.Sprintf("ctx_%d", i+k)
				if !ctxSet[cand] {
					c.ID = cand
					break
				}
			}
		}
		ctxSet[c.ID] = true
		c.Title = strings.TrimSpace(c.Title)
		if c.Title == "" {
			c.Title = c.ID
		}
	}

	nodeSet := make(map[string]bool, len(g.Nodes))
	for i := range g.Nodes {
		n := &g.Nodes[i]
		n.ID = strings.TrimSpace(n.ID)
		if n.ID == "" {
			return fmt.Errorf("第 %d 个节点缺少 id", i+1)
		}
		if nodeSet[n.ID] {
			return fmt.Errorf("重复的节点 id: %q", n.ID)
		}
		nodeSet[n.ID] = true
		if strings.TrimSpace(n.Name) == "" {
			n.Name = n.ID
		}
		switch n.Kind {
		case NodeKindAgent, NodeKindHuman, NodeKindShell:
		case "":
			n.Kind = NodeKindAgent
		default:
			return fmt.Errorf("节点 %q 的 kind %q 无效（可选 agent | human | shell）", n.ID, n.Kind)
		}
		if n.Kind == NodeKindAgent {
			h := strings.ToLower(strings.TrimSpace(n.Harness))
			if h == "" {
				h = "codex"
			}
			if h != "codex" && h != "agy" {
				return fmt.Errorf("节点 %q 的 harness %q 不受支持（仅支持 codex 或 agy）", n.ID, n.Harness)
			}
			n.Harness = h
		}
		if len(n.Contexts) > 0 {
			seenCtx := make(map[string]bool, len(n.Contexts))
			cleanCtx := make([]string, 0, len(n.Contexts))
			for _, cid := range n.Contexts {
				cid = strings.TrimSpace(cid)
				if cid != "" && ctxSet[cid] && !seenCtx[cid] {
					seenCtx[cid] = true
					cleanCtx = append(cleanCtx, cid)
				}
			}
			n.Contexts = cleanCtx
		}
	}

	edgeIDs := make(map[string]bool, len(g.Edges))
	for i := range g.Edges {
		e := &g.Edges[i]
		e.From = strings.TrimSpace(e.From)
		e.To = strings.TrimSpace(e.To)
		if !nodeSet[e.From] {
			return fmt.Errorf("连线起点 %q 不存在", e.From)
		}
		if !nodeSet[e.To] {
			return fmt.Errorf("连线终点 %q 不存在", e.To)
		}
		if strings.TrimSpace(e.ID) == "" || edgeIDs[e.ID] {
			base := fmt.Sprintf("%s->%s", e.From, e.To)
			cand := base
			for k := 2; edgeIDs[cand]; k++ {
				cand = fmt.Sprintf("%s#%d", base, k)
			}
			e.ID = cand
		}
		edgeIDs[e.ID] = true
		if e.From == e.To {
			e.Loop = true
		}
	}

	autoDetectBackEdges(g)
	for i := range g.Edges {
		if g.Edges[i].Loop && g.Edges[i].MaxLoops <= 0 {
			g.Edges[i].MaxLoops = DefaultEdgeMaxLoop
		}
	}
	return nil
}

// autoDetectBackEdges iteratively breaks all directed cycles among non-loop
// edges by marking the most backward-pointing edge in each cycle (by node
// declaration/layout order, prioritizing outgoing edges from human nodes) as
// `Loop = true`. This preserves natural entry nodes in multi-branch parallel +
// multi-loop graphs without requiring authors to annotate `loop: true`.
func autoDetectBackEdges(g *SessionGraph) {
	nodeIdx := make(map[string]int, len(g.Nodes))
	isHuman := make(map[string]bool, len(g.Nodes))
	for i, n := range g.Nodes {
		nodeIdx[n.ID] = i
		if n.Kind == NodeKindHuman {
			isHuman[n.ID] = true
		}
	}

	for range len(g.Edges) + 1 {
		cyc := findOneCycle(g, nodeIdx)
		if len(cyc) == 0 {
			return
		}
		bestEdge := cyc[0]
		bestScore := backEdgeScore(g.Edges[bestEdge], nodeIdx, isHuman)
		for _, ei := range cyc[1:] {
			if sc := backEdgeScore(g.Edges[ei], nodeIdx, isHuman); sc > bestScore {
				bestScore = sc
				bestEdge = ei
			}
		}
		g.Edges[bestEdge].Loop = true
	}
}

func backEdgeScore(e EdgeSpec, nodeIdx map[string]int, isHuman map[string]bool) int {
	jump := nodeIdx[e.From] - nodeIdx[e.To]
	score := jump * 10
	if jump >= 0 {
		score += 1000
	}
	if isHuman[e.From] {
		score += 500
	}
	if strings.TrimSpace(e.Label) != "" {
		score += 50
	}
	return score
}

func findOneCycle(g *SessionGraph, nodeIdx map[string]int) []int {
	adj := make(map[string][]int, len(g.Nodes))
	for i, e := range g.Edges {
		if !e.Loop {
			adj[e.From] = append(adj[e.From], i)
		}
	}
	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	color := make(map[string]int, len(g.Nodes))
	parentNode := make(map[string]string, len(g.Nodes))
	parentEdge := make(map[string]int, len(g.Nodes))

	var found []int
	var dfs func(u string) bool
	dfs = func(u string) bool {
		color[u] = visiting
		for _, ei := range adj[u] {
			v := g.Edges[ei].To
			if color[v] == visiting {
				cyc := []int{ei}
				cur := u
				for cur != v {
					cyc = append(cyc, parentEdge[cur])
					cur = parentNode[cur]
				}
				found = cyc
				return true
			}
			if color[v] == unvisited {
				parentNode[v] = u
				parentEdge[v] = ei
				if dfs(v) {
					return true
				}
			}
		}
		color[u] = visited
		return false
	}

	for _, n := range g.Nodes {
		if color[n.ID] == unvisited && nodeIdx[n.ID] >= 0 {
			if dfs(n.ID) {
				return found
			}
		}
	}
	return nil
}
