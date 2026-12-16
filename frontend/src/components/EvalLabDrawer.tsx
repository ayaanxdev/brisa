import { useEffect, useState } from 'react'
import {
  Check,
  ChevronDown,
  Copy,
  Database,
  Radio,
  Terminal,
  X,
} from 'lucide-react'
import type {
  CurrentAirResponse,
  DataSourceMode,
  EndpointTelemetry,
  HealthResponse,
  HotspotsResponse,
} from '../types/air'
import { DISPLAY_API_BASE, formatTelemetryEndpoint } from '../lib/api'

interface EvalLabDrawerProps {
  open: boolean
  onClose: () => void
  mode: DataSourceMode
  onModeChange: (mode: DataSourceMode) => void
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

  return (
    <section
      aria-label="API and Eval Lab drawer"
      className="glass-panel pointer-events-auto flex max-h-full w-full max-w-[440px] flex-col overflow-hidden rounded-3xl text-slate-100"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.08] px-5 py-3.5">
        <div className="flex items-center gap-2">
          <Terminal className="h-4 w-4 text-sky-400" />
          <h2 className="text-xs font-semibold uppercase tracking-[0.12em] text-slate-100">
            API & Eval Lab
          </h2>
          {health && (
            <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-[10px] text-slate-300">
              {health.status}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full p-1.5 text-slate-300 transition-colors hover:bg-white/10 hover:text-white"
          aria-label="Close API and Eval Lab drawer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Mode selector & tile status */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] px-5 py-3">
        <div className="inline-flex rounded-full bg-white/[0.06] p-0.5 text-[11px]">
          {(
            [
              { id: 'auto', label: 'Auto' },
              { id: 'live', label: 'Live API' },
              { id: 'sample', label: 'Sample Fallback' },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => onModeChange(item.id)}
              className={`rounded-full px-2.5 py-1 font-medium transition-colors ${
                mode === item.id
                  ? 'bg-sky-500/25 text-sky-100 border border-sky-400/45'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <span className="text-[11px] text-slate-300">
          Tiles:{' '}
          <span
            className={
              mapStyleStatus === 'openfreemap'
                ? 'text-emerald-300 font-medium'
                : 'text-amber-300 font-medium'
            }
          >
            {mapStyleStatus === 'openfreemap'
              ? 'OpenFreeMap Dark'
              : 'Local Fallback Grid'}
          </span>
        </span>
      </div>

      {liveError &&
        (mode === 'auto' && isSampleFallback ? (
          <div className="border-b border-amber-400/30 bg-amber-500/12 px-5 py-2.5 text-[11px] text-amber-100">
            Backend at <code className="font-mono">{DISPLAY_API_BASE}</code>{' '}
            unreachable ({liveError}). Showing realistic sample fallback data.
          </div>
        ) : (
          <div className="border-b border-rose-400/30 bg-rose-500/12 px-5 py-2.5 text-[11px] text-rose-100">
            Live request to{' '}
            <code className="font-mono">{DISPLAY_API_BASE}</code> failed (
            {liveError}). No sample fallback data installed.
          </div>
        ))}

      {/* Endpoint Telemetry Table */}
      <div className="space-y-2 border-b border-white/[0.08] px-5 py-3">
        {telemetries.map((t) => (
          <div
            key={t.endpoint}
            className="flex items-center justify-between gap-2 text-[11px] tabular-nums"
          >
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <Radio
                  className={`h-3 w-3 shrink-0 ${
                    t.status === 'live'
                      ? 'text-emerald-400'
                      : t.status === 'sample'
                        ? 'text-amber-400'
                        : 'text-rose-400'
                  }`}
                />
                <span className="truncate font-mono text-[10px] text-slate-200">
                  {formatTelemetryEndpoint(t.endpoint)}
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {t.cacheHit != null && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[9px] font-semibold uppercase ${
                    t.cacheHit
                      ? 'bg-emerald-400/18 text-emerald-200'
                      : 'bg-white/10 text-slate-200'
                  }`}
                >
                  <Database className="h-2.5 w-2.5" />
                  {t.cacheHit ? 'HIT' : 'MISS'}
                </span>
              )}
              <span className="text-slate-300">{t.latencyMs} ms</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[9px] font-semibold uppercase ${
                  t.status === 'live'
                    ? 'bg-emerald-500/22 text-emerald-200'
                    : t.status === 'sample'
                      ? 'bg-amber-500/22 text-amber-100'
                      : 'bg-rose-500/22 text-rose-200'
                }`}
              >
                {t.status}
              </span>
            </div>
          </div>
        ))}
      </div>

      {/* JSON Payload Tabs */}
      <div className="flex items-center justify-between border-b border-white/[0.08] px-5 py-2.5">
        <div className="flex items-center gap-4 text-xs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'air'}
            onClick={() => setActiveTab('air')}
            className={`pb-0.5 font-medium transition-colors ${
              activeTab === 'air'
                ? 'border-b-2 border-sky-400 text-sky-200'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            /air/current
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'hotspots'}
            onClick={() => setActiveTab('hotspots')}
            className={`pb-0.5 font-medium transition-colors ${
              activeTab === 'hotspots'
                ? 'border-b-2 border-sky-400 text-sky-200'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            /hotspots ({hotspots?.count ?? 0})
          </button>
        </div>

        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-full bg-white/[0.08] px-2.5 py-1 text-[10px] font-medium text-slate-200 transition-colors hover:bg-white/[0.15] hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              Copy JSON
            </>
          )}
        </button>
      </div>

      {/* Raw JSON Output */}
      <pre className="brisa-scroll flex-1 overflow-auto bg-black/40 p-4 font-mono text-[11px] leading-relaxed text-slate-200">
        {jsonPayload || '// Waiting for payload'}
      </pre>

      <div className="flex items-center justify-between border-t border-white/[0.08] px-5 py-2.5 text-[10px] text-slate-300">
        <span className="truncate font-mono">{DISPLAY_API_BASE}</span>
        <span className="inline-flex shrink-0 items-center gap-1">
          <ChevronDown className="h-3 w-3" />
          Click map to inspect coordinate
        </span>
      </div>
    </section>
  )
}
