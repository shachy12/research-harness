import {
  type Connection, type Edge, type EdgeProps, type Node, type NodeProps,
  BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Panel, Position, ReactFlow, ReactFlowProvider, getBezierPath,
  useNodesInitialized, useNodesState, useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import { harness } from '@harness/plugin-api/page';
import { type MouseEvent, type ReactNode, createContext, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { type Point, layout } from './layout.ts';
import { type Color, type Idea, type IdeaEdit, type MindMap, type Shape, type Status, COLORS, EMPTY, KEY, MAX_TEXT, SHAPES, add, branchOf, connect, edit, newId, remove, undo } from './map.ts';
import './page.css';

interface Actions {
  /** Idea or link whose text is being written. */
  editing: string | null;
  setEditing: (id: string | null) => void;
  write: (id: string, text: string, andThen?: 'child' | 'sibling') => void;
  relabel: (id: string, label: string) => void;
  look: (ids: string[], change: Omit<IdeaEdit, 'id'>) => void;
  addUnder: (parent: string | null) => void;
  remove: (ids: string[]) => void;
}
const ActionsContext = createContext<Actions>(null!);

type IdeaNode = Node<{ idea: Idea; drop?: boolean }, 'idea'>;
const SHAPE_ICONS: Record<Shape, string> = { rounded: '▢', rectangle: '□', ellipse: '◯', diamond: '◇', text: 'T' };

/** Which chat it comes from, unless the user wrote it or changed it since. */
const origin = ({ by }: Idea) => by && `From “${by.title}”`;

function IdeaView({ id, data: { idea } }: NodeProps<IdeaNode>) {
  const { editing, setEditing } = useContext(ActionsContext);
  const color = idea.color ?? 'gray';
  return (
    <>
      <div
        className={`idea ${idea.shape ?? 'rounded'} ${idea.status ?? ''} ${idea.parent ? '' : 'root'}`}
        style={{ '--fill': `var(--${color})`, '--edge': `var(--${color}-line)` } as React.CSSProperties}
        onDoubleClick={() => setEditing(id)}
        title={origin(idea)}
      >
        {idea.shape === 'diamond' && <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><path d="M50 0 100 50 50 100 0 50Z" vectorEffect="non-scaling-stroke" /></svg>}
        {editing === id ? <Writing id={id} text={idea.text} /> : <span className="words">{idea.text}</span>}
        {idea.status && <span className="mark" title={idea.status}>{idea.status === 'chosen' ? '✓' : '✕'}</span>}
      </div>
      <Handle type="target" position={Position.Left} />
      <Handle type="source" position={Position.Right} title="Drag to another idea to link them" />
    </>
  );
}

const colours = (c: Color) => ({ background: `var(--${c})`, borderColor: `var(--${c}-line)` });

/** What can be done with the selected ideas. At the top of the map, where it doesn't cover any of them. */
function SelectionBar({ ideas }: { ideas: Idea[] }) {
  const { look, addUnder, remove } = useContext(ActionsContext);
  const ids = ideas.map((i) => i.id);
  const all = (is: (idea: Idea) => boolean) => ideas.every(is);
  const button = (label: string, on: boolean, content: ReactNode, onClick: () => void) => (
    <button key={label} type="button" className={`icon ${on ? 'on' : ''}`} aria-pressed={on} title={label} aria-label={label} onClick={onClick}>{content}</button>
  );
  const status = (value: Status, label: string, sign: string) => {
    const on = all((i) => i.status === value);
    return button(label, on, sign, () => look(ids, { status: on ? null : value }));
  };
  return (
    <div className="bar" role="toolbar" aria-label="Change the selected ideas">
      {ideas.length === 1 && <button type="button" onClick={() => addUnder(ids[0])} title="Add an idea under this one (Tab)">+ Under it</button>}
      {status('chosen', 'Chosen', '✓')}
      {status('rejected', 'Rejected', '✕')}
      <hr />
      {SHAPES.map((s) => button(s, all((i) => (i.shape ?? 'rounded') === s), SHAPE_ICONS[s], () => look(ids, { shape: s === 'rounded' ? null : s })))}
      <hr />
      {COLORS.map((c) => button(c, all((i) => (i.color ?? 'gray') === c), <span className="swatch" style={colours(c)} />, () => look(ids, { color: c === 'gray' ? null : c })))}
      <hr />
      <button type="button" className="icon" title="Remove, with everything under it (Delete)" aria-label="Remove" onClick={() => remove(ids)}>🗑</button>
      {ideas.length === 1 && ideas[0].by && <span className="by" title="The chat whose model wrote or changed it last">{origin(ideas[0])}</span>}
    </div>
  );
}

function Writing({ id, text }: { id: string; text: string }) {
  const { write } = useContext(ActionsContext);
  const [value, setValue] = useState(text);
  const done = useRef(false);
  // Enter and Tab also blur the field: it is written only once.
  const finish = (result: string, andThen?: 'child' | 'sibling') => {
    if (done.current) return;
    done.current = true;
    write(id, result, andThen);
  };
  return (
    <textarea
      className="nodrag nopan nowheel"
      aria-label="Text of the idea"
      value={value}
      rows={1}
      maxLength={MAX_TEXT}
      ref={(el) => {
        // The node is shown only once it was measured, so focus works a moment later.
        if (el && !done.current) requestAnimationFrame(() => document.activeElement !== el && (el.focus(), el.select()));
      }}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') finish(text);
        else if (e.key === 'Enter' && !e.shiftKey) finish(value);
        else if (e.key === 'Tab') finish(value, 'child');
        else return;
        e.preventDefault();
      }}
    />
  );
}

