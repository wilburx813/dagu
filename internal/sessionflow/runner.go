// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

package sessionflow

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const localProxyAddr = "127.0.0.1:2082"

var nextRouteTagRe = regexp.MustCompile(`(?i)\[\[\s*(?:NEXT|ROUTE)\s*:\s*([A-Za-z0-9_-]+)\s*\]\]`)

// CLIExecutor runs an agent or shell turn; injectable in unit tests.
type CLIExecutor interface {
	RunAgent(ctx context.Context, req AgentExecRequest) (reply string, cliSessionID string, logText string, err error)
	RunShell(ctx context.Context, script, workDir, handoffIn string) (output string, exitCode int, err error)
}

type AgentExecRequest struct {
	Harness       string
	Model         string
	Effort        string
	Sandbox       string
	PrevSessionID string
	TmuxSession   string
	Prompt        string
	WorkDir       string
	OnProgress    func(cliSessionID, tmuxSession string)
}

type nodeProgressMsg struct {
	nodeID       string
	cliSessionID string
	tmuxSession  string
}

type pendingActivation struct {
	triggeredBy []string
	viaLoop     bool
	standalone  bool
}

type nodeDoneMsg struct {
	nodeID       string
	output       string
	logText      string
	cliSessionID string
	exitCode     int
	err          error
	startedAt    string
	handoffIn    string
	triggeredBy  []string
	standalone   bool
}

type injectNodeMsg struct {
	nodeID     string
	standalone bool
	replyErr   chan error
}

type activeRunHandle struct {
	cancel  context.CancelFunc
	humanC  chan humanDecisionMsg
	injectC chan injectNodeMsg
}

type humanDecisionMsg struct {
	nodeID      string
	input       string
	nextNodeIDs []string
	finish      bool
	replyErr    chan error
}

type HumanDecisionRequest struct {
	Input       string   `json:"input"`
	NextNodeIDs []string `json:"nextNodeIds,omitempty"`
	Finish      bool     `json:"finish,omitempty"`
}

// Engine manages session graph persistence, templates, node presets, live runs, and SSE notifications.
type Engine struct {
	bootID       string
	sessionsDir  string
	templatesDir string
	presetsFile  string
	runsDir      string
	defaultCwd   string
	cli          CLIExecutor

	mu          sync.Mutex
	activeRuns  map[string]*activeRunHandle
	subscribers map[chan SSEEvent]struct{}
}

type SSEEvent struct {
	Type      string `json:"type"` // "sessions_updated" | "run_updated" | "templates_updated" | "presets_updated"
	SessionID string `json:"sessionId,omitempty"`
}

func NewEngine(sessionsDir, runsDir, defaultCwd string, cli CLIExecutor) (*Engine, error) {
	if err := os.MkdirAll(sessionsDir, 0o750); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(runsDir, 0o750); err != nil {
		return nil, err
	}
	daguRoot := filepath.Dir(strings.TrimRight(sessionsDir, "/\\"))
	templatesDir := filepath.Join(daguRoot, "templates")
	presetsDir := filepath.Join(daguRoot, "presets")
	if err := os.MkdirAll(templatesDir, 0o750); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(presetsDir, 0o750); err != nil {
		return nil, err
	}
	if cli == nil {
		cli = defaultCLIExecutor{}
	}
	e := &Engine{
		bootID:       fmt.Sprintf("%d", time.Now().UnixNano()),
		sessionsDir:  sessionsDir,
		templatesDir: templatesDir,
		presetsFile:  filepath.Join(presetsDir, "nodes.yaml"),
		runsDir:      runsDir,
		defaultCwd:   defaultCwd,
		cli:          cli,
		activeRuns:   make(map[string]*activeRunHandle),
		subscribers:  make(map[chan SSEEvent]struct{}),
	}
	return e, nil
}

func (e *Engine) Subscribe() (chan SSEEvent, func()) {
	ch := make(chan SSEEvent, 32)
	e.mu.Lock()
	e.subscribers[ch] = struct{}{}
	e.mu.Unlock()
	return ch, func() {
		e.mu.Lock()
		delete(e.subscribers, ch)
		close(ch)
		e.mu.Unlock()
	}
}

func (e *Engine) broadcast(ev SSEEvent) {
	e.mu.Lock()
	defer e.mu.Unlock()
	for ch := range e.subscribers {
		select {
		case ch <- ev:
		default:
		}
	}
}

// StartRun launches a fresh graph execution (or starts from a specific node while
// preserving existing node outputs/sessions when keepState is true).
func (e *Engine) StartRun(sessionID, fromNodeID string, keepState bool) (*RunState, error) {
	graph, _, err := e.LoadSession(sessionID)
	if err != nil {
		return nil, err
	}
	if len(graph.Nodes) == 0 {
		return nil, fmt.Errorf("当前 Session 还没有节点，请先在画布上添加节点")
	}

	e.StopRun(sessionID)

	var state *RunState
	if keepState {
		if prev, err := e.LoadRunState(sessionID); err == nil && prev != nil {
			state = prev
		}
	}
	now := time.Now().Format(time.RFC3339)
	if state == nil {
		state = &RunState{
			RunID:      fmt.Sprintf("run-%d", time.Now().UnixMilli()),
			SessionID:  sessionID,
			StartedAt:  now,
			NodeStates: make(map[string]*NodeRunState, len(graph.Nodes)),
			EdgeCounts: make(map[string]int),
		}
	} else {
		state.FinishedAt = ""
		state.Error = ""
		if !keepState {
			state.TotalSteps = 0
			state.EdgeCounts = make(map[string]int)
		}
	}
	state.Status = RunStatusRunning
	state.UpdatedAt = now
	state.ActiveNodes = []string{}
	state.WaitingNodes = []string{}
	for _, n := range graph.Nodes {
		if _, exists := state.NodeStates[n.ID]; !exists {
			state.NodeStates[n.ID] = &NodeRunState{
				NodeID: n.ID,
				Status: RunStatusIdle,
			}
		} else if state.NodeStates[n.ID].Status == RunStatusFailed || state.NodeStates[n.ID].Status == RunStatusStopped {
			state.NodeStates[n.ID].Status = RunStatusIdle
			state.NodeStates[n.ID].LatestError = ""
		}
	}

	initialReady := make(map[string]*pendingActivation)
	if fromNodeID != "" {
		for _, rawTarget := range strings.Split(fromNodeID, ",") {
			target := strings.TrimSpace(rawTarget)
			if target == "" {
				continue
			}
			if !hasNode(graph, target) {
				return nil, fmt.Errorf("指定的起始节点 %q 不存在", target)
			}
			initialReady[target] = &pendingActivation{viaLoop: true}
		}
		if len(initialReady) == 0 {
			return nil, fmt.Errorf("未指定有效的起始节点")
		}
	} else {
		entries := entryNodeIDs(graph)
		for _, id := range entries {
			initialReady[id] = &pendingActivation{}
		}
	}

	if err := e.saveRunState(state); err != nil {
		return nil, err
	}

	ctx, cancel := context.WithCancel(context.Background())
	humanC := make(chan humanDecisionMsg)
	injectC := make(chan injectNodeMsg)
	handle := &activeRunHandle{cancel: cancel, humanC: humanC, injectC: injectC}

	e.mu.Lock()
	e.activeRuns[sessionID] = handle
	e.mu.Unlock()

	go e.runCoordinator(ctx, sessionID, state, initialReady, humanC, handle)
	e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
	return state, nil
}

