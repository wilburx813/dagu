// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type fakeCLI struct {
	mu    sync.Mutex
	calls []AgentExecRequest
	fn    func(callIdx int, req AgentExecRequest) (string, string, error)
}

func (f *fakeCLI) RunAgent(_ context.Context, req AgentExecRequest) (string, string, string, error) {
	f.mu.Lock()
	idx := len(f.calls)
	f.calls = append(f.calls, req)
	fn := f.fn
	f.mu.Unlock()
	reply, sid, err := fn(idx, req)
	if req.OnProgress != nil && sid != "" {
		req.OnProgress(sid, req.TmuxSession)
	}
	return reply, sid, "", err
}

func (f *fakeCLI) RunShell(_ context.Context, script, _, handoffIn string) (string, int, error) {
	return "shell:" + script + "|in:" + handoffIn, 0, nil
}

func waitForStatus(t *testing.T, eng *Engine, sessionID string, want RunStatus) *RunState {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		st, err := eng.LoadRunState(sessionID)
		if err == nil && st != nil && st.Status == want {
			return st
		}
		time.Sleep(25 * time.Millisecond)
	}
	st, _ := eng.LoadRunState(sessionID)
	t.Fatalf("timed out waiting for status %q (got %+v)", want, st)
	return nil
}

func TestParallelJoinAutoHandoffAndMultiLoopHumanGraph(t *testing.T) {
	dir := t.TempDir()
	fake := &fakeCLI{}
	fake.fn = func(_ int, req AgentExecRequest) (string, string, error) {
		switch {
		case strings.Contains(req.Prompt, "做方案设计") || (req.PrevSessionID == "sid-design"):
			if req.PrevSessionID == "sid-design" {
				return "方案 v2（已采纳人类反馈）", "sid-design", nil
			}
			return "方案 v1", "sid-design", nil
		case strings.Contains(req.Prompt, "独立挑刺"):
			return "风险点 A", "sid-agy", nil
		case strings.Contains(req.Prompt, "综合汇总"):
			return "汇总结果: [" + req.Prompt + "]", "sid-sum", nil
		case strings.Contains(req.Prompt, "落地写代码"):
			return "代码已提交", "sid-impl", nil
		default:
			return "ok", "sid-other", nil
		}
	}

	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir, fake)
	require.NoError(t, err)

	// Complex graph:
	//   design (codex)  \
	//                    +--> summary (codex) --> human_gate --(通过)--> implement (codex)
	//   critique (agy)  /                            |
	//       ^                                        +--(打回重做方案, loop)--> design
	//       +------------------(打回重新挑刺, loop)---+
	_, _, err = eng.SaveSessionGraph("complex-loop", SessionGraph{
		Title: "复杂并行加多回边循环测试",
		Nodes: []NodeSpec{
			{ID: "design", Name: "Codex 方案", Kind: NodeKindAgent, Harness: "codex", Effort: "high", Prompt: "做方案设计"},
			{ID: "critique", Name: "AGY 挑刺", Kind: NodeKindAgent, Harness: "agy", Effort: "high", Prompt: "独立挑刺"},
			{ID: "summary", Name: "汇总节点", Kind: NodeKindAgent, Harness: "codex", Effort: "medium", Prompt: "综合汇总"},
			{ID: "human_gate", Name: "人工决策", Kind: NodeKindHuman},
			{ID: "implement", Name: "落地实现", Kind: NodeKindAgent, Harness: "codex", Effort: "xhigh", Prompt: "落地写代码"},
		},
		Edges: []EdgeSpec{
			{From: "design", To: "summary"},
			{From: "critique", To: "summary"},
			{From: "summary", To: "human_gate"},
			{From: "human_gate", To: "implement", Label: "通过进入实现"},
			{From: "human_gate", To: "design", Label: "打回重做方案"},
			{From: "human_gate", To: "critique", Label: "打回重新挑刺"},
		},
	})
	require.NoError(t, err)

	// 1. Start run -> design & critique run in parallel -> summary auto-reads BOTH -> pauses at human_gate!
	_, err = eng.StartRun("complex-loop", "", false)
	require.NoError(t, err)

	st := waitForStatus(t, eng, "complex-loop", RunStatusWaitingHuman)
	assert.Equal(t, []string{"human_gate"}, st.WaitingNodes)
	assert.Contains(t, st.NodeStates["summary"].LatestOutput, "方案 v1")
	assert.Contains(t, st.NodeStates["summary"].LatestOutput, "风险点 A")

	// 2. Human chooses loop back-edge -> design with feedback "加上缓存策略"
	_, err = eng.SubmitHumanDecision("complex-loop", "human_gate", HumanDecisionRequest{
		Input:       "加上缓存策略",
		NextNodeIDs: []string{"design"},
	})
	require.NoError(t, err)

	// design resumes its CLI session ("sid-design"), produces v2 -> summary runs with v2 +风险点 A -> pauses at human_gate again!
	st = waitForStatus(t, eng, "complex-loop", RunStatusWaitingHuman)
	assert.Equal(t, 2, st.NodeStates["design"].Iterations)
	assert.Equal(t, "方案 v2（已采纳人类反馈）", st.NodeStates["design"].LatestOutput)
	assert.Contains(t, st.NodeStates["summary"].LatestOutput, "方案 v2（已采纳人类反馈）")

	// Verify design received human's feedback automatically AND resumed "sid-design",
	// with zero bloated multi-round wrapper headers!
	fake.mu.Lock()
	var resumedDesignCall *AgentExecRequest
	for i := range fake.calls {
		if fake.calls[i].PrevSessionID == "sid-design" {
			resumedDesignCall = &fake.calls[i]
		}
	}
	fake.mu.Unlock()
	require.NotNil(t, resumedDesignCall)
	assert.Contains(t, resumedDesignCall.Prompt, "加上缓存策略")
	assert.NotContains(t, resumedDesignCall.Prompt, "【第")

	// 3. Human approves -> forward edge to implement -> implement auto-reads human's instruction!
	_, err = eng.SubmitHumanDecision("complex-loop", "human_gate", HumanDecisionRequest{
		Input:       "方案可以，注意单元测试覆盖",
		NextNodeIDs: []string{"implement"},
	})
	require.NoError(t, err)

	st = waitForStatus(t, eng, "complex-loop", RunStatusSucceeded)
	assert.Equal(t, "代码已提交", st.NodeStates["implement"].LatestOutput)
	assert.Contains(t, st.NodeStates["implement"].History[0].HandoffIn, "方案可以，注意单元测试覆盖")
}

