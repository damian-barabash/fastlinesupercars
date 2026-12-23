// FASTLINESUPERCARS — powiadomienia biura o zakupach (adresy z panelu → Ustawienia).
// Bez importu z core.ts, żeby `admin-api` nie ciągnęło bibliotek PDF.
//
// Dlaczego nie przez rezerwacje@ i mail-forward: 8.12.2026 jedno odbicie wpisało skrzynkę biura
// na listę blokad Resend (suppressions). Resend odpowiada wtedy 200, ale listu nie wysyła —
// przez dwa tygodnie nikt nie dostał informacji o zakupach. Dlatego:
//   * każdy adres dostaje osobny list, więc jeden martwy adres nie zabiera poczty pozostałym
//   * przed wysyłką sprawdzamy blokadę; starszą niż dobę zdejmujemy i próbujemy ponownie
//     (nie częściej — seria odbić psuje reputację domeny, z której idą vouchery)
//   * zdjęcie blokady działa w Resend z opóźnieniem: list wysłany od razu potrafi jeszcze
//     dostać `suppressed`, więc po odblokowaniu sprawdzamy jego los i wysyłamy ponownie
const SB_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const KEY = Deno.env.get('RESEND_KEY') ?? ''
const FROM = Deno.env.get('SHOP_FROM_EMAIL') ?? 'Fastline Supercars <rezerwacja@fastlinesupercars.pl>'

export const NOTIFY_KEY = 'order_notify_emails'
const FALLBACK = 'rezerwacje@fastlinesupercars.pl'
const RETRY_AFTER_MS = 24 * 3600 * 1000
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[a-z]{2,}$/

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const parseEmails = (v: unknown) =>
  [...new Set(String(v ?? '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))]
export const badEmails = (list: string[]) => list.filter((e) => !EMAIL_RE.test(e))

/** Adresy z ustawień; pusta lista albo błąd bazy → skrzynka rezerwacji, żeby zakup nie przepadł. */
export async function officeEmails(): Promise<string[]> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/settings?key=eq.${NOTIFY_KEY}&select=value`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
    })
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`)
    const list = parseEmails((await r.json())?.[0]?.value).filter((e) => EMAIL_RE.test(e))
    if (list.length) return list
  } catch (e) { console.error('office: nie wczytano adresów', e) }
  return [FALLBACK]
}

/** Zapytanie do Resend; przy limicie zapytań (429) próbuje jeszcze dwa razy. */
async function resend(path: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: any }> {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://api.resend.com/${path}`, {
      ...init, headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    })
    const txt = await r.text()
    if (r.status === 429 && i < 2) { await wait(1100); continue }
    let body: any = null
    try { body = txt ? JSON.parse(txt) : null } catch { body = { message: txt.slice(0, 200) } }
    return { ok: r.ok, status: r.status, body }
  }
}

/** Blokada adresu w Resend: `null` = brak. */
export async function blockedSince(email: string): Promise<string | null> {
  const r = await resend(`suppressions/${encodeURIComponent(email)}`)
  return r.ok ? (r.body?.created_at || 'nieznana data') : null
}
export const unblock = (email: string) =>
  resend(`suppressions/${encodeURIComponent(email)}`, { method: 'DELETE' })

/** Los wysłanego listu wg Resend: delivered / bounced / suppressed / sent… */
export async function mailEvent(id: string): Promise<{ event: string; reason?: string }> {
  const r = await resend(`emails/${id}`)
  if (!r.ok) return { event: 'unknown' }
  const diag = r.body?.bounce?.diagnosticCode
  return { event: r.body?.last_event || 'unknown', reason: (Array.isArray(diag) ? diag[0] : diag) || r.body?.bounce?.message }
}

export type OfficeResult = { email: string; ok: boolean; id?: string; err?: string; blocked?: boolean }
type Mail = { subject: string; html: string; attachments?: { filename: string; content: string }[]; replyTo?: string }

async function sendOne(email: string, mail: Mail): Promise<OfficeResult> {
  try {
    const r = await resend('emails', {
      method: 'POST',
      body: JSON.stringify({
        from: FROM, to: [email], subject: mail.subject, html: mail.html,
        ...(mail.attachments?.length ? { attachments: mail.attachments } : {}),
        ...(mail.replyTo ? { reply_to: mail.replyTo } : {}),
      }),
    })
    return r.ok ? { email, ok: true, id: r.body?.id } : { email, ok: false, err: `${r.status} ${r.body?.message || ''}`.trim() }
  } catch (e) { return { email, ok: false, err: String(e).slice(0, 200) } }
}

/** List do świeżo odblokowanego adresu: gdy Resend jeszcze go wstrzymał, wysyła ponownie (do 3 razy). */
async function resendIfHeld(first: OfficeResult, mail: Mail): Promise<OfficeResult> {
  let last = first
  for (let i = 0; i < 3 && last.ok && last.id; i++) {
    await wait(4000)
    if ((await mailEvent(last.id)).event !== 'suppressed') return last
    await wait(10000)
    last = await sendOne(first.email, mail)
    console.log(`office: ponowna wysyłka po odblokowaniu → ${last.email} ${last.id || last.err}`)
  }
  return last
}

/**
 * Wysyła ten sam list osobno na każdy adres. Nie rzuca — wynik jest per adres.
 * `force` (ręczny test z panelu) zdejmuje blokadę niezależnie od jej wieku i czeka na ponowienie;
 * przy zamówieniu ponowienie idzie w tle, żeby nie trzymać odpowiedzi dla Tpay.
 */
export async function sendOffice(list: string[], mail: Mail, force = false): Promise<OfficeResult[]> {
  if (!KEY) return list.map((email) => ({ email, ok: false, err: 'brak RESEND_KEY' }))
  const state: { email: string; blocked: boolean; freed: boolean }[] = []
  for (const email of list) {
    let blocked = false, freed = false
    try {
      const since = await blockedSince(email)
      if (since) {
        const age = Date.now() - new Date(since).getTime()
        freed = (force || !(age < RETRY_AFTER_MS)) && (await unblock(email)).ok
        blocked = !freed
      }
    } catch (e) { console.error('office: sprawdzenie blokady', email, e) }
    state.push({ email, blocked, freed })
  }
  const dead = state.filter((s) => s.blocked).map((s) => s.email)
  const full = !dead.length ? mail : {
    ...mail,
    html: `<div style="background:#fff3cd;color:#664d03;font:14px/1.5 Arial,sans-serif;padding:12px 18px">Uwaga: ${dead.join(', ')} nie dostaje powiadomień — skrzynka odrzuca pocztę. Sprawdź adres w panelu → Ustawienia.</div>${mail.html}`,
  }

  const out: OfficeResult[] = []
  for (const { email, blocked, freed } of state) {
    if (blocked) { out.push({ email, ok: false, blocked: true, err: 'adres zablokowany po odbiciu' }); continue }
    let r = await sendOne(email, full)
    if (freed && r.ok) {
      const retry = resendIfHeld(r, full).catch((e) => { console.error('office: ponowienie', email, e); return r })
      // deno-lint-ignore no-explicit-any
      const rt = (globalThis as any).EdgeRuntime
      if (force || !rt?.waitUntil) r = await retry
      else rt.waitUntil(retry)
    }
    out.push(r)
  }
  for (const r of out) if (!r.ok) console.error(`office: ${r.email} — ${r.err}`)
  return out
}
