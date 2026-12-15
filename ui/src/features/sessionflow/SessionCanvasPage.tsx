// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  ArrowLeft,
  BookmarkPlus,
  Bot,
  CheckCircle2,
  Code2,
  CopyPlus,
  FolderGit2,
  GripVertical,
  LayoutGrid,
  Layers,
  Loader2,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Square,
  Trash2,
  UserCheck,
  X,
  XCircle,
} from 'lucide-react';
import React, {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useSimpleToast } from '@/components/ui/simple-toast';
import { AppBarContext } from '@/contexts/AppBarContext';
import { useLocalHarnesses } from '@/features/sessions/api';
import { cn } from '@/lib/utils';
import {
  createSessionFlow,
  createSessionTemplate,
  deleteNodePreset,
  resetSessionFlowRun,
  saveSessionFlowGraph,
  saveSessionFlowYAML,
  saveSessionTemplateGraph,
  saveSessionTemplateYAML,
  startSessionFlowRun,
  stopSessionFlowRun,
  submitSessionHumanDecision,
  upsertNodePreset,
  useNodePresets,
  useSessionFlowDetail,
  useSessionFlowSSE,
  useSessionTemplateDetail,
  type EdgeSpec,
  type NodeKind,
  type NodePreset,
  type NodeSpec,
  type RunStatus,
  type SessionGraph,
} from './api';
import {
  buildEdgeGeometry,
  computeAutoLayout,
  ensureNodeCoordinates,
  NODE_HEIGHT,
  NODE_WIDTH,
} from './layout';