func TestAutomatedAgentToAgentLoopWithMaxLoops(t *testing.T) {
	dir := t.TempDir()
	coderRound := 0
	fake := &fakeCLI{}
	fake.fn = func(_ int, req AgentExecRequest) (string, string, error) {
		if req.Harness == "codex" {
			coderRound++
			return fmt.Sprintf("代码草稿 #%d", coderRound), "sid-coder", nil
		}
		// AGY reviewer: rejects round 1 -> loops back to coder; approves round 2 -> done!
		if strings.Contains(req.Prompt, "代码草稿 #1") {
			return "发现边界 bug，打回修复\n[[NEXT: coder]]", "sid-reviewer", nil
		}
		return "检查通过\n[[NEXT: finish]]", "sid-reviewer", nil
	}

	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir, fake)
	require.NoError(t, err)

	_, _, err = eng.SaveSessionGraph("auto-loop", SessionGraph{
		Title: "Agent 自动循环审校",
		Nodes: []NodeSpec{
			{ID: "coder", Name: "Codex 实现", Kind: NodeKindAgent, Harness: "codex", Prompt: "实现功能"},
			{ID: "reviewer", Name: "AGY 审查", Kind: NodeKindAgent, Harness: "agy", Prompt: "严格审查"},
			{ID: "finish", Name: "收尾命令", Kind: NodeKindShell, Prompt: "echo done"},
		},
		Edges: []EdgeSpec{
			{From: "coder", To: "reviewer"},
			{From: "reviewer", To: "coder", Label: "需要修复", MaxLoops: 3},
			{From: "reviewer", To: "finish", Label: "审查通过"},
		},
	})
	require.NoError(t, err)

	_, err = eng.StartRun("auto-loop", "", false)
	require.NoError(t, err)

	st := waitForStatus(t, eng, "auto-loop", RunStatusSucceeded)
	assert.Equal(t, 2, st.NodeStates["coder"].Iterations)
	assert.Equal(t, 2, st.NodeStates["reviewer"].Iterations)
	assert.Equal(t, "检查通过", st.NodeStates["reviewer"].LatestOutput)
	assert.Equal(t, 1, st.NodeStates["finish"].Iterations)
}

