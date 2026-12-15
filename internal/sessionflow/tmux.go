// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const daguTmuxSocket = "dagu"

var (
	safeTmuxNameRe     = regexp.MustCompile(`^[A-Za-z0-9_]{1,120}$`)
	agyLogConvRe       = regexp.MustCompile(`(?:Streaming conversation|Created conversation|GetConversationDetail: found conversation|Sending user message to conversation)\s+([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})`)
	agyBgTaskStartRe   = regexp.MustCompile(`Tool is running as a background task with task id:\s*([^\s\r\n]+)`)
	agyBgTaskEndRe     = regexp.MustCompile(`Task id "([^"]+)" (?:finished|failed|was canceled)`)
)

// TmuxSessionName builds a deterministic, collision-free tmux session name
// containing only [A-Za-z0-9_] (avoiding '.' and ':' which tmux interprets as
// window/pane target separators).
func TmuxSessionName(flowSessionID, nodeID string) string {
	clean := func(s string, maxLen int) string {
		var b strings.Builder
		for _, r := range s {
			switch {
			case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'):
				b.WriteRune(r)
			default:
				b.WriteByte('_')
			}
			if b.Len() >= maxLen {
				break
			}
		}
		res := strings.Trim(b.String(), "_")
		if res == "" {
			return "x"
		}
		return res
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(flowSessionID + "\x00" + nodeID))
	return fmt.Sprintf("sf_%s_%s_%08x", clean(flowSessionID, 28), clean(nodeID, 24), h.Sum32())
}

func tmuxFlowPrefix(flowSessionID string) string {
	var b strings.Builder
	for _, r := range flowSessionID {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
		if b.Len() >= 28 {
			break
		}
	}
	res := strings.Trim(b.String(), "_")
	if res == "" {
		res = "x"
	}
	return "sf_" + res + "_"
}

func configureTmuxServer(tmuxBin string) {
	opts := [][]string{
		{"-L", daguTmuxSocket, "set-option", "-g", "status", "off"},
		{"-L", daguTmuxSocket, "set-option", "-g", "mouse", "on"},
		{"-L", daguTmuxSocket, "set-option", "-g", "escape-time", "10"},
		{"-L", daguTmuxSocket, "set-option", "-g", "history-limit", "50000"},
		{"-L", daguTmuxSocket, "set-option", "-g", "default-terminal", "xterm-256color"},
		{"-L", daguTmuxSocket, "set-window-option", "-g", "window-size", "latest"},
	}
	for _, args := range opts {
		_ = exec.Command(tmuxBin, args...).Run() //nolint:gosec
	}
}

func hasTmuxSession(tmuxBin, tmuxSession string) bool {
	if tmuxBin == "" || !safeTmuxNameRe.MatchString(tmuxSession) {
		return false
	}
	return exec.Command(tmuxBin, "-L", daguTmuxSocket, "has-session", "-t", tmuxSession).Run() == nil //nolint:gosec
}

func killTmuxSession(tmuxBin, tmuxSession string) {
	if tmuxBin == "" || !safeTmuxNameRe.MatchString(tmuxSession) {
		return
	}
	_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "kill-session", "-t", tmuxSession).Run() //nolint:gosec
}

func killAllFlowTmuxSessions(flowSessionID string, st *RunState) {
	tmuxBin := resolveLocalBin("tmux")
	if tmuxBin == "" {
		return
	}
	if st != nil {
		for _, ns := range st.NodeStates {
			if ns != nil && ns.TmuxSession != "" {
				killTmuxSession(tmuxBin, ns.TmuxSession)
			}
		}
	}
	prefix := tmuxFlowPrefix(flowSessionID)
	out, err := exec.Command(tmuxBin, "-L", daguTmuxSocket, "list-sessions", "-F", "#{session_name}").Output() //nolint:gosec
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		name := strings.TrimSpace(line)
		if strings.HasPrefix(name, prefix) {
			killTmuxSession(tmuxBin, name)
		}
	}
}