type LinkEdge = Edge<{ label: string }, 'link'>;

function LinkView({ id, data, selected, markerEnd, ...at }: EdgeProps<LinkEdge>) {
  const { editing, setEditing, relabel } = useContext(ActionsContext);
  const [path, x, y] = getBezierPath(at);
  const label = data?.label ?? '';
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} style={{ strokeDasharray: '5 4', stroke: selected ? 'var(--accent)' : undefined }} />
      {(label || editing === id || selected) && (
        <EdgeLabelRenderer>
          <div className="label nodrag nopan" style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }} onDoubleClick={() => setEditing(id)}>
            {editing === id ? (
              <input
                autoFocus
                aria-label="Label of the link"
                placeholder="e.g. implies"
                defaultValue={label}
                maxLength={80}
                onBlur={(e) => relabel(id, e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Escape') e.currentTarget.value = label;
                  if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur();
                }}
              />
            ) : label || 'double-click to label'}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { idea: IdeaView };
const edgeTypes = { link: LinkView };

function MapView() {
  const flow = useReactFlow<IdeaNode, Edge>();
  /** null: not loaded yet. */
  const [map, setMap] = useState<MindMap | null>(null);
  /** The idea being written before it is on the map. */
  const [draft, setDraft] = useState<Idea | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [selectedLinks, setSelectedLinks] = useState<string[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [undoable, setUndoable] = useState<{ before: MindMap; after: MindMap }[]>([]);
  const [nodes, setNodes, onNodesChange] = useNodesState<IdeaNode>([]);
  const [sizes, setSizes] = useState('');
  const [select, setSelect] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const surface = useRef<HTMLDivElement>(null);

  useEffect(() => harness.projectStorage.watch<MindMap>(KEY, (value) => setMap(value ?? EMPTY)), []);

  /** Change the map: shown at once, and done again on whatever is there by the time it is saved. */
  const change = (by: (map: MindMap) => MindMap, keep = true): MindMap | null => {
    if (!map) return null;
    let after: MindMap;
    try {
      after = by(map);
    } catch (err) {
      setProblem(err instanceof Error ? err.message.split('\n')[0] : String(err));
      return null;
    }
    setProblem(null);
    setMap(after);
    harness.projectStorage.update<MindMap>(KEY, (current) => by(current ?? EMPTY)).then(
      (saved) => keep && setUndoable((list) => [...list.slice(-49), { before: map, after: saved }]),
      (err: Error) => setProblem(`Not saved: ${err.message.split('\n')[0]}`),
    );
    return after;
  };

  const undoLast = () => {
    const last = undoable.at(-1);
    if (!last) return;
    setUndoable(undoable.slice(0, -1));
    change((m) => undo(m, last.before, last.after), false);
  };

  const startDraft = (parent: string | null, at?: Point) => {
    const id = newId('i');
    setDraft({ id, text: '', parent, ...at });
    setEditing(id);
  };

  const actions: Actions = {
    editing,
    setEditing,
    write(id, text, andThen) {
      setEditing(null);
      const current = id === draft?.id ? draft : map?.ideas.find((i) => i.id === id);
      if (id === draft?.id) {
        setDraft(null);
        if (!text.trim() || !change((m) => add(m, [{ ...draft, text }]).map)) return void surface.current?.focus();
      } else if (text.trim() && text.trim() !== current?.text) {
        change((m) => edit(m, [{ id, text, by: null }]));
      }
      setSelect(id);
      surface.current?.focus();
      if (andThen === 'child') startDraft(id);
      else if (andThen === 'sibling') startDraft(current?.parent ?? null);
    },
    relabel(id, label) {
      setEditing(null);
      const link = map?.links.find((l) => l.id === id);
      if (link && link.label !== label.trim()) change((m) => connect(m, [{ from: link.from, to: link.to, label }]).map);
      surface.current?.focus();
    },
    look: (ids, look) => change((m) => edit(m, ids.filter((id) => m.ideas.some((i) => i.id === id)).map((id) => ({ id, ...look, by: null })))),
    addUnder: (parent) => startDraft(parent),
    remove: (ids) => change((m) => remove(m, ids.filter((id) => m.ideas.some((i) => i.id === id) || m.links.some((l) => l.id === id)))),
  };

  // The nodes follow the map, except while one is being dragged. `sizes` says when they were measured again.
  useEffect(() => {
    if (!map || dragging) return;
    setNodes((old) => {
      const known = new Map(old.map((n) => [n.id, n]));
      const ideas = draft ? [...map.ideas, draft] : map.ideas;
      const points = layout({ ideas, links: [] }, (id) => {
        const { width = 120, height = 34 } = known.get(id)?.measured ?? {};
        return { width, height };
      });
      return ideas.map((idea) => ({
        ...known.get(idea.id), id: idea.id, type: 'idea' as const, data: { idea }, className: undefined,
        position: points.get(idea.id)!,
        selected: select ? idea.id === select : (known.get(idea.id)?.selected ?? false),
      }));
    });
    if (select) setSelect(null);
  }, [map, draft, sizes, dragging, select, setNodes]);

  const edges = useMemo<Edge[]>(() => [
    ...[...(map?.ideas ?? []), ...(draft ? [draft] : [])].filter((i) => i.parent).map((i) => ({
      id: `tree-${i.id}`, source: i.parent!, target: i.id, selectable: false, focusable: false, style: { strokeWidth: 1.5 },
    })),
    ...(map?.links ?? []).map((l) => ({
      id: l.id, type: 'link', source: l.from, target: l.to, data: { label: l.label }, selected: selectedLinks.includes(l.id), zIndex: 1,
      markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--line)' },
    })),
  ], [map, draft, selectedLinks]);

  // Show the whole map when it opens, and when the first ideas appear.
  const measured = useNodesInitialized();
  const shown = useRef(false);
  useEffect(() => {
    if (map && map.ideas.length === 0) shown.current = false;
    if (!measured || shown.current || !map?.ideas.length || draft) return;
    shown.current = true;
    void flow.fitView({ maxZoom: 1, padding: 0.15 });
  }, [measured, map, draft, flow]);

  /** The idea under the middle of the dragged one, to drop it on (not one that is part of it). */
  const dropTarget = (node: IdeaNode): string | null => {
    if (!map) return null;
    const own = branchOf(map, node.id);
    const x = node.position.x + (node.measured?.width ?? 0) / 2;
    const y = node.position.y + (node.measured?.height ?? 0) / 2;
    return nodes.find((n) => !own.has(n.id) && x > n.position.x && x < n.position.x + (n.measured?.width ?? 0)
      && y > n.position.y && y < n.position.y + (n.measured?.height ?? 0))?.id ?? null;
  };
  const dragStart = useRef(new Map<string, Point>());

  const onDragStop = (dragged: IdeaNode[]) => {
    setDragging(false);
    const start = dragStart.current;
    const moved = dragged.filter((n) => Math.hypot(n.position.x - start.get(n.id)!.x, n.position.y - start.get(n.id)!.y) > 3);
    if (!map || moved.length === 0) return;
    const target = dragged.length === 1 ? dropTarget(dragged[0]) : null;
    if (target) {
      change((m) => edit(m, [{ id: dragged[0].id, parent: target, x: null, y: null, by: null }]));
      return;
    }
    const selected = new Set(moved.map((n) => n.id));
    const edits = new Map<string, IdeaEdit>();
    for (const n of moved) {
      const from = start.get(n.id)!;
      // What the user placed under it goes along.
      for (const id of branchOf(map, n.id)) {
        const idea = map.ideas.find((i) => i.id === id)!;
        if (id === n.id) edits.set(id, { id, x: n.position.x, y: n.position.y });
        else if (!selected.has(id) && idea.x !== undefined) edits.set(id, { id, x: idea.x + n.position.x - from.x, y: idea.y! + n.position.y - from.y });
      }
    }
    change((m) => edit(m, [...edits.values()].filter((e) => m.ideas.some((i) => i.id === e.id))));
  };

  const selected = nodes.filter((n) => n.selected && n.id !== draft?.id).map((n) => n.id);
  // On the document: removing an idea takes the focus with it.
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    // Buttons keep their own keys.
    if (editing || (e.target as HTMLElement).closest('button')) return;
    const one = selected.length === 1 ? map?.ideas.find((i) => i.id === selected[0]) : undefined;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) undoLast();
    else if (e.ctrlKey || e.metaKey || e.altKey) return;
    else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.length + selectedLinks.length) actions.remove([...selected, ...selectedLinks]);
    else if (one && e.key === 'Tab' && !e.shiftKey) startDraft(one.id);
    else if (one && e.key === 'Enter') startDraft(one.parent);
    else if (one && e.key === 'F2') setEditing(one.id);
    else return;
    e.preventDefault();
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDown(e);
    document.addEventListener('keydown', listener);
    return () => document.removeEventListener('keydown', listener);
  }, []);

  const addAt = (e: MouseEvent) => {
    if (!(e.target as HTMLElement).classList.contains('react-flow__pane')) return;
    startDraft(null, flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };

  const onConnect = ({ source, target }: Connection) => {
    if (source === target) return;
    const id = newId('l');
    const after = change((m) => connect(m, [{ id, from: source, to: target, label: m.links.find((l) => l.from === source && l.to === target)?.label }]).map);
    const link = after?.links.find((l) => l.from === source && l.to === target);
    if (link) setEditing(link.id);
  };

  return (
    <ActionsContext value={actions}>
      <div className="map" ref={surface} tabIndex={-1} onDoubleClick={addAt}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onNodesChange={(changes) => {
            onNodesChange(changes);
            const sized = changes.flatMap((c) => (c.type === 'dimensions' && c.dimensions ? [`${c.id}:${c.dimensions.width}x${c.dimensions.height}`] : []));
            if (sized.length) setSizes(sized.join());
          }}
          onEdgesChange={(changes) => {
            for (const c of changes) if (c.type === 'select') setSelectedLinks((ids) => [...ids.filter((id) => id !== c.id), ...(c.selected ? [c.id] : [])]);
          }}
          onNodeDragStart={(_, __, dragged) => {
            setDragging(true);
            dragStart.current = new Map(nodes.map((n) => [n.id, n.position]));
            for (const n of dragged) dragStart.current.set(n.id, n.position);
          }}
          onNodeDrag={(_, node, dragged) => {
            if (!map) return;
            const target = dragged.length === 1 ? dropTarget(node) : null;
            // What is under a dragged idea moves with it.
            const shift = new Map<string, Point>();
            for (const n of dragged) {
              const from = dragStart.current.get(n.id)!;
              for (const id of branchOf(map, n.id)) shift.set(id, { x: n.position.x - from.x, y: n.position.y - from.y });
            }
            for (const n of dragged) shift.delete(n.id);
            setNodes((all) => all.map((n) => {
              const by = shift.get(n.id);
              const from = dragStart.current.get(n.id);
              const className = n.id === target ? 'drop' : undefined;
              if (by && from) return { ...n, className, position: { x: from.x + by.x, y: from.y + by.y } };
              return n.className === className ? n : { ...n, className };
            }));
          }}
          onNodeDragStop={(_, __, dragged) => onDragStop(dragged)}
          onConnect={onConnect}
          onConnectStart={() => surface.current?.querySelector('.react-flow')?.classList.add('connecting')}
          onConnectEnd={() => surface.current?.querySelector('.react-flow')?.classList.remove('connecting')}
          connectionRadius={40}
          nodeDragThreshold={3}
          deleteKeyCode={null}
          disableKeyboardA11y
          zoomOnDoubleClick={false}
          minZoom={0.15}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Panel position="top-left" className="bars">
            <div className="bar">
              <button type="button" onClick={() => startDraft(null)} title="Add an idea on its own (or double-click the map)">+ New idea</button>
              <button type="button" onClick={undoLast} disabled={!undoable.length} title="Undo your last change (Ctrl+Z)">Undo</button>
              <button
                type="button"
                disabled={!map?.ideas.some((i) => i.x !== undefined)}
                title="Lay everything out automatically again"
                onClick={() => change((m) => edit(m, m.ideas.filter((i) => i.x !== undefined).map((i) => ({ id: i.id, x: null, y: null }))))}
              >
                Tidy up
              </button>
              <button type="button" disabled={!nodes.length} onClick={() => void flow.fitView({ maxZoom: 1, padding: 0.15, duration: 200 })} title="Show the whole map">Fit</button>
            </div>
            {selected.length > 0 && editing === null && <SelectionBar ideas={map?.ideas.filter((i) => selected.includes(i.id)) ?? []} />}
          </Panel>
          {problem && <Panel position="bottom-center"><div className="problem" role="alert">{problem}</div></Panel>}
        </ReactFlow>
        {map && map.ideas.length === 0 && !draft && (
          <div className="empty">
            <p>No ideas yet. Write the first one, or ask in the chat, e.g. “Put the approaches we discussed on the mindmap”.</p>
            <button type="button" onClick={() => startDraft(null)}>+ New idea</button>
            <p>Tab adds an idea under the selected one, Enter next to it. Drag one onto another to move it there.</p>
          </div>
        )}
      </div>
    </ActionsContext>
  );
}

createRoot(document.getElementById('root')!).render(<ReactFlowProvider><MapView /></ReactFlowProvider>);
