import { describe, expect, it, vi } from 'vitest'
import type { EdgeVfs } from '../src/edge-filesystem.ts'
import { EdgeFileSystem } from '../src/edge-filesystem.ts'
import { confineVfs, subagentFolder } from '../src/edge-subagent-scope.ts'

const FOLDER = subagentFolder('child')

function files(links: string[] = []) {
  return {
    readFile: vi.fn(async (path: string) => path),
    writeFile: vi.fn(async () => {}),
    lstat: vi.fn(async (path: string) => ({ isSymbolicLink: links.includes(path) })),
  }
}

describe('subagent files', () => {
  it('leaves the subagent folder for work started on behalf of the main agent', async () => {
    const edge = Object.create(EdgeFileSystem.prototype) as EdgeFileSystem
    const vfs = files() as unknown as EdgeVfs
    const confine = (inner: EdgeVfs, folder: string): EdgeVfs => confineVfs(inner, folder)
    await edge.runInScope(vfs, '/workspace', async () => {
      await edge.runConfined(FOLDER, confine, async () => edge.runConfined(FOLDER, confine, async () => {
        expect(edge.searchScope().cwd).toBe(FOLDER)
        // The started work outlives the call that started it.
        const turn = edge.runUnconfined(async () => { await Promise.resolve(); return edge.searchScope() })
        expect(await turn).toMatchObject({ vfs, cwd: '/workspace' })
        expect(edge.searchScope().cwd).toBe(FOLDER)
      }))
      expect(edge.runUnconfined(() => edge.searchScope().cwd)).toBe('/workspace')
    })
  })

  it('keeps a research subagent inside its folder', async () => {
    const vfs = files()
    const confined = confineVfs(vfs as unknown as EdgeVfs, FOLDER)
    await expect(confined.readFile(`${FOLDER}/a/../notes.md`, 'utf8')).resolves.toBe(`${FOLDER}/notes.md`)
    for (const path of ['/workspace/plan.md', `${FOLDER}/../other/notes.md`, `${FOLDER}-2/notes.md`, '/etc/passwd']) {
      await expect(confined.readFile(path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(confined.writeFile(path, 'x')).rejects.toMatchObject({ code: 'ENOENT' })
    }
    expect(vfs.writeFile).not.toHaveBeenCalled()
  })

  it('lets an analysis subagent read the workspace but write only in its folder', async () => {
    const confined = confineVfs(files() as unknown as EdgeVfs, FOLDER, '/workspace')
    await expect(confined.readFile('/workspace/plan.md', 'utf8')).resolves.toBe('/workspace/plan.md')
    await expect(confined.writeFile('/workspace/plan.md', 'x')).rejects.toMatchObject({ code: 'EACCES' })
    await expect(confined.writeFile(`${FOLDER}/draft.md`, 'x')).resolves.toBeUndefined()
    await expect(confined.readFile('/.dsh/secret', 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not follow a symbolic link out of the folder', async () => {
    const confined = confineVfs(files([`${FOLDER}/link`]) as unknown as EdgeVfs, FOLDER)
    await expect(confined.readFile(`${FOLDER}/link/plan.md`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
