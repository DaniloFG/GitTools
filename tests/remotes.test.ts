// Remoto com barra no nome (`my/remote`, #299): o git aceita, e cada operação de remoto tem de aceitar também. Os
// nomes que continuam recusados são conferidos em todos os métodos, com o config do repositório intacto.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { onGitCommand, runGit } from '../src/core/exec'
import { t as translate } from '../src/shared/i18n'
import { createRepo } from './helpers'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function bareRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'gittools-remotes-'))
  dirs.push(dir)
  await runGit(dir, ['init', '-q', '--bare', '-b', 'main'])
  const refs = async () => (await runGit(dir, ['for-each-ref', '--format=%(refname) %(objectname)'])).stdout.split('\n').filter(Boolean)
  return { dir, refs }
}

/** Repositório com um commit e o remoto `my/remote` (bare de verdade), criado direto pelo git. */
async function withSlashRemote() {
  const t = await createRepo()
  const sha = await t.commit('primeiro', { 'a.txt': 'a\n' })
  const bare = await bareRepo()
  await t.git('remote', 'add', 'my/remote', bare.dir)
  const config = async (key: string) => (await runGit(t.dir, ['config', '--get-all', key], { okExitCodes: [0, 1] })).stdout.split('\n').filter(Boolean)
  const tracking = async () => (await t.git('for-each-ref', '--format=%(refname)', 'refs/remotes')).split('\n').filter(Boolean)
  const names = async () => (await t.repo.remotes()).map((r) => r.name)
  return { ...t, sha, bare, config, tracking, names }
}

describe('remoto com barra no nome', () => {
  it('push da atual chega ao bare certo e define o upstream', async () => {
    const t = await withSlashRemote()
    await t.repo.push('my/remote')
    expect(await t.bare.refs()).toEqual([`refs/heads/main ${t.sha}`])
    expect((await t.repo.status()).upstream).toBe('my/remote/main')
  })

  it('push de outra branch chega ao bare certo e define o upstream', async () => {
    const t = await withSlashRemote()
    const other = await bareRepo()
    await t.git('remote', 'add', 'origin', other.dir)
    await t.git('branch', 'feature')
    await t.repo.push('my/remote', { branch: 'feature' })
    expect(await t.bare.refs()).toEqual([`refs/heads/feature ${t.sha}`])
    expect(await other.refs()).toEqual([])
    expect((await t.repo.branches()).find((b) => b.name === 'feature')?.upstream).toBe('my/remote/feature')
    expect((await t.repo.status()).branch).toBe('main')
  })

  it('remotes() lista o nome inteiro e setRemoteUrl troca a URL', async () => {
    const t = await withSlashRemote()
    const next = await bareRepo()
    expect(await t.names()).toEqual(['my/remote'])
    await t.repo.setRemoteUrl('my/remote', next.dir)
    expect(await t.config('remote.my/remote.url')).toEqual([next.dir])
  })

  it('acrescenta e tira URL de envio', async () => {
    const t = await withSlashRemote()
    const extra = await bareRepo()
    await t.repo.addRemoteUrl('my/remote', extra.dir)
    expect(await t.config('remote.my/remote.pushurl')).toEqual([t.bare.dir, extra.dir])
    expect((await t.repo.remotes())[0]).toMatchObject({ name: 'my/remote', customPush: true })
    await t.repo.removeRemoteUrl('my/remote', extra.dir)
    expect(await t.config('remote.my/remote.pushurl')).toEqual([t.bare.dir])
  })

  it('renomeia de e para nome com barra, movendo as refs de rastreamento', async () => {
    const t = await withSlashRemote()
    await t.git('push', '-q', 'my/remote', 'main')
    expect(await t.tracking()).toEqual(['refs/remotes/my/remote/main'])

    await t.repo.renameRemote('my/remote', 'simples')
    expect(await t.names()).toEqual(['simples'])
    expect(await t.tracking()).toEqual(['refs/remotes/simples/main'])

    await t.repo.renameRemote('simples', 'outro/nome')
    expect(await t.names()).toEqual(['outro/nome'])
    expect(await t.tracking()).toEqual(['refs/remotes/outro/nome/main'])

    await t.repo.renameRemote('outro/nome', 'my/remote')
    expect(await t.names()).toEqual(['my/remote'])
    expect(await t.tracking()).toEqual(['refs/remotes/my/remote/main'])
  })

  it('removeRemote tira o remoto e as refs dele', async () => {
    const t = await withSlashRemote()
    await t.git('push', '-q', 'my/remote', 'main')
    await t.repo.removeRemote('my/remote')
    expect(await t.names()).toEqual([])
    expect(await t.tracking()).toEqual([])
  })

  it('addRemote cria o remoto e devolve o nome inteiro', async () => {
    const t = await withSlashRemote()
    const second = await bareRepo()
    expect(await t.repo.addRemote('a/b.c/d-e_f', second.dir, true)).toBe('a/b.c/d-e_f')
    expect(await t.names()).toEqual(['a/b.c/d-e_f', 'my/remote'])
    expect(await t.config('remote.a/b.c/d-e_f.url')).toEqual([second.dir])
  })
})

