// Trocar para uma branch REMOTA (#286): sem local, ela é criada; com a local atrás, um diálogo oferece atualizar ou só
// trocar (pelo painel Branches e pela etiqueta do grafo); com arquivo sujo que a atualização sobrescreveria, o app
// avisa e volta para onde estava, sem perder nada. Tudo conferido no git de verdade.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export default {
  id: 'branch-remota-trocar',
  tela: 'Branches',
  area: 'branches',
  orcamento: { ms: 15000, nos: 5000, erros: 0, git: 0 },
  escreve: true,
  gitTolerado: [
    // Criar a local: o núcleo pergunta se as branches existem, e "não existe" sai com 1.
    /^git show-ref --verify --quiet refs\/heads\/(origin\/)?nova$/,
    // A recusa de propósito, com README.md sujo.
    /^git -c merge\.autoStash=false merge --ff-only --no-overwrite-ignore refs\/remotes\/origin\/suja$/
  ],
  async passos(app, expect) {
    let pasta = ''
    const { ids } = await app.repoNovo({
      wip: false,
      nome: 'trocar-remota-e2e',
      async preparar({ dir, ids }) {
        pasta = dir
        // O remoto bare fica ao lado do repositório, dentro da pasta temporária que o runner apaga ao fim.
        const bare = join(dirname(dir), 'remoto.git')
        await mkdir(bare, { recursive: true })
        await execFileAsync('git', ['init', '-q', '--bare', bare])
        await app.git('remote', 'add', 'origin', bare)
        // Um commit que só o remoto vai ter em "suja", com data fixa.
        await app.git('checkout', '-q', '-b', 'tmp')
        await writeFile(join(dir, 'README.md'), 'do remoto\n')
        const data = '2026-10-17T10:00:00Z'
        await execFileAsync('git', ['commit', '-q', '-am', 'Remote README'], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: data, GIT_COMMITTER_DATE: data } })
        await app.git('push', '-q', 'origin', 'tmp:suja', `${ids.loginTests}:refs/heads/nova`, `${ids.loginTests}:refs/heads/atras`, `${ids.loginForm}:refs/heads/graf`)
        await app.git('checkout', '-q', 'main')
        await app.git('branch', '-q', '-D', 'tmp')
        await app.git('branch', 'suja', 'main')
        // "atras" acompanha a remota (contagens já lidas); "graf" não (o app precisa contar).
        await app.git('branch', 'atras', ids.loginValidate)
        await app.git('branch', '-q', '-u', 'origin/atras', 'atras')
        await app.git('branch', 'graf', ids.loginValidate)
      }
    })
    const atual = async () => (await app.git('branch', '--show-current')).trim()
    const sha = async (ref) => (await app.git('rev-parse', ref)).trim()
    const naBarra = (nome) => expect.pagina((n) => document.querySelector('.current-branch')?.textContent?.trim() === `⎇ ${n}`, nome, `${nome} como branch atual na barra`)
    const local = (nome) => app.page.locator(`.branch-item[data-copy="${nome}"]`)
    const escolha = (texto) => app.page.locator('.modal .choice', { hasText: texto })
    const semDialogo = () => app.page.locator('.modal').waitFor({ state: 'detached' })

    await app.aba('Branches')
    const remota = (nome) => local(`origin/${nome}`)
    if ((await remota('nova').count()) === 0) await app.page.locator('.section-header', { hasText: 'Remote: origin' }).click()
    await expect.visivel('.branch-item[data-copy="origin/nova"]', 1)

    // Sem local: cria acompanhando a remota, sem diálogo.
    await remota('nova').dblclick()
    await naBarra('nova')
    expect.igual((await app.git('rev-parse', '--abbrev-ref', '@{u}')).trim(), 'origin/nova', 'upstream da local criada')

    // Local atrás: Esc não muda nada; "atualizar" leva a local ao commit do remoto, sem merge.
    await remota('atras').dblclick()
    await escolha('Switch and update (pull)').waitFor()
    await app.page.keyboard.press('Escape')
    await semDialogo()
    expect.igual(await atual(), 'nova', 'branch depois do Esc')
    expect.igual(await sha('atras'), ids.loginValidate, 'atras depois do Esc')
    await remota('atras').dblclick()
    await escolha('Switch and update (pull)').click()
    await naBarra('atras')
    expect.igual(await sha('HEAD'), ids.loginTests, 'HEAD depois de atualizar')

    // Pela etiqueta do grafo, "Só trocar" não move a local.
    await app.aba('History')
    await app.page.locator('.ref-remote', { hasText: 'origin/graf' }).dblclick()
    await escolha('Only switch').click()
    await naBarra('graf')
    expect.igual(await sha('HEAD'), ids.loginValidate, 'graf sem atualizar')

    // Arquivo sujo que a atualização sobrescreveria: aviso com o nome e volta para a main, com tudo como antes.
    await app.aba('Branches')
    await local('main').dblclick()
    await naBarra('main')
    await writeFile(join(pasta, 'README.md'), 'sem commit\n')
    const antes = await app.git('status', '--porcelain')
    await remota('suja').dblclick()
    await escolha('Switch and update (pull)').click()
    await expect.pagina(() => document.querySelector('.toast-error')?.textContent?.includes('README.md'), null, 'aviso de erro citando README.md')
    await naBarra('main')
    expect.igual(await atual(), 'main', 'branch depois da recusa')
    // "suja" foi criada no commit da main e continua nele.
    expect.igual(await sha('suja'), await sha('main'), 'suja não andou')
    expect.igual(await app.git('status', '--porcelain'), antes, 'status depois da recusa')
    expect.igual(await readFile(join(pasta, 'README.md'), 'utf8'), 'sem commit\n', 'conteúdo depois da recusa')
    expect.igual(await app.git('stash', 'list'), '', 'nada no stash')
  }
}
