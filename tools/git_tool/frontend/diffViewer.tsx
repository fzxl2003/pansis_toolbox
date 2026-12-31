import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { Spinner } from './ui';

export type DiffViewMode = 'inline' | 'side-by-side';

const DIFF_MODE_COOKIE = 'pansis_git_tool_diff_mode';

function readDiffModeCookie(): DiffViewMode {
  try {
    const entry = document.cookie
      .split('; ')
      .find((row) => row.startsWith(`${DIFF_MODE_COOKIE}=`));
    const value = entry ? decodeURIComponent(entry.slice(entry.indexOf('=') + 1)) : '';
    return value === 'side-by-side' ? 'side-by-side' : 'inline';
  } catch {
    return 'inline';
  }
}

function writeDiffModeCookie(mode: DiffViewMode) {
  try {
    document.cookie = `${DIFF_MODE_COOKIE}=${encodeURIComponent(mode)}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // Ignore cookie write failures (e.g. restricted browser contexts).
  }
}


type DiffSegment = { text: string; changed: boolean };
type DiffLine = {
  kind: 'ctx' | 'add' | 'del';
  oldNo: number | null;
  newNo: number | null;
  text: string;
  segments?: DiffSegment[];
  wholeChanged?: boolean;
};
type DiffHunk = {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
};
type DiffGap = { id: string; count: number; lines: DiffLine[]; expandable: boolean };
type DiffModel = {
  hunks: DiffHunk[];
  gaps: Array<DiffGap | null>;
  metaLines: string[];
  additions: number;
  deletions: number;
};
type UnifiedDisplayRow =
  | { kind: 'gap'; gap: DiffGap; expanded: boolean }
  | { kind: 'hunk'; hunkIndex: number; text: string; gapId: string | null; expanded: boolean }
  | { kind: 'line'; line: DiffLine };
type SplitDisplayRow =
  | { kind: 'gap'; gap: DiffGap; expanded: boolean }
  | { kind: 'hunk'; hunkIndex: number; text: string; gapId: string | null; expanded: boolean }
  | { kind: 'content'; left: DiffLine | null; right: DiffLine | null };

function splitContentLines(text: string | null): string[] | null {
  if (text === null) return null;
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function tokenizeLine(text: string): string[] {
  return text.match(/\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g) || [];
}

function computeInlineSegments(
  oldText: string,
  newText: string,
): { old: DiffSegment[]; new: DiffSegment[] } | null {
  const a = tokenizeLine(oldText);
  const b = tokenizeLine(newText);
  if (!a.length || !b.length || a.length * b.length > 60000) return null;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const oldSegments: DiffSegment[] = [];
  const newSegments: DiffSegment[] = [];
  const pushSegment = (target: DiffSegment[], text: string, changed: boolean) => {
    if (!text) return;
    const last = target[target.length - 1];
    if (last && last.changed === changed) {
      last.text += text;
    } else {
      target.push({ text, changed });
    }
  };
  let i = 0;
  let j = 0;
  let commonChars = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pushSegment(oldSegments, a[i], false);
      pushSegment(newSegments, b[j], false);
      commonChars += a[i].length;
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      pushSegment(oldSegments, a[i], true);
      i += 1;
    } else {
      pushSegment(newSegments, b[j], true);
      j += 1;
    }
  }
  while (i < a.length) {
    pushSegment(oldSegments, a[i], true);
    i += 1;
  }
  while (j < b.length) {
    pushSegment(newSegments, b[j], true);
    j += 1;
  }
  const maxLength = Math.max(oldText.length, newText.length);
  if (maxLength === 0 || commonChars / maxLength < 0.25) return null;
  return { old: oldSegments, new: newSegments };
}

function buildDiffModel(diff: string, oldContent: string | null, newContent: string | null): DiffModel {
  const hunks: DiffHunk[] = [];
  const metaLines: string[] = [];
  let current: DiffHunk | null = null;
  let oldNo = 0;
  let newNo = 0;
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) {
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!match) continue;
      current = {
        header: line,
        oldStart: Number(match[1]),
        oldCount: match[2] !== undefined ? Number(match[2]) : 1,
        newStart: Number(match[3]),
        newCount: match[4] !== undefined ? Number(match[4]) : 1,
        lines: [],
      };
      hunks.push(current);
      oldNo = current.oldStart;
      newNo = current.newStart;
      continue;
    }
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      continue;
    }
    if (!current) {
      if (line.trim()) metaLines.push(line);
      continue;
    }
    if (line.startsWith('+')) {
      current.lines.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) });
      additions += 1;
    } else if (line.startsWith('-')) {
      current.lines.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) });
      deletions += 1;
    } else if (line.startsWith(' ')) {
      current.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    } else if (line.startsWith('\\')) {
      metaLines.push(line);
    } else if (line.trim()) {
      metaLines.push(line);
    }
  }
  for (const hunk of hunks) {
    let index = 0;
    while (index < hunk.lines.length) {
      if (hunk.lines[index].kind !== 'del') {
        index += 1;
        continue;
      }
      let delEnd = index;
      while (delEnd < hunk.lines.length && hunk.lines[delEnd].kind === 'del') delEnd += 1;
      let addEnd = delEnd;
      while (addEnd < hunk.lines.length && hunk.lines[addEnd].kind === 'add') addEnd += 1;
      const dels = hunk.lines.slice(index, delEnd);
      const adds = hunk.lines.slice(delEnd, addEnd);
      for (let pair = 0; pair < Math.min(dels.length, adds.length); pair += 1) {
        const segments = computeInlineSegments(dels[pair].text, adds[pair].text);
        if (segments) {
          dels[pair].segments = segments.old;
          adds[pair].segments = segments.new;
        } else {
          dels[pair].wholeChanged = true;
          adds[pair].wholeChanged = true;
        }
      }
      index = addEnd;
    }
  }

  const oldLines = splitContentLines(oldContent);
  const newLines = splitContentLines(newContent);
  const gaps: Array<DiffGap | null> = new Array(hunks.length + 1).fill(null);
  let prevOldEnd = 0;
  let prevNewEnd = 0;
  hunks.forEach((hunk, hunkIndex) => {
    const oldGapCount = Math.max(0, hunk.oldStart - prevOldEnd - 1);
    const newGapCount = Math.max(0, hunk.newStart - prevNewEnd - 1);
    const count = Math.max(oldGapCount, newGapCount);
    if (count > 0) {
      const oldStart = prevOldEnd + 1;
      const newStart = prevNewEnd + 1;
      let lines: DiffLine[] = [];
      const source = newLines && newLines.length >= newStart + count - 1
        ? { data: newLines, start: newStart }
        : oldLines && oldLines.length >= oldStart + count - 1
          ? { data: oldLines, start: oldStart }
          : null;
      if (source) {
        lines = Array.from({ length: count }, (_, offset) => ({
          kind: 'ctx' as const,
          oldNo: oldLines ? oldStart + offset : null,
          newNo: newLines ? newStart + offset : null,
          text: source.data[source.start - 1 + offset] ?? '',
        }));
      }
      gaps[hunkIndex] = {
        id: `gap-${hunkIndex}`,
        count,
        lines,
        expandable: lines.length === count,
      };
    }
    prevOldEnd = Math.max(prevOldEnd, hunk.oldStart + hunk.oldCount - 1);
    prevNewEnd = Math.max(prevNewEnd, hunk.newStart + hunk.newCount - 1);
  });
  if (hunks.length > 0 && (oldLines || newLines)) {
    const oldTail = oldLines ? Math.max(0, oldLines.length - prevOldEnd) : 0;
    const newTail = newLines ? Math.max(0, newLines.length - prevNewEnd) : 0;
    const count = Math.max(oldTail, newTail);
    if (count > 0) {
      const oldStart = prevOldEnd + 1;
      const newStart = prevNewEnd + 1;
      let lines: DiffLine[] = [];
      const source = newLines && newTail > 0
        ? { data: newLines, start: newStart }
        : oldLines && oldTail > 0
          ? { data: oldLines, start: oldStart }
          : null;
      if (source) {
        lines = Array.from({ length: count }, (_, offset) => ({
          kind: 'ctx' as const,
          oldNo: oldLines ? oldStart + offset : null,
          newNo: newLines ? newStart + offset : null,
          text: source.data[source.start - 1 + offset] ?? '',
        }));
      }
      gaps[hunks.length] = {
        id: `gap-${hunks.length}`,
        count,
        lines,
        expandable: lines.length === count,
      };
    }
  }
  return { hunks, gaps, metaLines, additions, deletions };
}

function buildUnifiedRows(model: DiffModel, expandedGaps: Record<string, boolean>): UnifiedDisplayRow[] {
  const rows: UnifiedDisplayRow[] = [];
  model.hunks.forEach((hunk, hunkIndex) => {
    const gap = model.gaps[hunkIndex];
    const expanded = Boolean(gap && expandedGaps[gap.id]);
    if (gap) rows.push({ kind: 'gap', gap, expanded });
    if (gap && expanded && gap.expandable) {
      gap.lines.forEach((line) => rows.push({ kind: 'line', line }));
    }
    rows.push({
      kind: 'hunk',
      hunkIndex,
      text: hunk.header,
      gapId: gap && gap.expandable ? gap.id : null,
      expanded,
    });
    hunk.lines.forEach((line) => rows.push({ kind: 'line', line }));
  });
  const trailing = model.gaps[model.hunks.length];
  const trailingExpanded = Boolean(trailing && expandedGaps[trailing.id]);
  if (trailing) rows.push({ kind: 'gap', gap: trailing, expanded: trailingExpanded });
  if (trailing && trailingExpanded && trailing.expandable) {
    trailing.lines.forEach((line) => rows.push({ kind: 'line', line }));
  }
  return rows;
}

function buildSplitRows(model: DiffModel, expandedGaps: Record<string, boolean>): SplitDisplayRow[] {
  const rows: SplitDisplayRow[] = [];
  const pushGap = (gap: DiffGap | null) => {
    if (!gap) return;
    const expanded = Boolean(expandedGaps[gap.id]);
    rows.push({ kind: 'gap', gap, expanded });
    if (expanded && gap.expandable) {
      gap.lines.forEach((line) => rows.push({ kind: 'content', left: line, right: line }));
    }
  };
  model.hunks.forEach((hunk, hunkIndex) => {
    const gap = model.gaps[hunkIndex];
    pushGap(gap);
    rows.push({
      kind: 'hunk',
      hunkIndex,
      text: hunk.header,
      gapId: gap && gap.expandable ? gap.id : null,
      expanded: Boolean(gap && expandedGaps[gap.id]),
    });
    let index = 0;
    while (index < hunk.lines.length) {
      const line = hunk.lines[index];
      if (line.kind === 'ctx') {
        rows.push({ kind: 'content', left: line, right: line });
        index += 1;
        continue;
      }
      if (line.kind === 'del') {
        let delEnd = index;
        while (delEnd < hunk.lines.length && hunk.lines[delEnd].kind === 'del') delEnd += 1;
        let addEnd = delEnd;
        while (addEnd < hunk.lines.length && hunk.lines[addEnd].kind === 'add') addEnd += 1;
        const dels = hunk.lines.slice(index, delEnd);
        const adds = hunk.lines.slice(delEnd, addEnd);
        const max = Math.max(dels.length, adds.length);
        for (let pair = 0; pair < max; pair += 1) {
          rows.push({ kind: 'content', left: dels[pair] || null, right: adds[pair] || null });
        }
        index = addEnd;
        continue;
      }
      rows.push({ kind: 'content', left: null, right: line });
      index += 1;
    }
  });
  pushGap(model.gaps[model.hunks.length]);
  return rows;
}


function DiffLineText({ line }: { line: DiffLine }) {
  if (!line.segments) return <>{line.text || ' '}</>;
  const highlightClass = line.kind === 'del' ? 'gt-gl-word-del' : 'gt-gl-word-add';
  return (
    <>
      {line.segments.map((segment, index) =>
        segment.changed ? (
          <span key={index} className={highlightClass}>{segment.text}</span>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}


export function DiffViewer({
  diff,
  oldContent,
  newContent,
  path,
  status,
  loading = false,
  error = '',
  onRetry,
  loadingLabel = '正在读取文件差异…',
  emptyFallback = '没有可显示的差异',
}: {
  diff: string;
  oldContent: string | null;
  newContent: string | null;
  path?: string;
  status?: string;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  loadingLabel?: string;
  emptyFallback?: string;
}) {
  const [mode, setMode] = useState<DiffViewMode>(() => readDiffModeCookie());
  const [expandedGaps, setExpandedGaps] = useState<Record<string, boolean>>({});
  const diffModel = useMemo(() => buildDiffModel(diff, oldContent, newContent), [diff, oldContent, newContent]);
  const unifiedRows = useMemo(() => buildUnifiedRows(diffModel, expandedGaps), [diffModel, expandedGaps]);
  const splitRows = useMemo(() => buildSplitRows(diffModel, expandedGaps), [diffModel, expandedGaps]);

  useEffect(() => {
    setExpandedGaps({});
  }, [diff, path]);

  function toggleGap(gapId: string) {
    setExpandedGaps((current) => ({ ...current, [gapId]: !current[gapId] }));
  }

  function changeMode(next: DiffViewMode) {
    setMode(next);
    writeDiffModeCookie(next);
  }

  return (
    <div className="gt-gl-diff">
      <div className="gt-gl-diff-head">
        <div className="gt-gl-file-meta">
          {status && <span className={`gt-gl-status gt-gl-status-${status}`}>{status}</span>}
          {path && <code title={path}>{path}</code>}
          <span className="gt-gl-stats">
            <span className="is-add">+{diffModel.additions}</span>
            <span className="is-del">-{diffModel.deletions}</span>
          </span>
        </div>
        <div className="gt-segmented" role="tablist" aria-label="差异展示方式">
          <button
            type="button"
            className={mode === 'inline' ? 'is-active' : ''}
            onClick={() => changeMode('inline')}
          >
            Inline
          </button>
          <button
            type="button"
            className={mode === 'side-by-side' ? 'is-active' : ''}
            onClick={() => changeMode('side-by-side')}
          >
            Side-by-side
          </button>
        </div>
      </div>
      {loading ? (
        <div className="gt-gl-diff-state"><Spinner label={loadingLabel} /></div>
      ) : error ? (
        <div className="gt-gl-diff-state">
          <div className="gt-alert error" role="alert">
            {error}
            {onRetry && (
              <button
                className="gt-btn gt-btn-secondary gt-btn-sm"
                type="button"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        </div>
      ) : diffModel.hunks.length === 0 ? (
        <div className="gt-gl-diff-state">
          <pre className="gt-gl-meta-raw">
            {diffModel.metaLines.length ? diffModel.metaLines.join('\n') : (diff || emptyFallback)}
          </pre>
        </div>
      ) : (
        <div className="gt-gl-diff-scroll">
          {mode === 'inline' ? (
            <table className="gt-gl-table gt-gl-table-inline">
              <colgroup>
                <col className="gt-gl-col-ln" />
                <col className="gt-gl-col-ln" />
                <col className="gt-gl-col-sign" />
                <col />
              </colgroup>
              <tbody>
                {unifiedRows.map((row, index) => {
                  if (row.kind === 'gap') {
                    return (
                      <tr className="gt-gl-row-gap" key={`ug-${index}`}>
                        <td colSpan={4}>
                          <button
                            type="button"
                            className="gt-gl-gap-button"
                            disabled={!row.gap.expandable}
                            title={row.gap.expandable ? '点击展开或收起未修改内容' : '无法加载折叠内容'}
                            onClick={() => toggleGap(row.gap.id)}
                          >
                            {row.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <span>
                              {row.expanded
                                ? `收起 ${row.gap.count} 行未修改内容`
                                : `展开 ${row.gap.count} 行未修改内容`}
                            </span>
                          </button>
                        </td>
                      </tr>
                    );
                  }
                  if (row.kind === 'hunk') {
                    return (
                      <tr
                        className={`gt-gl-row-hunk${row.gapId ? ' is-clickable' : ''}`}
                        key={`uh-${index}`}
                        title={row.gapId ? '点击展开或收起上方未修改内容' : undefined}
                        onClick={row.gapId ? () => toggleGap(row.gapId as string) : undefined}
                      >
                        <td colSpan={4}>{row.text}</td>
                      </tr>
                    );
                  }
                  const line = row.line;
                  return (
                    <tr className={`gt-gl-row-${line.kind}${line.wholeChanged ? ' is-strong' : ''}`} key={`ul-${index}`}>
                      <td className="gt-gl-ln">{line.oldNo ?? ''}</td>
                      <td className="gt-gl-ln">{line.newNo ?? ''}</td>
                      <td className="gt-gl-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}</td>
                      <td className="gt-gl-code"><pre><DiffLineText line={line} /></pre></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <table className="gt-gl-table gt-gl-table-split">
              <colgroup>
                <col className="gt-gl-col-ln" />
                <col />
                <col className="gt-gl-col-ln" />
                <col />
              </colgroup>
              <tbody>
                {splitRows.map((row, index) => {
                  if (row.kind === 'gap') {
                    return (
                      <tr className="gt-gl-row-gap" key={`sg-${index}`}>
                        <td colSpan={4}>
                          <button
                            type="button"
                            className="gt-gl-gap-button"
                            disabled={!row.gap.expandable}
                            title={row.gap.expandable ? '点击展开或收起未修改内容' : '无法加载折叠内容'}
                            onClick={() => toggleGap(row.gap.id)}
                          >
                            {row.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            <span>
                              {row.expanded
                                ? `收起 ${row.gap.count} 行未修改内容`
                                : `展开 ${row.gap.count} 行未修改内容`}
                            </span>
                          </button>
                        </td>
                      </tr>
                    );
                  }
                  if (row.kind === 'hunk') {
                    return (
                      <tr
                        className={`gt-gl-row-hunk${row.gapId ? ' is-clickable' : ''}`}
                        key={`sh-${index}`}
                        title={row.gapId ? '点击展开或收起上方未修改内容' : undefined}
                        onClick={row.gapId ? () => toggleGap(row.gapId as string) : undefined}
                      >
                        <td colSpan={4}>{row.text}</td>
                      </tr>
                    );
                  }
                  const leftStrong = row.left?.wholeChanged ? ' is-strong' : '';
                  const rightStrong = row.right?.wholeChanged ? ' is-strong' : '';
                  return (
                    <tr className="gt-gl-split-row" key={`sc-${index}`}>
                      <td className={`gt-gl-ln ${row.left?.kind || 'empty'}${leftStrong}`}>{row.left?.oldNo ?? ''}</td>
                      <td className={`gt-gl-code ${row.left?.kind || 'empty'}${leftStrong}`}>
                        <pre>{row.left ? <DiffLineText line={row.left} /> : ' '}</pre>
                      </td>
                      <td className={`gt-gl-ln ${row.right?.kind || 'empty'}${rightStrong}`}>{row.right?.newNo ?? ''}</td>
                      <td className={`gt-gl-code ${row.right?.kind || 'empty'}${rightStrong}`}>
                        <pre>{row.right ? <DiffLineText line={row.right} /> : ' '}</pre>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
}
