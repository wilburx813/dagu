// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package harness

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/dagucloud/dagu/v2/internal/ir"
)

const localProxyAddr = "127.0.0.1:2082"

// codexExecPreResumeFlags are flags accepted on `codex exec` before the `resume`
// subcommand rather than after `resume`.
var codexExecPreResumeFlags = map[string]bool{
	"--sandbox":   true,
	"--cd":        true,
	"--add-dir":   true,
	"--color":     true,
	"--profile":   true,
	"--oss":       true,
	"--full-auto": false, // boolean flag (no value)
}

var codexExecPreResumeBoolFlags = map[string]bool{
	"--full-auto": true,
	"--oss":       true,
}

func supportsAutoStreamResume(cfg providerConfig, conn *modelConnection, gateway *attemptGateway) bool {
	if conn != nil || gateway != nil || cfg.definition != nil {
		return false
	}
	if cfg.name != "codex" && cfg.name != "agy" {
		return false
	}
	for _, key := range []string{
		"json",
		"output-format",
		"output_format",
		"conversation",
		"resume",
		"continue",
	} {
		if _, exists := cfg.flags[key]; exists {
			return false
		}
	}
	return true
}

func (e *harnessExecutor) resumableSessionID(provider string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.pushBackIteration <= 0 || e.agentSession == nil {
		return ""
	}
	if e.agentSession.Provider != "" && e.agentSession.Provider != provider {
		return ""
	}
	if id := strings.TrimSpace(e.agentSession.SessionID); id != "" {
		return id
	}
	// When clearNodeForRetry prepares a succeeded step for push-back rewind,
	// StartNewGeneration rotates SessionID into DiscardedSessionID.
	return strings.TrimSpace(e.agentSession.DiscardedSessionID)
}

func (e *harnessExecutor) pushBackFollowUpPrompt() string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "请继续当前任务会话（第 %d 轮审核修订），根据以下人工审核意见修改并直接输出完整结果：\n", e.pushBackIteration)
	keys := make([]string, 0, len(e.pushBackInputs))
	for key := range e.pushBackInputs {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	if len(keys) > 0 {
		for _, key := range keys {
			val := strings.TrimSpace(e.pushBackInputs[key])
			if val != "" {
				fmt.Fprintf(&sb, "- %s: %s\n", key, val)
			}
		}
	} else {
		sb.WriteString("- 请重新检查并完善上一轮输出。\n")
	}
	if e.skillPrompt != "" {
		sb.WriteString(e.skillPrompt)
	}
	return strings.TrimSpace(sb.String())
}

// buildHostInvocation builds CLI args and stdin, enabling JSON stream output
// and push-back session continuation for local `codex` and `agy` steps.
func (e *harnessExecutor) buildHostInvocation(
	cfg providerConfig,
	conn *modelConnection,
	gateway *attemptGateway,
) (args []string, stdin io.Reader, streamManaged bool, err error) {
	if !supportsAutoStreamResume(cfg, conn, gateway) {
		args, stdin, err = cfg.buildInvocation(e.effectivePrompt(), e.script)
		return args, stdin, false, err
	}

	prevSessionID := e.resumableSessionID(cfg.name)
	prompt := e.effectivePrompt()
	script := e.script
	if prevSessionID != "" {
		prompt = e.pushBackFollowUpPrompt()
		script = ""
	}

	switch cfg.name {
	case "agy":
		args, stdin, err = cfg.buildInvocation(prompt, script)
		if err != nil {
			return nil, nil, false, err
		}
		if prevSessionID != "" {
			args = append(args, "--conversation", prevSessionID)
		}
		args = append(args, "--output-format", "stream-json")
		return args, stdin, true, nil

	case "codex":
		if prevSessionID == "" {
			args, stdin, err = cfg.buildInvocation(prompt, script)
			if err != nil {
				return nil, nil, false, err
			}
			args = append(args, "--json")
			return args, stdin, true, nil
		}
		flagArgs := configToFlags(normalizeCodexLocalFlags(cfg.flags), nil)
		preFlags, postFlags := splitCodexResumeFlags(flagArgs)
		args = make([]string, 0, 4+len(preFlags)+len(postFlags))
		args = append(args, "exec")
		args = append(args, preFlags...)
		args = append(args, "resume")
		args = append(args, postFlags...)
		args = append(args, "--json", prevSessionID, prompt)
		return args, nil, true, nil
	}

	args, stdin, err = cfg.buildInvocation(prompt, script)
	return args, stdin, false, err
}

func splitCodexResumeFlags(flagArgs []string) (pre, post []string) {
	for i := 0; i < len(flagArgs); i++ {
		tok := flagArgs[i]
		if codexExecPreResumeBoolFlags[tok] {
			pre = append(pre, tok)
			continue
		}
		if takesVal, ok := codexExecPreResumeFlags[tok]; ok && takesVal {
			pre = append(pre, tok)
			if i+1 < len(flagArgs) {
				i++
				pre = append(pre, flagArgs[i])
			}
			continue
		}
		post = append(post, tok)
	}
	return pre, post
}

