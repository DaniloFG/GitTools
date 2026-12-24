import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as os from 'node:os'
import * as path from 'node:path'
import { t } from '../shared/i18n'
import type { GitCommandEntry } from '../shared/types'
import { ARG_BUDGET, MAX_COMMAND_CHARS, commandChars } from './chunk'

type CommandListener = (entry: GitCommandEntry) => void
const commandListeners = new Set<CommandListener>()
let nextCommandId = 1

/**
 * Avisa sobre cada comando git executado: uma vez ao começar e outra ao terminar (com duração,
 * código de saída e erro). Usado pelo log de comandos em tempo real.
 */
export function onGitCommand(listener: CommandListener): () => void {
  commandListeners.add(listener)
  return () => {
    commandListeners.delete(listener)
  }
}

function emitCommand(entry: GitCommandEntry) {
  for (const listener of commandListeners) {
    try {
      listener(entry)
    } catch {
      // Um ouvinte com problema não pode atrapalhar o comando.
    }
  }
}

export class GitError extends Error {
  constructor(
    message: string,
    readonly args: string[],
    readonly exitCode: number,
    readonly stdout: string,
    readonly stderr: string,
    /** A saída foi cortada no limite (RunOptions.maxOutputBytes). */
    readonly truncated = false,
    /** O pedido foi cancelado pelo RunOptions.signal (o git não terminou por conta própria). */
    readonly aborted = false
  ) {
    super(message)
    this.name = 'GitError'
  }
}

/** Prioridade de um pedido na fila de processos: quando não há vaga, a maior sai primeiro. */
export type GitPriority = 'high' | 'normal' | 'low'

export interface RunOptions {
  /** Texto enviado para a entrada padrão do git (ex.: um patch para `git apply -`). */
  input?: string
  /** Códigos de saída considerados sucesso (padrão: [0]). */
  okExitCodes?: number[]
  env?: NodeJS.ProcessEnv
  /**
   * Tempo máximo em ms, contado a partir do início do processo (a espera na fila não entra):
   * passado, o git é interrompido e o comando falha.
   */
  timeoutMs?: number
  /** Bytes guardados de cada saída (stdout e stderr); o excedente é descartado e `truncated` fica verdadeiro. */
  maxOutputBytes?: number
  /**
   * Para o git quando o stdout passa de `maxOutputBytes`. O resultado sai normalmente, com o que foi guardado
   * e `truncated`, mesmo que o código de saída venha nulo ou de sinal (não é erro). Sem isso, o git gera a saída inteira.
   */
  stopAtLimit?: boolean
  /**
   * Cancelamento. Sinal já abortado: rejeita sem abrir processo. Abortado durante a execução: o git e os
   * processos que ele abriu (hooks, aliases com `!`, credential helpers) são encerrados e a promessa rejeita
   * com `GitError.aborted`. Abortado enquanto espera na fila: sai da fila.
   */
  signal?: AbortSignal
  /** Prioridade na fila de processos (padrão: 'normal'). */
  priority?: GitPriority
  /** Não aparece no log de comandos (consultas internas do próprio GitTools). */
  silent?: boolean
}

export interface RunResult {
  stdout: string
  stderr: string
  exitCode: number
  /** Alguma saída foi cortada em RunOptions.maxOutputBytes. */
  truncated?: boolean
}

/** Remove as dicas ("hint: ...") do git, que só fazem sentido no terminal. */
export function cleanMessage(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.startsWith('hint:'))
    .join('\n')
    .trim()
}

/**
 * Opções globais de todo comando; ficam fora de `args`, que começa no subcomando.
 * `core.warnAmbiguousRefs=true` é o padrão do git, fixado aqui porque a tela conta com ele: com `false` na
 * configuração do usuário, a tag homônima de uma branch sairia como `x` no `%(refname:short)`, e a tela atingiria a
 * branch no lugar da tag.
 *
 * `rebase.backend`: por patches (`apply`), o rebase e o `pull` com rebase gravam através de link simbólico, fora do
 * repositório; o padrão do git (`merge`), não (#318). Vale também para o terminal; `rebase --apply` explícito segue valendo.
 */