func TestNodePresetsAndSessionTemplates(t *testing.T) {
	dir := t.TempDir()
	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir+"/workspace", nil)
	require.NoError(t, err)

	// Starts completely clean with zero pre-seeded presets or templates
	presets, err := eng.ListNodePresets()
	require.NoError(t, err)
	assert.Empty(t, presets)

	templates, err := eng.ListTemplates()
	require.NoError(t, err)
	assert.Empty(t, templates)

	_, savedPreset, err := eng.UpsertNodePreset(NodePreset{
		Name:    "Codex · 性能剖析",
		Kind:    NodeKindAgent,
		Harness: "codex",
		Effort:  "xhigh",
		Prompt:  "定位热点与内存带宽瓶颈。",
	})
	require.NoError(t, err)
	assert.NotEmpty(t, savedPreset.ID)

	afterDel, err := eng.DeleteNodePreset(savedPreset.ID)
	require.NoError(t, err)
	assert.Empty(t, afterDel)

	// Create a custom template and instantiate a Session from it
	customTpl, _, err := eng.CreateTemplate("my-custom-tpl", "自定义对撞模板", "用于算子实验", "", &SessionGraph{
		Title: "自定义对撞模板",
		Nodes: []NodeSpec{
			{ID: "plan", Name: "方案", Kind: NodeKindAgent, Harness: "codex", Effort: "high"},
			{ID: "gate", Name: "拍板", Kind: NodeKindHuman},
		},
		Edges: []EdgeSpec{
			{From: "plan", To: "gate"},
			{From: "gate", To: "plan", Label: "打回", Loop: true, MaxLoops: 3},
		},
	})
	require.NoError(t, err)
	assert.Equal(t, "my-custom-tpl", customTpl.ID)
	assert.Empty(t, customTpl.WorkingDir)
	assert.Equal(t, "用于算子实验", customTpl.Description)

	sessGraph, _, err := eng.CreateSession("MUSA 算子优化", "", "my-custom-tpl")
	require.NoError(t, err)
	assert.Equal(t, "MUSA 算子优化", sessGraph.Title)
	assert.Equal(t, dir+"/workspace", sessGraph.WorkingDir)
	assert.Len(t, sessGraph.Nodes, 2)
}

