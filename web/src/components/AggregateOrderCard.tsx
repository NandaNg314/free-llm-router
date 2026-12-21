import {
  ArrowDown,
  ArrowUp,
  ArrowUpToLine,
  GripVertical,
  Loader2,
  RotateCcw,
  Save,
  Sparkles,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Switch } from '@/components/ui/input'
import { Empty, ProviderAvatar, Segmented, Skeleton } from '@/components/ui/misc'
import {
  type AggregateCandidateInfo,
  useAggregateOverview,
  useRoutingConfig,
  useSaveRouting,
} from '@/lib/config'
import {
  buildProviderUnitRates,
  estimatePer100M,
  useModelCatalog,
  useModelCostEstimates,
} from '@/lib/models'
import { useProviders } from '@/lib/queries'
import { cn } from '@/lib/utils'

interface AggregateOrderCardProps {
  /** 嵌入弹窗时去掉外层 Card 框与大标题，保持视觉克制。 */
  embedded?: boolean
  /** 保存成功后的回调（例如关闭弹窗）。 */
  onSaved?: () => void
}

const candidateKey = (c: Pick<AggregateCandidateInfo, 'provider' | 'realId'>) =>
  `${c.provider}/${c.realId}`

export function AggregateOrderCard({ embedded = false, onSaved }: AggregateOrderCardProps) {
  const overview = useAggregateOverview()
  const routing = useRoutingConfig()
  const save = useSaveRouting()
  const catalog = useModelCatalog()
  const costEst = useModelCostEstimates()
  const providers = useProviders()

  const [preferFree, setPreferFree] = useState(true)
  const [priorityDraft, setPriorityDraft] = useState<Record<string, string[]>>({})
  const [activeKey, setActiveKey] = useState('')
  const [dragIdx, setDragIdx] = useState<number | null>(null)
  const [overIdx, setOverIdx] = useState<number | null>(null)

  useEffect(() => {
    if (routing.data) {
      setPreferFree(routing.data.aggregatePreferFree !== false)
      setPriorityDraft(routing.data.aggregatePriority ?? {})
    }
  }, [routing.data])

  useEffect(() => {
    const models = overview.data?.models ?? []
    if (models.length > 0 && !models.some((m) => m.key === activeKey)) {
      setActiveKey(models[0]!.key)
    }
  }, [overview.data, activeKey])

  const providerName = useMemo(() => {
    const m = new Map<string, string>()
    for (const p of providers.data?.providers ?? []) m.set(p.id, p.name)
    return (id: string) => m.get(id) ?? id
  }, [providers.data])

  const unitRates = useMemo(
    () => buildProviderUnitRates(catalog.data?.models ?? [], costEst.data?.models),
    [catalog.data, costEst.data],
  )

  const models = overview.data?.models ?? []
  const currentModel = models.find((m) => m.key === activeKey) ?? models[0]

  /** 按当前草稿（自定义顺序或默认规则）渲染候选列表。 */
  const orderedCandidates = useMemo(() => {
    if (!currentModel) return []
    const custom = priorityDraft[currentModel.key]
    if (!custom || custom.length === 0) return currentModel.candidates
    const idxMap = new Map<string, number>()
    custom.forEach((raw, i) => idxMap.set(raw.toLowerCase(), i))
    return [...currentModel.candidates].sort((a, b) => {
      const ia = idxMap.get(candidateKey(a).toLowerCase())
      const ib = idxMap.get(candidateKey(b).toLowerCase())
      if (ia !== undefined && ib !== undefined) return ia - ib
      if (ia !== undefined) return -1
      if (ib !== undefined) return 1
      return 0
    })
  }, [currentModel, priorityDraft])

  const hasCustomForCurrent = Boolean(currentModel && (priorityDraft[currentModel.key]?.length ?? 0) > 0)

  const dirty = useMemo(() => {
    const basePrefer = routing.data?.aggregatePreferFree !== false
    const basePrio = routing.data?.aggregatePriority ?? {}
    return preferFree !== basePrefer || JSON.stringify(priorityDraft) !== JSON.stringify(basePrio)
  }, [preferFree, priorityDraft, routing.data])

  const commitOrder = (nextList: AggregateCandidateInfo[]) => {
    if (!currentModel) return
    setPriorityDraft((prev) => ({
      ...prev,
      [currentModel.key]: nextList.map(candidateKey),
    }))
  }

  const moveItem = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= orderedCandidates.length || to >= orderedCandidates.length) return
    const next = [...orderedCandidates]
    const [picked] = next.splice(from, 1)
    if (!picked) return
    next.splice(to, 0, picked)
    commitOrder(next)
  }

  const resetCurrent = () => {
    if (!currentModel) return
    setPriorityDraft((prev) => {
      const next = { ...prev }
      delete next[currentModel.key]
      return next
    })
  }

  const handleSave = () => {
    save.mutate(
      {
        aggregatePreferFree: preferFree,
        aggregatePriority: priorityDraft,
      },
      {
        onSuccess: () => {
          onSaved?.()
        },
      },
    )
  }

  const body = (
    <div className={cn('space-y-4', embedded ? 'pt-1' : 'px-5 pb-5')}>
      {/* 免费优先开关 */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-black/[0.06] bg-black/[0.015] px-3.5 py-2.5 dark:border-white/[0.07] dark:bg-white/[0.02]">
        <div className="min-w-0">
          <div className="text-[13px] font-medium">免费模型优先</div>
          <div className="text-muted-foreground text-xs leading-relaxed">
            开启后所有标免费（x0）的渠道排在付费渠道之前；自定义顺序列表内的候选仍严格按下方顺序优先。
          </div>
        </div>
        <Switch
          checked={preferFree}
          onCheckedChange={setPreferFree}
          label="免费模型优先"
        />
      </div>

      {overview.isLoading || routing.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-9 w-56" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
          <Skeleton className="h-12" />
        </div>
      ) : models.length === 0 ? (
        <Empty icon={<Sparkles strokeWidth={1.75} />} title="暂无可排序的聚合模型">
          请先在「供应商与账号」添加可用账号后刷新再试。
        </Empty>
      ) : (
        <>
          {/* 模型切换分段器 + 恢复默认 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            {models.length > 1 ? (
              <Segmented<string>
                value={currentModel?.key ?? ''}
                onChange={setActiveKey}
                className="h-8 max-w-full flex-wrap [&_button]:h-6 [&_button]:text-xs"
                options={models.map((m) => ({ value: m.key, label: m.name }))}
              />
            ) : (
              <span className="text-[13px] font-medium">{currentModel?.name}</span>
            )}
            <div className="flex items-center gap-1.5">
              {hasCustomForCurrent && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs active:scale-[0.98]"
                  onClick={resetCurrent}
                >
                  <RotateCcw className="size-3.5" strokeWidth={1.75} />
                  恢复默认
                </Button>
              )}
              <span className="text-muted-foreground font-sans text-[11px] tabular-nums">
                {hasCustomForCurrent ? '自定义顺序' : '默认（免费 → 新版 → 临期）'}
              </span>
            </div>
          </div>

          {/* 候选排序列表 */}
          <div className="divide-y divide-black/[0.06] overflow-hidden rounded-xl border border-black/[0.06] bg-white dark:divide-white/[0.07] dark:border-white/[0.07] dark:bg-[#121215]">
            {orderedCandidates.map((c, idx) => {
              const est = estimatePer100M(
                {
                  provider: c.provider,
                  modelId: c.realId,
                  isFree: c.isFree,
                  priceFactor: c.price >= 0 ? c.price : undefined,
                },
                undefined,
                costEst.data?.models,
                unitRates,
              )
              const isOver = overIdx === idx && dragIdx !== null && dragIdx !== idx
              return (
                <div
                  key={candidateKey(c)}
                  draggable
                  onDragStart={(e) => {
                    setDragIdx(idx)
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={(e) => {
                    e.preventDefault()
                    e.dataTransfer.dropEffect = 'move'
                    if (overIdx !== idx) setOverIdx(idx)
                  }}
                  onDragLeave={() => {
                    if (overIdx === idx) setOverIdx(null)
                  }}
                  onDrop={(e) => {
                    e.preventDefault()
                    if (dragIdx !== null) moveItem(dragIdx, idx)
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  onDragEnd={() => {
                    setDragIdx(null)
                    setOverIdx(null)
                  }}
                  className={cn(
                    'flex min-w-0 items-center gap-2.5 px-3 py-2.5 transition-all duration-150 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    dragIdx === idx && 'opacity-50',
                    isOver && 'bg-primary/[0.06]',
                    c.disabled && 'opacity-55',
                  )}
                >
                  <span
                    className="text-muted-foreground hidden shrink-0 cursor-grab sm:inline-flex"
                    title="拖拽调整优先级"
                  >
                    <GripVertical className="size-4" strokeWidth={1.75} />
                  </span>
                  <span className="bg-black/[0.05] text-foreground/80 inline-flex size-5 shrink-0 items-center justify-center rounded-md font-sans text-[11px] font-semibold tabular-nums dark:bg-white/[0.08]">
                    {idx + 1}
                  </span>
                  <ProviderAvatar id={c.provider} name={providerName(c.provider)} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-[12px] font-medium" title={candidateKey(c)}>
                        {candidateKey(c)}
                      </span>
                      {c.isFree ? (
                        <Badge tone="success" className="px-1.5 py-0 text-[10.5px]">免费</Badge>
                      ) : c.price > 0 ? (
                        <Badge tone="warning" className="px-1.5 py-0 font-sans text-[10.5px] tabular-nums">
                          x{c.price.toLocaleString('zh-CN')}
                        </Badge>
                      ) : null}
                      {c.disabled && (
                        <Badge tone="neutral" className="px-1.5 py-0 text-[10.5px]">已停用</Badge>
                      )}
                    </div>
                    <div className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-2 text-[11px]">
                      <span>{providerName(c.provider)}</span>
                      {est && (
                        <span className="font-sans tabular-nums" title={est.title}>
                          1亿 Token：{est.label}
                          {est.sublabel ? `（${est.sublabel}）` : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="inline-flex shrink-0 overflow-hidden rounded-md border border-black/[0.08] divide-x divide-black/[0.08] dark:border-white/[0.1] dark:divide-white/[0.1]">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveItem(idx, 0)}
                      title="置顶"
                      aria-label={`置顶 ${candidateKey(c)}`}
                      className="text-muted-foreground hover:text-foreground hover:bg-black/[0.04] dark:hover:bg-white/[0.06] inline-flex size-7 cursor-pointer items-center justify-center transition-colors active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ArrowUpToLine className="size-3.5" strokeWidth={1.75} />
                    </button>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveItem(idx, idx - 1)}
                      title="上移"
                      aria-label={`上移 ${candidateKey(c)}`}
                      className="text-muted-foreground hover:text-foreground hover:bg-black/[0.04] dark:hover:bg-white/[0.06] inline-flex size-7 cursor-pointer items-center justify-center transition-colors active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ArrowUp className="size-3.5" strokeWidth={1.75} />
                    </button>
                    <button
                      type="button"
                      disabled={idx === orderedCandidates.length - 1}
                      onClick={() => moveItem(idx, idx + 1)}
                      title="下移"
                      aria-label={`下移 ${candidateKey(c)}`}
                      className="text-muted-foreground hover:text-foreground hover:bg-black/[0.04] dark:hover:bg-white/[0.06] inline-flex size-7 cursor-pointer items-center justify-center transition-colors active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <ArrowDown className="size-3.5" strokeWidth={1.75} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <span className="text-muted-foreground text-xs">
              支持拖拽或点击右侧按钮调整优先级；停用项仅保留占位，运行时自动跳过。
            </span>
            {embedded && (
              <Button
                type="button"
                size="sm"
                disabled={!dirty || save.isPending}
                onClick={handleSave}
                className="bg-[#0071E3] text-white hover:bg-[#0077ED] active:scale-[0.98] transition-all duration-150"
              >
                {save.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Save strokeWidth={1.75} />}
                保存排序
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  )

  if (embedded) return body

  return (
    <Card>
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="bg-primary/10 text-primary inline-flex size-9 shrink-0 items-center justify-center rounded-xl">
            <Sparkles className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <CardTitle className="text-[15px]">聚合路由排序（Aggregate）</CardTitle>
            <CardDescription className="mt-1">
              自定义聚合模型在多个渠道间的调用优先级，默认开启免费优先并优先新版日期快照（如 -1214）。
            </CardDescription>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          disabled={!dirty || save.isPending}
          onClick={handleSave}
          className="shrink-0 bg-[#0071E3] text-white hover:bg-[#0077ED] active:scale-[0.98] transition-all duration-150"
        >
          {save.isPending ? <Loader2 className="animate-spin" strokeWidth={1.75} /> : <Save strokeWidth={1.75} />}
          保存排序
        </Button>
      </CardHeader>
      {body}
    </Card>
  )
}