const BASE_ARGS = [
  '-c', 'core.quotepath=false',
  '-c', 'color.ui=false',
  '-c', 'advice.detachedHead=false',
  '-c', 'core.warnAmbiguousRefs=true',
  '-c', 'rebase.backend=merge'
]

/**
 * Tempo de espera, depois do `exit` do git, por um `close` normal, quando o pedido foi parado (tempo limite ou
 * teto de saída). O `close` normal chega logo e conclui antes, preservando o comportamento de sempre. A espera
 * só vale quando um processo neto segura os canais: aí o `close` não chega, e a resposta sai depois deste tempo.
 * Sem a espera, a resposta sairia antes de o Windows soltar os handles do git e dos filhos (EBUSY ao apagar a pasta).
 */
const EXIT_GRACE_MS = 250

// ------------------------------------------------------------ fila de processos

/**
 * Processos git simultâneos, no máximo. Cada `git` disputa disco e núcleos: dezenas deles ao mesmo tempo
 * deixam tudo mais lento do que em fila. O mínimo de 2 evita que uma leitura de segundo plano trave a
 * interface; o teto de 6 evita ocupar a máquina inteira.
 */
export const MAX_GIT_PROCESSES = Math.max(2, Math.min(6, os.availableParallelism?.() ?? os.cpus().length))

const PRIORITIES: GitPriority[] = ['high', 'normal', 'low']
interface Waiter {
  priority: GitPriority
  wake: () => void
}
const queues: Record<GitPriority, Waiter[]> = { high: [], normal: [], low: [] }
let running = 0
let peak = 0

function queuedCount(): number {
  return queues.high.length + queues.normal.length + queues.low.length
}

function takeSlot() {
  running++
  if (running > peak) peak = running
}

/** Devolve a vaga e acorda o próximo da fila (o de prioridade maior; dentro dela, por ordem de chegada). */
function releaseSlot() {
  running--
  while (running < MAX_GIT_PROCESSES) {
    let next: Waiter | undefined
    for (const p of PRIORITIES) {
      next = queues[p].shift()
      if (next) break
    }
    if (!next) return
    takeSlot()
    next.wake()
  }
}

/**
 * Espera uma vaga. Resolve `true` com a vaga ocupada (quem recebe deve devolvê-la), ou `false` se o sinal
 * abortou enquanto esperava: o pedido sai da fila sem abrir processo.
 */