func TestContextNotesGlobalAndPerNodeAttachment(t *testing.T) {
	dir := t.TempDir()
	promptsByHarness := map[string]string{}
	fake := &fakeCLI{}
	fake.fn = func(_ int, req AgentExecRequest) (string, string, error) {
		promptsByHarness[req.Harness] = req.Prompt
		return "done", "sid-" + req.Harness, nil
	}

	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir, fake)
	require.NoError(t, err)

	_, _, err = eng.SaveSessionGraph("ctx-demo", SessionGraph{
		Title: "资料便签按需挂载测试",
		Contexts: []ContextNote{
			{ID: "spec", Title: "Spec 文档", Content: "/workspace/notes/spec.md", Global: true},
			{ID: "ref_repo", Title: "参考 sglang", Content: "/workspace/sglang（参考 attention）", Global: false},
		},
		Nodes: []NodeSpec{
			{ID: "research", Name: "调研节点", Kind: NodeKindAgent, Harness: "agy", Contexts: []string{"ref_repo"}, Prompt: "做调研"},
			{ID: "review", Name: "普通审查", Kind: NodeKindAgent, Harness: "codex", Prompt: "做审查"},
		},
		Edges: []EdgeSpec{
			{From: "research", To: "review"},
		},
	})
	require.NoError(t, err)

	_, err = eng.StartRun("ctx-demo", "", false)
	require.NoError(t, err)
	waitForStatus(t, eng, "ctx-demo", RunStatusSucceeded)

	// research (agy) sees BOTH global spec AND attached ref_repo
	assert.Contains(t, promptsByHarness["agy"], "/workspace/notes/spec.md")
	assert.Contains(t, promptsByHarness["agy"], "/workspace/sglang")

	// review (codex) sees ONLY global spec, NOT ref_repo
	assert.Contains(t, promptsByHarness["codex"], "/workspace/notes/spec.md")
	assert.NotContains(t, promptsByHarness["codex"], "/workspace/sglang")
}

func TestStreamAgentJSONOutputAndPreboundSession(t *testing.T) {
	// 1. Verify AGY stream-json immediately reports conversation_id & live text deltas
	agyNDJSON := strings.Join([]string{
		`{"event":"init","conversation_id":"agy-live-123"}`,
		`{"event":"step_update","step_update":{"conversation_id":"agy-live-123","state":"ACTIVE","step_type":"run_command"}}`,
		`{"event":"step_update","step_update":{"conversation_id":"agy-live-123","state":"ACTIVE","step_type":"agent_response","text_delta":"第一段"}}`,
		`{"event":"result","result":{"conversation_id":"agy-live-123","response":"第一段完成"}}`,
	}, "\n")

	var firstSID string
	sid, reply, _ := streamAgentJSONOutput("agy", strings.NewReader(agyNDJSON), "", func(cliSID string) {
		if firstSID == "" && cliSID != "" {
			firstSID = cliSID
		}
	})
	assert.Equal(t, "agy-live-123", firstSID)
	assert.Equal(t, "agy-live-123", sid)
	assert.Equal(t, "第一段完成", reply)

	// 2. Verify pre-bound NodeSpec.SessionID is passed as PrevSessionID on round 1
	dir := t.TempDir()
	var gotPrevSID string
	fake := &fakeCLI{}
	fake.fn = func(_ int, req AgentExecRequest) (string, string, error) {
		gotPrevSID = req.PrevSessionID
		return "复审通过", req.PrevSessionID, nil
	}
	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir, fake)
	require.NoError(t, err)
	_, _, err = eng.SaveSessionGraph("prebound", SessionGraph{
		Title: "绑定已有会话测试",
		Nodes: []NodeSpec{
			{ID: "codex_rev", Name: "Codex 复审", Kind: NodeKindAgent, Harness: "codex", SessionID: "01a27891-existing"},
		},
	})
	require.NoError(t, err)
	_, err = eng.StartRun("prebound", "", false)
	require.NoError(t, err)
	waitForStatus(t, eng, "prebound", RunStatusSucceeded)
	assert.Equal(t, "01a27891-existing", gotPrevSID)
}