/** Comandos que terminaram enquanto `action` rodava, como o Git Log do app e o roteiro e2e os recebem. */
async function finished<T>(action: () => Promise<T>) {
  const commands: { args: string; exitCode: number; failed: boolean }[] = []
  const stop = onGitCommand((entry) => {
    if (entry.exitCode !== undefined) commands.push({ args: entry.args.join(' '), exitCode: entry.exitCode, failed: !!entry.failed })
  })
  try {
    return { result: await action(), commands }
  } finally {
    stop()
  }
}

describe('remotes() sem URL de envio própria', () => {
  it('não é erro: todo comando sai com 0 e a resposta é a mesma', async () => {
    const t = await withSlashRemote()
    const url = t.bare.dir
    const { result, commands } = await finished(() => t.repo.remotes())
    expect(result).toEqual([{ name: 'my/remote', fetchUrl: url, pushUrl: url, pushUrls: [url], customPush: false }])
    expect(commands).toHaveLength(2)
    expect(commands.filter((c) => c.failed || c.exitCode !== 0)).toEqual([])
  })

  it('com um remoto que tem URL de envio e outro que não tem, só o primeiro é `customPush`', async () => {
    const t = await withSlashRemote()
    await t.git('remote', 'add', 'origin', t.bare.dir)
    await t.git('config', 'remote.origin.pushurl', t.bare.dir)
    const { result, commands } = await finished(() => t.repo.remotes())
    expect(result.map((r) => [r.name, r.customPush])).toEqual([
      ['my/remote', false],
      ['origin', true]
    ])
    expect(commands.filter((c) => c.failed || c.exitCode !== 0)).toEqual([])
  })

  it('sem remoto nenhum, a lista sai vazia e nada é marcado como falha', async () => {
    const t = await createRepo()
    const { result, commands } = await finished(() => t.repo.remotes())
    expect(result).toEqual([])
    expect(commands.filter((c) => c.failed)).toEqual([])
  })
})

describe('nomes de remoto recusados', () => {
  const REFUSED = [
    '/a',
    'a/',
    'a//b',
    'a/-b',
    '-a/b',
    'a/.b',
    '.a/b',
    'a/../b',
    '../b',
    'a..b/c',
    'a/b.lock',
    'a.lock/b',
    'a b/c',
    'a/b c',
    'a\\b',
    'a:b/c',
    'a/b\0c',
    'a/b\nc',
    '--upload-pack=x/y'
  ]

  it('rejeita em cada método, sem mudar o config', async () => {
    const t = await withSlashRemote()
    const before = readFileSync(join(t.dir, '.git', 'config'), 'utf8')
    const message = translate('remotes.invalidName')
    for (const name of REFUSED) {
      const calls: [string, () => Promise<unknown>][] = [
        ['push', () => t.repo.push(name)],
        ['setRemoteUrl', () => t.repo.setRemoteUrl(name, t.bare.dir)],
        ['addRemoteUrl', () => t.repo.addRemoteUrl(name, t.bare.dir)],
        ['removeRemoteUrl', () => t.repo.removeRemoteUrl(name, t.bare.dir)],
        ['renameRemote (de)', () => t.repo.renameRemote(name, 'novo')],
        ['renameRemote (para)', () => t.repo.renameRemote('my/remote', name)],
        ['removeRemote', () => t.repo.removeRemote(name)],
        ['addRemote', () => t.repo.addRemote(name, t.bare.dir)]
      ]
      for (const [method, call] of calls) await expect(call(), `${method} ${JSON.stringify(name)}`).rejects.toThrow(message)
    }
    expect(readFileSync(join(t.dir, '.git', 'config'), 'utf8')).toBe(before)
    expect(await t.bare.refs()).toEqual([])
  })
})

// `set-url --delete` recebe uma expressão regular, não um texto.
describe('tirar uma URL de envio', () => {
  it.each(['https://h/a.b+c', 'C:\\Users\\a (1)\\b.c+d'])('tira só %s, mesmo sendo o começo de outra', async (url) => {
    const t = await createRepo()
    await t.git('remote', 'add', 'origin', 'https://h/base')
    await t.repo.addRemoteUrl('origin', url)
    await t.repo.addRemoteUrl('origin', `${url}d`)

    await t.repo.removeRemoteUrl('origin', url)

    expect((await t.git('config', '--get-all', 'remote.origin.pushurl')).trim().split('\n')).toEqual(['https://h/base', `${url}d`])
  })
})
