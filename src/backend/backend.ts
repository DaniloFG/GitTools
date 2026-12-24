// Lógica do GitTools que não depende de onde ele roda: repositórios abertos, configurações, recentes,
// log de comandos git, remotes, clone… O aplicativo Electron e a extensão do VS Code usam o mesmo
// `Backend`; cada um só fornece o `BackendHost` (diálogos, pastas, abrir arquivos, janelas).
//
// Vários repositórios podem estar abertos ao mesmo tempo. Um é o ativo (`activeRoot`), que a interface
// mostra; os pedidos aceitam um `root` para falar com qualquer um dos abertos. A lista aberta e o ativo
// ficam em workspace.json, para reabrir na próxima vez.

import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { REPO_METHODS, type AppInfo, type DiffWindowRequest, type EditorInfo, type RecentRepo, type RepoMethod } from '../shared/api'
import type { AnalyticsOptions, CherryPickOptions, CrossApply, FileDiff, GitCommandEntry, GitConfigScope, GitIdentity, OpenRepositories, OperationResult, RepoInfo } from '../shared/types'
import { encodeDiffs } from '../shared/diffWire'
import { AnalyticsCache } from './analyticsCache'
import type { BridgeChannel } from '../shared/channels'
import { t } from '../shared/i18n'
import { normalizeSettings, type Settings } from '../shared/settings'
import { cloneRepository, getIdentities, setIdentity } from '../core/config'
import { onGitCommand, runGit } from '../core/exec'
import { comparablePath, resolveInside } from '../core/paths'
import { GitRepository } from '../core/repository'
import { runTerminalCommand } from '../core/terminal'
import { mapLimited } from './mapLimited'
import { isExternal, isReadOnlyCommand, readSignature } from './gitSignature'

/** Observação da pasta .git de um repositório aberto (ver gitSignature.ts para a assinatura). */
interface WatchEntry {
  watcher: FSWatcher
  timer: NodeJS.Timeout | null
  /** Pasta .git, resolvida ao observar. */
  gitDir: string
  /** Assinatura da .git logo após o último comando próprio que terminou; `null` até a primeira leitura. */
  ownSig: string | null
  /** Leitura da assinatura em andamento (ver `refreshOwnSignature`). */
  sigPending: Promise<void> | null
  /** Chegou comando próprio enquanto a leitura em andamento corria: a leitura precisa de uma rodada a mais. */
  sigAgain: boolean
  /**
   * Comandos próprios de escrita ainda em andamento (ids do `onGitCommand`). Enquanto há algum, a assinatura própria é
   * a de antes dele: a diferença é nossa, e o aviso não é externo (ver `announceChange`).
   */
  writing: Set<number>
  /** Número do último aviso iniciado: um aviso que termina depois de um mais novo não emite (sai fora de ordem). */
  announceSeq: number
}

/** O que cada ambiente (Electron, VS Code) precisa fornecer. */
export interface BackendHost {
  /** Onde ficam settings.json, recent-repositories.json e workspace.json. */
  dataDir(): string
  homeDir(): string
  /** Pasta sugerida para clonar. */
  documentsDir(): string
  systemLocales(): string[]
  /** Versões mostradas em Configurações → Sobre. */
  versions(): Pick<AppInfo, 'host' | 'version' | 'vscode' | 'electron' | 'chrome' | 'node' | 'platform'>
  /**
   * Avisa a interface (todas as janelas): "git:command", ou "repo:changed" com `{ root, external }` do repositório
   * que mudou. `external` é true quando a pasta .git mudou sem um comando próprio (ver `announceChange`).
   */
  emit(channel: 'git:command' | 'repo:changed', payload?: unknown): void
  /** Pergunta uma pasta ao usuário; null se cancelar. */
  pickFolder(options: { title: string; create?: boolean }): Promise<string | null>
  /** Abre um arquivo com o programa padrão do sistema (ou no editor do ambiente). */
  openPath(fullPath: string): Promise<void>
  /** "Abrir no editor": `target` é sempre um caminho absoluto dentro do repositório (ou o repositório). */
  openInEditor(target: string, repoRoot: string, settings: Settings): Promise<void>
  /** Abre `target` com o editor da configuração `setting`, sem salvá-la (botão Testar). */
  testEditor(setting: string, target: string, cwd: string): Promise<void>
  detectEditors(): EditorInfo[]
  chooseEditor(): Promise<string | null>
  openDiffWindow(request: DiffWindowRequest): void
  /** Chamado ao salvar as configurações (tema nativo, idioma das mensagens…). */
  settingsChanged(settings: Settings): void
  /** Chamado quando o repositório ativo muda (título da janela, por exemplo). */
  repositoryOpened?(info: RepoInfo): void
  /**
   * Onde guardar os repositórios abertos, no lugar de workspace.json na pasta de dados. A extensão do VS Code
   * usa o estado da própria janela, assim cada janela mantém os seus projetos (a pasta de dados é compartilhada).
   */
  workspaceStore?: {
    read(): unknown | PromiseLike<unknown>
    write(value: unknown): PromiseLike<void>
  }
}