func isTmuxPaneDead(tmuxBin, tmuxSession string) (dead bool, exitCode int) {
	out, err := exec.Command(tmuxBin, "-L", daguTmuxSocket, "list-panes", "-t", tmuxSession, "-F", "#{pane_dead}|#{pane_dead_status}").Output() //nolint:gosec
	if err != nil {
		return true, 1
	}
	line := strings.TrimSpace(strings.Split(string(out), "\n")[0])
	parts := strings.SplitN(line, "|", 2)
	if len(parts) > 0 && parts[0] == "1" {
		code := 0
		if len(parts) == 2 {
			code, _ = strconv.Atoi(strings.TrimSpace(parts[1]))
		}
		return true, code
	}
	return false, 0
}

func captureTmuxPaneTail(tmuxBin, tmuxSession string, maxLines int) string {
	out, err := exec.Command(tmuxBin, "-L", daguTmuxSocket, "capture-pane", "-p", "-t", tmuxSession).Output() //nolint:gosec
	if err != nil {
		return ""
	}
	var nonEmpty []string
	for _, ln := range strings.Split(string(out), "\n") {
		if trimmed := strings.TrimRight(ln, " \t\r"); strings.TrimSpace(trimmed) != "" {
			nonEmpty = append(nonEmpty, trimmed)
		}
	}
	if len(nonEmpty) > maxLines {
		nonEmpty = nonEmpty[len(nonEmpty)-maxLines:]
	}
	return strings.Join(nonEmpty, "\n")
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func maybeAcceptFolderTrust(tmuxBin, tmuxSession string) bool {
	tail := captureTmuxPaneTail(tmuxBin, tmuxSession, 18)
	if (strings.Contains(tail, "Trust this folder?") && strings.Contains(tail, "Trust and continue")) ||
		(strings.Contains(tail, "Do you trust the contents of this project?") && strings.Contains(tail, "Yes, I trust this folder")) {
		_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "send-keys", "-t", tmuxSession, "Enter").Run() //nolint:gosec
		return true
	}
	return false
}

func watchAndAcceptFolderTrust(tmuxBin, tmuxSession string) {
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		time.Sleep(450 * time.Millisecond)
		if !hasTmuxSession(tmuxBin, tmuxSession) {
			return
		}
		if maybeAcceptFolderTrust(tmuxBin, tmuxSession) {
			return
		}
	}
}

// findExistingTmuxByCLISession checks if any live `tmux -L dagu` session is
// already hosting `cliSessionID` so opening a terminal never spawns a second
// conflicting CLI process ("Conversation already open" / "open in another app").
func (e *Engine) findExistingTmuxByCLISession(tmuxBin, cliSessionID string) string {
	if tmuxBin == "" || cliSessionID == "" {
		return ""
	}
	if entries, err := os.ReadDir(e.runsDir); err == nil {
		for _, ent := range entries {
			if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
				continue
			}
			raw, rErr := os.ReadFile(filepath.Join(e.runsDir, ent.Name()))
			if rErr != nil {
				continue
			}
			var st RunState
			if json.Unmarshal(raw, &st) != nil {
				continue
			}
			for _, ns := range st.NodeStates {
				if ns != nil && ns.CLISessionID == cliSessionID && hasTmuxSession(tmuxBin, ns.TmuxSession) {
					return ns.TmuxSession
				}
			}
		}
	}
	resumeSess := TmuxSessionName("resume", cliSessionID)
	if hasTmuxSession(tmuxBin, resumeSess) {
		return resumeSess
	}
	out, err := exec.Command(tmuxBin, "-L", daguTmuxSocket, "list-panes", "-a", "-F", "#{session_name}|#{pane_pid}").Output() //nolint:gosec
	if err == nil {
		for _, line := range strings.Split(string(out), "\n") {
			sessName, pidStr, ok := strings.Cut(strings.TrimSpace(line), "|")
			if !ok || sessName == "" || pidStr == "" {
				continue
			}
			psOut, psErr := exec.Command("ps", "-p", pidStr, "-o", "command=").Output() //nolint:gosec
			if psErr == nil && strings.Contains(string(psOut), cliSessionID) {
				return sessName
			}
		}
	}
	return ""
}