// RunSingleNode runs a single Agent/Shell node for one standalone turn without
// stopping active/waiting nodes, without injecting upstream handoff, and without
// triggering downstream edges when it finishes.
func (e *Engine) RunSingleNode(sessionID, nodeID string) (*RunState, error) {
	graph, _, err := e.LoadSession(sessionID)
	if err != nil {
		return nil, err
	}
	node, ok := findNode(graph, nodeID)
	if !ok {
		return nil, fmt.Errorf("节点 %q 不存在", nodeID)
	}
	if node.Kind == NodeKindHuman {
		return nil, fmt.Errorf("人类节点不支持独立执行")
	}

	e.mu.Lock()
	h := e.activeRuns[sessionID]
	e.mu.Unlock()

	if h != nil && h.injectC != nil {
		replyErr := make(chan error, 1)
		select {
		case h.injectC <- injectNodeMsg{nodeID: nodeID, standalone: true, replyErr: replyErr}:
			if err := <-replyErr; err != nil {
				return nil, err
			}
			return e.LoadRunState(sessionID)
		case <-time.After(3 * time.Second):
		}
	}

	state, _ := e.LoadRunState(sessionID)
	now := time.Now().Format(time.RFC3339)
	if state == nil {
		state = &RunState{
			RunID:      fmt.Sprintf("run-%d", time.Now().UnixMilli()),
			SessionID:  sessionID,
			StartedAt:  now,
			NodeStates: make(map[string]*NodeRunState, len(graph.Nodes)),
			EdgeCounts: make(map[string]int),
		}
	}
	if state.NodeStates == nil {
		state.NodeStates = make(map[string]*NodeRunState, len(graph.Nodes))
	}
	if state.EdgeCounts == nil {
		state.EdgeCounts = make(map[string]int)
	}
	for _, n := range graph.Nodes {
		if _, exists := state.NodeStates[n.ID]; !exists {
			state.NodeStates[n.ID] = &NodeRunState{
				NodeID: n.ID,
				Status: RunStatusIdle,
			}
		}
	}
	state.Status = RunStatusRunning
	state.FinishedAt = ""
	state.Error = ""
	state.UpdatedAt = now
	if err := e.saveRunState(state); err != nil {
		return nil, err
	}

	initialReady := map[string]*pendingActivation{
		nodeID: {viaLoop: true, standalone: true},
	}
	ctx, cancel := context.WithCancel(context.Background())
	humanC := make(chan humanDecisionMsg)
	injectC := make(chan injectNodeMsg)
	newHandle := &activeRunHandle{cancel: cancel, humanC: humanC, injectC: injectC}

	e.mu.Lock()
	e.activeRuns[sessionID] = newHandle
	e.mu.Unlock()

	go e.runCoordinator(ctx, sessionID, state, initialReady, humanC, newHandle)
	e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
	return state, nil
}

func (e *Engine) StopRun(sessionID string) {
	e.mu.Lock()
	h, ok := e.activeRuns[sessionID]
	if ok {
		delete(e.activeRuns, sessionID)
	}
	e.mu.Unlock()
	if ok && h != nil {
		h.cancel()
	}
	if st, err := e.LoadRunState(sessionID); err == nil && st != nil {
		tmuxBin := resolveLocalBin("tmux")
		if st.Status == RunStatusRunning || st.Status == RunStatusWaitingHuman {
			st.Status = RunStatusStopped
			st.ActiveNodes = []string{}
			st.WaitingNodes = []string{}
			st.FinishedAt = time.Now().Format(time.RFC3339)
			st.UpdatedAt = st.FinishedAt
			for _, ns := range st.NodeStates {
				if ns.Status == RunStatusRunning && ns.TmuxSession != "" {
					killTmuxSession(tmuxBin, ns.TmuxSession)
				}
				if ns.Status == RunStatusRunning || ns.Status == RunStatusWaitingHuman {
					ns.Status = RunStatusStopped
				}
			}
			_ = e.saveRunState(st)
			e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
		}
	}
}