/** Repositórios abertos gravados em workspace.json (ou no `workspaceStore`). */
interface WorkspaceFile {
  /** Caminhos (root) na ordem em que foram abertos. */
  repos: string[]
  /** Root do ativo. */
  active: string | null
}

const GIT_LOG_LIMIT = 500
/** Repositórios da sessão anterior reabertos ao mesmo tempo (cada um abre processos git). */
const REOPEN_CONCURRENCY = 4

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Teto de cada texto do pedido (caminhos, título, raiz, sha, refs): o pedido vai na URL da janela, então não cresce sem limite. */
const DIFF_WINDOW_TEXT_MAX = 4096

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= DIFF_WINDOW_TEXT_MAX
}

/**
 * Confere o pedido de `app:openDiffWindow` antes de ele chegar ao processo principal: a interface é nossa, mas o
 * canal não confia nela. Confere o formato (kind conhecido, tipos dos campos e tamanho dos textos); o caminho nunca
 * toca o disco aqui.
 */
export function isDiffWindowRequest(request: unknown): request is DiffWindowRequest {
  if (!isRecord(request)) return false
  const { path, title, root, source, layout } = request
  if (!isText(path) || !isRecord(source)) return false
  if (title !== undefined && !isText(title)) return false
  if (root !== undefined && !isText(root)) return false
  // Só os dois modos conhecidos; qualquer outro valor é recusado (a janela o usaria para escolher a tabela do diff).
  if (layout !== undefined && layout !== 'inline' && layout !== 'split') return false
  const { kind, sha, from, to, oldPath, path: caminho, fullFile, uncapped } = source
  if (oldPath !== undefined && !isText(oldPath)) return false
  if (caminho !== undefined && !isText(caminho)) return false
  if (fullFile !== undefined && typeof fullFile !== 'boolean') return false
  if (uncapped !== undefined && typeof uncapped !== 'boolean') return false
  switch (kind) {
    case 'unstaged':
    case 'staged':
      return true
    case 'commit':
      return isText(sha)
    case 'range':
      return isText(from) && isText(to)
    default:
      return false
  }
}

/** Argumento de canal como texto: a interface pode mandar qualquer coisa, e a ausência vira vazio. */
const text = (value: unknown): string => String(value ?? '')

export class Backend {
  /** Repositórios abertos nesta sessão, pelo root de cada um. */
  readonly repos = new Map<string, GitRepository>()
  /** Chave comparável de cada repositório aberto, calculada uma vez ao entrar (evita disco a cada chamada). */
  private readonly comparableKeys = new Map<string, string>()
  /** Root do repositório ativo (o que a interface mostra), ou null. */
  activeRoot: string | null = null
  private readonly watchers = new Map<string, WatchEntry>()
  private readonly gitLog: GitCommandEntry[] = []
  private readonly allowed = new Set<string>(REPO_METHODS)
  private stopLog: () => void
  /** Reabertura dos repositórios da última sessão: feita uma vez, na primeira chamada. */
  private restoring: Promise<void> | null = null
  /** Gravações de workspace.json em fila, na ordem em que foram pedidas. */
  private saving: Promise<void> = Promise.resolve()
  private savingRecent: Promise<void> = Promise.resolve()

