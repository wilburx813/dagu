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
