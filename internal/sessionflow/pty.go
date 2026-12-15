// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/coder/websocket"
	"github.com/creack/pty"
)

type ptyWSMessage struct {
	Type string `json:"type"` // "input" | "output" | "resize" | "close" | "error"
	Data string `json:"data,omitempty"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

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

// handleAgentResumePTY upgrades to a WebSocket and attaches an interactive PTY
// directly running `agy --dangerously-skip-permissions -r <sessionId>` or
// `codex resume -s danger-full-access <sessionId>` so the user can inspect or
// interact with a running/paused Agent node live inside the canvas.
func (e *Engine) handleAgentResumePTY(w http.ResponseWriter, r *http.Request) {
	harness := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("harness")))
	if harness == "" {
		harness = "codex"
	}
	if harness != "codex" && harness != "agy" {
		http.Error(w, "仅支持 codex 或 agy", http.StatusBadRequest)
		return
	}

	sessionID, err := sanitizeSessionID(r.URL.Query().Get("sessionId"))
	if err != nil {
		http.Error(w, "无效的 CLI sessionId", http.StatusBadRequest)
		return
	}

	bin := resolveLocalBin(harness)
	if bin == "" {
		http.Error(w, fmt.Sprintf("本机未找到 %s CLI", harness), http.StatusNotFound)
		return
	}

	workDir := strings.TrimSpace(r.URL.Query().Get("cwd"))
	if workDir == "" {
		workDir = e.defaultCwd
	}
	if strings.HasPrefix(workDir, "~/") {
		if home, hErr := os.UserHomeDir(); hErr == nil {
			workDir = filepath.Join(home, workDir[2:])
		}
	}
	if info, stErr := os.Stat(workDir); stErr != nil || !info.IsDir() {
		workDir = e.defaultCwd
	}

	var args []string
	if harness == "agy" {
		args = []string{"--dangerously-skip-permissions", "-r", sessionID}
	} else {
		args = []string{"resume", "-s", "danger-full-access", sessionID}
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	defer func() {
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
	}()

	cmd := exec.Command(bin, args...) //nolint:gosec
	cmd.Dir = workDir
	env := append(
		os.Environ(),
		"PATH="+extendedPath(),
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
	)
	if harness == "codex" {
		env = maybeInjectProxy(env)
	}
	cmd.Env = env

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Rows: 30, Cols: 110})
	if err != nil {
		errPayload, _ := json.Marshal(ptyWSMessage{
			Type: "error",
			Data: "启动交互终端失败: " + err.Error(),
		})
		_ = conn.Write(r.Context(), websocket.MessageText, errPayload)
		return
	}

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var writeMu sync.Mutex
	sendWS := func(msg ptyWSMessage) error {
		raw, mErr := json.Marshal(msg)
		if mErr != nil {
			return mErr
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		wCtx, wCancel := context.WithTimeout(ctx, 4*time.Second)
		defer wCancel()
		return conn.Write(wCtx, websocket.MessageText, raw)
	}

	procDone := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(procDone)
		cancel()
	}()

	// Pump PTY -> WebSocket
	go func() {
		buf := make([]byte, 8192)
		for {
			n, rErr := ptmx.Read(buf)
			if n > 0 {
				if wErr := sendWS(ptyWSMessage{
					Type: "output",
					Data: base64.StdEncoding.EncodeToString(buf[:n]),
				}); wErr != nil {
					cancel()
					return
				}
			}
			if rErr != nil {
				cancel()
				return
			}
		}
	}()

	// Pump WebSocket -> PTY
	go func() {
		for {
			_, raw, rErr := conn.Read(ctx)
			if rErr != nil {
				cancel()
				return
			}
			var msg ptyWSMessage
			if json.Unmarshal(raw, &msg) != nil {
				continue
			}
			switch msg.Type {
			case "input":
				if decoded, dErr := base64.StdEncoding.DecodeString(msg.Data); dErr == nil && len(decoded) > 0 {
					_, _ = ptmx.Write(decoded)
				}
			case "resize":
				if msg.Cols > 0 && msg.Cols <= 500 && msg.Rows > 0 && msg.Rows <= 500 {
					_ = pty.Setsize(ptmx, &pty.Winsize{
						Cols: uint16(msg.Cols), //nolint:gosec
						Rows: uint16(msg.Rows), //nolint:gosec
					})
				}
			case "close":
				cancel()
				return
			}
		}
	}()

	<-ctx.Done()
	_ = ptmx.Close()

	if cmd.Process != nil {
		select {
		case <-procDone:
		default:
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGHUP)
			select {
			case <-procDone:
			case <-time.After(1200 * time.Millisecond):
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				<-procDone
			}
		}
	}
}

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

type TranscriptEntry struct {
	Index     int      `json:"index"`
	Timestamp string   `json:"timestamp,omitempty"`
	Kind      string   `json:"kind"` // "user" | "assistant" | "tool_call" | "tool_result" | "thought"
	Title     string   `json:"title,omitempty"`
	Text      string   `json:"text,omitempty"`
	Tools     []string `json:"tools,omitempty"`
}

// handleGetCLITranscript tails the on-disk transcript of a running or completed
// AGY (~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl)
// or Codex (~/.codex/sessions/.../*<id>.jsonl) session without spawning a
// second conflicting CLI TUI process.
func (e *Engine) handleGetCLITranscript(w http.ResponseWriter, r *http.Request) {
	harness := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("harness")))
	if harness == "" {
		harness = "codex"
	}
	sessionID, err := sanitizeSessionID(r.URL.Query().Get("sessionId"))
	if err != nil {
		writeHTTPErr(w, http.StatusBadRequest, err)
		return
	}

	var (
		entries  []TranscriptEntry
		filePath string
	)
	if harness == "agy" {
		entries, filePath = readAgyTranscriptTail(sessionID, 80)
	} else {
		entries, filePath = readCodexTranscriptTail(sessionID, 80)
	}
	writeHTTPJSON(w, http.StatusOK, map[string]any{
		"entries":  entries,
		"filePath": filePath,
	})
}

func readAgyTranscriptTail(sessionID string, maxEntries int) ([]TranscriptEntry, string) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, ""
	}
	p := filepath.Join(home, ".gemini", "antigravity-cli", "brain", sessionID, ".system_generated", "logs", "transcript.jsonl")
	f, err := os.Open(p)
	if err != nil {
		return nil, p
	}
	defer func() { _ = f.Close() }()

	var rawLines []string
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		rawLines = append(rawLines, scanner.Text())
	}
	start := 0
	if len(rawLines) > maxEntries {
		start = len(rawLines) - maxEntries
	}

	var out []TranscriptEntry
	for _, line := range rawLines[start:] {
		var row struct {
			StepIndex int    `json:"step_index"`
			Type      string `json:"type"`
			CreatedAt string `json:"created_at"`
			Content   string `json:"content"`
			ToolCalls []struct {
				Name string          `json:"name"`
				Args json.RawMessage `json:"args"`
			} `json:"tool_calls"`
		}
		if json.Unmarshal([]byte(line), &row) != nil {
			continue
		}
		switch row.Type {
		case "USER_INPUT":
			txt := row.Content
			if _, after, ok := strings.Cut(txt, "<USER_REQUEST>"); ok {
				if before, _, ok2 := strings.Cut(after, "</USER_REQUEST>"); ok2 {
					txt = before
				}
			}
			out = append(out, TranscriptEntry{
				Index:     row.StepIndex,
				Timestamp: row.CreatedAt,
				Kind:      "user",
				Title:     "输入指令",
				Text:      truncateRunes(strings.TrimSpace(txt), 600),
			})
		case "PLANNER_RESPONSE":
			var toolSummaries []string
			for _, tc := range row.ToolCalls {
				argSummary := summarizeToolArgs(tc.Name, tc.Args)
				if argSummary != "" {
					toolSummaries = append(toolSummaries, tc.Name+"("+argSummary+")")
				} else {
					toolSummaries = append(toolSummaries, tc.Name)
				}
			}
			txt := strings.TrimSpace(row.Content)
			if txt != "" || len(toolSummaries) > 0 {
				kind := "assistant"
				if txt == "" && len(toolSummaries) > 0 {
					kind = "tool_call"
				}
				out = append(out, TranscriptEntry{
					Index:     row.StepIndex,
					Timestamp: row.CreatedAt,
					Kind:      kind,
					Title:     "AGY",
					Text:      truncateRunes(txt, 1500),
					Tools:     toolSummaries,
				})
			}
		case "GENERIC":
			txt := strings.TrimSpace(row.Content)
			// Strip leading Created At / Completed At timestamps for cleaner reading
			var cleaned []string
			for _, ln := range strings.Split(txt, "\n") {
				if strings.HasPrefix(ln, "Created At:") || strings.HasPrefix(ln, "Completed At:") {
					continue
				}
				cleaned = append(cleaned, ln)
			}
			body := strings.TrimSpace(strings.Join(cleaned, "\n"))
			if body != "" && body != "OK" {
				out = append(out, TranscriptEntry{
					Index:     row.StepIndex,
					Timestamp: row.CreatedAt,
					Kind:      "tool_result",
					Title:     "工具输出",
					Text:      truncateRunes(body, 500),
				})
			}
		}
	}
	return out, p
}

func summarizeToolArgs(toolName string, raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	for _, key := range []string{"Path", "CommandLine", "toolSummary", "query", "TargetFile"} {
		if v, ok := m[key]; ok {
			if s, ok2 := v.(string); ok2 && strings.TrimSpace(s) != "" {
				return truncateRunes(strings.TrimSpace(s), 72)
			}
		}
	}
	_ = toolName
	return ""
}

func readCodexTranscriptTail(sessionID string, maxEntries int) ([]TranscriptEntry, string) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, ""
	}
	root := filepath.Join(home, ".codex", "sessions")
	var matchedPath string
	var matchedMtime time.Time
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil || d.IsDir() || !strings.Contains(d.Name(), sessionID) {
			return nil
		}
		if info, iErr := d.Info(); iErr == nil && info.ModTime().After(matchedMtime) {
			matchedMtime = info.ModTime()
			matchedPath = p
		}
		return nil
	})
	if matchedPath == "" {
		return nil, ""
	}
	f, err := os.Open(matchedPath)
	if err != nil {
		return nil, matchedPath
	}
	defer func() { _ = f.Close() }()

	var all []TranscriptEntry
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	idx := 0
	for scanner.Scan() {
		idx++
		var row struct {
			Timestamp string `json:"timestamp"`
			Type      string `json:"type"`
			Payload   struct {
				Type      string `json:"type"`
				Role      string `json:"role"`
				Name      string `json:"name"`
				Arguments string `json:"arguments"`
				Output    string `json:"output"`
				Summary   []struct {
					Text string `json:"text"`
				} `json:"summary"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"payload"`
		}
		if json.Unmarshal(scanner.Bytes(), &row) != nil {
			continue
		}
		pl := row.Payload
		switch pl.Type {
		case "message":
			var parts []string
			for _, c := range pl.Content {
				t := strings.TrimSpace(c.Text)
				if t == "" || strings.HasPrefix(t, "<environment") || strings.HasPrefix(t, "# AGENTS.md") || strings.HasPrefix(t, "<permissions") || strings.HasPrefix(t, "<skills_instructions") {
					continue
				}
				parts = append(parts, t)
			}
			joined := strings.TrimSpace(strings.Join(parts, "\n"))
			if joined != "" && (pl.Role == "user" || pl.Role == "assistant") {
				title := "Codex"
				if pl.Role == "user" {
					title = "输入指令"
				}
				all = append(all, TranscriptEntry{
					Index:     idx,
					Timestamp: row.Timestamp,
					Kind:      pl.Role,
					Title:     title,
					Text:      truncateRunes(joined, 1500),
				})
			}
		case "reasoning":
			var sums []string
			for _, s := range pl.Summary {
				if strings.TrimSpace(s.Text) != "" {
					sums = append(sums, strings.TrimSpace(s.Text))
				}
			}
			if len(sums) > 0 {
				all = append(all, TranscriptEntry{
					Index:     idx,
					Timestamp: row.Timestamp,
					Kind:      "thought",
					Title:     "思考",
					Text:      truncateRunes(strings.Join(sums, "\n"), 600),
				})
			}
		case "function_call":
			if pl.Name != "" {
				all = append(all, TranscriptEntry{
					Index:     idx,
					Timestamp: row.Timestamp,
					Kind:      "tool_call",
					Title:     "调用工具",
					Tools:     []string{pl.Name + "(" + truncateRunes(strings.TrimSpace(pl.Arguments), 80) + ")"},
				})
			}
		}
	}
	if len(all) > maxEntries {
		all = all[len(all)-maxEntries:]
	}
	return all, matchedPath
}
