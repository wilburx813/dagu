// Copyright The Dagu Authors
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  ArrowLeft,
  BookmarkPlus,
  Bot,
  CheckCircle2,
  Code2,
  Copy,
  CopyPlus,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  Globe,
  GripVertical,
  LayoutGrid,
  Layers,
  Loader2,
  Maximize2,
  Paperclip,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Square,
  SquareTerminal,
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
  buildResumeShellCommand,
  createSessionFlow,
  createSessionTemplate,
  deleteNodePreset,
  listLocalFS,
  resetSessionFlowRun,
  runSingleSessionNode,
  saveSessionFlowGraph,
  saveSessionFlowYAML,
  saveSessionTemplateGraph,
  saveSessionTemplateYAML,
  startSessionFlowRun,
  stopSessionFlowRun,
  submitSessionHumanDecision,
  upsertNodePreset,
  useLocalCLISessions,
  useNodePresets,
  useSessionFlowDetail,
  useSessionFlowSSE,
  useSessionTemplateDetail,
  type ContextNote,
  type EdgeSpec,
  type LocalFSListResponse,
  type NodeKind,
  type NodePreset,
  type NodeSpec,
  type RunStatus,
  type SessionGraph,
} from './api';
import { AgentResumeModal } from './AgentResumeModal';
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

type LeftShelfMode = 'contexts' | 'presets' | null;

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