const EFFORTS_BY_HARNESS: Record<string, string[]> = {
  codex: ['low', 'medium', 'high', 'xhigh'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
};

function statusLabel(st?: RunStatus): { text: string; cls: string } {
  switch (st) {
    case 'running':
      return {
        text: '运行中',
        cls: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30',
      };
    case 'waiting_human':
      return {
        text: '待你决策',
        cls: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/40',
      };
    case 'succeeded':
      return {
        text: '已完成',
        cls: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30',
      };
    case 'failed':
      return {
        text: '执行失败',
        cls: 'bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30',
      };
    case 'stopped':
      return {
        text: '已停止',
        cls: 'bg-muted text-muted-foreground border-border',
      };
    default:
      return {
        text: '空闲',
        cls: 'bg-muted text-muted-foreground border-border',
      };
  }
}

function nextUniqueNodeId(nodes: NodeSpec[], prefix: string): string {
  const cleanPrefix =
    prefix.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'node';
  const used = new Set(nodes.map((n) => n.id));
  for (let i = 1; i < 999; i++) {
    const cand = `${cleanPrefix}_${i}`;
    if (!used.has(cand)) return cand;
  }
  return `${cleanPrefix}_${Date.now()}`;
}

export default function SessionCanvasPage(): React.ReactElement {
  const { sessionId, templateId } = useParams<{
    sessionId?: string;
    templateId?: string;
  }>();
  const isTemplateMode = Boolean(templateId);
  const activeDocId = isTemplateMode ? templateId : sessionId;

  const navigate = useNavigate();
  const appBar = useContext(AppBarContext);
  const { showToast } = useSimpleToast();

  useSessionFlowSSE(activeDocId, isTemplateMode ? 'template' : 'session');
  const sessionQuery = useSessionFlowDetail(
    isTemplateMode ? undefined : sessionId
  );
  const templateQuery = useSessionTemplateDetail(
    isTemplateMode ? templateId : undefined
  );
  const { data: presetsData, mutate: mutatePresets } = useNodePresets();
  const { data: harnessData } = useLocalHarnesses();

  const docData = isTemplateMode ? templateQuery.data : sessionQuery.data;
  const docError = isTemplateMode ? templateQuery.error : sessionQuery.error;
  const docLoading = isTemplateMode
    ? templateQuery.isLoading
    : sessionQuery.isLoading;
  const runState = isTemplateMode ? null : (sessionQuery.data?.runState ?? null);

  const [graph, setGraph] = useState<SessionGraph | null>(null);
  const [saving, setSaving] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [yamlModalOpen, setYamlModalOpen] = useState(false);
  const [yamlDraft, setYamlDraft] = useState('');
  const [customModelTyping, setCustomModelTyping] = useState(false);

  // Node Presets shelf & pointer-drag state (collapsed when empty so canvas stays clean)
  const [presetsOpen, setPresetsOpen] = useState(false);
  const presetsAutoOpenedRef = useRef(false);
  useEffect(() => {
    if (
      !presetsAutoOpenedRef.current &&
      (presetsData?.presets?.length ?? 0) > 0
    ) {
      presetsAutoOpenedRef.current = true;
      setPresetsOpen(true);
      setPan((p) => (p.x < 120 ? { ...p, x: 245 } : p));
    }
  }, [presetsData?.presets?.length]);
  const [confirmDeletePresetId, setConfirmDeletePresetId] = useState<
    string | null
  >(null);
  const [draggingPreset, setDraggingPreset] = useState<{
    preset: NodePreset;
    startX: number;
    startY: number;
    clientX: number;
    clientY: number;
    moved: boolean;
  } | null>(null);

  // Save-as-Template modal state
  const [saveTplOpen, setSaveTplOpen] = useState(false);
  const [tplTitle, setTplTitle] = useState('');
  const [tplDesc, setTplDesc] = useState('');
  const [savingTpl, setSavingTpl] = useState(false);
  const [creatingFromTpl, setCreatingFromTpl] = useState(false);

  // Canvas pan & zoom
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [pan, setPan] = useState({ x: 40, y: 24 });
  const [zoom, setZoom] = useState(1);
  const panDragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // Node dragging & port edge-connecting state
  const nodeDragRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const [connectingFrom, setConnectingFrom] = useState<{
    fromId: string;
    cursorX: number;
    cursorY: number;
  } | null>(null);

  // Human decision form state
  const [humanInput, setHumanInput] = useState('');
  const [submittingHuman, setSubmittingHuman] = useState(false);
  const [selectedHistoryRound, setSelectedHistoryRound] = useState<
    number | null
  >(null);

  // Debounced auto-save timer
  const saveTimerRef = useRef<number | null>(null);
  const pendingSaveRef = useRef<SessionGraph | null>(null);

  const flushSave = useCallback(
    async (nextGraph: SessionGraph) => {
      if (!activeDocId) return;
      setSaving(true);
      try {
        if (isTemplateMode) {
          const saved = await saveSessionTemplateGraph(activeDocId, nextGraph);
          setGraph((curr) => {
            if (!curr || pendingSaveRef.current !== null) return curr;
            return ensureNodeCoordinates(saved.graph);
          });
          await templateQuery.mutate(saved, { revalidate: false });
        } else {
          const saved = await saveSessionFlowGraph(activeDocId, nextGraph);
          setGraph((curr) => {
            if (!curr || pendingSaveRef.current !== null) return curr;
            return ensureNodeCoordinates(saved.graph);
          });
          await sessionQuery.mutate(saved, { revalidate: false });
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), {
          variant: 'info',
        });
      } finally {
        setSaving(false);
      }
    },
    [activeDocId, isTemplateMode, sessionQuery, templateQuery, showToast]
  );

  const updateGraph = useCallback(
    (updater: (prev: SessionGraph) => SessionGraph, immediate = false) => {
      setGraph((prev) => {
        if (!prev) return prev;
        const next = updater(prev);
        pendingSaveRef.current = next;
        if (saveTimerRef.current) {
          window.clearTimeout(saveTimerRef.current);
        }
        if (immediate) {
          pendingSaveRef.current = null;
          void flushSave(next);
        } else {
          saveTimerRef.current = window.setTimeout(() => {
            const toSave = pendingSaveRef.current;
            pendingSaveRef.current = null;
            if (toSave) void flushSave(toSave);
          }, 350);
        }
        return next;
      });
    },
    [flushSave]
  );

  // Reset local state when switching between sessions / templates
  const lastDocKeyRef = useRef<string>('');
  const lastServerYamlRef = useRef<string>('');
  useEffect(() => {
    const key = `${isTemplateMode ? 'tpl' : 'sess'}:${activeDocId ?? ''}`;
    if (key !== lastDocKeyRef.current) {
      lastDocKeyRef.current = key;
      lastServerYamlRef.current = '';
      pendingSaveRef.current = null;
      setGraph(null);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
    }
  }, [activeDocId, isTemplateMode]);

  useEffect(() => {
    if (!docData?.graph) return;
    if (docData.yaml !== lastServerYamlRef.current && !pendingSaveRef.current) {
      lastServerYamlRef.current = docData.yaml;
      const positioned = ensureNodeCoordinates(docData.graph);
      setGraph(positioned);
      setYamlDraft(docData.yaml);
    }
  }, [docData?.graph, docData?.yaml]);

  useEffect(() => {
    if (graph?.title) {
      appBar.setTitle(
        isTemplateMode ? `[模板] ${graph.title}` : graph.title
      );
    }
  }, [appBar, graph?.title, isTemplateMode]);

  // Auto-focus waiting human node when run pauses for human input
  const waitingNodeIds = runState?.waitingNodes ?? [];
  const firstWaitingId = waitingNodeIds[0] ?? null;
  const lastAutoFocusedWaitingRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      firstWaitingId &&
      lastAutoFocusedWaitingRef.current !== firstWaitingId
    ) {
      lastAutoFocusedWaitingRef.current = firstWaitingId;
      setSelectedNodeId(firstWaitingId);
      setSelectedEdgeId(null);
    } else if (!firstWaitingId) {
      lastAutoFocusedWaitingRef.current = null;
    }
  }, [firstWaitingId]);

  useEffect(() => {
    setSelectedHistoryRound(null);
    setCustomModelTyping(false);
  }, [selectedNodeId]);

  const clientToCanvas = useCallback(
    (clientX: number, clientY: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return { x: 120, y: 180 };
      return {
        x: (clientX - rect.left - pan.x) / zoom,
        y: (clientY - rect.top - pan.y) / zoom,
      };
    },
    [pan.x, pan.y, zoom]
  );

  const insertPresetNode = useCallback(
    (preset: NodePreset, dropPosition?: { x: number; y: number }) => {
      if (!graph) return;
      const prefix =
        preset.kind === 'human' ? 'human' : preset.harness || 'codex';
      const newId = nextUniqueNodeId(graph.nodes, prefix);

      let x = dropPosition?.x;
      let y = dropPosition?.y;
      const anchorId = dropPosition ? undefined : selectedNodeId;

      if (x === undefined || y === undefined) {
        const anchor = anchorId
          ? graph.nodes.find((n) => n.id === anchorId)
          : graph.nodes[graph.nodes.length - 1];
        const baseX = anchor ? (anchor.x ?? 100) + 310 : 120;
        const baseY = anchor ? (anchor.y ?? 180) : 180;
        const colliding = graph.nodes.filter(
          (n) =>
            Math.abs((n.x ?? 0) - baseX) < 120 &&
            Math.abs((n.y ?? 0) - baseY) < 90
        ).length;
        x = baseX;
        y = baseY + colliding * 130;
      } else {
        x = Math.round(x);
        y = Math.round(y);
      }

      const newNode: NodeSpec = {
        id: newId,
        name: preset.name,
        kind: preset.kind === 'human' ? 'human' : 'agent',
        ...(preset.kind !== 'human'
          ? {
              harness: preset.harness || 'codex',
              model: preset.model || undefined,
              effort: preset.effort || 'high',
              isolateContext: preset.isolateContext || undefined,
            }
          : {}),
        prompt: preset.prompt ?? '',
        x,
        y,
      };

      updateGraph((prev) => {
        const nextEdges = [...prev.edges];
        if (anchorId && prev.nodes.some((n) => n.id === anchorId)) {
          nextEdges.push({
            id: `${anchorId}->${newId}`,
            from: anchorId,
            to: newId,
          });
        }
        return {
          ...prev,
          nodes: [...prev.nodes, newNode],
          edges: nextEdges,
        };
      }, true);

      setSelectedNodeId(newId);
      setSelectedEdgeId(null);
    },
    [graph, selectedNodeId, updateGraph]
  );

  // Global mouse move/up handlers for node drag, canvas pan, edge connect, and preset drag-in!
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (draggingPreset) {
        const dx = e.clientX - draggingPreset.startX;
        const dy = e.clientY - draggingPreset.startY;
        const moved =
          draggingPreset.moved || Math.abs(dx) > 5 || Math.abs(dy) > 5;
        setDraggingPreset((prev) =>
          prev
            ? { ...prev, clientX: e.clientX, clientY: e.clientY, moved }
            : null
        );
        return;
      }
      if (panDragRef.current) {
        const dx = e.clientX - panDragRef.current.startX;
        const dy = e.clientY - panDragRef.current.startY;
        setPan({
          x: panDragRef.current.origX + dx,
          y: panDragRef.current.origY + dy,
        });
        return;
      }
      if (nodeDragRef.current) {
        const d = nodeDragRef.current;
        const dx = (e.clientX - d.startClientX) / zoom;
        const dy = (e.clientY - d.startClientY) / zoom;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
          d.moved = true;
        }
        const nx = Math.round(d.origX + dx);
        const ny = Math.round(d.origY + dy);
        setGraph((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.map((n) =>
                  n.id === d.nodeId ? { ...n, x: nx, y: ny } : n
                ),
              }
            : prev
        );
        return;
      }
      if (connectingFrom) {
        const pt = clientToCanvas(e.clientX, e.clientY);
        setConnectingFrom((prev) =>
          prev ? { ...prev, cursorX: pt.x, cursorY: pt.y } : null
        );
      }
    };

    const onUp = (e: MouseEvent) => {
      if (draggingPreset) {
        const current = draggingPreset;
        setDraggingPreset(null);
        if (!current.moved) {
          // Single click on preset card -> auto-insert onto canvas!
          insertPresetNode(current.preset);
        } else {
          const rect = canvasRef.current?.getBoundingClientRect();
          if (
            rect &&
            e.clientX >= rect.left &&
            e.clientX <= rect.right &&
            e.clientY >= rect.top &&
            e.clientY <= rect.bottom
          ) {
            const pt = clientToCanvas(e.clientX, e.clientY);
            insertPresetNode(current.preset, {
              x: pt.x - NODE_WIDTH / 2,
              y: pt.y - NODE_HEIGHT / 2,
            });
          }
        }
        return;
      }
      if (panDragRef.current) {
        panDragRef.current = null;
      }
      if (nodeDragRef.current) {
        const moved = nodeDragRef.current.moved;
        nodeDragRef.current = null;
        if (moved && graph) {
          void flushSave(graph);
        }
      }
      if (connectingFrom) {
        setConnectingFrom(null);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [
    zoom,
    connectingFrom,
    draggingPreset,
    clientToCanvas,
    flushSave,
    graph,
    insertPresetNode,
  ]);

  const handleAddBlankNode = (
    spec: { kind: 'agent'; harness: 'codex' | 'agy' } | { kind: 'human' }
  ) => {
    insertPresetNode(
      spec.kind === 'agent'
        ? {
            id: '',
            name: spec.harness === 'codex' ? 'Codex 节点' : 'AGY 节点',
            kind: 'agent',
            harness: spec.harness,
            effort: 'high',
            prompt: '',
          }
        : {
            id: '',
            name: '人类节点',
            kind: 'human',
            prompt: '',
          }
    );
  };

  const handleSaveNodeAsPreset = async (node: NodeSpec) => {
    try {
      await upsertNodePreset({
        name: node.name,
        kind: node.kind === 'human' ? 'human' : 'agent',
        harness: node.kind === 'agent' ? node.harness || 'codex' : undefined,
        model: node.kind === 'agent' ? node.model || undefined : undefined,
        effort: node.kind === 'agent' ? node.effort || undefined : undefined,
        prompt: node.prompt ?? '',
        isolateContext: node.isolateContext || undefined,
      });
      await mutatePresets();
      setPresetsOpen(true);
      showToast(`已将「${node.name}」存入预制节点库，可随时拖入任意画布`, {
        variant: 'info',
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    }
  };

  const handleDeletePreset = async (e: React.MouseEvent, presetId: string) => {
    e.stopPropagation();
    e.preventDefault();
    if (confirmDeletePresetId !== presetId) {
      setConfirmDeletePresetId(presetId);
      return;
    }
    setConfirmDeletePresetId(null);
    try {
      await deleteNodePreset(presetId);
      await mutatePresets();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    }
  };

  const handleSaveSessionAsTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!graph || savingTpl) return;
    setSavingTpl(true);
    try {
      if (pendingSaveRef.current) {
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = null;
        await flushSave(pending);
      }
      const created = await createSessionTemplate({
        title: tplTitle.trim() || graph.title,
        description: tplDesc.trim() || undefined,
        graph,
      });
      setSaveTplOpen(false);
      showToast(`已保存为 Session 模板：${created.graph.title}`, {
        variant: 'info',
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setSavingTpl(false);
    }
  };

  const handleCreateSessionFromThisTemplate = async () => {
    if (!templateId || !graph || creatingFromTpl) return;
    setCreatingFromTpl(true);
    try {
      if (pendingSaveRef.current) {
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = null;
        await flushSave(pending);
      }
      const res = await createSessionFlow({
        templateId,
      });
      navigate(`/sessions/${encodeURIComponent(res.graph.id)}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setCreatingFromTpl(false);
    }
  };

  const handleConnectNodes = (fromId: string, toId: string) => {
    if (!graph || !fromId || !toId) return;
    if (graph.edges.some((e) => e.from === fromId && e.to === toId)) {
      return;
    }
    const fromNode = graph.nodes.find((n) => n.id === fromId);
    const toNode = graph.nodes.find((n) => n.id === toId);
    const looksLikeBackEdge =
      fromId === toId ||
      Boolean(fromNode && toNode && (toNode.x ?? 0) <= (fromNode.x ?? 0));

    const newEdgeId = `${fromId}->${toId}`;
    updateGraph(
      (prev) => ({
        ...prev,
        edges: [
          ...prev.edges,
          {
            id: newEdgeId,
            from: fromId,
            to: toId,
            loop: looksLikeBackEdge || undefined,
            maxLoops: looksLikeBackEdge ? 5 : undefined,
            label: looksLikeBackEdge ? '循环回跳' : '',
          },
        ],
      }),
      true
    );
  };

  const handleDeleteNode = (nodeId: string) => {
    updateGraph(
      (prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
        edges: prev.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
      }),
      true
    );
    if (selectedNodeId === nodeId) setSelectedNodeId(null);
  };

  const handleDeleteEdge = (edgeId: string) => {
    updateGraph(
      (prev) => ({
        ...prev,
        edges: prev.edges.filter((e) => e.id !== edgeId),
      }),
      true
    );
    if (selectedEdgeId === edgeId) setSelectedEdgeId(null);
  };

  const handleAutoLayout = () => {
    if (!graph) return;
    updateGraph(
      (prev) => ({
        ...prev,
        nodes: computeAutoLayout(prev),
      }),
      true
    );
    setPan({ x: presetsOpen ? 245 : 30, y: 24 });
    setZoom(1);
  };

  const handleStartRun = async (fromNodeId?: string, keepState = false) => {
    if (isTemplateMode || !sessionId || !graph) return;
    try {
      if (pendingSaveRef.current) {
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = null;
        await flushSave(pending);
      }
      await startSessionFlowRun(sessionId, { fromNodeId, keepState });
      await sessionQuery.mutate();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    }
  };

  const handleStopRun = async () => {
    if (isTemplateMode || !sessionId) return;
    await stopSessionFlowRun(sessionId);
    await sessionQuery.mutate();
  };

  const handleResetRun = async () => {
    if (isTemplateMode || !sessionId) return;
    await resetSessionFlowRun(sessionId);
    await sessionQuery.mutate();
  };

  const handleHumanSubmit = async (
    nodeId: string,
    opts: { nextNodeIds?: string[]; finish?: boolean }
  ) => {
    if (isTemplateMode || !sessionId || submittingHuman) return;
    setSubmittingHuman(true);
    try {
      await submitSessionHumanDecision(sessionId, nodeId, {
        input: humanInput,
        nextNodeIds: opts.nextNodeIds,
        finish: opts.finish,
      });
      setHumanInput('');
      await sessionQuery.mutate();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setSubmittingHuman(false);
    }
  };

  const runMeta = statusLabel(runState?.status);
  const isRunning = runState?.status === 'running';
  const presets = presetsData?.presets ?? [];

  const selectedNode = useMemo(
    () => graph?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [graph?.nodes, selectedNodeId]
  );
  const selectedEdge = useMemo(
    () => graph?.edges.find((e) => e.id === selectedEdgeId) ?? null,
    [graph?.edges, selectedEdgeId]
  );

  const nodeMap = useMemo(() => {
    const m = new Map<string, NodeSpec>();
    for (const n of graph?.nodes ?? []) m.set(n.id, n);
    return m;
  }, [graph?.nodes]);

  const maxBottomY = useMemo(() => {
    let maxY = 260;
    for (const n of graph?.nodes ?? []) {
      const b = (n.y ?? 0) + NODE_HEIGHT;
      if (b > maxY) maxY = b;
    }
    return maxY;
  }, [graph?.nodes]);

  const edgeGeometries = useMemo(() => {
    if (!graph) return [];
    let loopRank = 0;
    return graph.edges
      .map((edge) => {
        const fromNode = nodeMap.get(edge.from);
        const toNode = nodeMap.get(edge.to);
        if (!fromNode || !toNode) return null;
        const isBack =
          Boolean(edge.loop) ||
          (toNode.x ?? 0) <= (fromNode.x ?? 0) + NODE_WIDTH - 20;
        const rank = isBack ? loopRank++ : 0;
        return {
          edge,
          geo: buildEdgeGeometry(fromNode, toNode, edge, rank, maxBottomY),
        };
      })
      .filter(
        (
          item
        ): item is {
          edge: EdgeSpec;
          geo: ReturnType<typeof buildEdgeGeometry>;
        } => item !== null
      );
  }, [graph, nodeMap, maxBottomY]);

  if (docLoading && !graph) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        <Loader2 size={16} className="mr-2 animate-spin" />
        正在加载画布…
      </div>
    );
  }

  if (docError || !graph) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>
          加载{isTemplateMode ? '模板' : ' Session '}失败：
          {docError?.message ?? '未找到该文件'}
        </p>
      </div>
    );
  }

  const activeHarnessInfo =
    selectedNode?.kind !== 'human'
      ? harnessData?.harnesses.find(
          (h) => h.id === (selectedNode?.harness || 'codex')
        )
      : undefined;
  const availableModels = activeHarnessInfo?.models ?? [];
  const modelInCatalog =
    !selectedNode?.model ||
    availableModels.some((m) => m.id === selectedNode.model);

  const incomingNodes = selectedNode
    ? graph.edges
        .filter((e) => e.to === selectedNode.id)
        .map((e) => nodeMap.get(e.from))
        .filter((n): n is NodeSpec => Boolean(n))
    : [];
  const outgoingOfSelected = selectedNode
    ? graph.edges.filter((e) => e.from === selectedNode.id)
    : [];
  const selectedNodeRun = selectedNode
    ? runState?.nodeStates?.[selectedNode.id]
    : undefined;
  const isSelectedWaitingHuman =
    selectedNode?.kind === 'human' &&
    selectedNodeRun?.status === 'waiting_human';

  const historyList = selectedNodeRun?.history ?? [];
  const activeHistoryRecord =
    selectedHistoryRound !== null
      ? historyList.find((r) => r.round === selectedHistoryRound)
      : historyList[historyList.length - 1];

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
      {/* Top Header Bar */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {isTemplateMode && (
            <>
              <button
                type="button"
                onClick={() => navigate('/?tab=templates')}
                className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <ArrowLeft size={12} />
                模板库
              </button>
              <span className="shrink-0 rounded-full border border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                Session 模板
              </span>
            </>
          )}

          <input
            type="text"
            value={graph.title}
            onChange={(e) =>
              updateGraph((prev) => ({ ...prev, title: e.target.value }))
            }
            placeholder={isTemplateMode ? '模板名称' : '任务标题'}
            className="min-w-[160px] max-w-xs rounded border border-transparent bg-transparent px-1.5 py-0.5 text-sm font-semibold text-foreground hover:border-border focus:border-primary focus:bg-background focus:outline-none"
          />

          {isTemplateMode ? (
            <input
              type="text"
              value={graph.description ?? ''}
              onChange={(e) =>
                updateGraph((prev) => ({
                  ...prev,
                  description: e.target.value,
                }))
              }
              placeholder="一句话说明此模板适用的任务场景（可选）"
              className="hidden w-72 rounded-md border border-border bg-muted/30 px-2.5 py-1 text-xs text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none md:block"
            />
          ) : (
            <div className="hidden items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2 py-1 text-xs md:flex">
              <FolderGit2
                size={13}
                className="shrink-0 text-muted-foreground"
              />
              <input
                type="text"
                value={graph.workingDir ?? ''}
                onChange={(e) =>
                  updateGraph((prev) => ({
                    ...prev,
                    workingDir: e.target.value,
                  }))
                }
                placeholder="工作目录 working_dir"
                className="w-56 bg-transparent font-mono text-[11px] text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>
          )}

          <span className="hidden truncate font-mono text-[11px] text-muted-foreground xl:inline">
            {saving
              ? '保存中…'
              : isTemplateMode
                ? `已同步 ~/.dagu/templates/${graph.id}.yaml`
                : `已同步 ~/.dagu/sessions/${graph.id}.yaml`}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {isTemplateMode ? (
            <Button
              type="button"
              size="sm"
              disabled={creatingFromTpl}
              onClick={() => void handleCreateSessionFromThisTemplate()}
              className="h-7 px-3 text-xs"
            >
              {creatingFromTpl ? (
                <Loader2 size={12} className="mr-1 animate-spin" />
              ) : (
                <Plus size={13} className="mr-1" />
              )}
              用此模板创建 Session
            </Button>
          ) : (
            <>
              {firstWaitingId && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedNodeId(firstWaitingId);
                    setSelectedEdgeId(null);
                  }}
                  className="inline-flex animate-pulse items-center gap-1.5 rounded-full border border-amber-500/50 bg-amber-500/15 px-3 py-1 text-xs font-medium text-amber-600 dark:text-amber-400"
                >
                  <UserCheck size={13} />
                  人类节点「
                  {nodeMap.get(firstWaitingId)?.name ?? firstWaitingId}
                  」待你决策
                </button>
              )}

              <span
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium',
                  runMeta.cls
                )}
              >
                {isRunning && <Loader2 size={11} className="animate-spin" />}
                {runMeta.text}
                {runState && runState.totalSteps > 0
                  ? ` · ${runState.totalSteps} 步`
                  : ''}
              </span>

              {isRunning ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  onClick={() => void handleStopRun()}
                  className="h-7 px-3 text-xs"
                >
                  <Square size={12} className="mr-1" />
                  停止
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleStartRun()}
                  className="h-7 px-3 text-xs"
                >
                  <Play size={12} className="mr-1" />
                  运行
                </Button>
              )}

              {runState && !isRunning && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  title="清空运行状态与历史输出"
                  onClick={() => void handleResetRun()}
                  className="h-7 px-2 text-xs"
                >
                  <RotateCcw size={12} />
                </Button>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                title="将当前 Session 图结构保存为可复用的 Session 模板"
                onClick={() => {
                  setTplTitle(graph.title);
                  setTplDesc(graph.description ?? '');
                  setSaveTplOpen(true);
                }}
                className="h-7 px-2.5 text-xs"
              >
                <CopyPlus size={13} className="mr-1" />
                存为模板
              </Button>
            </>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setYamlDraft(docData?.yaml ?? '');
              setYamlModalOpen(true);
            }}
            className="h-7 px-2.5 text-xs"
          >
            <Code2 size={13} className="mr-1" />
            YAML
          </Button>
        </div>
      </header>

      {runState?.error && (
        <div className="flex items-center justify-between border-b border-rose-500/30 bg-rose-500/10 px-4 py-1.5 text-xs text-rose-600 dark:text-rose-400">
          <span>{runState.error}</span>
        </div>
      )}

      {/* Main Split: Interactive Graph Canvas + Direct Right Editor */}
      <div className="relative flex min-h-0 flex-1 flex-row overflow-hidden">
        {/* Canvas Zone */}
        <div
          ref={canvasRef}
          onMouseDown={(e) => {
            if (
              e.target === e.currentTarget ||
              (e.target as HTMLElement).dataset.canvasBg === '1'
            ) {
              setSelectedNodeId(null);
              setSelectedEdgeId(null);
              panDragRef.current = {
                startX: e.clientX,
                startY: e.clientY,
                origX: pan.x,
                origY: pan.y,
              };
            }
          }}
          onWheel={(e) => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              const delta = e.deltaY > 0 ? -0.08 : 0.08;
              setZoom((z) =>
                Math.min(1.6, Math.max(0.45, +(z + delta).toFixed(2)))
              );
            } else {
              setPan((p) => ({ x: p.x - e.deltaX, y: p.y - e.deltaY }));
            }
          }}
          data-canvas-bg="1"
          className="relative min-h-0 flex-1 select-none overflow-hidden bg-[radial-gradient(#cbd5e1_1px,transparent_1px)] dark:bg-[radial-gradient(#334155_1px,transparent_1px)] [background-size:20px_20px]"
        >
          {/* Top-Left Floating Toolbar (Only Presets + Codex + AGY + Human, NO Shell) */}
          <div className="absolute left-3 top-3 z-20 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card/95 p-1.5 shadow-sm backdrop-blur">
            <button
              type="button"
              onClick={() => setPresetsOpen((v) => !v)}
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                presetsOpen
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              )}
            >
              <Layers size={13} />
              预制节点 ({presets.length})
            </button>

            <div className="mx-0.5 h-4 w-px bg-border" />

            <button
              type="button"
              onClick={() =>
                handleAddBlankNode({ kind: 'agent', harness: 'codex' })
              }
              className="inline-flex items-center gap-1 rounded-md bg-indigo-500/10 px-2.5 py-1 text-xs font-medium text-indigo-600 transition-colors hover:bg-indigo-500/20 dark:text-indigo-400"
            >
              <Plus size={13} />
              Codex 节点
            </button>
            <button
              type="button"
              onClick={() =>
                handleAddBlankNode({ kind: 'agent', harness: 'agy' })
              }
              className="inline-flex items-center gap-1 rounded-md bg-teal-500/10 px-2.5 py-1 text-xs font-medium text-teal-600 transition-colors hover:bg-teal-500/20 dark:text-teal-400"
            >
              <Plus size={13} />
              AGY 节点
            </button>
            <button
              type="button"
              onClick={() => handleAddBlankNode({ kind: 'human' })}
              className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-600 transition-colors hover:bg-amber-500/20 dark:text-amber-400"
            >
              <Plus size={13} />
              人类节点
            </button>

            <div className="mx-0.5 h-4 w-px bg-border" />

            <button
              type="button"
              onClick={handleAutoLayout}
              title="自动整理排版"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <LayoutGrid size={13} />
              自动排版
            </button>
            <button
              type="button"
              onClick={() => {
                setPan({ x: presetsOpen ? 245 : 30, y: 24 });
                setZoom(1);
              }}
              title="重置缩放与视角"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Maximize2 size={12} />
              {Math.round(zoom * 100)}%
            </button>
          </div>

          {/* Left Draggable Node Presets Shelf ("让我可以直接拉进来") */}
          {presetsOpen && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="absolute left-3 top-14 z-20 flex max-h-[calc(100%-96px)] w-56 flex-col rounded-xl border border-border bg-card/95 shadow-md backdrop-blur"
            >
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <div>
                  <div className="text-xs font-semibold text-foreground">
                    预制节点库
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    直接拖入画布，或单击添加
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPresetsOpen(false)}
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X size={13} />
                </button>
              </div>

              <div className="space-y-1.5 overflow-y-auto p-2">
                {presets.length === 0 ? (
                  <p className="px-1 py-4 text-center text-[11px] text-muted-foreground">
                    暂无预制节点。点选任意节点后可在右侧抽屉点「存为预制」沉淀常用节点。
                  </p>
                ) : (
                  presets.map((p) => {
                    const isHuman = p.kind === 'human';
                    const isAgy = !isHuman && p.harness === 'agy';
                    const badgeCls = isHuman
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
                      : isAgy
                        ? 'bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-500/30'
                        : 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30';
                    const badgeLabel = isHuman
                      ? '人类'
                      : (p.harness || 'codex').toUpperCase();

                    return (
                      <div
                        key={p.id}
                        onMouseDown={(e) => {
                          if (e.button !== 0) return;
                          e.stopPropagation();
                          setDraggingPreset({
                            preset: p,
                            startX: e.clientX,
                            startY: e.clientY,
                            clientX: e.clientX,
                            clientY: e.clientY,
                            moved: false,
                          });
                        }}
                        className="group relative cursor-grab rounded-lg border border-border bg-background/80 p-2 transition-all hover:border-primary/50 hover:bg-background active:cursor-grabbing"
                      >
                        <div className="flex items-center justify-between gap-1">
                          <div className="flex items-center gap-1">
                            <GripVertical
                              size={11}
                              className="shrink-0 text-muted-foreground/60"
                            />
                            <span
                              className={cn(
                                'inline-flex items-center gap-0.5 rounded border px-1 py-0.2 text-[9px] font-semibold',
                                badgeCls
                              )}
                            >
                              {badgeLabel}
                            </span>
                            {!isHuman && p.effort && (
                              <span className="rounded bg-muted px-1 font-mono text-[9px] text-muted-foreground">
                                {p.effort}
                              </span>
                            )}
                          </div>

                          <button
                            type="button"
                            title="删除此预制节点"
                            onMouseDown={(e) => e.stopPropagation()}
                            onClick={(e) => void handleDeletePreset(e, p.id)}
                            onBlur={() => {
                              if (confirmDeletePresetId === p.id) {
                                setConfirmDeletePresetId(null);
                              }
                            }}
                            className={cn(
                              'rounded px-1 py-0.5 text-[10px] transition-opacity',
                              confirmDeletePresetId === p.id
                                ? 'bg-rose-500 text-white opacity-100'
                                : 'text-muted-foreground opacity-0 hover:bg-rose-500/10 hover:text-rose-500 group-hover:opacity-100'
                            )}
                          >
                            {confirmDeletePresetId === p.id ? '删?' : '×'}
                          </button>
                        </div>

                        <div className="mt-1 truncate text-xs font-medium text-foreground">
                          {p.name}
                        </div>
                        {(p.description || p.prompt) && (
                          <div className="mt-0.5 line-clamp-2 text-[10px] leading-snug text-muted-foreground">
                            {p.description || p.prompt}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="border-t border-border px-2.5 py-1.5 font-mono text-[10px] text-muted-foreground">
                ~/.dagu/presets/nodes.yaml
              </div>
            </div>
          )}

          {/* Transformed Graph World */}
          <div
            data-canvas-bg="1"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: '0 0',
            }}
            className="absolute left-0 top-0 h-[4000px] w-[4000px]"
          >
            {/* SVG Edges Layer */}
            <svg className="pointer-events-none absolute left-0 top-0 h-full w-full overflow-visible">
              <defs>
                <marker
                  id="sf-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="currentColor" />
                </marker>
                <marker
                  id="sf-arrow-loop"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
                </marker>
              </defs>

              {edgeGeometries.map(({ edge, geo }) => {
                const edgeId = edge.id ?? `${edge.from}->${edge.to}`;
                const isSelected = selectedEdgeId === edgeId;
                const traversed = runState?.edgeCounts?.[edgeId] ?? 0;
                const isLoop = Boolean(edge.loop) || geo.isBackArc;
                const badgeParts: string[] = [];
                if (edge.label) badgeParts.push(edge.label);
                else if (isLoop) badgeParts.push('循环');
                if (isLoop && edge.maxLoops) {
                  badgeParts.push(
                    isTemplateMode
                      ? `≤${edge.maxLoops}轮`
                      : `${traversed}/${edge.maxLoops}`
                  );
                } else if (traversed > 0) {
                  badgeParts.push(`×${traversed}`);
                }
                const badgeText = badgeParts.join(' · ');

                return (
                  <g key={edgeId} className="pointer-events-auto">
                    <path
                      d={geo.path}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={16}
                      className="cursor-pointer"
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedEdgeId(edgeId);
                        setSelectedNodeId(null);
                      }}
                    />
                    <path
                      d={geo.path}
                      fill="none"
                      stroke={
                        isSelected
                          ? '#3b82f6'
                          : isLoop
                            ? '#f59e0b'
                            : 'currentColor'
                      }
                      strokeWidth={isSelected ? 2.6 : 1.8}
                      strokeDasharray={isLoop ? '6 4' : undefined}
                      markerEnd={
                        isLoop ? 'url(#sf-arrow-loop)' : 'url(#sf-arrow)'
                      }
                      className={cn(
                        'transition-colors',
                        !isSelected &&
                          !isLoop &&
                          'text-slate-400 dark:text-slate-500'
                      )}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSelectedEdgeId(edgeId);
                        setSelectedNodeId(null);
                      }}
                    />
                    {badgeText && (
                      <foreignObject
                        x={geo.labelX - 75}
                        y={geo.labelY - 11}
                        width={150}
                        height={24}
                        className="overflow-visible"
                      >
                        <div className="flex justify-center">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedEdgeId(edgeId);
                              setSelectedNodeId(null);
                            }}
                            className={cn(
                              'truncate rounded-full border px-2 py-0.5 text-[10px] font-medium shadow-2xs',
                              isSelected
                                ? 'border-primary bg-primary text-primary-foreground'
                                : isLoop
                                  ? 'border-amber-500/40 bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300'
                                  : 'border-border bg-card text-muted-foreground'
                            )}
                          >
                            {isLoop ? '↻ ' : ''}
                            {badgeText}
                          </button>
                        </div>
                      </foreignObject>
                    )}
                  </g>
                );
              })}

              {connectingFrom &&
                (() => {
                  const src = nodeMap.get(connectingFrom.fromId);
                  if (!src) return null;
                  const sx = (src.x ?? 0) + NODE_WIDTH;
                  const sy = (src.y ?? 0) + NODE_HEIGHT / 2;
                  return (
                    <line
                      x1={sx}
                      y1={sy}
                      x2={connectingFrom.cursorX}
                      y2={connectingFrom.cursorY}
                      stroke="#3b82f6"
                      strokeWidth={2}
                      strokeDasharray="5 3"
                    />
                  );
                })()}
            </svg>

            {/* HTML Node Cards Layer */}
            {graph.nodes.map((node) => {
              const ns = runState?.nodeStates?.[node.id];
              const isSelected = selectedNodeId === node.id;
              const isNodeRunning = ns?.status === 'running';
              const isNodeWaiting = ns?.status === 'waiting_human';
              const isNodeDone = ns?.status === 'succeeded';
              const isNodeFailed = ns?.status === 'failed';

              const isHuman = node.kind === 'human';
              const kindBadge = isHuman
                ? '人类节点'
                : (node.harness || 'codex').toUpperCase();

              const kindColor = isHuman
                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
                : node.harness === 'agy'
                  ? 'bg-teal-500/15 text-teal-700 dark:text-teal-300 border-teal-500/30'
                  : 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30';

              return (
                <div
                  key={node.id}
                  style={{
                    left: `${node.x ?? 100}px`,
                    top: `${node.y ?? 120}px`,
                    width: `${NODE_WIDTH}px`,
                    minHeight: `${NODE_HEIGHT}px`,
                  }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    setSelectedNodeId(node.id);
                    setSelectedEdgeId(null);
                    nodeDragRef.current = {
                      nodeId: node.id,
                      startClientX: e.clientX,
                      startClientY: e.clientY,
                      origX: node.x ?? 100,
                      origY: node.y ?? 120,
                      moved: false,
                    };
                  }}
                  onMouseUp={(e) => {
                    if (connectingFrom && connectingFrom.fromId !== node.id) {
                      e.stopPropagation();
                      handleConnectNodes(connectingFrom.fromId, node.id);
                      setConnectingFrom(null);
                    }
                  }}
                  className={cn(
                    'group absolute flex cursor-grab flex-col justify-between rounded-xl border bg-card p-3 shadow-xs transition-shadow active:cursor-grabbing',
                    isSelected
                      ? 'border-primary ring-2 ring-primary/25 shadow-md'
                      : 'border-border hover:border-primary/50',
                    isNodeWaiting &&
                      'border-amber-500 ring-2 ring-amber-500/30',
                    isNodeRunning && 'border-blue-500 ring-2 ring-blue-500/25',
                    isNodeFailed && 'border-rose-500'
                  )}
                >
                  {/* Left Input Port */}
                  <div
                    title="输入端口（拖线到此节点连接）"
                    onMouseUp={(e) => {
                      if (connectingFrom) {
                        e.stopPropagation();
                        handleConnectNodes(connectingFrom.fromId, node.id);
                        setConnectingFrom(null);
                      }
                    }}
                    className="absolute -left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full border-2 border-slate-400 bg-card transition-transform group-hover:scale-125 group-hover:border-primary"
                  />

                  {/* Right Output Port */}
                  <div
                    title="按住拖拽到任意节点连线（拖回前序节点即构成循环）"
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      const pt = clientToCanvas(e.clientX, e.clientY);
                      setConnectingFrom({
                        fromId: node.id,
                        cursorX: pt.x,
                        cursorY: pt.y,
                      });
                    }}
                    className="absolute -right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 cursor-crosshair rounded-full border-2 border-primary bg-card transition-transform hover:scale-125 hover:bg-primary"
                  />

                  {/* Top Row: Kind/Harness Badge + Status */}
                  <div className="flex items-center justify-between gap-1.5">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          'inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-semibold',
                          kindColor
                        )}
                      >
                        {isHuman ? <UserCheck size={10} /> : <Bot size={10} />}
                        {kindBadge}
                      </span>
                      {!isHuman && node.effort && (
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {node.effort}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      {ns && ns.iterations > 0 && (
                        <span className="rounded bg-muted px-1 text-[10px] font-medium text-muted-foreground">
                          #{ns.iterations}
                        </span>
                      )}
                      {isNodeRunning && (
                        <Loader2
                          size={13}
                          className="animate-spin text-blue-500"
                        />
                      )}
                      {isNodeWaiting && (
                        <span className="rounded bg-amber-500 px-1.5 py-0.2 text-[10px] font-semibold text-white">
                          待批
                        </span>
                      )}
                      {isNodeDone && !isNodeRunning && !isNodeWaiting && (
                        <CheckCircle2 size={13} className="text-emerald-500" />
                      )}
                      {isNodeFailed && (
                        <XCircle size={13} className="text-rose-500" />
                      )}
                    </div>
                  </div>

                  {/* Middle: Node Name + Model */}
                  <div className="mt-1.5">
                    <div className="truncate text-xs font-semibold text-foreground">
                      {node.name}
                    </div>
                    {!isHuman && node.model && (
                      <div className="truncate font-mono text-[10px] text-primary/80">
                        {node.model}
                      </div>
                    )}
                    <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                      {node.prompt?.trim()
                        ? node.prompt
                        : isHuman
                          ? '等待你审阅上游输出并决定流转分支'
                          : '点击在右侧填写指令…'}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Floating Ghost Card while dragging a Preset onto the Canvas */}
          {draggingPreset?.moved && (
            <div
              style={{
                left: `${draggingPreset.clientX - 105}px`,
                top: `${draggingPreset.clientY - 38}px`,
                width: `${NODE_WIDTH}px`,
              }}
              className="pointer-events-none fixed z-50 rounded-xl border-2 border-primary bg-card/95 p-3 opacity-90 shadow-xl"
            >
              <div className="text-xs font-semibold text-foreground">
                {draggingPreset.preset.name}
              </div>
              <div className="mt-0.5 line-clamp-1 text-[10px] text-muted-foreground">
                松开鼠标放置到画布此处
              </div>
            </div>
          )}

          {/* Bottom Subtle Hint */}
          <div className="pointer-events-none absolute bottom-2.5 right-3 rounded-md bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground backdrop-blur">
            从左侧拖入预制节点 · 拖拽节点右侧 ● 连线或连回前序节点构成循环 · 单击节点在右侧改模型与 Prompt
          </div>
        </div>

        {/* Direct Right Editor Drawer (Node or Edge) */}
        {(selectedNode || selectedEdge) && (
          <aside className="flex h-full w-[390px] shrink-0 flex-col border-l border-border bg-card">
            {selectedNode && (
              <>
                {/* Node Drawer Header */}
                <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <input
                      type="text"
                      value={selectedNode.name}
                      onChange={(e) =>
                        updateGraph((prev) => ({
                          ...prev,
                          nodes: prev.nodes.map((n) =>
                            n.id === selectedNode.id
                              ? { ...n, name: e.target.value }
                              : n
                          ),
                        }))
                      }
                      placeholder="节点名称"
                      className="w-full rounded border border-transparent bg-transparent px-1 py-0.5 text-sm font-semibold text-foreground hover:border-border focus:border-primary focus:bg-background focus:outline-none"
                    />
                    <div className="px-1 font-mono text-[10px] text-muted-foreground">
                      id: {selectedNode.id}
                    </div>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title="把当前节点配置存入左侧预制节点库，方便以后直接拖进来用"
                      onClick={() => void handleSaveNodeAsPreset(selectedNode)}
                      className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                    >
                      <BookmarkPlus size={11} />
                      存为预制
                    </button>
                    {!isTemplateMode && !isRunning && (
                      <button
                        type="button"
                        title="保留已有上游输出，从当前节点开始运行"
                        onClick={() =>
                          void handleStartRun(selectedNode.id, true)
                        }
                        className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                      >
                        <Play size={11} />
                        从此跑
                      </button>
                    )}
                    <button
                      type="button"
                      title="删除节点"
                      onClick={() => handleDeleteNode(selectedNode.id)}
                      className="rounded p-1.5 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 size={14} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setSelectedNodeId(null)}
                      className="rounded p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {/* Scrollable Body */}
                <div className="flex-1 space-y-4 overflow-y-auto p-3.5 text-xs">
                  {/* 1. Waiting Human Action Box */}
                  {isSelectedWaitingHuman && (
                    <div className="space-y-3 rounded-xl border-2 border-amber-500/60 bg-amber-500/10 p-3">
                      <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
                        <UserCheck size={15} />
                        <span>
                          轮到你决策（填写的意见会自动交接给下一节点）
                        </span>
                      </div>

                      {incomingNodes.map((up) => {
                        const upOut =
                          runState?.nodeStates?.[up.id]?.latestOutput?.trim();
                        if (!upOut) return null;
                        return (
                          <div
                            key={up.id}
                            className="space-y-1 rounded-lg border border-border bg-card p-2.5"
                          >
                            <div className="text-[11px] font-semibold text-muted-foreground">
                              来自上游「{up.name}」的最新输出：
                            </div>
                            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap font-sans text-xs leading-relaxed text-foreground">
                              {upOut}
                            </pre>
                          </div>
                        );
                      })}

                      <textarea
                        rows={3}
                        value={humanInput}
                        onChange={(e) => setHumanInput(e.target.value)}
                        placeholder="输入你的修改意见、批注或给下游节点的补充指令（可留空直接放行）…"
                        className="w-full resize-y rounded-md border border-border bg-background p-2 text-xs leading-relaxed text-foreground focus:border-primary focus:outline-none"
                      />

                      <div className="flex flex-col gap-1.5">
                        {outgoingOfSelected.map((ed) => {
                          const target = nodeMap.get(ed.to);
                          const isLoop = Boolean(ed.loop);
                          return (
                            <Button
                              key={ed.id ?? ed.to}
                              type="button"
                              size="sm"
                              variant={isLoop ? 'outline' : 'default'}
                              disabled={submittingHuman}
                              onClick={() =>
                                void handleHumanSubmit(selectedNode.id, {
                                  nextNodeIds: [ed.to],
                                })
                              }
                              className={cn(
                                'justify-start text-xs',
                                isLoop &&
                                  'border-amber-500/50 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300'
                              )}
                            >
                              {isLoop ? (
                                <RefreshCw size={12} className="mr-1.5" />
                              ) : (
                                <Send size={12} className="mr-1.5" />
                              )}
                              {ed.label
                                ? `${ed.label} → ${target?.name ?? ed.to}`
                                : `${isLoop ? '循环回跳' : '继续流转'} → ${target?.name ?? ed.to}`}
                            </Button>
                          );
                        })}

                        <div className="flex items-center gap-1.5 pt-1">
                          <select
                            aria-label="任意跳转到节点"
                            defaultValue=""
                            disabled={submittingHuman}
                            onChange={(e) => {
                              const val = e.target.value;
                              e.target.value = '';
                              if (val) {
                                void handleHumanSubmit(selectedNode.id, {
                                  nextNodeIds: [val],
                                });
                              }
                            }}
                            className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-[11px] text-foreground"
                          >
                            <option value="">或直接跳到任意节点循环…</option>
                            {graph.nodes
                              .filter((n) => n.id !== selectedNode.id)
                              .map((n) => (
                                <option key={n.id} value={n.id}>
                                  ↳ 跳转到：{n.name} ({n.id})
                                </option>
                              ))}
                          </select>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={submittingHuman}
                            onClick={() =>
                              void handleHumanSubmit(selectedNode.id, {
                                finish: true,
                              })
                            }
                            className="h-7 text-[11px]"
                          >
                            结束运行
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* 2. Node Kind Switcher (ONLY Agent & Human) */}
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      节点类型
                    </label>
                    <div className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-0.5">
                      {(
                        [
                          { id: 'agent', label: 'Agent (Codex / AGY)' },
                          { id: 'human', label: '人类节点' },
                        ] as { id: NodeKind; label: string }[]
                      ).map((k) => (
                        <button
                          key={k.id}
                          type="button"
                          onClick={() =>
                            updateGraph(
                              (prev) => ({
                                ...prev,
                                nodes: prev.nodes.map((n) =>
                                  n.id === selectedNode.id
                                    ? {
                                        ...n,
                                        kind: k.id,
                                        harness:
                                          k.id === 'agent'
                                            ? n.harness || 'codex'
                                            : undefined,
                                      }
                                    : n
                                ),
                              }),
                              true
                            )
                          }
                          className={cn(
                            'rounded-md py-1 text-xs font-medium transition-colors',
                            (selectedNode.kind === 'human'
                              ? 'human'
                              : 'agent') === k.id
                              ? 'bg-background text-foreground shadow-2xs'
                              : 'text-muted-foreground hover:text-foreground'
                          )}
                        >
                          {k.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 3. Agent Config: Harness (Codex / AGY) + Specific Model + Effort */}
                  {selectedNode.kind !== 'human' && (
                    <>
                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-medium text-muted-foreground">
                          Harness（本机 OAuth）
                        </label>
                        <div className="grid grid-cols-2 gap-1.5">
                          {(['codex', 'agy'] as const).map((h) => {
                            const active =
                              (selectedNode.harness || 'codex') === h;
                            return (
                              <button
                                key={h}
                                type="button"
                                onClick={() =>
                                  updateGraph(
                                    (prev) => ({
                                      ...prev,
                                      nodes: prev.nodes.map((n) =>
                                        n.id === selectedNode.id
                                          ? {
                                              ...n,
                                              kind: 'agent',
                                              harness: h,
                                              model: '',
                                            }
                                          : n
                                      ),
                                    }),
                                    true
                                  )
                                }
                                className={cn(
                                  'flex items-center justify-center gap-1.5 rounded-lg border py-1.5 text-xs font-semibold transition-colors',
                                  active
                                    ? h === 'codex'
                                      ? 'border-indigo-500 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                                      : 'border-teal-500 bg-teal-500/15 text-teal-700 dark:text-teal-300'
                                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                                )}
                              >
                                <Bot size={13} />
                                {h === 'codex' ? 'Codex' : 'AGY'}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <label className="text-[11px] font-medium text-muted-foreground">
                            具体模型 (Model)
                          </label>
                          <button
                            type="button"
                            onClick={() => setCustomModelTyping((v) => !v)}
                            className="text-[10px] text-primary hover:underline"
                          >
                            {customModelTyping || !modelInCatalog
                              ? '切回列表选择'
                              : '手输自定义模型名'}
                          </button>
                        </div>

                        {customModelTyping || !modelInCatalog ? (
                          <input
                            type="text"
                            value={selectedNode.model ?? ''}
                            onChange={(e) =>
                              updateGraph((prev) => ({
                                ...prev,
                                nodes: prev.nodes.map((n) =>
                                  n.id === selectedNode.id
                                    ? { ...n, model: e.target.value }
                                    : n
                                ),
                              }))
                            }
                            placeholder="输入模型 ID（留空使用 CLI 默认模型）"
                            className="h-8 w-full rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground focus:border-primary focus:outline-none"
                          />
                        ) : (
                          <select
                            aria-label="选择模型"
                            value={selectedNode.model ?? ''}
                            onChange={(e) =>
                              updateGraph(
                                (prev) => ({
                                  ...prev,
                                  nodes: prev.nodes.map((n) =>
                                    n.id === selectedNode.id
                                      ? { ...n, model: e.target.value }
                                      : n
                                  ),
                                }),
                                true
                              )
                            }
                            className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-none"
                          >
                            <option value="">
                              默认
                              {activeHarnessInfo?.defaultModel
                                ? ` (${activeHarnessInfo.defaultModel})`
                                : '（跟随本机 CLI 配置）'}
                            </option>
                            {availableModels.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.displayName !== m.id
                                  ? `${m.displayName} (${m.id})`
                                  : m.id}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <label className="block text-[11px] font-medium text-muted-foreground">
                          推理强度 (Effort)
                        </label>
                        <div className="flex flex-wrap gap-1">
                          {[
                            '',
                            ...(EFFORTS_BY_HARNESS[
                              selectedNode.harness || 'codex'
                            ] ?? ['low', 'medium', 'high', 'xhigh']),
                          ].map((lvl) => {
                            const active = (selectedNode.effort ?? '') === lvl;
                            return (
                              <button
                                key={lvl || 'default'}
                                type="button"
                                onClick={() =>
                                  updateGraph(
                                    (prev) => ({
                                      ...prev,
                                      nodes: prev.nodes.map((n) =>
                                        n.id === selectedNode.id
                                          ? { ...n, effort: lvl || undefined }
                                          : n
                                      ),
                                    }),
                                    true
                                  )
                                }
                                className={cn(
                                  'rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition-colors',
                                  active
                                    ? 'border-primary bg-primary/15 text-primary'
                                    : 'border-border bg-background text-muted-foreground hover:text-foreground'
                                )}
                              >
                                {lvl || '默认'}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    </>
                  )}

                  {/* 4. Prompt */}
                  <div className="space-y-1.5">
                    <label className="block text-[11px] font-medium text-muted-foreground">
                      {selectedNode.kind === 'human'
                        ? '人工节点备注说明（可选）'
                        : 'Prompt 指令'}
                    </label>
                    <textarea
                      rows={selectedNode.kind === 'human' ? 2 : 6}
                      value={selectedNode.prompt ?? ''}
                      onChange={(e) =>
                        updateGraph((prev) => ({
                          ...prev,
                          nodes: prev.nodes.map((n) =>
                            n.id === selectedNode.id
                              ? { ...n, prompt: e.target.value }
                              : n
                          ),
                        }))
                      }
                      placeholder={
                        selectedNode.kind === 'human'
                          ? '可选：提示你自己在这里检查什么'
                          : '直接写这个节点要做的事（上游人类或 Agent 的输出会自动交接给它读）…'
                      }
                      className="w-full resize-y rounded-lg border border-border bg-background p-2.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                    />
                  </div>

                  {/* 5. Automatic Upstream Handoff Summary */}
                  {selectedNode.kind !== 'human' && (
                    <div className="rounded-lg border border-border bg-muted/25 p-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-foreground">
                          上游输出自动交接
                        </span>
                        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                          <input
                            type="checkbox"
                            checked={!selectedNode.isolateContext}
                            onChange={(e) =>
                              updateGraph(
                                (prev) => ({
                                  ...prev,
                                  nodes: prev.nodes.map((n) =>
                                    n.id === selectedNode.id
                                      ? {
                                          ...n,
                                          isolateContext: !e.target.checked,
                                        }
                                      : n
                                  ),
                                }),
                                true
                              )
                            }
                          />
                          自动读取上游输出
                        </label>
                      </div>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {selectedNode.isolateContext
                          ? '已关闭自动交接：该节点仅使用自身 Prompt。'
                          : incomingNodes.length > 0
                            ? `自动把上游 ${incomingNodes.map((n) => `「${n.name}」`).join('、')} 的最新输出（含循环反馈）拼入上下文。`
                            : '当前为起始节点，无上游节点；若后续连入回边，循环时会自动读取回跳来源的输出。'}
                      </p>
                    </div>
                  )}

                  {/* 6. Outgoing Edges & Loop Branches Manager */}
                  <div className="space-y-2 rounded-lg border border-border bg-muted/15 p-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-medium text-foreground">
                        下游流转与循环连线 ({outgoingOfSelected.length})
                      </span>
                      <select
                        aria-label="添加出边到节点"
                        value=""
                        onChange={(e) => {
                          if (e.target.value) {
                            handleConnectNodes(selectedNode.id, e.target.value);
                          }
                        }}
                        className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                      >
                        <option value="">+ 连线到节点…</option>
                        {graph.nodes
                          .filter(
                            (n) =>
                              !outgoingOfSelected.some((ed) => ed.to === n.id)
                          )
                          .map((n) => (
                            <option key={n.id} value={n.id}>
                              → {n.name} ({n.id})
                            </option>
                          ))}
                      </select>
                    </div>

                    {outgoingOfSelected.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">
                        无下游连线（执行完本节点即结束该分支）。可拖拽节点右侧 ● 或用上方下拉添加连线/回边。
                      </p>
                    ) : (
                      <div className="space-y-1.5">
                        {outgoingOfSelected.map((ed) => {
                          const edgeId = ed.id ?? `${ed.from}->${ed.to}`;
                          const target = nodeMap.get(ed.to);
                          return (
                            <div
                              key={edgeId}
                              className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2"
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="truncate text-[11px] font-medium text-foreground">
                                  {ed.loop ? '↻ 循环回 ' : '→ 流转到 '}
                                  {target?.name ?? ed.to}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteEdge(edgeId)}
                                  className="rounded p-0.5 text-muted-foreground hover:text-rose-500"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="text"
                                  value={ed.label ?? ''}
                                  onChange={(e) =>
                                    updateGraph((prev) => ({
                                      ...prev,
                                      edges: prev.edges.map((item) =>
                                        (item.id ??
                                          `${item.from}->${item.to}`) === edgeId
                                          ? { ...item, label: e.target.value }
                                          : item
                                      ),
                                    }))
                                  }
                                  placeholder="分支说明（如：通过 / 打回重做）"
                                  className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                                />
                                <label className="inline-flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(ed.loop)}
                                    onChange={(e) =>
                                      updateGraph(
                                        (prev) => ({
                                          ...prev,
                                          edges: prev.edges.map((item) =>
                                            (item.id ??
                                              `${item.from}->${item.to}`) ===
                                            edgeId
                                              ? {
                                                  ...item,
                                                  loop: e.target.checked,
                                                  maxLoops: e.target.checked
                                                    ? item.maxLoops || 5
                                                    : undefined,
                                                }
                                              : item
                                          ),
                                        }),
                                        true
                                      )
                                    }
                                  />
                                  循环边
                                </label>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* 7. Output & Multi-Round History Viewer */}
                  {!isTemplateMode &&
                    selectedNodeRun &&
                    (selectedNodeRun.iterations > 0 ||
                      selectedNodeRun.latestError) && (
                      <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="text-[11px] font-semibold text-foreground">
                            执行输出
                          </span>
                          {historyList.length > 1 && (
                            <div className="flex flex-wrap gap-1">
                              {historyList.map((h) => {
                                const active =
                                  (activeHistoryRecord?.round ?? 0) === h.round;
                                return (
                                  <button
                                    key={h.round}
                                    type="button"
                                    onClick={() =>
                                      setSelectedHistoryRound(h.round)
                                    }
                                    className={cn(
                                      'rounded px-1.5 py-0.5 text-[10px] font-medium',
                                      active
                                        ? 'bg-primary text-primary-foreground'
                                        : 'bg-muted text-muted-foreground hover:text-foreground'
                                    )}
                                  >
                                    第 {h.round} 轮
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>

                        {activeHistoryRecord?.error && (
                          <div className="rounded border border-rose-500/30 bg-rose-500/10 p-2 text-[11px] text-rose-600 dark:text-rose-400">
                            {activeHistoryRecord.error}
                          </div>
                        )}

                        {activeHistoryRecord?.handoffIn && (
                          <details className="rounded border border-border bg-card p-2 text-[11px]">
                            <summary className="cursor-pointer font-medium text-muted-foreground">
                              查看本轮自动读取的上游交接输入
                            </summary>
                            <pre className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] text-muted-foreground">
                              {activeHistoryRecord.handoffIn}
                            </pre>
                          </details>
                        )}

                        <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-card p-2.5 font-sans text-xs leading-relaxed text-foreground">
                          {activeHistoryRecord?.output ||
                            selectedNodeRun.latestOutput ||
                            '（无文本输出）'}
                        </pre>
                      </div>
                    )}
                </div>
              </>
            )}

            {/* Edge Inspector Drawer */}
            {!selectedNode &&
              selectedEdge &&
              (() => {
                const edgeId =
                  selectedEdge.id ?? `${selectedEdge.from}->${selectedEdge.to}`;
                const fromN = nodeMap.get(selectedEdge.from);
                const toN = nodeMap.get(selectedEdge.to);
                return (
                  <div className="flex flex-col">
                    <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
                      <div className="truncate text-xs font-semibold text-foreground">
                        连线：{fromN?.name ?? selectedEdge.from} →{' '}
                        {toN?.name ?? selectedEdge.to}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleDeleteEdge(edgeId)}
                          className="rounded p-1.5 text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500"
                        >
                          <Trash2 size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedEdgeId(null)}
                          className="rounded p-1.5 text-muted-foreground hover:bg-muted"
                        >
                          <X size={14} />
                        </button>
                      </div>
                    </div>

                    <div className="space-y-3 p-3.5 text-xs">
                      <div className="space-y-1">
                        <label className="block text-[11px] text-muted-foreground">
                          分支标签 / 说明（人类按钮文案或 Agent 路由提示）
                        </label>
                        <input
                          type="text"
                          value={selectedEdge.label ?? ''}
                          onChange={(e) =>
                            updateGraph((prev) => ({
                              ...prev,
                              edges: prev.edges.map((item) =>
                                (item.id ?? `${item.from}->${item.to}`) ===
                                edgeId
                                  ? { ...item, label: e.target.value }
                                  : item
                              ),
                            }))
                          }
                          placeholder="例如：确认通过 / 打回重做方案"
                          className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                        />
                      </div>

                      <label className="flex cursor-pointer items-center justify-between rounded-md border border-border bg-muted/20 p-2.5">
                        <span>作为循环回边（不阻塞前向汇聚节点）</span>
                        <input
                          type="checkbox"
                          checked={Boolean(selectedEdge.loop)}
                          onChange={(e) =>
                            updateGraph(
                              (prev) => ({
                                ...prev,
                                edges: prev.edges.map((item) =>
                                  (item.id ?? `${item.from}->${item.to}`) ===
                                  edgeId
                                    ? {
                                        ...item,
                                        loop: e.target.checked,
                                        maxLoops: e.target.checked
                                          ? item.maxLoops || 5
                                          : undefined,
                                      }
                                    : item
                                ),
                              }),
                              true
                            )
                          }
                        />
                      </label>

                      {selectedEdge.loop && (
                        <div className="space-y-1">
                          <label className="block text-[11px] text-muted-foreground">
                            该回边最大循环触发次数（防死循环）
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={50}
                            value={selectedEdge.maxLoops ?? 5}
                            onChange={(e) =>
                              updateGraph((prev) => ({
                                ...prev,
                                edges: prev.edges.map((item) =>
                                  (item.id ?? `${item.from}->${item.to}`) ===
                                  edgeId
                                    ? {
                                        ...item,
                                        maxLoops: Math.max(
                                          1,
                                          Number(e.target.value) || 5
                                        ),
                                      }
                                    : item
                                ),
                              }))
                            }
                            className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground"
                          />
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
          </aside>
        )}
      </div>

      {/* Save Session as Template Modal */}
      {saveTplOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <form
            onSubmit={(e) => void handleSaveSessionAsTemplate(e)}
            className="flex w-full max-w-md flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-foreground">
                保存为 Session 模板
              </h3>
              <button
                type="button"
                onClick={() => setSaveTplOpen(false)}
                className="rounded p-1 text-muted-foreground hover:bg-muted"
              >
                <X size={14} />
              </button>
            </div>
            <p className="text-xs text-muted-foreground">
              将当前画布的节点配置、模型强度与循环连线保存到{' '}
              <code className="rounded bg-muted px-1">~/.dagu/templates/</code>
              ，后续新建任务时可直接选用。
            </p>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-muted-foreground">
                模板名称
              </label>
              <input
                type="text"
                required
                value={tplTitle}
                onChange={(e) => setTplTitle(e.target.value)}
                placeholder="例如：双模型方案对撞 + 人类拍板"
                className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-muted-foreground">
                模板说明（可选）
              </label>
              <input
                type="text"
                value={tplDesc}
                onChange={(e) => setTplDesc(e.target.value)}
                placeholder="一句话描述适用场景"
                className="h-8 w-full rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setSaveTplOpen(false)}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={savingTpl}>
                {savingTpl ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  '保存模板'
                )}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Lightweight YAML Editor Modal */}
      {yamlModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="flex h-[78vh] w-full max-w-3xl flex-col rounded-xl border border-border bg-card shadow-xl">
            <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
              <div>
                <h3 className="text-sm font-semibold text-foreground">
                  {isTemplateMode
                    ? `Session 模板 YAML（~/.dagu/templates/${graph.id}.yaml）`
                    : `Session 图 YAML（~/.dagu/sessions/${graph.id}.yaml）`}
                </h3>
                <p className="text-[11px] text-muted-foreground">
                  本地 Agent 直接读写此文件即可自动同步到画布
                </p>
              </div>
              <button
                type="button"
                onClick={() => setYamlModalOpen(false)}
                className="rounded p-1 text-muted-foreground hover:bg-muted"
              >
                <X size={15} />
              </button>
            </div>
            <textarea
              value={yamlDraft}
              onChange={(e) => setYamlDraft(e.target.value)}
              className="min-h-0 flex-1 resize-none bg-background p-4 font-mono text-xs leading-relaxed text-foreground focus:outline-none"
            />
            <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setYamlModalOpen(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={async () => {
                  if (!activeDocId) return;
                  try {
                    if (isTemplateMode) {
                      const saved = await saveSessionTemplateYAML(
                        activeDocId,
                        yamlDraft
                      );
                      lastServerYamlRef.current = saved.yaml;
                      setGraph(ensureNodeCoordinates(saved.graph));
                      await templateQuery.mutate(saved, { revalidate: false });
                    } else {
                      const saved = await saveSessionFlowYAML(
                        activeDocId,
                        yamlDraft
                      );
                      lastServerYamlRef.current = saved.yaml;
                      setGraph(ensureNodeCoordinates(saved.graph));
                      await sessionQuery.mutate(saved, { revalidate: false });
                    }
                    setYamlModalOpen(false);
                    showToast('YAML 已保存并更新画布', { variant: 'info' });
                  } catch (err) {
                    showToast(
                      err instanceof Error ? err.message : String(err),
                      { variant: 'info' }
                    );
                  }
                }}
              >
                保存并应用到画布
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