function acquireSlot(priority: GitPriority, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (running < MAX_GIT_PROCESSES && queuedCount() === 0) {
    takeSlot()
    return Promise.resolve(true)
  }
  return new Promise((resolve) => {
    const onAbort = () => {
      const list = queues[priority]
      const at = list.indexOf(waiter)
      if (at !== -1) list.splice(at, 1)
      resolve(false)
    }
    const waiter: Waiter = {
      priority,
      wake: () => {
        signal?.removeEventListener('abort', onAbort)
        resolve(true)
      }
    }
    queues[priority].push(waiter)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Só para testes: processos rodando, pedidos na fila e o pico de processos simultâneos desde a última zeragem. */
export function gitQueueStatsForTest() {
  return { running, queued: queuedCount(), peak }
}

/** Só para testes: zera o pico para medir um trecho isolado. */
export function resetGitQueuePeakForTest() {
  peak = running
}

// ------------------------------------------------------------ execução

/** Avisos do log de comandos de um pedido. Pedido `silent` não aparece no log. */
function traceCommand(entry: GitCommandEntry, silent: boolean | undefined) {
  return {
    start: () => {
      if (!silent) emitCommand(entry)
    },
    finish: (exitCode: number, error?: string) => {
      if (silent) return
      emitCommand({
        ...entry,
        exitCode,
        durationMs: Date.now() - entry.startedAt,
        ...(error !== undefined ? { failed: true, error: error.split('\n')[0] } : {})
      })
    }
  }
}

function newEntry(cwd: string, args: string[]): GitCommandEntry {
  return { id: nextCommandId++, args, cwd, startedAt: Date.now() }
}

// Quantas árvores de processos o abort mandou encerrar. Só para os testes provarem que o caminho normal
// (sucesso, erro, tempo limite, sinal já abortado, abort na fila) não custa nada a mais.
let treeKills = 0

/** Só para testes: quantas vezes um abort durante a execução pediu o encerramento da árvore do git. */
export function treeKillsForTest() {
  return treeKills
}

/** Teto de espera pelo `taskkill`: se ele travar, o cancelamento não pode travar junto. */
const TASKKILL_TIMEOUT_MS = 2000

/**
 * Encerra o git e os processos que ele abriu. `child.kill` mata só o git: o alias com `!`, o hook e o
 * credential helper sobrevivem e, no Windows, seguram a pasta do repositório (EBUSY ao apagar ou mover).
 * A promessa resolve quando a árvore foi pedida para morrer e nunca rejeita.
 *
 * POSIX: com `detached` o git é líder do próprio grupo e um sinal para `-pid` alcança o grupo todo. Sem `detached`
 * o grupo é o do próprio app, então `-pid` não é usado (o git recebe o sinal sozinho). Mesmo com o git já morto o
 * sinal ao grupo vale: o pgid não é reaproveitado enquanto um neto vivo o usa, e esse é justamente o caso útil.
 * Windows: `taskkill /T` percorre os filhos a partir do pai, então o git continua vivo até o taskkill terminar
 * (matá-lo antes faria o `/T` perder a árvore). Programa e argumentos são fixos e sem shell; só o pid varia.
 */
function killTree(child: ChildProcessWithoutNullStreams, detached: boolean): Promise<void> {
  treeKills++
  const pid = child.pid
  if (pid === undefined) {
    child.kill('SIGTERM')
    return Promise.resolve()
  }
  if (process.platform !== 'win32') {
    try {
      if (!detached) throw new Error('git fora de um grupo próprio')
      process.kill(-pid, 'SIGTERM')
    } catch {
      // O grupo não existe (ESRCH) ou não foi permitido: ao menos o git recebe o sinal.
      child.kill('SIGTERM')
    }
    return Promise.resolve()
  }
  // Git já encerrado: o pid pode ter sido reaproveitado por outro processo, e o `/T` mataria uma árvore alheia.
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let settled = false
    let guard: ReturnType<typeof setTimeout> | null = null
    // Reserva: se o taskkill falhou ou demorou, o git ainda recebe o sinal (inofensivo se já morreu).
    const settle = () => {
      if (settled) return
      settled = true
      if (guard) clearTimeout(guard)
      child.kill('SIGTERM')
      resolve()
    }
    guard = setTimeout(settle, TASKKILL_TIMEOUT_MS)
    guard.unref()
    try {
      const taskkill = spawn(
        path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/T', '/F', '/PID', String(pid)],
        { windowsHide: true, stdio: 'ignore' }
      )
      taskkill.on('error', settle)
      taskkill.on('exit', settle)
    } catch {
      settle()
    }
  })
}

function abortedError(args: string[]): GitError {
  return new GitError(t('core.gitCanceled'), args, -1, '', '', false, true)
}

/**
 * Comandos de rede: a duração depende do servidor, não da CPU nem do disco local. Um fetch lento ocupando
 * uma das poucas vagas travaria todas as leituras da tela, então eles rodam fora da fila (sem vaga).
 * args[0] é o subcomando (BASE_ARGS fica de fora). `remote update` é rede, mas `remote add` não é.
 */
const NETWORK_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote'])
function isNetworkCommand(args: string[]): boolean {
  if (NETWORK_SUBCOMMANDS.has(args[0])) return true
  return args[0] === 'remote' && args[1] === 'update'
}

/**
 * Executa um comando git sem shell (os argumentos nunca são interpretados) e sem
 * prompts interativos: editores viram no-op e credenciais nunca são pedidas no terminal.
 * Cada processo ocupa uma vaga da fila (MAX_GIT_PROCESSES) do início ao fim.
 */
export function runGit(cwd: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const signal = options.signal
    if (signal?.aborted) {
      reject(abortedError(args))
      return
    }
    const commandSize = commandChars([...BASE_ARGS, ...args])
    if (commandSize > MAX_COMMAND_CHARS) {
      // Nem inicia o git, então não ocupa vaga. Continua aparecendo no log como falha, como sempre apareceu.
      const entry = newEntry(cwd, args)
      const log = traceCommand(entry, options.silent)
      const message = t('commandLimit.tooLong', { command: args[0] })
      log.start()
      log.finish(-1, message)
      reject(new GitError(message, args, -1, '', ''))
      return
    }
    if (isNetworkCommand(args)) {
      execute(cwd, args, options, commandSize, resolve, reject, false)
      return
    }
    acquireSlot(options.priority ?? 'normal', signal).then((granted) => {
      if (granted) execute(cwd, args, options, commandSize, resolve, reject, true)
      else reject(abortedError(args))
    })
  })
}