// extractStreamResult parses JSONL events from `codex exec --json` or
// `agy --output-format stream-json`, records the conversation/thread ID on
// e.agentSession for future push-back turns, and rewrites the stdout spool to
// contain only the clean assistant text. Non-JSON output is left untouched so
// mock binaries in tests keep working transparently.
func (e *harnessExecutor) extractStreamResult(provider string, spool *os.File) (*os.File, error) {
	if spool == nil {
		return nil, nil
	}
	if _, err := spool.Seek(0, io.SeekStart); err != nil {
		return spool, err
	}

	scanner := bufio.NewScanner(spool)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)

	var (
		sawJSONEvent bool
		sessionID    string
		reply        string
	)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || !strings.HasPrefix(line, "{") {
			continue
		}
		switch provider {
		case "codex":
			var ev struct {
				Type     string `json:"type"`
				ThreadID string `json:"thread_id"`
				Item     struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"item"`
			}
			if json.Unmarshal([]byte(line), &ev) != nil || ev.Type == "" {
				continue
			}
			sawJSONEvent = true
			if ev.Type == "thread.started" && ev.ThreadID != "" {
				sessionID = ev.ThreadID
			}
			if ev.Type == "item.completed" && ev.Item.Type == "agent_message" && strings.TrimSpace(ev.Item.Text) != "" {
				reply = ev.Item.Text
			}

		case "agy":
			var ev struct {
				Event          string `json:"event"`
				ConversationID string `json:"conversation_id"`
				Result         struct {
					Status         string `json:"status"`
					ConversationID string `json:"conversation_id"`
					Response       string `json:"response"`
				} `json:"result"`
			}
			if json.Unmarshal([]byte(line), &ev) != nil || (ev.Event == "" && ev.ConversationID == "") {
				continue
			}
			sawJSONEvent = true
			if ev.ConversationID != "" {
				sessionID = ev.ConversationID
			}
			if ev.Event == "result" {
				if ev.Result.ConversationID != "" {
					sessionID = ev.Result.ConversationID
				}
				if strings.TrimSpace(ev.Result.Response) != "" {
					reply = ev.Result.Response
				}
			}
		}
	}

	if err := scanner.Err(); err != nil {
		_, _ = spool.Seek(0, io.SeekStart)
		return spool, nil
	}

	if !sawJSONEvent {
		_, _ = spool.Seek(0, io.SeekStart)
		return spool, nil
	}

	if sessionID != "" {
		e.mu.Lock()
		if e.agentSession == nil {
			e.agentSession = &ir.AgentSession{}
		}
		e.agentSession.Provider = provider
		e.agentSession.SessionID = sessionID
		e.agentSession.SessionOwned = true
		e.agentSession.PromptSent = true
		e.agentSession.State = ir.AgentSessionSucceeded
		e.agentSession.LastError = ""
		e.mu.Unlock()
	}

	cleanSpool, err := newStdoutSpool()
	if err != nil {
		_, _ = spool.Seek(0, io.SeekStart)
		return spool, nil
	}
	if _, err := io.WriteString(cleanSpool, reply); err != nil {
		_ = cleanupStdoutSpool(cleanSpool)
		_, _ = spool.Seek(0, io.SeekStart)
		return spool, nil
	}
	if _, err := cleanSpool.Seek(0, io.SeekStart); err != nil {
		_ = cleanupStdoutSpool(cleanSpool)
		_, _ = spool.Seek(0, io.SeekStart)
		return spool, nil
	}
	_ = cleanupStdoutSpool(spool)
	return cleanSpool, nil
}

// maybeInjectCodexLocalProxy adds the local 127.0.0.1:2082 HTTP/HTTPS proxy to
// env for local `codex` runs when no proxy variable is set and 127.0.0.1:2082
// is reachable.
func maybeInjectCodexLocalProxy(provider string, hasModelConn bool, env []string) []string {
	if provider != "codex" || hasModelConn {
		return env
	}
	for _, entry := range env {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(val) == "" {
			continue
		}
		switch strings.ToUpper(key) {
		case "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY":
			return env
		}
	}
	conn, err := net.DialTimeout("tcp", localProxyAddr, 30*time.Millisecond)
	if err != nil {
		return env
	}
	_ = conn.Close()
	proxyURL := "http://" + localProxyAddr
	out := append([]string(nil), env...)
	out = append(out,
		"HTTP_PROXY="+proxyURL,
		"HTTPS_PROXY="+proxyURL,
		"NO_PROXY=localhost,127.0.0.1",
	)
	return out
}