func (e *Engine) SubmitHumanDecision(sessionID, nodeID string, req HumanDecisionRequest) (*RunState, error) {
	e.mu.Lock()
	h := e.activeRuns[sessionID]
	e.mu.Unlock()

	if h != nil {
		replyErr := make(chan error, 1)
		msg := humanDecisionMsg{
			nodeID:      nodeID,
			input:       req.Input,
			nextNodeIDs: req.NextNodeIDs,
			finish:      req.Finish,
			replyErr:    replyErr,
		}
		select {
		case h.humanC <- msg:
			if err := <-replyErr; err != nil {
				return nil, err
			}
			return e.LoadRunState(sessionID)
		case <-time.After(3 * time.Second):
		}
	}

	// Resume from persisted disk state (e.g. after a service restart while waiting at human node).
	graph, _, err := e.LoadSession(sessionID)
	if err != nil {
		return nil, err
	}
	st, err := e.LoadRunState(sessionID)
	if err != nil || st == nil {
		return nil, fmt.Errorf("未找到待继续的运行状态")
	}
	ns := st.NodeStates[nodeID]
	if ns == nil || ns.Status != RunStatusWaitingHuman {
		return nil, fmt.Errorf("节点 %q 当前不在等待人类处理状态", nodeID)
	}

	nextTargets, err := resolveHumanTargets(graph, nodeID, req)
	if err != nil {
		return nil, err
	}
	recordHumanTurn(st, graph, nodeID, req.Input, nextTargets)
	if req.Finish || len(nextTargets) == 0 && len(st.WaitingNodes) == 0 {
		st.Status = RunStatusSucceeded
		st.FinishedAt = time.Now().Format(time.RFC3339)
		st.UpdatedAt = st.FinishedAt
		_ = e.saveRunState(st)
		e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
		return st, nil
	}

	initialReady := make(map[string]*pendingActivation, len(nextTargets))
	for _, targetID := range nextTargets {
		isLoop := isLoopTransition(graph, nodeID, targetID)
		recordEdgeTraverse(st, graph, nodeID, targetID)
		initialReady[targetID] = &pendingActivation{
			triggeredBy: []string{nodeID},
			viaLoop:     isLoop,
		}
	}
	st.Status = RunStatusRunning
	_ = e.saveRunState(st)

	ctx, cancel := context.WithCancel(context.Background())
	humanC := make(chan humanDecisionMsg)
	injectC := make(chan injectNodeMsg)
	newHandle := &activeRunHandle{cancel: cancel, humanC: humanC, injectC: injectC}
	e.mu.Lock()
	e.activeRuns[sessionID] = newHandle
	e.mu.Unlock()

	go e.runCoordinator(ctx, sessionID, st, initialReady, humanC, newHandle)
	e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
	return st, nil
}