  constructor(private readonly host: BackendHost) {
    // Log de comandos git em tempo real: guarda os últimos e repassa cada início/fim para a interface.
    this.stopLog = onGitCommand((entry) => {
      const index = this.gitLog.findIndex((e) => e.id === entry.id)
      if (index >= 0) this.gitLog[index] = entry
      else {
        this.gitLog.push(entry)
        if (this.gitLog.length > GIT_LOG_LIMIT) this.gitLog.splice(0, this.gitLog.length - GIT_LOG_LIMIT)
      }
      // Comando nosso de escrita, ao começar e ao terminar (ver `trackOwnWrite`). Leitura não entra: uma alteração de
      // fora que chegasse logo antes dela seria absorvida e sairia como não externa.
      if (!isReadOnlyCommand(entry.args)) this.trackOwnWrite(entry)
      this.host.emit('git:command', entry)
    })
  }

  dispose() {
    this.stopLog()
    for (const root of [...this.watchers.keys()]) this.unwatch(root)
  }

  /** Repositório ativo, ou null se nenhum está aberto. */
  get repo(): GitRepository | null {
    return this.activeRoot === null ? null : (this.repos.get(this.activeRoot) ?? null)
  }

  // ------------------------------------------------------------- arquivos de dados

  private recentFile = () => join(this.host.dataDir(), 'recent-repositories.json')
  /** Resultado de `analytics` (dashboards) por repositório: memória e disco, na pasta de dados (ver analyticsCache.ts). */
  private readonly analyticsCache = new AnalyticsCache(() => join(this.host.dataDir(), 'analytics-cache'))
  private settingsFile = () => join(this.host.dataDir(), 'settings.json')
  private workspaceFile = () => join(this.host.dataDir(), 'workspace.json')

  async loadSettings(): Promise<Settings> {
    try {
      return normalizeSettings(JSON.parse(await readFile(this.settingsFile(), 'utf8')))
    } catch {
      return normalizeSettings({})
    }
  }

  private async loadRecent(): Promise<RecentRepo[]> {
    try {
      return JSON.parse(await readFile(this.recentFile(), 'utf8')) as RecentRepo[]
    } catch {
      return []
    }
  }

  /** Grava um arquivo na pasta de dados, criando a pasta se preciso. */
  private async writeData(file: string, value: unknown): Promise<void> {
    await mkdir(this.host.dataDir(), { recursive: true })
    await writeFile(file, JSON.stringify(value, null, 2))
  }

  /** Grava a lista: os favoritos ficam sempre; dos demais, só os 15 mais recentes. */
  private saveRecent(list: RecentRepo[]): Promise<void> {
    let others = 0
    const kept = list.filter((r) => r.favorite || ++others <= 15)
    // Em fila, como `saveWorkspace`: `idle()` sabe esperar a gravação, e duas gravações nunca se cruzam.
    const write = this.savingRecent.then(() => this.writeData(this.recentFile(), kept))
    this.savingRecent = write.catch(() => undefined)
    return write
  }

  /** Espera as gravações em andamento (recentes e espaço de trabalho). Quem apaga a pasta de dados chama antes. */
  async idle(): Promise<void> {
    await Promise.all([this.saving, this.savingRecent])
  }

  private rememberRepo(root: string, name: string): Promise<void> {
    return this.rememberRepos([{ root, name }])
  }

  /**
   * Põe estes repositórios no topo dos recentes, como se cada um fosse aberto em seguida (o último fica
   * primeiro), com uma leitura e uma gravação para todos.
   */
  private async rememberRepos(repos: RepoInfo[]): Promise<void> {
    if (repos.length === 0) return
    let list = await this.loadRecent()
    for (const { root, name } of repos) {
      const favorite = list.find((r) => r.path === root)?.favorite
      list = list.filter((r) => r.path !== root)
      list.unshift({ path: root, name, openedAt: Date.now(), ...(favorite ? { favorite } : {}) })
    }
    await this.saveRecent(list)
  }

  /** Lê os repositórios abertos (do `workspaceStore`, se houver, ou de workspace.json). Ausente ou corrompido vira "nada aberto", sem erro. */
  private async loadWorkspace(): Promise<WorkspaceFile> {
    try {
      const raw = this.host.workspaceStore ? await this.host.workspaceStore.read() : JSON.parse(await readFile(this.workspaceFile(), 'utf8'))
      const data = raw as Partial<WorkspaceFile> | null
      const repos = Array.isArray(data?.repos) ? data.repos.filter((p): p is string => typeof p === 'string' && p.length > 0) : []
      return { repos, active: typeof data?.active === 'string' ? data.active : null }
    } catch {
      return { repos: [], active: null }
    }
  }

