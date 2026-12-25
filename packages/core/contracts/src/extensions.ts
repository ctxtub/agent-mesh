/** Agent Card 声明的共享库扩展：URI 与描述是对外契约，声明顺序即 Card 中的顺序。 */
export const LIBRARY_EXTENSIONS = {
  skill: { uri: 'urn:agent-mesh:skill:v1', description: 'Node skill library with mesh.skill.read' },
  mcp: { uri: 'urn:agent-mesh:mcp:v1', description: 'Node MCP library with mesh.mcp.read' },
  settings: { uri: 'urn:agent-mesh:settings:v1', description: 'Shared global settings with mesh.settings.read' },
} as const
