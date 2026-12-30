import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, ScrollText } from 'lucide-react';

import { apiGet } from '../../../frontend/src/api/client';
import type { LogItem } from './types';
import { API, errorMessage, formatDate } from './utils';
import { EmptyBlock, Spinner } from './ui';

export function LogsTab({ repoId }: { repoId: string }) {
  const [items, setItems] = useState<LogItem[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    apiGet<{ items: LogItem[]; hasMore: boolean }>(`${API}/repositories/${repoId}/logs?page=${page}&pageSize=30`)
      .then((result) => {
        if (cancelled) return;
        setItems(result.items);
        setHasMore(result.hasMore);
      })
      .catch((exc) => {
        if (!cancelled) setError(errorMessage(exc));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoId, page, tick]);

  return (
    <section className="gt-panel">
      <header className="gt-panel-head">
        <div><h2>操作记录</h2><p>记录本仓库在平台侧的操作审计（摘要已脱敏）。</p></div>
        <div className="gt-row-actions">
          <button className="gt-icon-btn" type="button" aria-label="上一页" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
            <ChevronLeft size={16} />
          </button>
          <button className="gt-icon-btn" type="button" aria-label="下一页" disabled={!hasMore} onClick={() => setPage((value) => value + 1)}>
            <ChevronRight size={16} />
          </button>
          <button className="gt-btn gt-btn-secondary gt-btn-sm" type="button" onClick={() => setTick((value) => value + 1)}>
            <RefreshCw size={13} />刷新
          </button>
        </div>
      </header>
      {loading ? (
        <Spinner label="正在加载操作记录…" />
      ) : error ? (
        <div className="gt-alert error" role="alert">{error}</div>
      ) : items.length === 0 ? (
        <EmptyBlock icon={<ScrollText size={26} />} title="暂无操作记录" description="执行仓库操作后，审计记录会显示在这里。" />
      ) : (
        <div className="gt-table-wrap">
          <table className="gt-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作</th>
                <th>结果</th>
                <th>摘要</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <td className="gt-cell-nowrap">{formatDate(item.startedAt)}</td>
                  <td><code>{item.operation}</code></td>
                  <td>
                    <span className={`gt-badge ${item.status === 'success' ? 'gt-badge-success' : 'gt-badge-error'}`}>
                      {item.status === 'success' ? '成功' : '失败'}
                    </span>
                  </td>
                  <td className="gt-cell-wrap">{item.summary || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
