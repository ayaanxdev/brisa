export interface AqiTone {
  accent: string
  softBg: string
  border: string
  text: string
  glow: string
}

export function getNaqiTone(naqi: number | null): AqiTone {
  if (naqi == null) {
    return {
      accent: '#94a3b8',
      softBg: 'rgba(148, 163, 184, 0.12)',
      border: 'rgba(148, 163, 184, 0.25)',
      text: 'text-slate-300',
      glow: 'rgba(148, 163, 184, 0.18)',
    }
  }
  if (naqi <= 50) {
    return {
      accent: '#34d399',
      softBg: 'rgba(52, 211, 153, 0.14)',
      border: 'rgba(52, 211, 153, 0.3)',
      text: 'text-emerald-300',
      glow: 'rgba(52, 211, 153, 0.22)',
    }
  }
  if (naqi <= 100) {
    return {
      accent: '#2dd4bf',
      softBg: 'rgba(45, 212, 191, 0.14)',
      border: 'rgba(45, 212, 191, 0.3)',
      text: 'text-teal-300',
      glow: 'rgba(45, 212, 191, 0.22)',
    }
  }
  if (naqi <= 200) {
    return {
      accent: '#fbbf24',
      softBg: 'rgba(251, 191, 36, 0.14)',
      border: 'rgba(251, 191, 36, 0.32)',
      text: 'text-amber-300',
      glow: 'rgba(251, 191, 36, 0.22)',
    }
  }
  if (naqi <= 300) {
    return {
      accent: '#fb923c',
      softBg: 'rgba(251, 146, 60, 0.15)',
      border: 'rgba(251, 146, 60, 0.34)',
      text: 'text-orange-300',
      glow: 'rgba(251, 146, 60, 0.24)',
    }
  }
  if (naqi <= 400) {
    return {
      accent: '#f43f5e',
      softBg: 'rgba(244, 63, 94, 0.16)',
      border: 'rgba(244, 63, 94, 0.36)',
      text: 'text-rose-300',
      glow: 'rgba(244, 63, 94, 0.28)',
    }
  }
  return {
    accent: '#e11d48',
    softBg: 'rgba(225, 29, 72, 0.2)',
    border: 'rgba(225, 29, 72, 0.42)',
    text: 'text-rose-200',
    glow: 'rgba(225, 29, 72, 0.32)',
  }
}

export function formatRejectionReason(reason: string): string {
  if (reason === 'stale_or_invalid') return 'Stale (>6h) / invalid'
  if (reason === 'exceeds_3x_median_and_25_ug_m3') {
    return 'Spike (>3x median & +25 ug/m3)'
  }
  return reason.replaceAll('_', ' ')
}

export function formatSourceLabel(sourceType: string): string {
  if (sourceType === 'live_fused') return 'Live Fused'
  if (sourceType === 'regional_estimate') return 'Regional Estimate'
  return 'Unavailable'
}