// startInteractiveResumeTmux ensures a detached tmux session exists for an
// existing CLI conversation (when opening Resume on a historical/external node
// whose tmux pane is not yet running).
func startInteractiveResumeTmux(tmuxBin, tmuxSession, harness, cliSessionID, workDir string) error {
	bin := resolveLocalBin(harness)
	if bin == "" {
		return fmt.Errorf("本机未找到 %s CLI", harness)
	}
	var cmdParts []string
	cmdParts = append(cmdParts, "export", "PATH="+shellSingleQuote(extendedPath()), "TERM=xterm-256color", "COLORTERM=truecolor")
	if harness == "codex" {
		for _, kv := range maybeInjectProxy(nil) {
			if k, v, ok := strings.Cut(kv, "="); ok {
				cmdParts = append(cmdParts, k+"="+shellSingleQuote(v))
			}
		}
	}
	var execParts []string
	execParts = append(execParts, "exec", shellSingleQuote(bin))
	if harness == "agy" {
		execParts = append(execParts, "--dangerously-skip-permissions", "-r", shellSingleQuote(cliSessionID))
	} else {
		execParts = append(execParts, "resume", "--dangerously-bypass-approvals-and-sandbox", shellSingleQuote(cliSessionID))
	}
	scriptCmd := strings.Join(cmdParts, " ") + "; " + strings.Join(execParts, " ")

	err := exec.Command(
		tmuxBin, "-L", daguTmuxSocket,
		"new-session", "-d", "-s", tmuxSession,
		"-x", "120", "-y", "36", "-c", workDir,
		"/bin/zsh", "-c", scriptCmd,
	).Run() //nolint:gosec
	if err != nil {
		return err
	}
	configureTmuxServer(tmuxBin)
	_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "off").Run() //nolint:gosec
	go watchAndAcceptFolderTrust(tmuxBin, tmuxSession)
	return nil
}

