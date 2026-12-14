// An MCP server that lets an AI agent act as a customer on an effectors market.

export { Agent, AgentError, type AgentOptions, type AgentWallet, type TaskReport, type TaskSummary } from './agent.js';
export { AgentState, type OwnTask } from './state.js';
export { createMcpServer } from './tools.js';
export { openWallet } from './wallet.js';
