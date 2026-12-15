// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package frontend

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/dagucloud/dagu/v2/internal/cmn/fileutil"
	"github.com/dagucloud/dagu/v2/internal/ir"
	"github.com/dagucloud/dagu/v2/internal/persis"
	"github.com/dagucloud/dagu/v2/internal/project"
	"github.com/go-chi/chi/v5"
	"github.com/goccy/go-yaml"
)

const (
	plannerTimeout        = 10 * time.Minute
	harnessCacheTTL       = 5 * time.Minute
	plannerLocalProxyAddr = "127.0.0.1:2082"
)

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

type plannerMessage struct {
	Role      string `json:"role"` // "user" | "assistant"
	Content   string `json:"content"`
	YAML      string `json:"yaml,omitempty"`
	Provider  string `json:"provider,omitempty"`
	Effort    string `json:"effort,omitempty"`
	Timestamp string `json:"timestamp"`
}

type plannerSessionState struct {
	Provider      string            `json:"provider"`
	Effort        string            `json:"effort"`
	AgentSessions map[string]string `json:"agentSessions,omitempty"`
	Messages      []plannerMessage  `json:"messages"`
}

type plannerChatRequest struct {
	Message     string `json:"message"`
	Provider    string `json:"provider"`
	Model       string `json:"model,omitempty"`
	Effort      string `json:"effort,omitempty"`
	CurrentYAML string `json:"currentYaml,omitempty"`
	AutoApply   *bool  `json:"autoApply,omitempty"`
}

type plannerChatResponse struct {
	Reply    string           `json:"reply"`
	YAML     string           `json:"yaml,omitempty"`
	Applied  bool             `json:"applied"`
	Messages []plannerMessage `json:"messages"`
}

type createSessionRequest struct {
	Title         string `json:"title"`
	WorkingDir    string `json:"workingDir,omitempty"`
	Provider      string `json:"provider,omitempty"`
	Effort        string `json:"effort,omitempty"`
	InitialPrompt string `json:"initialPrompt,omitempty"`
}

type createSessionResponse struct {
	FileName     string `json:"fileName"`
	Title        string `json:"title"`
	PlannerError string `json:"plannerError,omitempty"`
}

var (
	harnessCacheMu      sync.Mutex
	harnessCacheExpires time.Time
	harnessCacheData    *localHarnessesResponse
	yamlFenceRe         = regexp.MustCompile("(?s)```(?:yaml|yml)\\s*\\n(.*?)\\n```")
)

