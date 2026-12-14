// Run on the development PC. Only node-pty must be installed for the server's ABI.
import { build } from 'esbuild'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'

const dir = 'out/ssh'
const nodeGyp = resolve('node_modules/node-gyp/bin/node-gyp.js')

/** node-pty for the helper's system Node, not Electron. One binary per Linux CPU. */
async function buildLinuxPty(arch, extraEnv = {}) {
  const work = await mkdtemp(join(tmpdir(), 'pi-pty-'))
  try {
    await cp(resolve('node_modules/node-pty'), work, {
      recursive: true,
      filter: (src) => !src.includes(`${sep}build${sep}`) && !src.includes(`${sep}prebuilds${sep}`),
    })
    // node-gyp resolves node-addon-api from node_modules, which is hoisted in the app.
    await mkdir(join(work, 'node_modules'), { recursive: true })
    await symlink(resolve('node_modules/node-addon-api'), join(work, 'node_modules', 'node-addon-api'))
    execFileSync(process.execPath, [nodeGyp, 'rebuild', `--arch=${arch}`], {
      cwd: work, stdio: 'inherit', env: { ...process.env, ...extraEnv },
    })
    const built = join(work, 'build', 'Release', 'pty.node')
    if (arch === process.arch && !extraEnv.CC) {
      execFileSync(process.execPath, ['-e', `require(${JSON.stringify(work)})`], { stdio: 'inherit' })
    }
    const out = join(dir, 'prebuilds', `linux-${arch}`)
    await mkdir(out, { recursive: true })
    await cp(built, join(out, 'pty.node'))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

function crossCompiler(prefix) {
  return spawnSync(prefix, ['--version'], { stdio: 'ignore' }).status === 0 ? prefix : null
}

const ptyFiles = []
await mkdir(dir, { recursive: true })
if (process.platform === 'linux') {
  await buildLinuxPty(process.arch)
  ptyFiles.push(`prebuilds/linux-${process.arch}/pty.node`)
  const arm64cc = process.arch === 'arm64' ? null : crossCompiler('aarch64-linux-gnu-gcc')
  const arm64cxx = process.arch === 'arm64' ? null : crossCompiler('aarch64-linux-gnu-g++')
  if (process.arch !== 'arm64' && arm64cc && arm64cxx) {
    await buildLinuxPty('arm64', { CC: arm64cc, CXX: arm64cxx })
    ptyFiles.push('prebuilds/linux-arm64/pty.node')
  } else if (process.arch !== 'arm64') {
    console.warn('ssh helper: no aarch64 cross compiler; arm64 servers will need g++, make and python3')
  }
} else {
  console.warn('ssh helper: Linux node-pty prebuilds are compiled on Linux; other builds ask the server for a compiler')
}
const { version, packages } = JSON.parse(await readFile('package-lock.json', 'utf8'))
await build({
  entryPoints: ['src/main/ssh/server.ts'], outfile: `${dir}/server.cjs`,
  platform: 'node', target: 'node22', bundle: true, external: ['node-pty'],
  alias: { electron: resolve('src/main/ssh/host.ts') },
})
const manifest = {
  name: 'pi-desktop-ssh', private: true, version,
  dependencies: { 'node-pty': packages['node_modules/node-pty'].version },
}
await writeFile(`${dir}/package.json`, JSON.stringify(manifest))
const locked = { '': manifest }
for (const key of ['node_modules/node-pty', 'node_modules/node-addon-api']) locked[key] = packages[key]
await writeFile(`${dir}/package-lock.json`, JSON.stringify({ name: manifest.name, version, lockfileVersion: 3, packages: locked }))
const files = ['server.cjs', 'package.json', 'package-lock.json', ...ptyFiles]
await mkdir(`${dir}/resources`, { recursive: true })
for (const file of await readdir('resources')) {
  if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
  files.push(`resources/${file}`)
  await copyFile(`resources/${file}`, `${dir}/resources/${file}`)
}
for (const locale of await readdir('resources/locales')) {
  const folder = `resources/locales/${locale}`
  await mkdir(`${dir}/${folder}`, { recursive: true })
  files.push(`${folder}/translation.json`)
  await copyFile(`${folder}/translation.json`, `${dir}/${folder}/translation.json`)
}
// The client compares this with the server's copy, so a helper from another build is updated before it connects.
const hash = createHash('sha256')
for (const file of files) hash.update(`${file}\0`).update(await readFile(`${dir}/${file}`)).update('\0')
await writeFile(`${dir}/build-id`, hash.digest('hex').slice(0, 32))
files.push('build-id')
execFileSync('tar', ['-czf', 'helper.tar.gz', ...files], { cwd: dir })
