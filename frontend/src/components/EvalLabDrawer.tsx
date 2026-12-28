import { useEffect, useState } from 'react'
import {
  Check,
  ChevronDown,
  Copy,
  Database,
  Play,
  Radio,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react'
import type {
  ClaimGuardEvalSummary,
  CrisisPresetId,
  CurrentAirResponse,
  DataSourceMode,
  EndpointTelemetry,
  HealthResponse,
  HotspotsResponse,
} from '../types/air'
import { CRISIS_PRESETS } from '../data/samples'
import { BRAND } from '../config/brand'
import { DISPLAY_API_BASE, formatTelemetryEndpoint } from '../lib/api'

interface EvalLabDrawerProps {
  open: boolean
  onClose: () => void
  mode: DataSourceMode
  onModeChange: (mode: DataSourceMode) => void
  activePresetId: CrisisPresetId | null
  onSelectPreset: (presetId: CrisisPresetId) => void
  evalSummary: ClaimGuardEvalSummary | null
  evalSummarySource: 'live' | 'snapshot'
  isSampleFallback: boolean
  mapStyleStatus: 'openfreemap' | 'fallback'
  telemetries: EndpointTelemetry[]
  health: HealthResponse | null
  air: CurrentAirResponse | null
  hotspots: HotspotsResponse | null
  liveError: string | null
}

export function EvalLabDrawer({
  open,
  onClose,
  mode,
  onModeChange,
  activePresetId,
  onSelectPreset,
  evalSummary,
  evalSummarySource,
  isSampleFallback,
  mapStyleStatus,
  telemetries,
  health,
  air,
  hotspots,
  liveError,
}: EvalLabDrawerProps) {
  const [activeTab, setActiveTab] = useState<'air' | 'hotspots'>('air')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  const jsonPayload =
    activeTab === 'air'
      ? JSON.stringify(air, null, 2)
      : JSON.stringify(hotspots, null, 2)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(jsonPayload)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  }

  const activePreset =
    mode === 'sample' && activePresetId
      ? CRISIS_PRESETS.find((p) => p.id === activePresetId)
      : null

  return (
    <section
      aria-label="API and Eval Lab drawer"
      className="glass-panel pointer-events-auto flex max-h-full w-[min(calc(100vw-2rem),440px)] flex-col overflow-hidden rounded-xl text-[#FAFAFA]"
    >
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal
            aria-hidden="true"
            className="h-4 w-4 shrink-0 text-[#A1A1AA]"
          />
          <h2 className="truncate text-xs font-semibold uppercase tracking-[0.11em] text-[#FAFAFA]">
            API &amp; Eval Lab
          </h2>
          {health && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-400">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-emerald-400"
              />
              {health.status}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="brisa-icon-btn shrink-0"
          aria-label="Close API and Eval Lab drawer"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Body (keeps controls accessible on compact viewports) */}
      <div className="brisa-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* Mode selector & tile status */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.08] px-5 py-3">
          <div
            role="group"
            aria-label="Data source mode"
            className="brisa-segmented inline-flex text-[11px]"
          >
            {(
              [
                { id: 'auto', label: 'Auto' },
                { id: 'live', label: 'Live API' },
                { id: 'sample', label: 'Sample Replay' },
              ] as const
            ).map((item) => {
              const active = mode === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onModeChange(item.id)}
                  className={`brisa-segmented-btn px-2.5 py-1 ${
                    active
                      ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                      : 'text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                  }`}
                >
                  {item.label}
                </button>
              )
            })}
          </div>

          <span className="text-[11px] text-[#8E95A2]">
            Tiles:{' '}
            <span
              className={
                mapStyleStatus === 'openfreemap'
                  ? 'font-medium text-emerald-400'
                  : 'font-medium text-amber-400'
              }
            >
              {mapStyleStatus === 'openfreemap'
                ? 'OpenFreeMap Dark'
                : 'Local Fallback Grid'}
            </span>
          </span>
        </div>

        {/* Atmospheric Stress-Test Lab Presets */}
        <div className="shrink-0 space-y-2.5 border-b border-white/[0.08] px-5 py-3.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <span className="brisa-section-label inline-flex items-center gap-1.5">
              <Play aria-hidden="true" className="h-3 w-3 text-[#A1A1AA]" />
              {BRAND.stressLabTitle}
            </span>
            <span className="text-[11px] text-[#8E95A2]">
              {activePreset ? activePreset.summary : 'One-click stress-test preset'}
            </span>
          </div>
          <div
            className="flex flex-wrap gap-1.5"
            role="group"
            aria-label={`${BRAND.stressLabTitle} scenarios`}
          >
            {CRISIS_PRESETS.map((preset) => {
              const active = mode === 'sample' && activePresetId === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectPreset(preset.id)}
                  title={preset.summary}
                  className={`min-h-[28px] rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    active
                      ? 'border-white/[0.14] bg-white/[0.08] text-[#FAFAFA]'
                      : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA] hover:bg-white/[0.06] hover:text-[#FAFAFA]'
                  }`}
                >
                  {preset.name}
                </button>
              )
            })}
          </div>
        </div>

        {/* Advisory Engine Eval Benchmark */}
        {evalSummary && (
          <div className="shrink-0 space-y-2.5 border-b border-white/[0.08] px-5 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span
                title={BRAND.advisoryEngineName}
                className="brisa-section-label inline-flex items-center gap-1.5"
              >
                <ShieldCheck
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-[#A1A1AA]"
                />
                {BRAND.advisoryEvalTitle}
              </span>
              <span className="tabular-nums text-[11px] text-[#8E95A2]">
                {evalSummary.total_cases} cases · {evalSummary.languages.length}{' '}
                langs ·{' '}
                <span
                  className={
                    evalSummarySource === 'live'
                      ? 'font-medium text-emerald-400'
                      : 'font-medium text-[#A1A1AA]'
                  }
                >
                  {evalSummarySource === 'live' ? 'Live JSON' : 'Verified Suite'}
                </span>
              </span>
            </div>
            <div className="grid grid-cols-3 gap-3 tabular-nums">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                  Slot Pass
                </div>
                <div className="mt-0.5 text-xs font-semibold text-emerald-400">
                  {(evalSummary.slot_verifier_pass_rate * 100).toFixed(0)}%{' '}
                  <span className="font-normal text-[#8E95A2]">
                    ({evalSummary.grounded_pass_count}/
                    {evalSummary.grounded_cases})
                  </span>
                </div>
              </div>
              <div>
                <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                  Adversarial Catch
                </div>
                <div className="mt-0.5 text-xs font-semibold text-[#FAFAFA]">
                  {(evalSummary.adversarial_catch_rate * 100).toFixed(0)}%{' '}
                  <span className="font-normal text-[#8E95A2]">
                    ({evalSummary.adversarial_caught_count}/
                    {evalSummary.adversarial_cases})
                  </span>
                </div>
              </div>
              <div className="text-right">
                <div className="text-[11px] uppercase tracking-wider text-[#8E95A2]">
                  p50 / Mean
                </div>
                <div className="mt-0.5 text-xs font-medium text-[#FAFAFA]">
                  {evalSummary.latency_ms.p50.toFixed(2)}/
                  {evalSummary.latency_ms.mean.toFixed(2)} ms
                </div>
              </div>
            </div>
          </div>
        )}

        {liveError &&
          (mode === 'auto' && isSampleFallback ? (
            <div className="shrink-0 border-b border-amber-400/30 bg-amber-500/12 px-5 py-2.5 text-xs leading-relaxed text-amber-100">
              Backend at <code className="font-mono">{DISPLAY_API_BASE}</code>{' '}
              unreachable ({liveError}). Showing realistic sample fallback data.
            </div>
          ) : (
            <div className="shrink-0 border-b border-rose-400/30 bg-rose-500/12 px-5 py-2.5 text-xs leading-relaxed text-rose-100">
              Live request to{' '}
              <code className="font-mono">{DISPLAY_API_BASE}</code> failed (
              {liveError}). No sample fallback data installed.
            </div>
          ))}

        {/* Endpoint Telemetry Table */}
        <div className="shrink-0 space-y-2 border-b border-white/[0.08] px-5 py-3.5">
          <div className="brisa-section-label">Endpoint Telemetry</div>
          <div className="space-y-1.5">
            {telemetries.map((t) => (
              <div
                key={t.endpoint}
                className="flex items-center justify-between gap-2 text-[11px] tabular-nums"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <Radio
                      aria-hidden="true"
                      className={`h-3 w-3 shrink-0 ${
                        t.status === 'live'
                          ? 'text-emerald-400'
                          : t.status === 'sample'
                            ? 'text-amber-400'
                            : 'text-rose-400'
                      }`}
                    />
                    <span className="truncate font-mono text-[11px] text-zinc-200">
                      {formatTelemetryEndpoint(t.endpoint)}
                    </span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {t.cacheHit != null && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-semibold ${
                        t.cacheHit
                          ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400'
                          : 'border-white/[0.08] bg-[#18181B] text-[#A1A1AA]'
                      }`}
                    >
                      <Database aria-hidden="true" className="h-2.5 w-2.5" />
                      {t.cacheHit ? 'Cache hit' : 'Cache miss'}
                    </span>
                  )}
                  <span className="text-[#8E95A2]">{t.latencyMs} ms</span>
                  <span
                    className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${
                      t.status === 'live'
                        ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-400'
                        : t.status === 'sample'
                          ? 'border-amber-500/20 bg-amber-500/10 text-amber-400'
                          : 'border-rose-500/20 bg-rose-500/10 text-rose-400'
                    }`}
                  >
                    {t.status === 'live'
                      ? 'Live'
                      : t.status === 'sample'
                        ? 'Sample'
                        : 'Error'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* JSON Payload Tabs */}
        <div className="flex shrink-0 items-center justify-between border-b border-white/[0.08] px-5 py-2">
          <div
            className="flex items-center gap-4 text-xs"
            role="tablist"
            aria-label="API payload view"
          >
            <button
              type="button"
              id="eval-tab-air"
              role="tab"
              aria-selected={activeTab === 'air'}
              aria-controls="eval-json-tabpanel"
              onClick={() => setActiveTab('air')}
              className={`min-h-[30px] border-b-2 py-1 font-medium transition-colors ${
                activeTab === 'air'
                  ? 'border-[#FAFAFA] text-[#FAFAFA]'
                  : 'border-transparent text-[#A1A1AA] hover:text-[#FAFAFA]'
              }`}
            >
              /air/current
            </button>
            <button
              type="button"
              id="eval-tab-hotspots"
              role="tab"
              aria-selected={activeTab === 'hotspots'}
              aria-controls="eval-json-tabpanel"
              onClick={() => setActiveTab('hotspots')}
              className={`min-h-[30px] border-b-2 py-1 font-medium transition-colors ${
                activeTab === 'hotspots'
                  ? 'border-[#FAFAFA] text-[#FAFAFA]'
                  : 'border-transparent text-[#A1A1AA] hover:text-[#FAFAFA]'
              }`}
            >
              /hotspots ({hotspots?.count ?? 0})
            </button>
          </div>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex min-h-[28px] items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#18181B] px-3 py-1 text-[11px] font-medium text-[#A1A1AA] transition-colors hover:bg-white/[0.06] hover:text-[#FAFAFA]"
          >
            {copied ? (
              <>
                <Check
                  aria-hidden="true"
                  className="h-3 w-3 text-emerald-400"
                />
                <span>Copied</span>
              </>
            ) : (
              <>
                <Copy aria-hidden="true" className="h-3 w-3" />
                <span>Copy JSON</span>
              </>
            )}
          </button>
        </div>

        {/* Raw JSON Output */}
        <pre
          id="eval-json-tabpanel"
          role="tabpanel"
          aria-labelledby={
            activeTab === 'air' ? 'eval-tab-air' : 'eval-tab-hotspots'
          }
          className="brisa-scroll min-h-[180px] flex-1 overflow-auto bg-[#09090B]/90 p-4 font-mono text-[11px] leading-relaxed text-zinc-200"
        >
          {jsonPayload || '// Waiting for payload'}
        </pre>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-white/[0.07] px-5 py-2.5 text-[11px] text-zinc-400">
        <span className="truncate font-mono">{DISPLAY_API_BASE}</span>
        <span className="inline-flex shrink-0 items-center gap-1">
          <ChevronDown aria-hidden="true" className="h-3.5 w-3.5" />
          Click map to inspect coordinate
        </span>
      </div>
    </section>
  )
}
