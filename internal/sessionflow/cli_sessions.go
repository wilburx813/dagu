// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// LocalCLISessionSummary represents an existing local Codex or AGY CLI session
// discovered on disk (~/.codex/sessions or ~/.gemini/antigravity-cli/brain).
type LocalCLISessionSummary struct {
	ID        string `json:"id"`
	Harness   string `json:"harness"`
	Title     string `json:"title"`
	Cwd       string `json:"cwd,omitempty"`
	UpdatedAt string `json:"updatedAt"`
}

var uuidSuffixRe = regexp.MustCompile(`([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})`)

func (e *Engine) handleListCLISessions(w http.ResponseWriter, r *http.Request) {
	harness := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("harness")))
	var out []LocalCLISessionSummary
	if harness == "" || harness == "codex" {
		out = append(out, discoverRecentCodexSessions(15)...)
	}
	if harness == "" || harness == "agy" {
		out = append(out, discoverRecentAgySessions(15)...)
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"sessions": out,
	})
}

func discoverRecentAgySessions(limit int) []LocalCLISessionSummary {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	brainDir := filepath.Join(home, ".gemini", "antigravity-cli", "brain")
	entries, err := os.ReadDir(brainDir)
	if err != nil {
		return nil
	}

	type cand struct {
		id    string
		path  string
		mtime time.Time
	}
	var cands []cand
	for _, ent := range entries {
		if !ent.IsDir() || !uuidSuffixRe.MatchString(ent.Name()) {
			continue
		}
		tp := filepath.Join(brainDir, ent.Name(), ".system_generated", "logs", "transcript.jsonl")
		if info, stErr := os.Stat(tp); stErr == nil {
			cands = append(cands, cand{id: ent.Name(), path: tp, mtime: info.ModTime()})
		}
	}
	slices.SortFunc(cands, func(a, b cand) int {
		return b.mtime.Compare(a.mtime)
	})
	if len(cands) > limit {
		cands = cands[:limit]
	}

	out := make([]LocalCLISessionSummary, 0, len(cands))
	for _, c := range cands {
		title := extractAgyFirstPrompt(c.path)
		if title == "" {
			title = c.id
		}
		out = append(out, LocalCLISessionSummary{
			ID:        c.id,
			Harness:   "agy",
			Title:     title,
			UpdatedAt: c.mtime.Format(time.RFC3339),
		})
	}
	return out
}

func extractAgyFirstPrompt(transcriptPath string) string {
	f, err := os.Open(transcriptPath)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 32*1024), 2*1024*1024)
	linesRead := 0
	for scanner.Scan() && linesRead < 25 {
		linesRead++
		var row struct {
			Type    string `json:"type"`
			Content string `json:"content"`
		}
		if json.Unmarshal(scanner.Bytes(), &row) != nil || row.Type != "USER_INPUT" {
			continue
		}
		txt := row.Content
		if _, after, ok := strings.Cut(txt, "<USER_REQUEST>"); ok {
			if before, _, ok2 := strings.Cut(after, "</USER_REQUEST>"); ok2 {
				txt = before
			}
		}
		txt = strings.Join(strings.Fields(strings.TrimSpace(txt)), " ")
		if txt != "" {
			return truncateRunes(txt, 64)
		}
	}
	return ""
}

func discoverRecentCodexSessions(limit int) []LocalCLISessionSummary {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	root := filepath.Join(home, ".codex", "sessions")
	type cand struct {
		path  string
		mtime time.Time
	}
	var cands []cand
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		if info, iErr := d.Info(); iErr == nil {
			cands = append(cands, cand{path: p, mtime: info.ModTime()})
		}
		return nil
	})
	slices.SortFunc(cands, func(a, b cand) int {
		return b.mtime.Compare(a.mtime)
	})
	if len(cands) > limit*2 {
		cands = cands[:limit*2]
	}

	var out []LocalCLISessionSummary
	for _, c := range cands {
		if len(out) >= limit {
			break
		}
		id, cwd, title := extractCodexSessionMeta(c.path)
		if id == "" {
			if m := uuidSuffixRe.FindString(filepath.Base(c.path)); m != "" {
				id = m
			}
		}
		if id == "" {
			continue
		}
		if title == "" {
			title = id
		}
		out = append(out, LocalCLISessionSummary{
			ID:        id,
			Harness:   "codex",
			Title:     title,
			Cwd:       cwd,
			UpdatedAt: c.mtime.Format(time.RFC3339),
		})
	}
	return out
}