func (srv *Server) setupPlannerRoutes(_ context.Context, r *chi.Mux, apiV1BasePath string) {
	r.Get(path.Join(apiV1BasePath, "local-harnesses"), srv.handleGetLocalHarnesses)
	r.Post(path.Join(apiV1BasePath, "local-sessions"), srv.handleCreateLocalSession)
	r.Route(path.Join(apiV1BasePath, "local-planner"), func(r chi.Router) {
		r.Get("/{fileName}", srv.handleGetPlannerState)
		r.Post("/{fileName}", srv.handlePostPlannerTurn)
		r.Delete("/{fileName}", srv.handleDeletePlannerState)
	})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{
		"code":    "planner_error",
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

func (srv *Server) plannerStateFile(fileName string) string {
	clean := filepath.Base(fileutil.TrimYAMLFileExtension(strings.TrimSpace(fileName)))
	if clean == "" || clean == "." || clean == ".." {
		clean = "default"
	}
	return filepath.Join(srv.config.Paths.DataDir, "planner", clean+".json")
}

func (srv *Server) loadPlannerState(fileName string) plannerSessionState {
	statePath := srv.plannerStateFile(fileName)
	var st plannerSessionState
	if data, err := os.ReadFile(statePath); err == nil {
		_ = json.Unmarshal(data, &st)
	}
	if st.Provider == "" {
		st.Provider = "codex"
	}
	if st.Effort == "" {
		st.Effort = "medium"
	}
	if st.AgentSessions == nil {
		st.AgentSessions = map[string]string{}
	}
	if st.Messages == nil {
		st.Messages = []plannerMessage{}
	}
	return st
}

func (srv *Server) savePlannerState(fileName string, st plannerSessionState) error {
	statePath := srv.plannerStateFile(fileName)
	if err := os.MkdirAll(filepath.Dir(statePath), 0o750); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(statePath, data, 0o600)
}

func (srv *Server) handleGetPlannerState(w http.ResponseWriter, r *http.Request) {
	fileName := chi.URLParam(r, "fileName")
	st := srv.loadPlannerState(fileName)
	writeJSON(w, http.StatusOK, map[string]any{
		"provider": st.Provider,
		"effort":   st.Effort,
		"messages": st.Messages,
	})
}

func (srv *Server) handleDeletePlannerState(w http.ResponseWriter, r *http.Request) {
	fileName := chi.URLParam(r, "fileName")
	_ = os.Remove(srv.plannerStateFile(fileName))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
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
		if p := strings.TrimSpace(req.InitialPrompt); p != "" {
			runes := []rune(p)
			if len(runes) > 24 {
				title = string(runes[:24]) + "…"
			} else {
				title = p
			}
		} else {
			title = "新任务 " + time.Now().Format("01-02 15:04")
		}
	}

	workDir := strings.TrimSpace(req.WorkingDir)
	fileName := fmt.Sprintf("session-%s", time.Now().Format("20060102-150405"))
	// Ensure uniqueness if clicked twice within the same second.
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

	var plannerErrMsg string
	if initPrompt := strings.TrimSpace(req.InitialPrompt); initPrompt != "" {
		provider := strings.TrimSpace(req.Provider)
		if provider == "" {
			provider = "codex"
		}
		effort := strings.TrimSpace(req.Effort)
		if effort == "" {
			effort = "medium"
		}
		autoApply := true
		_, err := srv.executePlannerTurn(r.Context(), fileName, plannerChatRequest{
			Message:     initPrompt,
			Provider:    provider,
			Effort:      effort,
			CurrentYAML: starterYAML,
			AutoApply:   &autoApply,
		})
		if err != nil {
			plannerErrMsg = err.Error()
		}
	}

	writeJSON(w, http.StatusCreated, createSessionResponse{
		FileName:     fileName,
		Title:        title,
		PlannerError: plannerErrMsg,
	})
}

func (srv *Server) handlePostPlannerTurn(w http.ResponseWriter, r *http.Request) {
	if srv.dagRepository == nil {
		writeJSONError(w, http.StatusServiceUnavailable, "DAG repository unavailable")
		return
	}
	fileName := fileutil.TrimYAMLFileExtension(chi.URLParam(r, "fileName"))
	var req plannerChatRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "请求参数解析失败: "+err.Error())
		return
	}
	if strings.TrimSpace(req.Message) == "" {
		writeJSONError(w, http.StatusBadRequest, "请输入编排需求")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), plannerTimeout)
	defer cancel()

	resp, err := srv.executePlannerTurn(ctx, fileName, req)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

