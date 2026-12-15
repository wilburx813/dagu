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
	Prompt        string
	WorkDir       string
	OnProgress    func(cliSessionID, liveOutput string)
}

type nodeProgressMsg struct {
	nodeID       string
	cliSessionID string
	liveOutput   string
}

type pendingActivation struct {
	triggeredBy []string
	viaLoop     bool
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
}

type activeRunHandle struct {
	cancel context.CancelFunc
	humanC chan humanDecisionMsg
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
		if !hasNode(graph, fromNodeID) {
			return nil, fmt.Errorf("指定的起始节点 %q 不存在", fromNodeID)
		}
		initialReady[fromNodeID] = &pendingActivation{viaLoop: true}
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
	handle := &activeRunHandle{cancel: cancel, humanC: humanC}

	e.mu.Lock()
	e.activeRuns[sessionID] = handle
	e.mu.Unlock()

	go e.runCoordinator(ctx, sessionID, state, initialReady, humanC, handle)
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
		if st.Status == RunStatusRunning || st.Status == RunStatusWaitingHuman {
			st.Status = RunStatusStopped
			st.ActiveNodes = []string{}
			st.WaitingNodes = []string{}
			st.FinishedAt = time.Now().Format(time.RFC3339)
			st.UpdatedAt = st.FinishedAt
			for _, ns := range st.NodeStates {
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
	newHandle := &activeRunHandle{cancel: cancel, humanC: humanC}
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
				ns.LiveOutput = ""
				ns.PendingFrom = slices.Clone(act.triggeredBy)

				workDir := strings.TrimSpace(graph.WorkingDir)
				if workDir == "" {
					workDir = e.defaultCwd
				}
				prevSID := ns.CLISessionID
				if prevSID == "" && strings.TrimSpace(node.SessionID) != "" {
					prevSID = strings.TrimSpace(node.SessionID)
					ns.CLISessionID = prevSID
				}
				round := ns.Iterations + 1
				contextNotesText := buildAttachedContextNotes(graph, node)
				handoffText := buildHandoffContext(graph, state, node, act.triggeredBy)
				outEdges := outgoingEdges(graph, nodeID)
				fullPrompt := composeAgentPrompt(node, round, prevSID != "", contextNotesText, handoffText, outEdges)
				recordedIn := combineRecordedInputs(contextNotesText, handoffText)
				trigCopy := slices.Clone(act.triggeredBy)
				startedAt := time.Now().Format(time.RFC3339)

				go func(n NodeSpec, wd, pSID, prompt, hIn, sAt string, trigs []string) {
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
						}
						return
					}
					reply, newSID, logTxt, runErr := e.cli.RunAgent(ctx, AgentExecRequest{
						Harness:       n.Harness,
						Model:         n.Model,
						Effort:        n.Effort,
						Sandbox:       n.Sandbox,
						PrevSessionID: pSID,
						Prompt:        prompt,
						WorkDir:       wd,
						OnProgress: func(sid, liveOut string) {
							select {
							case progressC <- nodeProgressMsg{
								nodeID:       n.ID,
								cliSessionID: sid,
								liveOutput:   liveOut,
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
					}
				}(node, workDir, prevSID, fullPrompt, recordedIn, startedAt, trigCopy)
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
			if pMsg.liveOutput != "" && ns.LiveOutput != pMsg.liveOutput {
				ns.LiveOutput = pMsg.liveOutput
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
			ns.LiveOutput = ""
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
			chosenEdges := selectOutgoingEdges(nodeSpec, outEdges, explicitRoute, msg.exitCode, state.EdgeCounts)
			chosenTargets := make([]string, 0, len(chosenEdges))
			for _, ed := range chosenEdges {
				state.EdgeCounts[ed.ID]++
				chosenTargets = append(chosenTargets, ed.To)
				mergeActivation(ready, ed.To, msg.nodeID, ed.Loop)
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
	for _, e := range g.Edges {
		if !e.Loop {
			inDeg[e.To]++
		}
	}
	var out []string
	for _, n := range g.Nodes {
		if inDeg[n.ID] == 0 {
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

// buildHandoffContext automatically gathers the latest outputs from direct
// upstream nodes (prioritizing the node(s) that triggered this step, such as
// human feedback or a loop critique) so downstream nodes never need manual
// output-variable plumbing.
func buildHandoffContext(g *SessionGraph, st *RunState, target NodeSpec, triggeredBy []string) string {
	if target.IsolateContext {
		return ""
	}
	seen := make(map[string]bool)
	var orderedSources []string
	for _, tid := range triggeredBy {
		if tid != "" && !seen[tid] {
			seen[tid] = true
			orderedSources = append(orderedSources, tid)
		}
	}
	for _, e := range g.Edges {
		if e.To == target.ID && !seen[e.From] {
			seen[e.From] = true
			orderedSources = append(orderedSources, e.From)
		}
	}

	var sections []string
	for _, srcID := range orderedSources {
		ns := st.NodeStates[srcID]
		if ns == nil || strings.TrimSpace(ns.LatestOutput) == "" {
			continue
		}
		srcSpec, ok := findNode(g, srcID)
		srcTitle := srcID
		kindLabel := "上游节点"
		if ok {
			srcTitle = srcSpec.Name
			switch srcSpec.Kind {
			case NodeKindHuman:
				kindLabel = "人类节点输入 / 审批意见"
			case NodeKindAgent:
				kindLabel = strings.ToUpper(srcSpec.Harness) + " 节点输出"
			case NodeKindShell:
				kindLabel = "命令节点输出"
			}
		}
		isTrigger := slices.Contains(triggeredBy, srcID)
		header := fmt.Sprintf("### 来自「%s」（%s，第 %d 轮）", srcTitle, kindLabel, ns.Iterations)
		if isTrigger && len(orderedSources) > 1 {
			header += " [本次触发来源]"
		}
		sections = append(sections, header+"\n"+strings.TrimSpace(ns.LatestOutput))
	}
	return strings.Join(sections, "\n\n---\n\n")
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
		scope := "按需挂载"
		if c.Global {
			scope = "全局共享"
		}
		blocks = append(blocks, fmt.Sprintf("### [%s]（%s）\n%s", c.Title, scope, body))
	}
	return strings.Join(blocks, "\n\n")
}

func combineRecordedInputs(contextNotesText, handoffText string) string {
	var parts []string
	if contextNotesText != "" {
		parts = append(parts, "【Session 挂载资料便签】\n"+contextNotesText)
	}
	if handoffText != "" {
		parts = append(parts, "【上游节点交接输出】\n"+handoffText)
	}
	return strings.Join(parts, "\n\n================\n\n")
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
	round int,
	isResumedSession bool,
	contextNotesText string,
	handoffText string,
	outEdges []EdgeSpec,
) string {
	var sb strings.Builder
	basePrompt := strings.TrimSpace(node.Prompt)

	if isResumedSession && round > 1 {
		fmt.Fprintf(&sb, "【第 %d 轮循环继续执行】请基于当前会话上下文与下方最新交接输入继续推进任务。\n", round)
		if basePrompt != "" {
			fmt.Fprintf(&sb, "本节点职责：%s\n", basePrompt)
		}
	} else {
		if basePrompt != "" {
			sb.WriteString(basePrompt)
			sb.WriteString("\n")
		} else {
			fmt.Fprintf(&sb, "请执行节点「%s」的任务并直接输出结果。\n", node.Name)
		}
	}

	if contextNotesText != "" {
		sb.WriteString("\n## Session 挂载资料便签（按需参考，若是本地路径/链接可直接读取）\n\n")
		sb.WriteString(contextNotesText)
		sb.WriteString("\n")
	}

	if handoffText != "" {
		sb.WriteString("\n## 上游交接内容（自动读取）\n\n")
		sb.WriteString(handoffText)
		sb.WriteString("\n")
	}

	if isBranchRoutingNeeded(outEdges) {
		sb.WriteString("\n---\n【下一步流转路由选择】完成你的正文输出后，请在回复的最后一行单独写明下一步流转的目标节点标记（严格从以下选项中选一个）：\n")
		for _, e := range outEdges {
			desc := strings.TrimSpace(e.Label)
			if desc == "" {
				if e.Loop {
					desc = "循环回跳到 " + e.To
				} else {
					desc = "流转到 " + e.To
				}
			}
			fmt.Fprintf(&sb, "- [[NEXT: %s]] （%s）\n", e.To, desc)
		}
	}

	return strings.TrimSpace(sb.String())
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
	bin := resolveLocalBin(harnessName)
	if bin == "" {
		return "", "", "", fmt.Errorf("本机未找到 %s CLI，请检查 ~/.local/bin", harnessName)
	}
	if req.WorkDir != "" {
		_ = os.MkdirAll(req.WorkDir, 0o750)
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

	sid, reply, rawStdout := streamAgentJSONOutput(harnessName, stdoutPipe, req.PrevSessionID, req.OnProgress)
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
	onProgress func(cliSessionID, liveOutput string),
) (sessionID, reply, rawAll string) {
	sessionID = initialSessionID
	var rawBuf strings.Builder
	var liveBuf strings.Builder
	lastEmit := time.Time{}
	reportedSID := initialSessionID

	emit := func(force bool) {
		if onProgress == nil {
			return
		}
		sidChanged := sessionID != "" && sessionID != reportedSID
		if !force && !sidChanged && time.Since(lastEmit) < 350*time.Millisecond {
			return
		}
		reportedSID = sessionID
		lastEmit = time.Now()
		txt := strings.TrimSpace(liveBuf.String())
		if len(txt) > 12000 {
			txt = "…（前略）\n" + txt[len(txt)-12000:]
		}
		onProgress(sessionID, txt)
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

		updated := false
		switch provider {
		case "codex":
			var ev struct {
				Type     string `json:"type"`
				ThreadID string `json:"thread_id"`
				Item     struct {
					Type    string `json:"type"`
					Text    string `json:"text"`
					Command string `json:"command"`
				} `json:"item"`
			}
			if json.Unmarshal([]byte(line), &ev) == nil {
				if ev.Type == "thread.started" && ev.ThreadID != "" {
					sessionID = ev.ThreadID
					updated = true
				}
				if ev.Type == "item.started" && ev.Item.Type == "command_execution" && strings.TrimSpace(ev.Item.Command) != "" {
					liveBuf.WriteString("\n$ " + strings.TrimSpace(ev.Item.Command) + "\n")
					updated = true
				}
				if ev.Type == "item.completed" {
					switch ev.Item.Type {
					case "reasoning":
						if t := strings.TrimSpace(ev.Item.Text); t != "" {
							liveBuf.WriteString("\n[思考] " + t + "\n")
							updated = true
						}
					case "agent_message":
						if t := strings.TrimSpace(ev.Item.Text); t != "" {
							reply = ev.Item.Text
							liveBuf.WriteString("\n" + t + "\n")
							updated = true
						}
					}
				}
			}

		case "agy":
			var ev struct {
				Event          string `json:"event"`
				ConversationID string `json:"conversation_id"`
				StepUpdate     struct {
					ConversationID string `json:"conversation_id"`
					State          string `json:"state"`
					StepType       string `json:"step_type"`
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
					updated = true
				}
				if ev.Event == "step_update" {
					if ev.StepUpdate.ConversationID != "" {
						sessionID = ev.StepUpdate.ConversationID
						updated = true
					}
					if ev.StepUpdate.TextDelta != "" {
						liveBuf.WriteString(ev.StepUpdate.TextDelta)
						updated = true
					} else if ev.StepUpdate.State == "ACTIVE" &&
						ev.StepUpdate.StepType != "" &&
						ev.StepUpdate.StepType != "agent_response" &&
						ev.StepUpdate.StepType != "user_input" {
						liveBuf.WriteString("\n[执行步骤: " + ev.StepUpdate.StepType + "]\n")
						updated = true
					}
				}
				if ev.Event == "result" {
					if ev.Result.ConversationID != "" {
						sessionID = ev.Result.ConversationID
						updated = true
					}
					if strings.TrimSpace(ev.Result.Response) != "" {
						reply = ev.Result.Response
					}
				}
			}
		}

		if updated {
			emit(false)
		}
	}

	rawAll = rawBuf.String()
	if reply == "" && !strings.HasPrefix(strings.TrimSpace(rawAll), "{") {
		reply = strings.TrimSpace(rawAll)
	}
	if reply == "" && provider == "agy" {
		reply = strings.TrimSpace(liveBuf.String())
	}
	emit(true)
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
