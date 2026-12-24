import { join } from 'node:path';
import type { HostPathsConfig, HostSetupInstaller } from './contracts.js';
import { planManagedFile, planSkillCopy, planSkillRemoval } from './skill-sync.js';

const LOGO = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
  <rect x="15" y="15" width="98" height="98" rx="23" fill="#10213b" stroke="#66f3da" stroke-width="4"/>
  <path d="M40 46v13h48V46M64 40v39" fill="none" stroke="#66f3da" stroke-width="6" stroke-linejoin="round"/>
  <g fill="#fff">
    <circle cx="40" cy="41" r="8"/><circle cx="64" cy="41" r="8"/><circle cx="88" cy="41" r="8"/>
  </g>
  <path d="M35 74v16h58V74" fill="none" stroke="#fff" stroke-width="8" stroke-linejoin="round"/>
</svg>
`;

const README = `# Subagent Dock (\`sadock\`)

多引擎高可靠子代理编排器（Antigravity + OpenAI Codex + DeepSeek Harness）：提供 6 个正交 MCP 工具、服务端 CAS 容错与熔断状态机，以及原生 \`ui://\` 侧边栏双语实时看板。

- **6 个核心工具**：\`sadock_list_models\`、\`sadock_validate\`、\`sadock_dispatch\`、\`sadock_wait\`、\`sadock_detail\`、\`sadock_dashboard\`
- **可视化监控与安全配置**：在 Antigravity 侧边栏（\`+\` -> **Subagent Dock**）或全局导航中随时查看 12 槽位实时状态、R/A/B 续跑轨迹、渠道熔断器与零 YAML 可视化设置。

---

Multi-engine subagent orchestrator for Antigravity, OpenAI Codex, and DeepSeek Harness — 6 orthogonal MCP tools, a server-side CAS resilience & circuit-breaker brain, and a native \`ui://\` bilingual dashboard in the Antigravity sidebar.
`;

function pluginPaths(paths: HostPathsConfig) {
  const dir = join(paths.agyConfigDir, 'plugins', 'subagent-dock');
  return {
    dir,
    manifest: join(dir, 'plugin.json'),
    mcp: join(dir, 'mcp_config.json'),
    logo: join(dir, 'assets', 'logo.svg'),
    readme: join(dir, 'README.md'),
    skill: join(dir, 'skills', 'subagent-dock', 'SKILL.md'),
  };
}

export function createAgyInstaller(): HostSetupInstaller {
  return {
    host: 'agy',
    async planInstall(paths, options) {
      const files = pluginPaths(paths);
      if (options?.syncOnly === true) {
        return [await planSkillCopy('agy', paths.skillSourcePath, files.skill, paths.version)];
      }
      const manifest = {
        name: 'subagent-dock',
        displayName: 'Subagent Dock',
        version: paths.version,
        description:
          '多引擎子代理高可靠编排中枢（6 个正交 MCP 工具、服务端 CAS 容错熔断大脑与原生侧边栏双语看板） / Resilient multi-engine subagent orchestrator with 6 MCP tools, server-side circuit breakers, and a native bilingual sidebar dashboard.',
        logo: 'assets/logo.svg',
        suggestedPrompts: [
          '探测当前可用的 Codex 与 DSH 子代理模型、只读沙箱等级与熔断状态',
          '按互斥写集拆解并行子任务并在确认模型选型后通过 sadock 派发',
          '打开 Subagent Dock 侧边栏看板查看实时并发槽位与任务日志',
        ],
      };
      const mcp = {
        mcpServers: {
          'subagent-dock': {
            command: paths.nodeExecPath,
            args: [paths.cliEntryPath, 'mcp', '--host=agy'],
          },
        },
      };

      // Sync also repairs missing or stale assets, even with both JSON files present.
      return Promise.all([
        planManagedFile('agy', files.manifest, JSON.stringify(manifest, null, 2) + '\n'),
        planManagedFile('agy', files.mcp, JSON.stringify(mcp, null, 2) + '\n'),
        planManagedFile('agy', files.logo, LOGO),
        planManagedFile('agy', files.readme, README),
        planSkillCopy('agy', paths.skillSourcePath, files.skill, paths.version),
      ]);
    },
    async planUninstall(paths) {
      const files = pluginPaths(paths);
      return Promise.all([
        planManagedFile('agy', files.manifest, null, files.dir),
        planManagedFile('agy', files.mcp, null, files.dir),
        planManagedFile('agy', files.logo, null, files.dir),
        planManagedFile('agy', files.readme, null, files.dir),
        planSkillRemoval('agy', files.skill, files.dir),
      ]);
    },
  };
}

export const agyInstaller: HostSetupInstaller = createAgyInstaller();
