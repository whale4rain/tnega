// Build tnega-daemon with the Go toolchain.
//
//   node scripts/build.mjs                    this machine -> bin/tnega-daemon
//   node scripts/build.mjs --all              linux/darwin/windows x amd64/arm64 -> bin/tnega-daemon-<os>-<arch>
//   node scripts/build.mjs --out <file>       this machine, to <file>
//
// The version stamped in is the root package's, so `tnega-daemon --version`
// matches the release it came with.
/* global console */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const root = resolve(here, '../../..')
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')

function build(out, env = {}) {
  execFileSync('go', ['build', '-trimpath', '-ldflags', `-s -w -X main.version=${version}`, '-o', out, './cmd/tnega-daemon'], {
    cwd: here,
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', ...env },
  })
  console.log(`built ${out}`)
}

if (args.includes('--all')) {
  for (const goos of ['linux', 'darwin', 'windows']) {
    for (const goarch of ['amd64', 'arm64']) {
      build(join(here, 'bin', `tnega-daemon-${goos}-${goarch}${goos === 'windows' ? '.exe' : ''}`), { GOOS: goos, GOARCH: goarch })
    }
  }
} else {
  build(outIndex >= 0 ? resolve(args[outIndex + 1]) : join(here, 'bin', process.platform === 'win32' ? 'tnega-daemon.exe' : 'tnega-daemon'))
}