func (e *Engine) runCoordinator(
	ctx context.Context,
	sessionID string,
	state *RunState,
	ready map[string]*pendingActivation,
	humanC chan humanDecisionMsg,
	selfHandle *activeRunHandle,
) {
	defer func() {
		e.mu.Lock()
		if e.activeRuns[sessionID] == selfHandle {
			delete(e.activeRuns, sessionID)
		}
		e.mu.Unlock()
	}()

	doneC := make(chan nodeDoneMsg, 32)
	progressC := make(chan nodeProgressMsg, 128)
	running := make(map[string]bool)
	waiting := make(map[string]bool)
	for _, wid := range state.WaitingNodes {
		waiting[wid] = true
	}

	syncSlicesAndPersist := func() {
		activeList := make([]string, 0, len(running))
		for id := range running {
			activeList = append(activeList, id)
		}
		slices.Sort(activeList)
		waitList := make([]string, 0, len(waiting))
		for id := range waiting {
			waitList = append(waitList, id)
		}
		slices.Sort(waitList)
		state.ActiveNodes = activeList
		state.WaitingNodes = waitList
		state.UpdatedAt = time.Now().Format(time.RFC3339)
		_ = e.saveRunState(state)
		e.broadcast(SSEEvent{Type: "run_updated", SessionID: sessionID})
	}

	schedule := func() error {
		// Reload graph from disk before scheduling so tweaks made during a human pause
		// take effect immediately on the next step!
		graph, _, err := e.LoadSession(sessionID)
		if err != nil {
			return err
		}
		nodeMap := make(map[string]NodeSpec, len(graph.Nodes))
		for _, n := range graph.Nodes {
			nodeMap[n.ID] = n
			if _, ok := state.NodeStates[n.ID]; !ok {
				state.NodeStates[n.ID] = &NodeRunState{NodeID: n.ID, Status: RunStatusIdle}
			}
		}

		progressed := true
		for progressed {
			progressed = false
			readyIDs := make([]string, 0, len(ready))
			for id := range ready {
				readyIDs = append(readyIDs, id)
			}
			slices.Sort(readyIDs)

			for _, nodeID := range readyIDs {
				act := ready[nodeID]
				if running[nodeID] || waiting[nodeID] {
					continue
				}
				node, exists := nodeMap[nodeID]
				if !exists {
					delete(ready, nodeID)
					continue
				}
				if !act.viaLoop && canActiveReachForward(graph, running, ready, waiting, nodeID) {
					continue
				}

				delete(ready, nodeID)
				progressed = true

				if state.TotalSteps >= graph.MaxSteps {
					return fmt.Errorf("已达到最大节点执行步数上限 (%d 步)，防止循环失控已自动停止", graph.MaxSteps)
				}

				if node.Kind == NodeKindHuman {
					waiting[nodeID] = true
					ns := state.NodeStates[nodeID]
					ns.Status = RunStatusWaitingHuman
					ns.PendingFrom = slices.Clone(act.triggeredBy)
					continue
				}

				state.TotalSteps++
				running[nodeID] = true
				ns := state.NodeStates[nodeID]
				ns.Status = RunStatusRunning
				ns.LatestError = ""
				ns.PendingFrom = slices.Clone(act.triggeredBy)

				tmuxSess := ""
				if node.Kind == NodeKindAgent && resolveLocalBin("tmux") != "" {
					tmuxSess = TmuxSessionName(sessionID, nodeID)
					ns.TmuxSession = tmuxSess
				}

				workDir := strings.TrimSpace(graph.WorkingDir)
				if workDir == "" {
					workDir = e.defaultCwd
				}
				prevSID := ns.CLISessionID
				if prevSID == "" && strings.TrimSpace(node.SessionID) != "" {
					prevSID = strings.TrimSpace(node.SessionID)
					ns.CLISessionID = prevSID
				}
				alreadyRanInSession := ns.Iterations > 0 && prevSID != ""

				var contextNotesText, handoffText string
				var outEdges []EdgeSpec
				if !alreadyRanInSession {
					contextNotesText = buildAttachedContextNotes(graph, node)
				}
				if !act.standalone {
					handoffText = buildHandoffContext(graph, state, node, act.triggeredBy, act.viaLoop)
					outEdges = outgoingEdges(graph, nodeID)
				}
				fullPrompt := composeAgentPrompt(node, contextNotesText, handoffText, outEdges)
				recordedIn := combineRecordedInputs(contextNotesText, handoffText)
				trigCopy := slices.Clone(act.triggeredBy)
				isStandalone := act.standalone
				startedAt := time.Now().Format(time.RFC3339)

				go func(n NodeSpec, wd, pSID, tSess, prompt, hIn, sAt string, trigs []string, standaloneTurn bool) {
					if n.Kind == NodeKindShell {
						out, code, runErr := e.cli.RunShell(ctx, n.Prompt, wd, hIn)
						doneC <- nodeDoneMsg{
							nodeID:      n.ID,
							output:      out,
							exitCode:    code,
							err:         runErr,
							startedAt:   sAt,
							handoffIn:   hIn,
							triggeredBy: trigs,
							standalone:  standaloneTurn,
						}
						return
					}
					reply, newSID, logTxt, runErr := e.cli.RunAgent(ctx, AgentExecRequest{
						Harness:       n.Harness,
						Model:         n.Model,
						Effort:        n.Effort,
						Sandbox:       n.Sandbox,
						PrevSessionID: pSID,
						TmuxSession:   tSess,
						Prompt:        prompt,
						WorkDir:       wd,
						OnProgress: func(sid, tmSess string) {
							select {
							case progressC <- nodeProgressMsg{
								nodeID:       n.ID,
								cliSessionID: sid,
								tmuxSession:  tmSess,
							}:
							default:
							}
						},
					})
					doneC <- nodeDoneMsg{
						nodeID:       n.ID,
						output:       reply,
						logText:      logTxt,
						cliSessionID: newSID,
						err:          runErr,
						startedAt:    sAt,
						handoffIn:    hIn,
						triggeredBy:  trigs,
						standalone:   standaloneTurn,
					}
				}(node, workDir, prevSID, tmuxSess, fullPrompt, recordedIn, startedAt, trigCopy, isStandalone)
			}
		}
		return nil
	}

	if err := schedule(); err != nil {
		state.Status = RunStatusFailed
		state.Error = err.Error()
		state.FinishedAt = time.Now().Format(time.RFC3339)
		syncSlicesAndPersist()
		return
	}
	if len(running) == 0 && len(waiting) > 0 {
		state.Status = RunStatusWaitingHuman
	} else if len(running) == 0 && len(ready) == 0 && len(waiting) == 0 {
		state.Status = RunStatusSucceeded
		state.FinishedAt = time.Now().Format(time.RFC3339)
		syncSlicesAndPersist()
		return
	}
	syncSlicesAndPersist()

	for {
		select {
		case <-ctx.Done():
			return

		case pMsg := <-progressC:
			if !running[pMsg.nodeID] {
				continue
			}
			ns := state.NodeStates[pMsg.nodeID]
			if ns == nil {
				continue
			}
			changed := false
			if pMsg.cliSessionID != "" && ns.CLISessionID != pMsg.cliSessionID {
				ns.CLISessionID = pMsg.cliSessionID
				changed = true
			}
			if pMsg.tmuxSession != "" && ns.TmuxSession != pMsg.tmuxSession {
				ns.TmuxSession = pMsg.tmuxSession
				changed = true
			}
			if changed {
				syncSlicesAndPersist()
			}

		case msg := <-doneC:
			delete(running, msg.nodeID)
			graph, _, gErr := e.LoadSession(sessionID)
			if gErr != nil {
				state.Status = RunStatusFailed
				state.Error = gErr.Error()
				state.FinishedAt = time.Now().Format(time.RFC3339)
				syncSlicesAndPersist()
				return
			}
			nodeSpec, _ := findNode(graph, msg.nodeID)
			ns := state.NodeStates[msg.nodeID]
			ns.Iterations++
			if msg.cliSessionID != "" {
				ns.CLISessionID = msg.cliSessionID
			}
			if msg.logText != "" {
				ns.LatestLog = msg.logText
			}

			cleanOut, explicitRoute := stripRouteTag(msg.output)
			finAt := time.Now().Format(time.RFC3339)

			// Shell nodes with an explicit exit_err edge can route on non-zero exit code instead of failing the whole graph!
			outEdges := outgoingEdges(graph, msg.nodeID)
			hasErrBranch := slices.ContainsFunc(outEdges, func(ed EdgeSpec) bool {
				return ed.Condition == "exit_err"
			})

			if msg.err != nil && !(nodeSpec.Kind == NodeKindShell && hasErrBranch && msg.exitCode != 0) {
				ns.Status = RunStatusFailed
				ns.LatestError = msg.err.Error()
				if cleanOut != "" {
					ns.LatestOutput = cleanOut
				}
				ns.History = append(ns.History, NodeTurnRecord{
					Round:       ns.Iterations,
					StartedAt:   msg.startedAt,
					FinishedAt:  finAt,
					TriggeredBy: msg.triggeredBy,
					HandoffIn:   msg.handoffIn,
					Output:      cleanOut,
					Log:         msg.logText,
					Error:       msg.err.Error(),
				})
				if msg.standalone && (len(running) > 0 || len(waiting) > 0) {
					if len(running) == 0 && len(waiting) > 0 {
						state.Status = RunStatusWaitingHuman
					}
					syncSlicesAndPersist()
					continue
				}
				state.Status = RunStatusFailed
				state.Error = fmt.Sprintf("节点「%s」执行失败: %v", nodeSpec.Name, msg.err)
				if len(running) == 0 {
					state.FinishedAt = finAt
					syncSlicesAndPersist()
					return
				}
				syncSlicesAndPersist()
				continue
			}

			ns.Status = RunStatusSucceeded
			ns.LatestOutput = cleanOut
			var chosenTargets []string
			if !msg.standalone {
				chosenEdges := selectOutgoingEdges(nodeSpec, outEdges, explicitRoute, msg.exitCode, state.EdgeCounts)
				chosenTargets = make([]string, 0, len(chosenEdges))
				for _, ed := range chosenEdges {
					state.EdgeCounts[ed.ID]++
					chosenTargets = append(chosenTargets, ed.To)
					mergeActivation(ready, ed.To, msg.nodeID, ed.Loop)
				}
			}

			ns.History = append(ns.History, NodeTurnRecord{
				Round:       ns.Iterations,
				StartedAt:   msg.startedAt,
				FinishedAt:  finAt,
				TriggeredBy: msg.triggeredBy,
				HandoffIn:   msg.handoffIn,
				Output:      cleanOut,
				Log:         msg.logText,
				ChosenNext:  chosenTargets,
			})

			if state.Status != RunStatusFailed {
				if schedErr := schedule(); schedErr != nil {
					state.Status = RunStatusFailed
					state.Error = schedErr.Error()
				}
			}

			if len(running) == 0 {
				if state.Status == RunStatusFailed {
					state.FinishedAt = time.Now().Format(time.RFC3339)
					syncSlicesAndPersist()
					return
				}
				if len(waiting) > 0 {
					state.Status = RunStatusWaitingHuman
					syncSlicesAndPersist()
					continue
				}
				if len(ready) == 0 {
					state.Status = RunStatusSucceeded
					state.FinishedAt = time.Now().Format(time.RFC3339)
					syncSlicesAndPersist()
					return
				}
			}
			syncSlicesAndPersist()

		case hMsg := <-humanC:
			graph, _, gErr := e.LoadSession(sessionID)
			if gErr != nil {
				hMsg.replyErr <- gErr
				continue
			}
			if !waiting[hMsg.nodeID] {
				hMsg.replyErr <- fmt.Errorf("节点 %q 当前不在等待人类输入", hMsg.nodeID)
				continue
			}
			targets, tErr := resolveHumanTargets(graph, hMsg.nodeID, HumanDecisionRequest{
				Input:       hMsg.input,
				NextNodeIDs: hMsg.nextNodeIDs,
				Finish:      hMsg.finish,
			})
			if tErr != nil {
				hMsg.replyErr <- tErr
				continue
			}
			delete(waiting, hMsg.nodeID)
			recordHumanTurn(state, graph, hMsg.nodeID, hMsg.input, targets)

			if hMsg.finish {
				ready = make(map[string]*pendingActivation)
				waiting = make(map[string]bool)
			} else {
				for _, tid := range targets {
					isLoop := isLoopTransition(graph, hMsg.nodeID, tid)
					recordEdgeTraverse(state, graph, hMsg.nodeID, tid)
					mergeActivation(ready, tid, hMsg.nodeID, isLoop)
				}
			}

			state.Status = RunStatusRunning
			if schedErr := schedule(); schedErr != nil {
				state.Status = RunStatusFailed
				state.Error = schedErr.Error()
			}

			if len(running) == 0 {
				if state.Status == RunStatusFailed {
					state.FinishedAt = time.Now().Format(time.RFC3339)
					syncSlicesAndPersist()
					hMsg.replyErr <- nil
					return
				}
				if len(waiting) > 0 {
					state.Status = RunStatusWaitingHuman
					syncSlicesAndPersist()
					hMsg.replyErr <- nil
					continue
				}
				if len(ready) == 0 {
					state.Status = RunStatusSucceeded
					state.FinishedAt = time.Now().Format(time.RFC3339)
					syncSlicesAndPersist()
					hMsg.replyErr <- nil
					return
				}
			}
			syncSlicesAndPersist()
			hMsg.replyErr <- nil

		case injMsg := <-selfHandle.injectC:
			if running[injMsg.nodeID] {
				injMsg.replyErr <- fmt.Errorf("节点 %q 正在运行中", injMsg.nodeID)
				continue
			}
			delete(waiting, injMsg.nodeID)
			ready[injMsg.nodeID] = &pendingActivation{
				viaLoop:    true,
				standalone: injMsg.standalone,
			}
			state.Status = RunStatusRunning
			if schedErr := schedule(); schedErr != nil {
				injMsg.replyErr <- schedErr
				continue
			}
			syncSlicesAndPersist()
			injMsg.replyErr <- nil
		}
	}
}

