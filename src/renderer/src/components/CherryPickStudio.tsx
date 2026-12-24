import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { BranchCommit, BranchInfo, ChangedFile, CrossApply, DiffSource, FileApplyMode, FileDiff, LineKey, OperationResult } from '../../../shared/types'
import { revsOf } from '../branchRev'
import { currentBranch, useAppActions, useBusy, useRepoData, type StudioRequest } from '../context'
import { errorMessage, relativeDate, shortSha, statusLabel } from '../format'
import { t, type MessageKey } from '../i18n'
import { gitFor, markChanged } from '../git'
import { COMMIT_BATCH, MAX_SHOWN, batchSlice, checkAll, countChecked, filterCommits, growBatch, initialChecked, uncheckAll } from '../commitSearch'
import { DiffView, useFullFile } from './DiffView'
import { useDiffUncapped } from '../diffLimit'
import { Modal } from './Modal'
import { ResizableBox } from './ResizableBox'
import { Split } from './Split'
import { FileEntries } from './FileList'
import { FileViewOptions } from './ViewOptions'
import { LineStats } from './LineStats'
import { LoaderPane } from './Loader'

type Mode = 'branch' | 'commits' | 'files' | 'lines'

const MODES: { id: Mode; label: MessageKey; help: MessageKey }[] = [
  { id: 'branch', label: 'studio.modes.branch', help: 'studio.modes.branchHelp' },
  { id: 'commits', label: 'studio.modes.commits', help: 'studio.modes.commitsHelp' },
  { id: 'files', label: 'studio.modes.files', help: 'studio.modes.filesHelp' },
  { id: 'lines', label: 'studio.modes.lines', help: 'studio.modes.linesHelp' }
]

/** Valor especial de origem: commits escolhidos no histórico, sem branch de origem. */
const SELECTION = '\u0000selection'

/** Quantos commits de uma branch de outro repositório são listados (os mais recentes). */
const CROSS_LIMIT = 300

/**
 * Campo de busca da lista de origem. Guarda o que o usuário digita; só ele re-renderiza a cada tecla. O pai recebe o
 * texto após uma espera curta (150 ms) e é o único que filtra. `value` é o texto já aplicado: se o campo for montado
 * de novo, começa com ele, então o filtro e o campo nunca ficam dessincronizados.
 */
const SearchBox = memo(function SearchBox({ value, onSearch }: { value: string; onSearch(text: string): void }) {
  const [typed, setTyped] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => onSearch(typed), 150)
    return () => clearTimeout(id)
  }, [typed, onSearch])
  return (
    <input
      type="search"
      className="studio-search"
      value={typed}
      placeholder={t('studio.searchPlaceholder')}
      aria-label={t('studio.searchPlaceholder')}
      onChange={(e) => setTyped(e.target.value)}
    />
  )
})