const plannerSystemPrompt = `你是本地任务画布（基于 Dagu v2.29.2）的 AI 工作流编排专家。
用户会用自然语言告诉你他想编排或修改的任务流程。请根据当前 Session 的 YAML，输出一段简短中文说明，并在一个 ` + "```yaml ... ```" + ` 代码块中给出完整、可直接保存执行的最新 DAG YAML（如果用户只是提问而不需要改工作流，则不要输出 yaml 代码块）。

必须严格遵守以下 Dagu v2.29.2 YAML 规范（违反会导致 Schema 校验失败）：
1. 顶层结构：
   - 保留或设置中文 description（作为当前 Session 标题）
   - 设置 type: graph
   - 若原 YAML 有 working_dir（或用户指定了工作目录），保留顶层 working_dir
   - 不要使用已废弃的旧字段（不要用裸 command: 作为 harness 提示词）
2. 三种核心节点写法（steps 数组元素必须有合法唯一的 id，仅含字母数字下划线且字母开头，以及清晰的中文 name，依赖关系一律显式写 depends: [upstream_id]）：
   (a) Agent 节点（调用本地编码/分析 Agent）：
       - id: analyze_perf
         name: Codex · 性能瓶颈分析
         action: harness.run
         with:
           provider: codex        # 可选: codex | agy | claude（默认优先用 codex 或 agy）
           effort: high           # 推理强度: low | medium | high | xhigh（agy/claude 还可用 max）
           # model: xxx           # 仅在用户明确指定模型名时填写，否则省略以使用本机默认模型
           prompt: |
             清晰的中文任务指令...
             如需引用上游节点输出变量，用 ${UPSTREAM_OUT}（同时必须在 depends 中列出该上游节点 id）
         output: ANALYZE_OUT      # 如需传给下游变量时设置（大写字母下划线）；如需产出文件给人类审核，可用 stdout: { artifact: report.md }
   (b) 人类节点（人工审核 / 拍板决策 / 补充输入 / 打回重做）：
       - id: human_review
         name: 人工审核拍板
         depends: [analyze_perf]
         action: human.task
         with:
           prompt: 请审阅上游分析结果，确认继续或填写意见打回。
           # artifacts: [report.md]  # 仅当上游节点确实通过 stdout: { artifact: report.md } 产出了对应相对路径文件时才写 artifacts
           push_back:
             rewind_to: analyze_perf # 打回重跑的上游节点 id（必须是当前人类节点直接或间接依赖的节点）
             form:
               type: object
               additionalProperties: false
               required: [feedback]
               properties:
                 feedback:
                   type: string
                   title: 修改意见
       （注：如果人类节点需要在通过时收集额外输入参数给下游，也可以在 with 下配置 form: { type: object, properties: { ... } }）
   (c) 命令 / 脚本节点（执行本地测试、脚本、benchmark）：
       - id: run_benchmark
         name: 运行基准测试
         depends: [human_review]
         run: |
           echo "running benchmark"

输出要求：
- 先用 2~4 句精炼中文说明你编排/调整了哪些节点、选用了什么 Harness 与推理强度、以及人类节点卡在哪里；
- 然后给出且仅给出一个完整的 ` + "```yaml\n...\n```" + ` 代码块。不要执行文件修改工具，直接返回文本即可。`