func extractCodexSessionMeta(jsonlPath string) (id, cwd, title string) {
	f, err := os.Open(jsonlPath)
	if err != nil {
		return "", "", ""
	}
	defer func() { _ = f.Close() }()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 32*1024), 2*1024*1024)
	linesRead := 0
	for scanner.Scan() && linesRead < 40 {
		linesRead++
		var row struct {
			Type    string `json:"type"`
			Payload struct {
				ID      string `json:"id"`
				Cwd     string `json:"cwd"`
				Type    string `json:"type"`
				Role    string `json:"role"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"payload"`
		}
		if json.Unmarshal(scanner.Bytes(), &row) != nil {
			continue
		}
		if row.Type == "session_meta" {
			if row.Payload.ID != "" {
				id = row.Payload.ID
			}
			if row.Payload.Cwd != "" {
				cwd = row.Payload.Cwd
			}
		}
		if title == "" && row.Payload.Type == "message" && row.Payload.Role == "user" {
			for _, item := range row.Payload.Content {
				t := strings.TrimSpace(item.Text)
				if t == "" || strings.HasPrefix(t, "<environment") || strings.HasPrefix(t, "# AGENTS.md") || strings.HasPrefix(t, "<permissions") {
					continue
				}
				title = truncateRunes(strings.Join(strings.Fields(t), " "), 64)
				break
			}
		}
		if id != "" && title != "" {
			break
		}
	}
	return id, cwd, title
}

func truncateRunes(s string, maxRunes int) string {
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}

// syncExternalCLISessionOutputs inspects on-disk transcripts for any Agent nodes
// bound to a local CLI session (`session_id` or `cliSessionId`). When the user
// manually `resume`s an Agent in their own terminal, its latest completed reply
// is automatically synced back into `NodeRunState.LatestOutput` so downstream
// workflow handoff ("从此流转") seamlessly picks up manual work without breaking the flow.
func (e *Engine) syncExternalCLISessionOutputs(g *SessionGraph, st *RunState) (*RunState, bool) {
	if g == nil {
		return st, false
	}
	changed := false
	for _, n := range g.Nodes {
		if n.Kind != NodeKindAgent {
			continue
		}
		var ns *NodeRunState
		if st != nil && st.NodeStates != nil {
			ns = st.NodeStates[n.ID]
		}
		if ns != nil && ns.Status == RunStatusRunning {
			continue
		}
		sid := strings.TrimSpace(n.SessionID)
		if sid == "" && ns != nil {
			sid = strings.TrimSpace(ns.CLISessionID)
		}
		if sid == "" {
			continue
		}

		diskReply := readLatestCLIReplyFromDisk(n.Harness, sid)
		if diskReply == "" {
			continue
		}
		cleanReply, _ := stripRouteTag(diskReply)
		if cleanReply == "" {
			continue
		}

		if st == nil {
			now := time.Now().Format(time.RFC3339)
			st = &RunState{
				RunID:        fmt.Sprintf("run-%d", time.Now().UnixMilli()),
				SessionID:    g.ID,
				Status:       RunStatusIdle,
				StartedAt:    now,
				UpdatedAt:    now,
				ActiveNodes:  []string{},
				WaitingNodes: []string{},
				NodeStates:   make(map[string]*NodeRunState, len(g.Nodes)),
				EdgeCounts:   make(map[string]int),
			}
		}
		if st.NodeStates == nil {
			st.NodeStates = make(map[string]*NodeRunState, len(g.Nodes))
		}
		if ns == nil {
			ns = &NodeRunState{
				NodeID: n.ID,
				Status: RunStatusSucceeded,
			}
			st.NodeStates[n.ID] = ns
		}
		if ns.LatestOutput != cleanReply || ns.CLISessionID != sid {
			ns.CLISessionID = sid
			ns.LatestOutput = cleanReply
			if ns.Iterations == 0 {
				ns.Iterations = 1
			}
			if ns.Status == RunStatusIdle || ns.Status == RunStatusFailed {
				ns.Status = RunStatusSucceeded
				ns.LatestError = ""
			}
			st.UpdatedAt = time.Now().Format(time.RFC3339)
			changed = true
		}
	}
	return st, changed
}

