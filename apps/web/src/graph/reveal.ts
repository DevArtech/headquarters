type Line = { id: string; source: string; target: string; hidden?: boolean; className?: string };

/**
 * What the current selection and open cloud make of the graph's lines. Lines stay faint until you're in on them: they
 * touch what's selected, or the open cloud. A line the layout had to hide comes back only for the task it belongs to,
 * while that task is selected; opening a cloud, or selecting anything else, shows nothing that wasn't already drawn.
 */
export function focusLines<E extends Line>(edges: E[], focus: { selected: string | null; selectedTask: string | null; open: ReadonlySet<string> }): E[] {
  return edges.map((e) => {
    const lit = focus.open.has(e.source) || focus.open.has(e.target) || e.source === focus.selected || e.target === focus.selected;
    const hidden = e.hidden && e.source !== focus.selectedTask && e.target !== focus.selectedTask;
    return { ...e, hidden: !!hidden, className: lit ? "lit" : undefined };
  });
}