func TestTmuxTurnCompletionParsersAndNaming(t *testing.T) {
	// 1. TmuxSessionName must never contain '.' or ':' and must distinguish a-b vs a_b
	name1 := TmuxSessionName("mr3.gpu-profile", "agy-impl")
	name2 := TmuxSessionName("mr3_gpu_profile", "agy_impl")
	assert.True(t, safeTmuxNameRe.MatchString(name1))
	assert.NotEqual(t, name1, name2)

	// 2. AGY turn completion waits for background tasks unless IsDaemon: true
	agyLines := []string{
		`{"type":"USER_INPUT","status":"DONE","content":"<USER_REQUEST>开始修复</USER_REQUEST>"}`,
		`{"type":"PLANNER_RESPONSE","status":"DONE","content":"","tool_calls":[{"name":"run_command","args":{"CommandLine":"pytest"}}]}`,
		`{"type":"GENERIC","status":"RUNNING","content":"Created At: now\nTool is running as a background task with task id: conv1/task-7\n"}`,
		`{"type":"PLANNER_RESPONSE","status":"DONE","content":"正在等待后台 pytest 完成…","tool_calls":[]}`,
	}
	st := inspectAgyTurnLines(agyLines)
	assert.False(t, st.done, "must not treat mid-turn background wait as final completion")

	agyLines = append(agyLines,
		`{"type":"SYSTEM_MESSAGE","status":"DONE","content":"Task id \"conv1/task-7\" finished with result: PASS"}`,
		`{"type":"PLANNER_RESPONSE","status":"DONE","content":"全部单测通过，已提交修复。","tool_calls":[]}`,
	)
	st = inspectAgyTurnLines(agyLines)
	assert.True(t, st.done)
	assert.Equal(t, "全部单测通过，已提交修复。", st.reply)

	// 3. Codex turn completion detects task_complete and extracts last_agent_message
	cdxLines := []string{
		`{"type":"event_msg","payload":{"type":"task_started"}}`,
		`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"中间说明"}]}}`,
		`{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"Review 通过 [[NEXT: human_gate]]"}}`,
	}
	cst := inspectCodexTurnLines(cdxLines)
	assert.True(t, cst.done)
	assert.Equal(t, "Review 通过 [[NEXT: human_gate]]", cst.reply)
}

func TestStandaloneSingleNodeRunDoesNotDisturbMainFlow(t *testing.T) {
	dir := t.TempDir()
	var seenPrompts sync.Map
	fake := &fakeCLI{}
	fake.fn = func(_ int, req AgentExecRequest) (string, string, error) {
		seenPrompts.Store(req.Harness, req.Prompt)
		if req.Harness == "agy" {
			return "独立 Review 报告：代码很干净", "sid-sidecar", nil
		}
		return "主流程输出", "sid-main", nil
	}

	eng, err := NewEngine(dir+"/sessions", dir+"/runs", dir, fake)
	require.NoError(t, err)

	_, _, err = eng.SaveSessionGraph("sidecar-demo", SessionGraph{
		Title: "主流程 + 独立节点测试",
		Nodes: []NodeSpec{
			{ID: "main_dev", Name: "主开发", Kind: NodeKindAgent, Harness: "codex", Prompt: "写主功能"},
			{ID: "human_gate", Name: "人类拍板", Kind: NodeKindHuman},
			{ID: "side_review", Name: "独立审查", Kind: NodeKindAgent, Harness: "agy", Prompt: "独立看下当前改动"},
		},
		Edges: []EdgeSpec{
			{From: "main_dev", To: "human_gate"},
		},
	})
	require.NoError(t, err)

	// 1. Start main workflow -> side_review (unlinked) must NOT auto-start!
	_, err = eng.StartRun("sidecar-demo", "", false)
	require.NoError(t, err)
	st := waitForStatus(t, eng, "sidecar-demo", RunStatusWaitingHuman)
	assert.Equal(t, 1, st.NodeStates["main_dev"].Iterations)
	assert.Equal(t, 0, st.NodeStates["side_review"].Iterations)

	// 2. Run side_review standalone while main flow is waiting at human_gate!
	_, err = eng.RunSingleNode("sidecar-demo", "side_review")
	require.NoError(t, err)
	st = waitForStatus(t, eng, "sidecar-demo", RunStatusWaitingHuman)
	assert.Equal(t, 1, st.NodeStates["side_review"].Iterations)
	assert.Equal(t, "独立 Review 报告：代码很干净", st.NodeStates["side_review"].LatestOutput)
	assert.Equal(t, []string{"human_gate"}, st.WaitingNodes)

	gotSidePrompt, _ := seenPrompts.Load("agy")
	assert.Equal(t, "独立看下当前改动", gotSidePrompt)
}