func (srv *Server) executePlannerTurn(
	ctx context.Context,
	fileName string,
	req plannerChatRequest,
) (*plannerChatResponse, error) {
	provider := strings.TrimSpace(req.Provider)
	if provider == "" {
		provider = "codex"
	}
	if provider != "codex" && provider != "agy" {
		return nil, fmt.Errorf("编排助手仅支持 codex 或 agy（收到 %q）", provider)
	}
	effort := strings.TrimSpace(req.Effort)
	if effort == "" {
		effort = "medium"
	}

	currentYAML := strings.TrimSpace(req.CurrentYAML)
	if currentYAML == "" {
		existing, err := srv.dagRepository.GetSpec(ctx, fileName)
		if err == nil {
			currentYAML = existing
		}
	}

	st := srv.loadPlannerState(fileName)
	st.Provider = provider
	st.Effort = effort
	prevSessionID := st.AgentSessions[provider]

	var promptBuilder strings.Builder
	if prevSessionID == "" {
		promptBuilder.WriteString(plannerSystemPrompt)
		promptBuilder.WriteString("\n\n")
	}
	promptBuilder.WriteString("当前 Session 工作流 YAML 如下：\n```yaml\n")
	promptBuilder.WriteString(currentYAML)
	promptBuilder.WriteString("\n```\n\n用户的编排/修改要求：\n")
	promptBuilder.WriteString(strings.TrimSpace(req.Message))
	if prevSessionID != "" {
		promptBuilder.WriteString("\n\n请继续按 Dagu v2.29.2 规范输出简短中文说明与完整最新 ```yaml``` 代码块（push_back.form 务必包含 additionalProperties: false）。")
	}

	workDir := srv.config.Paths.DataDir
	if workDir == "" {
		workDir = os.TempDir()
	}

	rawReply, newSessionID, err := runPlannerCLI(ctx, provider, strings.TrimSpace(req.Model), effort, prevSessionID, promptBuilder.String(), workDir)
	if err != nil {
		return nil, err
	}
	if newSessionID != "" {
		st.AgentSessions[provider] = newSessionID
		prevSessionID = newSessionID
	}

	summary, candidateYAML := parsePlannerReply(rawReply)
	if candidateYAML != "" {
		if valErr := srv.validateCandidateYAML(ctx, fileName, candidateYAML); valErr != nil {
			// Self-healing turn: feed exact Dagu schema/graph compiler error back once.
			repairPrompt := fmt.Sprintf(
				"你刚才生成的 YAML 未通过 Dagu 编译器校验，具体报错如下：\n%s\n\n请修复该错误，重新输出简短说明和修复后的完整 ```yaml``` 代码块。",
				valErr.Error(),
			)
			repairReply, repairSID, repairErr := runPlannerCLI(ctx, provider, strings.TrimSpace(req.Model), effort, prevSessionID, repairPrompt, workDir)
			if repairErr == nil {
				if repairSID != "" {
					st.AgentSessions[provider] = repairSID
				}
				repairedSummary, repairedYAML := parsePlannerReply(repairReply)
				if repairedYAML != "" {
					if err2 := srv.validateCandidateYAML(ctx, fileName, repairedYAML); err2 == nil {
						candidateYAML = repairedYAML
						if repairedSummary != "" {
							summary = repairedSummary
						}
					} else {
						return nil, fmt.Errorf("编排生成的 YAML 校验未通过：%w", err2)
					}
				} else {
					return nil, fmt.Errorf("编排生成的 YAML 校验未通过：%w", valErr)
				}
			} else {
				return nil, fmt.Errorf("编排生成的 YAML 校验未通过：%w", valErr)
			}
		}
	}

	autoApply := req.AutoApply == nil || *req.AutoApply
	applied := false
	if candidateYAML != "" && autoApply {
		if err := srv.dagRepository.UpdateSpec(ctx, fileName, []byte(candidateYAML)); err != nil {
			return nil, fmt.Errorf("保存工作流失败：%w", err)
		}
		srv.dagMutationWakes(project.DefaultName)(fileName)
		applied = true
	}

	now := time.Now().Format(time.RFC3339)
	st.Messages = append(st.Messages,
		plannerMessage{
			Role:      "user",
			Content:   strings.TrimSpace(req.Message),
			Provider:  provider,
			Effort:    effort,
			Timestamp: now,
		},
		plannerMessage{
			Role:      "assistant",
			Content:   summary,
			YAML:      candidateYAML,
			Provider:  provider,
			Effort:    effort,
			Timestamp: now,
		},
	)
	_ = srv.savePlannerState(fileName, st)

	return &plannerChatResponse{
		Reply:    summary,
		YAML:     candidateYAML,
		Applied:  applied,
		Messages: st.Messages,
	}, nil
}

func (srv *Server) validateCandidateYAML(ctx context.Context, fileName, yamlText string) error {
	_, err := srv.dagRepository.LoadSpec(ctx, []byte(yamlText), fileName, persis.DAGLoadOptions{
		AllowBuildErrors: false,
	})
	if err == nil {
		return nil
	}
	if loadErrs, ok := errors.AsType[ir.ErrorList](err); ok {
		return errors.New(strings.Join(loadErrs.ToStringList(), "; "))
	}
	return err
}

func parsePlannerReply(raw string) (summary, yamlSpec string) {
	trimmed := strings.TrimSpace(raw)
	if match := yamlFenceRe.FindStringSubmatchIndex(trimmed); len(match) >= 4 {
		yamlSpec = strings.TrimSpace(trimmed[match[2]:match[3]]) + "\n"
		before := strings.TrimSpace(trimmed[:match[0]])
		after := strings.TrimSpace(trimmed[match[1]:])
		parts := make([]string, 0, 2)
		if before != "" {
			parts = append(parts, before)
		}
		if after != "" {
			parts = append(parts, after)
		}
		summary = strings.Join(parts, "\n\n")
		if summary == "" {
			summary = "已根据你的要求更新任务编排画布。"
		}
		return summary, yamlSpec
	}
	return trimmed, ""
}