// runAgentInTmux runs a single automated turn inside a persistent interactive
// tmux TUI session (`agy -i` or `codex`), keeping the TUI alive after the turn
// completes so any browser xterm.js modal or VS Code terminal can attach
// directly into the real interactive CLI at any time.
func runAgentInTmux(
	ctx context.Context,
	tmuxBin, bin, harnessName string,
	req AgentExecRequest,
) (string, string, string, error) {
	tmuxSession := req.TmuxSession
	if !safeTmuxNameRe.MatchString(tmuxSession) {
		tmuxSession = TmuxSessionName("adhoc", harnessName)
	}

	tmpDir, err := os.MkdirTemp("", "dagu-sf-turn-*")
	if err != nil {
		return "", "", "", err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()

	promptFile := filepath.Join(tmpDir, "prompt.txt")
	if err := os.WriteFile(promptFile, []byte(req.Prompt), 0o600); err != nil {
		return "", "", "", err
	}
	agyLogFile := filepath.Join(tmpDir, "agy.log")

	// Build self-cleaning zsh launcher that loads PROMPT_CONTENT from file,
	// removes temporary prompt & launcher files, and execs the real interactive TUI.
	var script strings.Builder
	script.WriteString("#!/bin/zsh\n")
	script.WriteString("export PATH=" + shellSingleQuote(extendedPath()) + "\n")
	script.WriteString("export TERM='xterm-256color'\n")
	script.WriteString("export COLORTERM='truecolor'\n")
	if harnessName == "codex" {
		for _, kv := range maybeInjectProxy(os.Environ()) {
			if k, v, ok := strings.Cut(kv, "="); ok {
				ku := strings.ToUpper(k)
				if ku == "HTTP_PROXY" || ku == "HTTPS_PROXY" || ku == "ALL_PROXY" || ku == "NO_PROXY" {
					script.WriteString("export " + k + "=" + shellSingleQuote(v) + "\n")
				}
			}
		}
	}
	script.WriteString("PROMPT_FILE=" + shellSingleQuote(promptFile) + "\n")
	script.WriteString(`PROMPT_CONTENT="$(<"$PROMPT_FILE")"` + "\n")
	script.WriteString(`rm -f "$PROMPT_FILE" "$0"` + "\n")

	var cmdArgs []string
	cmdArgs = append(cmdArgs, "exec", shellSingleQuote(bin))
	switch harnessName {
	case "agy":
		cmdArgs = append(cmdArgs, "--dangerously-skip-permissions", "--log-file", shellSingleQuote(agyLogFile))
		if m := strings.TrimSpace(req.Model); m != "" {
			cmdArgs = append(cmdArgs, "--model", shellSingleQuote(m))
		}
		if ef := strings.TrimSpace(req.Effort); ef != "" {
			cmdArgs = append(cmdArgs, "--effort", shellSingleQuote(ef))
		}
		if req.PrevSessionID != "" {
			cmdArgs = append(cmdArgs, "--conversation", shellSingleQuote(req.PrevSessionID))
		}
		cmdArgs = append(cmdArgs, "-i", `"$PROMPT_CONTENT"`)

	case "codex":
		if req.PrevSessionID != "" {
			cmdArgs = append(cmdArgs, "resume")
		}
		cmdArgs = append(cmdArgs, "--dangerously-bypass-approvals-and-sandbox")
		if m := strings.TrimSpace(req.Model); m != "" {
			cmdArgs = append(cmdArgs, "-m", shellSingleQuote(m))
		}
		if ef := strings.TrimSpace(req.Effort); ef != "" {
			cmdArgs = append(cmdArgs, "-c", shellSingleQuote("model_reasoning_effort="+strconv.Quote(ef)))
		}
		if req.PrevSessionID != "" {
			cmdArgs = append(cmdArgs, shellSingleQuote(req.PrevSessionID))
		}
		cmdArgs = append(cmdArgs, `"$PROMPT_CONTENT"`)
	}
	script.WriteString(strings.Join(cmdArgs, " ") + "\n")

	launcherFile := filepath.Join(tmpDir, "launch.sh")
	if err := os.WriteFile(launcherFile, []byte(script.String()), 0o700); err != nil { //nolint:gosec
		return "", "", "", err
	}

	// Snapshot baseline log lines / existing rollout files BEFORE launching the new turn.
	turnStartTime := time.Now()
	var (
		cliSessionID       = strings.TrimSpace(req.PrevSessionID)
		baselineLines      int
		codexRolloutPath   string
		preExistingRollout map[string]bool
	)
	if harnessName == "agy" && cliSessionID != "" {
		baselineLines = countFileLines(resolveAgyTranscriptPath(cliSessionID))
	} else if harnessName == "codex" {
		if cliSessionID != "" {
			codexRolloutPath = findCodexRolloutByID(cliSessionID)
			if codexRolloutPath != "" {
				baselineLines = countFileLines(codexRolloutPath)
			}
		} else {
			preExistingRollout = snapshotCodexRolloutFiles()
		}
	}

	workDir := req.WorkDir
	if workDir == "" {
		workDir, _ = os.Getwd()
	}

	// Launch or seamlessly respawn inside the existing tmux pane (keeping any attached viewer connected!).
	if hasTmuxSession(tmuxBin, tmuxSession) {
		_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "on").Run() //nolint:gosec
		err = exec.Command(
			tmuxBin, "-L", daguTmuxSocket,
			"respawn-pane", "-k", "-t", tmuxSession, "-c", workDir,
			launcherFile,
		).Run() //nolint:gosec
	} else {
		err = exec.Command(
			tmuxBin, "-L", daguTmuxSocket,
			"new-session", "-d", "-s", tmuxSession,
			"-x", "120", "-y", "36", "-c", workDir,
			launcherFile,
		).Run() //nolint:gosec
		if err == nil {
			configureTmuxServer(tmuxBin)
			_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "on").Run() //nolint:gosec
		}
	}
	if err != nil {
		return "", "", "", fmt.Errorf("启动 tmux 交互会话失败: %w", err)
	}

	if req.OnProgress != nil {
		req.OnProgress(cliSessionID, tmuxSession)
	}

	promptProbe := buildPromptProbe(req.Prompt)
	reportedSID := cliSessionID
	agyQuietPolls := 0
	lastAgyTotalLines := -1
	folderTrustAccepted := false

	ticker := time.NewTicker(350 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			killTmuxSession(tmuxBin, tmuxSession)
			return "", cliSessionID, "", ctx.Err()

		case <-ticker.C:
			// Auto-accept one-time folder trust dialog in both AGY and Codex TUIs for new worktrees/repos.
			if !folderTrustAccepted && time.Since(turnStartTime) < 15*time.Second {
				if maybeAcceptFolderTrust(tmuxBin, tmuxSession) {
					folderTrustAccepted = true
				}
			}

			switch harnessName {
			case "agy":
				if cliSessionID == "" {
					if discovered := extractAgySessionIDFromLog(agyLogFile); discovered != "" {
						cliSessionID = discovered
					}
				}
				if cliSessionID != "" && cliSessionID != reportedSID {
					reportedSID = cliSessionID
					if req.OnProgress != nil {
						req.OnProgress(cliSessionID, tmuxSession)
					}
				}
				if cliSessionID != "" {
					tp := resolveAgyTranscriptPath(cliSessionID)
					lines := readLinesFrom(tp, baselineLines)
					totalLines := baselineLines + len(lines)
					st := inspectAgyTurnLines(lines)
					if st.canceled {
						_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "off").Run() //nolint:gosec
						return "", cliSessionID, "", fmt.Errorf("AGY 会话中的本轮执行已被取消")
					}
					if st.done {
						if totalLines == lastAgyTotalLines {
							agyQuietPolls++
						} else {
							lastAgyTotalLines = totalLines
							agyQuietPolls = 0
						}
						if agyQuietPolls >= 1 {
							_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "off").Run() //nolint:gosec
							return st.reply, cliSessionID, "", nil
						}
					} else {
						agyQuietPolls = 0
						lastAgyTotalLines = totalLines
					}
				}

			case "codex":
				if codexRolloutPath == "" {
					if cliSessionID != "" {
						codexRolloutPath = findCodexRolloutByID(cliSessionID)
					} else {
						foundPath, foundID := discoverNewCodexRollout(preExistingRollout, turnStartTime, req.WorkDir, promptProbe)
						if foundPath != "" {
							codexRolloutPath = foundPath
							if foundID != "" {
								cliSessionID = foundID
							}
						}
					}
				}
				if codexRolloutPath != "" && cliSessionID == "" {
					if id, _, _ := extractCodexSessionMeta(codexRolloutPath); id != "" {
						cliSessionID = id
					}
				}
				if cliSessionID != "" && cliSessionID != reportedSID {
					reportedSID = cliSessionID
					if req.OnProgress != nil {
						req.OnProgress(cliSessionID, tmuxSession)
					}
				}
				if codexRolloutPath != "" {
					lines := readLinesFrom(codexRolloutPath, baselineLines)
					st := inspectCodexTurnLines(lines)
					if st.aborted {
						_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "off").Run() //nolint:gosec
						return "", cliSessionID, "", fmt.Errorf("Codex 会话中的本轮执行被中止")
					}
					if st.done {
						_ = exec.Command(tmuxBin, "-L", daguTmuxSocket, "set-window-option", "-t", tmuxSession, "remain-on-exit", "off").Run() //nolint:gosec
						return st.reply, cliSessionID, "", nil
					}
				}
			}

			// Fast failure detection if the interactive TUI exited unexpectedly before completing the turn.
			if dead, exitCode := isTmuxPaneDead(tmuxBin, tmuxSession); dead {
				// Re-check transcript one last time in case completion flushed right as the TUI exited.
				if harnessName == "agy" && cliSessionID != "" {
					if st := inspectAgyTurnLines(readLinesFrom(resolveAgyTranscriptPath(cliSessionID), baselineLines)); st.done {
						killTmuxSession(tmuxBin, tmuxSession)
						return st.reply, cliSessionID, "", nil
					}
				} else if harnessName == "codex" && codexRolloutPath != "" {
					if st := inspectCodexTurnLines(readLinesFrom(codexRolloutPath, baselineLines)); st.done {
						killTmuxSession(tmuxBin, tmuxSession)
						return st.reply, cliSessionID, "", nil
					}
				}

				paneTail := captureTmuxPaneTail(tmuxBin, tmuxSession, 20)
				killTmuxSession(tmuxBin, tmuxSession)

				// Retry once as a fresh session if a stale pre-bound PrevSessionID failed immediately.
				if req.PrevSessionID != "" && ctx.Err() == nil && time.Since(turnStartTime) < 12*time.Second {
					freshReq := req
					freshReq.PrevSessionID = ""
					return runAgentInTmux(ctx, tmuxBin, bin, harnessName, freshReq)
				}
				if paneTail != "" {
					return "", cliSessionID, paneTail, fmt.Errorf("%s 交互终端提前退出 (code %d): %s", harnessName, exitCode, paneTail)
				}
				return "", cliSessionID, "", fmt.Errorf("%s 交互终端提前退出 (code %d)", harnessName, exitCode)
			}
		}
	}
}

