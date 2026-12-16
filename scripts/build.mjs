/* global URL */

import { spawnSync } from 'node:child_process'
import { chmodSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

await rm(new URL('../dist/', import.meta.url), { recursive: true, force: true })
await mkdir(new URL('../dist/', import.meta.url), { recursive: true })

const common = {
  bundle: true,
  loader: { '.md': 'text' },
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  logLevel: 'info',
  // koffi 是带预编译二进制的 FFI 包，只能作为运行期依赖被解析，不能被打进 bundle。
  // 它是可选能力：POSIX 上永不加载（Windows 机制才会动态 import 它）。
  // playwright-core 在运行期按路径加载自己的 driver 与资源文件，打进 bundle 会失效。
  // @lydell/node-pty 是 Workbench 终端的原生 PTY（预编译二进制），同样只能在运行期解析。
  // undici（HTTP 工具走代理时才动态加载）是运行期依赖：不必在每个入口 bundle 里各打一份。
  external: ['koffi', 'playwright-core', '@lydell/node-pty', 'undici'],
  plugins: [inkDevtoolsStub()],
  banner: {
    js: "import { createRequire as __tnegaCreateRequire } from 'node:module'; const require = __tnegaCreateRequire(import.meta.url);",
  },
}

/**
 * Ink（TUI）只在 DEV=true 且装了 react-devtools-core 时才加载 `./devtools.js`；
 * 打包会把它的静态 import 提到顶层，所以换成空模块，发布产物不依赖调试工具。
 */
function inkDevtoolsStub() {
  return {
    name: 'ink-devtools-stub',
    setup(build) {
      build.onResolve({ filter: /^\.\/devtools\.js$/ }, args => (
        /[\\/]ink[\\/]build[\\/]/.test(args.importer) ? { path: 'ink-devtools', namespace: 'ink-devtools-stub' } : undefined
      ))
      build.onLoad({ filter: /.*/, namespace: 'ink-devtools-stub' }, () => ({ contents: '', loader: 'js' }))
    },
  }
}

/**
 * 每个包的物理目录：发布子路径名 → 仓库内路径。
 *
 * `packages/fs/` 是搜索缝三个角色的共同容器，所以这三个包不在 `packages/<name>`
 * 这一层。声明产物的重写（rewriteDeclarationImports）与库入口共用这张表。
 */
const packageDirs = {
  search: 'packages/fs/search-definition',
  'search-ripgrep': 'packages/fs/search-ripgrep',
  'tool-search': 'packages/fs/tool-search',
  'tool-fs': 'packages/fs/tool-fs',
  fs: 'packages/fs/fs',
  process: 'packages/process/process',
  'process-local': 'packages/process/process-local',
  'daemon-protocol': 'packages/daemon/protocol',
  daemon: 'packages/daemon/daemon',
  'fs-remote': 'packages/daemon/fs-remote',
  'process-remote': 'packages/daemon/process-remote',
  'fs-local': 'packages/fs/fs-local',
  'tool-shell': 'packages/shell/tool-shell',
  'tool-web-fetch': 'packages/web/tool-web-fetch',
  sandbox: 'packages/sandbox/sandbox',
  'sandbox-local': 'packages/sandbox/sandbox-local',
  'sandbox-network-proxy': 'packages/sandbox/sandbox-network-proxy',
  'tool-network-access': 'packages/sandbox/tool-network-access',
  'sandbox-windows-acl': 'packages/sandbox/sandbox-windows-acl',
  'sandbox-windows-mxc': 'packages/sandbox/sandbox-windows-mxc',
  'fs-sandbox': 'packages/sandbox/fs-sandbox',
  'execution-sandbox': 'packages/sandbox/execution-sandbox',
  'session-store': 'packages/session-store/session-store',
  'session-store-jsonl': 'packages/session-store/session-store-jsonl',
  blobs: 'packages/blobs/blobs',
  'blobs-local': 'packages/blobs/blobs-local',
  spill: 'packages/spill/spill',
  'spill-local': 'packages/spill/spill-local',
  'tool-spill': 'packages/spill/tool-spill',
  secrets: 'packages/secrets/secrets',
  'secrets-local': 'packages/secrets/secrets-local',
  'execution-secrets': 'packages/secrets/execution-secrets',
  'tool-secrets': 'packages/secrets/tool-secrets',
  memory: 'packages/memory/memory',
  'memory-local': 'packages/memory/memory-local',
  'tool-memory': 'packages/memory/tool-memory',
  'memory-dream': 'packages/memory/memory-dream',
  'memory-routes': 'packages/memory/memory-routes',
  'memory-blackboard': 'packages/memory/memory-blackboard',
  'memory-pg': 'packages/memory/memory-pg',
  subagent: 'packages/subagent/subagent',
  'subagent-local': 'packages/subagent/subagent-local',
  'tool-subagent': 'packages/subagent/tool-subagent',
  jobs: 'packages/jobs/jobs',
  'jobs-local': 'packages/jobs/jobs-local',
  'tool-jobs': 'packages/jobs/tool-jobs',
  // Project v2：每条缝的角色同样放在共同容器目录下。
  blackboard: 'packages/project/blackboard',
  'blackboard-local': 'packages/project/blackboard-local',
  'artifact-store': 'packages/project/artifact-store',
  'artifact-local': 'packages/project/artifact-local',
  project: 'packages/project/project',
  'project-local': 'packages/project/project-local',
  box: 'packages/project/box',
  'box-blackboard': 'packages/project/box-blackboard',
  thread: 'packages/project/thread',
  'thread-local': 'packages/project/thread-local',
  'project-loop': 'packages/loop/project-loop',
  'loop-guard': 'packages/loop/loop-guard',
  'request-retry': 'packages/loop/request-retry',
  'tool-box': 'packages/project/tool-box',
  'tool-thread': 'packages/project/tool-thread',
  'tool-blackboard': 'packages/project/tool-blackboard',
  // CLI 拆分后的包：分组目录必须在这里登记，声明产物的相对路径重写依赖它。
  'tool-web-search': 'packages/web/tool-web-search',
  'project-host': 'packages/project/host',
  'project-http': 'packages/project/http',
  'project-worktrees': 'packages/project/worktrees',
  'project-routines': 'packages/project/routines',
  'project-memory': 'packages/project/memory',
  // 能力域容器：库与其模型可见工具同域，和 fs/、jobs/ 的形状一致。
  office: 'packages/office/office',
  'tool-office': 'packages/office/tool-office',
  'ptc-runtime': 'packages/ptc/ptc-runtime',
  'ptc-runtime-quickjs': 'packages/ptc/ptc-runtime-quickjs',
  'tool-ptc': 'packages/ptc/tool-ptc',
  'user-questions': 'packages/questions/user-questions',
  'tool-question': 'packages/questions/tool-question',
  pulls: 'packages/github/pulls',
  'pulls-github': 'packages/github/pulls-github',
  'pulls-routes': 'packages/github/pulls-routes',
  'tool-pull-review': 'packages/github/tool-pull-review',
}

const packageDir = (name) => packageDirs[name] ?? `packages/${name}`

const libraryEntries = {
  jobs: `${packageDir('jobs')}/src/index.ts`,
  'jobs-local': `${packageDir('jobs-local')}/src/index.ts`,
  'tool-jobs': `${packageDir('tool-jobs')}/src/index.ts`,
  'ptc-runtime': `${packageDir('ptc-runtime')}/src/index.ts`,
  'ptc-runtime-quickjs': `${packageDir('ptc-runtime-quickjs')}/src/index.ts`,
  'tool-ptc': `${packageDir('tool-ptc')}/src/index.ts`,
  'user-questions': `${packageDir('user-questions')}/src/index.ts`,
  'tool-question': `${packageDir('tool-question')}/src/index.ts`,
  office: `${packageDir('office')}/src/index.ts`,
  'tool-office': `${packageDir('tool-office')}/src/index.ts`,
  'approval-review': 'packages/approval-review/src/index.ts',
  'approval-llm': 'packages/approval-llm/src/index.ts',
  'approval-jev': 'packages/approval-jev/src/index.ts',
  'approval-openai': 'packages/approval-openai/src/index.ts',
  'auto-approval': 'packages/auto-approval/src/index.ts',
  'run-summary': 'packages/run-summary/src/index.ts',
  'loop-guard': `${packageDir('loop-guard')}/src/index.ts`,
  agent: 'packages/agent/src/index.ts',
  'coding-agent': 'packages/coding-agent/src/index.ts',
  core: 'packages/core/src/index.ts',
  execution: 'packages/execution/src/index.ts',
  process: `${packageDir('process')}/src/index.ts`,
  'process-local': `${packageDir('process-local')}/src/index.ts`,
  'daemon-protocol': `${packageDir('daemon-protocol')}/src/index.ts`,
  daemon: `${packageDir('daemon')}/src/index.ts`,
  'fs-remote': `${packageDir('fs-remote')}/src/index.ts`,
  'process-remote': `${packageDir('process-remote')}/src/index.ts`,
  llm: 'packages/llm/src/index.ts',
  memory: `${packageDir('memory')}/src/index.ts`,
  'memory-local': `${packageDir('memory-local')}/src/index.ts`,
  blackboard: `${packageDir('blackboard')}/src/index.ts`,
  'blackboard-local': `${packageDir('blackboard-local')}/src/index.ts`,
  'artifact-store': `${packageDir('artifact-store')}/src/index.ts`,
  'artifact-local': `${packageDir('artifact-local')}/src/index.ts`,
  project: `${packageDir('project')}/src/index.ts`,
  'project-local': `${packageDir('project-local')}/src/index.ts`,
  box: `${packageDir('box')}/src/index.ts`,
  'box-blackboard': `${packageDir('box-blackboard')}/src/index.ts`,
  thread: `${packageDir('thread')}/src/index.ts`,
  'thread-local': `${packageDir('thread-local')}/src/index.ts`,
  'project-loop': `${packageDir('project-loop')}/src/index.ts`,
  'tool-box': `${packageDir('tool-box')}/src/index.ts`,
  'tool-thread': `${packageDir('tool-thread')}/src/index.ts`,
  'tool-blackboard': `${packageDir('tool-blackboard')}/src/index.ts`,
  subagent: `${packageDir('subagent')}/src/index.ts`,
  'subagent-local': `${packageDir('subagent-local')}/src/index.ts`,
  search: `${packageDir('search')}/src/index.ts`,
  'search-ripgrep': `${packageDir('search-ripgrep')}/src/index.ts`,
  session: 'packages/session/src/index.ts',
  'session-store': `${packageDir('session-store')}/src/index.ts`,
  'session-store-jsonl': `${packageDir('session-store-jsonl')}/src/index.ts`,
  blobs: `${packageDir('blobs')}/src/index.ts`,
  'blobs-local': `${packageDir('blobs-local')}/src/index.ts`,
  spill: `${packageDir('spill')}/src/index.ts`,
  'spill-local': `${packageDir('spill-local')}/src/index.ts`,
  secrets: `${packageDir('secrets')}/src/index.ts`,
  'secrets-local': `${packageDir('secrets-local')}/src/index.ts`,
  'execution-secrets': `${packageDir('execution-secrets')}/src/index.ts`,
  'tool-secrets': `${packageDir('tool-secrets')}/src/index.ts`,
  'tool-spill': `${packageDir('tool-spill')}/src/index.ts`,
  'tool-search': `${packageDir('tool-search')}/src/index.ts`,
  'tool-fs': `${packageDir('tool-fs')}/src/index.ts`,
  fs: `${packageDir('fs')}/src/index.ts`,
  'fs-local': `${packageDir('fs-local')}/src/index.ts`,
  'tool-shell': `${packageDir('tool-shell')}/src/index.ts`,
  'tool-web-fetch': `${packageDir('tool-web-fetch')}/src/index.ts`,
  'tool-memory': `${packageDir('tool-memory')}/src/index.ts`,
  'tool-subagent': `${packageDir('tool-subagent')}/src/index.ts`,
  tools: 'packages/tools/src/index.ts',
  sandbox: `${packageDir('sandbox')}/src/index.ts`,
  'sandbox-local': `${packageDir('sandbox-local')}/src/index.ts`,
  'sandbox-network-proxy': `${packageDir('sandbox-network-proxy')}/src/index.ts`,
  'sandbox-windows-acl': `${packageDir('sandbox-windows-acl')}/src/index.ts`,
  'sandbox-windows-acl-runner': `${packageDir('sandbox-windows-acl')}/src/runner.ts`,
  'sandbox-windows-acl-grant': `${packageDir('sandbox-windows-acl')}/src/grant-entry.ts`,
  'sandbox-windows-mxc': `${packageDir('sandbox-windows-mxc')}/src/index.ts`,
  'sandbox-windows-mxc-runner': `${packageDir('sandbox-windows-mxc')}/src/runner.ts`,
  'fs-sandbox': `${packageDir('fs-sandbox')}/src/index.ts`,
  'execution-sandbox': `${packageDir('execution-sandbox')}/src/index.ts`,
  'cli-runtime': 'packages/cli/src/index.ts',
  events: 'src/events.ts',
  services: 'src/services.ts',
}

await Promise.all([
  build({
    ...common,
    entryPoints: [`${packageDir('ptc-runtime-quickjs')}/src/worker.mjs`],
    outfile: 'dist/ptc-worker.js',
  }),
  build({
    ...common,
    entryPoints: ['packages/cli/src/bin.ts'],
    outfile: 'dist/bin.js',
  }),
  build({
    ...common,
    entryPoints: ['src/index.ts'],
    outfile: 'dist/index.js',
  }),
  ...Object.entries(libraryEntries).map(([name, entryPoint]) =>
    build({
      ...common,
      entryPoints: [entryPoint],
      outfile: `dist/${name}.js`,
    }),
  ),
])
// Keep the VM beside its bundled Worker; desktop ships this dist directory whole.
const piDirectory = await realpath(new URL(`../${packageDir('ptc-runtime-quickjs')}/node_modules/@earendil-works/pi-codemode/`, import.meta.url))
const piRequire = createRequire(join(piDirectory, 'package.json'))
await copyFile(piRequire.resolve('quickjs-wasi/quickjs.wasm'), new URL('../dist/quickjs.wasm', import.meta.url))
chmodSync(new URL('../dist/bin.js', import.meta.url), 0o755)

const webCwd = fileURLToPath(new URL('../apps/web/', import.meta.url))
const viteBin = fileURLToPath(
  new URL('../apps/web/node_modules/vite/bin/vite.js', import.meta.url),
)
const webBuild = spawnSync(
  process.execPath,
  [viteBin, 'build', '--outDir', '../../dist/web', '--emptyOutDir'],
  { cwd: webCwd, stdio: 'inherit' },
)
if (webBuild.status !== 0) {
  throw new Error(
    `vite build failed with status ${webBuild.status ?? 'unknown'}`,
  )
}

const tscPath = fileURLToPath(
  new URL('../node_modules/typescript/lib/tsc.js', import.meta.url),
)
const declarations = spawnSync(
  process.execPath,
  [tscPath, '-p', 'tsconfig.build.json'],
  { stdio: 'inherit' },
)
if (declarations.status !== 0) {
  throw new Error(
    `declaration build failed with status ${declarations.status ?? 'unknown'}`,
  )
}

await rewriteDeclarationImports()

async function rewriteDeclarationImports() {
  const root = fileURLToPath(new URL('../dist/types/', import.meta.url))
  const files = await collectTypeFiles(root)
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    const rewritten = text.replace(/['"]@tnega\/([^'"]+)['"]/g, (match, spec) => {
      const target = join(root, packageDir(spec), 'src/index.js')
      const path = relative(dirname(file), target).replaceAll('\\', '/')
      return JSON.stringify(path)
    })
    if (rewritten !== text) await writeFile(file, rewritten)
  }
}

async function collectTypeFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...await collectTypeFiles(path))
    } else if (entry.name.endsWith('.d.ts')) {
      files.push(path)
    }
  }
  return files
}