func mergeActivation(ready map[string]*pendingActivation, targetID, fromID string, viaLoop bool) {
	act, ok := ready[targetID]
	if !ok {
		ready[targetID] = &pendingActivation{
			triggeredBy: []string{fromID},
			viaLoop:     viaLoop,
		}
		return
	}
	if !slices.Contains(act.triggeredBy, fromID) {
		act.triggeredBy = append(act.triggeredBy, fromID)
	}
	if viaLoop {
		act.viaLoop = true
	}
}

func entryNodeIDs(g *SessionGraph) []string {
	inDeg := make(map[string]int, len(g.Nodes))
	outDeg := make(map[string]int, len(g.Nodes))
	for _, e := range g.Edges {
		outDeg[e.From]++
		if !e.Loop {
			inDeg[e.To]++
		}
	}
	hasConnectedEdges := len(g.Edges) > 0
	var out []string
	for _, n := range g.Nodes {
		if inDeg[n.ID] == 0 {
			// Skip completely unlinked sidecar nodes when running a connected workflow graph;
			// standalone nodes can be executed anytime via RunSingleNode ("独立跑").
			if hasConnectedEdges && outDeg[n.ID] == 0 {
				continue
			}
			out = append(out, n.ID)
		}
	}
	if len(out) == 0 && len(g.Nodes) > 0 {
		out = append(out, g.Nodes[0].ID)
	}
	return out
}

func hasNode(g *SessionGraph, id string) bool {
	_, ok := findNode(g, id)
	return ok
}

func findNode(g *SessionGraph, id string) (NodeSpec, bool) {
	for _, n := range g.Nodes {
		if n.ID == id {
			return n, true
		}
	}
	return NodeSpec{}, false
}

func outgoingEdges(g *SessionGraph, fromID string) []EdgeSpec {
	var out []EdgeSpec
	for _, e := range g.Edges {
		if e.From == fromID {
			out = append(out, e)
		}
	}
	return out
}

// canActiveReachForward checks whether any currently running, ready, or waiting
// node (other than targetID) can reach targetID along forward (non-loop) edges.
func canActiveReachForward(
	g *SessionGraph,
	running map[string]bool,
	ready map[string]*pendingActivation,
	waiting map[string]bool,
	targetID string,
) bool {
	adj := make(map[string][]string, len(g.Nodes))
	for _, e := range g.Edges {
		if !e.Loop {
			adj[e.From] = append(adj[e.From], e.To)
		}
	}

	visited := make(map[string]bool)
	var queue []string
	for id := range running {
		if id != targetID && !visited[id] {
			visited[id] = true
			queue = append(queue, id)
		}
	}
	for id := range ready {
		if id != targetID && !visited[id] {
			visited[id] = true
			queue = append(queue, id)
		}
	}
	for id := range waiting {
		if id != targetID && !visited[id] {
			visited[id] = true
			queue = append(queue, id)
		}
	}

	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		for _, nxt := range adj[cur] {
			if nxt == targetID {
				return true
			}
			if !visited[nxt] {
				visited[nxt] = true
				queue = append(queue, nxt)
			}
		}
	}
	return false
}

