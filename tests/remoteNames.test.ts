import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseRemoteNames, readRemoteNames, splitRemoteRef } from '../src/core/remoteNames'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gittools-remotenames-'))
  dirs.push(dir)
  return dir
}

const names = (text: string) => [...parseRemoteNames(text)]
const section = (name: string) => `[remote "${name}"]\n\turl = x\n`

describe('parseRemoteNames', () => {
  it('lê os nomes das seções remote, com barra inclusive, e ignora as outras', () => {
    const config = `[core]\n\tbare = false\n${section('origin')}[branch "main"]\n\tremote = origin\n${section('my/remote')}`
    expect(names(config)).toEqual(['origin', 'my/remote'])
    expect(names('')).toEqual([])
  })

  it('não diferencia maiúsculas na seção, preserva as do nome e aceita espaços e CRLF', () => {
    expect(names('  [ Remote   "Meu" ]  \r\n\turl = x\r\n[REMOTE\t"b"] url = y\r\n')).toEqual(['Meu', 'b'])
  })

  it('desfaz os escapes de aspas e de barra invertida', () => {
    expect(names('[remote "a\\"b\\\\c"]\n')).toEqual(['a"b\\c'])
  })

  it('não toma por seção o que está em comentário, em valor ou mal formado', () => {
    const config = '# [remote "a"]\n; [remote "b"]\n\turl = [remote "c"]\n[remote "d\n"]\n[remote e]\n[remotex "f"]\n'
    expect(names(config)).toEqual([])
    // Entrada hostil: aspas que nunca fecham, com muitos escapes e espaços.
    expect(names(`[remote "${'\\'.repeat(100_000)}\n${' '.repeat(100_000)}[`)).toEqual([])
  })
})

describe('splitRemoteRef', () => {
  const split = (short: string, ...remotes: string[]) => splitRemoteRef(short, new Set(remotes))

  it('corta no maior prefixo que é um remoto', () => {
    expect(split('my/remote/feature/x', 'my/remote')).toEqual({ remote: 'my/remote', branch: 'feature/x' })
    expect(split('my/remote/main', 'my', 'my/remote')).toEqual({ remote: 'my/remote', branch: 'main' })
    expect(split('my/other/main', 'my', 'my/remote')).toEqual({ remote: 'my', branch: 'other/main' })
  })

  it('sem remoto conhecido, corta na primeira barra', () => {
    expect(split('origin/feature/x')).toEqual({ remote: 'origin', branch: 'feature/x' })
    // O prefixo tem de terminar numa barra: `my/rem` não é o remoto de `my/remote/x`.
    expect(split('my/remote/x', 'my/rem')).toEqual({ remote: 'my', branch: 'remote/x' })
    // O nome inteiro igual a um remoto não deixa branch: vale o corte na primeira barra.
    expect(split('my/remote', 'my/remote')).toEqual({ remote: 'my', branch: 'remote' })
  })

  it('sem barra, com barra na posição 0 ou sem resto: null', () => {
    for (const short of ['', 'origin', '/x', 'origin/']) expect(split(short), short).toBeNull()
    expect(split('my/remote/', 'my/remote')).toBeNull()
  })
})

describe('readRemoteNames', () => {
  it('lê o config da pasta .git', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'config'), section('my/remote'))
    expect([...(await readRemoteNames(dir))]).toEqual(['my/remote'])
  })

  it('num worktree, segue o commondir até o config comum', async () => {
    const common = tempDir()
    const worktree = join(common, 'worktrees', 'w')
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(common, 'config'), section('my/remote'))
    writeFileSync(join(worktree, 'commondir'), '../..\n')
    expect([...(await readRemoteNames(worktree))]).toEqual(['my/remote'])
  })

  it('sem config, com config que é pasta ou acima de 1 MiB: lista vazia', async () => {
    const missing = tempDir()
    expect((await readRemoteNames(missing)).size).toBe(0)
    mkdirSync(join(missing, 'config'))
    expect((await readRemoteNames(missing)).size).toBe(0)
    const huge = tempDir()
    const head = section('origin')
    writeFileSync(join(huge, 'config'), head + '#'.repeat(1024 * 1024 - head.length))
    expect((await readRemoteNames(huge)).size).toBe(1)
    writeFileSync(join(huge, 'config'), head + '#'.repeat(1024 * 1024 - head.length + 1))
    expect((await readRemoteNames(huge)).size).toBe(0)
  })
})