  /** Grava a lista aberta e o ativo. As gravações saem em fila; falha de disco não interrompe o pedido. */
  private saveWorkspace(): Promise<void> {
    const file: WorkspaceFile = { repos: [...this.repos.keys()], active: this.activeRoot }
    this.saving = this.saving
      .then(async () => {
        if (this.host.workspaceStore) return this.host.workspaceStore.write(file)
        await this.writeData(this.workspaceFile(), file)
      })
      .catch(() => undefined)
    return this.saving
  }

  private async gitVersion(): Promise<string | null> {
    try {
      const { stdout } = await runGit(this.host.homeDir(), ['--version'])
      return stdout.trim().replace(/^git version /, '')
    } catch {
      return null
    }
  }

  // ------------------------------------------------------------------ repositórios

  /**
   * Reabre os repositórios da última sessão que ainda existem (uma vez só). Os que sumiram, ou que não
   * são mais repositórios, saem da lista sem aviso.
   */
  restoreWorkspace(): Promise<void> {
    this.restoring ??= this.reopenSaved()
    return this.restoring
  }

  private async reopenSaved(): Promise<void> {
    const saved = await this.loadWorkspace()
    // Cada reabertura custa 2 processos git (`rev-parse --show-toplevel` e `--git-dir` do observador). Em
    // série, uma sessão com N abas esperava 2N processos um atrás do outro; aqui vão poucos por vez.
    // Só a abertura (leitura do git) corre em paralelo. A inclusão na sessão (`adopt`) é feita depois, em
    // série e na ordem gravada, para as abas não mudarem de ordem conforme cada processo terminou. Ela não
    // abre processo: a pasta .git já veio com a abertura. Dois caminhos do mesmo repositório viram uma aba só.
    const opened = await mapLimited(saved.repos, REOPEN_CONCURRENCY, (path) =>
      // A pasta sumiu ou deixou de ser um repositório: descarta sem avisar.
      GitRepository.open(path).catch(() => null)
    )
    for (const repo of opened) if (repo) await this.adopt(repo)
    if (this.activeRoot === null && saved.active !== null) this.activeRoot = this.keyOf(saved.active)
    if (this.activeRoot === null) this.activeRoot = this.repos.keys().next().value ?? null
    if (this.activeRoot !== null) this.host.repositoryOpened?.(await this.repos.get(this.activeRoot)!.info())
    if (saved.repos.length > 0) await this.saveWorkspace()
  }

  /** Inclui o repositório na sessão e começa a observá-lo. Se ele já está aberto, não duplica: devolve a chave existente. */
  private async adopt(repo: GitRepository): Promise<string> {
    const existing = this.keyOf(repo.root)
    if (existing !== null) return existing
    this.repos.set(repo.root, repo)
    this.comparableKeys.set(repo.root, comparablePath(repo.root))
    await this.watchRepository(repo)
    return repo.root
  }

  /** Root de um repositório já aberto que corresponde a este caminho; null se não está aberto. */
  private keyOf(path: string): string | null {
    if (!path) return null
    // A interface manda o root exatamente como o backend o informou: achado sem tocar no disco.
    if (this.repos.has(path)) return path
    const wanted = comparablePath(path)
    for (const [root, key] of this.comparableKeys) if (key === wanted) return root
    return null
  }

  /** Repositório aberto com este caminho. Erro claro se não estiver aberto (nunca cai no ativo). */
  private requireRepo(root: string): GitRepository {
    const key = this.keyOf(root)
    if (key === null) throw new Error(t('multiRepo.notOpen', { root }))
    return this.repos.get(key)!
  }

  /** Repositório pedido por `root`; sem `root`, o ativo (null se não há nenhum). */
  private repoAt(root: unknown): GitRepository | null {
    if (root === undefined || root === null) return this.repo
    return this.requireRepo(String(root))
  }

  /** Como `repoAt`, para o pedido que não faz sentido sem repositório. */
  private repoOrFail(root: unknown): GitRepository {
    const repo = this.repoAt(root)
    if (!repo) throw new Error(t('main.noRepository'))
    return repo
  }