func extractAgySessionIDFromLog(logPath string) string {
	data, err := os.ReadFile(logPath)
	if err != nil || len(data) == 0 {
		return ""
	}
	if m := agyLogConvRe.FindSubmatch(data); len(m) == 2 {
		return string(m[1])
	}
	return ""
}

func resolveAgyTranscriptPath(sessionID string) string {
	home, err := os.UserHomeDir()
	if err != nil || sessionID == "" {
		return ""
	}
	logsDir := filepath.Join(home, ".gemini", "antigravity-cli", "brain", sessionID, ".system_generated", "logs")
	fullPath := filepath.Join(logsDir, "transcript_full.jsonl")
	if _, err := os.Stat(fullPath); err == nil {
		return fullPath
	}
	return filepath.Join(logsDir, "transcript.jsonl")
}

type agyTurnProgress struct {
	sawUserInput bool
	done         bool
	canceled     bool
	reply        string
}

func inspectAgyTurnLines(lines []string) agyTurnProgress {
	var res agyTurnProgress
	pendingBgTasks := make(map[string]bool)
	lastCallWasDaemon := false

	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var row struct {
			Type      string `json:"type"`
			Status    string `json:"status"`
			Content   string `json:"content"`
			ToolCalls []struct {
				Name string          `json:"name"`
				Args json.RawMessage `json:"args"`
			} `json:"tool_calls"`
		}
		if json.Unmarshal([]byte(line), &row) != nil {
			continue
		}

		if row.Type == "USER_INPUT" {
			res.sawUserInput = true
			res.done = false
			res.canceled = false
			res.reply = ""
			clear(pendingBgTasks)
			lastCallWasDaemon = false
			continue
		}
		if !res.sawUserInput {
			continue
		}

		switch row.Type {
		case "PLANNER_RESPONSE":
			if row.Status == "CANCELED" {
				res.done = false
				res.canceled = true
				continue
			}
			res.canceled = false
			if len(row.ToolCalls) > 0 {
				res.done = false
				lastCallWasDaemon = false
				for _, tc := range row.ToolCalls {
					if (tc.Name == "run_command" || tc.Name == "schedule") && isDaemonToolArg(tc.Args) {
						lastCallWasDaemon = true
					}
				}
			} else if row.Status == "DONE" && len(pendingBgTasks) == 0 {
				res.done = true
				res.reply = strings.TrimSpace(row.Content)
			} else {
				res.done = false
			}

		case "GENERIC":
			res.done = false
			if !lastCallWasDaemon {
				for _, m := range agyBgTaskStartRe.FindAllStringSubmatch(row.Content, -1) {
					if len(m) == 2 {
						pendingBgTasks[strings.TrimSpace(m[1])] = true
					}
				}
			}

		case "SYSTEM_MESSAGE":
			res.done = false
			for _, m := range agyBgTaskEndRe.FindAllStringSubmatch(row.Content, -1) {
				if len(m) == 2 {
					delete(pendingBgTasks, strings.TrimSpace(m[1]))
				}
			}
		}
	}
	return res
}

