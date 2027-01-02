import { useEffect, useState } from 'react';
import { apiGet } from '../../../frontend/src/api/client';
import { ConversationView, type AgentEntry } from '../../../frontend/src/shared/agent/ConversationView';

import manifest from '../manifest.json';
import './report.css';

type Report = { status: string; summary: string; findings: string[]; suggestions: string[] };
const reportPath = manifest.api.prefix + '/reports';
function ReportCard({ runId }: { runId: string }) {
  const [data, setData] = useState<Report>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    apiGet<Report>(reportPath + '/' + runId, controller.signal)
      .then(setData)
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [runId]);
  if (!data) return <span role="status">{error || '正在读取报告…'}</span>;
  return (
    <section className="demo-report">
      <header>
        <strong>检查报告</strong>
        <span>{data.status}</span>
      </header>
      <p>{data.summary}</p>
      {[
        { label: '检查发现', values: data.findings },
        { label: '处理建议', values: data.suggestions },
      ].map(
        ({ label, values }) =>
          values.length > 0 && (
            <div key={label}>
              <strong>{label}</strong>
              <ul>
                {values.map((text, i) => (
                  <li key={i}>{text}</li>
                ))}
              </ul>
            </div>
          ),
      )}
    </section>
  );
}
const policy = manifest.agentActions[0];
const entry: AgentEntry = {
  id: 'agent_demo',
  title: 'SSH · Agent 演示',
  path: '/api/tools/agent-demo/runs',
  modes: policy.conversationModes as AgentEntry['modes'],
  ssh: policy.ssh,
  structured: { path: reportPath, label: '结构化报告', Result: ReportCard },
  retention: policy.retention,
  presets: [
    { label: '磁盘用量', text: '运行 df -h，总结各分区占用情况，指出最需要关注的挂载点。' },
    { label: '系统负载', text: '运行 uptime，解释最近的负载趋势。' },
    { label: '日志大小', text: '运行 du -sh /var/log，分析日志目录大小，不要删除任何内容。' },
  ],
};

export default function AgentDemo() {
  return <ConversationView entry={entry} />;
}