func readLatestCLIReplyFromDisk(harness, sessionID string) string {
	if strings.TrimSpace(sessionID) == "" {
		return ""
	}
	if strings.EqualFold(strings.TrimSpace(harness), "agy") {
		return readLatestAgyReply(sessionID)
	}
	return readLatestCodexReply(sessionID)
}

func readLatestAgyReply(sessionID string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	logsDir := filepath.Join(home, ".gemini", "antigravity-cli", "brain", sessionID, ".system_generated", "logs")
	p := filepath.Join(logsDir, "transcript_full.jsonl")
	if _, stErr := os.Stat(p); stErr != nil {
		p = filepath.Join(logsDir, "transcript.jsonl")
	}
	f, err := os.Open(p)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	var latest string
	for scanner.Scan() {
		var row struct {
			Type      string          `json:"type"`
			Status    string          `json:"status"`
			Content   string          `json:"content"`
			ToolCalls json.RawMessage `json:"tool_calls"`
		}
		if json.Unmarshal(scanner.Bytes(), &row) != nil {
			continue
		}
		if row.Type != "PLANNER_RESPONSE" || row.Status != "DONE" {
			continue
		}
		tcTrim := strings.TrimSpace(string(row.ToolCalls))
		if tcTrim != "" && tcTrim != "null" && tcTrim != "[]" {
			continue
		}
		if txt := strings.TrimSpace(row.Content); txt != "" {
			latest = txt
		}
	}
	return latest
}

func readLatestCodexReply(sessionID string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	root := filepath.Join(home, ".codex", "sessions")
	var bestPath string
	var bestMtime time.Time
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") || !strings.Contains(d.Name(), sessionID) {
			return nil
		}
		if info, iErr := d.Info(); iErr == nil && info.ModTime().After(bestMtime) {
			bestMtime = info.ModTime()
			bestPath = p
		}
		return nil
	})
	if bestPath == "" {
		return ""
	}
	f, err := os.Open(bestPath)
	if err != nil {
		return ""
	}
	defer func() { _ = f.Close() }()

	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	var latest string
	for scanner.Scan() {
		var row struct {
			Type    string `json:"type"`
			Payload struct {
				Type             string `json:"type"`
				Role             string `json:"role"`
				LastAgentMessage string `json:"last_agent_message"`
				Content          []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"payload"`
		}
		if json.Unmarshal(scanner.Bytes(), &row) != nil {
			continue
		}
		pl := row.Payload
		if row.Type == "event_msg" && pl.Type == "task_complete" && strings.TrimSpace(pl.LastAgentMessage) != "" {
			latest = strings.TrimSpace(pl.LastAgentMessage)
			continue
		}
		if row.Type == "response_item" && pl.Type == "message" && pl.Role == "assistant" {
			var parts []string
			for _, c := range pl.Content {
				if t := strings.TrimSpace(c.Text); t != "" {
					parts = append(parts, t)
				}
			}
			if len(parts) > 0 {
				latest = strings.Join(parts, "\n")
			}
		}
	}
	return latest
}