func isDaemonToolArg(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var m struct {
		IsDaemon bool `json:"IsDaemon"`
	}
	return json.Unmarshal(raw, &m) == nil && m.IsDaemon
}

type codexTurnProgress struct {
	done    bool
	aborted bool
	reply   string
}

func inspectCodexTurnLines(lines []string) codexTurnProgress {
	var res codexTurnProgress
	var latestAssistantMsg string

	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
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
		if json.Unmarshal([]byte(line), &row) != nil {
			continue
		}
		pl := row.Payload
		if row.Type == "response_item" && pl.Type == "message" && pl.Role == "assistant" {
			var parts []string
			for _, c := range pl.Content {
				if t := strings.TrimSpace(c.Text); t != "" {
					parts = append(parts, t)
				}
			}
			if len(parts) > 0 {
				latestAssistantMsg = strings.Join(parts, "\n")
			}
		}
		if row.Type == "event_msg" {
			switch pl.Type {
			case "task_started":
				res.done = false
				res.aborted = false
			case "turn_aborted":
				res.done = false
				res.aborted = true
			case "task_complete":
				res.aborted = false
				res.done = true
				msg := strings.TrimSpace(pl.LastAgentMessage)
				if msg == "" {
					msg = latestAssistantMsg
				}
				res.reply = msg
			}
		}
	}
	return res
}