const humanPassPlaceholder = "（人工确认通过）"

// buildHandoffContext gathers concise upstream outputs without bloated headers.
// On targeted loop transitions, it prefers the actual trigger node(s) instead of
// re-dumping stale outputs from unrelated incoming edges, and skips empty human
// pass-through placeholders.
func buildHandoffContext(g *SessionGraph, st *RunState, target NodeSpec, triggeredBy []string, viaLoop bool) string {
	if target.IsolateContext {
		return ""
	}
	seen := make(map[string]bool)
	var triggerSources []string
	for _, tid := range triggeredBy {
		if tid != "" && !seen[tid] {
			seen[tid] = true
			triggerSources = append(triggerSources, tid)
		}
	}

	collectSection := func(srcID string) (string, bool) {
		ns := st.NodeStates[srcID]
		if ns == nil {
			return "", false
		}
		txt := strings.TrimSpace(ns.LatestOutput)
		if txt == "" || txt == humanPassPlaceholder {
			return "", false
		}
		srcTitle := srcID
		if srcSpec, ok := findNode(g, srcID); ok && strings.TrimSpace(srcSpec.Name) != "" {
			srcTitle = strings.TrimSpace(srcSpec.Name)
		}
		return fmt.Sprintf("[来自 %s]:\n%s", srcTitle, txt), true
	}

	var sections []string
	for _, srcID := range triggerSources {
		if sec, ok := collectSection(srcID); ok {
			sections = append(sections, sec)
		}
	}

	// On a targeted loop jump, if the trigger itself already provided substantive feedback
	// (e.g. a reviewer's critique or explicit human instructions), don't re-dump other stale incoming edges.
	if viaLoop && len(sections) > 0 {
		return strings.Join(sections, "\n\n")
	}

	for _, e := range g.Edges {
		if e.To == target.ID && !seen[e.From] {
			seen[e.From] = true
			if sec, ok := collectSection(e.From); ok {
				sections = append(sections, sec)
			}
		}
	}
	return strings.Join(sections, "\n\n")
}

func buildAttachedContextNotes(g *SessionGraph, target NodeSpec) string {
	if len(g.Contexts) == 0 {
		return ""
	}
	var blocks []string
	for _, c := range g.Contexts {
		if !c.Global && !slices.Contains(target.Contexts, c.ID) {
			continue
		}
		body := strings.TrimSpace(c.Content)
		if body == "" {
			continue
		}
		blocks = append(blocks, fmt.Sprintf("[资料 - %s]:\n%s", c.Title, body))
	}
	return strings.Join(blocks, "\n\n")
}

func combineRecordedInputs(contextNotesText, handoffText string) string {
	var parts []string
	if contextNotesText != "" {
		parts = append(parts, contextNotesText)
	}
	if handoffText != "" {
		parts = append(parts, handoffText)
	}
	return strings.Join(parts, "\n\n")
}

func isBranchRoutingNeeded(outEdges []EdgeSpec) bool {
	if len(outEdges) <= 1 {
		return false
	}
	for _, e := range outEdges {
		if e.Loop || strings.TrimSpace(e.Label) != "" || e.Condition == "route" {
			return true
		}
	}
	return false
}

