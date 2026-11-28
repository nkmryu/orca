import type { Page } from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import { expect } from '@stablyai/playwright-test'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv,
  GOLDEN_STUB_READY_MARKER,
  launchGoldenStubAgentFromNewTab
} from './golden-stub-agent'
import {
  getFirstWslDistro,
  removeWslGoldenStubAgent,
  stageWslGoldenStubAgent,
  useWslRuntimeForActiveProject
} from '../remote/wsl-hosts/wsl-golden-stub-agent'
import {
  ensureTerminalVisible,
  waitForActiveWorktree,
  waitForSessionReady
} from '../desktop/renderer-probes/store'
import '../terminal/input/terminal'
import { getTerminalContent } from '../terminal/layout/terminal-pane-identity'
import type { BuiltInWindowsTerminalShell } from '../../../src/shared/shell/launch/windows-terminal-shell'
import { execFileSync } from 'node:child_process'
import { RuntimeClient } from '../../../src/cli/runtime/client'
import { buildWslExecArgs } from '../../../src/shared/shell/wsl/wsl-login-shell-command'

// Covers the Windows-only tab-bar launch path that the default-shell test misses.

test.use({ launchEnv: getGoldenStubAgentLaunchEnv() })

const WINDOWS_SHELLS: readonly BuiltInWindowsTerminalShell[] = [
  'powershell.exe',
  'cmd.exe',
  'git-bash'
]

async function openWorkspaceTerminal(page: Page): Promise<void> {
  await waitForSessionReady(page)
  await waitForActiveWorktree(page)
  await ensureTerminalVisible(page)
}

// Suite-level skipping avoids launching Electron for each unsupported case.
test.describe('Windows runtimes', () => {
  test.skip(process.platform !== 'win32', 'Windows agent launch matrix is Windows-only')

  for (const shell of WINDOWS_SHELLS) {
    test(`tab-bar + menu launches an agent under ${shell} @tab-bar-agent-launch-golden`, async ({
      orcaPage
    }) => {
      await openWorkspaceTerminal(orcaPage)
      // Each shell family requires different launch-command quoting.
      await configureGoldenStubAgent(orcaPage, { agent: 'codex', windowsShell: shell })
      await launchGoldenStubAgentFromNewTab(orcaPage)

      expect(await getTerminalContent(orcaPage)).toContain(GOLDEN_STUB_READY_MARKER)
    })
  }

  // SCRATCH PROBE (never merged): phone upload publish into a \\wsl.localhost folder.
  test('phone upload lands in a WSL folder @tab-bar-agent-launch-golden', async ({
    orcaPage,
    electronApp
  }) => {
    await openWorkspaceTerminal(orcaPage)
    const distro = await getFirstWslDistro(orcaPage)
    test.skip(!distro, 'No WSL distro is available on this Windows host')
    const guest = (script: string): string =>
      execFileSync('wsl.exe', buildWslExecArgs(distro!, ['sh', '-c', script]), {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true
      })
    const guestDir = guest('mktemp -d /tmp/orca-upload-probe.XXXXXX').trim()
    const uncDir = `\\\\wsl.localhost\\${distro}${guestDir.replace(/\//g, '\\')}`
    console.log(`[wsl-upload-probe] distro=${distro} guestDir=${guestDir} unc=${uncDir}`)
    const userData = await electronApp.evaluate(({ app }) => app.getPath('userData'))
    const client = new RuntimeClient(userData, 60_000)
    const call = async <T>(method: string, params: unknown): Promise<T> =>
      (await client.call<T>(method, params)).result
    try {
      const added = await call<{ repo: { id: string } }>('repo.add', {
        path: uncDir,
        kind: 'folder'
      })
      const listed = await call<{ worktrees: { id: string; repoId: string }[] }>(
        'worktree.list',
        {}
      )
      const wt = listed.worktrees.find((w) => w.repoId === added.repo.id)!.id
      const upload = async (name: string, text: string, beforeCommit?: () => void) => {
        const bytes = Buffer.from(text)
        const { saveId } = await call<{ saveId: string }>('files.uploadBegin', {
          worktree: `id:${wt}`,
          relativePath: name,
          totalBytes: bytes.length
        })
        await call('files.saveChunk', {
          saveId,
          offset: 0,
          contentBase64: bytes.toString('base64')
        })
        beforeCommit?.()
        return { saveId, commit: () => call('files.uploadCommit', { saveId }) }
      }
      // A new name lands whole.
      const body = 'phone upload over the WSL share\n'.repeat(1000)
      await (await upload('fresh.txt', body)).commit()
      const landed = guest(`cat "${guestDir}/fresh.txt"`)
      console.log(`[wsl-upload-probe] fresh.txt bytes=${landed.length} expected=${body.length}`)
      expect(landed).toBe(body)
      // A name taken after begin is refused at commit and keeps the other program's bytes.
      const racing = await upload('race.txt', 'ours\n', () =>
        guest(`printf theirs > "${guestDir}/race.txt"`)
      )
      const refused = await racing.commit().then(
        () => 'committed',
        (error: unknown) => String(error instanceof Error ? error.message : error)
      )
      console.log(`[wsl-upload-probe] race commit -> ${refused}`)
      expect(refused).toContain('already exists')
      expect(guest(`cat "${guestDir}/race.txt"`)).toBe('theirs')
      // An aborted upload leaves nothing.
      const aborted = await upload('aborted.txt', 'never\n')
      await call('files.saveAbort', { saveId: aborted.saveId })
      const listing = guest(`ls -A "${guestDir}"`).trim().split('\n').sort()
      console.log(`[wsl-upload-probe] listing=${JSON.stringify(listing)}`)
      expect(listing).toEqual(['fresh.txt', 'race.txt'])
    } finally {
      guest(`rm -rf "${guestDir}"`)
    }
  })

  test('tab-bar + menu launches an agent inside WSL @tab-bar-agent-launch-golden', async ({
    orcaPage
  }) => {
    await openWorkspaceTerminal(orcaPage)

    const distro = await getFirstWslDistro(orcaPage)
    test.skip(!distro, 'No WSL distro is available on this Windows host')
    const stage = stageWslGoldenStubAgent(distro!)
    test.skip(!stage, 'WSL distro would not accept the staged stub agent')

    try {
      // WSL must retarget both agent detection and the PTY.
      await useWslRuntimeForActiveProject(orcaPage, distro!)
      await configureGoldenStubAgent(orcaPage, { agent: 'codex' })
      await launchGoldenStubAgentFromNewTab(orcaPage)

      // The distro-only marker proves the agent ran in WSL.
      expect(await getTerminalContent(orcaPage)).toContain(GOLDEN_STUB_READY_MARKER)
    } finally {
      removeWslGoldenStubAgent(distro!, stage!)
    }
  })
})