func countFileLines(path string) int {
	if path == "" {
		return 0
	}
	f, err := os.Open(path)
	if err != nil {
		return 0
	}
	defer func() { _ = f.Close() }()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	n := 0
	for scanner.Scan() {
		n++
	}
	return n
}

func readLinesFrom(path string, skipLines int) []string {
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer func() { _ = f.Close() }()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	var out []string
	idx := 0
	for scanner.Scan() {
		if idx >= skipLines {
			out = append(out, scanner.Text())
		}
		idx++
	}
	return out
}

func buildPromptProbe(prompt string) string {
	norm := strings.Join(strings.Fields(strings.TrimSpace(prompt)), " ")
	r := []rune(norm)
	if len(r) > 48 {
		return string(r[:48])
	}
	return norm
}

func findCodexRolloutByID(sessionID string) string {
	home, err := os.UserHomeDir()
	if err != nil || sessionID == "" {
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
	return bestPath
}

func snapshotCodexRolloutFiles() map[string]bool {
	out := make(map[string]bool)
	home, err := os.UserHomeDir()
	if err != nil {
		return out
	}
	root := filepath.Join(home, ".codex", "sessions")
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
		if wErr == nil && !d.IsDir() && strings.HasSuffix(d.Name(), ".jsonl") {
			out[p] = true
		}
		return nil
	})
	return out
}

func discoverNewCodexRollout(
	preExisting map[string]bool,
	turnStart time.Time,
	workDir string,
	promptProbe string,
) (path, sessionID string) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", ""
	}
	root := filepath.Join(home, ".codex", "sessions")
	var fallbackPath, fallbackID string

	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, wErr error) error {
		if wErr != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		if preExisting[p] {
			return nil
		}
		info, iErr := d.Info()
		if iErr != nil || info.ModTime().Before(turnStart.Add(-2*time.Second)) {
			return nil
		}
		id, cwd, matchedProbe := matchCodexRolloutProbe(p, promptProbe)
		if id == "" {
			if m := uuidSuffixRe.FindString(filepath.Base(p)); m != "" {
				id = m
			}
		}
		if matchedProbe {
			path = p
			sessionID = id
			return fs.SkipAll
		}
		if fallbackPath == "" && (workDir == "" || cwd == "" || filepath.Clean(cwd) == filepath.Clean(workDir)) {
			fallbackPath = p
			fallbackID = id
		}
		return nil
	})
	if path != "" {
		return path, sessionID
	}
	return fallbackPath, fallbackID
}

func matchCodexRolloutProbe(jsonlPath, promptProbe string) (id, cwd string, matched bool) {
	f, err := os.Open(jsonlPath)
	if err != nil {
		return "", "", false
	}
	defer func() { _ = f.Close() }()
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 32*1024), 4*1024*1024)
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
		if promptProbe != "" && row.Payload.Type == "message" && row.Payload.Role == "user" {
			for _, item := range row.Payload.Content {
				norm := strings.Join(strings.Fields(item.Text), " ")
				if strings.Contains(norm, promptProbe) {
					matched = true
					break
				}
			}
		}
	}
	return id, cwd, matched
}