export function CherryPickStudio({ request, onClose }: { request: StudioRequest; onClose(): void }) {
  const { data, repo, workspace } = useRepoData()
  const { run, toast } = useAppActions()
  // Operação em andamento: o Aplicar não dispara outra enquanto a primeira não termina (clique duplo).
  const { busy } = useBusy()
  const head = currentBranch(data)
  const fromSelection = !!request.commits?.length && !request.source

  /**
   * Repositório de onde vêm os commits. Sendo outro repositório aberto, o destino é sempre a branch atual deste, e as
   * leituras vão ao repositório de origem (que não é alterado). Padrão: este mesmo repositório.
   */
  const [sourceRoot, setSourceRoot] = useState(repo.root)
  const cross = sourceRoot !== repo.root
  const sourceRepo = workspace.repos.find((r) => r.root === sourceRoot) ?? repo
  const src = useMemo(() => gitFor(sourceRoot), [sourceRoot])
  /** Branches do outro repositório (as deste vêm de `data`). */
  const [otherBranches, setOtherBranches] = useState<BranchInfo[] | null>(null)
  const sourceBranches = cross ? (otherBranches ?? []) : data.branches
  const local = data.branches.filter((b) => !b.remote)

  const [source, setSource] = useState<string>(
    fromSelection ? SELECTION : request.source ?? data.branches.find((b) => b.name !== (request.target ?? head))?.name ?? ''
  )
  const [target, setTarget] = useState<string>(request.target ?? head ?? local[0]?.name ?? '')
  const [mode, setMode] = useState<Mode>(request.mode ?? (fromSelection ? 'commits' : 'branch'))
  const [commits, setCommits] = useState<BranchCommit[] | null>(null)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [recordOrigin, setRecordOrigin] = useState(true)
  const [noCommit, setNoCommit] = useState(false)
  const [autoCommit, setAutoCommit] = useState(true)
  const [message, setMessage] = useState('')
  const [messageTouched, setMessageTouched] = useState(false)

  const [files, setFiles] = useState<ChangedFile[]>([])
  const [checkedFiles, setCheckedFiles] = useState<Set<string>>(new Set())
  const [fileMode, setFileMode] = useState<FileApplyMode>('changes')
  const [linePath, setLinePath] = useState<string | null>(null)
  const [lineDiff, setLineDiff] = useState<FileDiff | null>(null)
  const [lineSelection, setLineSelection] = useState<Set<LineKey>>(new Set())

  // Trocou o repositório de origem: lê as branches dele (em cache, se já foram lidas) e começa pela atual.
  const firstSourceRoot = useRef(true)
  useEffect(() => {
    const first = firstSourceRoot.current
    firstSourceRoot.current = false
    if (!cross) {
      setOtherBranches(null)
      // Voltou a este repositório: começa por uma branch daqui (a do outro repositório pode nem existir).
      if (!first) {
        setSource(data.branches.find((b) => b.name !== head)?.name ?? '')
        setTarget(head ?? local[0]?.name ?? '')
      }
      return
    }
    let cancelled = false
    setOtherBranches(null)
    setCommits(null)
    src.branches().then(
      (list) => {
        if (cancelled) return
        setOtherBranches(list)
        setSource((list.find((b) => b.current) ?? list.find((b) => !b.remote) ?? list[0])?.name ?? '')
        // O destino é sempre a branch atual deste repositório; "Branch inteira" não existe entre repositórios.
        setTarget(head ?? '')
        setMode((m) => (m === 'branch' ? 'commits' : m))
      },
      (e) => {
        if (cancelled) return
        setOtherBranches([])
        toast('error', errorMessage(e))
      }
    )
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceRoot])

  // Carrega os commits candidatos.
  useEffect(() => {
    setCommits(null)
    // Esperando as branches do outro repositório: o carregamento continua até elas chegarem.
    if (cross && otherBranches === null) return
    let cancelled = false
    const load = async (): Promise<BranchCommit[]> => {
      // Revisão sem ambiguidade, das branches do repositório de origem. Lida na hora da carga: como antes, uma nova
      // leitura das branches não relê os commits.
      const revOf = revsOf(cross ? (otherBranches ?? []) : data.branches)
      if (cross) {
        // Outro repositório: os commits mais recentes da branch escolhida, sem marcar nenhum (nada é trazido sem ser escolhido).
        if (!source) return []
        const list = await src.log({ ref: revOf(source), limit: CROSS_LIMIT })
        return list.map((c) => ({ ...c, alreadyApplied: false }))
      }
      if (source === SELECTION) {
        const details = await Promise.all(request.commits!.map((sha) => src.commitDetails(sha)))
        return details.sort((a, b) => b.date - a.date).map((d) => ({ ...d, alreadyApplied: false }))
      }
      if (!source || !target || source === target) return []
      return src.branchCommits(revOf(source), revOf(target))
    }
    load().then(
      (list) => {
        if (cancelled) return
        setCommits(list)
        const preset = request.commits?.length && !cross ? new Set(request.commits) : null
        // Sem pré-seleção do histórico, nada vem marcado (#197).
        setChecked(cross ? new Set() : initialChecked(list, preset))
      },
      (e) => {
        if (cancelled) return
        setCommits([])
        toast('error', errorMessage(e))
      }
    )
    return () => {
      cancelled = true
    }
  }, [source, target, request.commits, toast, cross, src, otherBranches])

  const chosen = useMemo(() => (commits ?? []).filter((c) => checked.has(c.sha)), [commits, checked])
  const pending = (commits ?? []).filter((c) => !c.alreadyApplied)

  // Texto da busca já aplicado (o campo, `SearchBox`, o envia após uma espera curta). Só ele filtra a lista.
  const [search, setSearch] = useState('')
  // Filtra a lista inteira. A marcação (`checked`) não muda com a busca: marcar, buscar outro e marcar não perde nada.
  const filtered = useMemo(() => (commits ? filterCommits(commits, search) : null), [commits, search])
  const filtering = !!commits && filtered !== commits
  // Marcados que a busca esconde: avisa no cabeçalho para ninguém achar que "Aplicar" leva só o que está na tela.
  const checkedOutside = useMemo(() => (filtering && filtered ? countChecked(checked, commits ?? []) - countChecked(checked, filtered) : 0), [filtering, filtered, commits, checked])
  // Lote montado: `batch.of` é o resultado a que a contagem se refere. Outra busca ou outra origem é outra lista e volta
  // ao primeiro lote, sem efeito para zerar o estado.
  const [batch, setBatch] = useState<{ of: readonly BranchCommit[] | null; count: number }>({ of: null, count: COMMIT_BATCH })
  const shownCount = batch.of === filtered ? batch.count : COMMIT_BATCH
  const shown: readonly BranchCommit[] = filtered ? batchSlice(filtered, shownCount) : []
  const remaining = (filtered?.length ?? 0) - shown.length

  // Arquivos alterados pelos commits marcados.
  useEffect(() => {
    if (mode !== 'files' && mode !== 'lines') return
    if (!chosen.length) {
      setFiles([])
      return
    }
    let cancelled = false
    src.filesChangedBy(chosen.map((c) => c.sha)).then(
      (list) => {
        if (cancelled) return
        setFiles(list)
        setCheckedFiles((prev) => new Set(list.map((f) => f.path).filter((p) => prev.has(p))))
        setLinePath((prev) => (prev && list.some((f) => f.path === prev) ? prev : list[0]?.path ?? null))
      },
      (e) => !cancelled && toast('error', errorMessage(e))
    )
    return () => {
      cancelled = true
    }
  }, [mode, chosen, toast, src])

  // Diferença usada no modo "Linhas": um commit, ou do pai do mais antigo até o mais novo marcado.
  const [fullFile] = useFullFile()
  const uncapped = useDiffUncapped(linePath ?? undefined)
  const lineSource = useMemo<DiffSource | null>(() => {
    if (!chosen.length) return null
    if (chosen.length === 1) return { kind: 'commit', sha: chosen[0].sha, fullFile }
    const newest = chosen[0]
    const oldest = chosen[chosen.length - 1]
    if (!oldest.parents[0]) return null
    return { kind: 'range', from: oldest.parents[0], to: newest.sha, fullFile }
  }, [chosen, fullFile])

  useEffect(() => {
    setLineDiff(null)
    setLineSelection(new Set())
    if (mode !== 'lines' || !lineSource || !linePath) return
    let cancelled = false
    src.diff({ ...lineSource, path: linePath, uncapped }).then(
      (list) => !cancelled && setLineDiff(list.find((f) => f.path === linePath) ?? list[0] ?? null),
      (e) => !cancelled && toast('error', errorMessage(e))
    )
    return () => {
      cancelled = true
    }
  }, [mode, lineSource, linePath, toast, src, uncapped])

  // Mensagem de commit sugerida.
  useEffect(() => {
    if (messageTouched) return
    const origin = source === SELECTION ? t('studio.selectedCommits') : cross ? `${sourceRepo.name}:${source}` : source
    if (chosen.length === 1) {
      const note =
        mode === 'lines'
          ? t('messages.partialLines', { path: linePath ?? '', sha: shortSha(chosen[0].sha) })
          : t('messages.partialFiles', { sha: shortSha(chosen[0].sha) })
      setMessage(`${chosen[0].subject}\n\n${note}`)
    } else if (chosen.length > 1) {
      setMessage(
        `${t('messages.partialFrom', { origin })}\n\n${t('messages.sourceCommits')}\n${chosen.map((c) => `- ${shortSha(c.sha)} ${c.subject}`).join('\n')}`
      )
    }
  }, [chosen, mode, linePath, source, messageTouched, cross, sourceRepo.name])

  const targetIsHead = target === head
  const sourceLabel = source === SELECTION ? t('studio.selectedCommits') : cross ? `${sourceRepo.name}:${source}` : source

  const finish = (result: OperationResult | undefined) => {
    if (result) onClose()
  }

  const apply = async () => {
    const commitMessage = autoCommit && message.trim() ? message : undefined
    if (cross) {
      // De outro repositório aberto: o backend confere o destino (branch, operação, alterações) antes de tocar em qualquer coisa.
      const shas = chosen.map((c) => c.sha)
      let request: CrossApply | null = null
      if (mode === 'commits') request = { kind: 'commits', shas, options: { recordOrigin, noCommit } }
      else if (mode === 'files') {
        const paths = files.filter((f) => checkedFiles.has(f.path)).flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]))
        request = { kind: 'files', shas, paths, mode: fileMode, options: { commitMessage } }
      } else if (lineSource && lineDiff) request = { kind: 'lines', source: lineSource, path: lineDiff.path, lines: [...lineSelection], options: { commitMessage } }
      if (!request) return
      const label = mode === 'files' ? t('busy.applyingFiles') : mode === 'lines' ? t('busy.applyingLines') : t('busy.cherryPick')
      finish(
        await run(label, async () => {
          try {
            return await window.gittools.applyAcross(sourceRoot, repo.root, request!)
          } finally {
            // Não passa pelo proxy do git: avisa o cache de que o destino mudou.
            markChanged(repo.root)
          }
        })
      )
      return
    }
    if (mode === 'branch') {
      finish(await run(t('busy.cherryPickFrom', { ref: source }), () => gitFor(repo.root).cherryPickBranch(revsOf(data.branches)(source), target, { recordOrigin })))
    } else if (mode === 'commits') {
      finish(await run(t('busy.cherryPick'), () => gitFor(repo.root).cherryPickCommits(target, chosen.map((c) => c.sha), { recordOrigin, noCommit })))
    } else if (mode === 'files') {
      const paths = files.filter((f) => checkedFiles.has(f.path)).flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]))
      finish(
        await run(t('busy.applyingFiles'), () =>
          gitFor(repo.root).cherryPickFiles(target, chosen.map((c) => c.sha), paths, fileMode, { commitMessage })
        )
      )
    } else if (lineSource && lineDiff) {
      finish(
        await run(t('busy.applyingLines'), () =>
          gitFor(repo.root).cherryPickLines(target, lineSource, lineDiff.path, [...lineSelection], { commitMessage })
        )
      )
    }
  }

  const canApply =
    !!target &&
    commits !== null &&
    (mode === 'branch'
      ? !cross && source !== SELECTION && pending.length > 0
      : mode === 'commits'
        ? chosen.length > 0
        : mode === 'files'
          ? chosen.length > 0 && checkedFiles.size > 0
          : !!lineDiff && lineSelection.size > 0)

  const into = target || '…'
  const applyLabel =
    mode === 'branch'
      ? t('studio.applyCommits', { count: pending.length, target: into })
      : mode === 'commits'
        ? t('studio.applyCommits', { count: chosen.length, target: into })
        : mode === 'files'
          ? t('studio.applyFiles', { count: checkedFiles.size, target: into })
          : t('common.applyLinesInto', { count: lineSelection.size, target: into })

  const toggle = (sha: string, on: boolean) => {
    const next = new Set(checked)
    if (on) next.add(sha)
    else next.delete(sha)
    setChecked(next)
  }

  return (
    <Modal
      title={`🍒 ${t('studio.name')}`}
      onClose={onClose}
      size="large"
      id="studio"
      footer={
        <>
          <span className="muted footer-summary">
            {target && !targetIsHead && `${t('studio.willCheckout', { target })} `}
            {mode !== 'branch' && mode !== 'commits' && !autoCommit && t('studio.leftStaged')}
          </span>
          <button onClick={onClose}>{t('common.cancel')}</button>
          <button className="primary" disabled={!canApply || busy !== null} onClick={apply}>
            {applyLabel}
          </button>
        </>
      }
    >
      <div className="studio">
        {workspace.repos.length > 1 && (
          <div className="studio-branches studio-repos">
            <label className="field inline">
              <span>{t('studio.sourceRepository')}</span>
              <select value={sourceRoot} onChange={(e) => {
                setSourceRoot(e.target.value)
                setMessageTouched(false)
                setCheckedFiles(new Set())
              }}>
                {workspace.repos.map((r) => (
                  <option key={r.root} value={r.root}>
                    {r.root === repo.root ? t('studio.thisRepository', { name: r.name }) : r.name}
                  </option>
                ))}
              </select>
            </label>
            {cross && <span className="muted small">{t('studio.crossNote', { source: sourceRepo.name, target: repo.name })}</span>}
          </div>
        )}
        <div className="studio-branches">
          <label className="field inline">
            <span>{t('studio.source')}</span>
            <select value={source} onChange={(e) => setSource(e.target.value)}>
              {fromSelection && !cross && <option value={SELECTION}>{t('studio.selectedInHistory')}</option>}
              <optgroup label={t('studio.localBranches')}>
                {sourceBranches
                  .filter((b) => !b.remote)
                  .map((b) => (
                    <option key={b.fullRef} value={b.name}>
                      {b.name}
                    </option>
                  ))}
              </optgroup>
              <optgroup label={t('studio.remoteBranches')}>
                {sourceBranches
                  .filter((b) => b.remote)
                  .map((b) => (
                    <option key={b.fullRef} value={b.name}>
                      {b.name}
                    </option>
                  ))}
              </optgroup>
            </select>
          </label>
          <button
            className="icon-button"
            title={t('studio.swap')}
            disabled={cross || source === SELECTION || !local.some((b) => b.name === source)}
            onClick={() => {
              setSource(target)
              setTarget(source)
            }}
          >
            ⇄
          </button>
          <span className="arrow">→</span>
          <label className="field inline">
            <span>{t('studio.target')}</span>
            <select value={target} disabled={cross} title={cross ? t('studio.crossTargetHelp') : undefined} onChange={(e) => setTarget(e.target.value)}>
              {(cross ? local.filter((b) => b.name === head) : local).map((b) => (
                <option key={b.fullRef} value={b.name}>
                  {b.name}
                  {b.current ? ` ${t('studio.currentSuffix')}` : ''}
                </option>
              ))}
            </select>
          </label>
        </div>

        <Split id="studio" className="studio-body" initial={0.38} min={[220, 320]}>
          <div className="studio-commits">
            <div className="group-header">
              <strong>{t('studio.commitsOf', { source: sourceLabel })}</strong>
              {commits && <span className="count">{filtering ? `${filtered?.length ?? 0}/${commits.length}` : commits.length}</span>}
              {commits && commits.length > 0 && <SearchBox value={search} onSearch={setSearch} />}
              {checkedOutside > 0 && <span className="muted small">{t('studio.checkedOutside', { count: checkedOutside })}</span>}
              <span className="toolbar-spacer" />
              {mode !== 'branch' && commits && commits.length > 0 && (
                <>
                  {/* Com busca ativa, "Todos" e "Nenhum" valem só para o que a busca mostra: nunca marcam commits escondidos.
                      Sem busca, valem para a lista inteira, como antes. */}
                  <button className="link" onClick={() => setChecked(filtering && filtered ? checkAll(checked, filtered) : new Set(pending.map((c) => c.sha)))}>
                    {t('common.all')}
                  </button>
                  <button className="link" onClick={() => setChecked(filtering && filtered ? uncheckAll(checked, filtered) : new Set())}>
                    {t('common.none')}
                  </button>
                </>
              )}
            </div>
            {cross && commits && commits.length >= CROSS_LIMIT && <p className="muted small">{t('studio.crossLimit', { count: CROSS_LIMIT })}</p>}
            {commits === null ? (
              <LoaderPane label={t('studio.comparing')} />
            ) : !cross && source === target ? (
              <p className="empty">{t('studio.sameBranch')}</p>
            ) : commits.length === 0 ? (
              <p className="empty">{t('studio.nothingToBring', { target, source: sourceLabel })}</p>
            ) : filtered?.length === 0 ? (
              <p className="empty">{t('studio.noMatches')}</p>
            ) : (
              <>
                {/* Linhas inline, sem `memo`: a lista monta no máximo um lote (COMMIT_BATCH) por vez, então o custo é limitado.
                    Correção planejada: extrair uma linha memorizada, como `CommitRow`. */}
                <ul className="studio-commit-list">
                  {shown.map((c) => (
                    <li key={c.sha} className={c.alreadyApplied ? 'applied' : ''} title={c.alreadyApplied ? t('studio.alreadyAppliedHelp') : c.subject}>
                      <label>
                        <input
                          type="checkbox"
                          disabled={mode === 'branch'}
                          checked={mode === 'branch' ? !c.alreadyApplied : checked.has(c.sha)}
                          onChange={(e) => toggle(c.sha, e.target.checked)}
                        />
                        <code>{shortSha(c.sha)}</code>
                        <span className="commit-subject">{c.subject}</span>
                        {c.alreadyApplied && <span className="tag">{t('studio.alreadyApplied')}</span>}
                        <small className="muted">{relativeDate(c.date)}</small>
                      </label>
                    </li>
                  ))}
                </ul>
                {remaining > 0 &&
                  (shown.length < MAX_SHOWN ? (
                    <button className="link studio-show-more" onClick={() => setBatch({ of: filtered, count: growBatch(shownCount) })}>
                      {t('studio.showMore', { count: remaining })}
                    </button>
                  ) : (
                    // No teto a lista para de crescer: o aviso pede para refinar a busca, em vez de montar mais linhas.
                    <p className="muted small">{t('studio.refineSearch', { count: remaining })}</p>
                  ))}
              </>
            )}
          </div>

          <div className="studio-main">
            <nav className="tabs">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  className={mode === m.id ? 'active' : ''}
                  disabled={m.id === 'branch' && (source === SELECTION || cross)}
                  title={m.id === 'branch' && cross ? t('studio.crossBranchNote') : undefined}
                  onClick={() => setMode(m.id)}
                >
                  {t(m.label)}
                </button>
              ))}
            </nav>
            <p className="muted">{t(MODES.find((m) => m.id === mode)!.help)}</p>
            {cross && <p className="muted small">{t('studio.crossBranchNote')}</p>}

            {(mode === 'branch' || mode === 'commits') && (
              <div className="studio-options">
                <p>
                  {mode === 'branch'
                    ? t('studio.willApplyBranch', { count: pending.length, target })
                    : t('studio.willApplyChecked', { count: chosen.length, target })}
                  {(commits?.length ?? 0) > pending.length && ` ${t('studio.equivalentInTarget', { count: (commits?.length ?? 0) - pending.length })}`}
                </p>
                <label className="checkbox">
                  <input type="checkbox" checked={recordOrigin} onChange={(e) => setRecordOrigin(e.target.checked)} />
                  {t('studio.recordOrigin')}
                </label>
                {mode === 'commits' && (
                  <label className="checkbox">
                    <input type="checkbox" checked={noCommit} onChange={(e) => setNoCommit(e.target.checked)} />
                    {t('studio.noCommit')}
                  </label>
                )}
                <p className="muted small">{t('studio.conflictNote')}</p>
              </div>
            )}

            {mode === 'files' && (
              <div className="studio-options">
                {chosen.length === 0 ? (
                  <p className="empty">{t('studio.checkACommit')}</p>
                ) : (
                  <>
                    <div className="group-header">
                      <strong>{t('studio.changedFiles')}</strong> <span className="count">{files.length}</span>
                      <span className="toolbar-spacer" />
                      <FileViewOptions />
                      <button className="link" onClick={() => setCheckedFiles(new Set(files.map((f) => f.path)))}>
                        {t('common.all')}
                      </button>
                      <button className="link" onClick={() => setCheckedFiles(new Set())}>
                        {t('common.none')}
                      </button>
                    </div>
                    <ResizableBox id="studio-files" className="bordered-box">
                      <ul className="file-list">
                        <FileEntries
                          items={files}
                          pathOf={(f) => f.path}
                          oldPathOf={(f) => f.oldPath}
                          statusOf={(f) => f.status}
                          render={(f, { label, style }) => (
                          <li key={f.path} className="file-item" style={style}>
                            <label>
                              <input
                                type="checkbox"
                                checked={checkedFiles.has(f.path)}
                                onChange={(e) => {
                                  const next = new Set(checkedFiles)
                                  if (e.target.checked) next.add(f.path)
                                  else next.delete(f.path)
                                  setCheckedFiles(next)
                                }}
                              />
                              <span className={`status status-${f.status}`} title={statusLabel(f.status)}>
                                {f.status}
                              </span>
                              {label}
                              <LineStats stats={f} />
                            </label>
                          </li>
                          )}
                        />
                      </ul>
                    </ResizableBox>
                    <div className="radio-row">
                      <label className="checkbox">
                        <input type="radio" checked={fileMode === 'changes'} onChange={() => setFileMode('changes')} />
                        <span>
                          <strong>{t('actions.files.changes')}</strong> — {t('studio.changesHelp')}
                        </span>
                      </label>
                      <label className="checkbox">
                        <input type="radio" checked={fileMode === 'version'} onChange={() => setFileMode('version')} />
                        <span>
                          <strong>{t('studio.version')}</strong> — {t('studio.versionHelp')}
                        </span>
                      </label>
                    </div>
                  </>
                )}
              </div>
            )}

            {mode === 'lines' && (
              <div className="studio-lines">
                {chosen.length === 0 ? (
                  <p className="empty">{t('studio.checkACommit')}</p>
                ) : !lineSource ? (
                  <p className="empty">{t('studio.rootRange')}</p>
                ) : (
                  <>
                    <label className="field inline">
                      <span>{t('common.file')}</span>
                      <select value={linePath ?? ''} onChange={(e) => setLinePath(e.target.value)}>
                        {files.map((f) => (
                          <option key={f.path} value={f.path}>
                            {f.path}
                          </option>
                        ))}
                      </select>
                    </label>
                    {chosen.length > 1 && (
                      <p className="muted small">
                        {t('studio.cumulative', { from: shortSha(chosen[chosen.length - 1].sha), to: shortSha(chosen[0].sha) })}
                        {chosen.length < (commits?.length ?? 0) ? ` ${t('studio.includesIntermediate')}` : ''}
                      </p>
                    )}
                    {lineDiff ? (
                      <DiffView file={lineDiff} selection={lineSelection} onSelectionChange={setLineSelection} />
                    ) : (
                      <LoaderPane label={t('loader.diff')} />
                    )}
                  </>
                )}
              </div>
            )}

            {(mode === 'files' || mode === 'lines') && chosen.length > 0 && (
              <div className="commit-box compact">
                <label className="checkbox">
                  <input type="checkbox" checked={autoCommit} onChange={(e) => setAutoCommit(e.target.checked)} />
                  {t('actions.files.autoCommit')}
                </label>
                {autoCommit && (
                  <textarea
                    rows={3}
                    value={message}
                    onChange={(e) => {
                      setMessage(e.target.value)
                      setMessageTouched(true)
                    }}
                  />
                )}
              </div>
            )}
          </div>
        </Split>
      </div>
    </Modal>
  )
}