/**
 * Abre o processo e devolve o resultado. `slot` diz se o pedido ocupou uma vaga da fila (comandos de rede
 * não ocupam): só então a vaga volta em cada caminho de término.
 */
function execute(
  cwd: string,
  args: string[],
  options: RunOptions,
  commandSize: number,
  resolve: (result: RunResult) => void,
  reject: (error: unknown) => void,
  slot: boolean
): void {
  const giveBackSlot = () => {
    if (slot) releaseSlot()
  }
  const signal = options.signal
  if (signal?.aborted) {
    giveBackSlot()
    reject(abortedError(args))
    return
  }
  // O anúncio sai só quando o processo de fato começa: o log mostra o que roda, não o que espera.
  const entry = newEntry(cwd, args)
  const log = traceCommand(entry, options.silent)
  log.start()

  const detached = process.platform !== 'win32' && options.signal !== undefined
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn('git', [...BASE_ARGS, ...args], {
      cwd,
      windowsHide: true,
      // No POSIX o git vira líder de um grupo de processos, para o abort alcançar também os processos que ele
      // abre (killTree). Só quem passa `signal` pode abortar, então só ele paga o custo: o git sai do grupo do
      // terminal, e Ctrl+C no terminal que abriu o app não chega a ele (o app abre o git sem terminal e
      // GIT_TERMINAL_PROMPT=0 já impede prompt) nem ele recebe SIGHUP quando o terminal fecha. Sem `signal` o
      // caminho é idêntico ao de antes. Sem `unref`: a saída continua em pipe e o app espera o git como antes.
      // No Windows `detached` abriria um console novo, então lá a árvore é encerrada pelo taskkill.
      detached,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_EDITOR: 'true',
        GIT_SEQUENCE_EDITOR: 'true',
        GIT_MERGE_AUTOEDIT: 'no',
        GIT_PAGER: 'cat',
        // A interface consulta o status o tempo todo: sem isso o git regrava o index (e o trava) a cada consulta.
        GIT_OPTIONAL_LOCKS: '0',
        // Saída do git sempre em inglês: a interface traduz o que importa e o
        // código que interpreta mensagens do git não depende do idioma do sistema.
        LC_ALL: 'en_US.UTF-8',
        LANG: 'en_US.UTF-8',
        LANGUAGE: 'en',
        ...options.env
      }
    })
  } catch (error) {
    giveBackSlot()
    log.finish(-1, error instanceof Error ? error.message : String(error))
    reject(error)
    return
  }

  // Guarda no máximo `maxOutputBytes` de cada saída; o resto é lido e descartado (ou o git é parado, com stopAtLimit).
  const limit = options.maxOutputBytes ?? Infinity
  const kept = { out: 0, err: 0 }
  const out: Buffer[] = []
  const err: Buffer[] = []
  let truncated = false
  let timedOut = false
  let aborted = false
  let stoppedAtLimit = false
  let stopping = false
  let finished = false
  // Pedido de encerrar a árvore (só no abort); a rejeição espera por ele para sair com a árvore já encerrada.
  let treeDone: Promise<void> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let graceTimer: ReturnType<typeof setTimeout> | null = null

  // Pede ao git que pare, uma vez. Quem chama guarda o motivo em uma flag. Parar também cancela o tempo
  // limite, para ele não disparar depois e trocar o motivo do fim.
  // Só o abort encerra a árvore (`tree`); tempo limite e teto de saída seguem matando só o git, como sempre.
  // Se o tempo limite já parou o git, o abort ainda encerra a árvore, uma única vez.
  const stop = (tree = false) => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (tree) {
      if (!treeDone) {
        stopping = true
        treeDone = killTree(child, detached)
      }
      return
    }
    if (stopping) return
    stopping = true
    child.kill('SIGTERM')
  }

  const onAbort = () => {
    aborted = true
    stop(true)
  }

  // Fecha o pedido uma só vez: para o tempo limite, tira o ouvinte de cancelamento e devolve a vaga.
  const end = (): boolean => {
    if (finished) return false
    finished = true
    if (timer) clearTimeout(timer)
    if (graceTimer) clearTimeout(graceTimer)
    signal?.removeEventListener('abort', onAbort)
    giveBackSlot()
    return true
  }

  const collect = (chunks: Buffer[], key: 'out' | 'err') => (d: Buffer) => {
    const room = limit - kept[key]
    if (d.length <= room) {
      chunks.push(d)
      kept[key] += d.length
      return
    }
    truncated = true
    if (room > 0) {
      chunks.push(d.subarray(0, room))
      kept[key] += room
    }
    if (key === 'out' && options.stopAtLimit) {
      stoppedAtLimit = true
      stop()
    }
  }
  child.stdout.on('data', collect(out, 'out'))
  child.stderr.on('data', collect(err, 'err'))

  if (options.timeoutMs) {
    timer = setTimeout(() => {
      timedOut = true
      stop()
    }, options.timeoutMs)
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  const complete = (code: number | null) => {
    if (!end()) return
    const stdout = Buffer.concat(out).toString('utf8')
    const stderr = Buffer.concat(err).toString('utf8')
    const exitCode = code ?? -1
    if (timedOut || aborted) {
      const message = timedOut
        ? t('gitTerminal.timeout', { seconds: Math.round((options.timeoutMs ?? 0) / 1000) })
        : t('core.gitCanceled')
      log.finish(-1, message)
      // Com os dois, o tempo limite vem primeiro: não sai como cancelado.
      reject(new GitError(message, args, -1, stdout, stderr, truncated, !timedOut))
    } else if (stoppedAtLimit || (options.okExitCodes ?? [0]).includes(exitCode)) {
      // Parado de propósito no teto (`truncated` já é verdadeiro): o que chegou é o resultado, não um erro.
      log.finish(exitCode)
      resolve({ stdout, stderr, exitCode, truncated })
    } else {
      const message = cleanMessage(stderr) || cleanMessage(stdout) || t('core.gitFailed', { command: args[0], code: exitCode })
      log.finish(exitCode, message)
      reject(new GitError(message, args, exitCode, stdout, stderr, truncated))
    }
  }

  child.on('error', (e: NodeJS.ErrnoException) => {
    if (!end()) return
    // Linha de comando longa demais: o Linux responde E2BIG/ENAMETOOLONG e o Windows, ENOENT.
    const tooLong = e.code === 'E2BIG' || e.code === 'ENAMETOOLONG' || (e.code === 'ENOENT' && commandSize > ARG_BUDGET)
    const message = tooLong ? t('commandLimit.tooLong', { command: args[0] }) : t('core.gitNotFound', { error: e.message })
    log.finish(-1, message)
    reject(new GitError(message, args, -1, '', ''))
  })
  // Cancelado: o git já morreu e a saída não é usada, então responde na hora.
  // Tempo limite ou teto de saída: o git foi morto de propósito, e um processo neto pode manter os canais
  // abertos, o que impediria o `close` de chegar. Por isso espera EXIT_GRACE_MS por um `close` normal e só
  // então responde. `complete` é idempotente: o `close` que chegar depois não faz nada, e `end()` limpa o timer.
  // No abort, `exit` e `close` só concluem depois do killTree: a rejeição sai com a árvore já encerrada.
  const completeAfterKill = (code: number | null) => {
    if (aborted && treeDone) void treeDone.then(() => complete(code))
    else complete(code)
  }
  child.on('exit', (code) => {
    if (aborted) {
      completeAfterKill(code)
      return
    }
    if (timedOut || stoppedAtLimit) {
      graceTimer = setTimeout(() => completeAfterKill(code), EXIT_GRACE_MS)
      graceTimer.unref()
    }
  })
  child.on('close', completeAfterKill)
  child.stdin.on('error', () => {
    // O git pode fechar a entrada antes de lermos tudo; o erro real aparece no código de saída.
  })
  child.stdin.end(options.input ?? '')
}