func composeAgentPrompt(
	node NodeSpec,
	contextNotesText string,
	handoffText string,
	outEdges []EdgeSpec,
) string {
	var parts []string
	basePrompt := strings.TrimSpace(node.Prompt)

	if basePrompt != "" {
		parts = append(parts, basePrompt)
	} else if handoffText == "" {
		parts = append(parts, fmt.Sprintf("执行「%s」", node.Name))
	}

	if contextNotesText != "" {
		parts = append(parts, contextNotesText)
	}
	if handoffText != "" {
		parts = append(parts, handoffText)
	}

	if isBranchRoutingNeeded(outEdges) {
		opts := make([]string, 0, len(outEdges))
		for _, e := range outEdges {
			desc := strings.TrimSpace(e.Label)
			if desc != "" {
				opts = append(opts, fmt.Sprintf("[[NEXT: %s]] (%s)", e.To, desc))
			} else {
				opts = append(opts, fmt.Sprintf("[[NEXT: %s]]", e.To))
			}
		}
		parts = append(parts, "完成后在末尾单独附一行下一步标记："+strings.Join(opts, " 或 "))
	}

	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

func stripRouteTag(raw string) (cleaned string, chosenTarget string) {
	matches := nextRouteTagRe.FindAllStringSubmatchIndex(raw, -1)
	if len(matches) == 0 {
		return strings.TrimSpace(raw), ""
	}
	last := matches[len(matches)-1]
	chosenTarget = raw[last[2]:last[3]]
	cleaned = strings.TrimSpace(raw[:last[0]] + raw[last[1]:])
	return cleaned, chosenTarget
}

func selectOutgoingEdges(
	node NodeSpec,
	outEdges []EdgeSpec,
	explicitRoute string,
	exitCode int,
	edgeCounts map[string]int,
) []EdgeSpec {
	if len(outEdges) == 0 {
		return nil
	}

	withinLimit := func(e EdgeSpec) bool {
		if !e.Loop {
			return true
		}
		limit := e.MaxLoops
		if limit <= 0 {
			limit = DefaultEdgeMaxLoop
		}
		return edgeCounts[e.ID] < limit
	}

	if node.Kind == NodeKindShell {
		hasCond := slices.ContainsFunc(outEdges, func(e EdgeSpec) bool {
			return e.Condition == "exit_ok" || e.Condition == "exit_err"
		})
		if hasCond {
			want := "exit_ok"
			if exitCode != 0 {
				want = "exit_err"
			}
			var picked []EdgeSpec
			for _, e := range outEdges {
				if (e.Condition == want || e.Condition == "") && withinLimit(e) {
					picked = append(picked, e)
				}
			}
			if len(picked) > 0 {
				return picked
			}
		}
	}

	if isBranchRoutingNeeded(outEdges) {
		if explicitRoute != "" {
			for _, e := range outEdges {
				if strings.EqualFold(e.To, explicitRoute) && withinLimit(e) {
					return []EdgeSpec{e}
				}
			}
		}
		// Fallback when route tag omitted or loop budget exhausted: pick first non-loop forward edge.
		for _, e := range outEdges {
			if !e.Loop {
				return []EdgeSpec{e}
			}
		}
		for _, e := range outEdges {
			if withinLimit(e) {
				return []EdgeSpec{e}
			}
		}
		return nil
	}

	// Standard parallel fan-out (or single edge): activate all edges within loop limit.
	var active []EdgeSpec
	for _, e := range outEdges {
		if withinLimit(e) {
			active = append(active, e)
		}
	}
	return active
}

func resolveHumanTargets(g *SessionGraph, nodeID string, req HumanDecisionRequest) ([]string, error) {
	if req.Finish {
		return nil, nil
	}
	if len(req.NextNodeIDs) > 0 {
		var valid []string
		for _, tid := range req.NextNodeIDs {
			tid = strings.TrimSpace(tid)
			if tid == "" {
				continue
			}
			if !hasNode(g, tid) {
				return nil, fmt.Errorf("目标节点 %q 不存在", tid)
			}
			if !slices.Contains(valid, tid) {
				valid = append(valid, tid)
			}
		}
		return valid, nil
	}
	// Default when NextNodeIDs not specified: take all non-loop forward outgoing edges.
	out := outgoingEdges(g, nodeID)
	var forward []string
	for _, e := range out {
		if !e.Loop && !slices.Contains(forward, e.To) {
			forward = append(forward, e.To)
		}
	}
	if len(forward) == 0 && len(out) == 1 {
		forward = append(forward, out[0].To)
	}
	return forward, nil
}

func isLoopTransition(g *SessionGraph, fromID, toID string) bool {
	for _, e := range g.Edges {
		if e.From == fromID && e.To == toID {
			return e.Loop
		}
	}
	// An ad-hoc jump from a human node to any arbitrary node in the graph is treated like a direct/loop activation.
	return true
}

func recordEdgeTraverse(st *RunState, g *SessionGraph, fromID, toID string) {
	for _, e := range g.Edges {
		if e.From == fromID && e.To == toID {
			st.EdgeCounts[e.ID]++
			return
		}
	}
}

func recordHumanTurn(st *RunState, _ *SessionGraph, nodeID, input string, nextTargets []string) {
	ns := st.NodeStates[nodeID]
	if ns == nil {
		ns = &NodeRunState{NodeID: nodeID}
		st.NodeStates[nodeID] = ns
	}
	now := time.Now().Format(time.RFC3339)
	ns.Iterations++
	ns.Status = RunStatusSucceeded
	trimmed := strings.TrimSpace(input)
	if trimmed == "" {
		trimmed = "（人工确认通过）"
	}
	ns.LatestOutput = trimmed
	ns.History = append(ns.History, NodeTurnRecord{
		Round:       ns.Iterations,
		StartedAt:   now,
		FinishedAt:  now,
		TriggeredBy: slices.Clone(ns.PendingFrom),
		Output:      trimmed,
		ChosenNext:  slices.Clone(nextTargets),
	})
	ns.PendingFrom = nil
	st.WaitingNodes = slices.DeleteFunc(st.WaitingNodes, func(id string) bool {
		return id == nodeID
	})
}

// --- Real Local OAuth CLI Executor (Codex & AGY + Shell) ---

type defaultCLIExecutor struct{}

func (defaultCLIExecutor) RunShell(ctx context.Context, script, workDir, handoffIn string) (string, int, error) {
	if strings.TrimSpace(script) == "" {
		return "", 0, nil
	}
	if workDir != "" {
		_ = os.MkdirAll(workDir, 0o750)
	}
	cmd := exec.CommandContext(ctx, "/bin/zsh", "-lc", script) //nolint:gosec
	cmd.Dir = workDir
	env := append(os.Environ(), "PATH="+extendedPath())
	if handoffIn != "" {
		env = append(env, "UPSTREAM_CONTEXT="+handoffIn)
	}
	cmd.Env = env
	var combined bytes.Buffer
	cmd.Stdout = &combined
	cmd.Stderr = &combined
	err := cmd.Run()
	exitCode := 0
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			exitCode = ee.ExitCode()
		} else {
			exitCode = 1
		}
	}
	return strings.TrimSpace(combined.String()), exitCode, err
}

