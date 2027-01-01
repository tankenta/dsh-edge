/** The two kinds of subagent: research, which reads the web and sees nothing private, and analysis, which sees the user's situation. */
import type { Agent } from '@deepseek-ai/dsh-agent'

/** Whether an agent was started by another agent rather than by the user. */
export function isSubagent(agent: Agent): boolean { return agent.session.header.origin === 'subagent' }

/** A child is an analysis subagent only if this table says so; anything else is a research subagent, which sees nothing private. */
export class SubagentRoles {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS analysis_subagents (child TEXT PRIMARY KEY) WITHOUT ROWID')
  }

  addAnalysis(child: string): void { this.storage.sql.exec('INSERT INTO analysis_subagents VALUES (?)', child) }
  isAnalysis(agent: Agent): boolean {
    return isSubagent(agent) && this.storage.sql.exec('SELECT 1 FROM analysis_subagents WHERE child = ?', agent.id).toArray().length > 0
  }
  isResearch(agent: Agent): boolean { return isSubagent(agent) && !this.isAnalysis(agent) }
}