function nextUniqueId(existingIds: Iterable<string>, prefix: string): string {
  const cleanPrefix =
    prefix.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'item';
  const used = new Set(existingIds);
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
  const runState = isTemplateMode
    ? null
    : (sessionQuery.data?.runState ?? null);

  const [graph, setGraph] = useState<SessionGraph | null>(null);
  const [saving, setSaving] = useState(false);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [yamlModalOpen, setYamlModalOpen] = useState(false);
  const [yamlDraft, setYamlDraft] = useState('');
  const [customModelTyping, setCustomModelTyping] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<{
    nodeId: string;
    nodeName: string;
    harness: string;
  } | null>(null);

  // Unified left shelf: 'contexts' (资料便签) | 'presets' (预制节点) | null
  const [leftShelf, setLeftShelf] = useState<LeftShelfMode>(null);
  const shelfAutoInitRef = useRef(false);
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);

  // Local path quick-picker inside a Context Note
  const [fsPickerNoteId, setFsPickerNoteId] = useState<string | null>(null);
  const [fsListing, setFsListing] = useState<LocalFSListResponse | null>(null);
  const [fsLoading, setFsLoading] = useState(false);

  // Pointer drag state for Node Presets and Context Notes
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
  const [draggingNote, setDraggingNote] = useState<{
    note: ContextNote;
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
      shelfAutoInitRef.current = false;
      setGraph(null);
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setEditingNoteId(null);
      setFsPickerNoteId(null);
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

  // Auto-open left shelf once only if the session has notes or the user has saved presets
  useEffect(() => {
    if (shelfAutoInitRef.current || !graph) return;
    const noteLen = graph.contexts?.length ?? 0;
    const presetLen = presetsData?.presets?.length ?? 0;
    if (noteLen > 0) {
      shelfAutoInitRef.current = true;
      setLeftShelf('contexts');
      setPan((p) => (p.x < 140 ? { ...p, x: 295 } : p));
    } else if (presetLen > 0) {
      shelfAutoInitRef.current = true;
      setLeftShelf('presets');
      setPan((p) => (p.x < 140 ? { ...p, x: 260 } : p));
    }
  }, [graph, presetsData?.presets?.length]);

  useEffect(() => {
    if (graph?.title) {
      appBar.setTitle(isTemplateMode ? `[模板] ${graph.title}` : graph.title);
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
      const newId = nextUniqueId(
        graph.nodes.map((n) => n.id),
        prefix
      );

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

      updateGraph(
        (prev) => ({
          ...prev,
          nodes: [...prev.nodes, newNode],
        }),
        true
      );

      setSelectedNodeId(newId);
      setSelectedEdgeId(null);
    },
    [graph, selectedNodeId, updateGraph]
  );

  const attachContextNoteToNode = useCallback(
    (noteId: string, nodeId: string) => {
      updateGraph(
        (prev) => ({
          ...prev,
          nodes: prev.nodes.map((n) => {
            if (n.id !== nodeId || n.kind === 'human') return n;
            const cur = n.contexts ?? [];
            if (cur.includes(noteId)) return n;
            return { ...n, contexts: [...cur, noteId] };
          }),
        }),
        true
      );
    },
    [updateGraph]
  );

  const toggleNodeContextNote = (nodeId: string, noteId: string) => {
    updateGraph(
      (prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => {
          if (n.id !== nodeId) return n;
          const cur = n.contexts ?? [];
          const next = cur.includes(noteId)
            ? cur.filter((id) => id !== noteId)
            : [...cur, noteId];
          return { ...n, contexts: next };
        }),
      }),
      true
    );
  };

  // Global mouse move/up handlers for node drag, canvas pan, edge connect, preset drag, and context-note drag!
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
      if (draggingNote) {
        const dx = e.clientX - draggingNote.startX;
        const dy = e.clientY - draggingNote.startY;
        const moved =
          draggingNote.moved || Math.abs(dx) > 5 || Math.abs(dy) > 5;
        setDraggingNote((prev) =>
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
      if (draggingNote) {
        setDraggingNote(null);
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
    draggingNote,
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

  // --- Context Notes Actions ---
  const handleAddContextNote = (attachToNodeId?: string) => {
    if (!graph) return;
    const existing = (graph.contexts ?? []).map((c) => c.id);
    const newId = nextUniqueId(existing, 'ctx');
    const newNote: ContextNote = {
      id: newId,
      title: '新便签',
      content: '',
      global: !attachToNodeId, // default to global unless explicitly created from a specific node!
    };
    updateGraph(
      (prev) => ({
        ...prev,
        contexts: [...(prev.contexts ?? []), newNote],
        nodes: attachToNodeId
          ? prev.nodes.map((n) =>
              n.id === attachToNodeId && n.kind !== 'human'
                ? { ...n, contexts: [...(n.contexts ?? []), newId] }
                : n
            )
          : prev.nodes,
      }),
      true
    );
    setLeftShelf('contexts');
    setEditingNoteId(newId);
    setPan((p) => (p.x < 140 ? { ...p, x: 295 } : p));
  };

  const handleUpdateContextNote = (
    noteId: string,
    patch: Partial<ContextNote>,
    immediate = false
  ) => {
    updateGraph(
      (prev) => ({
        ...prev,
        contexts: (prev.contexts ?? []).map((c) =>
          c.id === noteId ? { ...c, ...patch } : c
        ),
      }),
      immediate
    );
  };

  const handleDeleteContextNote = (noteId: string) => {
    updateGraph(
      (prev) => ({
        ...prev,
        contexts: (prev.contexts ?? []).filter((c) => c.id !== noteId),
        nodes: prev.nodes.map((n) =>
          n.contexts?.includes(noteId)
            ? { ...n, contexts: n.contexts.filter((id) => id !== noteId) }
            : n
        ),
      }),
      true
    );
    if (editingNoteId === noteId) setEditingNoteId(null);
    if (fsPickerNoteId === noteId) setFsPickerNoteId(null);
  };

  const loadFSDir = async (dir?: string) => {
    setFsLoading(true);
    try {
      const res = await listLocalFS(dir);
      setFsListing(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), {
        variant: 'info',
      });
    } finally {
      setFsLoading(false);
    }
  };

  const toggleFSPicker = (noteId: string) => {
    if (fsPickerNoteId === noteId) {
      setFsPickerNoteId(null);
      return;
    }
    setFsPickerNoteId(noteId);
    void loadFSDir(graph?.workingDir || undefined);
  };

  const insertPathIntoNote = (
    note: ContextNote,
    path: string,
    baseName: string,
    isDir: boolean
  ) => {
    const prefix = isDir ? `参考目录：${path}` : `文档路径：${path}`;
    const nextContent = note.content.trim()
      ? `${note.content.trim()}\n${prefix}`
      : prefix;
    const nextTitle =
      !note.title.trim() || note.title === '新便签' ? baseName : note.title;
    handleUpdateContextNote(note.id, {
      title: nextTitle,
      content: nextContent,
    });
    setFsPickerNoteId(null);
  };

  // --- Presets & Templates Actions ---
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
      setLeftShelf('presets');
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
    setPan({ x: leftShelf ? 295 : 40, y: 24 });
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

  const handleRunSingleNode = async (nodeId: string) => {
    if (isTemplateMode || !sessionId || !graph) return;
    try {
      if (pendingSaveRef.current) {
        const pending = pendingSaveRef.current;
        pendingSaveRef.current = null;
        await flushSave(pending);
      }
      await runSingleSessionNode(sessionId, nodeId);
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
  const contextNotes = graph?.contexts ?? [];

  const selectedNode = useMemo(
    () => graph?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [graph?.nodes, selectedNodeId]
  );
  const { data: localCLISessionsData } = useLocalCLISessions(
    selectedNode && selectedNode.kind !== 'human'
      ? selectedNode.harness || 'codex'
      : undefined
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
          {/* Top-Left Floating Toolbar */}
          <div className="absolute left-3 top-3 z-20 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card/95 p-1.5 shadow-sm backdrop-blur">
            <button
              type="button"
              onClick={() =>
                setLeftShelf((cur) => (cur === 'contexts' ? null : 'contexts'))
              }
              title="管理本 Session 的常驻参考资料（Spec、PR、参考仓库等），可全局生效或拖拽挂到具体节点"
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                leftShelf === 'contexts'
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  : contextNotes.length > 0
                    ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300'
                    : 'border-border bg-background text-foreground hover:bg-muted'
              )}
            >
              <Paperclip size={12} />
              资料便签 ({contextNotes.length})
            </button>

            <button
              type="button"
              onClick={() =>
                setLeftShelf((cur) => (cur === 'presets' ? null : 'presets'))
              }
              className={cn(
                'inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                leftShelf === 'presets'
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
                setPan({ x: leftShelf ? 295 : 40, y: 24 });
                setZoom(1);
              }}
              title="重置缩放与视角"
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <Maximize2 size={12} />
              {Math.round(zoom * 100)}%
            </button>
          </div>

          {/* Left Shelf Mode 1: Session Context Notes Pool ("轻量便签池，按需挂给不同节点") */}
          {leftShelf === 'contexts' && (
            <div
              onMouseDown={(e) => e.stopPropagation()}
              className="absolute left-3 top-14 z-20 flex max-h-[calc(100%-96px)] w-68 flex-col rounded-xl border border-border bg-card/95 shadow-md backdrop-blur"
            >
              <div className="flex items-center justify-between border-b border-border px-3 py-2">
                <div>
                  <div className="text-xs font-semibold text-foreground">
                    Session 资料便签
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    设「全局」或直接拖到某个节点挂载
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => handleAddContextNote()}
                    className="inline-flex items-center gap-0.5 rounded-md bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
                  >
                    <Plus size={12} />
                    便签
                  </button>
                  <button
                    type="button"
                    onClick={() => setLeftShelf(null)}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              <div className="space-y-2 overflow-y-auto p-2">
                {contextNotes.length === 0 ? (
                  <div className="px-2 py-5 text-center text-[11px] text-muted-foreground">
                    <p>可放 Spec 文档路径、PR 链接、参考项目目录等。</p>
                    <button
                      type="button"
                      onClick={() => handleAddContextNote()}
                      className="mt-2 inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                    >
                      <Plus size={12} />
                      添加第一条便签
                    </button>
                  </div>
                ) : (
                  contextNotes.map((note) => {
                    const isEditing = editingNoteId === note.id;
                    const usedCount = graph.nodes.filter(
                      (n) =>
                        n.kind !== 'human' &&
                        (note.global || n.contexts?.includes(note.id))
                    ).length;

                    return (
                      <div
                        key={note.id}
                        className={cn(
                          'rounded-lg border bg-background/90 p-2 transition-colors',
                          isEditing
                            ? 'border-emerald-500/60 shadow-2xs'
                            : 'border-border hover:border-emerald-500/40'
                        )}
                      >
                        {/* Card Top Bar */}
                        <div className="flex items-center justify-between gap-1">
                          <div
                            title="按住拖到画布上的 Agent 节点即可挂载；单击展开编辑"
                            onMouseDown={(e) => {
                              if (e.button !== 0) return;
                              e.stopPropagation();
                              setDraggingNote({
                                note,
                                startX: e.clientX,
                                startY: e.clientY,
                                clientX: e.clientX,
                                clientY: e.clientY,
                                moved: false,
                              });
                            }}
                            onClick={() =>
                              setEditingNoteId((cur) =>
                                cur === note.id ? null : note.id
                              )
                            }
                            className="flex min-w-0 flex-1 cursor-grab items-center gap-1 active:cursor-grabbing"
                          >
                            <GripVertical
                              size={12}
                              className="shrink-0 text-muted-foreground/60"
                            />
                            <span className="truncate text-xs font-semibold text-foreground">
                              {note.title || note.id}
                            </span>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              title={
                                note.global
                                  ? '当前全局生效（所有 Agent 都读）；点击改为按需挂载'
                                  : '当前按需挂载（仅勾选或拖入的节点读）；点击改为全局'
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                handleUpdateContextNote(
                                  note.id,
                                  { global: !note.global },
                                  true
                                );
                              }}
                              className={cn(
                                'inline-flex items-center gap-0.5 rounded border px-1.5 py-0.2 text-[10px] font-medium transition-colors',
                                note.global
                                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'border-border bg-muted text-muted-foreground hover:text-foreground'
                              )}
                            >
                              {note.global ? (
                                <>
                                  <Globe size={9} />
                                  全局
                                </>
                              ) : (
                                <>按需 · {usedCount}</>
                              )}
                            </button>

                            <button
                              type="button"
                              title="删除此便签"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteContextNote(note.id);
                              }}
                              className="rounded px-1 text-xs text-muted-foreground hover:bg-rose-500/10 hover:text-rose-500"
                            >
                              ×
                            </button>
                          </div>
                        </div>

                        {/* Preview when collapsed */}
                        {!isEditing && (
                          <div
                            onClick={() => setEditingNoteId(note.id)}
                            className="mt-1 cursor-pointer line-clamp-2 whitespace-pre-wrap text-[11px] leading-snug text-muted-foreground"
                          >
                            {note.content.trim() || '点击填写路径、链接或说明…'}
                          </div>
                        )}

                        {/* Inline Editor when expanded */}
                        {isEditing && (
                          <div className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
                            <input
                              type="text"
                              value={note.title}
                              onChange={(e) =>
                                handleUpdateContextNote(note.id, {
                                  title: e.target.value,
                                })
                              }
                              placeholder="便签名称（如 Spec / PR #12 / 参考 sglang）"
                              className="h-7 w-full rounded border border-border bg-card px-2 text-xs font-medium text-foreground focus:border-primary focus:outline-none"
                            />
                            <textarea
                              rows={3}
                              value={note.content}
                              onChange={(e) =>
                                handleUpdateContextNote(note.id, {
                                  content: e.target.value,
                                })
                              }
                              onDragOver={(e) => e.preventDefault()}
                              onDrop={(e) => {
                                // Support dropping a local .md / .txt file or text snippet straight into the note!
                                const file = e.dataTransfer.files?.[0];
                                if (file && file.size <= 128 * 1024) {
                                  e.preventDefault();
                                  const reader = new FileReader();
                                  reader.onload = () => {
                                    const txt = String(reader.result ?? '');
                                    const nextTitle =
                                      note.title === '新便签'
                                        ? file.name
                                        : note.title;
                                    handleUpdateContextNote(note.id, {
                                      title: nextTitle,
                                      content: note.content.trim()
                                        ? `${note.content.trim()}\n\n${txt}`
                                        : txt,
                                    });
                                  };
                                  reader.readAsText(file);
                                }
                              }}
                              placeholder="写本地文件路径、参考仓库目录、PR 链接或几句背景说明（Agent 会直接作为 Prompt 看到）…"
                              className="w-full resize-y rounded border border-border bg-card p-2 text-[11px] leading-relaxed text-foreground focus:border-primary focus:outline-none"
                            />

                            <div className="flex items-center justify-between gap-1">
                              <button
                                type="button"
                                onClick={() => toggleFSPicker(note.id)}
                                className="inline-flex items-center gap-1 rounded border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-foreground hover:bg-muted"
                              >
                                <FolderOpen size={11} />
                                {fsPickerNoteId === note.id
                                  ? '收起路径选择'
                                  : '+ 选本机文件/目录'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingNoteId(null)}
                                className="text-[10px] text-muted-foreground hover:text-foreground"
                              >
                                收起
                              </button>
                            </div>

                            {/* Compact Inline Local File / Folder Picker */}
                            {fsPickerNoteId === note.id && (
                              <div className="space-y-1 rounded-md border border-border bg-card p-1.5 text-[11px]">
                                <div className="flex items-center justify-between gap-1 border-b border-border pb-1">
                                  <span
                                    title={fsListing?.dir}
                                    className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground"
                                  >
                                    {fsListing?.dir ?? '加载中…'}
                                  </span>
                                  {fsListing?.parent &&
                                    fsListing.parent !== fsListing.dir && (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void loadFSDir(fsListing.parent)
                                        }
                                        className="shrink-0 rounded bg-muted px-1.5 py-0.2 text-[10px] text-foreground hover:bg-muted/80"
                                      >
                                        上级
                                      </button>
                                    )}
                                  {fsListing?.dir && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        insertPathIntoNote(
                                          note,
                                          fsListing.dir,
                                          fsListing.dir
                                            .split('/')
                                            .filter(Boolean)
                                            .pop() || '参考目录',
                                          true
                                        )
                                      }
                                      className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.2 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                                    >
                                      选当前目录
                                    </button>
                                  )}
                                </div>

                                {fsLoading ? (
                                  <div className="flex items-center justify-center py-3 text-[10px] text-muted-foreground">
                                    <Loader2
                                      size={12}
                                      className="mr-1 animate-spin"
                                    />
                                    读取中…
                                  </div>
                                ) : (
                                  <div className="max-h-36 space-y-0.5 overflow-y-auto">
                                    {(fsListing?.entries ?? []).map((ent) => (
                                      <div
                                        key={ent.path}
                                        className="flex items-center justify-between gap-1 rounded px-1 py-0.5 hover:bg-muted"
                                      >
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if (ent.isDir) {
                                              void loadFSDir(ent.path);
                                            } else {
                                              insertPathIntoNote(
                                                note,
                                                ent.path,
                                                ent.name,
                                                false
                                              );
                                            }
                                          }}
                                          className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] text-foreground"
                                        >
                                          {ent.isDir ? (
                                            <Folder
                                              size={11}
                                              className="shrink-0 text-amber-500"
                                            />
                                          ) : (
                                            <FileText
                                              size={11}
                                              className="shrink-0 text-muted-foreground"
                                            />
                                          )}
                                          <span className="truncate">
                                            {ent.name}
                                          </span>
                                        </button>

                                        {ent.isDir && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              insertPathIntoNote(
                                                note,
                                                ent.path,
                                                ent.name,
                                                true
                                              )
                                            }
                                            className="shrink-0 rounded px-1.5 py-0.2 text-[10px] text-primary hover:bg-primary/10"
                                          >
                                            引入目录
                                          </button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Left Shelf Mode 2: Draggable Node Presets Shelf */}
          {leftShelf === 'presets' && (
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
                  onClick={() => setLeftShelf(null)}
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

              const attachedNotes = isHuman
                ? []
                : contextNotes.filter(
                    (c) => Boolean(c.global) || node.contexts?.includes(c.id)
                  );
              const effectiveSid = !isHuman
                ? ns?.cliSessionId || node.sessionId
                : undefined;
              const canOpenTerminal =
                !isTemplateMode &&
                !isHuman &&
                Boolean(ns?.tmuxSession || effectiveSid);

              return (
                <div
                  key={node.id}
                  style={{
                    left: `${node.x ?? 100}px`,
                    top: `${node.y ?? 120}px`,
                    width: `${NODE_WIDTH}px`,
                    minHeight: `${NODE_HEIGHT}px`,
                  }}
                  onDoubleClick={(e) => {
                    if (canOpenTerminal) {
                      e.stopPropagation();
                      setResumeTarget({
                        nodeId: node.id,
                        nodeName: node.name,
                        harness: node.harness || 'codex',
                      });
                    }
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
                    if (draggingNote?.moved && !isHuman) {
                      e.stopPropagation();
                      attachContextNoteToNode(draggingNote.note.id, node.id);
                      setDraggingNote(null);
                      showToast(
                        `已将资料「${draggingNote.note.title}」挂载到节点「${node.name}」`,
                        { variant: 'info' }
                      );
                      return;
                    }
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
                    draggingNote?.moved &&
                      !isHuman &&
                      'hover:border-emerald-500 hover:ring-2 hover:ring-emerald-500/30',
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
                      {!isTemplateMode && !isHuman && !isNodeRunning && (
                        <button
                          type="button"
                          title="独立运行此节点一轮（不读取其他节点输出，不触发下游连线，不影响当前正在运行或等待的其他节点）"
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleRunSingleNode(node.id);
                          }}
                          className="inline-flex items-center gap-0.5 rounded border border-border bg-muted/80 px-1.5 py-0.2 text-[10px] font-semibold text-foreground transition-colors hover:bg-primary/15 hover:text-primary"
                        >
                          <Play size={9} />
                          独立跑
                        </button>
                      )}
                      {canOpenTerminal && (
                        <button
                          type="button"
                          title={`直接进入该 ${kindBadge} 节点的实时交互终端（也可双击节点卡片直接进入）`}
                          onMouseDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            setResumeTarget({
                              nodeId: node.id,
                              nodeName: node.name,
                              harness: node.harness || 'codex',
                            });
                          }}
                          className={cn(
                            'inline-flex items-center gap-0.5 rounded border px-1.5 py-0.2 text-[10px] font-semibold transition-colors',
                            isNodeRunning
                              ? 'border-blue-500/60 bg-blue-500/15 text-blue-700 hover:bg-blue-500/25 dark:text-blue-300'
                              : 'border-border bg-muted/80 text-foreground hover:bg-primary/15 hover:text-primary'
                          )}
                        >
                          <SquareTerminal size={10} />
                          终端
                        </button>
                      )}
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

                  {/* Middle: Node Name + Model + Prompt */}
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

                  {/* Attached Context Notes Chips on Card */}
                  {attachedNotes.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1 border-t border-border/50 pt-1.5">
                      {attachedNotes.slice(0, 3).map((cnote) => (
                        <span
                          key={cnote.id}
                          title={cnote.content}
                          className={cn(
                            'inline-flex max-w-[100px] items-center gap-0.5 truncate rounded px-1.5 py-0.2 text-[9px] font-medium',
                            cnote.global
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : 'bg-violet-500/12 text-violet-700 dark:text-violet-300'
                          )}
                        >
                          {cnote.global ? (
                            <Globe size={8} className="shrink-0" />
                          ) : (
                            <Paperclip size={8} className="shrink-0" />
                          )}
                          <span className="truncate">{cnote.title}</span>
                        </span>
                      ))}
                      {attachedNotes.length > 3 && (
                        <span className="rounded bg-muted px-1 text-[9px] text-muted-foreground">
                          +{attachedNotes.length - 3}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {/* Floating Ghost Card while dragging a Node Preset */}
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

          {/* Floating Ghost Pill while dragging a Context Note onto a Node */}
          {draggingNote?.moved && (
            <div
              style={{
                left: `${draggingNote.clientX + 12}px`,
                top: `${draggingNote.clientY - 14}px`,
              }}
              className="pointer-events-none fixed z-50 inline-flex items-center gap-1.5 rounded-full border-2 border-emerald-500 bg-card/95 px-3 py-1 text-xs font-semibold text-emerald-700 shadow-lg dark:text-emerald-300"
            >
              <Paperclip size={12} />
              拖到目标 Agent 节点松手挂载「{draggingNote.note.title}」
            </div>
          )}

          {/* Bottom Subtle Hint */}
          <div className="pointer-events-none absolute bottom-2.5 right-3 rounded-md bg-card/85 px-2.5 py-1 text-[11px] text-muted-foreground backdrop-blur">
            左上角「资料便签」可放 Spec / PR / 参考目录并按需挂给节点 · 拖拽节点右侧 ● 连线或连循环回边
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
                      title="把当前节点配置存入预制节点库，方便以后直接拖进来用"
                      onClick={() => void handleSaveNodeAsPreset(selectedNode)}
                      className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                    >
                      <BookmarkPlus size={11} />
                      存为预制
                    </button>
                    {!isTemplateMode &&
                      selectedNode.kind !== 'human' &&
                      selectedNodeRun?.status !== 'running' && (
                        <button
                          type="button"
                          title="仅独立运行此节点一轮（不读取其他节点输出、不触发下游连线、不打断其他运行中或等待中的节点）"
                          onClick={() =>
                            void handleRunSingleNode(selectedNode.id)
                          }
                          className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 py-1 text-[11px] font-medium text-primary hover:bg-primary/20"
                        >
                          <Play size={11} />
                          独立跑
                        </button>
                      )}
                    {!isTemplateMode &&
                      !isRunning &&
                      outgoingOfSelected.length > 0 && (
                        <button
                          type="button"
                          title="保留已有上游输出，从当前节点开始按连线往后跑工作流"
                          onClick={() =>
                            void handleStartRun(selectedNode.id, true)
                          }
                          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                        >
                          <Play size={11} />
                          从此流转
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

                  {/* 1.5 Direct Native Interactive Terminal & CLI Session Binding Box */}
                  {!isTemplateMode &&
                    selectedNode.kind !== 'human' &&
                    (() => {
                      const activeSid =
                        selectedNodeRun?.cliSessionId || selectedNode.sessionId;
                      const activeTmux = selectedNodeRun?.tmuxSession;
                      const canEnter = Boolean(activeTmux || activeSid);
                      const recentSessions =
                        localCLISessionsData?.sessions ?? [];
                      return (
                        <div
                          className={cn(
                            'space-y-2 rounded-xl border p-2.5',
                            selectedNodeRun?.status === 'running'
                              ? 'border-blue-500/50 bg-blue-500/8'
                              : 'border-border bg-muted/20'
                          )}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-foreground">
                              <SquareTerminal
                                size={13}
                                className="text-primary"
                              />
                              原生交互终端 (TUI)
                            </span>
                            {selectedNodeRun?.status === 'running' && (
                              <span className="inline-flex items-center gap-1 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                <Loader2 size={10} className="animate-spin" />
                                运行中可直连
                              </span>
                            )}
                          </div>

                          {canEnter && (
                            <div className="flex items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                onClick={() =>
                                  setResumeTarget({
                                    nodeId: selectedNode.id,
                                    nodeName: selectedNode.name,
                                    harness: selectedNode.harness || 'codex',
                                  })
                                }
                                className="h-7 flex-1 text-xs"
                              >
                                <SquareTerminal size={12} className="mr-1.5" />
                                直接进入交互终端
                              </Button>
                              <button
                                type="button"
                                title="复制终端直连命令（可在 VS Code 终端粘贴进入同一画面）"
                                onClick={async () => {
                                  const cmd = buildResumeShellCommand(
                                    selectedNode.harness,
                                    {
                                      cliSessionId: activeSid,
                                      tmuxSession: activeTmux,
                                      workingDir: graph.workingDir,
                                    }
                                  );
                                  if (!cmd) return;
                                  try {
                                    await navigator.clipboard.writeText(cmd);
                                    showToast('已复制终端直连命令', {
                                      variant: 'info',
                                    });
                                  } catch {
                                    showToast(cmd, { variant: 'info' });
                                  }
                                }}
                                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[11px] text-foreground hover:bg-muted"
                              >
                                <Copy size={11} />
                                复制命令
                              </button>
                            </div>
                          )}

                          <div className="space-y-1">
                            <div className="flex items-center gap-1">
                              <input
                                type="text"
                                value={
                                  selectedNode.sessionId ??
                                  selectedNodeRun?.cliSessionId ??
                                  ''
                                }
                                onChange={(e) =>
                                  updateGraph((prev) => ({
                                    ...prev,
                                    nodes: prev.nodes.map((n) =>
                                      n.id === selectedNode.id
                                        ? {
                                            ...n,
                                            sessionId:
                                              e.target.value.trim() ||
                                              undefined,
                                          }
                                        : n
                                    ),
                                  }))
                                }
                                placeholder="留空自动新建会话，或填入/选择已有会话 ID"
                                className="h-7 min-w-0 flex-1 rounded border border-border bg-background px-2 font-mono text-[11px] text-foreground focus:border-primary focus:outline-none"
                              />
                              {(selectedNode.sessionId ||
                                selectedNodeRun?.cliSessionId) && (
                                <button
                                  type="button"
                                  title="清空绑定的会话 ID（下次运行将开启全新会话）"
                                  onClick={() =>
                                    updateGraph(
                                      (prev) => ({
                                        ...prev,
                                        nodes: prev.nodes.map((n) =>
                                          n.id === selectedNode.id
                                            ? { ...n, sessionId: undefined }
                                            : n
                                        ),
                                      }),
                                      true
                                    )
                                  }
                                  className="rounded border border-border bg-background px-1.5 py-1 text-[10px] text-muted-foreground hover:text-foreground"
                                >
                                  解绑
                                </button>
                              )}
                            </div>

                            {recentSessions.length > 0 && (
                              <select
                                aria-label="接管本机最近活跃会话"
                                value=""
                                onChange={(e) => {
                                  const picked = e.target.value;
                                  if (!picked) return;
                                  updateGraph(
                                    (prev) => ({
                                      ...prev,
                                      nodes: prev.nodes.map((n) =>
                                        n.id === selectedNode.id
                                          ? { ...n, sessionId: picked }
                                          : n
                                      ),
                                    }),
                                    true
                                  );
                                }}
                                className="h-7 w-full rounded border border-border bg-background px-1.5 text-[11px] text-muted-foreground focus:border-primary focus:outline-none"
                              >
                                <option value="">
                                  ↳ 或接管本机最近活跃的{' '}
                                  {(
                                    selectedNode.harness || 'codex'
                                  ).toUpperCase()}{' '}
                                  会话…
                                </option>
                                {recentSessions.map((s) => (
                                  <option key={s.id} value={s.id}>
                                    [{s.id.slice(0, 8)}] {s.title}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>
                        </div>
                      );
                    })()}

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

                  {/* 3. Agent Config: Harness + Model + Effort */}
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
                      rows={selectedNode.kind === 'human' ? 2 : 5}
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
                          : '直接写这个节点要做的事（挂载的资料便签和上游输出都会自动拼给它读）…'
                      }
                      className="w-full resize-y rounded-lg border border-border bg-background p-2.5 text-xs leading-relaxed text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                    />
                  </div>

                  {/* 5. Attached Session Context Notes (Tag Toggles!) */}
                  {selectedNode.kind !== 'human' && (
                    <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-medium text-foreground">
                          挂载 Session 资料便签
                        </span>
                        <button
                          type="button"
                          onClick={() => handleAddContextNote(selectedNode.id)}
                          className="inline-flex items-center gap-0.5 text-[11px] font-medium text-primary hover:underline"
                        >
                          <Plus size={11} />
                          新建并挂载
                        </button>
                      </div>

                      {contextNotes.length === 0 ? (
                        <p className="text-[11px] text-muted-foreground">
                          本 Session 还没有资料便签。可点右上「+ 新建并挂载」添加 Spec 路径、PR 链接或参考仓库。
                        </p>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {contextNotes.map((cnote) => {
                            const isGlobal = Boolean(cnote.global);
                            const isAttached =
                              isGlobal ||
                              Boolean(
                                selectedNode.contexts?.includes(cnote.id)
                              );
                            return (
                              <button
                                key={cnote.id}
                                type="button"
                                title={
                                  isGlobal
                                    ? `${cnote.content || cnote.title}（全局便签，点击可在左侧编辑）`
                                    : `${cnote.content || cnote.title}（点击挂载/取消挂载到本节点）`
                                }
                                onClick={() => {
                                  if (isGlobal) {
                                    setLeftShelf('contexts');
                                    setEditingNoteId(cnote.id);
                                  } else {
                                    toggleNodeContextNote(
                                      selectedNode.id,
                                      cnote.id
                                    );
                                  }
                                }}
                                className={cn(
                                  'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                                  isGlobal
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : isAttached
                                      ? 'border-violet-500/50 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                                      : 'border-border bg-background text-muted-foreground hover:text-foreground'
                                )}
                              >
                                {isGlobal ? (
                                  <Globe size={10} />
                                ) : (
                                  <Paperclip size={10} />
                                )}
                                <span className="max-w-[150px] truncate">
                                  {cnote.title}
                                </span>
                                {isGlobal && (
                                  <span className="text-[9px] opacity-75">
                                    全局
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 6. Automatic Upstream Handoff Summary */}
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
                          ? '已关闭上游交接：仅读取自身 Prompt 与上方挂载的资料便签。'
                          : incomingNodes.length > 0
                            ? `自动把上游 ${incomingNodes.map((n) => `「${n.name}」`).join('、')} 的最新输出（含循环反馈）拼入上下文。`
                            : '当前为起始节点，无上游节点；若后续连入回边，循环时会自动读取回跳来源的输出。'}
                      </p>
                    </div>
                  )}

                  {/* 7. Outgoing Edges & Loop Branches Manager */}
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

                  {/* 8. Output & Multi-Round History Viewer */}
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
                              查看本轮自动注入的资料便签与上游交接
                            </summary>
                            <pre className="mt-1.5 max-h-44 overflow-y-auto whitespace-pre-wrap font-sans text-[11px] text-muted-foreground">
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

      {/* Direct Interactive Agent Terminal Modal (tmux-backed native TUI) */}
      {resumeTarget &&
        (() => {
          const targetNodeSpec = nodeMap.get(resumeTarget.nodeId);
          const targetRunState = runState?.nodeStates?.[resumeTarget.nodeId];
          const targetSid =
            targetRunState?.cliSessionId || targetNodeSpec?.sessionId;
          return (
            <AgentResumeModal
              flowSessionId={graph.id}
              nodeId={resumeTarget.nodeId}
              nodeName={resumeTarget.nodeName}
              harness={resumeTarget.harness}
              cliSessionId={targetSid}
              tmuxSession={targetRunState?.tmuxSession}
              workingDir={graph.workingDir}
              isRunning={targetRunState?.status === 'running'}
              onClose={() => setResumeTarget(null)}
            />
          );
        })()}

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