  /** Os dois repositórios de um pedido que leva algo de um para o outro: abertos e diferentes. */
  private async openPair(sourceRoot: string, targetRoot: string): Promise<[GitRepository, GitRepository]> {
    await this.restoreWorkspace()
    const source = this.requireRepo(sourceRoot)
    const target = this.requireRepo(targetRoot)
    if (source === target) throw new Error(t('multiRepo.sameRepository'))
    return [source, target]
  }

  /** Torna ativo um repositório já aberto (e avisa o ambiente). */
  private async setActive(root: string): Promise<RepoInfo> {
    this.activeRoot = root
    const info = await this.repos.get(root)!.info()
    this.host.repositoryOpened?.(info)
    return info
  }

  /** Observa a pasta .git do repositório (HEAD, index, refs) para atualizar a interface quando algo muda por fora. */
  private async watchRepository(repo: GitRepository): Promise<void> {
    const root = repo.root
    this.unwatch(root)
    try {
      // Sem processo próprio: a pasta .git já veio com a abertura do repositório.
      const gitDir = await repo.gitDir()
      // Fechado (ou já observado) enquanto o git respondia: não cria o observador.
      if (!this.repos.has(root) || this.watchers.has(root)) return
      const watcher = watch(gitDir, { recursive: false }, (_event, file) => this.onGitChange(root, file))
      watcher.on('error', () => {
        if (this.watchers.get(root)?.watcher === watcher) this.unwatch(root)
      })
      const entry: WatchEntry = { watcher, timer: null, gitDir, ownSig: null, sigPending: null, sigAgain: false, writing: new Set(), announceSeq: 0 }
      this.watchers.set(root, entry)
      // Assinatura inicial: a própria .git, sem comando nosso. Comandos que terminarem enquanto ela é lida entram
      // na rodada seguinte (ver `refreshOwnSignature`).
      this.refreshOwnSignature(entry)
    } catch {
      // Sem observação: a interface ainda atualiza ao ganhar foco e após cada operação.
    }
  }

