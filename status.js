const LIMITATION = 'Root tool visibility does not verify session access, connection, authentication, knowledge-base access, or freshness.';
const UNKNOWN_LIMITATION = 'Tool registry unavailable; connection and credentials not checked.';

function recommend(state, ready) {
  if (state === 'unknown') return '工具注册表不可用，无法判断当前是否已配置 IMA 连接。请在 DSH「插件 → IMA 连接」页面确认。';
  if (ready) return `IMA 知识库工具已就绪（${ready}）。直接使用 mcp__${ready}__ask_knowledge_base 检索；不要在插件页面再新建第二条 IMA 连接。`;
  return '当前会话看不到 IMA 知识库工具。请在 DSH「插件 → IMA 连接」页面查看或新建连接后重试；通过连接器市场添加的 IMA 连接不会出现在该页面列表中。';
}

export function getImaToolStatus(tools, scope) {
  const names = ['list_knowledge_bases_full', 'ask_knowledge_base'];
  if (!tools || typeof tools.get !== 'function') return { state: 'unknown', available: [], limitation: UNKNOWN_LIMITATION, recommendation: recommend('unknown') };
  try {
    const connections = ['ima', 'ima-plugin'].map(server => {
      const available = names.map(name => `mcp__${server}__${name}`).filter(name => Boolean(tools.get(name, scope)));
      return { server, state: available.length === names.length ? 'tools-visible' : 'tools-missing', available };
    });
    const available = connections.flatMap(connection => connection.available);
    const ready = connections.find(connection => connection.state === 'tools-visible')?.server;
    const state = ready ? 'tools-visible' : 'tools-missing';
    const bridgeVisible=ready==='ima-plugin'?Boolean(tools.get('mcp__ima-plugin__get_bridge_status',scope)):null;
    return { state, available, connections, ready: ready ?? null, bridge_visible:bridgeVisible, limitation: LIMITATION, recommendation: recommend(state, ready)+(bridgeVisible===false?'；IMA 桥接为旧进程，请在 DSH 连接器中单独关闭并重新启用 ima-plugin 后再查询。':'') };
  } catch {
    return { state: 'unknown', available: [], limitation: 'Tool visibility could not be checked; connection and credentials not checked.', recommendation: recommend('unknown') };
  }
}