func runPlannerCLI(
	ctx context.Context,
	provider, model, effort, prevSessionID, prompt, workDir string,
) (reply, sessionID string, err error) {
	bin := findLocalBinary(provider)
	if bin == "" {
		return "", "", fmt.Errorf("未在本机找到 %s 可执行文件，请检查 ~/.local/bin", provider)
	}

	var (
		args  []string
		stdin string
	)
	switch provider {
	case "codex":
		args = append(args, "exec", "--sandbox", "read-only")
		if prevSessionID != "" {
			args = append(args, "resume")
		}
		if model != "" {
			args = append(args, "--model", model)
		}
		if effort != "" {
			args = append(args, "--config", "model_reasoning_effort="+strconv.Quote(effort))
		}
		args = append(args, "--skip-git-repo-check", "--json")
		if prevSessionID != "" {
			args = append(args, prevSessionID)
		}
		args = append(args, "-")
		stdin = prompt

	case "agy":
		args = append(args, "--sandbox", "--disable-slash-commands", "--output-format", "stream-json")
		if model != "" {
			args = append(args, "--model", model)
		}
		if effort != "" {
			args = append(args, "--effort", effort)
		}
		if prevSessionID != "" {
			args = append(args, "--conversation", prevSessionID)
		}
		args = append(args, "-p", prompt)
	}

	cmd := exec.CommandContext(ctx, bin, args...) //nolint:gosec
	cmd.Dir = workDir
	env := append(os.Environ(), "PATH="+extendedSearchPath())
	if provider == "codex" {
		env = ensureLocalProxyEnv(env)
	}
	cmd.Env = env
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}

	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdout = &stdoutBuf
	cmd.Stderr = &stderrBuf

	runErr := cmd.Run()
	sessionID, reply = parsePlannerStream(provider, stdoutBuf.String())

	// If resuming a stale/expired CLI session failed, retry once cleanly without prevSessionID.
	if runErr != nil && prevSessionID != "" {
		return runPlannerCLI(ctx, provider, model, effort, "", prompt, workDir)
	}
	if runErr != nil {
		errText := strings.TrimSpace(stderrBuf.String())
		if errText == "" {
			errText = strings.TrimSpace(stdoutBuf.String())
		}
		if len(errText) > 600 {
			errText = errText[len(errText)-600:]
		}
		return "", "", fmt.Errorf("%s 调用失败: %v (%s)", provider, runErr, errText)
	}
	if strings.TrimSpace(reply) == "" {
		return "", "", fmt.Errorf("%s 返回内容为空", provider)
	}
	return reply, sessionID, nil
}

func parsePlannerStream(provider, raw string) (sessionID, reply string) {
	scanner := bufio.NewScanner(strings.NewReader(raw))
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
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
			if json.Unmarshal([]byte(line), &ev) == nil {
				if ev.Type == "thread.started" && ev.ThreadID != "" {
					sessionID = ev.ThreadID
				}
				if ev.Type == "item.completed" && ev.Item.Type == "agent_message" && strings.TrimSpace(ev.Item.Text) != "" {
					reply = ev.Item.Text
				}
			}
		case "agy":
			var ev struct {
				Event          string `json:"event"`
				ConversationID string `json:"conversation_id"`
				Result         struct {
					ConversationID string `json:"conversation_id"`
					Response       string `json:"response"`
				} `json:"result"`
			}
			if json.Unmarshal([]byte(line), &ev) == nil {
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
	}
	if reply == "" && !strings.HasPrefix(strings.TrimSpace(raw), "{") {
		reply = strings.TrimSpace(raw)
	}
	return sessionID, reply
}

func ensureLocalProxyEnv(env []string) []string {
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if !ok || strings.TrimSpace(v) == "" {
			continue
		}
		switch strings.ToUpper(k) {
		case "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY":
			return env
		}
	}
	c, err := net.DialTimeout("tcp", plannerLocalProxyAddr, 30*time.Millisecond)
	if err != nil {
		return env
	}
	_ = c.Close()
	p := "http://" + plannerLocalProxyAddr
	return append(env, "HTTP_PROXY="+p, "HTTPS_PROXY="+p, "NO_PROXY=localhost,127.0.0.1")
}