  /** Mudança na pasta .git de `root`: avisa a interface depois de um intervalo (as rajadas viram um aviso só). */
  private onGitChange(root: string, file: string | null) {
    if (file && /\.lock$/.test(file)) return
    const entry = this.watchers.get(root)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = null
      void this.announceChange(root, entry)
    }, 250)
  }

  /**
   * Avisa a interface de uma mudança na .git. `external` diz se a pasta .git está diferente do que deixou o último
   * comando próprio (sem processo git: só stat). Não atualiza a assinatura própria: só comando nosso faz isso.
   */
  private async announceChange(root: string, entry: WatchEntry): Promise<void> {
    const seq = ++entry.announceSeq
    // Um comando nosso que acabou de terminar ainda pode estar contando a assinatura: espera, senão ele pareceria externo.
    if (entry.sigPending) await entry.sigPending
    const now = await readSignature(entry.gitDir)
    // Um aviso mais novo começou depois deste: ele lê a assinatura mais tarde e é o que vale. Este não emite, para
    // a interface não receber dois avisos fora de ordem.
    if (seq !== entry.announceSeq) return
    // Fechado (ou deixado de observar) enquanto esperava: não há o que avisar.
    if (this.watchers.get(root) !== entry) return
    // Comando próprio de escrita ainda rodando (um commit que demora, com hook): a mudança é dele, não de fora. Quando
    // ele terminar, a assinatura própria passa a incluí-la (ver `trackOwnWrite`).
    const external = entry.writing.size === 0 && isExternal(entry.ownSig, now)
    this.host.emit('repo:changed', { root, external })
  }

  /**
   * Recalcula a assinatura própria de um repositório observado. Rodadas que chegam enquanto outra corre não se
   * acumulam: basta mais uma depois dela (`sigAgain`), porque a leitura em andamento pode ter sido tirada antes do
   * comando terminar.
   */
  private refreshOwnSignature(entry: WatchEntry): void {
    if (entry.sigPending) {
      entry.sigAgain = true
      return
    }
    const run = async () => {
      do {
        entry.sigAgain = false
        entry.ownSig = await readSignature(entry.gitDir)
      } while (entry.sigAgain)
      // Sem `await` entre a última conferência e esta linha: quem chegar agora já vê a leitura encerrada.
      entry.sigPending = null
    }
    entry.sigPending = run()
  }

  /**
   * Comando próprio de escrita começou ou terminou em `command.cwd`. Ao começar, ele entra no conjunto `writing` do
   * repositório observado; ao terminar, sai dele e a assinatura própria é recalculada (a mudança agora é nossa).
   */
  private trackOwnWrite(command: GitCommandEntry): void {
    const starting = command.durationMs === undefined
    for (const root of this.rootsContaining(command.cwd)) {
      const entry = this.watchers.get(root)!
      if (starting) entry.writing.add(command.id)
      else {
        entry.writing.delete(command.id)
        this.refreshOwnSignature(entry)
      }
    }
  }

  /**
   * Raízes observadas que contêm `cwd` (a própria raiz ou uma pasta dentro dela). Comparação crua: o cwd dos comandos
   * é o mesmo `repo.root` que chaveia os observadores, então não precisa de disco no caminho do comando.
   */
  private rootsContaining(cwd: string): string[] {
    return [...this.watchers.keys()].filter((root) => cwd === root || cwd.startsWith(root + sep))
  }

  /** Para de observar um repositório (e o aviso pendente, se houver). */
  private unwatch(root: string) {
    const entry = this.watchers.get(root)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.watcher.close()
    this.watchers.delete(root)
  }

  /**
   * Inclui um repositório na sessão sem torná-lo ativo (abas novas em segundo plano, como os repositórios
   * achados no workspace). Se ele já está aberto, não duplica. O ativo só muda com `activate: true`.
   */
  async addRepository(next: GitRepository, options: { activate: boolean }): Promise<RepoInfo> {
    if (options.activate) return this.setRepository(next)
    await this.restoreWorkspace()
    const root = await this.adopt(next)
    const info = await this.repos.get(root)!.info()
    await this.rememberRepo(info.root, info.name)
    await this.saveWorkspace()
    return info
  }

  /**
   * Vários `addRepository` sem ativar (os repositórios achados no workspace), com uma gravação dos recentes e
   * uma do estado da janela no fim, em vez de duas por repositório. Com `activateIfNone` e nenhum ativo, o
   * primeiro da lista vira o ativo (antes isso era um `switchRepository` à parte, com mais uma gravação).
   * Devolve os repositórios incluídos (os já abertos também), na ordem recebida.
   */
  async addRepositories(list: GitRepository[], options: { activateIfNone: boolean }): Promise<RepoInfo[]> {
    await this.restoreWorkspace()
    const infos: RepoInfo[] = []
    for (const next of list) infos.push(await this.repos.get(await this.adopt(next))!.info())
    if (infos.length === 0) return infos
    if (options.activateIfNone && this.activeRoot === null) await this.setActive(infos[0].root)
    await this.rememberRepos(infos)
    await this.saveWorkspace()
    return infos
  }

  /** Abre o repositório, ou só o ativa se já estiver aberto, e o guarda entre os recentes. */
  async setRepository(next: GitRepository): Promise<RepoInfo> {
    await this.restoreWorkspace()
    const root = await this.adopt(next)
    const info = await this.setActive(root)
    await this.rememberRepo(info.root, info.name)
    await this.saveWorkspace()
    return info
  }

  /** Repositórios abertos nesta sessão e o ativo. */
  async openRepositories(): Promise<OpenRepositories> {
    await this.restoreWorkspace()
    const repos = await Promise.all([...this.repos.values()].map((repo) => repo.info()))
    return { repos, active: this.activeRoot }
  }

  /** Torna ativo um repositório já aberto. */
  async switchRepository(root: string): Promise<RepoInfo> {
    await this.restoreWorkspace()
    const info = await this.setActive(this.requireRepo(root).root)
    await this.saveWorkspace()
    return info
  }

  /**
   * Fecha o repositório só nesta sessão (nada é apagado em disco). Se ele era o ativo, ativa o vizinho:
   * o da direita, como as abas do navegador, ou o da esquerda; sem vizinho, não há ativo.
   */
  async closeRepository(root: string): Promise<OpenRepositories> {
    await this.restoreWorkspace()
    const key = this.requireRepo(root).root
    const roots = [...this.repos.keys()]
    const index = roots.indexOf(key)
    this.unwatch(key)
    this.repos.delete(key)
    this.comparableKeys.delete(key)
    if (this.activeRoot === key) {
      const neighbor = index + 1 < roots.length ? roots[index + 1] : index > 0 ? roots[index - 1] : null
      this.activeRoot = null
      if (neighbor !== null) await this.setActive(neighbor)
    }
    await this.saveWorkspace()
    return this.openRepositories()
  }

  /** Traz commits de outro repositório aberto e os aplica na branch atual do destino (ambos abertos e diferentes). */
  async cherryPickAcross(sourceRoot: string, targetRoot: string, shas: string[], options?: CherryPickOptions): Promise<OperationResult> {
    const [source, target] = await this.openPair(sourceRoot, targetRoot)
    return target.cherryPickFrom(source.root, shas, options)
  }

  /** Traz commits, arquivos ou linhas de outro repositório aberto para a branch atual do destino. */
  async applyAcross(sourceRoot: string, targetRoot: string, request: CrossApply): Promise<OperationResult> {
    const [source, target] = await this.openPair(sourceRoot, targetRoot)
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : [])
    switch (request?.kind) {
      case 'commits':
        return target.cherryPickFrom(source.root, strings(request.shas), request.options)
      case 'files':
        return target.cherryPickFilesFrom(source.root, strings(request.shas), strings(request.paths), request.mode === 'version' ? 'version' : 'changes', request.options)
      case 'lines':
        return target.cherryPickLinesFrom(source.root, request.source, text(request.path), Array.isArray(request.lines) ? request.lines : [], request.options)
      default:
        throw new Error(t('multiRepo.invalidRequest'))
    }
  }

  // ------------------------------------------------------------------------ canais

  /** Executa o pedido de um canal (`args` na ordem em que a interface os envia). */
  async invoke(channel: BridgeChannel, args: unknown[]): Promise<unknown> {
    const host = this.host
    await this.restoreWorkspace()
    switch (channel) {
      case 'app:openRepository': {
        let target = args[0] as string | undefined
        if (!target) {
          target = (await host.pickFolder({ title: t('main.openDialogTitle') })) ?? undefined
          if (!target) return null
        }
        return this.setRepository(await GitRepository.open(target))
      }
      case 'app:openRepositories':
        return this.openRepositories()
      case 'app:switchRepository':
        return this.switchRepository(text(args[0]))
      case 'app:closeRepository':
        return this.closeRepository(text(args[0]))
      case 'app:cherryPickAcross':
        return this.cherryPickAcross(
          text(args[0]),
          text(args[1]),
          Array.isArray(args[2]) ? args[2].map(String) : [],
          args[3] as CherryPickOptions | undefined
        )
      case 'app:applyAcross':
        return this.applyAcross(text(args[0]), text(args[1]), args[2] as CrossApply)
      case 'app:initRepository': {
        const folder = await host.pickFolder({ title: t('main.initDialogTitle'), create: true })
        return folder ? this.setRepository(await GitRepository.init(folder)) : null
      }
      case 'app:currentRepository':
        return this.repo?.info() ?? null
      case 'app:recentRepositories':
        return this.loadRecent()
      case 'app:removeRecentRepository': {
        const path = text(args[0])
        return this.saveRecent((await this.loadRecent()).filter((r) => r.path !== path))
      }
      case 'app:setRepositoryFavorite': {
        const path = text(args[0])
        const favorite = args[1] === true
        return this.saveRecent(
          (await this.loadRecent()).map((r) => {
            if (r.path !== path) return r
            const { favorite: _old, ...rest } = r
            return favorite ? { ...rest, favorite } : rest
          })
        )
      }
      case 'app:getSettings':
        return this.loadSettings()
      case 'app:saveSettings': {
        const normalized = normalizeSettings(args[0])
        await this.writeData(this.settingsFile(), normalized)
        host.settingsChanged(normalized)
        return
      }
      case 'app:info':
        return {
          ...host.versions(),
          git: await this.gitVersion(),
          settingsFile: this.settingsFile(),
          systemLocales: host.systemLocales()
        } satisfies AppInfo
      case 'app:openFile': {
        // Argumentos: [caminho relativo, root?]
        const repo = this.repoAt(args[1])
        if (!repo) return
        await host.openPath(resolveInside(repo.root, text(args[0])))
        return
      }
      case 'app:detectEditors':
        return host.detectEditors()
      case 'app:chooseEditor':
        return host.chooseEditor()
      case 'app:openInEditor': {
        // Argumentos: [caminho relativo, root?]
        const repo = this.repoOrFail(args[1])
        const relativePath = text(args[0])
        // Sempre o caminho absoluto: o editor pode ser iniciado de outra pasta de trabalho.
        const full = resolveInside(repo.root, relativePath)
        // Arquivo que só existe em outro commit (ou foi removido) não tem o que abrir no disco.
        if (relativePath !== '.' && !existsSync(full)) throw new Error(t('main.fileNotFound', { path: relativePath }))
        return host.openInEditor(full, repo.root, await this.loadSettings())
      }
      case 'app:testEditor': {
        // Argumentos: [configuração, root?]
        const setting = text(args[0])
        // Com repositório aberto, testa o mesmo caminho de "Abrir no editor": um arquivo, por caminho absoluto.
        const repo = this.repoAt(args[1])
        if (repo) {
          const { stdout } = await runGit(repo.root, ['ls-files', '-z', '--cached'])
          const first = stdout.split('\0').find(Boolean)
          if (first) return host.testEditor(setting, resolveInside(repo.root, first), repo.root)
        }
        const folder = repo?.root ?? host.homeDir()
        return host.testEditor(setting, folder, folder)
      }
      case 'app:gitLog':
        return this.gitLog
      case 'app:openDiffWindow': {
        // Argumentos: [pedido]; o formato é conferido antes de chegar à janela (ver isDiffWindowRequest).
        const request = args[0]
        if (!isDiffWindowRequest(request)) throw new Error(t('main.unknownOperation', { method: 'openDiffWindow' }))
        host.openDiffWindow(request)
        return
      }
      case 'app:chooseFolder':
        return host.pickFolder({ title: (args[0] as string | undefined) ?? t('clone.folder'), create: true })
      case 'app:defaultCloneFolder':
        return host.documentsDir()
      case 'app:cloneRepository': {
        const path = await cloneRepository(text(args[0]), text(args[1]), text(args[2]))
        return this.setRepository(await GitRepository.open(path))
      }
      case 'app:gitIdentity':
        // Argumentos: [root?]
        return getIdentities(host.homeDir(), this.repoAt(args[0])?.root ?? null)
      case 'app:setGitIdentity': {
        // Argumentos: [escopo, identidade, root?]
        const scope = args[0] as GitConfigScope
        const identity = args[1] as GitIdentity
        return setIdentity(host.homeDir(), this.repoAt(args[2])?.root ?? null, scope === 'local' ? 'local' : 'global', {
          name: text(identity?.name),
          email: text(identity?.email)
        })
      }
      case 'app:runGit': {
        // Argumentos: [linha de comando, root?]; com `root`, só o repositório aberto com ele (nunca cai no ativo).
        const repo = this.repoOrFail(args[1])
        return runTerminalCommand(repo.root, text(args[0]))
      }
      case 'repo:invoke': {
        // Argumentos: [método, argumentos do método, root?]; sem root, vale o repositório ativo.
        const method = args[0] as RepoMethod
        if (!this.allowed.has(method)) throw new Error(t('main.unknownOperation', { method }))
        const repo = this.repoOrFail(args[2])
        // Dashboards: o cache responde sem o `git log` quando a história não mudou (chave em analyticsKey).
        // Argumentos do método: [opções]. O resultado já sai no formato colunar.
        if (method === 'analytics') return this.analyticsCache.get(repo, ((args[1] as unknown[] | undefined)?.[0] ?? {}) as AnalyticsOptions)
        const fn = repo[method] as (...a: unknown[]) => Promise<unknown>
        const result = await fn.apply(repo, (args[1] as unknown[]) ?? [])
        // O diff vai no formato compacto (diffWire.ts): menos objetos para copiar pelo IPC. A interface decodifica em git.ts.
        return method === 'diff' ? encodeDiffs(result as FileDiff[]) : result
      }
    }
  }
}
