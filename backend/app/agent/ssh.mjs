// Registered only during a tool turn. The server binds the target and policy.
export const name = 'toolbox-ssh';
export const inject = ['tools'];
export function apply(ctx) {
  ctx.tools.register({
    name: 'ssh_exec',
    description: '在用户选择的远程服务器运行一条 Shell 命令。解释用途与影响。不要重试被拒绝的操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command', 'purpose'],
      properties: { command: { type: 'string' }, purpose: { type: 'string' } },
    },
    timeoutMs: 390000,
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute(args, exec) {
      const response = await fetch(process.env.TOOLBOX_BRIDGE + '/ssh', {
        method: 'POST',
        signal: exec.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(args),
      });
      if (!response.ok) throw new Error('本轮 SSH 调用不可用');
      return response.text();
    },
  });
}