func (defaultCLIExecutor) RunAgent(ctx context.Context, req AgentExecRequest) (string, string, string, error) {
	harnessName := strings.ToLower(strings.TrimSpace(req.Harness))
	if harnessName == "" {
		harnessName = "codex"
	}
	if harnessName != "codex" && harnessName != "agy" {
		return "", "", "", fmt.Errorf("仅支持 codex 和 agy（收到 %q）", harnessName)
	}
	bin := resolveLocalBin(harnessName)
	if bin == "" {
		return "", "", "", fmt.Errorf("本机未找到 %s CLI，请检查 ~/.local/bin", harnessName)
	}
	if req.WorkDir != "" {
		_ = os.MkdirAll(req.WorkDir, 0o750)
	}

	// Primary path: run inside a persistent tmux interactive TUI session (`agy -i` / `codex`)
	// so the user can attach directly into the real running TUI from browser xterm.js or VS Code terminal.
	if tmuxBin := resolveLocalBin("tmux"); tmuxBin != "" {
		return runAgentInTmux(ctx, tmuxBin, bin, harnessName, req)
	}

	var (
		args  []string
		stdin string
	)
	switch harnessName {
	case "codex":
		// Open full local permissions (--dangerously-bypass-approvals-and-sandbox)
		// so Codex can freely access GitLab/network, worktrees, reference repos, and SSH nodes.
		args = append(args, "exec")
		if req.PrevSessionID != "" {
			args = append(args, "resume")
		}
		args = append(args, "--dangerously-bypass-approvals-and-sandbox")
		if m := strings.TrimSpace(req.Model); m != "" {
			args = append(args, "--model", m)
		}
		if ef := strings.TrimSpace(req.Effort); ef != "" {
			args = append(args, "--config", "model_reasoning_effort="+strconv.Quote(ef))
		}
		args = append(args, "--skip-git-repo-check", "--json")
		if req.PrevSessionID != "" {
			args = append(args, req.PrevSessionID)
		}
		args = append(args, "-")
		stdin = req.Prompt

	case "agy":
		// Open full local permissions (--dangerously-skip-permissions without --sandbox
		// and without --disable-slash-commands so local skills, SSH, and git push work unrestricted).
		args = append(args, "--dangerously-skip-permissions", "--output-format", "stream-json")
		if m := strings.TrimSpace(req.Model); m != "" {
			args = append(args, "--model", m)
		}
		if ef := strings.TrimSpace(req.Effort); ef != "" {
			args = append(args, "--effort", ef)
		}
		if req.PrevSessionID != "" {
			args = append(args, "--conversation", req.PrevSessionID)
		}
		args = append(args, "-p", req.Prompt)

	default:
		return "", "", "", fmt.Errorf("仅支持 codex 和 agy（收到 %q）", harnessName)
	}

	cmd := exec.CommandContext(ctx, bin, args...) //nolint:gosec
	cmd.Dir = req.WorkDir
	env := append(os.Environ(), "PATH="+extendedPath())
	if harnessName == "codex" {
		env = maybeInjectProxy(env)
	}
	cmd.Env = env
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}

	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	stdoutPipe, pipeErr := cmd.StdoutPipe()
	if pipeErr != nil {
		return "", "", "", pipeErr
	}
	if startErr := cmd.Start(); startErr != nil {
		return "", "", "", startErr
	}

	sid, reply, rawStdout := streamAgentJSONOutput(harnessName, stdoutPipe, req.PrevSessionID, func(cliSID string) {
		if req.OnProgress != nil {
			req.OnProgress(cliSID, req.TmuxSession)
		}
	})
	runErr := cmd.Wait()

	// If resuming an expired/non-existent session failed before producing a reply, retry once as a fresh session.
	if runErr != nil && req.PrevSessionID != "" && reply == "" && ctx.Err() == nil {
		freshReq := req
		freshReq.PrevSessionID = ""
		return (defaultCLIExecutor{}).RunAgent(ctx, freshReq)
	}
	if runErr != nil {
		errDetail := strings.TrimSpace(stderrBuf.String())
		if errDetail == "" {
			errDetail = strings.TrimSpace(rawStdout)
		}
		if len(errDetail) > 800 {
			errDetail = errDetail[len(errDetail)-800:]
		}
		return reply, sid, stderrBuf.String(), fmt.Errorf("%s 执行失败: %v (%s)", harnessName, runErr, errDetail)
	}
	return reply, sid, stderrBuf.String(), nil
}

func streamAgentJSONOutput(
	provider string,
	r io.Reader,
	initialSessionID string,
	onSessionID func(cliSessionID string),
) (sessionID, reply, rawAll string) {
	sessionID = initialSessionID
	var rawBuf strings.Builder
	var deltaBuf strings.Builder
	reportedSID := initialSessionID

	emitSID := func() {
		if onSessionID != nil && sessionID != "" && sessionID != reportedSID {
			reportedSID = sessionID
			onSessionID(sessionID)
		}
	}

	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	for scanner.Scan() {
		rawLine := scanner.Text()
		rawBuf.WriteString(rawLine)
		rawBuf.WriteByte('\n')
		line := strings.TrimSpace(rawLine)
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
					emitSID()
				}
				if ev.Type == "item.completed" && ev.Item.Type == "agent_message" && strings.TrimSpace(ev.Item.Text) != "" {
					reply = ev.Item.Text
				}
			}

		case "agy":
			var ev struct {
				Event          string `json:"event"`
				ConversationID string `json:"conversation_id"`
				StepUpdate     struct {
					ConversationID string `json:"conversation_id"`
					TextDelta      string `json:"text_delta"`
				} `json:"step_update"`
				Result struct {
					ConversationID string `json:"conversation_id"`
					Response       string `json:"response"`
				} `json:"result"`
			}
			if json.Unmarshal([]byte(line), &ev) == nil {
				if ev.ConversationID != "" {
					sessionID = ev.ConversationID
					emitSID()
				}
				if ev.Event == "step_update" {
					if ev.StepUpdate.ConversationID != "" {
						sessionID = ev.StepUpdate.ConversationID
						emitSID()
					}
					if ev.StepUpdate.TextDelta != "" {
						deltaBuf.WriteString(ev.StepUpdate.TextDelta)
					}
				}
				if ev.Event == "result" {
					if ev.Result.ConversationID != "" {
						sessionID = ev.Result.ConversationID
						emitSID()
					}
					if strings.TrimSpace(ev.Result.Response) != "" {
						reply = ev.Result.Response
					}
				}
			}
		}
	}

	rawAll = rawBuf.String()
	if reply == "" && !strings.HasPrefix(strings.TrimSpace(rawAll), "{") {
		reply = strings.TrimSpace(rawAll)
	}
	if reply == "" && provider == "agy" {
		reply = strings.TrimSpace(deltaBuf.String())
	}
	emitSID()
	return sessionID, reply, rawAll
}

func extendedPath() string {
	home, _ := os.UserHomeDir()
	extra := []string{
		filepath.Join(home, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
	}
	if cur := os.Getenv("PATH"); cur != "" {
		extra = append([]string{cur}, extra...)
	}
	return strings.Join(extra, string(os.PathListSeparator))
}

func resolveLocalBin(name string) string {
	for _, dir := range filepath.SplitList(extendedPath()) {
		if dir == "" {
			continue
		}
		cand := filepath.Join(dir, name)
		if info, err := os.Stat(cand); err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return cand
		}
	}
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	return ""
}

func maybeInjectProxy(env []string) []string {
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
	c, err := net.DialTimeout("tcp", localProxyAddr, 30*time.Millisecond)
	if err != nil {
		return env
	}
	_ = c.Close()
	p := "http://" + localProxyAddr
	return append(env, "HTTP_PROXY="+p, "HTTPS_PROXY="+p, "NO_PROXY=localhost,127.0.0.1")
}
